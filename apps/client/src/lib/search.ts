import type { SessionSummary, TerminalInfo } from "@linkshell/wire";
import { agentLook } from "@/theme/agents";
import { plainPreview, sessionTitle } from "./describe";
import { currentLocale, pickLocaleText } from "./locale-text";

// Searching the home page: sessions and terminals are found by what their rows say.

/** The words of a search, lower-cased. Something is found when every one of them is in it somewhere. */
export function searchWords(query: string): string[] {
  return query.toLowerCase().split(/\s+/).filter(Boolean);
}

function found(words: string[], texts: (string | undefined)[]): boolean {
  const text = texts.filter(Boolean).join("\n").toLowerCase();
  return words.every((word) => text.includes(word));
}

const sessionText = new WeakMap<SessionSummary, { locale: string; text: string }>();

/**
 * By its title, the last thing said in it, its project (the whole path, so a
 * folder above it finds it too), the branch it works on, its agent, and any extra
 * context (such as the computer's display name in All-Computers view).
 */
export function sessionMatches(session: SessionSummary, words: string[], extraTexts?: (string | undefined)[]): boolean {
  const locale = currentLocale();
  let cached = sessionText.get(session);
  if (cached?.locale !== locale) {
    const text = [sessionTitle(session), session.preview && plainPreview(session.preview),
      session.worktree?.source ?? session.cwd, session.worktree?.branch, agentLook(session.agent).name]
      .filter(Boolean).join("\n").toLowerCase();
    sessionText.set(session, cached = { locale, text });
  }
  const extra = extraTexts?.join("\n").toLowerCase();
  const text = cached.text;
  return words.every((word) => text.includes(word) || extra?.includes(word));
}

/** By the command it was started with, what runs in it now, its directory, and optional extra context. */
export function terminalMatches(terminal: TerminalInfo, words: string[], extraTexts?: (string | undefined)[]): boolean {
  // The Chinese word stays searchable in every language, beside the one the row shows.
  const word = pickLocaleText(currentLocale(), { zh: "终端", en: "terminal", ja: "ターミナル" });
  return found(words, [terminal.command, terminal.title, terminal.cwd, "终端", word, ...(extraTexts ?? [])]);
}
