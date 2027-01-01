import { BROWSER_PROGRESS_STYLE, SCREEN_LOADING_STYLE, screenLoadingHtml } from "../screen-loading.js";
import { ICONS } from "./constants.js";
import { VIEWER_STYLE } from "./css.js";
import { escapeHtml, VIEWER_LANGS, type ViewerCopy } from "./lang.js";

/** Renders the standalone screen-viewer HTML document with inline styles and assembled viewer script. */
export function renderViewerHtml(
  platform: NodeJS.Platform,
  locale: "zh" | "en" | "ja",
  script: string,
  options: { appManagedLoading?: boolean } = {},
): string {
  const dataPlatform = platform === "win32" ? "win32" : platform === "linux" ? "linux" : "darwin";
  const altGlyph = platform === "darwin" ? "⌥" : "Alt";
  const altLabel = platform === "darwin" ? "option" : "alt";
  const cmdGlyph = platform === "win32" ? "Win" : platform === "linux" ? "Super" : "⌘";
  const cmdLabel = platform === "win32" ? "windows" : platform === "linux" ? "super" : "command";
  const copy = VIEWER_LANGS[locale] ?? VIEWER_LANGS.zh;
  const t = (key: keyof ViewerCopy) => escapeHtml(copy[key]);
  const widthAria = (name: keyof ViewerCopy, width: string) => escapeHtml(copy.wAria.replace("{name}", copy[name]).replace("{width}", width));
  const htmlClass = options.appManagedLoading ? ' class="app-managed-loading"' : "";
  return `<!doctype html>
<html${htmlClass}><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
<title>${t("title")}</title>
<style>${VIEWER_STYLE}${SCREEN_LOADING_STYLE}${options.appManagedLoading ? "" : BROWSER_PROGRESS_STYLE}</style></head>
<body data-platform="${dataPlatform}"${locale !== "zh" ? ` data-lang="${locale}"` : ""}>
<div id="stage"><div id="picture"><canvas id="screen"></canvas><canvas id="gpu" class="gone"></canvas><video id="video" class="gone" autoplay playsinline muted></video><div id="pointer"></div></div></div>
${screenLoadingHtml(locale, options.appManagedLoading)}
<div id="toast" class="glass"></div>
<div id="menu" class="glass gone">
  <div class="choice" role="button" aria-label="${t("viewAria")}" data-mode="view"><i></i><div><b>${t("viewTitle")}</b><span>${t("viewDesc")}</span></div></div>
  <div class="choice" role="button" aria-label="${t("trackpadAria")}" data-mode="trackpad"><i></i><div><b>${t("trackpadTitle")}</b><span>${t("trackpadDesc")}</span></div></div>
  <div class="choice" role="button" aria-label="${t("touchAria")}" data-mode="touch"><i></i><div><b>${t("touchTitle")}</b><span>${t("touchDesc")}</span></div></div>
</div>
<div id="connection" class="glass gone">
  <div id="connectionhead"><span id="connheadtext">${t("connTitle")}</span><div class="tool" id="closeinfo" role="button" aria-label="${t("closeInfo")}">${ICONS.close}</div></div>
  <div id="status"></div>
  <div id="widths" class="gone">
    <div class="group"><span id="widthshead">${t("widthsTitle")}</span></div>
    <div class="tiles">
      <div class="tile" role="button" aria-label="${widthAria("w1280", "1280")}" data-width="1280"><b>${t("w1280")}</b><span>1280</span></div>
      <div class="tile" role="button" aria-label="${widthAria("w1920", "1920")}" data-width="1920"><b>${t("w1920")}</b><span>1920</span></div>
      <div class="tile" role="button" aria-label="${widthAria("w2560", "2560")}" data-width="2560"><b>${t("w2560")}</b><span>2560</span></div>
      <div class="tile" role="button" aria-label="${t("wNativeAria")}" data-width="native"><b>${t("wNative")}</b><span>${t("wNativeSub")}</span></div>
    </div>
  </div>
  <div id="match" class="gone">
    <div class="group"><span id="matchhead">${t("matchTitle")}</span></div>
    <div class="tiles two">
      <div class="tile" role="button" aria-label="${t("matchOnAria")}" data-match="on"><b>${t("matchOn")}</b><span>${t("matchOnSub")}</span></div>
      <div class="tile" role="button" aria-label="${t("matchOffAria")}" data-match="off"><b>${t("matchOff")}</b><span>${t("matchOffSub")}</span></div>
    </div>
  </div>
  <div id="pacing" class="gone">
    <div class="group"><span id="pacinghead">${t("pacingTitle")}</span></div>
    <div class="tiles">
      <div class="tile" role="button" aria-label="${t("pImmediateAria")}" data-pacing="immediate"><b>${t("pImmediate")}</b><span>${t("pImmediateSub")}</span></div>
      <div class="tile" role="button" aria-label="${t("pSmoothAria")}" data-pacing="smooth"><b>${t("pSmooth")}</b><span>${t("pSmoothSub")}</span></div>
    </div>
  </div>
  <div id="clipboard">
    <div class="group"><span id="cliphead">${t("clipHead")}</span></div>
    <div class="tiles two">
      <div class="tile" id="pastecomputer" role="button" aria-label="${t("pasteComputer")}"><b>${t("pasteComputer")}</b><span>${t("pasteComputerSub")}</span></div>
      <div class="tile" id="copycomputer" role="button" aria-label="${t("copyComputer")}"><b>${t("copyComputer")}</b><span>${t("copyComputerSub")}</span></div>
    </div>
  </div>
  <div id="privacy">
    <div class="group"><span id="privacyhead">${t("privacyHead")}</span></div>
    <div class="tiles two">
      <div class="tile" id="privacycurtain" role="button" aria-label="${t("curtain")}" aria-pressed="false"><b>${t("curtain")}</b><span>${t("curtainSub")}</span></div>
      <div class="tile" id="lockdisconnect" role="button" aria-label="${t("lockDisconnect")}" aria-pressed="false"><b>${t("lockDisconnect")}</b><span>${t("lockDisconnectSub")}</span></div>
    </div>
  </div>
  <div id="micpanel" class="gone">
    <div class="group"><span id="michead">${t("micHead")}</span></div>
    <div class="tiles two">
      <div class="tile" id="micautoswitch" role="button" aria-label="${t("micAutoSwitch")}" aria-pressed="true"><b>${t("micAutoSwitch")}</b><span>${t("micAutoSwitchSub")}</span></div>
      <div class="tile" id="micinstall" role="button" aria-label="${t("micInstallAria")}"><b>${t("micInstallTitle")}</b><span>${t("micNotInstalledSub")}</span></div>
    </div>
  </div>
  <div id="langs">
    <div class="group"><span id="langhead">${t("langHead")}</span></div>
    <div class="tiles three">
      <div class="tile" role="button" aria-label="简体中文" data-lang="zh"><b>中文</b><span>简体</span></div>
      <div class="tile" role="button" aria-label="English" data-lang="en"><b>English</b><span>EN</span></div>
      <div class="tile" role="button" aria-label="日本語" data-lang="ja"><b>日本語</b><span>JA</span></div>
    </div>
  </div>
</div>
<div id="control-shell" class="glass" aria-hidden="true"></div>
<div id="bar">
  <div class="tool gone" id="grip" role="button" aria-label="${t("barGrip")}">
    <svg viewBox="0 0 24 24" fill="currentColor" width="22" height="22">
      <path d="M9 5h1m4 0h1M9 12h1m4 0h1M9 19h1m4 0h1" stroke="currentColor" stroke-width="3" stroke-linecap="round"/>
    </svg>
  </div>
  <div class="tool gone" id="moretools" role="button" aria-label="${t("barMore")}" aria-expanded="false">
    <svg viewBox="0 0 24 24" fill="currentColor" width="22" height="22"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg>
  </div>
  <div class="tool" id="mode" role="button" aria-label="${t("barMode")}"></div>
  <div class="tool" id="keyboard" role="button" aria-label="${t("barKeyboard")}">${ICONS.keyboard}</div>
  <div class="tool" id="quick" role="button" aria-label="${t("barQuick")}">${ICONS.quick}</div>
  <div class="tool" id="clipbar" role="button" aria-label="${t("barClip")}"></div>
  <div class="tool" id="audiobar" role="button" aria-label="${t("barAudioOn")}" aria-pressed="false">${ICONS.soundOff}</div>
  <div class="tool gone" id="micbar" role="button" aria-label="${t("barMicOff")}" aria-pressed="false">${ICONS.micOff}</div>
  <div class="tool gone" id="divebar" role="button" aria-label="LinkShell Dive" aria-pressed="false">${ICONS.dive}</div>
  <div class="tool" id="fit" role="button" aria-label="${t("barFit")}">${ICONS.fit}</div>
  <div class="tool" id="info" role="button" aria-label="${t("barInfo")}">${ICONS.info}</div>
  <div class="tool" id="full" role="button" aria-label="${t("barFull")}"></div>
</div>
<div id="orb" role="button" aria-label="${t("orbExpand")}"><div class="orb-core"><svg viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg></div></div>
<div id="sheet" class="glass gone">
  <div id="sheethead">
    <div id="compose" role="button"><span>${t("composePrompt")}</span></div>
    <div class="tool" id="sheetkeys" role="button" aria-label="${t("barKeyboard")}"></div>
    <div class="tool" id="sheetclose" role="button" aria-label="${t("close")}"></div>
  </div>
  <div id="actions"></div>
  <div id="maker" class="gone">
    <div class="group"><span id="makerhead">${t("makerHead")}</span><span id="makersign"></span></div>
    <div class="tiles" id="makermods">
      <div class="tile" data-mod="ctrl"><b>⌃</b><span>control</span></div>
      <div class="tile" data-mod="alt"><b>${altGlyph}</b><span>${altLabel}</span></div>
      <div class="tile" data-mod="shift"><b>⇧</b><span>shift</span></div>
      <div class="tile" data-mod="cmd"><b>${cmdGlyph}</b><span>${cmdLabel}</span></div>
    </div>
    <label class="field"><span id="makerkeylabel">${t("makerKey")}</span><select id="makerkey" aria-label="${t("makerKey")}"></select></label>
    <label class="field"><span id="makernamelabel">${t("makerName")}</span><input id="makername" type="text" maxlength="16" placeholder="${t("makerNamePlaceholder")}" autocapitalize="off" autocomplete="off" autocorrect="off" spellcheck="false" enterkeyhint="done" aria-label="${t("makerName")}"></label>
    <div class="ends"><div class="soft" id="makercancel" role="button">${t("cancel")}</div><div class="soft strong" id="makersave" role="button">${t("add")}</div></div>
  </div>
</div>
<div id="composer" class="gone">
  <div id="wordsbox"><textarea id="words" maxlength="20000" autocapitalize="off" autocorrect="off" spellcheck="false" aria-label="${t("wordsAria")}"></textarea><div id="wordshint">${t("wordsHint")}</div></div>
  <div id="sendrow">
    <div class="soft" id="composeclose" role="button" aria-label="${t("composeClose")}"></div>
    <div class="soft" id="pasteclip" role="button">${t("pasteClip")}</div>
    <div class="spring"></div>
    <div class="soft" id="sendreturn" role="button">${t("sendReturn")}</div>
    <div class="soft strong" id="sendwords" role="button">${t("sendWords")}</div>
  </div>
</div>
<div id="keys" class="gone">
  <div class="key" id="quickkey" role="button" aria-label="${t("barQuick")}"></div>
  <div class="key" id="composekey" role="button" aria-label="${t("composeAria")}"></div>
  <div class="key word" data-key="escape">esc</div>
  <div class="key word" data-key="tab">tab</div>
  <div class="key" data-mod="ctrl">⌃</div>
  <div class="key" data-mod="alt">${altGlyph}</div>
  <div class="key" data-mod="cmd">${cmdGlyph}</div>
  <div class="key" data-mod="shift">⇧</div>
  <div class="key" data-key="left">←</div>
  <div class="key" data-key="down">↓</div>
  <div class="key" data-key="up">↑</div>
  <div class="key" data-key="right">→</div>
  <div class="key" id="hide" role="button" aria-label="${t("hideKeys")}"></div>
</div>
<textarea id="typing" autocapitalize="off" autocomplete="off" autocorrect="off" spellcheck="false" enterkeyhint="enter" aria-label="${t("typingAria")}"></textarea>
<input id="shortcut" type="email" autocapitalize="off" autocomplete="off" autocorrect="off" spellcheck="false" aria-label="${t("shortcutAria")}">
<script type="application/json" id="icons">${JSON.stringify(ICONS)}</script>
<script>${script}</script>
</body></html>`;
}
