import { expect, it, describe } from "vitest";
import { cpus, homedir, totalmem, tmpdir, type CpuInfo } from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { machineMetricsSchema, machineMetricsSnapshotSchema } from "@linkshell/wire";
import { cpuUsage, diskUsageBytes, linuxCpuUsage, linuxMemoryAvailableBytes, macMemoryUsedBytes, parseLinuxProcStat, macMemoryUsedFromRow } from "../src/machine-metrics.js";
import { startHost } from "../src/host.js";
import { connectHost } from "../src/rpc/client.js";

const core = (user: number, idle: number): CpuInfo => ({ model: "test", speed: 3000, times: { user, idle, nice: 0, sys: 0, irq: 0 } });

it("calculates whole-machine usage from CPU tick deltas instead of lifetime totals or summed percentages", () => {
  expect(cpuUsage([core(900, 100), core(100, 900)], [core(910, 190), core(150, 950)])).toBe(30);
});

it("does not invent idle usage for unavailable counters, CPU hotplug, or counter resets", () => {
  expect(cpuUsage([], [])).toBeNull();
  expect(cpuUsage([core(1, 1)], [core(1, 1)])).toBeNull();
  expect(cpuUsage([core(1, 1)], [core(2, 2), core(2, 2)])).toBeNull();
  expect(cpuUsage([core(10, 10)], [core(1, 20)])).toBeNull();
});

it("parses Linux /proc/stat aggregate counters and survives NO_HZ_IDLE idle jitter and core hotplug", () => {
  const before = parseLinuxProcStat([
    "cpu  1000 50 500 8000 100 10 20 5 12 0",
    "cpu0 500 25 250 4000 50 5 10 2 6 0",
    "cpu1 500 25 250 4000 50 5 10 3 6 0",
  ].join("\n"));
  // cpu1 went offline (only cpu0 listed) and iowait regressed by 2 jiffies due to tickless accounting.
  const after = parseLinuxProcStat([
    "cpu  1200 50 600 8698 98 10 22 5 12 0",
    "cpu0 1200 50 600 8698 98 10 22 5 12 0",
  ].join("\n"));
  expect(before?.cores).toBe(2);
  expect(after?.cores).toBe(1);
  // Active delta = 200 + 100 + 2 = 302; idle delta = 698 + max(0, -2) = 698; total = 1000 -> 30.2%
  expect(linuxCpuUsage(before!, after!)).toBe(30.2);
  // Genuine counter reset still returns null.
  expect(linuxCpuUsage(after!, { ...before!, user: 10, system: 10, idle: 10 })).toBeNull();
  expect(parseLinuxProcStat("MemAvailable: 1000 kB\n")).toBeNull();
});

it("excludes macOS file caches and purgeable pages, counting only the physical compressed footprint on both page sizes", () => {
  const counters = `Pages free: 10.
Pages active: 450.
Pages inactive: 300.
Pages speculative: 40.
Pages wired down: 100.
Pages purgeable: 50.
File-backed pages: 400.
Anonymous pages: 390.
Pages stored in compressor: 600.
Pages occupied by compressor: 150.`;
  for (const size of [4096, 16384]) {
    expect(macMemoryUsedBytes(`Mach Virtual Memory Statistics: (page size of ${size} bytes)\n${counters}`)).toBe(590 * size);
  }
  expect(macMemoryUsedBytes(counters)).toBeNull();
  expect(macMemoryUsedBytes(`(page size of 16384 bytes)\n${counters.replace("Pages occupied by compressor", "missing")}`)).toBeNull();
});

it("uses Linux available memory, which includes reclaimable cache, rather than MemFree", () => {
  expect(linuxMemoryAvailableBytes("MemTotal:       1000000 kB\nMemFree:          10000 kB\nMemAvailable:    600000 kB\nCached:          500000 kB\n")).toBe(600000 * 1024);
  expect(linuxMemoryAvailableBytes("MemFree: 10000 kB\n")).toBeNull();
});

it("keeps reserved filesystem space separate from occupied data and user-available space", () => {
  const stats = { bsize: 4096n, blocks: 1000n, bfree: 300n, bavail: 250n };
  expect(diskUsageBytes(stats)).toEqual({ totalBytes: 4096000, usedBytes: 2867200, availableBytes: 1024000 });
  expect(diskUsageBytes({ ...stats, bavail: -1n })?.availableBytes).toBe(0);
});

it("does not report empty or invalid filesystem counters as a healthy disk", () => {
  const stats = { bsize: 4096n, blocks: 1000n, bfree: 300n, bavail: 250n };
  expect(diskUsageBytes({ ...stats, blocks: 0n, bfree: 0n, bavail: 0n })).toBeUndefined();
  expect(diskUsageBytes({ ...stats, bfree: 1001n })).toBeUndefined();
  expect(diskUsageBytes({ ...stats, bavail: 301n })).toBeUndefined();
  expect(diskUsageBytes({ ...stats, blocks: BigInt(Number.MAX_SAFE_INTEGER) })).toBeUndefined();
});

it("serves real system measurements over RPC and shares one initial sample between viewers", async () => {
  const home = await mkdtemp(join(tmpdir(), "ls-machine-metrics-"));
  const host = await startHost({ home, version: "test", env: {}, drivers: () => [], discoveryIntervalMs: 0, iceServers: false, log: () => {} });
  const first = await connectHost(host.paths.hostSocket), second = await connectHost(host.paths.hostSocket);
  try {
    expect((await first.call("machine.info", {})).protocol).toBeGreaterThanOrEqual(3);
    const [a, b] = await Promise.all([first.call("machine.metrics", {}), second.call("machine.metrics", {})]);
    expect(machineMetricsSnapshotSchema.parse(a)).toEqual(b);
    expect(a.history).toEqual([machineMetricsSchema.parse(a)]);
    expect(a.cpu.cores).toBe(cpus().length);
    expect(a.memory.totalBytes).toBe(totalmem());
    expect(a.memory.usedBytes).toBeLessThanOrEqual(a.memory.totalBytes);
    if (a.disk) {
      expect(a.disk.path).toBe(homedir());
      expect(a.disk.usedBytes + a.disk.availableBytes).toBeLessThanOrEqual(a.disk.totalBytes);
    }
    if (["darwin", "linux", "win32"].includes(process.platform)) expect(a.memory.includesCache).toBe(false);
    expect(a.sampleIntervalMs).toBeGreaterThanOrEqual(200);
    expect(await first.call("machine.metrics", {})).toEqual(a);
  } finally {
    first.close(); second.close(); await host.stop(); await rm(home, { recursive: true, force: true });
  }
});

describe("vm_stat interval rows", () => {
  const header = "free active specul inactive throttle wired prgable faults copy 0fill reactive purged file-backed anonymous cmprssed cmprssor dcomprs comprs pageins pageout swapins swapouts".split(" ");
  it("reads the same used memory as the one-shot report", () => {
    const row = "17412 318399 5256 319951 0 201832 3643 18389M 2779276K 5567427K 1461900K 109831K 362629 280977 356479 152274 1190513K 1364500K 786885K 1639553 17686194 22962428".split(" ");
    expect(macMemoryUsedFromRow(16384, header, row)).toBe((280977 - 3643 + 201832 + 152274) * 16384);
  });
  it("rejects rows that don't match the header", () => {
    expect(macMemoryUsedFromRow(16384, header, ["1", "2"])).toBeNull();
    expect(macMemoryUsedFromRow(0, header, header.map(() => "1"))).toBeNull();
  });
});

