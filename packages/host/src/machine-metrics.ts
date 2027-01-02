import { cpus, freemem, homedir, totalmem, type CpuInfo } from "node:os";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { trackChild } from "./children.js";
import { readdirSync, type BigIntStatsFs } from "node:fs";
import { readFile, statfs } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { setTimeout, clearTimeout } from "node:timers";
import { promisify } from "node:util";
import {
  MACHINE_METRICS_HISTORY_LIMIT,
  MACHINE_METRICS_INTERVAL_MS,
  type MachineKeepAwake,
  type MachineMetrics,
  type MachineMetricsSnapshot,
  type MachinePower,
} from "@linkshell/wire";

type CpuSample =
  | { kind: "cores"; at: number; cores: CpuInfo[] }
  | { kind: "linux"; at: number; ticks: LinuxCpuTicks; cores: number; model: string };
type DiskMetrics = NonNullable<MachineMetrics["disk"]>;
const DISK_INTERVAL_MS = 30_000;
const BATTERY_INTERVAL_MS = 30_000;
const run = promisify(execFile);

export interface LinuxCpuTicks {
  user: number;
  nice: number;
  system: number;
  idle: number;
  iowait: number;
  irq: number;
  softirq: number;
  steal: number;
  /** Number of per-CPU `cpu<N>` rows seen in `/proc/stat`, when present. */
  cores: number;
}

/**
 * Parses the aggregate `cpu ` line from Linux `/proc/stat`.
 * Per `proc(5)`, `guest` and `guest_nice` (columns 9–10) are already included in `user` and `nice`.
 */
export function parseLinuxProcStat(output: string): LinuxCpuTicks | null {
  let aggregate: LinuxCpuTicks | null = null;
  let cores = 0;
  for (const line of output.split(/\r?\n/)) {
    if (!aggregate && line.startsWith("cpu ")) {
      const parts = line.trim().split(/\s+/).slice(1).map(Number);
      if (parts.length < 4 || parts.slice(0, 4).some((n) => !Number.isFinite(n) || n < 0)) return null;
      const num = (index: number) => {
        const value = parts[index];
        return value !== undefined && Number.isFinite(value) && value >= 0 ? value : 0;
      };
      aggregate = {
        user: num(0),
        nice: num(1),
        system: num(2),
        idle: num(3),
        iowait: num(4),
        irq: num(5),
        softirq: num(6),
        steal: num(7),
        cores: 0,
      };
    } else if (/^cpu\d+\s/.test(line)) {
      cores += 1;
    }
  }
  if (!aggregate) return null;
  aggregate.cores = cores;
  return aggregate;
}

/**
 * Whole-machine Linux CPU usage from two `/proc/stat` snapshots.
 * Linux tickless kernels (`NO_HZ_IDLE`) and VMs occasionally report a 1–few-jiffy backward jitter
 * in `idle`/`iowait` counters; clamping minor per-field dips avoids dropping valid samples as `null`
 * while still rejecting genuine counter resets or zero-delta windows.
 */
export function linuxCpuUsage(previous: LinuxCpuTicks, current: LinuxCpuTicks): number | null {
  const keys = ["user", "nice", "system", "idle", "iowait", "irq", "softirq", "steal"] as const;
  let prevTotal = 0;
  let currTotal = 0;
  for (const key of keys) {
    prevTotal += previous[key];
    currTotal += current[key];
  }
  if (!Number.isFinite(prevTotal) || !Number.isFinite(currTotal)) return null;
  // Genuine counter reset / wraparound (huge drop in cumulative ticks).
  if (prevTotal > 0 && currTotal < prevTotal * 0.5) return null;

  let total = 0;
  let idle = 0;
  for (const key of keys) {
    const raw = current[key] - previous[key];
    if (!Number.isFinite(raw)) return null;
    // Active counters going sharply backwards indicates a reset, not NO_HZ_IDLE jitter.
    if (key !== "idle" && key !== "iowait" && raw < -10) return null;
    const delta = raw > 0 ? raw : 0;
    total += delta;
    if (key === "idle" || key === "iowait") idle += delta;
  }
  return total > 0 ? Math.round((1 - idle / total) * 1000) / 10 : null;
}

