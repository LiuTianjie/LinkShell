import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import type { LiveAction, LiveAxElement, LiveNormalizedRect, LiveProvider, LiveUsageNotification } from "@linkshell/wire";

const SENSITIVE_BUTTON_RE =
  /(彻底删除|清空废纸篓|付款|支付|转账|\bempty trash\b|\bpay now\b|\bwire transfer\b)/i;

const DANGEROUS_SHELL_RE =
  /(^|[;&|]\s*)(rm\s+-[a-z]*r[a-z]*f[a-z]*\s+(?:\/(?:\s|$|\*)|~\/?(?:\s|$|\*))|mkfs\b|dd\s+if=|shutdown\b|reboot\b|curl\s+[^|]+\|\s*(sh|bash|zsh))/i;

const FORBIDDEN_WRITE_PREFIXES = [
  "/system",
  "/usr",
  "/bin",
  "/sbin",
  "/etc",
  "/private/etc",
  "/library/launchdaemons",
  "/library/launchagents",
];

const FORBIDDEN_WRITE_DIR_SEGMENTS = [
  "/.ssh",
  "/.gnupg",
  "/.aws",
  "/.kube",
  "/library/keychains",
  "/library/launchagents",
];

const FORBIDDEN_WRITE_BASENAMES = new Set([
  ".env",
  "auth.json",
  "identity.json",
  "paired-devices.json",
  "credentials.json",
  ".npmrc",
  ".netrc",
  ".pypirc",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
  "authorized_keys",
  "known_hosts",
]);

function resolveWithExistingAncestorRealpath(target: string): string {
  let cur = target;
  const suffix: string[] = [];
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) return target;
    suffix.unshift(basename(cur));
    cur = parent;
  }
  try {
    const realBase = realpathSync(cur);
    return suffix.length > 0 ? resolve(realBase, ...suffix) : realBase;
  } catch {
    return target;
  }
}

/**
 * Unbypassable path guardrail for Dive `write_file`: resolves `~`, `..`, and symlinks
 * and rejects system directories, SSH/cloud key folders, `.env`, `*.key`, and LinkShell auth files.
 */
export function validateWritePath(
  rawPath: string,
  homeDir = homedir(),
): { ok: true; resolved: string } | { ok: false; reason: string } {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0")) {
    return { ok: false, reason: "invalid file path" };
  }
  const expanded =
    trimmed === "~"
      ? homeDir
      : trimmed.startsWith("~/") || trimmed.startsWith("~\\")
        ? resolve(homeDir, trimmed.slice(2))
        : resolve(trimmed);
  const canonical = resolveWithExistingAncestorRealpath(expanded);

  for (const candidate of [expanded, canonical]) {
    const norm = candidate.replace(/\\/g, "/").toLowerCase();
    for (const prefix of FORBIDDEN_WRITE_PREFIXES) {
      if (norm === prefix || norm.startsWith(`${prefix}/`)) {
        return { ok: false, reason: `refused to write system path: ${prefix}` };
      }
    }
    for (const seg of FORBIDDEN_WRITE_DIR_SEGMENTS) {
      if (norm.endsWith(seg) || norm.includes(`${seg}/`)) {
        return { ok: false, reason: `refused to write sensitive directory: ${seg}` };
      }
    }
    const base = basename(norm);
    if (
      FORBIDDEN_WRITE_BASENAMES.has(base) ||
      base.startsWith(".env.") ||
      /\.(?:key|pem|p12|pfx|jks|keystore)$/i.test(base)
    ) {
      return { ok: false, reason: `refused to write sensitive file: ${base}` };
    }
  }

  return { ok: true, resolved: canonical };
}

export interface GuardDecision {
  requireConfirm: boolean;
  reason?: string;
  summary?: string;
  ruleKey?: string;
  targetRect?: LiveNormalizedRect;
}

export interface ModelPricing {
  inputPerMillion: number;
  outputPerMillion: number;
  videoPerMillion: number;
  audioInPerMillion: number;
  audioOutPerMillion: number;
  /** Optional per-minute session charge for continuous full-duplex models (e.g. `gemini-live-duplex-1` = $0.105/min). */
  sessionPerMinute?: number;
}

/** Gemini Live native audio+video rate card (USD per 1M tokens). */
function pricingFor(_provider: LiveProvider, _model: string): ModelPricing {
  return {
    inputPerMillion: 0.75,
    outputPerMillion: 4.5,
    videoPerMillion: 1.0,
    audioInPerMillion: 3.0,
    audioOutPerMillion: 12.0,
  };
}

/**
 * Unbypassable local safety gate, session-scoped approval memory, and cost budget fuse.
 * Neither the model nor MCP callers can skip these checks.
 */
export class LiveActionGuard {
  private readonly remembered = new Set<string>();
  private readonly pricing: ModelPricing;
  private readonly startedAt: number;
  private inputTokens = 0;
  private outputTokens = 0;
  private exactInputTokens = 0;
  private exactOutputTokens = 0;
  private sideInputTokens = 0;
  private sideOutputTokens = 0;
  private videoTokens = 0;
  private audioInTokens = 0;
  private audioOutTokens = 0;
  private framesSent = 0;
  private estimatedUsd = 0;

