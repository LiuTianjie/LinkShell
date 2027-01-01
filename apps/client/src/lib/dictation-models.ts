import { File, Paths } from "expo-file-system";
import { create } from "zustand";
import { dictationAsset, hasNativeSpeechSupport } from "../../modules/link-layout";
import {
  allModels, downloadBytes, filesToRemove, missingFiles, modelSize, modelsURL, packs, spaceNeeded,
  type ModelChoice, type ModelFile, type Removal,
} from "./dictation-packs";
import { localText } from "./locale-text";

interface Transfer {
  file?: ModelFile;
  phase: "downloading" | "installing" | "removing";
  bytes: number;
  total: number;
}

interface State {
  ready: ModelFile[];
  checked: boolean;
  checking: boolean;
  transfer?: Transfer;
  error?: string;
}

export const useDictationModels = create<State>(() => ({ ready: [], checked: false, checking: false }));
const { getState, setState } = useDictationModels;
let checking: Promise<void> | undefined;
let controller: AbortController | undefined;
const archive = (name: ModelFile) => new File(Paths.cache, "ls-asr-" + name + ".gz");
const storageError = () => localText({
  zh: "无法读写离线模型，请检查手机存储空间后重试。",
  en: "Cannot access the models. Check free storage and retry.",
  ja: "モデルを読み書きできません。空き容量を確認して再試行してください。",
});

function discard(name: ModelFile) {
  const file = archive(name);
  if (file.exists) file.delete();
}

// Hash files off the JS thread once per process. The manager also offers a fresh scan.
export function checkModels(force = false): Promise<void> {
  if (checking) return checking;
  if (getState().transfer || (getState().checked && !force)) return Promise.resolve();
  setState({ checking: true, error: undefined });
  checking = (async () => {
    const ready: ModelFile[] = [];
    if (!hasNativeSpeechSupport()) {
      setState({ error: localText({ zh: "请更新应用以使用离线听写。", en: "Update the app for offline dictation.", ja: "アプリを更新してください。" }) });
      return;
    }
    for (const name of allModels) {
      discard(name);
      const result = await dictationAsset(name, "check");
      if (result < 0) throw new Error();
      if (result === 1) ready.push(name);
    }
    setState({ ready, checked: true });
  })().catch(() => setState({ error: storageError(), checked: false })).finally(() => {
    checking = undefined;
    setState({ checking: false });
  });
  return checking;
}

export function cancelModelDownload() {
  controller?.abort();
}

export async function downloadModels(choice: ModelChoice) {
  const { ready, checked, transfer } = getState();
  if (checking || transfer || !checked) return;
  const missing = missingFiles(choice, ready);
  if (!missing.length) return;
  const total = downloadBytes(missing);
  const request = new AbortController();
  controller = request;
  let completed = 0;
  let message = storageError();
  let last = -1;
  const update = (phase: Transfer["phase"], bytes: number, file?: ModelFile) => {
    setState({ transfer: { file, phase, total, bytes } });
  };
  setState({ error: undefined });
  update("downloading", 0);
  try {
    const required = spaceNeeded(missing);
    if (Paths.availableDiskSpace < required) {
      const size = modelSize(required);
      message = localText({ zh: `需要至少 ${size} 可用空间，请清理后重试。`, en: `Free at least ${size} and retry.`, ja: `${size} 以上の空き容量が必要です。` });
      throw new Error();
    }
    for (const name of missing) {
      if (request.signal.aborted) break;
      const expected = packs[name].bytes;
      const file = archive(name);
      const timeout = new AbortController();
      const cancel = () => timeout.abort();
      request.signal.addEventListener("abort", cancel);
      let timer = setTimeout(cancel, 45000);
      try {
        update("downloading", completed, name);
        message = localText({
          zh: "下载中断，请检查网络后重试。已安装的文件会保留。",
          en: "Download interrupted. Check your connection and retry. Installed files are kept.",
          ja: "ダウンロードが中断されました。通信を確認してください。導入済みのファイルは残ります。",
        });
        await File.downloadFileAsync(modelsURL + name + ".gz", file, {
          signal: timeout.signal,
          idempotent: true,
          onProgress: ({ bytesWritten }) => {
            if (controller !== request || timeout.signal.aborted) return;
            if (bytesWritten > expected) return cancel();
            clearTimeout(timer);
            timer = setTimeout(cancel, 45000);
            const bytes = completed + bytesWritten;
            const progress = Math.floor(bytes / total * 200);
            if (last !== progress) {
              last = progress;
              update("downloading", bytes, name);
            }
          },
        });
        clearTimeout(timer);
        if (request.signal.aborted) break;
        update("installing", completed + expected, name);
        message = localText({ zh: "模型校验未通过，请重新下载。", en: "Model verification failed. Download again.", ja: "検証に失敗しました。再ダウンロードしてください。" });
        if (file.size !== expected) throw new Error();
        const result = await dictationAsset(name, "install");
        if (result < 0) message = storageError();
        if (result !== 1) throw new Error();
        completed += expected;
        setState((s) => ({ ready: [...s.ready, name] }));
      } finally {
        clearTimeout(timer);
        request.signal.removeEventListener("abort", cancel);
        discard(name);
      }
    }
  } catch {
    if (!request.signal.aborted) setState({ error: message });
  } finally {
    controller = undefined;
    setState({ transfer: undefined });
  }
}

export async function removeModels(language: Removal) {
  const { ready, transfer } = getState();
  if (checking || transfer) return false;
  setState({ error: undefined, transfer: { phase: "removing", total: 0, bytes: 0 } });
  try {
    for (const file of filesToRemove(language, ready)) {
      if (await dictationAsset(file, "remove") !== 1) throw new Error();
      setState((s) => ({ ready: s.ready.filter((x) => x !== file) }));
    }
    return true;
  } catch {
    setState({ error: storageError() });
    return false;
  } finally {
    setState({ transfer: undefined });
  }
}
