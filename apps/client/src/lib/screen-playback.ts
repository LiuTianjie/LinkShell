import { t } from "@linkshell/client-core";
import { currentLocale, localText } from "./locale-text";
import type { ScreenMode, ScreenPacing, ScreenWidth } from "./settings";

export type ScreenPlaybackMode = "native" | "standard" | "relay";

interface ScreenPlayback {
  mode: ScreenPlaybackMode;
  generation: number;
}

type Action =
  | { type: "restart"; nativeAvailable: boolean }
  | { type: "unavailable"; mode: ScreenPlaybackMode; generation: number };

export function initialScreenPlayback(nativeAvailable: boolean): ScreenPlayback {
  return { mode: nativeAvailable ? "native" : "standard", generation: 0 };
}

/** A delayed failure from a discarded player must not skip the next working route. */
export function screenPlayback(state: ScreenPlayback, action: Action): ScreenPlayback {
  if (action.type === "restart") return { ...initialScreenPlayback(action.nativeAvailable), generation: state.generation + 1 };
  if (action.generation !== state.generation || action.mode !== state.mode || state.mode === "relay") return state;
  return { ...state, mode: state.mode === "native" ? "standard" : "relay" };
}

interface ScreenFailureResolution {
  nextPlayback?: ScreenPlaybackMode;
  failure?: string;
}

/**
 * Resolves the 3-layer fallback transition (`native` Rust UDP + TURN -> `standard` WebView -> `relay` RPC byte relay)
 * uniformly for iOS and Android unless the screen was taken over or ended idle.
 * When a playback mode had already delivered live video (`wasLive`), prefer auto-reconnecting on that
 * same path instead of silently downgrading native playback after an OS background suspension or network blip.
 */
export function resolveScreenPlaybackFailure(params: {
  failedPlayback: ScreenPlaybackMode;
  description?: string;
  takenMessage: string;
  idleMessage: string;
  defaultFailureMessage?: string;
  wasLive?: boolean;
  canAutoReconnect?: boolean;
}): ScreenFailureResolution {
  const {
    failedPlayback,
    description,
    takenMessage,
    idleMessage,
    defaultFailureMessage = localText({ zh: "屏幕显示已中断，请重新连接", en: "The screen stopped. Reconnect to continue.", ja: "画面の表示が中断しました。再接続してください" }),
    wasLive = false,
    canAutoReconnect = false,
  } = params;
  if (description === takenMessage || description === idleMessage) {
    return { failure: description };
  }
  if (wasLive && canAutoReconnect) {
    return { nextPlayback: failedPlayback };
  }
  if (failedPlayback === "relay") {
    return { failure: description || defaultFailureMessage };
  }
  return { nextPlayback: failedPlayback === "native" ? "standard" : "relay" };
}

interface ScreenDimensionMetrics {
  width: number;
  height: number;
  scale?: number;
}

/**
 * Formats a tablet / large-screen viewer's geometry as `WxH@scale` for the host's `match` query
 * so macOS (`ScreenMatch`) and Windows (`MttVDD`) hosts match the iPad/tablet aspect ratio and
 * eliminate top/bottom letterbox bars. Returns undefined on narrow phone screens.
 */
export function mobileScreenMatch(
  windowMetrics?: ScreenDimensionMetrics,
  screenMetrics?: ScreenDimensionMetrics,
): string | undefined {
  const format = (w: number, h: number, rawScale: number | undefined): string | undefined => {
    const width = Math.round(w);
    const height = Math.round(h);
    if (!(width >= 800 && height >= 500 && width >= height)) return undefined;
    const scale = Math.min(4, Math.max(1, Math.round((rawScale || 1) * 100) / 100));
    return `${width}x${height}@${scale}`;
  };
  if (windowMetrics) {
    const fromWindow = format(windowMetrics.width, windowMetrics.height, windowMetrics.scale ?? screenMetrics?.scale);
    if (fromWindow) return fromWindow;
  }
  if (screenMetrics) {
    const longSide = Math.max(screenMetrics.width, screenMetrics.height);
    const shortSide = Math.min(screenMetrics.width, screenMetrics.height);
    return format(longSide, shortSide, screenMetrics.scale ?? windowMetrics?.scale);
  }
  return undefined;
}

