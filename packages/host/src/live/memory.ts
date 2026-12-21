import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import {
  runDiveStartupScan,
  type DiveStartupScanOptions,
  type DiveStartupScanResult,
} from "./startup-scan.js";

// ── File Names & Hard Budgets ───────────────────────────────────────────

export const DIVE_MEMORY_MD_FILE = "dive-memory.md";
export const DIVE_MEMORY_JSON_FILE = "dive-memory.json";
export const DIVE_MEMORY_STATE_FILE = "dive-memory-state.json";

export const MAX_L0_TOKENS = 500;
export const MAX_L0_LINES = 32;
const MAX_L1_ENTRIES = 1000;
const MAX_L2_TOKENS = 260;
const MAX_L2_WINDOWS = 8;
const MAX_L2_SESSIONS = 6;
const CONSOLIDATE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const RECENCY_HALF_LIFE_MS = 14 * 24 * 60 * 60 * 1000;
const FILE_MODE = 0o600;

let atomicTmpCounter = 0;

// ── Public Types ────────────────────────────────────────────────────────

export type LiveMemoryEntryKind = "project" | "url" | "app" | "alias" | "preference" | "fact";
export type LiveMemoryEntrySource = "scan" | "verified_action" | "user" | "reflection";

export interface LiveMemoryEntry {
  id: string;
  kind: LiveMemoryEntryKind;
  title: string;
  value: string;
  aliases: string[];
  hitCount: number;
  lastUsedAt: number;
  createdAt: number;
  source: LiveMemoryEntrySource;
  confidence: number;
  pinned?: boolean;
  /** Internal classification hint for separating browser bookmarks from general URLs. */
  fromBookmark?: boolean;
}

export interface LiveMemoryScanSummary {
  projects: number;
  apps: number;
  urls: number;
  bookmarks: number;
}

export interface LiveMemoryState {
  prompted: boolean;
  optedIn: boolean;
  includeBookmarks: boolean;
  scanning: boolean;
  lastScanAt?: number;
  lastConsolidateAt?: number;
  lastUpdatedAt?: number;
  lastSummary?: LiveMemoryScanSummary;
  error?: string;
}

export interface LiveMemoryCounts {
  projects: number;
  apps: number;
  urls: number;
  bookmarks: number;
  total: number;
  entries: number;
  pinned: number;
  l0Tokens: number;
  l0Lines: number;
}

export interface LiveMemoryWireSnapshot {
  needsPrompt: boolean;
  prompted: boolean;
  optedIn: boolean;
  includeBookmarks: boolean;
  scanning: boolean;
  markdown: string;
  counts: {
    projects: number;
    apps: number;
    urls: number;
    bookmarks: number;
    total: number;
  };
  lastScanAt?: number;
  lastUpdatedAt?: number;
  error?: string;
}

export interface LiveMemorySnapshot extends LiveMemoryWireSnapshot {
  counts: LiveMemoryCounts;
  state: LiveMemoryState;
}

export interface LiveL2DisplayInfo {
  id: string;
  name: string;
  w: number;
  h: number;
  active?: boolean;
  builtin?: boolean;
}

export interface LiveL2WindowInfo {
  app: string;
  title?: string;
  bundleId?: string;
  displayId?: string;
  onActiveDisplay?: boolean;
  focused?: boolean;
}

export interface LiveL2SessionInfo {
  id: string;
  agent: string;
  title?: string;
  cwd: string;
  status?: string;
}

export interface LiveL2ContextSnapshot {
  frontApp?: string;
  displays?: LiveL2DisplayInfo[];
  windows?: LiveL2WindowInfo[];
  sessions?: LiveL2SessionInfo[];
  chromeProfiles?: string[];
}

export interface LiveMemoryRecallHit {
  id: string;
  kind: LiveMemoryEntryKind | "l0_line";
  title: string;
  value: string;
  aliases: string[];
  score: number;
  source: LiveMemoryEntrySource | "l0";
  pinned?: boolean;
}

export interface RecordVerifiedFactInput {
  kind: LiveMemoryEntryKind;
  title: string;
  value: string;
  aliases?: string[];
  source?: LiveMemoryEntrySource;
  confidence?: number;
  pinned?: boolean;
  fromBookmark?: boolean;
  now?: number;
}

export interface ReflectTranscriptTurn {
  role: "user" | "assistant";
  text: string;
  ts?: number;
  privacyPaused?: boolean;
}

export interface VerifiedActionRecord {
  tool: string;
  args: Record<string, unknown>;
  ok: boolean;
  result?: unknown;
  ts?: number;
  userCorrected?: boolean;
}

export interface ReflectSessionInput {
  transcript: ReflectTranscriptTurn[];
  verifiedActions: VerifiedActionRecord[];
  hadPrivacyPause?: boolean;
  llmReflect?: (prompt: string) => Promise<string | undefined>;
  now?: number;
}

export interface ReflectSessionResult {
  added: number;
  updated: number;
  skippedPrivacy: boolean;
  consolidated: boolean;
}

export interface DiveMemoryHubLike {
  listSessions(options: { limit?: number; includeArchived?: boolean }): {
    sessions: Array<{ id: string; agent: string; title?: string; cwd: string; status?: string; updatedAt?: number }>;
  };
  listProjects?(
    limit?: number,
  ): Promise<Array<{ cwd: string; name: string; lastActiveAt: number; sessionCount: number; branch?: string }>>;
}

export interface LiveMemoryStoreOptions {
  home: string;
  hub?: DiveMemoryHubLike;
  now?: () => number;
  onUpdate?: (snapshot: LiveMemorySnapshot) => void;
}

export interface StartBackgroundScanOptions {
  includeBookmarks?: boolean;
  hub?: DiveMemoryHubLike;
  llmDistill?: (rawSummary: string) => Promise<string | undefined>;
  onUpdate?: (snapshot: LiveMemorySnapshot) => void;
  /** Optional scan overrides (used primarily in deterministic unit tests). */
  scanOptions?: Omit<DiveStartupScanOptions, "home" | "includeBookmarks" | "hub" | "llmDistill" | "store">;
}

interface DiveMemoryIndexFile {
  version: 1;
  updatedAt: number;
  entries: LiveMemoryEntry[];
}

// ── Privacy & Secret Guardrails ─────────────────────────────────────────

const PEM_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gi;
const SECRET_TOKEN_PATTERNS: RegExp[] = [
  /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bAQ\.[A-Za-z0-9_.-]{16,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi,
  /\bBasic\s+[A-Za-z0-9+/]{12,}={0,2}\b/gi,
];

const SECRET_ASSIGNMENT_RE =
  /(\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret[_-]?key|client[_-]?secret|private[_-]?key|password|passwd|pwd|bearer|token|secret)\b\s*[:=]\s*["']?)([^\s"',;}{]{4,})(["']?)/gi;

