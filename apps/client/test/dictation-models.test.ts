import { beforeEach, expect, it, vi } from "vitest";
import { allModels, missingFiles, normalizeChoice, packs, recommendedModels, recognitionLanguage, type ModelFile } from "../src/lib/dictation-packs";
import { checkModels, downloadModels, removeModels, useDictationModels } from "../src/lib/dictation-models";

const device = vi.hoisted(() => ({
  installed: new Set<string>(), downloads: [] as string[], reject: "",
}));
vi.mock("../modules/link-layout", () => ({
  hasNativeSpeechSupport: () => true,
  dictationAsset: async (name: string, action: string) => {
    if (action === "check") return Number(device.installed.has(name));
    if (action === "remove") device.installed.delete(name);
    else if (name === device.reject) return 0;
    else device.installed.add(name);
    return 1;
  },
}));
vi.mock("expo-file-system", () => ({
  Paths: { cache: "cache", availableDiskSpace: 1e9 },
  File: class {
    size = 0;
    static async downloadFileAsync(url: string, file: { size: number }) {
      const name = url.split("/").at(-1)!.slice(0, -3) as ModelFile;
      device.downloads.push(name);
      file.size = packs[name].bytes;
    }
  },
}));

beforeEach(async () => {
  device.installed.clear();
  device.downloads.length = 0;
  device.reject = "";
  await checkModels(true);
});

it("keeps shared files on failure, retries only the rejected language and skips detection for one model", async () => {
  const zh = normalizeChoice(["zh"], "auto", "en");
  device.reject = "zh.tzf";
  await Promise.all([downloadModels(zh), downloadModels(zh)]);
  expect(useDictationModels.getState().error).toBeTruthy();
  expect(missingFiles(zh, useDictationModels.getState().ready)).toEqual(["zh.tzf"]);
  device.reject = "";
  const traditional = normalizeChoice(["zh"], "zh-Hant", "en");
  await downloadModels(traditional);
  expect(device.downloads).toEqual(["silero_vad.onnx", "tinypar.tpar", "zh.tzf", "zh.tzf"]);
  expect(recognitionLanguage(traditional, "en", useDictationModels.getState().ready)).toBe("zh-Hant");
});

it("uses the Chinese recommendation without downloading Japanese and reuses both language packs in manual mode", async () => {
  const choice = recommendedModels("zh-Hans-CN");
  const manual = normalizeChoice(choice.selected, "en", "zh");
  await downloadModels(manual);
  expect(device.downloads).toEqual(["silero_vad.onnx", "tinypar.tpar", "zh.tzf", "en-ru-uk.tzf"]);
  expect(missingFiles(choice, useDictationModels.getState().ready)).toEqual(["tinylid.bin"]);
  await downloadModels(choice);
  expect(recognitionLanguage(choice, "zh-CN", useDictationModels.getState().ready)).toBe("auto:zh,en");
  expect(recognitionLanguage(manual, "zh", useDictationModels.getState().ready)).toBe("en");
});

it("limits detection to enabled installed languages and releases only unused components", async () => {
  const all = normalizeChoice(["zh", "ja", "en"], "auto", "zh");
  await downloadModels(all);
  expect(device.installed).toEqual(new Set(allModels));
  const pair = normalizeChoice(["ja", "zh"], "auto", "ja");
  expect(recognitionLanguage(pair, "ja", allModels)).toBe("auto:ja,zh");
  await removeModels("en");
  await checkModels(true);
  const { ready } = useDictationModels.getState();
  expect(missingFiles(all, ready)).toEqual(["en-ru-uk.tzf"]);
  expect(recognitionLanguage(all, "en", ready)).toBe("auto:zh,ja");
  await removeModels("ja");
  expect(device.installed.has("tinylid.bin")).toBe(false);
  expect(recognitionLanguage(all, "en", useDictationModels.getState().ready)).toBe("zh");
  await removeModels("zh");
  expect(device.installed.size).toBe(0);
});
