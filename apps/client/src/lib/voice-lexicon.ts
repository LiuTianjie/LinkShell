import type { ModelLanguage } from "./dictation-packs";

export const VOICE_LANGUAGES = ["app", "auto", "zh", "zh-Hant", "en", "ja"] as const;
export type VoiceLanguage = typeof VOICE_LANGUAGES[number];

export interface DictationPreferences {
  language: VoiceLanguage;
  selected?: ModelLanguage[];
  processing?: "auto" | "voice" | "compat";
  vocabulary: string;
  learn: boolean;
  learned: string[];
}

export const defaultDictation: DictationPreferences = { language: "app", vocabulary: "", learn: true, learned: [] };

const developerTerms = [
  "LinkShell", "Codex", "Claude Code", "GitHub", "React Native", "TypeScript", "WebSocket",
  "Docker", "Redis", "Android", "iOS", "SwiftUI", "Kotlin", "pnpm", "Expo", "Node.js",
  "JavaScript", "Python", "Flutter", "PostgreSQL", "SQLite", "Rust", "Gradle", "Xcode",
  "TestFlight", "token", "API", "MCP", "CLI", "CI", "SDK", "JSON",
];

function distinct(words: string[], limit: number) {
  const seen = new Set<string>();
  return words.filter((word) => {
    const key = word.toLowerCase();
    if (!word || seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, limit);
}

// Explicit aliases are the only automatic substitutions. Learned terms only
// guide decoding: correcting a homophone once must not rewrite future commands.
export function voiceLexicon(prefs: DictationPreferences, context: string[], terminal = false) {
  const terms: string[] = [];
  const aliases = new Map<string, string>();
  for (const line of prefs.vocabulary.split(/[\n,，]/)) {
    const parts = line.split("=>").map((word) => word.trim());
    const word = parts.at(-1) ?? "";
    if (!word || word.length > 48 || word.includes("\0")) continue;
    terms.push(word);
    if (parts.length === 2 && parts[0] && parts[0].length <= 48) aliases.set(parts[0].toLowerCase(), word);
  }
  const project = context.flatMap((item) => item.split(/[\\/]/).filter(Boolean).slice(-1))
    .map((word) => word.replace(/[\r\n\0]/g, "").slice(0, 48));
  const hints = distinct([...terms, ...project, ...(prefs.learn ? prefs.learned.slice(0, 12) : []), ...developerTerms], 32);
  // Format exact names (including split/joined Latin spellings), never guess shell syntax.
  for (const term of [...terms, ...developerTerms.filter((s) => /[A-Z].*[A-Z]|[a-z][A-Z]/.test(s))]) {
    if (!/^[A-Za-z][A-Za-z. ]{1,47}$/.test(term)) continue;
    for (const spelling of [term, term.replaceAll(" ", "")]) {
      if (!aliases.has(spelling.toLowerCase())) aliases.set(spelling.toLowerCase(), term);
    }
  }
  const keys = [...aliases.keys()].sort((a, b) => b.length - a.length)
    .map((word) => word.replace(/[.*+?^$\x7b\x7d()|[\]\\]/g, "\\$&"));
  const pattern = new RegExp("(^|[^a-z0-9_./@-])(" + keys.join("|") + ")(?![a-z0-9_/@-]|\\.[a-z0-9])", "gi");
  return {
    hints: hints.join("\n"),
    correct: (text: string) => terminal ? text : text.replace(pattern, (_, prefix: string, raw: string) =>
      prefix + (aliases.get(raw.toLowerCase()) ?? raw)),
  };
}

// Screen all supported languages, regardless of the current UI language.
const privateTerms = {
  zh: /密码|密钥|口令|验证码|私钥|令牌/,
  en: /password|passcode|secret|private key|api[ _-]?key|bearer|credential/i,
  ja: /パスワード|秘密鍵|認証コード|暗証番号/,
};

// Compare only the dictated suffix, clause by clause. Ignore insertions, pasted
// commands, identifiers with digits, URLs, paths and broad rewrites.
export function correctedTerms(before: string, after: string): string[] {
  const clauses = (s: string) => s.split(/[。！？，、!?;；,\n]+/).map((v) => v.trim()).filter(Boolean);
  const a = clauses(before);
  const b = clauses(after);
  if (a.length !== b.length) return [];
  const words: string[] = [];
  for (let i = 0; i < a.length; i++) {
    const from = a[i]!;
    const to = b[i]!;
    if (from === to || /[@/\\=:]/.test(to)
      || Object.values(privateTerms).some((pattern) => pattern.test(from) || pattern.test(to))) continue;
    const tokens = (s: string) => s.match(/[a-zA-Z0-9_-]+|[^\s]/gu) ?? [];
    const old = tokens(from);
    const next = tokens(to);
    let left = 0;
    while (left < old.length && old[left] === next[left]) left++;
    let right = 0;
    while (right < Math.min(old.length, next.length) - left && old.at(-1 - right) === next.at(-1 - right)) right++;
    const removed = old.slice(left, old.length - right).join("");
    const added = next.slice(left, next.length - right);
    let word = added.join(added.every((s) => /^[a-z]+$/i.test(s)) ? " " : "");
    // A single changed Han character often completes a two-character term.
    if (/^[\u3400-\u9fff]$/.test(word) && removed.length === 1) {
      const prior = next[left - 1];
      const following = next[left + 1];
      if (prior && /^[\u3400-\u9fff]$/.test(prior)) word = prior + word;
      else if (following && /^[\u3400-\u9fff]$/.test(following)) word += following;
    }
    if (!removed || removed.length > 24 || !/^(?:[a-zA-Z]{2,18}(?: [a-zA-Z]{2,10})?|[\u3400-\u9fff\u3040-\u30ff]{2,8})$/.test(word)) continue;
    if (left + right === 0 && (!/^[a-zA-Z]+$/.test(word) || removed.length > 14)) continue;
    words.push(word);
  }
  return distinct(words, 4);
}

export function learnCorrections(prefs: DictationPreferences, before: string, after: string) {
  if (!prefs.learn) return prefs;
  const candidates = correctedTerms(before, after);
  if (!candidates.length) return prefs;
  return { ...prefs, learned: distinct([...candidates, ...prefs.learned], 20) };
}