/** Builds the viewer page query parameters shared identically by iOS and Android receivers. */
export function buildScreenViewerQuery(params: {
  token: string;
  playback: ScreenPlaybackMode;
  display: number;
  width: ScreenWidth | string;
  mode: ScreenMode;
  via: "direct" | "relay";
  isDirectComputer: boolean;
  pacing: ScreenPacing;
  audio: boolean;
  match?: string;
  fastRelay?: boolean;
}): URLSearchParams {
  const query = new URLSearchParams({
    token: params.token,
    video: params.playback === "relay" ? "0" : "1",
    display: String(params.display),
    width: params.width,
    mode: params.mode,
  });
  if (params.playback === "native") query.set("transport", "native");
  if (params.via === "relay" && !params.isDirectComputer) query.set("q", "low");
  if (params.playback !== "relay") query.set("fallback", "relay");
  if (params.pacing === "smooth") query.set("pacing", "smooth");
  if (params.audio && params.playback !== "native") query.set("audio", "1");
  if (params.match) query.set("match", params.match);
  if (params.fastRelay) query.set("fastRelay", "1");
  query.set("nativeLoading", "1");
  query.set("turn", "1");
  return query;
}

/** Formats the active remote screen transport path label for mobile UI headers. */
export function formatScreenConnectionPath(params: {
  playback: ScreenPlaybackMode;
  nativePath?: "lan" | "direct" | "relay" | null;
  videoPath?: "lan" | "direct" | "relay" | null;
  streamVia?: "direct" | "relay";
  isDirectComputer: boolean;
}): string {
  const mediaPath = params.playback === "native"
    ? params.nativePath
    : params.playback === "standard"
      ? params.videoPath
      : null;
  const direct = () => localText({ zh: "直连", en: "Direct", ja: "直接接続" });
  if (mediaPath === "lan") return t(currentLocale(), "connection.lanDirect");
  if (mediaPath === "direct") return direct();
  if (mediaPath === "relay") return localText({ zh: "经中转服务器", en: "Via relay server", ja: "リレーサーバー経由" });
  return params.streamVia === "direct" || params.isDirectComputer ? direct() : localText({ zh: "经网关中转", en: "Via gateway", ja: "ゲートウェイ経由" });
}

/** Host WebSocket control payload toggling remote audio streaming. */
export function screenAudioControlMessage(enabled: boolean): { t: "audio"; enabled: boolean } {
  return { t: "audio", enabled };
}

/**
 * Generates idempotent JS injected into the WebView viewer to sync Web Audio state,
 * unlock suspended `AudioContext`, and send `{ t: "audio", enabled }` over the viewer WS.
 */
export function screenAudioInjectScript(enabled: boolean): string {
  const flag = enabled ? "true" : "false";
  return `(function(){var en=${flag};if(typeof window!=="undefined"){window.__linkshellTargetAudio=en;if(!window.__linkshellAudioUnlockBound&&typeof addEventListener==="function"){window.__linkshellAudioUnlockBound=true;var unlock=function(){if(window.__linkshellTargetAudio&&typeof unlockScreenAudio==="function")unlockScreenAudio();};["pointerdown","touchstart","click","keydown"].forEach(function(ev){addEventListener(ev,unlock,{capture:true,passive:true});});}if(typeof audioEnabled!=="undefined"){if(audioEnabled!==en){if(typeof toggleAudio==="function"){window.__linkshellSyncingAudio=true;try{toggleAudio();}finally{window.__linkshellSyncingAudio=false;}}else{audioEnabled=en;if(en&&typeof unlockScreenAudio==="function")unlockScreenAudio();if(typeof refreshAudioButton==="function")refreshAudioButton();if(typeof send==="function")send({t:"audio",enabled:en});}}else if(en&&typeof unlockScreenAudio==="function"){unlockScreenAudio();}}else if(typeof send==="function"){send({t:"audio",enabled:en});}}})();true;`;
}

/** Hooks WebView `#audiobar` toggles back into React Native so RN header controls stay in sync. */
export function screenAudioBridgeInstallScript(): string {
  return `(function(){if(typeof window!=="undefined"&&!window.__linkshellAudioHooked&&typeof toggleAudio==="function"){window.__linkshellAudioHooked=true;var orig=toggleAudio;toggleAudio=function(){var res=orig.apply(this,arguments);if(!window.__linkshellSyncingAudio&&window.ReactNativeWebView&&typeof audioEnabled==="boolean"){window.ReactNativeWebView.postMessage(JSON.stringify({type:"audio",enabled:audioEnabled}));}return res;};}})();true;`;
}

/**
 * Compatibility bridge injected on iOS native playback so older hosts (whose viewer page
 * focused `#typing` on every mouse click and didn't report popover state to `LinkScreenView`)
 * never pop up the `#keys` toolbar on mouse clicks, never double-fire scroll/right-click events
 * handled natively by `LinkScreenView`, and keep `hardwareKeys` + `panelOpen` state in sync.
 */