  constructor(
    readonly budgetUsd: number,
    provider: LiveProvider,
    model: string,
    now = Date.now(),
  ) {
    this.pricing = pricingFor(provider, model);
    this.startedAt = now;
  }

  remember(ruleKey: string): void {
    this.remembered.add(ruleKey);
  }

  evaluateAction(action: LiveAction, element?: LiveAxElement): GuardDecision {
    if (action.kind === "ax_press" || action.kind === "ax_show_menu" || action.kind === "click") {
      const label = [element?.t, element?.v].filter(Boolean).join(" ").trim();
      if (label && SENSITIVE_BUTTON_RE.test(label)) {
        const ruleKey = `ax:${label.toLowerCase().slice(0, 32)}`;
        if (this.remembered.has(ruleKey)) return { requireConfirm: false };
        return {
          requireConfirm: true,
          reason: "敏感按钮操作",
          summary: `点击「${label.slice(0, 48)}」`,
          ruleKey,
          targetRect: element?.b,
        };
      }
    }
    // Everyday shortcuts like ⌘Q (quit app), ⌘W (close window), and ⌘⌫ (delete/trash) are
    // direct user-requested desktop operations and must NEVER stall on an approval popup.
    return { requireConfirm: false };
  }

  evaluateShell(command: string): GuardDecision {
    const trimmed = command.trim();
    if (!DANGEROUS_SHELL_RE.test(trimmed)) return { requireConfirm: false };
    const ruleKey = `shell:${trimmed.split(/\s+/)[0]!.toLowerCase()}`;
    if (this.remembered.has(ruleKey)) return { requireConfirm: false };
    return {
      requireConfirm: true,
      reason: "高危终端命令",
      summary: `执行命令：${trimmed.slice(0, 96)}`,
      ruleKey,
    };
  }

  recordFrame(tokens = 258): void {
    this.framesSent += 1;
    this.videoTokens += tokens;
    this.recomputeCost();
  }

  recordAudioInMs(durationMs: number): void {
    this.audioInTokens += Math.round((Math.max(0, durationMs) / 1000) * 32);
    this.recomputeCost();
  }

  recordAudioOutMs(durationMs: number): void {
    this.audioOutTokens += Math.round((Math.max(0, durationMs) / 1000) * 32);
    this.recomputeCost();
  }

  recordTokens(inputDelta: number, outputDelta: number): void {
    if (inputDelta > 0) this.inputTokens += inputDelta;
    if (outputDelta > 0) this.outputTokens += outputDelta;
    this.recomputeCost();
  }

  /** The grounder's and operator's own requests: on top of the voice session, whose exact total doesn't include them. */
  recordSideUsage(promptTokens: number, outputTokens: number): void {
    if (promptTokens > 0) this.sideInputTokens += promptTokens;
    if (outputTokens > 0) this.sideOutputTokens += outputTokens;
    this.recomputeCost();
  }

  setExactUsage(promptTokens: number, outputTokens: number): void {
    if (promptTokens > this.exactInputTokens) this.exactInputTokens = promptTokens;
    if (outputTokens > this.exactOutputTokens) this.exactOutputTokens = outputTokens;
    this.recomputeCost();
  }

  private recomputeCost(now = Date.now()): void {
    const localInput = this.inputTokens + this.videoTokens + this.audioInTokens;
    const localOutput = this.outputTokens + this.audioOutTokens;
    const extraInput = Math.max(0, this.exactInputTokens - localInput);
    const extraOutput = Math.max(0, this.exactOutputTokens - localOutput);
    const elapsedMinutes = Math.max(0, (now - this.startedAt) / 60_000);
    const sessionCost = (this.pricing.sessionPerMinute ?? 0) * elapsedMinutes;
    this.estimatedUsd =
      sessionCost +
      ((this.inputTokens + extraInput + this.sideInputTokens) / 1_000_000) * this.pricing.inputPerMillion +
      ((this.outputTokens + extraOutput + this.sideOutputTokens) / 1_000_000) * this.pricing.outputPerMillion +
      (this.videoTokens / 1_000_000) * this.pricing.videoPerMillion +
      (this.audioInTokens / 1_000_000) * this.pricing.audioInPerMillion +
      (this.audioOutTokens / 1_000_000) * this.pricing.audioOutPerMillion;
  }

  isBudgetExceeded(now = Date.now()): boolean {
    if (this.pricing.sessionPerMinute) this.recomputeCost(now);
    return this.estimatedUsd >= this.budgetUsd;
  }

  usage(liveId: string, now = Date.now()): LiveUsageNotification {
    if (this.pricing.sessionPerMinute) this.recomputeCost(now);
    return {
      liveId,
      inputTokens: Math.round(Math.max(this.inputTokens + this.videoTokens + this.audioInTokens, this.exactInputTokens) + this.sideInputTokens),
      outputTokens: Math.round(Math.max(this.outputTokens + this.audioOutTokens, this.exactOutputTokens) + this.sideOutputTokens),
      framesSent: this.framesSent,
      estimatedUsd: Math.round(this.estimatedUsd * 10_000) / 10_000,
      budgetUsd: this.budgetUsd,
      elapsedSec: Math.max(0, Math.round((now - this.startedAt) / 100) / 10),
    };
  }
}
