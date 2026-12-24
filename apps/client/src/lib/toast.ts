import { createStore } from "zustand/vanilla";

export type ToastTone = "neutral" | "ok" | "waiting" | "danger";

export interface ToastAction {
  label: string;
  onAction: () => void | Promise<void>;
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
  show: (opts: ShowToastOptions) => string;
  dismiss: (id: string) => void;
  clear: () => void;
}

const MAX_VISIBLE_TOASTS = 2;
const DEFAULT_TOAST_DURATION_MS = 2800;
const ACTION_TOAST_DURATION_MS = 4800;

const timers = new Map<string, ReturnType<typeof setTimeout>>();
let nextSeq = 0;

function cancelTimer(id: string) {
  const existing = timers.get(id);
  if (existing) {
    clearTimeout(existing);
    timers.delete(id);
  }
}

function scheduleTimer(id: string, durationMs: number) {
  cancelTimer(id);
  if (!(durationMs > 0 && Number.isFinite(durationMs))) return;
  const handle = setTimeout(() => {
    timers.delete(id);
    toastStore.getState().dismiss(id);
  }, durationMs);
  timers.set(id, handle);
}

export const toastStore = createStore<ToastStoreState>((set, get) => ({
  toasts: [],

  show: (opts) => {
    const requestedId = opts.id?.trim();
    const id = requestedId && requestedId.length > 0 ? requestedId : `toast-${++nextSeq}`;
    const tone: ToastTone = opts.tone ?? "neutral";
    const durationMs =
      opts.durationMs ?? (opts.action ? ACTION_TOAST_DURATION_MS : DEFAULT_TOAST_DURATION_MS);

    const item: ToastItem = {
      id,
      message: opts.message,
      tone,
      durationMs,
      ...(opts.action ? { action: opts.action } : {}),
      createdAt: Date.now(),
    };

    const current = get().toasts;
    const existingIdx = current.findIndex((entry) => entry.id === id);
    let next: ToastItem[];
    if (existingIdx >= 0) {
      next = current.slice();
      next[existingIdx] = item;
    } else {
      next = [...current, item];
      if (next.length > MAX_VISIBLE_TOASTS) {
        const evicted = next.slice(0, next.length - MAX_VISIBLE_TOASTS);
        for (const old of evicted) cancelTimer(old.id);
        next = next.slice(-MAX_VISIBLE_TOASTS);
      }
    }

    set({ toasts: next });
    scheduleTimer(id, durationMs);
    return id;
  },

  dismiss: (id) => {
    cancelTimer(id);
    const current = get().toasts;
    const next = current.filter((entry) => entry.id !== id);
    if (next.length === current.length) return;
    set({ toasts: next });
  },

  clear: () => {
    for (const handle of timers.values()) clearTimeout(handle);
    timers.clear();
    if (get().toasts.length === 0) return;
    set({ toasts: [] });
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