export function screenNativePointerBridgeScript(): string {
  return `(function(){if(typeof window==="undefined"||typeof document==="undefined"||window.__linkshellNativePointerBridge||window.__linkshellNativePointerHandled)return;window.__linkshellNativePointerBridge=true;var handler=window.webkit&&window.webkit.messageHandlers&&window.webkit.messageHandlers.linkshellScreen;if(!handler)return;var style=document.createElement("style");style.textContent="#typing,#shortcut{pointer-events:none!important;}";(document.head||document.documentElement).appendChild(style);var byId=function(id){return document.getElementById(id);};var isOpen=function(id){var el=byId(id);if(!el||el.classList.contains("gone"))return false;if(typeof getComputedStyle==="function"&&getComputedStyle(el).display==="none")return false;return true;};var isControlling=function(){var el=byId("mode");return!!(el&&el.classList.contains("on"));};var isEditable=function(el){if(!el||el===document.body||el===document.documentElement)return false;var tag=el.tagName;return tag==="INPUT"||tag==="TEXTAREA"||tag==="SELECT"||el.isContentEditable===true;};var postState=function(focus){try{handler.postMessage({kind:"hardwareKeys",controlling:isControlling(),webInputFocused:isEditable(document.activeElement),panelOpen:isOpen("menu")||isOpen("connection")||isOpen("sheet")||isOpen("composer"),focus:focus===true});}catch(e){}};var allowKeysUntil=0;var allowKeys=function(){allowKeysUntil=Date.now()+800;};["keyboard","sheetkeys","keys"].forEach(function(id){var el=byId(id);if(!el)return;el.addEventListener("pointerdown",allowKeys,true);el.addEventListener("pointerup",allowKeys,true);});if(typeof window.linkshellKeyboard==="function"){var origKb=window.linkshellKeyboard;window.linkshellKeyboard=function(){allowKeys();return origKb.apply(this,arguments);};}["typing","shortcut"].forEach(function(id){var el=byId(id);if(!el)return;var origFocus=el.focus.bind(el);el.focus=function(){if(Date.now()>allowKeysUntil){postState(true);return;}return origFocus.apply(el,arguments);};el.addEventListener("focus",function(ev){if(Date.now()>allowKeysUntil){el.blur();postState(true);ev.stopImmediatePropagation();}},true);});var stage=byId("stage");if(stage){stage.addEventListener("pointerdown",function(ev){if(ev.pointerType==="mouse"){allowKeysUntil=0;if(ev.button===2&&isControlling()){ev.preventDefault();ev.stopImmediatePropagation();postState(true);}}},true);stage.addEventListener("wheel",function(ev){if(!ev.ctrlKey&&isControlling()){ev.preventDefault();ev.stopImmediatePropagation();}},{capture:true,passive:false});}if(typeof MutationObserver==="function"){var mo=new MutationObserver(function(){postState(false);});["mode","menu","connection","sheet","composer"].forEach(function(id){var el=byId(id);if(el)mo.observe(el,{attributes:true,attributeFilter:["class","style"]});});}document.addEventListener("focusin",function(){postState(false);});document.addEventListener("focusout",function(){setTimeout(function(){postState(false);},0);});postState(false);})();true;`;
}

export function isScreenAudioAvailable(playback: ScreenPlaybackMode, nativeAudioAvailable?: boolean): boolean {
  return playback === "native" ? nativeAudioAvailable !== false : true;
}

/** Older hosts embed a second progress card, even in the playback-permission prompt. */
export function screenAppLoadingGuardScript(): string {
  return `(function(){
    var id = "__ls_app_loading_guard";
    var parent = document.head || document.documentElement;
    if (!parent || document.getElementById(id)) return;
    var style = document.createElement("style");
    style.id = id;
    style.textContent = '#note[data-state]:not([data-state="error"]):not([data-state="blocked"]),#note .screen-loading-art,#note .screen-loading-steps{display:none!important;}';
    parent.appendChild(style);
  })();true;`;
}

/** Before pictureReady existed, the viewer dismissed #note when it painted the first frame. */
export function legacyScreenProgressScript(): string {
  return `(function(){
    var note = document.getElementById("note");
    if (!note || note.__linkshellWatching) return;
    note.__linkshellWatching = true;
    var previous;
    function sync() {
      var phase = note.dataset.state;
      if (!phase) {
        // The earliest viewers used plain text for both progress and actionable messages.
        var text = note.textContent.trim();
        if (note.classList.contains("gone")) phase = "ready";
        else if (text && !text.startsWith("正在") && text !== "屏幕已暂停") phase = "blocked";
      }
      if (phase === previous) return;
      previous = phase;
      if (phase === "ready" || phase === "blocked" || phase === "error") {
        window.ReactNativeWebView.postMessage(JSON.stringify({type:"screenLoading", phase:phase}));
      }
      if (phase === "ready") observer.disconnect();
    }
    var observer = new MutationObserver(sync);
    observer.observe(note, {attributeFilter:["data-state","class"], childList:true});
    sync();
  })();true;`;
}