const URL_CREDENTIALS_RE = /\b(https?:\/\/)([^/\s@:]+:[^/\s@]+)@/gi;
const URL_QUERY_SECRET_RE = /\b(https?:\/\/[^\s"'<>?#]+)\?[^\s"'<>#]*(?:token|key|secret|auth|password|passwd|code|session|sig|jwt|credential)[^\s"'<>#]*/gi;

const SENSITIVE_FILE_RE =
  /(?:^|[\s/\\"'`(]|\[)(?:\.env(?:\.[A-Za-z0-9_.-]+)?|[^/\s\\"'`]+\.(?:key|pem|p12|pfx|jks|keystore)|auth\.json|identity\.json|paired-devices\.json|credentials\.json|secrets\.json|id_rsa(?:\.pub)?|id_ed25519(?:\.pub)?|\.netrc|\.npmrc|\.pypirc)(?:$|[\s"'`),;:\]])/i;

const PASSWORD_MANAGER_RE =
  /\b(?:1password|bitwarden|keepass(?:xc)?|lastpass|dashlane|enpass|nordpass|roboform|keychain\s*access)\b|钥匙串访问/i;

const SENSITIVE_HOST_PATTERNS: RegExp[] = [
  /(?:^|\.)(?:alipay|paypal|tenpay|unionpay|venmo|wise|coinbase|binance|okx|kraken|fidelity|schwab|robinhood|chase|wellsfargo|citibank|bankofamerica|hsbc|icbc|cmbchina|ccb|abchina|bankcomm|spdb|citicbank|boc)\.(?:com(?:\.cn)?|cn|net|org|io|co\.uk)$/i,
  /^pay\.weixin\.qq\.com$/i,
  /(?:^|\.)(?:1password|bitwarden|lastpass|dashlane|keepass|okta|auth0)\.(?:com|io|org|net)$/i,
  /^accounts\.google\.com$/i,
  /^login\.microsoftonline\.com$/i,
  /^login\.live\.com$/i,
  /^(?:appleid|idmsa)\.apple\.com$/i,
  /^(?:checkout|billing|pay|payment|bank|ebank|onlinebanking|mybank|auth|oauth|login|signin|sso|idp|vault)\./i,
  /(?:^|\.)(?:stripe\.com)$/i,
];

const SENSITIVE_URL_PATH_RE =
  /\/(?:login|log-in|signin|sign-in|signup|sign-up|logout|oauth2?|authorize|sso|saml|mfa|2fa|totp|password|reset-password|forgot-password|checkout|payment|payments|pay|billing|invoice|invoices|wallet|bank|banking|transfer|vault|secrets|tokens|api-keys|apikeys|credentials|auth|account\/security)(?:\/|$)/i;

const SENSITIVE_ENTRY_SECRET_PATTERNS: RegExp[] = [
  PEM_PRIVATE_KEY_RE,
  /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/,
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
  /\bAQ\.[A-Za-z0-9_.-]{16,}\b/,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
  /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/i,
  /\bBasic\s+[A-Za-z0-9+/]{12,}={0,2}\b/i,
  /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret[_-]?key|client[_-]?secret|private[_-]?key|password|passwd|pwd)\b\s*[:=]\s*\S+/i,
  /(?:密码|口令|验证码|银行卡|卡号|cvv)\s*[:：=]?\s*[A-Za-z0-9!@#$%^&*_.-]{4,}/i,
];

const CJK_CHAR_RE = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/;
const PIN_TAG_RE = /\[pin\]/i;

/** Conservative token estimator for mixed CJK + English + URLs. */
export function estimateTokens(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  let cjkCount = 0;
  let nonCjkNonSpace = 0;
  let inWord = false;
  let nonCjkWords = 0;
  for (const ch of trimmed) {
    if (CJK_CHAR_RE.test(ch)) {
      cjkCount += 1;
      inWord = false;
    } else if (/\s/.test(ch)) {
      inWord = false;
    } else {
      nonCjkNonSpace += 1;
      if (!inWord) {
        nonCjkWords += 1;
        inWord = true;
      }
    }
  }
  return Math.ceil(cjkCount * 1.2 + Math.max(nonCjkNonSpace / 4, nonCjkWords * 1.2));
}

/** Checks whether a URL points to a banking, payment, auth, credentialed, or disallowed location. */
export function isSensitiveUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return true;
  if (URL_CREDENTIALS_RE.test(trimmed)) {
    URL_CREDENTIALS_RE.lastIndex = 0;
    return true;
  }
  URL_CREDENTIALS_RE.lastIndex = 0;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return true;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return true;
  if (parsed.username || parsed.password) return true;
  const host = parsed.hostname.toLowerCase();
  if (!host) return true;
  if (SENSITIVE_HOST_PATTERNS.some((re) => re.test(host))) return true;
  if (SENSITIVE_URL_PATH_RE.test(parsed.pathname.toLowerCase())) return true;
  return false;
}

/**
 * Normalizes an http(s) URL to clean `origin + path` (stripping query strings and fragments).
 * Returns `undefined` for malformed, non-http(s), credentialed, or sensitive auth/payment URLs.
 */
export function sanitizeUrl(rawUrl: string): string | undefined {
  const trimmed = rawUrl.trim();
  if (!trimmed) return undefined;
  if (isSensitiveUrl(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    const pathname = parsed.pathname.replace(/\/+$/, "");
    return pathname ? `${parsed.origin}${pathname}` : parsed.origin;
  } catch {
    return undefined;
  }
}

/** Redacts API keys, tokens, credentials, sensitive query strings, and secret file refs from text. */
export function scrubSensitiveText(text: string): string {
  if (!text) return "";
  let out = text.replace(PEM_PRIVATE_KEY_RE, "[REDACTED]");
  out = out.replace(URL_CREDENTIALS_RE, "$1[REDACTED]@");
  out = out.replace(URL_QUERY_SECRET_RE, "$1");
  for (const pattern of SECRET_TOKEN_PATTERNS) {
    pattern.lastIndex = 0;
    out = out.replace(pattern, "[REDACTED]");
  }
  out = out.replace(SECRET_ASSIGNMENT_RE, "$1[REDACTED]$3");
  // Redact explicit references to sensitive credential files while preserving benign text around them.
  out = out.replace(
    /(^|[\s"'`(]|\[)((?:[^\s"'`()[\]]*[/\\])?(?:\.env(?:\.[A-Za-z0-9_.-]+)?|[^\s"'`()[\]/\\]+\.(?:key|pem|p12|pfx|jks)|auth\.json|identity\.json|paired-devices\.json|credentials\.json|secrets\.json|id_rsa|id_ed25519|\.netrc|\.npmrc))(?=$|[\s"'`),;:\]])/gi,
    "$1[REDACTED_FILE]",
  );
  return out;
}

/** Returns `true` if a candidate memory entry contains secrets, credential files, or sensitive URLs/apps. */
export function isSensitiveEntry(entry: {
  kind?: string;
  title?: string;
  value?: string;
  aliases?: string[];
}): boolean {
  const fields = [entry.title ?? "", entry.value ?? "", ...(entry.aliases ?? [])];
  const combined = fields.join(" ");
  if (!combined.trim()) return true;

  for (const pattern of SENSITIVE_ENTRY_SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    if (pattern.test(combined)) return true;
  }
  if (SENSITIVE_FILE_RE.test(combined)) return true;
  if (PASSWORD_MANAGER_RE.test(combined)) return true;

  // Reject banking/payment/auth URLs or malformed URLs when kind is url or value looks like a URL.
  const value = (entry.value ?? "").trim();
  if (entry.kind === "url") {
    if (!sanitizeUrl(value)) return true;
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    if (isSensitiveUrl(value)) return true;
  }

  // Reject any inline sensitive URLs inside title or aliases as well.
  const embeddedUrls = combined.match(/\bhttps?:\/\/[^\s"'<>]+/gi);
  if (embeddedUrls && embeddedUrls.some((u) => isSensitiveUrl(u))) return true;

  // Reject explicit Chinese/English secret/bank titles even without values.
  if (/\b(?:passwords?|vault|bank\s*account|credit\s*card|private\s*key)\b|网银|银行卡|支付密码|密码管理器/i.test(combined)) {
    return true;
  }

  return false;
}

// ── Internal Helpers ────────────────────────────────────────────────────

function defaultState(): LiveMemoryState {
  return {
    prompted: false,
    optedIn: false,
    includeBookmarks: false,
    scanning: false,
  };
}

function writeFileSecureAtomic(filePath: string, content: string): void {
  const dir = join(filePath, "..");
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${++atomicTmpCounter}`;
  try {
    writeFileSync(tmpPath, content, { encoding: "utf8", mode: FILE_MODE });
    chmodSync(tmpPath, FILE_MODE);
    renameSync(tmpPath, filePath);
    chmodSync(filePath, FILE_MODE);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failures.
    }
    throw err;
  }
}

function normalizeTextKey(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

function normalizeEntryValue(kind: LiveMemoryEntryKind, rawValue: string): string | undefined {
  const scrubbed = scrubSensitiveText(rawValue).trim();
  if (!scrubbed || scrubbed.includes("[REDACTED")) return undefined;
  if (kind === "url") return sanitizeUrl(scrubbed);
  if (kind === "project") return scrubbed.replace(/\/+$/, "") || "/";
  return scrubbed.replace(/\s+/g, " ");
}

function cleanSingleLine(text: string, maxLen = 140): string {
  const compact = scrubSensitiveText(text).replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
  return compact.length <= maxLen ? compact : `${compact.slice(0, maxLen - 1)}…`;
}

function makeEntryId(kind: LiveMemoryEntryKind, title: string, value: string): string {
  const digest = createHash("sha256")
    .update(`${kind}\0${normalizeTextKey(title)}\0${normalizeTextKey(value)}`)
    .digest("hex")
    .slice(0, 12);
  return `${kind}_${digest}`;
}

function dedupeAliases(aliases: string[], exclude: string[] = []): string[] {
  const blocked = new Set(exclude.map((s) => normalizeTextKey(s)).filter(Boolean));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of aliases) {
    const cleaned = cleanSingleLine(raw, 64);
    if (!cleaned || cleaned.includes("[REDACTED")) continue;
    const key = normalizeTextKey(cleaned);
    if (!key || blocked.has(key) || seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= 12) break;
  }
  return out;
}

const SOURCE_PRECEDENCE: Record<LiveMemoryEntrySource, number> = {
  scan: 1,
  reflection: 2,
  verified_action: 3,
  user: 4,
};

const SOURCE_WEIGHT: Record<LiveMemoryEntrySource, number> = {
  scan: 1.0,
  reflection: 1.5,
  verified_action: 2.2,
  user: 3.0,
};

function computeEntryRank(entry: LiveMemoryEntry, now: number): number {
  const ageMs = Math.max(0, now - entry.lastUsedAt);
  const recencyDecay = Math.max(0.08, Math.pow(0.5, ageMs / RECENCY_HALF_LIFE_MS));
  const sourceWeight = SOURCE_WEIGHT[entry.source] ?? 1.0;
  const bookmarkFactor = entry.fromBookmark && entry.source === "scan" ? 0.65 : 1.0;
  const confidence = Math.min(1, Math.max(0.2, entry.confidence));
  const hitFactor = Math.max(1, entry.hitCount + 1);
  return hitFactor * recencyDecay * sourceWeight * bookmarkFactor * confidence;
}

function extractPinnedLines(markdown: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const rawLine of markdown.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || !PIN_TAG_RE.test(trimmed)) continue;
    const cleaned = cleanSingleLine(trimmed, 160);
    if (!cleaned || cleaned.includes("[REDACTED")) continue;
    if (isSensitiveEntry({ kind: "fact", title: cleaned, value: cleaned })) continue;
    const normalized = cleaned.startsWith("- ") ? cleaned : `- ${cleaned}`;
    const key = normalizeTextKey(normalized);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(normalized);
  }
  return out;
}

function formatEntryL0Line(entry: LiveMemoryEntry): string {
  const pinPrefix = entry.pinned ? "[pin] " : "";
  const topAliases = entry.aliases
    .filter((a) => normalizeTextKey(a) !== normalizeTextKey(entry.title) && normalizeTextKey(a) !== normalizeTextKey(entry.value))
    .slice(0, 2);
  const aliasPart = topAliases.length ? ` (${topAliases.join("/")})` : "";
  if (entry.kind === "app") {
    return `- ${pinPrefix}${entry.title}${aliasPart}`;
  }
  if (entry.kind === "preference" || entry.kind === "fact") {
    if (normalizeTextKey(entry.title) === normalizeTextKey(entry.value)) {
      return `- ${pinPrefix}${entry.value}`;
    }
    return `- ${pinPrefix}${entry.title}: ${entry.value}`;
  }
  return `- ${pinPrefix}${entry.title}${aliasPart}: ${entry.value}`;
}

function enforceL0Budget(markdown: string): string {
  const rawLines = markdown
    .split(/\r?\n/)
    .map((line) => scrubSensitiveText(line).trimEnd())
    .filter((line, idx, arr) => !(line.trim() === "" && (idx === 0 || arr[idx - 1]?.trim() === "")));

  // Separate pinned lines so pinned rules are never evicted before non-pinned lines.
  const pinnedLines: string[] = [];
  const nonPinnedLines: string[] = [];
  for (const line of rawLines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (PIN_TAG_RE.test(trimmed)) pinnedLines.push(trimmed);
    else nonPinnedLines.push(trimmed);
  }

  const kept: string[] = [];
  let tokenCount = 0;

  const tryPush = (line: string): boolean => {
    if (kept.length >= MAX_L0_LINES) return false;
    const nextText = kept.length ? `${kept.join("\n")}\n${line}` : line;
    const nextTokens = estimateTokens(nextText);
    if (nextTokens > MAX_L0_TOKENS) return false;
    kept.push(line);
    tokenCount = nextTokens;
    return true;
  };

  // Preserve original relative order if it already fits within budget.
  const compactAll = rawLines
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !isSensitiveEntry({ kind: "fact", title: l, value: l }));
  const fullJoined = compactAll.join("\n");
  if (compactAll.length <= MAX_L0_LINES && estimateTokens(fullJoined) <= MAX_L0_TOKENS) {
    return fullJoined ? `${fullJoined}\n` : "";
  }

  // Otherwise prioritize header (if present), then ALL pinned lines, then remaining lines.
  const firstLine = nonPinnedLines[0];
  if (firstLine?.startsWith("# ")) {
    tryPush(firstLine);
    nonPinnedLines.shift();
  }
  for (const pin of pinnedLines) {
    if (isSensitiveEntry({ kind: "fact", title: pin, value: pin })) continue;
    tryPush(pin);
  }
  for (const line of nonPinnedLines) {
    if (kept.length >= MAX_L0_LINES || tokenCount >= MAX_L0_TOKENS) break;
    if (isSensitiveEntry({ kind: "fact", title: line, value: line })) continue;
    tryPush(line);
  }
  return kept.length ? `${kept.join("\n")}\n` : "";
}

// ── Query Tokenization for <15ms Bilingual Recall ───────────────────────

const CJK_FILLER_RE = /(?:帮我|请|一下|打开|看看|查看|进入|访问|搜索|找一下|查找|的|官网|网站|主页|页面|项目|仓库|工程|代码|目录|软件|应用)/g;

function tokenizeQuery(raw: string): { normalized: string; core: string; tokens: string[] } {
  const normalized = normalizeTextKey(scrubSensitiveText(raw));
  if (!normalized) return { normalized: "", core: "", tokens: [] };

  const tokens = new Set<string>();
  // Latin / numeric words
  for (const m of normalized.matchAll(/[a-z0-9][a-z0-9._-]{0,}/g)) {
    const word = m[0];
    if (word.length >= 2) tokens.add(word);
    // Split hyphen/dot/underscore compound names like `claude-remote` or `api.itool.tech`
    for (const part of word.split(/[._-]+/)) {
      if (part.length >= 2) tokens.add(part);
    }
  }

  // CJK segments + stripped core + bigrams
  for (const m of normalized.matchAll(/[\u3400-\u9fff]+/g)) {
    const seg = m[0];
    if (seg.length >= 2) tokens.add(seg);
    const stripped = seg.replace(CJK_FILLER_RE, "").trim();
    if (stripped.length >= 2) tokens.add(stripped);
    const source = stripped.length >= 2 ? stripped : seg;
    for (let i = 0; i + 2 <= source.length; i += 1) {
      tokens.add(source.slice(i, i + 2));
    }
  }

  const core = normalized.replace(CJK_FILLER_RE, " ").replace(/\s+/g, " ").trim();
  if (core.length >= 2) tokens.add(core);

  return { normalized, core, tokens: [...tokens] };
}

function queryKindBoost(normalizedQuery: string, kind: LiveMemoryEntryKind): number {
  if (kind === "url" && /(?:官网|网站|网页|主页|链接|网址|url|site|web|docs|文档)/i.test(normalizedQuery)) return 14;
  if (kind === "project" && /(?:项目|仓库|工程|代码|目录|repo|project|git|workspace)/i.test(normalizedQuery)) return 14;
  if (kind === "app" && /(?:软件|应用|app|打开)/i.test(normalizedQuery)) return 8;
  return 0;
}

// ── Ephemeral Chatter Filter & Explicit User Fact Extractor ─────────────

const EPHEMERAL_CHATTER_RE = /^(?:你好|嗨|hi|hello|谢谢|好的|收到|没事|再见|拜拜|嗯|哦|今天天气|现在几点|几点了)/i;

function extractUserStatements(text: string): RecordVerifiedFactInput[] {
  const cleaned = cleanSingleLine(text, 240);
  if (!cleaned || cleaned.includes("[REDACTED") || EPHEMERAL_CHATTER_RE.test(cleaned)) return [];

  const out: RecordVerifiedFactInput[] = [];

  // Pattern 1: "<Name> 官网是 https://..." or "<Name> URL is https://..."
  const urlMatch = cleaned.match(
    /(?:记住[:：，,\s]*)?([\u4e00-\u9fffA-Za-z0-9_.\- ]{2,32}?)\s*(?:的)?(?:官网|网站|主页|地址|链接|url|homepage)\s*(?:是|为|改成|改为|is|:|=)\s*(https?:\/\/[^\s，,。]+)/i,
  );
  if (urlMatch?.[1] && urlMatch[2]) {
    const rawName = urlMatch[1].trim();
    const cleanUrl = sanitizeUrl(urlMatch[2]);
    if (rawName && cleanUrl) {
      out.push({
        kind: "url",
        title: `${rawName}官网`,
        value: cleanUrl,
        aliases: [rawName],
        source: "user",
        confidence: 1.0,
      });
    }
  }

  // Pattern 2: "<Alias> 就是 / 指的是 <Target>" — guarded against casual spoken Chinese fillers
  // (e.g. "你我让你输入就是你直接在这个终端里面输入那个命令" or "LinkShape就是我自己的那个开源项目").
  const CONVERSATIONAL_LEFT_RE =
    /^(?:你|我|他|她|它|咱|这|那|这个|那个|这里|那里|现在|然后|所以|因为|如果|其实|意思|问题|操作|电脑|屏幕|终端|浏览器|窗口)|(?:让你|帮我|给我|直接|一下|怎么|什么|为什么|不是|不要|可以|应该|需要|已经|刚才|刚刚)/;
  const CONVERSATIONAL_RIGHT_RE =
    /^(?:你直接|你帮我|请你|我让你|我自己的|我这边|就是|然后|不要|怎么|什么|应该|可以直接)/;
  const aliasMatch = cleaned.match(
    /(记住[:：，,\s]*)?([\u4e00-\u9fffA-Za-z0-9_.-]{2,24})\s*(就是|指的是|其实是|别名是|alias(?:es)?\s+(?:for|is))\s*([\u4e00-\u9fffA-Za-z0-9_.\- /]{2,64})/i,
  );
  if (aliasMatch?.[2] && aliasMatch[3] && aliasMatch[4]) {
    const hasRememberPrefix = Boolean(aliasMatch[1]);
    const connector = aliasMatch[3].trim().toLowerCase();
    const left = aliasMatch[2].trim();
    const right = aliasMatch[4].replace(/[。！!？?]+$/, "").trim();
    const isBareJiushi = !hasRememberPrefix && (connector === "就是" || connector === "其实是");
    const looksConversational =
      CONVERSATIONAL_LEFT_RE.test(left) ||
      CONVERSATIONAL_RIGHT_RE.test(right) ||
      (isBareJiushi &&
        (cleaned.length > 36 || left.length > 14 || right.length > 24 || /[你我他她]|那个|这个|直接|里面/.test(`${left} ${right}`)));
    if (left && right && !looksConversational && normalizeTextKey(left) !== normalizeTextKey(right)) {
      out.push({
        kind: "alias",
        title: left,
        value: right,
        aliases: [left, right],
        source: "user",
        confidence: 0.98,
      });
    }
  }

  // Pattern 3: Explicit remember/preference directive: "记住..." / "以后..." / "remember that..."
  const prefMatch = cleaned.match(/^(?:请)?(记住|以后|默认|习惯|remember(?:\s+that)?|always|prefer)\s*[:：，,\s]*(.{4,120})$/i);
  if (prefMatch?.[1] && prefMatch[2] && out.length === 0) {
    const trigger = prefMatch[1].toLowerCase();
    const rawBody = prefMatch[2].trim();
    const isQuestion = !trigger.startsWith("记住") && !trigger.startsWith("remember") && /[？?]$|[吗呢]$/.test(rawBody);
    const statement = rawBody.replace(/[。！!]+$/, "").trim();
    if (statement && !isQuestion && !isSensitiveEntry({ kind: "preference", title: statement, value: statement })) {
      out.push({
        kind: "preference",
        title: statement.slice(0, 48),
        value: statement,
        source: "user",
        confidence: 1.0,
      });
    }
  }

  return out;
}

function inferTitleFromUrl(cleanUrl: string): string {
  try {
    const u = new URL(cleanUrl);
    return u.hostname.replace(/^www\./i, "");
  } catch {
    return cleanUrl;
  }
}

// ── LiveMemoryStore ─────────────────────────────────────────────────────

export class LiveMemoryStore {
  readonly home: string;
  readonly mdPath: string;
  readonly jsonPath: string;
  readonly statePath: string;

  private readonly hub?: DiveMemoryHubLike;
  private readonly nowFn: () => number;
  private readonly onUpdate?: (snapshot: LiveMemorySnapshot) => void;

  private state: LiveMemoryState;
  private entries: LiveMemoryEntry[] = [];
  private markdown = "";
  private activeScan: Promise<DiveStartupScanResult> | null = null;
  private scanListeners = new Set<(snapshot: LiveMemorySnapshot) => void>();

  constructor(options: LiveMemoryStoreOptions) {
    this.home = options.home;
    this.mdPath = join(this.home, DIVE_MEMORY_MD_FILE);
    this.jsonPath = join(this.home, DIVE_MEMORY_JSON_FILE);
    this.statePath = join(this.home, DIVE_MEMORY_STATE_FILE);
    this.hub = options.hub;
    this.nowFn = options.now ?? (() => Date.now());
    this.onUpdate = options.onUpdate;
    this.state = defaultState();
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    // Load state
    if (existsSync(this.statePath)) {
      try {
        const raw = JSON.parse(readFileSync(this.statePath, "utf8")) as Partial<LiveMemoryState>;
        this.state = {
          prompted: Boolean(raw.prompted),
          optedIn: Boolean(raw.optedIn),
          includeBookmarks: Boolean(raw.includeBookmarks),
          // Never stay stuck in `scanning: true` after a crash or restart.
          scanning: false,
          lastScanAt: typeof raw.lastScanAt === "number" ? raw.lastScanAt : undefined,
          lastConsolidateAt: typeof raw.lastConsolidateAt === "number" ? raw.lastConsolidateAt : undefined,
          lastUpdatedAt: typeof raw.lastUpdatedAt === "number" ? raw.lastUpdatedAt : undefined,
          lastSummary: raw.lastSummary && typeof raw.lastSummary === "object"
            ? {
                projects: Number(raw.lastSummary.projects) || 0,
                apps: Number(raw.lastSummary.apps) || 0,
                urls: Number(raw.lastSummary.urls) || 0,
                bookmarks: Number(raw.lastSummary.bookmarks) || 0,
              }
            : undefined,
          error: typeof raw.error === "string" ? scrubSensitiveText(raw.error) : undefined,
        };
      } catch {
        this.state = defaultState();
      }
    }

    // Load L1 JSON entries
    if (existsSync(this.jsonPath)) {
      try {
        const raw = JSON.parse(readFileSync(this.jsonPath, "utf8")) as Partial<DiveMemoryIndexFile> | LiveMemoryEntry[];
        const list = Array.isArray(raw) ? raw : Array.isArray(raw.entries) ? raw.entries : [];
        const safe: LiveMemoryEntry[] = [];
        for (const item of list) {
          if (!item || typeof item !== "object") continue;
          if (typeof item.title !== "string" || typeof item.value !== "string") continue;
          if (isSensitiveEntry(item)) continue;
          const kind: LiveMemoryEntryKind =
            item.kind === "project" ||
            item.kind === "url" ||
            item.kind === "app" ||
            item.kind === "alias" ||
            item.kind === "preference" ||
            item.kind === "fact"
              ? item.kind
              : "fact";
          const normalizedValue = normalizeEntryValue(kind, item.value);
          if (!normalizedValue) continue;
          safe.push({
            id: typeof item.id === "string" && item.id ? item.id : makeEntryId(kind, item.title, normalizedValue),
            kind,
            title: cleanSingleLine(item.title, 80),
            value: normalizedValue,
            aliases: dedupeAliases(Array.isArray(item.aliases) ? item.aliases.map(String) : []),
            hitCount: typeof item.hitCount === "number" && item.hitCount >= 0 ? Math.floor(item.hitCount) : 0,
            lastUsedAt: typeof item.lastUsedAt === "number" ? item.lastUsedAt : this.nowFn(),
            createdAt: typeof item.createdAt === "number" ? item.createdAt : this.nowFn(),
            source:
              item.source === "scan" ||
              item.source === "verified_action" ||
              item.source === "user" ||
              item.source === "reflection"
                ? item.source
                : "scan",
            confidence: typeof item.confidence === "number" ? Math.min(1, Math.max(0.1, item.confidence)) : 0.7,
            pinned: Boolean(item.pinned) || undefined,
            fromBookmark: Boolean(item.fromBookmark) || undefined,
          });
        }
        this.entries = safe;
      } catch {
        this.entries = [];
      }
    }

    // Load L0 markdown
    if (existsSync(this.mdPath)) {
      try {
        this.markdown = readFileSync(this.mdPath, "utf8");
      } catch {
        this.markdown = "";
      }
    }
  }

  private persistState(): void {
    writeFileSecureAtomic(this.statePath, `${JSON.stringify(this.state, null, 2)}\n`);
  }

  private persistEntries(): void {
    const payload: DiveMemoryIndexFile = {
      version: 1,
      updatedAt: this.nowFn(),
      entries: this.entries,
    };
    writeFileSecureAtomic(this.jsonPath, `${JSON.stringify(payload, null, 2)}\n`);
  }

  private persistMarkdown(): void {
    writeFileSecureAtomic(this.mdPath, this.markdown);
  }

  private computeCounts(): LiveMemoryCounts {
    let projects = 0;
    let apps = 0;
    let urls = 0;
    let bookmarks = 0;
    let pinned = 0;
    for (const entry of this.entries) {
      if (entry.pinned) pinned += 1;
      if (entry.kind === "project") projects += 1;
      else if (entry.kind === "app") apps += 1;
      else if (entry.kind === "url") {
        if (entry.fromBookmark) bookmarks += 1;
        else urls += 1;
      }
    }
    const l0Lines = this.markdown
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0).length;
    return {
      projects,
      apps,
      urls,
      bookmarks,
      total: this.entries.length,
      entries: this.entries.length,
      pinned,
      l0Tokens: estimateTokens(this.markdown),
      l0Lines,
    };
  }

  private emitUpdate(extraListener?: (snapshot: LiveMemorySnapshot) => void): LiveMemorySnapshot {
    const snapshot = this.getSnapshot();
    try {
      this.onUpdate?.(snapshot);
    } catch {
      // Never break store operations due to observer errors.
    }
    if (extraListener && extraListener !== this.onUpdate) {
      try {
        extraListener(snapshot);
      } catch {
        // Ignore observer errors.
      }
    }
    return snapshot;
  }

  /** Returns current memory state, L0 markdown, entity counts, and whether first-run Opt-In prompt is needed. */
  getSnapshot(): LiveMemorySnapshot {
    const counts = this.computeCounts();
    const stateCopy: LiveMemoryState = {
      ...this.state,
      lastSummary: this.state.lastSummary ? { ...this.state.lastSummary } : undefined,
    };
    const needsPrompt = !stateCopy.prompted && !this.markdown.trim();
    return {
      needsPrompt,
      prompted: stateCopy.prompted,
      optedIn: stateCopy.optedIn,
      includeBookmarks: stateCopy.includeBookmarks,
      scanning: stateCopy.scanning,
      markdown: this.markdown,
      counts,
      lastScanAt: stateCopy.lastScanAt,
      lastUpdatedAt: stateCopy.lastUpdatedAt,
      error: stateCopy.error,
      state: stateCopy,
    };
  }

  /** Returns the strict `@linkshell/wire` `LiveMemorySnapshot` payload without extra internal fields. */
  toWireSnapshot(): LiveMemoryWireSnapshot {
    const s = this.getSnapshot();
    return {
      needsPrompt: s.needsPrompt,
      prompted: s.prompted,
      optedIn: s.optedIn,
      includeBookmarks: s.includeBookmarks,
      scanning: s.scanning,
      markdown: s.markdown,
      counts: {
        projects: s.counts.projects,
        apps: s.counts.apps,
        urls: s.counts.urls,
        bookmarks: s.counts.bookmarks,
        total: s.counts.total,
      },
      ...(s.lastScanAt !== undefined ? { lastScanAt: s.lastScanAt } : {}),
      ...(s.lastUpdatedAt !== undefined ? { lastUpdatedAt: s.lastUpdatedAt } : {}),
      ...(s.error !== undefined ? { error: s.error } : {}),
    };
  }

  /** Returns read-only shallow snapshot of L1 entries (for scanners & diagnostics). */
  listEntries(): LiveMemoryEntry[] {
    return this.entries.map((entry) => ({ ...entry, aliases: [...entry.aliases] }));
  }

  /**
   * Builds the system-prompt memory block: L0 `dive-memory.md` (<= 500 tokens)
   * plus a compact `<30ms` L2 live snapshot of open windows & active Claude/Codex sessions.
   */
  getPromptContext(l2Snapshot?: LiveL2ContextSnapshot): string {
    const blocks: string[] = [];

    const l0 = this.markdown.trim();
    if (l0) {
      blocks.push(`[Personal Memory — L0]\n${l0}`);
    }

    const l2Lines: string[] = [];
    if (l2Snapshot?.displays?.length) {
      const displaySummary = l2Snapshot.displays
        .slice(0, 4)
        .map((d) => {
          const name = cleanSingleLine(d.name, 28) || `Display ${d.id}`;
          const tag = d.active ? "当前观看" : "副屏";
          const kind = d.builtin ? "内置" : "外接";
          return `Display ${d.id} ${name}(${kind} ${d.w}×${d.h})[${tag}]`;
        })
        .join(" | ");
      if (displaySummary) {
        l2Lines.push(`- 显示器: ${displaySummary}`);
      }
    }
    if (l2Snapshot?.frontApp) {
      const app = cleanSingleLine(l2Snapshot.frontApp, 64);
      if (app && !PASSWORD_MANAGER_RE.test(app)) {
        l2Lines.push(`- 前台应用: ${app}`);
      }
    }

    if (l2Snapshot?.windows?.length) {
      const safeWindows: string[] = [];
      for (const win of l2Snapshot.windows) {
        if (safeWindows.length >= MAX_L2_WINDOWS) break;
        const app = cleanSingleLine(win.app, 40);
        if (!app || PASSWORD_MANAGER_RE.test(app)) continue;
        const offDisplayTag = win.onActiveDisplay === false ? "[副屏]" : "";
        const title = win.title ? cleanSingleLine(win.title, 48) : "";
        if (title && isSensitiveEntry({ kind: "fact", title, value: title })) {
          safeWindows.push(`${app}${offDisplayTag}`);
        } else {
          safeWindows.push(title ? `${app}${offDisplayTag} (${title})` : `${app}${offDisplayTag}`);
        }
      }
      if (safeWindows.length) {
        l2Lines.push(`- 当前窗口: ${safeWindows.join(" | ")}`);
      }
    }

    let sessions = l2Snapshot?.sessions;
    if (!sessions && this.hub) {
      try {
        const listed = this.hub.listSessions({ limit: MAX_L2_SESSIONS, includeArchived: false });
        sessions = listed.sessions.map((s) => ({
          id: s.id,
          agent: s.agent,
          title: s.title,
          cwd: s.cwd,
          status: s.status,
        }));
      } catch {
        sessions = [];
      }
    }

    if (sessions?.length) {
      for (const session of sessions.slice(0, MAX_L2_SESSIONS)) {
        const cwd = cleanSingleLine(session.cwd, 80);
        if (!cwd || isSensitiveEntry({ kind: "project", title: cwd, value: cwd })) continue;
        const proj = basename(cwd) || cwd;
        const title = session.title ? cleanSingleLine(session.title, 44) : "";
        const safeTitle = title && !isSensitiveEntry({ kind: "fact", title, value: title }) ? ` "${title}"` : "";
        const status = session.status ? ` [${session.status}]` : "";
        l2Lines.push(`- 活跃会话(${session.agent}): ${proj}${safeTitle}${status} (${cwd})`);
      }
    }

    if (l2Snapshot?.chromeProfiles?.length) {
      const safeProfiles = l2Snapshot.chromeProfiles
        .map((p) => cleanSingleLine(p, 36))
        .filter((p) => Boolean(p) && !p.includes("@") && !isSensitiveEntry({ kind: "fact", title: p, value: p }))
        .slice(0, 12);
      if (safeProfiles.length > 0) {
        l2Lines.push(`- Chrome 资料: ${safeProfiles.join("、")}`);
      }
    }

    if (l2Lines.length) {
      const boundedL2: string[] = [];
      for (const line of l2Lines) {
        const candidate = [...boundedL2, line].join("\n");
        if (estimateTokens(candidate) > MAX_L2_TOKENS) break;
        boundedL2.push(line);
      }
      if (boundedL2.length) {
        blocks.push(`[Live Workspace — L2]\n${boundedL2.join("\n")}`);
      }
    }

    return blocks.join("\n\n");
  }

  /**
   * `<15ms` multi-token fuzzy/alias match across L1 `dive-memory.json` + L0 `dive-memory.md` lines.
   * Boosts `hitCount` and `lastUsedAt` on matched L1 entries.
   */
  recall(query: string, limit = 8): LiveMemoryRecallHit[] {
    const cap = Math.max(1, Math.min(30, Math.floor(limit)));
    const { normalized, core, tokens } = tokenizeQuery(query);
    if (!normalized) return [];

    const now = this.nowFn();
    const scored: Array<{ hit: LiveMemoryRecallHit; entry?: LiveMemoryEntry }> = [];
    const seenValues = new Set<string>();

    for (const entry of this.entries) {
      const titleNorm = normalizeTextKey(entry.title);
      const valueNorm = normalizeTextKey(entry.value);
      const aliasesNorm = entry.aliases.map(normalizeTextKey);
      const haystack = `${titleNorm} ${aliasesNorm.join(" ")} ${valueNorm}`;

      let score = 0;

      // Exact matches
      if (titleNorm === normalized || titleNorm === core || aliasesNorm.some((a) => a === normalized || a === core)) {
        score += 110;
      } else {
        // Substring matches (either direction for length >= 2)
        if (
          (core.length >= 2 && (titleNorm.includes(core) || aliasesNorm.some((a) => a.includes(core)))) ||
          (normalized.length >= 2 && (titleNorm.includes(normalized) || aliasesNorm.some((a) => a.includes(normalized))))
        ) {
          score += 65;
        } else if (
          (titleNorm.length >= 2 && normalized.includes(titleNorm)) ||
          aliasesNorm.some((a) => a.length >= 2 && normalized.includes(a))
        ) {
          score += 55;
        } else if (core.length >= 2 && valueNorm.includes(core)) {
          score += 42;
        }
      }

      // Multi-token overlap
      if (tokens.length > 0) {
        let matchedTokens = 0;
        for (const token of tokens) {
          if (haystack.includes(token)) matchedTokens += 1;
        }
        if (matchedTokens > 0) {
          score += (matchedTokens / tokens.length) * 45 + Math.min(matchedTokens, 4) * 4;
        }
      }

      if (score <= 0) continue;

      score += queryKindBoost(normalized, entry.kind);
      score += Math.log2(entry.hitCount + 1) * 2.5;
      score += (SOURCE_PRECEDENCE[entry.source] ?? 1) * 2;
      if (entry.pinned) score += 8;

      seenValues.add(valueNorm);
      scored.push({
        entry,
        hit: {
          id: entry.id,
          kind: entry.kind,
          title: entry.title,
          value: entry.value,
          aliases: [...entry.aliases],
          score: Math.round(score * 100) / 100,
          source: entry.source,
          pinned: entry.pinned,
        },
      });
    }

    // Also match manual L0 lines that may not be represented in L1 yet.
    const mdLines = this.markdown.split(/\r?\n/);
    for (let i = 0; i < mdLines.length; i += 1) {
      const rawLine = (mdLines[i] ?? "").trim();
      if (!rawLine || rawLine.startsWith("#")) continue;
      const stripped = rawLine.replace(/^[-*]\s+/, "");
      const lineNorm = normalizeTextKey(stripped);
      if (!lineNorm || [...seenValues].some((v) => v.length >= 4 && lineNorm.includes(v))) continue;

      let score = 0;
      if (core.length >= 2 && lineNorm.includes(core)) score += 50;
      else if (tokens.length > 0) {
        let matched = 0;
        for (const token of tokens) {
          if (lineNorm.includes(token)) matched += 1;
        }
        if (matched > 0) score += (matched / tokens.length) * 35;
      }
      if (score <= 0) continue;
      const isPin = PIN_TAG_RE.test(stripped);
      if (isPin) score += 10;
      scored.push({
        hit: {
          id: `l0_${i + 1}`,
          kind: "l0_line",
          title: stripped.slice(0, 64),
          value: stripped,
          aliases: [],
          score: Math.round(score * 100) / 100,
          source: "l0",
          pinned: isPin || undefined,
        },
      });
    }

    scored.sort((a, b) => b.hit.score - a.hit.score);
    const top = scored.slice(0, cap);

    let mutated = false;
    for (const item of top) {
      if (!item.entry) continue;
      item.entry.hitCount += 1;
      item.entry.lastUsedAt = now;
      mutated = true;
    }
    if (mutated) {
      this.persistEntries();
    }

    return top.map((item) => item.hit);
  }

  /**
   * Instant in-turn fact lock (when `open_url` / `web_search` / `open_app` succeeds or user states/corrects a fact).
   * Rejects sensitive entries and returns `null` when filtered out.
   */
  recordVerifiedFact(fact: RecordVerifiedFactInput): LiveMemoryEntry | null {
    const entry = this.upsertEntryInternal(fact, { persist: true, refreshL0: true });
    if (entry) {
      this.state.lastUpdatedAt = fact.now ?? this.nowFn();
      this.persistState();
    }
    return entry;
  }

  /**
   * Batch merge used by `startup-scan.ts` (preserves user-pinned and higher-trust verified facts).
   * Returns `{ added, updated }` counts without consolidating until caller invokes `consolidate()`.
   */
  mergeScannedEntries(
    candidates: RecordVerifiedFactInput[],
    now = this.nowFn(),
  ): { added: number; updated: number } {
    let added = 0;
    let updated = 0;
    for (const candidate of candidates) {
      const before = this.entries.length;
      const res = this.upsertEntryInternal(
        { ...candidate, source: candidate.source ?? "scan", now },
        { persist: false, refreshL0: false },
      );
      if (!res) continue;
      if (this.entries.length > before) added += 1;
      else updated += 1;
    }
    this.trimL1Overflow(now);
    this.persistEntries();
    return { added, updated };
  }

  private upsertEntryInternal(
    input: RecordVerifiedFactInput,
    opts: { persist: boolean; refreshL0: boolean },
  ): LiveMemoryEntry | null {
    if (isSensitiveEntry(input)) return null;
    const normalizedValue = normalizeEntryValue(input.kind, input.value);
    if (!normalizedValue) return null;
    const title = cleanSingleLine(input.title || normalizedValue, 80);
    if (!title || title.includes("[REDACTED")) return null;

    const aliases = dedupeAliases(input.aliases ?? [], [title, normalizedValue]);
    if (isSensitiveEntry({ kind: input.kind, title, value: normalizedValue, aliases })) return null;

    const now = input.now ?? this.nowFn();
    const source: LiveMemoryEntrySource = input.source ?? "verified_action";
    const defaultConfidence = source === "user" ? 1.0 : source === "verified_action" ? 0.92 : source === "reflection" ? 0.8 : 0.72;
    const confidence = Math.min(1, Math.max(0.1, input.confidence ?? defaultConfidence));
    const valueKey = normalizeTextKey(normalizedValue);
    const titleKey = normalizeTextKey(title);

    // 1. Exact kind + value match -> merge metadata, boost hitCount for verified/user actions.
    const byValue = this.entries.find((e) => e.kind === input.kind && normalizeTextKey(e.value) === valueKey);
    if (byValue) {
      const incomingPrecedence = SOURCE_PRECEDENCE[source];
      const existingPrecedence = SOURCE_PRECEDENCE[byValue.source];
      if (incomingPrecedence >= existingPrecedence) {
        if (title && (incomingPrecedence > existingPrecedence || !byValue.title || title.length >= byValue.title.length)) {
          byValue.title = title;
        }
        byValue.source = source;
        byValue.confidence = Math.max(byValue.confidence, confidence);
      }
      byValue.aliases = dedupeAliases([...byValue.aliases, ...aliases, input.title], [byValue.title, byValue.value]);
      if (input.pinned) byValue.pinned = true;
      if (source !== "scan") {
        byValue.hitCount += 1;
        byValue.fromBookmark = undefined;
      }
      byValue.lastUsedAt = Math.max(byValue.lastUsedAt, now);
      if (opts.persist) this.persistEntries();
      if (opts.refreshL0 && (byValue.pinned || source === "user" || source === "verified_action")) {
        this.renderAndPersistL0(now);
      }
      return byValue;
    }

    // 2. Conflict on same kind + normalized title (e.g. URL updated for "来学鸭官网"):
    // newest verified/user fact wins conflicts! Never overwrite a pinned entry with a weaker source.
    const byTitle = this.entries.find(
      (e) =>
        e.kind === input.kind &&
        (e.kind === "url" || e.kind === "alias" || e.kind === "preference") &&
        normalizeTextKey(e.title) === titleKey,
    );
    if (byTitle) {
      const incomingPrecedence = SOURCE_PRECEDENCE[source];
      const existingPrecedence = SOURCE_PRECEDENCE[byTitle.source];
      const canOverwrite =
        (!byTitle.pinned || Boolean(input.pinned) || source === "user") &&
        (incomingPrecedence > existingPrecedence || (incomingPrecedence === existingPrecedence && now >= byTitle.lastUsedAt));

      if (canOverwrite) {
        byTitle.value = normalizedValue;
        byTitle.source = source;
        byTitle.confidence = confidence;
        byTitle.aliases = dedupeAliases([...byTitle.aliases, ...aliases], [byTitle.title, byTitle.value]);
        if (input.pinned) byTitle.pinned = true;
        if (source !== "scan") {
          byTitle.hitCount += 1;
          byTitle.fromBookmark = undefined;
        }
        byTitle.lastUsedAt = now;
        if (opts.persist) this.persistEntries();
        if (opts.refreshL0) this.renderAndPersistL0(now);
        return byTitle;
      }
      return byTitle;
    }

    const created: LiveMemoryEntry = {
      id: makeEntryId(input.kind, title, normalizedValue),
      kind: input.kind,
      title,
      value: normalizedValue,
      aliases,
      hitCount: source === "scan" ? 0 : 1,
      lastUsedAt: now,
      createdAt: now,
      source,
      confidence,
      ...(input.pinned ? { pinned: true } : {}),
      ...(input.fromBookmark ? { fromBookmark: true } : {}),
    };

    this.entries.push(created);
    this.trimL1Overflow(now);
    if (opts.persist) this.persistEntries();
    if (opts.refreshL0 && (created.pinned || source === "user" || source === "verified_action")) {
      this.renderAndPersistL0(now);
    }
    return created;
  }

  private trimL1Overflow(now: number): void {
    if (this.entries.length <= MAX_L1_ENTRIES) return;
    const pinned = this.entries.filter((e) => e.pinned);
    const others = this.entries
      .filter((e) => !e.pinned)
      .sort((a, b) => computeEntryRank(b, now) - computeEntryRank(a, now));
    const allowance = Math.max(0, MAX_L1_ENTRIES - pinned.length);
    this.entries = [...pinned, ...others.slice(0, allowance)];
  }

  /**
   * Post-`live.stop` async silent reflector:
   * - Strictly skips privacy-paused turns (and transcript extraction when `hadPrivacyPause` is true)
   * - Only trusts succeeded, non-corrected actions (`ok === true && !userCorrected`)
   * - Supports optional lightweight `llmReflect` hook
   * - Runs `consolidate()` when new facts land or when periodic consolidation is due
   */
  async reflectSession(input: ReflectSessionInput): Promise<ReflectSessionResult> {
    const now = input.now ?? this.nowFn();
    const skippedPrivacy = Boolean(input.hadPrivacyPause) || input.transcript.some((t) => t.privacyPaused);
    let added = 0;
    let updated = 0;

    const recordCandidate = (fact: RecordVerifiedFactInput) => {
      const before = this.entries.length;
      const saved = this.upsertEntryInternal({ ...fact, now }, { persist: false, refreshL0: false });
      if (!saved) return;
      if (this.entries.length > before) added += 1;
      else updated += 1;
    };

    // 1. Deterministic verified actions (ONLY ok === true and NOT userCorrected).
    for (const action of input.verifiedActions) {
      if (!action.ok || action.userCorrected) continue;
      const args = action.args ?? {};
      const ts = action.ts ?? now;

      if (action.tool === "open_url" && typeof args.url === "string") {
        const cleanUrl = sanitizeUrl(args.url);
        if (cleanUrl) {
          const titleHint = typeof args.title === "string" && args.title.trim() ? args.title.trim() : inferTitleFromUrl(cleanUrl);
          recordCandidate({
            kind: "url",
            title: titleHint,
            value: cleanUrl,
            aliases: [inferTitleFromUrl(cleanUrl)],
            source: "verified_action",
            confidence: 0.92,
            now: ts,
          });
        }
      } else if (action.tool === "open_app") {
        const resObj = action.result && typeof action.result === "object" ? (action.result as Record<string, unknown>) : undefined;
        const canonical = typeof resObj?.app === "string" && resObj.app.trim() ? resObj.app : typeof args.name === "string" ? args.name : "";
        const appName = cleanSingleLine(canonical, 64);
        const rawAlias = typeof args.name === "string" ? cleanSingleLine(args.name, 64) : "";
        if (appName && !isSensitiveEntry({ kind: "app", title: appName, value: appName })) {
          recordCandidate({
            kind: "app",
            title: appName,
            value: appName,
            aliases: rawAlias && normalizeTextKey(rawAlias) !== normalizeTextKey(appName) ? [rawAlias] : [],
            source: "verified_action",
            confidence: 0.9,
            now: ts,
          });
        }
      } else if (action.tool === "delegate_coding_agent" && typeof args.cwd === "string") {
        const cwd = cleanSingleLine(args.cwd, 200);
        if (cwd && !isSensitiveEntry({ kind: "project", title: basename(cwd), value: cwd })) {
          recordCandidate({
            kind: "project",
            title: basename(cwd) || cwd,
            value: cwd,
            source: "verified_action",
            confidence: 0.88,
            now: ts,
          });
        }
      } else if (action.tool === "web_search" && action.result && typeof action.result === "object") {
        const resObj = action.result as Record<string, unknown>;
        // Only record explicitly opened search URLs — raw unverified top-1 search hits can poison L0 memory.
        const rawUrl = typeof resObj.openedUrl === "string" ? resObj.openedUrl : undefined;
        const cleanUrl = rawUrl ? sanitizeUrl(rawUrl) : undefined;
        const query = typeof args.query === "string" ? cleanSingleLine(args.query, 48) : "";
        if (cleanUrl) {
          recordCandidate({
            kind: "url",
            title: query || inferTitleFromUrl(cleanUrl),
            value: cleanUrl,
            aliases: [inferTitleFromUrl(cleanUrl), ...(query ? [query] : [])],
            source: "verified_action",
            confidence: 0.85,
            now: ts,
          });
        }
      }
    }

    // 2. Non-privacy transcript reflection (skip completely if session experienced privacy pause).
    const safeTurns = input.hadPrivacyPause
      ? []
      : input.transcript
          .filter((t) => !t.privacyPaused && typeof t.text === "string" && t.text.trim().length > 0)
          .map((t) => ({ role: t.role, text: scrubSensitiveText(t.text) }));

    for (const turn of safeTurns) {
      if (turn.role !== "user") continue;
      for (const extracted of extractUserStatements(turn.text)) {
        recordCandidate(extracted);
      }
    }

    // 3. Optional lightweight LLM reflector hook (never runs if session had a privacy pause).
    if (input.llmReflect && !input.hadPrivacyPause && safeTurns.length > 0) {
      const promptLines = [
        "Extract ONLY durable personal facts (project paths, verified official URLs, aliases, preferences) as JSON array of {kind,title,value,aliases?}. Omit transient chatter and secrets.",
        ...safeTurns.slice(-16).map((t) => `${t.role}: ${cleanSingleLine(t.text, 180)}`),
      ];
      try {
        const raw = await input.llmReflect(promptLines.join("\n"));
        if (raw) {
          for (const parsed of parseStructuredLlmFacts(raw, "reflection")) {
            recordCandidate(parsed);
          }
        }
      } catch {
        // Silent best-effort reflection: never throw on LLM outage.
      }
    }

    const dueForConsolidate =
      added > 0 ||
      updated > 0 ||
      !this.state.lastConsolidateAt ||
      now - this.state.lastConsolidateAt >= CONSOLIDATE_INTERVAL_MS;

    let consolidated = false;
    if (added > 0 || updated > 0) {
      this.persistEntries();
      this.state.lastUpdatedAt = now;
      this.persistState();
    }
    if (dueForConsolidate && (this.entries.length > 0 || this.markdown.trim().length > 0)) {
      this.consolidate(now);
      consolidated = true;
    }

    return { added, updated, skippedPrivacy, consolidated };
  }

  /**
   * Sleep consolidation:
   * - Deduplicates & resolves conflicts (newest verified fact wins)
   * - Preserves ALL `[pin]` lines and pinned entries
   * - Ranks non-pinned entries by `hitCount * recencyDecay * weight`
   * - Renders L0 `dive-memory.md` strictly within `<= 500` tokens and `<= 32` lines
   */
  consolidate(now = this.nowFn()): LiveMemorySnapshot {
    // Scrub & deduplicate L1 entries first
    const byKey = new Map<string, LiveMemoryEntry>();
    for (const raw of this.entries) {
      if (isSensitiveEntry(raw)) continue;
      const normalizedValue = normalizeEntryValue(raw.kind, raw.value);
      if (!normalizedValue) continue;
      const entry: LiveMemoryEntry = {
        ...raw,
        title: cleanSingleLine(raw.title, 80),
        value: normalizedValue,
        aliases: dedupeAliases(raw.aliases, [raw.title, normalizedValue]),
      };
      const valueKey = `${entry.kind}\0val\0${normalizeTextKey(entry.value)}`;
      const existing = byKey.get(valueKey);
      if (!existing) {
        byKey.set(valueKey, entry);
      } else {
        const incomingWins =
          (entry.pinned && !existing.pinned) ||
          SOURCE_PRECEDENCE[entry.source] > SOURCE_PRECEDENCE[existing.source] ||
          (SOURCE_PRECEDENCE[entry.source] === SOURCE_PRECEDENCE[existing.source] && entry.lastUsedAt >= existing.lastUsedAt);
        const winner = incomingWins ? entry : existing;
        const loser = incomingWins ? existing : entry;
        winner.hitCount = Math.max(winner.hitCount, loser.hitCount);
        winner.lastUsedAt = Math.max(winner.lastUsedAt, loser.lastUsedAt);
        winner.createdAt = Math.min(winner.createdAt, loser.createdAt);
        winner.pinned = winner.pinned || loser.pinned || undefined;
        winner.aliases = dedupeAliases([...winner.aliases, ...loser.aliases, loser.title], [winner.title, winner.value]);
        byKey.set(valueKey, winner);
      }
    }

    // Resolve title conflicts for url / alias / preference (newest verified fact wins)
    const deduped: LiveMemoryEntry[] = [];
    const byTitleKey = new Map<string, LiveMemoryEntry>();
    for (const entry of byKey.values()) {
      if (entry.kind === "url" || entry.kind === "alias" || entry.kind === "preference") {
        const tKey = `${entry.kind}\0title\0${normalizeTextKey(entry.title)}`;
        const prev = byTitleKey.get(tKey);
        if (!prev) {
          byTitleKey.set(tKey, entry);
        } else {
          const incomingWins =
            (entry.pinned && !prev.pinned) ||
            (!prev.pinned &&
              (SOURCE_PRECEDENCE[entry.source] > SOURCE_PRECEDENCE[prev.source] ||
                (SOURCE_PRECEDENCE[entry.source] === SOURCE_PRECEDENCE[prev.source] && entry.lastUsedAt >= prev.lastUsedAt)));
          if (incomingWins) {
            entry.aliases = dedupeAliases([...entry.aliases, ...prev.aliases], [entry.title, entry.value]);
            byTitleKey.set(tKey, entry);
          }
        }
      } else {
        deduped.push(entry);
      }
    }
    this.entries = [...deduped, ...byTitleKey.values()];
    this.trimL1Overflow(now);
    this.persistEntries();

    this.renderAndPersistL0(now);
    this.state.lastConsolidateAt = now;
    this.state.lastUpdatedAt = now;
    this.persistState();

    return this.emitUpdate();
  }

  private renderAndPersistL0(now: number): void {
    const manualPins = extractPinnedLines(this.markdown);
    const pinnedEntries = this.entries
      .filter((e) => e.pinned)
      .sort((a, b) => computeEntryRank(b, now) - computeEntryRank(a, now));

    const rankedOthers = this.entries
      .filter((e) => !e.pinned)
      .sort((a, b) => computeEntryRank(b, now) - computeEntryRank(a, now));

    const lines: string[] = ["# Dive Memory"];

    const tryAddLine = (line: string): boolean => {
      if (lines.length >= MAX_L0_LINES) return false;
      const candidate = [...lines, line].join("\n");
      if (estimateTokens(candidate) > MAX_L0_TOKENS) return false;
      lines.push(line);
      return true;
    };

    // 1. Pinned rules ALWAYS come first and are never evicted by non-pinned entries.
    const pinBlock: string[] = [];
    const seenPinKeys = new Set<string>();
    for (const entry of pinnedEntries) {
      const formatted = formatEntryL0Line(entry);
      const key = normalizeTextKey(formatted);
      if (seenPinKeys.has(key)) continue;
      seenPinKeys.add(key);
      pinBlock.push(formatted);
    }
    for (const line of manualPins) {
      const key = normalizeTextKey(line);
      // Skip if an equivalent pinned entry already rendered this exact content.
      if (seenPinKeys.has(key)) continue;
      if (pinnedEntries.some((e) => key.includes(normalizeTextKey(e.value)) && key.includes(normalizeTextKey(e.title)))) {
        continue;
      }
      seenPinKeys.add(key);
      pinBlock.push(line);
    }

    if (pinBlock.length > 0) {
      tryAddLine("## 置顶");
      for (const pin of pinBlock) {
        tryAddLine(pin);
      }
    }

    // 2. Partition ranked non-pinned entries by category while preserving overall priority.
    const projects = rankedOthers.filter((e) => e.kind === "project");
    const urls = rankedOthers.filter((e) => e.kind === "url");
    const prefsAndFacts = rankedOthers.filter((e) => e.kind === "preference" || e.kind === "alias" || e.kind === "fact");
    const apps = rankedOthers.filter((e) => e.kind === "app");

    const addSection = (heading: string, items: LiveMemoryEntry[], maxItems: number) => {
      if (items.length === 0) return;
      const slice = items.slice(0, maxItems);
      const addedItems: string[] = [];
      for (const item of slice) {
        const formatted = formatEntryL0Line(item);
        const candidateLines = addedItems.length === 0 ? [...lines, heading, formatted] : [...lines, heading, ...addedItems, formatted];
        if (candidateLines.length > MAX_L0_LINES) break;
        if (estimateTokens(candidateLines.join("\n")) > MAX_L0_TOKENS) break;
        addedItems.push(formatted);
      }
      if (addedItems.length > 0) {
        lines.push(heading, ...addedItems);
      }
    };

    addSection("## 常用项目", projects, 10);
    addSection("## 常用网站", urls, 8);
    addSection("## 偏好与别名", prefsAndFacts, 6);

    // Compact apps summary line(s) so frequent apps stay ultra token-efficient.
    if (apps.length > 0) {
      const topApps = apps.slice(0, 12).map((a) => a.title);
      const appLine = `- 常用软件: ${topApps.join(", ")}`;
      const withHeading = [...lines, "## 常用软件", appLine];
      if (withHeading.length <= MAX_L0_LINES && estimateTokens(withHeading.join("\n")) <= MAX_L0_TOKENS) {
        lines.push("## 常用软件", appLine);
      } else {
        tryAddLine(appLine);
      }
    }

    // If completely empty (only header and no pins/entries), keep markdown empty so needsPrompt works cleanly.
    this.markdown = lines.length > 1 ? enforceL0Budget(lines.join("\n")) : "";
    this.persistMarkdown();
  }

  /**
   * Deduplicated background (or awaitable) startup scan.
   * Immediately updates `state.scanning = true` and notifies observers; resets `scanning = false` on completion.
   */
  startBackgroundScan(opts: StartBackgroundScanOptions = {}): Promise<DiveStartupScanResult> {
    if (opts.onUpdate) this.scanListeners.add(opts.onUpdate);

    if (this.activeScan) {
      return this.activeScan;
    }

    const includeBookmarks = Boolean(opts.includeBookmarks);
    this.state.prompted = true;
    this.state.optedIn = true;
    this.state.includeBookmarks = includeBookmarks;
    this.state.scanning = true;
    this.state.error = undefined;
    this.persistState();
    this.emitScanListeners();

    const promise = (async (): Promise<DiveStartupScanResult> => {
      try {
        const result = await runDiveStartupScan({
          ...opts.scanOptions,
          home: this.home,
          includeBookmarks,
          hub: opts.hub ?? this.hub,
          llmDistill: opts.llmDistill,
          store: this,
          now: this.nowFn,
        });
        this.state.scanning = false;
        this.state.lastScanAt = result.state.lastScanAt ?? this.nowFn();
        this.state.lastConsolidateAt = result.state.lastConsolidateAt ?? this.state.lastConsolidateAt;
        this.state.lastUpdatedAt = this.nowFn();
        this.state.lastSummary = { ...result.summary };
        this.state.error = undefined;
        this.persistState();
        this.emitScanListeners();
        return result;
      } catch (err) {
        this.state.scanning = false;
        this.state.error = scrubSensitiveText(err instanceof Error ? err.message : String(err));
        this.persistState();
        this.emitScanListeners();
        throw err;
      } finally {
        this.activeScan = null;
        this.scanListeners.clear();
      }
    })();

    this.activeScan = promise;
    return promise;
  }

  private emitScanListeners(): void {
    const snap = this.getSnapshot();
    try {
      this.onUpdate?.(snap);
    } catch {
      // Ignore observer errors.
    }
    for (const listener of this.scanListeners) {
      if (listener === this.onUpdate) continue;
      try {
        listener(snap);
      } catch {
        // Ignore observer errors.
      }
    }
  }

  /** Saves human-edited L0 markdown (scrubbed + capped to `<= 500` tokens / `<= 32` lines) and syncs `[pin]` rules. */
  saveManualMarkdown(md: string): LiveMemorySnapshot {
    const now = this.nowFn();
    const cleaned = enforceL0Budget(md);
    this.markdown = cleaned;
    this.state.prompted = true;
    this.state.lastUpdatedAt = now;
    this.state.error = undefined;

    // Sync any user-added `[pin]` lines into L1 pinned entries so consolidation preserves them.
    for (const pinLine of extractPinnedLines(cleaned)) {
      const body = pinLine.replace(/^[-*]\s*/, "").replace(PIN_TAG_RE, "").trim();
      if (!body) continue;
      const sepIdx = body.search(/[:：=]/);
      const title = sepIdx > 0 ? body.slice(0, sepIdx).trim() : body.slice(0, 48);
      const value = sepIdx > 0 ? body.slice(sepIdx + 1).trim() : body;
      const isUrl = /^https?:\/\//i.test(value);
      this.upsertEntryInternal(
        {
          kind: isUrl ? "url" : "fact",
          title,
          value,
          source: "user",
          confidence: 1.0,
          pinned: true,
          now,
        },
        { persist: false, refreshL0: false },
      );
    }

    this.persistEntries();
    this.persistMarkdown();
    this.persistState();
    return this.emitUpdate();
  }

  /** Records scan metadata after a standalone or background startup scan finishes. */
  applyScanCompletion(summary: LiveMemoryScanSummary, includeBookmarks: boolean, now = this.nowFn()): LiveMemorySnapshot {
    this.state.prompted = true;
    this.state.optedIn = true;
    this.state.includeBookmarks = Boolean(includeBookmarks);
    this.state.scanning = false;
    this.state.lastScanAt = now;
    this.state.lastUpdatedAt = now;
    this.state.lastSummary = { ...summary };
    this.state.error = undefined;
    this.persistState();
    return this.getSnapshot();
  }

  /** Updates the user's bookmark opt-in preference without triggering a scan. */
  setIncludeBookmarks(includeBookmarks: boolean): LiveMemorySnapshot {
    this.state.includeBookmarks = Boolean(includeBookmarks);
    this.state.lastUpdatedAt = this.nowFn();
    this.persistState();
    return this.emitUpdate();
  }

  /** Dismisses the first-run Opt-In prompt card without scanning. */
  dismissPrompt(): LiveMemorySnapshot {
    this.state.prompted = true;
    this.state.optedIn = false;
    this.state.lastUpdatedAt = this.nowFn();
    this.persistState();
    return this.emitUpdate();
  }

  /** Clears all stored L0 + L1 memory and summary stats. */
  clearAll(options: { resetPrompt?: boolean } = {}): LiveMemorySnapshot {
    this.entries = [];
    this.markdown = "";
    this.state = {
      prompted: options.resetPrompt ? false : true,
      optedIn: false,
      includeBookmarks: false,
      scanning: false,
      lastUpdatedAt: this.nowFn(),
    };
    this.persistEntries();
    this.persistMarkdown();
    this.persistState();
    return this.emitUpdate();
  }
}

// ── Shared LLM Fact Parser (used by reflectSession & startup-scan) ──────

export function parseStructuredLlmFacts(
  rawOutput: string,
  source: LiveMemoryEntrySource,
): RecordVerifiedFactInput[] {
  const scrubbed = scrubSensitiveText(rawOutput).trim();
  if (!scrubbed) return [];
  const results: RecordVerifiedFactInput[] = [];

  // Attempt JSON extraction (array or fenced json block)
  const jsonMatch = scrubbed.match(/\[[\s\S]*\]/);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0]) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (!item || typeof item !== "object") continue;
          const rec = item as Record<string, unknown>;
          const kind = rec.kind;
          if (
            kind !== "project" &&
            kind !== "url" &&
            kind !== "app" &&
            kind !== "alias" &&
            kind !== "preference" &&
            kind !== "fact"
          ) {
            continue;
          }
          if (typeof rec.title !== "string" || typeof rec.value !== "string") continue;
          const candidate: RecordVerifiedFactInput = {
            kind,
            title: rec.title,
            value: rec.value,
            aliases: Array.isArray(rec.aliases) ? rec.aliases.filter((a): a is string => typeof a === "string") : undefined,
            source,
            confidence: source === "reflection" ? 0.8 : 0.78,
          };
          if (!isSensitiveEntry(candidate)) results.push(candidate);
        }
        return results;
      }
    } catch {
      // Fall through to bullet-line parsing.
    }
  }

  // Fallback: parse `- Title: Value` or `- [kind] Title: Value` lines
  for (const rawLine of scrubbed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("- ")) continue;
    const body = line.slice(2).trim();
    const kindMatch = body.match(/^\[(project|url|app|alias|preference|fact)\]\s*(.+)$/i);
    const kind: LiveMemoryEntryKind = kindMatch?.[1] ? (kindMatch[1].toLowerCase() as LiveMemoryEntryKind) : "fact";
    const content = kindMatch?.[2] ? kindMatch[2].trim() : body;
    const sepIdx = content.search(/[:：=]/);
    if (sepIdx <= 0) continue;
    const title = content.slice(0, sepIdx).trim();
    const value = content.slice(sepIdx + 1).trim();
    const inferredKind: LiveMemoryEntryKind = !kindMatch && /^https?:\/\//i.test(value) ? "url" : kind;
    const candidate: RecordVerifiedFactInput = {
      kind: inferredKind,
      title,
      value,
      source,
      confidence: 0.75,
    };
    if (!isSensitiveEntry(candidate)) results.push(candidate);
  }

  return results;
}
