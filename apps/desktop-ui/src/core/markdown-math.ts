import { useEffect, useState } from "react";
import type { MathPluginBundle } from "./markdown-math-bundle";

export type { MathPluginBundle };

let cachedBundle: MathPluginBundle | null = null;
let inflight: Promise<MathPluginBundle> | null = null;

/**
 * Lazily loads the KaTeX + remark-math + rehype-katex chunk only on the first
 * Markdown block that actually contains math delimiters. Non-math conversations
 * pay zero JS/CSS download or parse cost; once loaded, every later math block
 * resolves synchronously with zero flicker.
 */
export function loadMathPlugins(): Promise<MathPluginBundle> {
  if (cachedBundle) return Promise.resolve(cachedBundle);
  if (!inflight) {
    inflight = import("./markdown-math-bundle").then((mod) => {
      cachedBundle = mod.MATH_PLUGIN_BUNDLE;
      return cachedBundle;
    });
  }
  return inflight;
}

export function useMathPlugins(enabled: boolean): MathPluginBundle | null {
  const [bundle, setBundle] = useState<MathPluginBundle | null>(() => (enabled ? cachedBundle : null));

  useEffect(() => {
    if (!enabled) return;
    if (cachedBundle) {
      if (bundle !== cachedBundle) setBundle(cachedBundle);
      return;
    }
    let cancelled = false;
    void loadMathPlugins().then((loaded) => {
      if (!cancelled) setBundle(loaded);
    });
    return () => {
      cancelled = true;
    };
  }, [bundle, enabled]);

  return enabled ? (cachedBundle ?? bundle) : null;
}
