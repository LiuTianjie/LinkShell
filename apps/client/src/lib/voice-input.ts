import { useCallback, useEffect, useRef, useState } from "react";
import { createStore, type StoreApi } from "zustand/vanilla";
import { AppState } from "react-native";
import { cancelNativeSpeech, hasNativeSpeechSupport, startNativeSpeech, stopNativeSpeech, subscribeNativeSpeech } from "../../modules/link-layout";
import { localePack, recognitionLanguage, savedChoice } from "./dictation-packs";
import { voiceLexicon } from "./voice-lexicon";
import { haptics } from "./haptics";
import { localText } from "./locale-text";
import { VoiceSession, type VoicePhase } from "./voice-session";
export { mergeVoiceTranscript } from "./voice-session";

const VOICE_WAVE_BAR_COUNT = 22;
const quietLevels = () => Array<number>(VOICE_WAVE_BAR_COUNT).fill(0.08);
let nextRecording = 0;

interface DictatedDraft {
  key: string;
  prefix: string;
  speech: string;
  edited?: string;
}


/** Normalize iOS dBFS readings; Android supplies an already normalized RMS level. */
export function normalizeDecibels(db: number | null | undefined): number {
  if (typeof db !== "number" || !Number.isFinite(db)) return 0.08;
  return Math.max(0.08, Math.min(1, (Math.max(-56, Math.min(0, db)) + 56) / 50));
}

interface UseVoiceInputOptions {
  currentText: string;
  onChangeText: (next: string) => void;
  onSendAfterStop?: (finalText: string) => void;
  onError?: (message: string) => void;
  localeId?: string;
  context?: string[];
  draftId?: string;
  terminal?: boolean;
}

interface VoiceInputController {
  recording: boolean;
  processing: boolean;
  finishing: boolean;
  prepareEdit: (text: string) => (() => void) | undefined;
  editDraft: (text: string) => void;
  canceling: boolean;
  elapsedSeconds: number;
  levels: StoreApi<number[]>;
  partialText: string;
  setCanceling: (canceling: boolean) => void;
  start: () => Promise<boolean>;
  stop: (sendImmediately?: boolean) => Promise<string | null>;
  cancel: () => Promise<void>;
}