export function parseMacBattery(output: string): MachinePower | undefined {
  const sourceMatch = /Now drawing from '([^']+)'/i.exec(output);
  const batteryLine = output.split(/\r?\n/).find((line) => /-InternalBattery-\d+/i.test(line));
  if (!sourceMatch || !batteryLine || /\bnot present\b|\bpresent:\s*false\b/i.test(batteryLine)) return undefined;
  const onBattery = /battery/i.test(sourceMatch[1]!);
  const pctMatch = /(\d{1,3})%/.exec(batteryLine);
  const rawPercent = pctMatch ? Number(pctMatch[1]) : NaN;
  const percent = Number.isFinite(rawPercent) ? Math.max(0, Math.min(100, rawPercent)) : null;
  const charging = /\b(?:charging|finishing charge)\b/i.test(batteryLine) && !/\bnot charging\b/i.test(batteryLine);
  return { onBattery, percent, charging };
}

export interface LinuxPowerSupplyInput {
  name: string;
  type?: string;
  status?: string;
  capacity?: string;
  online?: string;
}

export function parseLinuxPowerSupplies(supplies: readonly LinuxPowerSupplyInput[]): MachinePower | undefined {
  const battery = supplies.find((entry) => entry.type?.trim().toLowerCase() === "battery" || /^bat\d+/i.test(entry.name));
  if (!battery) return undefined;
  const mains = supplies.find((entry) => entry.type?.trim().toLowerCase() === "mains" || /^(?:ac|adp|acad)\d*$/i.test(entry.name));
  const status = battery.status?.trim().toLowerCase();
  const mainsOnline = mains?.online?.trim();
  const onBattery = mainsOnline === "0" ? true : mainsOnline === "1" ? false : status === "discharging";
  const rawCapacity = battery.capacity !== undefined && battery.capacity.trim() !== "" ? Number(battery.capacity.trim()) : NaN;
  const percent = Number.isFinite(rawCapacity) && rawCapacity >= 0 && rawCapacity <= 100 ? Math.round(rawCapacity) : null;
  const charging = status ? status === "charging" : undefined;
  return { onBattery, percent, ...(charging !== undefined ? { charging } : {}) };
}

let sharedPowerValue: MachinePower | undefined;
let sharedPowerCheckedAt = -Infinity;
let sharedPowerPending: Promise<MachinePower | undefined> | undefined;

/**
 * `pmset -g pslog` prints the power state when it changes (source, charge), so one long-lived process replaces a
 * `pmset -g batt` launch every 30 s. Its answer is trusted while fresh; a quiet stream is re-checked once in a while
 * because a slowly draining battery may not report every percent.
 */
class MacPowerStream {
  private child?: ChildProcess;
  value?: MachinePower;
  at = 0;
  private restartAt = 0;

  ensure(): void {
    if (this.child || Date.now() < this.restartAt) return;
    let child: ChildProcess;
    try {
      child = spawn("/usr/bin/pmset", ["-g", "pslog"], { stdio: ["ignore", "pipe", "ignore"] });
      // pmset writes only on power changes, so a dead host's pipe may never stop it: a later host ends it.
      trackChild(child, "pmset", "/usr/bin/pmset", ["-g", "pslog"], false);
    } catch {
      this.restartAt = Date.now() + 60_000;
      return;
    }
    this.child = child;
    child.unref();
    (child.stdout as (NodeJS.ReadableStream & { unref?: () => void }) | null)?.unref?.();
    let block = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      block = (block + chunk).slice(-16 * 1024);
      // Each report starts with "Now drawing from …" and its battery lines follow in the same write.
      const start = block.lastIndexOf("Now drawing from");
      if (start < 0) return;
      const report = block.slice(start);
      this.value = parseMacBattery(report);
      this.at = Date.now();
    });
    const gone = () => {
      if (this.child !== child) return;
      this.child = undefined;
      this.restartAt = Date.now() + 30_000;
    };
    child.once("error", gone);
    child.once("exit", gone);
  }

  stop(): void {
    this.child?.kill();
    this.child = undefined;
  }
}

let macPower: MacPowerStream | undefined;
const MAC_POWER_RECHECK_MS = 5 * 60_000;

