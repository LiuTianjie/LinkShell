import { HostImageCache } from "@linkshell/client-core";

export const DEFAULT_RESOLVED_URI_CACHE_CHARS = 24 * 1024 * 1024;
const MAX_RATIO_ENTRIES = 500;
const MAX_REQUESTED_ENTRIES = 1000;

export interface BoundedUriCache {
  get(key: string): string | undefined;
  set(key: string, uri: string): void;
  delete(key: string): void;
  deletePrefix(prefix: string): void;
  clear(): void;
  readonly size: number;
  readonly chars: number;
}

/**
 * Character-budgeted LRU cache for resolved `data:image/...` URIs so long chat sessions
 * cannot grow unbounded in memory or bypass `ClientStore`'s image budget.
 */
export function createBoundedUriCache(maxChars = DEFAULT_RESOLVED_URI_CACHE_CHARS): BoundedUriCache {
  const entries = new Map<string, string>();
  let totalChars = 0;

  const removeKey = (key: string) => {
    const existing = entries.get(key);
    if (existing === undefined) return;
    entries.delete(key);
    totalChars -= existing.length;
  };

  return {
    get(key: string): string | undefined {
      const hit = entries.get(key);
      if (hit !== undefined) {
        entries.delete(key);
        entries.set(key, hit);
      }
      return hit;
    },

    set(key: string, uri: string): void {
      removeKey(key);
      if (uri.length > maxChars && maxChars > 0) {
        // Still keep a single oversized image so the currently visible row renders,
        // after evicting older entries.
        entries.clear();
        totalChars = 0;
        entries.set(key, uri);
        totalChars = uri.length;
        return;
      }
      entries.set(key, uri);
      totalChars += uri.length;
      for (const oldest of entries.keys()) {
        if (totalChars <= maxChars || oldest === key) break;
        removeKey(oldest);
      }
    },

    delete(key: string): void {
      removeKey(key);
    },

    deletePrefix(prefix: string): void {
      for (const key of [...entries.keys()]) {
        if (key.startsWith(prefix)) removeKey(key);
      }
    },

    clear(): void {
      entries.clear();
      totalChars = 0;
    },

    get size(): number {
      return entries.size;
    },

    get chars(): number {
      return totalChars;
    },
  };
}

export const resolvedUris = createBoundedUriCache();
export const hostImages = new HostImageCache();
export const imageRequested = new Set<string>();
export const imageRatios = new Map<string, number>();

export function markImageRequested(key: string): void {
  imageRequested.delete(key);
  imageRequested.add(key);
  while (imageRequested.size > MAX_REQUESTED_ENTRIES) {
    const oldest = imageRequested.values().next().value as string | undefined;
    if (!oldest) break;
    imageRequested.delete(oldest);
  }
}

export function rememberImageRatio(key: string, ratio: number): void {
  imageRatios.delete(key);
  imageRatios.set(key, ratio);
  while (imageRatios.size > MAX_RATIO_ENTRIES) {
    const oldest = imageRatios.keys().next().value as string | undefined;
    if (!oldest) break;
    imageRatios.delete(oldest);
  }
}

/**
 * Clears in-memory decoded/base64 image caches on password lock, logout, or computer removal
 * so sensitive images never remain resident in RAM after access is revoked.
 */
export function clearAttachmentImageCaches(computerKey?: string): void {
  if (!computerKey) {
    resolvedUris.clear();
    hostImages.clear();
    imageRequested.clear();
    imageRatios.clear();
    return;
  }
  const eventPrefix = `event:${computerKey}\0`;
  const filePrefix = `file:${computerKey}\0`;
  resolvedUris.deletePrefix(eventPrefix);
  // HostImageCache keys do not expose prefix iteration; clearing it is cheap and safe on lock/removal.
  hostImages.clear();
  for (const key of [...imageRequested]) {
    if (key.startsWith(eventPrefix) || key.startsWith(filePrefix)) imageRequested.delete(key);
  }
  for (const key of [...imageRatios.keys()]) {
    if (key.startsWith(eventPrefix) || key.startsWith(filePrefix)) imageRatios.delete(key);
  }
}