export function useVoiceInput(options: UseVoiceInputOptions): VoiceInputController {
  const callbacks = useRef(options);
  callbacks.current = options;
  const [phase, setPhase] = useState<VoicePhase>("idle");
  const [canceling, setCanceling] = useState(false);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [partialText, setPartialText] = useState("");
  // Meter updates should not render the entire composer or terminal 12 times per second.
  const [levels] = useState(() => createStore<number[]>(quietLevels));
  const mounted = useRef(true);
  const active = useRef({ id: "", key: "", locale: "", correct: (text: string) => text });
  const dictated = useRef<DictatedDraft | null>(null);
  const recognized = useRef("");
  const [session] = useState(() => new VoiceSession({
    available: hasNativeSpeechSupport,
    start: async (isCurrent) => {
      const [models, prefs] = await Promise.all([import("./dictation-models"), import("./voice-preferences")]);
      await models.checkModels();
      const canStart = () => isCurrent() && mounted.current && AppState.currentState !== "background";
      if (!canStart()) return { ok: false };
      const key = prefs.dictationKey();
      const settings = prefs.readDictation(key);
      const { localeId, context, terminal } = callbacks.current;
      const fallback = localeId ?? "zh";
      const state = models.useDictationModels.getState();
      const choice = savedChoice(settings, fallback, state.ready);
      const language = recognitionLanguage(choice, fallback, state.ready);
      if (!state.checked || state.transfer?.phase === "removing" || !language) {
        // Never open the microphone automatically after a long first download.
        const { router } = await import("expo-router");
        if (canStart()) router.push({ pathname: "/dictation", params: { setup: "1" } });
        return { ok: false, handled: true };
      }
      const { AudioModule } = await import("expo-audio");
      if (!canStart()) return { ok: false };
      const permission = await AudioModule.requestRecordingPermissionsAsync();
      if (!permission.granted) return { ok: false, reason: localText({ zh: "请在系统设置中允许 LinkShell 使用麦克风", en: "Allow LinkShell to use the microphone in Settings", ja: "設定で LinkShell にマイクの使用を許可してください" }) };
      if (!canStart()) return { ok: false };
      const locale = language.startsWith("auto:") ? localePack(language.slice(5).split(",")[0]!) : language;
      const lexicon = voiceLexicon(settings, context ?? [], terminal);
      const { id } = active.current;
      active.current = { id, key, locale, correct: lexicon.correct };
      return startNativeSpeech(id, language, lexicon.hints, settings.processing ?? "auto");
    },
    stop: async () => {
      const { id, correct } = active.current;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const final = await Promise.race([stopNativeSpeech(id), new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(localText({ zh: "听写超时，已保留草稿", en: "Dictation timed out. Draft kept.", ja: "音声入力がタイムアウトしました。下書きを保持しました" }))), 15000);
        })]);
        if (!final.text.trim()) throw new Error(localText({ zh: "没有听清，请再试一次", en: "No speech detected. Try again.", ja: "音声を認識できませんでした。もう一度お試しください" }));
        return { text: correct(final.text) };
      } finally {
        clearTimeout(timer);
      }
    },
    cancel: () => cancelNativeSpeech(active.current.id),
    subscribe: (events) => {
      const id = Date.now() + "-" + ++nextRecording;
      active.current.id = id;
      return subscribeNativeSpeech(id, {
        ...events,
        onResult: (event) => events.onResult({ ...event, text: active.current.correct(event.text) }),
      });
    },
  }, {
    phase: (next) => { if (mounted.current) setPhase(next); },
    text: (merged, transcript) => {
      if (!mounted.current) return;
      recognized.current = transcript;
      setPartialText(transcript);
      callbacks.current.onChangeText(merged);
    },
    level: ({ level, db }) => {
      if (!mounted.current) return;
      const value = Number.isFinite(level) ? Math.max(0.08, Math.min(1, level)) : normalizeDecibels(db);
      levels.setState((old) => [...old.slice(1), value], true);
    },
    error: (message) => {
      if (!mounted.current) return;
      haptics.error();
      callbacks.current.onError?.(message);
    },
    send: (text) => { if (mounted.current) callbacks.current.onSendAfterStop?.(text); },
    localeId: () => active.current.locale,
  }));

  useEffect(() => {
    dictated.current = null;
    return () => { void session.cancel(false); };
  }, [session, options.draftId]);

  useEffect(() => {
    mounted.current = true;
    const subscription = AppState.addEventListener("change", (state) => {
      void session.appStateChanged(state);
    });
    return () => {
      mounted.current = false;
      subscription.remove();
      void session.cancel(false);
    };
  }, [session]);

  useEffect(() => {
    if (phase !== "recording") return;
    const startedAt = Date.now();
    const timer = setInterval(() => setElapsedSeconds(Math.floor((Date.now() - startedAt) / 1000)), 250);
    return () => clearInterval(timer);
  }, [phase]);

  const start = useCallback(async () => {
    if (session.phase !== "idle") return false;
    dictated.current = null;
    recognized.current = "";
    setPartialText(""); setCanceling(false); setElapsedSeconds(0);
    levels.setState(quietLevels(), true);
    const started = await session.start(callbacks.current.currentText);
    if (started) haptics.medium();
    return started;
  }, [levels, session]);
  const stop = useCallback(async (send = false) => {
    setCanceling(false);
    const merged = await session.stop(send);
    const speech = recognized.current.trim();
    if (!send && merged && speech && merged.endsWith(speech)) {
      dictated.current = { key: active.current.key, prefix: merged.slice(0, -speech.length), speech };
    }
    return merged;
  }, [session]);
  const cancel = useCallback(async () => {
    setCanceling(false);
    await session.cancel();
  }, [session]);

  useEffect(() => {
    // Clearing a draft ends its provenance even if the next typed message is short.
    if (phase === "idle" && !options.currentText) dictated.current = null;
  }, [phase, options.currentText]);

  const editDraft = useCallback((text: string) => {
    const source = dictated.current;
    if (!source || !text.startsWith(source.prefix) || !text.trim()) dictated.current = null;
    else source.edited = text;
  }, []);

  // The composer optimistically clears its draft before delivery resolves.
  // Snapshot the confirmed edit now, and persist it only after delivery.
  const prepareEdit = useCallback((text: string) => {
    const source = dictated.current;
    if (!source || source.edited !== text || !text.startsWith(source.prefix)) return;
    const after = text.slice(source.prefix.length);
    if (!after || after === source.speech) return;
    return () => {
      if (dictated.current === source) dictated.current = null;
      void import("./voice-preferences").then(({ rememberEdit }) => {
        rememberEdit(source.key, source.speech, after);
      }).catch(() => { /* A keychain error must never retry a successful send. */ });
    };
  }, []);

  return {
    recording: phase !== "idle",
    processing: phase === "starting" || phase === "stopping",
    finishing: phase === "stopping",
    canceling, elapsedSeconds, levels, partialText, setCanceling, start, stop, cancel, editDraft, prepareEdit,
  };
}