async function readPowerStatus(): Promise<MachinePower | undefined> {
  if (process.platform === "darwin") {
    const stream = (macPower ??= new MacPowerStream());
    stream.ensure();
    if (stream.at && Date.now() - stream.at < (stream.value?.onBattery ? MAC_POWER_RECHECK_MS : Infinity)) return stream.value;
  }
  const age = Date.now() - sharedPowerCheckedAt;
  if (sharedPowerPending) return sharedPowerPending;
  if (age >= 0 && age < BATTERY_INTERVAL_MS) return sharedPowerValue;
  sharedPowerCheckedAt = Date.now();
  sharedPowerPending = (async (): Promise<MachinePower | undefined> => {
    try {
      if (process.platform === "darwin") {
        const { stdout } = await run("/usr/bin/pmset", ["-g", "batt"], { timeout: 1000, maxBuffer: 16 * 1024 });
        sharedPowerValue = parseMacBattery(stdout);
        if (macPower) { macPower.value = sharedPowerValue; macPower.at = Date.now(); }
        return sharedPowerValue;
      }
      if (process.platform === "linux") {
        const root = "/sys/class/power_supply";
        let names: string[];
        try {
          names = readdirSync(root);
        } catch {
          sharedPowerValue = undefined;
          return undefined;
        }
        const supplies = await Promise.all(
          names.slice(0, 16).map(async (name): Promise<LinuxPowerSupplyInput> => {
            const readAttr = (attr: string) => readFile(`${root}/${name}/${attr}`, "utf8").catch(() => undefined);
            const [type, status, capacity, online] = await Promise.all([
              readAttr("type"),
              readAttr("status"),
              readAttr("capacity"),
              readAttr("online"),
            ]);
            return { name, type, status, capacity, online };
          }),
        );
        sharedPowerValue = parseLinuxPowerSupplies(supplies);
        return sharedPowerValue;
      }
    } catch {
      sharedPowerValue = undefined;
      return undefined;
    }
    sharedPowerValue = undefined;
    return undefined;
  })().finally(() => {
    sharedPowerPending = undefined;
  });
  return sharedPowerPending;
}

export function macMemoryUsedBytes(output: string): number | null {
  const pageSize = Number(/page size of (\d+) bytes/.exec(output)?.[1]);
  const pages = new Map([...output.matchAll(/^([^:\n]+):\s+(\d+)\./gm)].map((match) => [match[1], Number(match[2])]));
  const anonymous = pages.get("Anonymous pages"), wired = pages.get("Pages wired down");
  const compressed = pages.get("Pages occupied by compressor"), purgeable = pages.get("Pages purgeable");
  if (!pageSize || anonymous === undefined || wired === undefined || compressed === undefined || purgeable === undefined) return null;
  // File-backed pages are cache. Count the compressor's physical footprint, not its uncompressed contents.
  const used = (Math.max(0, anonymous - purgeable) + wired + compressed) * pageSize;
  return Number.isSafeInteger(used) ? used : null;
}

export function linuxMemoryAvailableBytes(output: string): number | null {
  const value = /^MemAvailable:\s+(\d+) kB$/m.exec(output)?.[1];
  const available = value === undefined ? NaN : Number(value) * 1024;
  return Number.isSafeInteger(available) ? available : null;
}

/** Reads one row of `vm_stat <interval>` output against its header; counts may carry a K/M/G suffix. */
export function macMemoryUsedFromRow(pageSize: number, header: readonly string[], row: readonly string[]): number | null {
  const value = (name: string) => {
    const raw = row[header.indexOf(name)];
    const match = raw === undefined ? null : /^(\d+)([KMG]?)$/.exec(raw);
    if (!match) return undefined;
    return Number(match[1]) * ({ "": 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3 } as const)[match[2] as "" | "K" | "M" | "G"];
  };
  const anonymous = value("anonymous"), wired = value("wired"), compressor = value("cmprssor"), purgeable = value("prgable");
  if (!pageSize || anonymous === undefined || wired === undefined || compressor === undefined || purgeable === undefined) return null;
  const used = (Math.max(0, anonymous - purgeable) + wired + compressor) * pageSize;
  return Number.isSafeInteger(used) ? used : null;
}

