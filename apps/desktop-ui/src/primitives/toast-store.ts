import { createStore } from "zustand/vanilla";

export type ToastTone = "neutral" | "ok" | "waiting" | "danger";

export interface ToastAction {
  label: string;
  onAction: () => void;
}

export interface ShowToastOptions {
  id?: string;
  message: string;
  tone?: ToastTone;
  durationMs?: number;
  action?: ToastAction;
}

export interface ToastItem {
  id: string;
  message: string;
  tone: ToastTone;
  durationMs: number;
  action?: ToastAction;
  createdAt: number;
}

export interface ToastStoreState {
  toasts: ToastItem[];
  paused: boolean;
  show: (opts: ShowToastOptions) => string;
  dismiss: (id: string) => void;
  clear: () => void;
  pause: () => void;
  resume: () => void;
}

const MAX_VISIBLE_TOASTS = 3;
const DEFAULT_TOAST_DURATION_MS = 3200;
const ACTION_TOAST_DURATION_MS = 5000;

interface ToastTimerEntry {
  handle: ReturnType<typeof setTimeout> | null;
  remainingMs: number;
  startedAt: number;
}

const timers = new Map<string, ToastTimerEntry>();
let nextIdSeq = 0;

function cancelTimer(id: string): void {
  const entry = timers.get(id);
  if (!entry) return;
  if (entry.handle !== null) {
    clearTimeout(entry.handle);
  }
  timers.delete(id);
}

function cancelAllTimers(): void {
  for (const entry of timers.values()) {
    if (entry.handle !== null) {
      clearTimeout(entry.handle);
    }
  }
  timers.clear();
}

function scheduleTimer(id: string, durationMs: number, paused: boolean): void {
  cancelTimer(id);
  if (!(durationMs > 0 && Number.isFinite(durationMs))) return;
  if (paused) {
    timers.set(id, {
      handle: null,
      remainingMs: durationMs,
      startedAt: 0,
    });
    return;
  }
  const startedAt = Date.now();
  const handle = setTimeout(() => {
    timers.delete(id);
    toastStore.getState().dismiss(id);
  }, durationMs);
  timers.set(id, {
    handle,
    remainingMs: durationMs,
    startedAt,
  });
}

function announceToast(message: string, tone: ToastTone): void {
  if (typeof document === "undefined" || typeof document.ariaNotify !== "function") {
    return;
  }
  try {
    document.ariaNotify(message, {
      priority: tone === "danger" ? "high" : "normal",
    });
  } catch {
    // Feature-detected call: ignore host engines rejecting options.
  }
}

export const toastStore = createStore<ToastStoreState>((set, get) => ({
  toasts: [],
  paused: false,

  show: (opts) => {
    const requestedId = opts.id?.trim();
    const id = requestedId && requestedId.length > 0 ? requestedId : `ls-toast-${++nextIdSeq}`;
    const tone: ToastTone = opts.tone ?? "neutral";
    const durationMs =
      opts.durationMs ??
      (opts.action ? ACTION_TOAST_DURATION_MS : DEFAULT_TOAST_DURATION_MS);

    const item: ToastItem = {
      id,
      message: opts.message,
      tone,
      durationMs,
      ...(opts.action ? { action: opts.action } : {}),
      createdAt: Date.now(),
    };

    const current = get().toasts;
    const existingIndex = current.findIndex((entry) => entry.id === id);
    let next: ToastItem[];
    if (existingIndex >= 0) {
      next = current.slice();
      next[existingIndex] = item;
    } else {
      next = [...current, item];
      if (next.length > MAX_VISIBLE_TOASTS) {
        const evicted = next.slice(0, next.length - MAX_VISIBLE_TOASTS);
        for (const old of evicted) {
          cancelTimer(old.id);
        }
        next = next.slice(-MAX_VISIBLE_TOASTS);
      }
    }

    set({ toasts: next });
    scheduleTimer(id, durationMs, get().paused);
    announceToast(opts.message, tone);
    return id;
  },

  dismiss: (id) => {
    cancelTimer(id);
    const current = get().toasts;
    const next = current.filter((entry) => entry.id !== id);
    if (next.length === current.length) return;
    if (next.length === 0) {
      cancelAllTimers();
      set({ toasts: [], paused: false });
      return;
    }
    set({ toasts: next });
  },

  clear: () => {
    cancelAllTimers();
    if (get().toasts.length === 0 && !get().paused) return;
    set({ toasts: [], paused: false });
  },

  pause: () => {
    if (get().paused) return;
    const now = Date.now();
    for (const entry of timers.values()) {
      if (entry.handle !== null) {
        clearTimeout(entry.handle);
        entry.handle = null;
        const elapsed = Math.max(0, now - entry.startedAt);
        entry.remainingMs = Math.max(0, entry.remainingMs - elapsed);
      }
    }
    set({ paused: true });
  },

  resume: () => {
    if (!get().paused) return;
    const now = Date.now();
    set({ paused: false });
    for (const [id, entry] of [...timers.entries()]) {
      if (entry.handle === null) {
        entry.startedAt = now;
        entry.handle = setTimeout(() => {
          timers.delete(id);
          toastStore.getState().dismiss(id);
        }, entry.remainingMs);
      }
    }
  },
}));

export function showToast(opts: ShowToastOptions): string {
  return toastStore.getState().show(opts);
}

export function dismissToast(id: string): void {
  toastStore.getState().dismiss(id);
}

export function clearToasts(): void {
  toastStore.getState().clear();
}
