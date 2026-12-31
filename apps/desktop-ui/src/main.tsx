// First, so the cascade layer order is declared before any component stylesheet.
import "./styles/index.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { getDesktopCapability } from "./bridge";
import {
  handleAccountOAuthCallback,
  installFocusModality,
  installWindowVisibility,
  syncCodeFontFromStorage,
} from "./core";
import { initObservability } from "./core/observability";
import { App, resolveStoredAppearance } from "./App";
import { ErrorBoundary } from "./primitives/ErrorBoundary";
import { applyDesktopAppearance } from "./theme";
import "@fontsource-variable/inter";
import "@fontsource-variable/jetbrains-mono";

// Capture `#desktop=<capability>` and apply initial theme synchronously before first paint.
const desktopCapability = getDesktopCapability();
applyDesktopAppearance(resolveStoredAppearance());
syncCodeFontFromStorage();
installWindowVisibility();
installFocusModality();
// Strictly opt-in: no-op unless both VITE_LUMA_EYE_URL and VITE_LUMA_EYE_KEY are configured.
initObservability();

// OAuth popup callbacks forward their authorization code over BroadcastChannel without booting the workspace.
const handledOAuthPopup = !desktopCapability && handleAccountOAuthCallback();

const container = document.getElementById("root");
if (container && !handledOAuthPopup) {
  createRoot(container).render(
    <StrictMode>
      <ErrorBoundary
        source="root"
        fallbackTitle="界面遇到意外错误"
        fallbackDescription="工作台界面发生异常，请尝试重新加载，或复制脱敏后的错误摘要用于排查。"
      >
        <App />
      </ErrorBoundary>
    </StrictMode>,
  );
}