/**
 * One long-lived `vm_stat 5` instead of a `vm_stat` launch per sample (720 an hour). If the host dies, the next
 * write hits a closed pipe and vm_stat exits with it.
 */
class MacMemoryStream {
  private child?: ChildProcess;
  private latest?: { usedBytes: number; at: number };
  private restartAt = 0;

  read(): number | undefined {
    this.ensure();
    const latest = this.latest;
    return latest && Date.now() - latest.at < MACHINE_METRICS_INTERVAL_MS * 3 ? latest.usedBytes : undefined;
  }

  stop(): void {
    this.child?.kill();
    this.child = undefined;
  }

  private ensure(): void {
    if (this.child || Date.now() < this.restartAt) return;
    let child: ChildProcess;
    try {
      child = spawn("/usr/bin/vm_stat", [String(MACHINE_METRICS_INTERVAL_MS / 1000)], { stdio: ["ignore", "pipe", "ignore"] });
      // Recorded so a later host ends it if this one dies without stopping (reapOrphans).
      trackChild(child, "vm_stat", "/usr/bin/vm_stat", [String(MACHINE_METRICS_INTERVAL_MS / 1000)], false);
    } catch {
      this.restartAt = Date.now() + 60_000;
      return;
    }
    this.child = child;
    child.unref();
    (child.stdout as (NodeJS.ReadableStream & { unref?: () => void }) | null)?.unref?.();
    let pageSize = 0;
    let header: string[] = [];
    let buffer = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        const size = /page size of (\d+) bytes/.exec(line)?.[1];
        if (size) { pageSize = Number(size); continue; }
        const fields = line.trim().split(/\s+/);
        if (fields.includes("anonymous")) { header = fields; continue; }
        if (!header.length || fields.length !== header.length) continue;
        const used = macMemoryUsedFromRow(pageSize, header, fields);
        if (used !== null) this.latest = { usedBytes: used, at: Date.now() };
      }
      if (buffer.length > 64 * 1024) buffer = "";
    });
    const gone = () => {
      if (this.child !== child) return;
      this.child = undefined;
      this.restartAt = Date.now() + 30_000;
    };
    child.once("error", gone);
    child.once("exit", gone);
  }
}

let macMemory: MacMemoryStream | undefined;

async function memoryUsage(): Promise<MachineMetrics["memory"]> {
  const totalBytes = Math.max(0, totalmem());
  let usedBytes: number | null = null;
  try {
    if (process.platform === "darwin") {
      // The first sample (and any while the stream restarts) asks once; the rest come from the running stream.
      const streamed = (macMemory ??= new MacMemoryStream()).read();
      usedBytes = streamed ?? macMemoryUsedBytes((await run("/usr/bin/vm_stat", [], { timeout: 1000, maxBuffer: 64 * 1024 })).stdout);
    } else if (process.platform === "linux") {
      const available = linuxMemoryAvailableBytes(await readFile("/proc/meminfo", "utf8"));
      if (available !== null) usedBytes = totalBytes - available;
    } else if (process.platform === "win32") {
      // GlobalMemoryStatusEx reports available memory, including reclaimable standby pages.
      usedBytes = totalBytes - freemem();
    }
  } catch { /* Restricted OS counters fall back to the legacy reading, explicitly marked as including cache. */ }
  return { totalBytes, usedBytes: Math.max(0, Math.min(totalBytes, usedBytes ?? totalBytes - freemem())), includesCache: usedBytes === null };
}

export function diskUsageBytes(stats: Pick<BigIntStatsFs, "bsize" | "blocks" | "bfree" | "bavail">): Pick<DiskMetrics, "totalBytes" | "usedBytes" | "availableBytes"> | undefined {
  if (stats.bsize <= 0n || stats.blocks <= 0n || stats.bfree < 0n || stats.bfree > stats.blocks || stats.bavail > stats.bfree) return undefined;
  const totalBytes = Number(stats.blocks * stats.bsize);
  if (!Number.isSafeInteger(totalBytes)) return undefined;
  return {
    totalBytes,
    usedBytes: Number((stats.blocks - stats.bfree) * stats.bsize),
    // Reserved free space is neither occupied data nor space the current user can write.
    availableBytes: Number((stats.bavail < 0n ? 0n : stats.bavail) * stats.bsize),
  };
}

