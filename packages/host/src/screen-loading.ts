import { escapeHtml, VIEWER_LANGS, type ViewerCopy, type ViewerLocale } from "./screen-viewer/lang.js";

// Only the standalone browser draws progress. Mobile needs the error and playback prompts.
export const SCREEN_LOADING_STYLE = String.raw`
  #note { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center;
    padding: max(28px, env(safe-area-inset-top)) 24px max(88px, env(safe-area-inset-bottom));
    color: #f4f4f7; text-align: center; pointer-events: none; background: rgba(8,9,14,.94); }
  .screen-loading-card { width: min(100%, 340px); }
  #screen-loading-title { margin: 0; font-size: calc(17px * var(--text-scale, 1)); font-weight: 600; letter-spacing: -.3px; }
  #screen-loading-detail { margin: 10px 0 0; color: rgba(255,255,255,.52); font-size: calc(13px * var(--text-scale, 1)); line-height: 1.7; overflow-wrap: anywhere; }
  #screen-loading-retry { pointer-events: auto; margin-top: 22px; min-height: 44px; padding: 0 20px; border-radius: 22px;
    border: 1px solid rgba(255,255,255,.18); background: rgba(255,255,255,.07); color: #eeeef4; font: inherit; font-size: 13px; cursor: pointer; }
  #screen-loading-retry:hover { background: rgba(255,255,255,.13); }
`;

export const BROWSER_PROGRESS_STYLE = String.raw`
  .screen-loading-art { position: relative; width: 104px; height: 84px; margin: 0 auto 28px; color: #8d9bff; }
  .screen-loading-monitor { position: absolute; inset: 6px 4px 17px; border: 1px solid rgba(141,155,255,.5); border-radius: 8px;
    background: rgba(141,155,255,.05); overflow: hidden; }
  .screen-loading-monitor::before { content: ''; position: absolute; top: 12px; left: 12px; width: 23px; height: 4px;
    border-radius: 2px; background: rgba(141,155,255,.4); box-shadow: 0 11px 0 rgba(141,155,255,.12), 0 22px 0 rgba(141,155,255,.12); }
  .screen-loading-monitor::after { content: ''; position: absolute; top: 0; bottom: 0; left: -45%; width: 45%;
    background: linear-gradient(90deg, transparent, rgba(141,155,255,.16), transparent); animation: screen-scan 2.4s ease-in-out infinite; }
  .screen-loading-stand { position: absolute; bottom: 8px; left: 50%; width: 26px; height: 10px; transform: translateX(-50%);
    border-bottom: 1px solid rgba(141,155,255,.5); }
  .screen-loading-stand::before { content: ''; position: absolute; left: 50%; height: 9px; border-left: 1px solid rgba(141,155,255,.5); }
  .screen-loading-steps { display: flex; align-items: center; justify-content: center; gap: 10px; margin-top: 24px;
    color: rgba(255,255,255,.3); font-size: calc(11px * var(--text-scale, 1)); }
  .screen-loading-steps i { width: 24px; height: 1px; background: rgba(255,255,255,.12); }
  .screen-loading-steps .current { color: #8d9bff; }
  .screen-loading-steps .complete { color: rgba(255,255,255,.68); }
  #note[data-state="error"] .screen-loading-steps { display: none; }
  #screen-loading-retry:focus-visible { outline: 2px solid #8d9bff; outline-offset: 4px; }
  #note[data-state="error"] .screen-loading-monitor::after,
  #note[data-state="blocked"] .screen-loading-monitor::after,
  #note[data-state="paused"] .screen-loading-monitor::after { animation: none; opacity: .3; }
  @keyframes screen-scan { to { transform: translateX(340%); } }
  @media (prefers-reduced-motion: reduce) { .screen-loading-monitor::after { animation: none; } }
  @media (max-height: 420px) { #note { padding: 16px 72px; } .screen-loading-art { height: 64px; margin-bottom: 12px; }
    .screen-loading-steps { margin-top: 14px; } #screen-loading-retry { margin-top: 12px; } }
`;

const LOADING_KEYS = [
  "loadConnecting", "loadReceiving", "loadRecovering", "loadPaused", "loadBlocked", "loadError", "loadReady",
  "loadConnectingDetail", "loadReceivingDetail", "loadRecoveringDetail", "loadSlowDetail", "loadPausedDetail",
  "stepConnect", "stepPicture", "stepDesktop", "retry",
] as const satisfies readonly (keyof ViewerCopy)[];
const loadingCopy = (locale: ViewerLocale) => Object.fromEntries(LOADING_KEYS.map((key) => [key, VIEWER_LANGS[locale][key]]));

