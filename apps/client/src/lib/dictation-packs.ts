import manifest from "../../modules/link-layout/asr/models.json";
import type { DictationPreferences, VoiceLanguage } from "./voice-lexicon";

export const packs = manifest.files;
export const modelsURL = "https://linkshell.itool.tech/assets/tinyasr/" + manifest.revision + "/";
export type ModelFile = keyof typeof packs;
export const languages = ["zh", "en", "ja"] as const;
export type ModelLanguage = (typeof languages)[number];
export type ModelChoice = { selected: ModelLanguage[]; language: VoiceLanguage };
export const speech = { zh: "zh.tzf", en: "en-ru-uk.tzf", ja: "ja.tzf" } as const;
export const shared: ModelFile[] = ["silero_vad.onnx", "tinypar.tpar"];
export const detector = "tinylid.bin";
export const allModels: ModelFile[] = [...shared, ...Object.values(speech), detector];

export function localePack(locale: string): ModelLanguage {
  const base = locale.toLowerCase().split(/[-_]/)[0];
  return base === "zh" || base === "ja" ? base : "en";
}

export function recommendedModels(system: string): ModelChoice {
  const first = localePack(system);
  return first === "en" ? { selected: ["en"], language: "en" }
    : { selected: [first, "en"], language: "auto" };
}

export function installedLanguages(ready: ModelFile[]) {
  return languages.filter((lang) => ready.includes(speech[lang]));
}

export function normalizeChoice(selected: ModelLanguage[], mode: VoiceLanguage, locale: string): ModelChoice {
  const unique = languages.filter((lang) => selected.includes(lang));
  const app = localePack(locale);
  const fallback = unique.includes(app) ? app : unique[0] ?? app;
  if (mode === "auto") return { selected: unique, language: unique.length > 1 ? mode : fallback };
  if (mode === "app" && unique.length === 1) return { selected: unique, language: fallback };
  const manual = mode === "app" ? app : mode === "zh-Hant" ? "zh" : mode;
  return { selected: unique, language: unique.includes(manual) ? mode : fallback };
}

export function savedChoice(prefs: DictationPreferences, locale: string, ready: ModelFile[]): ModelChoice {
  if (prefs.selected?.length) return normalizeChoice(prefs.selected, prefs.language, locale);
  // Existing users may have installed models before per-account selection existed.
  const installed = installedLanguages(ready);
  const active = prefs.language === "auto" || prefs.language === "app" ? localePack(locale)
    : prefs.language === "zh-Hant" ? "zh" : prefs.language;
  if (prefs.language !== "auto" || !installed.length) installed.push(active);
  return normalizeChoice(installed, prefs.language, locale);
}

export function missingFiles(choice: ModelChoice, ready: ModelFile[]) {
  if (!choice.selected.length) return [];
  const needed: ModelFile[] = [...shared, ...choice.selected.map((lang) => speech[lang])];
  if (choice.language === "auto" && choice.selected.length > 1) needed.push(detector);
  return needed.filter((file) => !ready.includes(file));
}

// A cancelled batch can leave one usable language. Never wait for detection
// when that language is the only possible answer.
export function recognitionLanguage(choice: ModelChoice, locale: string, ready: ModelFile[]): string | undefined {
  if (shared.some((file) => !ready.includes(file))) return;
  const candidates = choice.selected.filter((lang) => ready.includes(speech[lang]));
  const app = localePack(locale);
  if (choice.language !== "auto") {
    const mode = choice.language === "app" ? app : choice.language;
    return candidates.includes(mode === "zh-Hant" ? "zh" : mode) ? mode : undefined;
  }
  if (candidates.length < 2) return candidates[0];
  if (!ready.includes(detector)) return;
  const first = candidates.includes(app) ? app : candidates[0]!;
  return "auto:" + [first, ...candidates.filter((lang) => lang !== first)].join(",");
}

export type Removal = ModelLanguage | "all";
export function filesToRemove(lang: Removal, ready: ModelFile[]): ModelFile[] {
  if (lang === "all") return allModels;
  const remaining = installedLanguages(ready).filter((item) => item !== lang);
  if (!remaining.length) return allModels;
  return remaining.length === 1 ? [speech[lang], detector] : [speech[lang]];
}

export function downloadBytes(files: ModelFile[]) {
  return files.reduce((sum, name) => sum + packs[name].bytes, 0);
}

export function installedBytes(files: ModelFile[]) {
  return files.reduce((sum, name) => sum + packs[name].installedBytes, 0);
}

export function spaceNeeded(files: ModelFile[]) {
  // One archive at a time. Each archive coexists with its unpacked model until verified.
  let written = 0;
  let peak = 0;
  for (const file of files) {
    written += packs[file].installedBytes;
    peak = Math.max(peak, written + packs[file].bytes);
  }
  return peak;
}

export function modelSize(bytes: number) {
  return (bytes / 1048576).toFixed(1) + " MiB";
}