export function cpuUsage(previous: CpuInfo[], current: CpuInfo[]): number | null {
  if (!current.length || previous.length !== current.length) return null;
  let idle = 0, total = 0;
  for (let index = 0; index < current.length; index++) {
    for (const key of ["user", "nice", "sys", "idle", "irq"] as const) {
      const delta = current[index]!.times[key] - previous[index]!.times[key];
      // Hotplug, counter reset or unavailable ticks cannot be represented as 0% activity.
      if (delta < 0 || !Number.isFinite(delta)) return null;
      total += delta;
      if (key === "idle") idle += delta;
    }
  }
  return total > 0 ? Math.round((1 - idle / total) * 1000) / 10 : null;
}

/** One bounded history per host, collected even when no viewer is connected. */
export class MachineMetricsSampler {
  private previous?: CpuSample;
  private cached?: MachineMetrics;
  private pending?: Promise<MachineMetrics>;
  private history: MachineMetrics[] = [];
  private timer?: ReturnType<typeof setInterval>;
  private disk?: DiskMetrics;
  private diskCheckedAt = -Infinity;
  private diskPending?: Promise<DiskMetrics | undefined>;
  private power?: MachinePower;
  private powerCheckedAt = -Infinity;
  private powerPending?: Promise<MachinePower | undefined>;
  private cachedLinuxCpuMeta?: { cores: number; model: string };

  constructor(private readonly options: { keepAwake?: () => MachineKeepAwake | undefined } = {}) {}

  start(): void {
    if (this.timer) return;
    const sample = () => { void this.sample().catch(() => {}); };
    sample();
    this.timer = setInterval(sample, MACHINE_METRICS_INTERVAL_MS);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    macMemory?.stop();
    macMemory = undefined;
    macPower?.stop();
    macPower = undefined;
  }

  /** Keeps cached snapshots aligned immediately when `machine.keepAwake` mutates mode or demand. */
  refreshKeepAwake(): void {
    if (!this.cached) return;
    const keepAwake = this.options.keepAwake?.();
    const { keepAwake: _previous, ...rest } = this.cached;
    const next: MachineMetrics = { ...rest, ...(keepAwake ? { keepAwake } : {}) };
    this.cached = next;
    const last = this.history.length - 1;
    if (last >= 0 && this.history[last]?.sampledAt === next.sampledAt) {
      this.history[last] = next;
    }
  }

  async snapshot(): Promise<MachineMetricsSnapshot> {
    const metrics = this.pending ? await this.pending
      : this.cached && this.sampleAge() < 15_000 ? this.cached
      : await this.sample();
    return { ...metrics, history: [...this.history] };
  }

  private sampleAge(): number {
    // Some platforms pause monotonic time during sleep; wall time still expires the old reading.
    return this.previous && this.cached
      ? Math.max(performance.now() - this.previous.at, Date.now() - this.cached.sampledAt)
      : Infinity;
  }

  private sample(): Promise<MachineMetrics> {
    if (this.pending) return this.pending;
    if (this.cached && this.sampleAge() < 1000) return Promise.resolve(this.cached);
    this.pending = this.collect().finally(() => { this.pending = undefined; });
    return this.pending;
  }