/** The loading card as first drawn, in the page's language; the script keeps it current from there. */
export function screenLoadingHtml(locale: ViewerLocale = "zh", appManaged = false): string {
  const copy = VIEWER_LANGS[locale] ?? VIEWER_LANGS.zh;
  const t = (key: (typeof LOADING_KEYS)[number]) => escapeHtml(copy[key]);
  return `
<div id="note" data-state="connecting"${appManaged ? ' class="gone"' : ""}>
  <div class="screen-loading-card">
    ${appManaged ? "" : `<div class="screen-loading-art" aria-hidden="true"><div class="screen-loading-monitor"></div><div class="screen-loading-stand"></div></div>`}
    <div role="status" aria-live="polite" aria-atomic="true">
      <h2 id="screen-loading-title">${appManaged ? "" : t("loadConnecting")}</h2>
      <p id="screen-loading-detail">${appManaged ? "" : t("loadConnectingDetail")}</p>
    </div>
    ${appManaged ? "" : `<div class="screen-loading-steps" aria-hidden="true"><span id="screen-step-connect" class="current">${t("stepConnect")}</span><i></i><span id="screen-step-picture">${t("stepPicture")}</span><i></i><span id="screen-step-desktop">${t("stepDesktop")}</span></div>`}
    <button id="screen-loading-retry" class="gone" type="button">${t("retry")}</button>
  </div>
</div>`;
}

// copy: the page's table for its current language (LANGS in client-script.ts); without one, the source language.
export const SCREEN_LOADING_SCRIPT = String.raw`
const SCREEN_LOADING_SOURCE = ${JSON.stringify(loadingCopy("zh"))};
function createScreenLoading(root, retry, report, copy) {
  const title = root.querySelector('#screen-loading-title');
  const detail = root.querySelector('#screen-loading-detail');
  const button = root.querySelector('#screen-loading-retry');
  const connectStep = root.querySelector('#screen-step-connect');
  const pictureStep = root.querySelector('#screen-step-picture');
  const desktopStep = root.querySelector('#screen-step-desktop');
  const words = () => (copy && copy()) || SCREEN_LOADING_SOURCE;
  let phase = '', timer = 0, slow = false, disposed = false, said = '';
  const pending = () => phase === 'connecting' || phase === 'receiving' || phase === 'recovering';
  const description = () => { const w = words(); return slow ? w.loadSlowDetail :
    phase === 'receiving' ? w.loadReceivingDetail :
    phase === 'recovering' ? w.loadRecoveringDetail : w.loadConnectingDetail; };
  function draw() {
    if (!connectStep && phase !== 'error' && phase !== 'blocked') return;
    const w = words();
    title.textContent = phase === 'connecting' ? w.loadConnecting : phase === 'receiving' ? w.loadReceiving :
      phase === 'recovering' ? w.loadRecovering : phase === 'paused' ? w.loadPaused : phase === 'blocked' ? w.loadBlocked : phase === 'error' ? w.loadError : w.loadReady;
    detail.textContent = said || (pending() ? description() : phase === 'paused' ? w.loadPausedDetail : '');
    if (connectStep) connectStep.textContent = w.stepConnect;
    if (pictureStep) pictureStep.textContent = w.stepPicture;
    if (desktopStep) desktopStep.textContent = w.stepDesktop;
    button.textContent = w.retry;
  }
  function set(next, message) {
    if (disposed || (phase === next && !message)) return;
    const wasPending = pending();
    phase = next;
    said = message || '';
    root.dataset.state = phase;
    root.classList.toggle('gone', phase === 'ready' || (!connectStep && phase !== 'error' && phase !== 'blocked'));
    if (!pending()) { clearTimeout(timer); timer = 0; slow = false; }
    else if (connectStep && !wasPending) {
      timer = setTimeout(() => {
        if (!pending() || disposed) return;
        slow = true;
        if (!said) detail.textContent = description();
        button.classList.remove('gone');
      }, 12000);
    }
    draw();
    button.classList.toggle('gone', phase !== 'error' && !slow);
    if (connectStep) connectStep.className = phase === 'connecting' ? 'current' : 'complete';
    if (pictureStep) pictureStep.className = phase === 'receiving' || phase === 'recovering' ? 'current' : '';
    report(phase);
  }
  button.addEventListener('click', (event) => { event.stopPropagation(); retry(); });
  set('connecting');
  // relabel: the language changed; a message passed in stays as it was given.
  return { set, relabel() { if (!disposed) draw(); }, get phase() { return phase; }, dispose() { disposed = true; clearTimeout(timer); } };
}
`;
