/** `terminals.create` takes a command up to this long (`packages/wire/src/rpc.ts`). */
const MAX_COMMAND_LENGTH = 4000;

const POSIX_LANGUAGES = new Set(["bash", "sh", "zsh", "shell"]);
const WINDOWS_LANGUAGES = new Set(["powershell", "pwsh", "ps1", "cmd", "bat", "batch"]);

// What a terminal would act on rather than show (a tab asks the shell to complete), and characters
// that make the command read differently from what runs (zero-width, bidirectional overrides).
const UNSAFE_CHARACTERS =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/;

export interface RunnableCommand {
  /** What the person reads before agreeing, one command per line. */
  display: string;
  /** What is typed into the shell. */
  input: string;
  multiline: boolean;
}

/**
 * Drops `#` comments. The command is typed into an interactive shell, and zsh there takes `#` for
 * an ordinary word: a comment's apostrophe would open a quote and swallow the commands below it.
 * From a here-document on, the text is left alone: a `#` there may be content.
 */
function stripPosixComments(source: string): string {
  let out = "";
  let quote: "" | "'" | '"' | "$'" = "";
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i]!;
    if (quote) {
      out += char;
      if (char === "\\" && quote !== "'" && i + 1 < source.length) {
        i += 1;
        out += source[i];
      } else if (char === quote.at(-1)) {
        quote = "";
      }
      continue;
    }
    if (char === "\\" && i + 1 < source.length) {
      i += 1;
      out += char + source[i];
      continue;
    }
    if (source.startsWith("<<", i)) return out + source.slice(i);
    if (char === "'") quote = source[i - 1] === "$" ? "$'" : "'";
    else if (char === '"') quote = '"';
    else if (char === "#" && (i === 0 || /[\s;&|(]/.test(source[i - 1]!))) {
      const end = source.indexOf("\n", i);
      if (end < 0) break;
      out = `${out.replace(/[ ]+$/, "")}\n`;
      i = end;
      continue;
    }
    out += char;
  }
  return out;
}

/** The `$ ` some answers put before each command is a prompt, not part of it. */
function stripPrompts(source: string): string {
  const lines = source.split("\n");
  const prompted = lines.every((line) => !line.trim() || /^\s*\$ /.test(line));
  return prompted ? lines.map((line) => line.replace(/^\s*\$ /, "")).join("\n") : source;
}

/** The command in a code block, or undefined when the block is not one to offer running. */
export function runnableCommand(
  code: string,
  language: string | undefined,
  hostPlatform: string | undefined,
): RunnableCommand | undefined {
  const lang = language?.toLowerCase() ?? "";
  const posix = POSIX_LANGUAGES.has(lang);
  const onWindows = hostPlatform === "win32" || hostPlatform === "windows";
  if (!posix && !(WINDOWS_LANGUAGES.has(lang) && onWindows)) return undefined;

  let source = code.replace(/\r\n?/g, "\n");
  if (posix) source = stripPosixComments(stripPrompts(source));
  // Blank lines inside a here-document are content.
  if (!source.includes("<<")) source = source.replace(/\n(?:[ ]*\n)+/g, "\n");
  const display = source.trim();
  if (!display || display.length > MAX_COMMAND_LENGTH || UNSAFE_CHARACTERS.test(display)) {
    return undefined;
  }
  return {
    display,
    // Enter is a carriage return; PSReadLine takes a line feed for "add a line".
    input: display.replaceAll("\n", "\r"),
    multiline: display.includes("\n"),
  };
}