  private async sampleDisk(): Promise<DiskMetrics | undefined> {
    const age = Date.now() - this.diskCheckedAt;
    if (this.diskPending || age >= 0 && age < DISK_INTERVAL_MS) return this.disk;
    this.diskCheckedAt = Date.now();
    this.disk = undefined;
    const path = homedir();
    this.diskPending = statfs(path, { bigint: true }).then((stats) => {
      const usage = diskUsageBytes(stats);
      this.disk = usage && { path, sampledAt: Date.now(), ...usage };
      return this.disk;
    }).catch(() => undefined).finally(() => { this.diskPending = undefined; });
    // A disconnected network home must not hold up CPU/memory, or queue more filesystem requests.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.diskPending,
        new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), 1000); timer.unref(); }),
      ]);
    } finally { clearTimeout(timer); }
  }

  private async samplePower(): Promise<MachinePower | undefined> {
    const age = Date.now() - this.powerCheckedAt;
    if (this.powerPending || (age >= 0 && age < BATTERY_INTERVAL_MS)) return this.power;
    this.powerCheckedAt = Date.now();
    this.powerPending = readPowerStatus()
      .then((power) => {
        this.power = power;
        return power;
      })
      .catch(() => undefined)
      .finally(() => {
        this.powerPending = undefined;
      });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.powerPending,
        new Promise<MachinePower | undefined>((resolve) => { timer = setTimeout(() => resolve(this.power), 1000); timer.unref(); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async readLinuxCpuMeta(procStatCores: number): Promise<{ cores: number; model: string }> {
    if (this.cachedLinuxCpuMeta) {
      return {
        cores: procStatCores > 0 ? procStatCores : this.cachedLinuxCpuMeta.cores,
        model: this.cachedLinuxCpuMeta.model,
      };
    }
    let model = "";
    let cores = procStatCores;
    try {
      const cpuinfo = await readFile("/proc/cpuinfo", "utf8");
      const match = /^(?:model name|Hardware|Processor|Model)\s*:\s*(.+)$/m.exec(cpuinfo);
      if (match?.[1]) model = match[1].trim();
      if (cores <= 0) {
        const matches = cpuinfo.match(/^processor\s*:/gm);
        if (matches) cores = matches.length;
      }
    } catch {
      // Fall back to Node's os.cpus() once if /proc/cpuinfo is restricted.
    }
    if (!model || cores <= 0) {
      const fallback = cpus();
      if (cores <= 0) cores = fallback.length;
      if (!model) model = fallback[0]?.model ?? "";
    }
    this.cachedLinuxCpuMeta = { cores, model };
    return this.cachedLinuxCpuMeta;
  }

  private async sampleCpu(): Promise<CpuSample> {
    if (process.platform === "linux") {
      try {
        // Pure async read of /proc/stat avoids libuv's synchronous uv_cpu_info() which reads
        // /proc/cpuinfo + every core's sysfs cpufreq file on the Node event loop every 5s.
        const ticks = parseLinuxProcStat(await readFile("/proc/stat", "utf8"));
        if (ticks) {
          const at = performance.now();
          const meta = await this.readLinuxCpuMeta(ticks.cores);
          return { kind: "linux", at, ticks, cores: meta.cores, model: meta.model };
        }
      } catch {
        // Restricted container /proc: fall back to os.cpus().
      }
    }
    return { kind: "cores", at: performance.now(), cores: cpus() };
  }

  private async collect(): Promise<MachineMetrics> {
    let before = this.previous;
    // Startup or waking from sleep needs a fresh window, not an average across the gap.
    if (!before || this.sampleAge() >= 15_000) {
      before = await this.sampleCpu();
      await delay(250);
    }
    const after = await this.sampleCpu();
    const sampledAt = Date.now();
    const [memory, disk, power] = await Promise.all([memoryUsage(), this.sampleDisk(), this.samplePower()]);
    const keepAwake = this.options.keepAwake?.();
    this.previous = after;
    const usage =
      before.kind === "linux" && after.kind === "linux"
        ? linuxCpuUsage(before.ticks, after.ticks)
        : before.kind === "cores" && after.kind === "cores"
          ? cpuUsage(before.cores, after.cores)
          : null;
    const cores = after.kind === "linux" ? after.cores : after.cores.length;
    const model = after.kind === "linux" ? after.model : (after.cores[0]?.model ?? "");
    this.cached = {
      sampledAt,
      sampleIntervalMs: Math.round(after.at - before.at),
      cpu: { usage, cores, model },
      memory,
      ...(disk ? { disk } : {}),
      ...(power ? { power } : {}),
      ...(keepAwake ? { keepAwake } : {}),
    };
    this.history = [...this.history.filter((entry) => entry.sampledAt < sampledAt && entry.sampledAt > sampledAt - MACHINE_METRICS_INTERVAL_MS * MACHINE_METRICS_HISTORY_LIMIT), this.cached].slice(-MACHINE_METRICS_HISTORY_LIMIT);
    return this.cached;
  }
}
