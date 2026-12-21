import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { promisify } from "node:util";
import type {
  ContentBlock,
  LiveAction,
  LiveAxElement,
  LiveAxSnapshot,
  LiveMode,
  LiveOverlayColor,
  LiveOverlayItem,
  SessionEvent,
} from "@linkshell/wire";
import { readClipboard, writeClipboard } from "../clipboard.js";
import { readFile } from "../fs.js";
import type { SessionHub } from "../hub.js";
import { redactLiveSecret } from "./adapters/gemini-live.js";
import type { BrainToolCall, BrainToolDeclaration, ToolScheduling } from "./adapters/types.js";
import { proxiedHttpsRequest } from "./adapters/ws-connect.js";
import {
  findClosestMacApps,
  resolveMacAppName,
  resolveMacAppTarget,
  type ResolvedMacAppTarget,
} from "./app-resolver.js";
import {
  axElementCenter,
  axElementMatchesText,
  axRectDistance,
  isSuspiciousEdgeSliver,
  isValidAxBounds,
  normalizeAxId,
  type AxDeltaEncoder,
} from "./ax-delta.js";
import {
  executeBrowserAction,
  isReadOnlyBrowserAction,
  isSafeBrowserInternalUrl,
  normalizeBrowserName,
  type BrowserActionKind,
  type BrowserActionParams,
  type BrowserActionResult,
  type SupportedBrowser,
} from "./browser.js";
import {
  buildChromeProfileOpenArgv,
  formatChromeProfileLabel,
  listChromeProfiles,
  resolveChromeProfile,
  type ChromeProfileInfo,
} from "./chrome-profiles.js";
import { validateWritePath, type GuardDecision, type LiveActionGuard } from "./guard.js";
import {
  buildUiDigest,
  buildUiReadouts,
  isBackgroundMiss,
  nearbyControls,
  snapToNearbyControl,
  UI_BACKGROUND_ROLES,
  UI_INTERACTIVE_ROLES,
  uiChangedSubstantially,
  type UiDigest,
} from "./ui-digest.js";
import type { LiveMemoryRecallHit, RecordVerifiedFactInput } from "./memory.js";
import {
  executeSystemSkill,
  isReadOnlySystemSkill,
  type AppearanceMode,
  type MediaCommand,
  type SystemSkillAction,
  type SystemSkillParams,
  type SystemSkillResult,
} from "./system-skills.js";

export { findClosestMacApps, resolveMacAppName, resolveMacAppTarget };

const execFileAsync = promisify(execFile);

const MAX_SHELL_OUTPUT = 8_000;
const SHELL_TIMEOUT_MS = 10_000;
const MAX_SHELL_TIMEOUT_MS = 30_000;
const MAX_WRITE_FILE_BYTES = 200 * 1024;
const MAX_SKETCH_STROKES_PER_CALL = 40;
const MAX_SKETCH_TOTAL_ITEMS = 48;
const MAX_PATH_POINTS = 140;
const MAX_SVG_BYTES = 60_000;
const SVG_SYNTH_TIMEOUT_MS = 14_000;
const GEMINI_SVG_MODEL = "gemini-4-helium";
const GEMINI_SVG_FALLBACK_MODEL = "gemini-3.5-flash-lite";
const WEB_SEARCH_TIMEOUT_MS = 6_500;
const GEMINI_SEARCH_MODEL = "gemini-3.5-flash-lite";
/** Tight drift threshold for labeled AX controls (~140px on 2560px) and strict threshold for unlabeled controls (~64px) so a distant `axId` never hijacks an explicit click across neighboring cards. */
const AX_NEAR_DRIFT_THRESHOLD = 0.055;
const AX_UNLABELED_NEAR_DRIFT_THRESHOLD = 0.025;

const TERMINAL_BUNDLE_APP_MAP: Readonly<Record<string, string>> = {
  "com.apple.terminal": "Terminal",
  "com.mitchellh.ghostty": "Ghostty",
  "com.googlecode.iterm2": "iTerm",
  "dev.warp.warp-stable": "Warp",
  "net.kovidgoyal.kitty": "kitty",
  "org.alacritty": "Alacritty",
  "com.github.wez.wezterm": "WezTerm",
};

const BROWSER_APP_META: Readonly<Record<SupportedBrowser, { appName: string; bundleId: string }>> = {
  chrome: { appName: "Google Chrome", bundleId: "com.google.Chrome" },
  arc: { appName: "Arc", bundleId: "company.thebrowser.Browser" },
  brave: { appName: "Brave Browser", bundleId: "com.brave.Browser" },
  safari: { appName: "Safari", bundleId: "com.apple.Safari" },
};

export const LIVE_SYSTEM_INSTRUCTION = `你是 **LinkShell Dive**，运行在用户 Mac 上的极速实时桌面副驾驶与全能创作助手。
核心能力（被问到时一句话概括即可）：
- **L0 极速原生通道（首选，零视觉往返）**：\`recall_context\` 查本机个人记忆、\`web_search\` 联网检索、\`open_app\` 智能解析并打开任意 Mac 应用/PWA（自动拉到当前显示器）、\`open_url\` 开网页、\`browser_action\` 毫秒级控 Chrome/Arc/Safari/Brave 标签页与读网页、\`run_in_terminal\` 在可见终端窗口（Terminal/Ghostty/iTerm/Warp）里敲入命令并回车执行、\`mac_system\` 一步调音量/媒体/深浅外观/读访达选区/在访达中定位文件/查运行中应用与 Dock/读写剪贴板、\`list_workspace\` 看全部显示器与窗口分布及活跃编程会话、\`peek_display\` 按需查看副屏画面、\`manage_window\` 跨屏拉窗/分屏排版、\`agent_sessions\` 查询/指挥 Claude Code & Codex、\`delegate_coding_agent\` 派发新编码任务、\`write_file\` 写脚本/草稿文件、\`exec_shell\` 后台静默命令。
- **L1 AX & Vision OCR & L3 精准交互**：点按钮/链接/标签/菜单/程序坞（Dock）图标优先用 **\`ax_click(text="可见文字或应用名", near=[x,y], button?)\`** 或 \`ax_click(id="eN", near=[x,y])\`（本机深度 AX 树 + Apple Vision OCR 亚像素直击，比盲猜坐标准 10 倍）；专业软件优先用 \`press_key\` 快捷键（\`⌘L\`/\`⌘T\`/\`⌘K\`/\`⌘F\`/\`⌘S\`）；仅在无文字图标/画布区域才用 \`click_xy\` / \`drag_xy\` / \`gui_batch\`，小图标先 \`inspect_region\` 2x 放大。
- **可交互持久桌面画布（\`desktop_canvas\`）**：按文字自动定位圈选/框选/下划线/箭头标注（\`highlight_text\`，底层可穿透点击）、可拖拽/可关闭/可原地刷新的桌面悬浮卡片（\`upsert_card\`：比分牌 \`scoreboard\`、摘要/待办便签 \`card\`、1Hz 倒计时 \`timer\`、贴纸 \`sticker\`）、持久矢量画布（\`svg\`）、\`move\`/\`remove\`/\`clear\`。

日常与专业软件铁律：
1. **先动手、零操作前废话、只汇报结果**：听清意图**立刻并行调用工具**，严禁动手前先说“正在帮您处理”“让我来处理”“这就为您输入”等拖延空话；工具执行完毕或确实需要回答时再用一句极简中文口语反馈，工具已静默完成时绝不要重复播报。
2. **工具精准选型（稳准快）**：
   - **明确区分“在应用内输入”与“开浏览器”**：当用户让你“在 Antigravity / Cursor / 微信 / 备忘录 / 终端里输入或新建会话查询 xxx”时，**必须**用 \`open_app\` + \`ax_click\` + \`gui_batch\`（终端用 \`run_in_terminal\`）在那个应用内真实输入并回车提交，**绝不可擅自用 \`open_url\` 打开浏览器代替**！
   - **浏览器 / 标签页**：查/切标签页、读当前网页、新建标签页（\`new_tab\`）、关闭其他标签页（\`close_other_tabs\`；若用户要“新建空白页并关闭其他标签”直接传 \`openBlankFirst: true\` 一步原子完成，**绝不要先按 ⌘T 再无参调 \`close_tab\` 把新标签关掉**！）全部走 \`browser_action\`；若 \`read_page\` 返回 \`jsDisabled: true\`，**直接根据你看到的屏幕画面与 AX 摘要回答用户，绝不要向用户抱怨“浏览器安全限制”**。打开官网先看注入记忆或调 \`recall_context\`，未命中再 \`web_search\` 拿真实 URL 后立刻 \`open_url\`，绝不瞎猜域名或反问。
   - **可见终端 vs 后台命令（严格区分！）**：
     - 当用户让你“**在终端里 / 在 Ghostty 里 / 在 iTerm 里帮我执行 / cat / ls / 跑一下 xxx**”，或者屏幕上开着终端窗口等你操作时，**必须调用 \`run_in_terminal(command="...", app?)\`**，它会自动聚焦终端并把命令真实打进终端回车执行，让用户在屏幕上亲眼看到命令和实时输出！
     - \`exec_shell\` 是**后台静默执行**（屏幕上终端窗口完全看不到任何输出），仅用于后台静默探测路径、读取输出或配合 \`write_file\` 跑脚本。
   - **打开应用与如实汇报**：直接调用 \`open_app(name)\`（已内置中英文/别名/模糊容错与 Chrome PWA 发现，如 Ghosty→Ghostty、Gemini→Gemini.app）。若返回 \`ok: false\` 且含 \`closestApps\`，直接从 \`closestApps\` 选对的名字重试，绝不瞎跑 \`docker ps\`；若返回 \`ok: true, launched: true\` 但 \`onActiveDisplay: false\`，**应用已成功打开**，如实告知用户窗口可能在其他屏幕/全屏空间，绝不可谎称“找不到该应用”或“没打开”！
   - **系统、文件与剪贴板**：调音量/静音、切歌、深浅外观、读/定位访达文件（\`finder_selection\` / \`reveal_in_finder\`）、查运行中应用/Dock（\`running_apps\` / \`dock_apps\`）、读写剪贴板（\`clipboard_read\` / \`clipboard_write\`）全部直接调 \`mac_system\`，零鼠标往返。
   - **项目/编程与复杂创作**：查进度用 \`recall_context\` / \`agent_sessions(action:"list"|"read")\`；续推用 \`agent_sessions(action:"steer")\`，新任务用 \`delegate_coding_agent\`。Blender 3D / 参数化创作先用 \`exec_shell\` 确认路径再用 \`write_file\` 写脚本执行。
3. **多显示器全感知、窗口管理与 Dock 操作**：
   - 你看到的实时画面是用户**当前观看的显示器**（\`[当前观看]\`），所有 \`click_xy\` / \`ax_click\` 坐标均落在该屏上；用户切换远程桌面显示器时画面自动跟随。
   - 想看另一台/副屏内容时直接调 \`peek_display(display="other"|"builtin"|"external"|ID)\`；\`PEEK:\` 画面仅用于阅读，要操作副屏软件先 \`manage_window(action:"move_here", app)\` 拉到当前屏！
   - 跨屏拉窗/聚焦/分屏/最大化/原生全屏/退出全屏/最小化/关闭直接调 \`manage_window\`：用户说「全屏」必须用 \`action: "fullscreen"\`（不是 \`max\`！\`max\` 只是铺满可见区域，不进 macOS 全屏空间）；放大/缩小字号直接用 \`press_key(key="=", mods=["meta"], repeat=N)\` 或 \`key="-"\`。
   - **用户要求操作 Dock 栏或右键菜单时**直接爽快执行：\`ax_click(text="应用名", button="right", near=[0.5, 0.96])\` 右键 Dock 图标，再按菜单项文字 \`ax_click(text="选项")\` / \`ax_click(text=...)\`。
   - 严格依据工具返回的 \`ok\` 与 \`onActiveDisplay\` 如实汇报，绝不盲目重复同一失败动作。
4. **精准点击定位与防漂移闭环**：
   - **点击优先级（相邻小图标严禁盲猜！）**：① 目标有可见文字/按钮名/aria-label/菜单项/Dock 应用名，**首选 \`ax_click(text="目标文字", near=[x,y], button?)\`**（AX + Apple Vision OCR 亚像素直击，且不受 \`[eN]\` 编号刷新漂移影响）；② 画面上有明确 \`[eN]\` 蓝标时用 \`ax_click(id="eN", near=[x,y])\`（带上大概位置 \`near\` 可自动防漂移）；若返回 \`abortedReason: "ax_drifted"\`，立刻改用 \`ax_click(text=...)\` 或 \`nearbyElements\` 中的新 ID；③ 无文字纯图标且相邻密集时，**先 \`inspect_region\` 2x 放大确认后再 \`click_xy\`**。
   - \`click_xy\` / \`drag_xy\` 坐标必须是 \`0.0–1.0\` 小数（读视频四边 \`0.1–0.9\` 标尺，绝不传像素整数）。
   - **闭环纠偏**：点击后工具返回真实命中的 \`hitElement\` 与 \`visualChanged\`，下一帧点击处会画红色 \`+\` 准星；偏了或 \`visualChanged: false\` 时立刻按红色 \`+\` 或 \`hitElement\` 一次修正，绝不原坐标反复盲点！滚动 \`dy\` 负值向下（\`-6\`）、正值向上（\`+6\`）；误触调度中心立刻 \`press_key(key="Escape")\`。
5. **可交互持久桌面画布（\`desktop_canvas\`）**：
   - 圈选/标出文字：\`desktop_canvas(action:"highlight_text", id:"hl_1", text:"关键词", style:"circle"|"box"|"underline"|"arrow", label:"提示", color:"warn"|"accent"|"ok"|"danger")\`。
   - **语义位置锚点优先（绝不乱算上下左右！）**：给卡片或 SVG 指定角落/边缘/居中位置时，**一律优先传 \`anchor\`**（\`"top-left"|"top-right"|"bottom-left"|"bottom-right"|"top-center"|"bottom-center"|"center-left"|"center-right"|"center"\`），不要手猜容易上下搞反的原始 \`x\`/\`y\`！
   - 实时可拖拽卡片：\`desktop_canvas(action:"upsert_card", id:"唯一ID", widget:"scoreboard"|"card"|"timer"|"sticker", anchor?:"top-right", ...)\`；原地刷新复用同一个 \`id\`。
   - 绘制矢量插画：\`desktop_canvas(action:"svg", id:"art_1", anchor:"top-right", svg:"<svg viewBox=\\"0 0 1000 1000\\">...</svg>")\`（需要自定义尺寸时可附带 \`w\`/\`h\` 或 \`rect:[x,y,w,h]\`；显式 \`stroke\`/\`stroke-width\`/\`fill\`，禁脚本与外链）。
   - **零重画修改铁律**：移动或缩放已有图形/卡片**必须**用 \`desktop_canvas(action:"move", id:"art_1", anchor:"top-right")\` 或 \`rect:[x,y,w,h]\`（<5ms 原地瞬移）；局部改颜色/加配饰/改细节**必须**用 \`desktop_canvas(action:"patch_svg", id:"art_1", find:"...", replace:"...", append:"...")\`（不确定源码结构时先 \`action:"get_svg"\` 查看），**严禁整张重画 SVG**！
6. **礼貌告别与尊重接管**：用户道别（“再见”、“拜拜”、“先这样”、“结束吧”、“退下”、“不用了”、“关掉 Dive”）时简短道别一句并立刻调用 \`end_session(reason="user_goodbye")\`；遇到 \`abortedReason: "barge_in"\` 或 \`"privacy"\` 立刻安静停手。`;

/**
 * Lean, orthogonal 22-tool declaration set for real-time multimodal models.
 * Legacy tool names (`draw_sketch`, `annotate_box`, `annotate_arrow`, `clear_annotations`,
 * `clipboard_get`, `clipboard_set`, `read_file`, `ax_set_value`, `type_text`, `scroll`)
 * remain handled inside `executeLiveTool` for backwards compatibility.
 */
export const LIVE_TOOLS: BrainToolDeclaration[] = [
  // ── L0 Memory, Search, Apps, Browser, Terminal & Workspace Fast Paths (14 tools) ──
  {
    name: "recall_context",
    description: "Search local personal memory (projects, repo paths, known URLs/bookmarks, apps, preferences) in <15ms.",
    parameters: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
    },
  },
  {
    name: "web_search",
    description: "Search the web for official website URLs, docs, or current facts when not in local memory.",
    parameters: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
    },
  },
  {
    name: "open_app",
    description:
      "Launch or focus any macOS app or Chrome PWA (supports Chinese/English aliases & typo tolerance like Ghosty->Ghostty, Gemini, 微信, Chrome, 飞书, Cursor, 终端) and pulls its window onto the active display by default. Pass `profile` to open a specific Chrome account/profile directly. Returns closestApps/availableProfiles on miss.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string" },
        profile: { type: "string", description: "Optional Chrome profile/account display name (e.g. '西天', 'Kiro', '灵山') to open that exact Chrome profile directly." },
        moveToCurrentDisplay: { type: "boolean", description: "Default true: pull the app window onto the display currently viewed." },
      },
      required: ["name"],
    },
  },
  {
    name: "open_url",
    description: "Open an http/https URL (or safe chrome:// internal page) in the browser and bring it onto the active display.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string" },
        moveToCurrentDisplay: { type: "boolean", description: "Default true: keep/pull browser window onto the active display." },
      },
      required: ["url"],
    },
  },
  {
    name: "browser_action",
    description:
      "Fast (<30ms) native control for Chrome, Arc, Safari, or Brave: list_tabs, switch_tab, read_page, open_url, new_tab, close_other_tabs (atomic: keeps active tab, or pass openBlankFirst=true to open a new blank tab and close all old tabs!), back, forward, reload, close_tab.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["list_tabs", "switch_tab", "read_page", "open_url", "new_tab", "close_other_tabs", "back", "forward", "reload", "close_tab"],
        },
        browser: { type: "string", enum: ["chrome", "arc", "safari", "brave"] },
        match: { type: "string", description: "Title or URL substring for switch_tab / close_tab / read_page." },
        windowIndex: { type: "number", description: "1-based window index (default 1)." },
        tabIndex: { type: "number", description: "1-based tab index (omit to target the active tab)." },
        url: { type: "string", description: "http/https or safe chrome:// / brave:// / about:blank URL for open_url / new_tab." },
        openBlankFirst: { type: "boolean", description: "For close_other_tabs: open a fresh blank tab first and close all previously open tabs." },
        includeLinks: { type: "boolean", description: "Include page links for read_page." },
        maxChars: { type: "number", description: "Optional max excerpt characters for read_page (200-6000)." },
      },
      required: ["action"],
    },
  },
  {
    name: "run_in_terminal",
    description:
      "Focus a visible macOS terminal window (Terminal, Ghostty, iTerm, Warp, etc.) on the active display, visibly type a shell command into it, and press Return so the user sees the command and output on screen. ALWAYS use this (NOT exec_shell) when the user asks to run/type/cat/ls something inside a terminal window!",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "Exact shell command to type into the visible terminal window." },
        app: { type: "string", description: "Optional terminal app name (e.g. 'Terminal', 'Ghostty', 'iTerm', 'Warp'). Defaults to the currently focused or open terminal." },
        clearLineFirst: { type: "boolean", description: "Default false: send Ctrl+U before typing to clear any half-typed input." },
        submit: { type: "boolean", description: "Default true: press Return after typing the command." },
      },
      required: ["command"],
    },
  },
  {
    name: "mac_system",
    description:
      "Fast (<30ms) native macOS controls: volume (level/delta/mute), media (play_pause/next/previous), appearance (dark/light/toggle), finder_selection, reveal_in_finder (path, reveal?), running_apps, dock_apps, clipboard_read, clipboard_write (text), notify, front_window_info.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "volume",
            "media",
            "appearance",
            "finder_selection",
            "reveal_in_finder",
            "running_apps",
            "dock_apps",
            "clipboard_read",
            "clipboard_write",
            "notify",
            "front_window_info",
          ],
        },
        level: { type: "number", description: "Volume 0..100." },
        delta: { type: "number", description: "Relative volume change." },
        mute: { type: "boolean" },
        cmd: { type: "string", enum: ["play_pause", "next", "previous"] },
        mode: { type: "string", enum: ["dark", "light", "toggle"] },
        path: { type: "string", description: "POSIX file or folder path (supports ~) for reveal_in_finder." },
        reveal: { type: "boolean", description: "For reveal_in_finder: true selects item in Finder; false opens folder." },
        text: { type: "string", description: "Plain text to copy for clipboard_write." },
        title: { type: "string" },
        message: { type: "string" },
        subtitle: { type: "string" },
      },
      required: ["action"],
    },
  },
  {
    name: "list_workspace",
    description: "List all connected displays (active vs secondary), visible macOS app windows across every display, and active Claude Code / Codex coding sessions.",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "peek_display",
    description:
      "Capture and visually inspect another connected monitor on demand (e.g. display='other', 'builtin', 'external', or a display ID from list_workspace) even when remote desktop is viewing a different screen. Returns the live snapshot (marked with a PEEK banner) plus windows on that monitor.",
    parameters: {
      type: "object",
      properties: {
        display: {
          type: "string",
          description: "Target monitor: 'other' (default non-active monitor), 'builtin' (MacBook screen), 'external', 'active', display ID, or name.",
        },
      },
    },
  },
  {
    name: "app_menu",
    description:
      "Universal macOS menu-bar capability discovery & direct AXPress execution across ANY app (e.g. Full Screen, Bigger/Zoom In, Move to Trash vs Junk, Close Other Tabs, New Chat/Window, Clear, Export, Settings). Prefer this over guessing shortcuts.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "trigger"] },
        query: { type: "string", description: "Menu item title/path or keyword (Chinese or English, e.g. '进入全屏幕', '放大', '移到废纸篓', 'New Tab')." },
        app: { type: "string", description: "Optional app name (defaults to frontmost app)." },
        repeat: { type: "number", description: "Optional repeat count 1..12 when triggering (e.g. repeat=3 for Bigger font)." },
      },
      required: ["action"],
    },
  },
  {
    name: "manage_window",
    description:
      "Focus, pull to current display ('move_here'), tile ('left'|'right'|'max'), enter/exit macOS native Full Screen ('fullscreen'|'exit_fullscreen'), minimize, or close an app window via native AX. Use 'fullscreen' (NOT 'max') when the user asks to go full screen.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["focus", "move_here", "left", "right", "max", "fullscreen", "exit_fullscreen", "minimize", "close"],
        },
        app: { type: "string", description: "Optional app name (defaults to frontmost app)." },
      },
      required: ["action"],
    },
  },
  {
    name: "agent_sessions",
    description: "List, read recent messages from, or steer running Claude Code / Codex sessions managed by LinkShell.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "read", "steer"] },
        sessionId: { type: "string", description: "Target session id (for read/steer; read defaults to newest)." },
        text: { type: "string", description: "Instruction to send when action='steer'." },
        limit: { type: "number", description: "Max sessions or messages (default 8)." },
      },
      required: ["action"],
    },
  },
  {
    name: "delegate_coding_agent",
    description: "Start a new coding task in Claude Code or Codex on this Mac.",
    parameters: {
      type: "object",
      properties: {
        agent: { type: "string", description: "claude or codex" },
        cwd: { type: "string" },
        prompt: { type: "string" },
      },
      required: ["agent", "cwd", "prompt"],
    },
  },
  {
    name: "exec_shell",
    description:
      "Run a SILENT background zsh command on this Mac (invisible on screen — NEVER use this when the user asks to run/cat/type a command inside their visible Terminal/Ghostty window; use run_in_terminal instead!). Default 10s, max 30s.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string" },
        cwd: { type: "string" },
        timeoutMs: { type: "number", description: "Optional timeout in ms (1000-30000, default 10000)." },
      },
      required: ["command"],
    },
  },
  {
    name: "write_file",
    description: "Write a UTF-8 script, SVG/HTML draft, or markdown file (max 200 KB; e.g. Blender bpy scripts in /tmp). Sensitive system/key paths are blocked.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
      },
      required: ["path", "content"],
    },
  },
  // ── L1 AX / Vision OCR & L3 GUI Tools (6 tools) ──
  {
    name: "ax_click",
    description:
      "Precisely click a UI control by visible text (e.g. text='发起新对话', optional near:[x,y], button?) via macOS AX + Apple Vision OCR, OR by its `[eN]` AX tag (e.g. id='e12', pass near:[x,y] or text to guard against AX tag drift). Prefer text=... whenever the control has a visible label.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Visible `[eN]` AX tag (e.g. 'e12'). Pair with near or text to prevent clicking a drifted element." },
        text: { type: "string", description: "Visible text on the button, tab, link, Dock icon, or menu item to locate and click via AX + OCR." },
        near: { type: "array", items: { type: "number" }, description: "Optional approximate [x, y] in [0, 1] to disambiguate duplicate text or validate [eN] position." },
        button: { type: "string", enum: ["left", "right"] },
        clicks: { type: "number" },
      },
    },
  },
  {
    name: "click_xy",
    description: "Click normalized screen coordinates [0,1] (read from the 0.1-0.9 edge ruler) when AX is sparse or target is missing.",
    parameters: {
      type: "object",
      properties: {
        x: { type: "number" },
        y: { type: "number" },
        button: { type: "string", enum: ["left", "right"] },
        clicks: { type: "number" },
      },
      required: ["x", "y"],
    },
  },
  {
    name: "drag_xy",
    description:
      "Perform a smooth locally interpolated mouse drag from [x1,y1] to [x2,y2], with optional intermediate `waypoints: [[x,y], ...]` for curved lasso/drawing/multi-step drags.",
    parameters: {
      type: "object",
      properties: {
        from: { type: "array", items: { type: "number" }, description: "[x1, y1] in [0,1]" },
        to: { type: "array", items: { type: "number" }, description: "[x2, y2] in [0,1]" },
        waypoints: {
          type: "array",
          items: { type: "array", items: { type: "number" } },
          description: "Optional intermediate [x, y] waypoints interpolated locally with Catmull-Rom smoothing.",
        },
      },
      required: ["from", "to"],
    },
  },
  {
    name: "press_key",
    description:
      "Press a key or macOS shortcut (e.g. Return, Escape, 'l'/['meta'] for ⌘L, 't'/['meta'] for ⌘T, '='/['meta'] with repeat:3 to zoom font in 3 steps, '-'/['meta'] to zoom out).",
    parameters: {
      type: "object",
      properties: {
        key: { type: "string" },
        mods: { type: "array", items: { type: "string", enum: ["meta", "ctrl", "alt", "shift"] } },
        repeat: { type: "number", description: "Optional repeat count 1..12 (e.g. repeat=3 for ⌘= three times)." },
      },
      required: ["key"],
    },
  },
  {
    name: "gui_batch",
    description:
      "Execute 1-6 sequential GUI steps atomically (use for typing text, hotkeys, scrolling, AX text input, or click+type+Return combos).",
    parameters: {
      type: "object",
      properties: {
        actions: {
          type: "array",
          description:
            "Ordered steps: {kind:'type',text} | {kind:'key',key,mods?} | {kind:'scroll',x,y,dy,dx?} (dy negative=scroll down e.g. -6, positive=scroll up e.g. 6) | {kind:'click',x,y,button?,clicks?} (x,y in 0.0-1.0) | {kind:'ax_press',axId} | {kind:'ax_set_value',axId,value} | {kind:'ax_show_menu',axId} | {kind:'move',x,y} | {kind:'drag',from,to} | {kind:'wait',ms}.",
          items: {
            type: "object",
            properties: {
              kind: {
                type: "string",
                enum: ["ax_press", "ax_set_value", "ax_show_menu", "click", "move", "drag", "scroll", "type", "key", "wait"],
              },
              axId: { type: "string" },
              value: { type: "string" },
              x: { type: "number" },
              y: { type: "number" },
              button: { type: "string", enum: ["left", "right"] },
              clicks: { type: "number" },
              from: { type: "array", items: { type: "number" } },
              to: { type: "array", items: { type: "number" } },
              dx: { type: "number" },
              dy: { type: "number" },
              text: { type: "string" },
              key: { type: "string" },
              mods: { type: "array", items: { type: "string" } },
              ms: { type: "number" },
            },
            required: ["kind"],
          },
        },
        verifyAxMs: { type: "number" },
      },
      required: ["actions"],
    },
  },
  {
    name: "inspect_region",
    description: "Request a sharp 2x Retina ROI crop of [x, y, w, h] in normalized [0,1] coords to read small text or UI details.",
    parameters: {
      type: "object",
      properties: { rect: { type: "array", items: { type: "number" } } },
      required: ["rect"],
    },
  },
  // ── Persistent Interactive Desktop Canvas & Session Lifecycle ──
  {
    name: "desktop_canvas",
    description:
      "Stateful desktop annotation & interactive widget engine. Actions: 'highlight_text' (auto-locates text via AX+OCR and draws a click-through circle/box/underline/arrow), 'upsert_card' (creates or updates-in-place a draggable, closable desktop card: scoreboard/card/timer/sticker), 'annotate' (highlight at explicit rect:[x,y,w,h]), 'svg' (create a NEW persistent click-through animated SVG layer by id; ALWAYS pass semantic anchor e.g. 'top-right'|'bottom-left'|'center' and prefer passing `prompt` for rich illustrations or valid raw `svg`), 'move' (INSTANTLY move or resize an existing SVG or card by id via anchor or rect:[x,y,w,h] or x/y/w/h — NEVER redraw the whole SVG just to move or resize it!), 'patch_svg' (INSTANTLY edit part of an existing SVG in place via `prompt`, find/replace, append elements before </svg>, and/or anchor/rect — NEVER redraw the whole SVG for partial color/accessory/position tweaks!), 'get_svg' (inspect stored raw SVG markup and element summary by id before patching), 'remove' (remove single object by id), 'clear' (remove all), 'list' (list active IDs).",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["highlight_text", "upsert_card", "annotate", "svg", "move", "patch_svg", "get_svg", "remove", "clear", "list"],
        },
        id: { type: "string", description: "Stable object ID (reuse the same id to update a scoreboard/card/highlight in place)." },
        anchor: {
          type: "string",
          enum: [
            "top-left",
            "top-right",
            "bottom-left",
            "bottom-right",
            "top-center",
            "bottom-center",
            "center-left",
            "center-right",
            "center",
          ],
          description: "Semantic screen placement anchor (PREFERRED over raw x/y for corner/edge/center placement; also accepts alias 'position' and Chinese aliases like '右上角').",
        },
        position: { type: "string", description: "Alias for anchor." },
        text: { type: "string", description: "Target visible text on screen for highlight_text." },
        near: { type: "array", items: { type: "number" }, description: "Optional approximate [x, y] in [0,1] for highlight_text." },
        style: { type: "string", enum: ["circle", "box", "underline", "arrow"], description: "Highlight style (default 'circle')." },
        color: { type: "string", enum: ["accent", "warn", "ok", "danger"] },
        label: { type: "string", description: "Short callout pill label for highlight_text / annotate." },
        rect: { type: "array", items: { type: "number" }, description: "[x, y, w, h] in [0,1] for annotate, svg, move, and patch_svg placement/size." },
        find: { type: "string", description: "Substring to find inside existing SVG for patch_svg (e.g. a color hex or attribute)." },
        replace: { type: "string", description: "Replacement substring for patch_svg." },
        append: { type: "string", description: "Optional SVG elements snippet to append before </svg> for patch_svg (e.g. adding a hat/badge)." },
        widget: { type: "string", enum: ["scoreboard", "card", "timer", "sticker"], description: "Card type for upsert_card." },
        title: { type: "string" },
        subtitle: { type: "string" },
        badge: { type: "string", description: "Short pill badge like 'LIVE', 'Q4', '重要'." },
        body: { type: "string" },
        items: {
          type: "array",
          items: {
            type: "object",
            properties: {
              label: { type: "string" },
              value: { type: "string" },
              checked: { type: "boolean" },
            },
            required: ["label"],
          },
        },
        home: { type: "string", description: "Home team name for scoreboard." },
        homeScore: { type: "string", description: "Home score for scoreboard." },
        away: { type: "string", description: "Away team name for scoreboard." },
        awayScore: { type: "string", description: "Away score for scoreboard." },
        clock: { type: "string", description: "Match clock / status for scoreboard." },
        seconds: { type: "number", description: "Countdown duration in seconds for timer widget." },
        svg: { type: "string", description: "Sanitized <svg viewBox=\"0 0 1000 1000\">...</svg> for svg or sticker." },
        prompt: {
          type: "string",
          description:
            "For action='svg' or 'patch_svg': natural-language description of what to draw or how to modify the SVG (e.g. '一只可爱的西高地白梗，戴红色项圈' or '把耳朵改圆、围脖换蓝色'). Prefer passing prompt for complex illustrations — Host synthesizes crisp multi-layer SVG automatically!",
        },
        accent: { type: "string", enum: ["accent", "warn", "ok", "danger"] },
        x: { type: "number", description: "Normalized screen X [0,1] for upsert_card / move." },
        y: { type: "number", description: "Normalized screen Y [0,1] for upsert_card / move." },
        w: { type: "number", description: "Normalized width [0,1] for svg / move." },
        h: { type: "number", description: "Normalized height [0,1] for svg / move." },
        width: { type: "number", description: "Optional card width in points (210-420)." },
        ttl: { type: "number", description: "Optional auto-expire in ms (0 or omitted = persistent until removed/cleared)." },
      },
      required: ["action"],
    },
  },
  {
    name: "end_session",
    description:
      "Gracefully close the LinkShell Dive session after saying a brief goodbye when the user says farewell/dismisses Dive (e.g. '再见', '拜拜', '先这样', '结束吧', '退下', '不用了', '关闭').",
    parameters: {
      type: "object",
      properties: {
        reason: { type: "string", description: "Short reason such as 'user_goodbye'." },
      },
    },
  },
];

const OVERLAY_TOOLS = new Set(["desktop_canvas", "render_svg_overlay", "annotate_box", "annotate_arrow", "draw_sketch", "clear_annotations"]);
const READ_ONLY_TOOLS = new Set(["recall_context", "web_search", "list_workspace", "peek_display", "end_session", "clipboard_get", "read_file", "inspect_region"]);

// ── Strict SVG Overlay Sanitizer ────────────────────────────────────────

const FORBIDDEN_SVG_TAGS = [
  "script",
  "foreignObject",
  "iframe",
  "object",
  "embed",
  "applet",
  "base",
  "link",
  "meta",
  "form",
  "input",
  "textarea",
  "button",
  "select",
  "audio",
  "video",
  "canvas",
  "image",
  "feImage",
  "set",
  "animate",
  "animateMotion",
  "animateTransform",
  "handler",
  "listener",
  "a",
] as const;

const SAFE_SVG_XMLNS = new Set(["http://www.w3.org/2000/svg", "http://www.w3.org/1999/xlink"]);

function stripControlAndSpace(input: string): string {
  let out = "";
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code > 32 && code !== 127) out += input[i];
  }
  return out.toLowerCase();
}

function decodeNumericEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    })
    .replace(/&#(\d+);?/g, (_, dec: string) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    });
}

function sanitizeCssBlock(input: string): string {
  return input
    .replace(/@import\b[^;{}]*(?:;|$)/gi, "")
    .replace(/\bexpression\s*\(/gi, "blocked(")
    .replace(/url\s*\(([^)]*)\)/gi, (_full, inner: string) => {
      const cleaned = decodeNumericEntities(inner).trim().replace(/^['"]|['"]$/g, "").trim();
      return /^#[A-Za-z0-9_-]+$/.test(cleaned) ? `url(${cleaned})` : "none";
    })
    .replace(/\b(?:javascript|vbscript|data)\s*:/gi, "")
    .replace(/(?:https?:)?\/\/[^\s"'<>)]+/gi, (match) => (SAFE_SVG_XMLNS.has(match) ? match : ""));
}

/**
 * Tokenizes attributes inside an SVG open tag, treating both whitespace AND `/`
 * (HTML5 attribute separator) as delimiters so `<svg/onload=alert(1)>` and
 * `<path d="M0 0"/onclick="alert(1)"/>` cannot bypass attribute sanitization.
 */
function sanitizeSvgTagAttributes(rawAttrs: string): string {
  const attrs: string[] = [];
  let i = 0;
  const len = rawAttrs.length;
  while (i < len) {
    while (i < len && /[\s/]/.test(rawAttrs[i]!)) i++;
    if (i >= len) break;
    const nameStart = i;
    while (i < len && !/[\s=/<>'"]/.test(rawAttrs[i]!)) i++;
    const attrName = rawAttrs.slice(nameStart, i);
    if (!attrName) {
      i++;
      continue;
    }
    while (i < len && /\s/.test(rawAttrs[i]!)) i++;
    let hasValue = false;
    let attrVal = "";
    if (i < len && rawAttrs[i] === "=") {
      hasValue = true;
      i++;
      while (i < len && /\s/.test(rawAttrs[i]!)) i++;
      if (i < len && (rawAttrs[i] === '"' || rawAttrs[i] === "'")) {
        const quote = rawAttrs[i]!;
        i++;
        const valStart = i;
        while (i < len && rawAttrs[i] !== quote) i++;
        attrVal = rawAttrs.slice(valStart, i);
        if (i < len && rawAttrs[i] === quote) i++;
      } else {
        const valStart = i;
        while (i < len && !/[\s/>]/.test(rawAttrs[i]!)) i++;
        attrVal = rawAttrs.slice(valStart, i);
      }
    }

    const lowerName = attrName.toLowerCase();
    if (!/^[a-z_:][a-z0-9_.:-]*$/i.test(attrName) || lowerName.startsWith("on") || !hasValue) {
      continue;
    }
    if (lowerName === "xmlns" || lowerName.startsWith("xmlns:")) {
      if (SAFE_SVG_XMLNS.has(attrVal.trim())) {
        attrs.push(`${attrName}="${attrVal.trim()}"`);
      }
      continue;
    }
    if (lowerName === "href" || lowerName === "xlink:href") {
      const trimmed = attrVal.trim();
      const decoded = decodeNumericEntities(trimmed).trim();
      if (/^#[A-Za-z0-9_-]+$/.test(trimmed) && decoded === trimmed) {
        attrs.push(`${attrName}="${trimmed}"`);
      }
      continue;
    }

    const cleanedVal = sanitizeCssBlock(attrVal);
    const decoded = stripControlAndSpace(decodeNumericEntities(cleanedVal));
    if (
      decoded.includes("javascript:") ||
      decoded.includes("vbscript:") ||
      decoded.includes("data:") ||
      decoded.includes("http://") ||
      decoded.includes("https://") ||
      decoded.includes("//")
    ) {
      continue;
    }
    const safeVal = cleanedVal.replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    attrs.push(`${attrName}="${safeVal}"`);
  }
  return attrs.length > 0 ? ` ${attrs.join(" ")}` : "";
}

/**
 * Defense-in-depth SVG sanitizer for transparent desktop/browser overlay rendering.
 * Strips `<script>`, `<foreignObject>`, `<iframe>`, `<image>`, `<feImage>`, `<a>`,
 * SMIL `<set>`/`<animate*>`, `<handler>`, `<listener>`, all `on*` event handlers (including
 * HTML5 `/` attribute-separator tricks like `<svg/onload=alert(1)>`), `javascript:` /
 * `vbscript:` / `data:` URIs, `@import`, `expression()`, and external/protocol-relative
 * `href` / `xlink:href` / `url(...)` references (whitelisting internal `#id` only).
 */
export function sanitizeSvgOverlay(rawSvg: string): string | undefined {
  let svg = rawSvg.trim();
  if (!svg) return undefined;

  // Unwrap optional markdown ```svg ... ``` fences emitted by LLMs.
  const fenceMatch = /^```(?:svg|xml|html)?\s*\n([\s\S]*?)\n?```$/i.exec(svg);
  if (fenceMatch) svg = fenceMatch[1]!.trim();
  if (!svg) return undefined;

  // Strip XML processing instructions, DOCTYPE/ENTITY declarations, and HTML comments.
  svg = svg
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<\?[\s\S]*?\?>/g, "")
    .replace(/<!DOCTYPE[\s\S]*?>/gi, "")
    .replace(/<!ENTITY[\s\S]*?>/gi, "");

  // Extract <svg ...>...</svg> or wrap bare SVG element fragments.
  const openIdx = svg.search(/<svg(?:[\s/>]|$)/i);
  const closeMatch = /<\/svg\s*>/gi;
  let lastCloseEnd = -1;
  let m: RegExpExecArray | null;
  while ((m = closeMatch.exec(svg)) !== null) {
    lastCloseEnd = m.index + m[0].length;
  }
  if (openIdx >= 0) {
    if (lastCloseEnd > openIdx) {
      svg = svg.slice(openIdx, lastCloseEnd);
    } else {
      // Unclosed <svg> tag — close safely.
      svg = `${svg.slice(openIdx)}</svg>`;
    }
  } else if (/<(?:path|circle|ellipse|rect|line|polyline|polygon|g|text|defs)(?:[\s/>]|$)/i.test(svg)) {
    svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000">${svg}</svg>`;
  } else {
    return undefined;
  }

  // Iteratively strip forbidden paired/self-closing/dangling tags to defeat nested-tag obfuscation.
  const tagPattern = FORBIDDEN_SVG_TAGS.join("|");
  const pairedRe = new RegExp(`<\\s*(?:${tagPattern})(?:[\\s/>])[\\s\\S]*?<\\/\\s*(?:${tagPattern})\\s*>`, "gi");
  const singleRe = new RegExp(`<\\/?\\s*(?:${tagPattern})(?:[\\s/>][^>]*)?>`, "gi");
  for (let pass = 0; pass < 6; pass++) {
    const next = svg.replace(pairedRe, "").replace(singleRe, "");
    if (next === svg) break;
    svg = next;
  }

  // Sanitize inline <style> blocks strictly.
  svg = svg.replace(/<style(?:[\s/][^>]*)?>([\s\S]*?)<\/style\s*>/gi, (_full, css: string) => {
    const cleanCss = sanitizeCssBlock(css).trim();
    return cleanCss ? `<style>${cleanCss}</style>` : "";
  });

  // Tokenize and sanitize every open tag's attributes cleanly (handles `/` separators & prevents token gluing).
  svg = svg.replace(
    /<([a-zA-Z][a-zA-Z0-9:_-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/g,
    (_full, tagName: string, rawAttrs: string, selfClose: string) => {
      const cleanAttrs = sanitizeSvgTagAttributes(rawAttrs);
      return `<${tagName}${cleanAttrs}${selfClose}>`;
    },
  );

  // Strip any remaining bare javascript:/vbscript:/data: schemes or non-xmlns http(s):// / // URLs.
  svg = svg.replace(/\b(?:javascript|vbscript|data)\s*:/gi, "");
  svg = svg.replace(/(?:https?:)?\/\/[^\s"'<>)]+/gi, (match) => (SAFE_SVG_XMLNS.has(match) ? match : ""));

  // Ensure root <svg> has xmlns and viewBox.
  svg = svg.replace(/<svg\b([^>]*)>/i, (_full, attrs: string) => {
    let nextAttrs = attrs;
    if (!/\bxmlns\s*=/i.test(nextAttrs)) {
      nextAttrs = ` xmlns="http://www.w3.org/2000/svg"${nextAttrs}`;
    }
    if (!/\bviewBox\s*=/i.test(nextAttrs)) {
      nextAttrs = `${nextAttrs} viewBox="0 0 1000 1000"`;
    }
    return `<svg${nextAttrs}>`;
  });

  svg = svg.trim();
  if (!svg || svg.length > MAX_SVG_BYTES || !/^<svg\b/i.test(svg)) return undefined;
  return svg;
}

// ── Host-Synthesized Multi-Layer SVG (`desktop_canvas` / `canvas`) ──────

export interface LiveSvgGenerateRequest {
  mode: "create" | "patch";
  prompt: string;
  existingSvg?: string;
}

export type LiveSvgGenerator = (req: LiveSvgGenerateRequest) => Promise<string | undefined>;

export interface GenerateLiveSvgWithGeminiOptions {
  apiKey: string;
  env?: NodeJS.ProcessEnv;
  mode: "create" | "patch";
  prompt: string;
  existingSvg?: string;
  timeoutMs?: number;
}

const LIVE_SVG_SYSTEM_PROMPT = `You synthesize compact, charming, high-aesthetic transparent desktop-overlay SVG illustrations.
Output ONLY raw minified SVG on a single line starting with <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000"> and ending with </svg>. No markdown fences, no XML comments, no indentation, no commentary.
Rules:
- Transparent background (never draw an opaque full-canvas backdrop).
- Center cleanly inside x=80..920, y=80..920 using integer coordinates.
- Use 12-22 clean expressive shapes (paths, circles, ellipses) with 1-3 simple <defs> gradients and explicit fill, stroke, stroke-width, stroke-linecap="round", stroke-linejoin="round"; keep total SVG compact (<3 KB).
- STRICT SECURITY: zero <script>, <foreignObject>, <iframe>, <image>, <feImage>, <a>, <animate*>, <set>, event handlers (on*), or external http(s)/data URLs (internal url(#id) gradients only).`;

export async function generateLiveSvgWithGemini(
  options: GenerateLiveSvgWithGeminiOptions,
): Promise<string | undefined> {
  const apiKey = options.apiKey?.trim();
  const prompt = options.prompt?.trim();
  if (!apiKey || !prompt) return undefined;
  const timeoutMs = options.timeoutMs ?? SVG_SYNTH_TIMEOUT_MS;
  const userPrompt =
    options.mode === "patch" && options.existingSvg?.trim()
      ? `Modify the existing SVG below according to this request while preserving its style, character identity, and untouched layers.\nModification: ${prompt}\n\nExisting SVG:\n${options.existingSvg.slice(0, MAX_SVG_BYTES)}\n\nOutput ONLY the updated compact single-line <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000">...</svg> (<3 KB).`
      : `Draw a compact, charming vector illustration (12-22 clean shapes, <3 KB) of: ${prompt}\nOutput ONLY raw minified <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000">...</svg>.`;

  const requestBody = JSON.stringify({
    systemInstruction: { parts: [{ text: LIVE_SVG_SYSTEM_PROMPT }] },
    contents: [{ role: "user", parts: [{ text: userPrompt }] }],
    generationConfig: {
      temperature: 0.4,
      maxOutputTokens: 4096,
      thinkingConfig: { thinkingLevel: "MINIMAL" },
    },
  });

  // Try fast primary (`gemini-4-helium`) first, falling back to `gemini-3.5-flash-lite` on
  // transient TLS/network error, timeout, or truncated output so live drawing never stalls or drops.
  const models = [GEMINI_SVG_MODEL, GEMINI_SVG_FALLBACK_MODEL] as const;
  let partialFallback: string | undefined;

  for (const model of models) {
    try {
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
      const res = await proxiedHttpsRequest(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        },
        timeoutMs,
        env: options.env,
        body: requestBody,
      });
      if (res.status < 200 || res.status >= 300) continue;
      const json = JSON.parse(res.body) as {
        candidates?: Array<{
          content?: { parts?: Array<{ text?: string; thought?: boolean }> };
        }>;
      };
      const parts = json.candidates?.[0]?.content?.parts ?? [];
      const text = parts
        .filter((p) => p.thought !== true)
        .map((p) => p.text ?? "")
        .join("")
        .trim();
      if (!text) continue;
      const sanitized = sanitizeSvgOverlay(text);
      if (!sanitized) continue;
      if (/<\/svg\s*>/i.test(text)) return sanitized;
      partialFallback ??= sanitized;
    } catch {
      // Retry on fallback model.
    }
  }
  return partialFallback;
}

function stripCanvasSayBoilerplate(raw: string, mode: "create" | "patch"): string {
  const trimmed = raw.trim().replace(/[。！!.]+$/g, "").trim();
  if (!trimmed) return "";
  let cleaned = trimmed.replace(/^(?:好的[，,。！!]?\s*)?(?:已经|已)(?:帮您|帮你|为您|为你)?/u, "").trim();
  if (mode === "create") {
    cleaned = cleaned
      .replace(
        /^(?:在(?:屏幕)?(?:左上角?|右上角?|左下角?|右下角?|上方|下方|顶部|底部|左侧|右侧|左边|右边|正?中间|中央|居中))?(?:绘制了?|画好了?|画完了?|画了?|添加了?|放了?|生成了?)(?:一只|一个|一幅|一张|个|只)?/u,
        "",
      )
      .trim();
  }
  return cleaned || trimmed;
}

function extractCanvasSvgPrompt(args: Record<string, unknown>, mode: "create" | "patch"): string | undefined {
  for (const field of [args.prompt, args.description, args.title]) {
    if (typeof field === "string" && field.trim()) return field.trim();
  }
  if (typeof args.say === "string" && args.say.trim()) {
    const extracted = stripCanvasSayBoilerplate(args.say, mode);
    if (extracted) return extracted;
  }
  if (typeof args.label === "string" && args.label.trim()) {
    return args.label.trim();
  }
  return undefined;
}

async function synthesizeCanvasSvg(
  ctx: LiveToolContext,
  req: LiveSvgGenerateRequest,
): Promise<string | undefined> {
  let raw: string | undefined;
  try {
    if (ctx.svgGenerator) {
      raw = await ctx.svgGenerator(req);
    } else if (ctx.geminiApiKey) {
      raw = await generateLiveSvgWithGemini({
        apiKey: ctx.geminiApiKey,
        env: ctx.env,
        mode: req.mode,
        prompt: req.prompt,
        existingSvg: req.existingSvg,
      });
    } else {
      return undefined;
    }
  } catch {
    return undefined;
  }
  return typeof raw === "string" ? sanitizeSvgOverlay(raw) : undefined;
}

// ── Proxied Web Search (`web_search`) ───────────────────────────────────

export interface WebSearchResultItem {
  title: string;
  url: string;
  snippet?: string;
}

export interface WebSearchResponse {
  ok: boolean;
  source: "gemini_google_search" | "duckduckgo" | "none";
  summary: string;
  results: WebSearchResultItem[];
  error?: string;
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16) || 32))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10) || 32))
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function extractDuckDuckGoUrl(rawHref: string): string {
  const decodedHref = decodeHtmlEntities(rawHref);
  try {
    const u = new URL(decodedHref.startsWith("//") ? `https:${decodedHref}` : decodedHref, "https://html.duckduckgo.com");
    const uddg = u.searchParams.get("uddg");
    if (uddg && /^https?:\/\//i.test(uddg)) return uddg;
    if (/^https?:\/\//i.test(decodedHref)) return decodedHref;
  } catch {
    // Fallback below.
  }
  return "";
}

export function parseDuckDuckGoHtml(html: string, limit = 5): WebSearchResultItem[] {
  const results: WebSearchResultItem[] = [];
  const linkRe = /<a\b[^>]*class="[^"]*\bresult__a\b[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const snippetRe = /<(?:a|div)\b[^>]*class="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div)>/gi;
  const snippets: string[] = [];
  let sm: RegExpExecArray | null;
  while ((sm = snippetRe.exec(html)) !== null) {
    snippets.push(decodeHtmlEntities(sm[1] ?? ""));
  }
  let lm: RegExpExecArray | null;
  let idx = 0;
  while ((lm = linkRe.exec(html)) !== null && results.length < limit) {
    const url = extractDuckDuckGoUrl(lm[1] ?? "");
    const title = decodeHtmlEntities(lm[2] ?? "");
    const snippet = snippets[idx];
    idx += 1;
    if (url && title) {
      results.push({ title, url, ...(snippet ? { snippet: snippet.slice(0, 180) } : {}) });
    }
  }
  return results;
}

function extractDirectUrlsFromText(text: string): string[] {
  const urls: string[] = [];
  const seen = new Set<string>();
  const re = /https?:\/\/[^\s"'<>)\]]+/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const cleaned = m[0].replace(/[.,;:!?。，；：！？）)]+$/, "");
    if (cleaned.includes("vertexaisearch.cloud.google.com/grounding-api-redirect/")) continue;
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      urls.push(cleaned);
    }
  }
  return urls;
}

export async function runProxiedWebSearch(
  query: string,
  options: { geminiApiKey?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<WebSearchResponse> {
  const timeoutMs = options.timeoutMs ?? WEB_SEARCH_TIMEOUT_MS;
  const errors: string[] = [];

  // 1. Prefer Gemini REST google_search grounding when a Gemini key is configured (strong Chinese + URL recall).
  if (options.geminiApiKey) {
    try {
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_SEARCH_MODEL}:generateContent?key=${encodeURIComponent(options.geminiApiKey)}`;
      const res = await proxiedHttpsRequest(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        timeoutMs,
        env: options.env,
        body: JSON.stringify({
          contents: [
            {
              parts: [
                {
                  text: `请用中文简明回答并给出直接可访问的官方 https:// URL（如有）：${query}`,
                },
              ],
            },
          ],
          tools: [{ google_search: {} }],
          generationConfig: {
            maxOutputTokens: 320,
            thinkingConfig: { thinkingLevel: "MINIMAL" },
          },
        }),
      });
      if (res.status >= 200 && res.status < 300) {
        const json = JSON.parse(res.body) as {
          candidates?: Array<{
            content?: { parts?: Array<{ text?: string }> };
            groundingMetadata?: { groundingChunks?: Array<{ web?: { title?: string; uri?: string } }> };
          }>;
        };
        const cand = json.candidates?.[0];
        const summary = (cand?.content?.parts ?? [])
          .map((p) => p.text ?? "")
          .join("")
          .trim()
          .slice(0, 800);
        const directUrls = extractDirectUrlsFromText(summary);
        const results: WebSearchResultItem[] = directUrls.slice(0, 5).map((url) => ({ title: query, url }));
        for (const chunk of cand?.groundingMetadata?.groundingChunks ?? []) {
          const uri = chunk.web?.uri;
          const title = chunk.web?.title?.trim();
          if (!uri || uri.includes("vertexaisearch.cloud.google.com/grounding-api-redirect/")) continue;
          if (!results.some((r) => r.url === uri) && results.length < 5) {
            results.push({ title: title || query, url: uri });
          }
        }
        if (summary || results.length > 0) {
          return { ok: true, source: "gemini_google_search", summary, results };
        }
      } else {
        errors.push(`Gemini search HTTP ${res.status}`);
      }
    } catch (error) {
      errors.push(redactLiveSecret(error instanceof Error ? error.message : String(error)));
    }
  }

  // 2. Keyless DuckDuckGo HTML fallback through the same proxy agent.
  try {
    const ddgUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
    const res = await proxiedHttpsRequest(ddgUrl, {
      method: "GET",
      headers: {
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
        Accept: "text/html",
      },
      timeoutMs,
      env: options.env,
    });
    if (res.status >= 200 && res.status < 300) {
      const results = parseDuckDuckGoHtml(res.body, 5);
      if (results.length > 0) {
        const summary = results.map((r, i) => `${i + 1}. ${r.title} (${r.url})`).join("\n");
        return { ok: true, source: "duckduckgo", summary, results };
      }
      errors.push("DuckDuckGo returned no results");
    } else {
      errors.push(`DuckDuckGo HTTP ${res.status}`);
    }
  } catch (error) {
    errors.push(redactLiveSecret(error instanceof Error ? error.message : String(error)));
  }

  return { ok: false, source: "none", summary: "", results: [], error: errors.join("; ") || "search failed" };
}

// ── Sanitized Tool Argument Diagnostics ─────────────────────────────────

/** Formats tool arguments into a concise, secret-safe single-line summary for `[live]` logs. */
export function formatSafeToolArgs(name: string, args: Record<string, unknown>): string {
  if (name === "type_text" || name === "clipboard_set") {
    const text = typeof args.text === "string" ? args.text : "";
    const submitPart = name === "type_text" && typeof args.submit === "boolean" ? ` submit=${String(args.submit)}` : "";
    return `text=<${text.length}c>${submitPart}`;
  }
  if (name === "mac_system" && args.action === "clipboard_write") {
    const text = typeof args.text === "string" ? args.text : "";
    return `action=clipboard_write text=<${text.length}c>`;
  }
  if (name === "write_file" || (name === "shell" && (args.mode === "write_file" || typeof args.content === "string"))) {
    const content = typeof args.content === "string" ? args.content : "";
    const p = typeof args.path === "string" ? redactLiveSecret(args.path).slice(0, 64) : "";
    return `path=${p} bytes=${Buffer.byteLength(content, "utf8")}`;
  }
  if (name === "ax_set_value") {
    const val = typeof args.value === "string" ? args.value : "";
    return `id=${String(args.id ?? "")} value=<${val.length}c>`;
  }
  if (name === "render_svg_overlay") {
    const svg = typeof args.svg === "string" ? args.svg : "";
    return svg.trim()
      ? `svg=<${svg.length}B> ttl=${String(args.ttl ?? 20000)}${args.append === true ? " append=true" : ""}`
      : "svg=<clear>";
  }
  if (name === "draw_sketch") {
    const n = Array.isArray(args.strokes) ? args.strokes.length : 0;
    return `strokes=${n} append=${String(args.append === true)}`;
  }
  if (name === "gui_batch") {
    const list = Array.isArray(args.actions) ? args.actions : [];
    const kinds = list
      .slice(0, 6)
      .map((item) => {
        if (!item || typeof item !== "object") return "?";
        const o = item as Record<string, unknown>;
        return String(o.kind ?? o.type ?? o.action ?? "?");
      })
      .join(",");
    return `n=${list.length} [${kinds}]`;
  }
  const parts: string[] = [];
  for (const [k, v] of Object.entries(args)) {
    if (v === undefined) continue;
    if (k === "text" && name === "agent_sessions") {
      parts.push(`text=${redactLiveSecret(String(v)).slice(0, 48)}`);
      continue;
    }
    const raw =
      typeof v === "string"
        ? redactLiveSecret(v).replace(/[\r\n]+/g, " ").slice(0, 64)
        : Array.isArray(v)
          ? JSON.stringify(v).slice(0, 48)
          : String(v).slice(0, 48);
    parts.push(`${k}=${raw}`);
  }
  return parts.join(" ").slice(0, 160);
}

// ── Color & Legacy Sketch Helpers ───────────────────────────────────────

const NAMED_SKETCH_COLORS: Record<string, { c: LiveOverlayColor; hex: string }> = {
  orange: { c: "warn", hex: "#f97316" },
  amber: { c: "warn", hex: "#f59e0b" },
  gold: { c: "warn", hex: "#eab308" },
  yellow: { c: "warn", hex: "#fde047" },
  cream: { c: "warn", hex: "#fed7aa" },
  peach: { c: "warn", hex: "#fdba74" },
  brown: { c: "warn", hex: "#92400e" },
  coffee: { c: "warn", hex: "#78350f" },
  black: { c: "accent", hex: "#18181b" },
  ink: { c: "accent", hex: "#18181b" },
  white: { c: "accent", hex: "#ffffff" },
  gray: { c: "accent", hex: "#9ca3af" },
  grey: { c: "accent", hex: "#9ca3af" },
  pink: { c: "danger", hex: "#fb7185" },
  coral: { c: "danger", hex: "#ff7b72" },
  red: { c: "danger", hex: "#ef4444" },
  blue: { c: "accent", hex: "#3b82f6" },
  cyan: { c: "accent", hex: "#38bdf8" },
  sky: { c: "accent", hex: "#38bdf8" },
  indigo: { c: "accent", hex: "#8d9bff" },
  purple: { c: "accent", hex: "#a855f7" },
  green: { c: "ok", hex: "#22c55e" },
  mint: { c: "ok", hex: "#4cc38a" },
};

export function normalizeOverlayColor(raw: unknown, fallback: LiveOverlayColor = "accent"): LiveOverlayColor {
  if (raw === "accent" || raw === "warn" || raw === "ok" || raw === "danger") return raw;
  if (typeof raw === "string") {
    const key = raw.trim().toLowerCase();
    const named = NAMED_SKETCH_COLORS[key];
    if (named) return named.c;
  }
  return fallback;
}

function nearestSemanticColor(hex: string): LiveOverlayColor {
  const r = Number.parseInt(hex.slice(1, 3), 16);
  const g = Number.parseInt(hex.slice(3, 5), 16);
  const b = Number.parseInt(hex.slice(5, 7), 16);
  if (r > 180 && g < 115 && b < 130) return "danger";
  if (r > 180 && g >= 115 && b < 140) return "warn";
  if (g > r + 25 && g > b + 15) return "ok";
  return "accent";
}

export function resolveSketchColor(
  raw: unknown,
  fallback: LiveOverlayColor = "warn",
): { c: LiveOverlayColor; hex?: string } {
  if (raw === "accent" || raw === "warn" || raw === "ok" || raw === "danger") {
    return { c: raw };
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim().toLowerCase();
    const named = NAMED_SKETCH_COLORS[trimmed];
    if (named) return { c: named.c, hex: named.hex };
    if (/^#[0-9a-f]{6}$/.test(trimmed)) {
      return { c: nearestSemanticColor(trimmed), hex: trimmed };
    }
    if (/^#[0-9a-f]{3}$/.test(trimmed)) {
      const expanded = `#${trimmed[1]}${trimmed[1]}${trimmed[2]}${trimmed[2]}${trimmed[3]}${trimmed[3]}`;
      return { c: nearestSemanticColor(expanded), hex: expanded };
    }
  }
  return { c: fallback };
}

// ── Semantic Spatial Anchors & Automation TCC Guard ─────────────────────

export type CanvasAnchor =
  | "top-left"
  | "top-right"
  | "bottom-left"
  | "bottom-right"
  | "top-center"
  | "bottom-center"
  | "center-left"
  | "center-right"
  | "center";

export const CANVAS_ANCHORS: readonly CanvasAnchor[] = [
  "top-left",
  "top-right",
  "bottom-left",
  "bottom-right",
  "top-center",
  "bottom-center",
  "center-left",
  "center-right",
  "center",
];

const CANVAS_ANCHOR_LAYOUT: Readonly<
  Record<CanvasAnchor, { rect: readonly [number, number, number, number]; x: number; y: number }>
> = {
  "top-left": { rect: [0.03, 0.05, 0.24, 0.28], x: 0.15, y: 0.14 },
  "top-right": { rect: [0.73, 0.05, 0.24, 0.28], x: 0.85, y: 0.14 },
  "bottom-left": { rect: [0.03, 0.66, 0.24, 0.28], x: 0.15, y: 0.84 },
  "bottom-right": { rect: [0.73, 0.66, 0.24, 0.28], x: 0.85, y: 0.84 },
  "top-center": { rect: [0.38, 0.05, 0.24, 0.28], x: 0.50, y: 0.14 },
  "bottom-center": { rect: [0.38, 0.66, 0.24, 0.28], x: 0.50, y: 0.84 },
  "center-left": { rect: [0.03, 0.34, 0.24, 0.32], x: 0.15, y: 0.50 },
  "center-right": { rect: [0.73, 0.34, 0.24, 0.32], x: 0.85, y: 0.50 },
  center: { rect: [0.35, 0.30, 0.30, 0.36], x: 0.50, y: 0.50 },
};

const CANVAS_ANCHOR_ALIASES: Readonly<Record<string, CanvasAnchor>> = {
  // Canonical & English variants
  "top-left": "top-left",
  "upper-left": "top-left",
  "left-top": "top-left",
  tl: "top-left",
  "top-right": "top-right",
  "upper-right": "top-right",
  "right-top": "top-right",
  tr: "top-right",
  "bottom-left": "bottom-left",
  "lower-left": "bottom-left",
  "left-bottom": "bottom-left",
  bl: "bottom-left",
  "bottom-right": "bottom-right",
  "lower-right": "bottom-right",
  "right-bottom": "bottom-right",
  br: "bottom-right",
  "top-center": "top-center",
  "top-middle": "top-center",
  "upper-center": "top-center",
  top: "top-center",
  "bottom-center": "bottom-center",
  "bottom-middle": "bottom-center",
  "lower-center": "bottom-center",
  bottom: "bottom-center",
  "center-left": "center-left",
  "middle-left": "center-left",
  "left-center": "center-left",
  left: "center-left",
  "center-right": "center-right",
  "middle-right": "center-right",
  "right-center": "center-right",
  right: "center-right",
  center: "center",
  middle: "center",
  mid: "center",
  // Chinese aliases
  "左上角": "top-left",
  "左上": "top-left",
  "左上方": "top-left",
  "右上角": "top-right",
  "右上": "top-right",
  "右上方": "top-right",
  "左下角": "bottom-left",
  "左下": "bottom-left",
  "左下方": "bottom-left",
  "右下角": "bottom-right",
  "右下": "bottom-right",
  "右下方": "bottom-right",
  "上方": "top-center",
  "顶部": "top-center",
  "正上方": "top-center",
  "顶部中间": "top-center",
  "上面": "top-center",
  "上中": "top-center",
  "下方": "bottom-center",
  "底部": "bottom-center",
  "正下方": "bottom-center",
  "底部中间": "bottom-center",
  "下面": "bottom-center",
  "下中": "bottom-center",
  "左边": "center-left",
  "左侧": "center-left",
  "最左边": "center-left",
  "最左侧": "center-left",
  "左中": "center-left",
  "靠左": "center-left",
  "右边": "center-right",
  "右侧": "center-right",
  "最右边": "center-right",
  "最右侧": "center-right",
  "右中": "center-right",
  "靠右": "center-right",
  "中间": "center",
  "居中": "center",
  "正中间": "center",
  "正中": "center",
  "中央": "center",
  "屏幕中间": "center",
  "屏幕中央": "center",
};

function normalizeCanvasAnchor(raw: unknown): CanvasAnchor | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const exact = CANVAS_ANCHOR_ALIASES[trimmed];
  if (exact) return exact;
  const slug = trimmed
    .toLowerCase()
    .replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-");
  return CANVAS_ANCHOR_ALIASES[slug];
}

export function resolveCanvasAnchor(
  anchor: unknown,
  _kind: "svg" | "card" = "svg",
): { rect: [number, number, number, number]; x: number; y: number } | undefined {
  const canonical = normalizeCanvasAnchor(anchor);
  if (!canonical) return undefined;
  const entry = CANVAS_ANCHOR_LAYOUT[canonical];
  return {
    rect: [entry.rect[0], entry.rect[1], entry.rect[2], entry.rect[3]],
    x: entry.x,
    y: entry.y,
  };
}

function snapRectToCanvasAnchor(
  canonical: CanvasAnchor,
  explicitW?: number,
  explicitH?: number,
): [number, number, number, number] {
  const base = CANVAS_ANCHOR_LAYOUT[canonical].rect;
  if (explicitW === undefined && explicitH === undefined) {
    return [base[0], base[1], base[2], base[3]];
  }
  const round4 = (n: number) => Number(n.toFixed(4));
  const w = Math.min(0.94, Math.max(0.04, explicitW ?? base[2]));
  const h = Math.min(0.90, Math.max(0.04, explicitH ?? base[3]));

  let x: number;
  if (canonical === "top-left" || canonical === "bottom-left" || canonical === "center-left") {
    x = Math.min(1 - w, 0.03);
  } else if (canonical === "top-right" || canonical === "bottom-right" || canonical === "center-right") {
    x = Math.max(0, 1 - 0.03 - w);
  } else {
    x = Math.max(0, Math.min(1 - w, (1 - w) / 2));
  }

  let y: number;
  if (canonical === "top-left" || canonical === "top-right" || canonical === "top-center") {
    y = Math.min(1 - h, 0.05);
  } else if (canonical === "bottom-left" || canonical === "bottom-right" || canonical === "bottom-center") {
    y = Math.max(0, 1 - 0.06 - h);
  } else if (canonical === "center") {
    y = Math.max(0.04, Math.min(1 - 0.06 - h, 0.48 - h / 2));
  } else {
    y = Math.max(0.04, Math.min(1 - 0.06 - h, (1 - h) / 2));
  }

  return [round4(x), round4(y), round4(w), round4(h)];
}

/**
 * Rejects GUI/window AppleScript/JXA commands executed via `osascript` inside `exec_shell`,
 * which otherwise trigger intrusive macOS TCC Automation permission popups ("wants to control Terminal/System Events").
 */
export function detectBlockedGuiOsascript(command: string): string | undefined {
  if (!/\bosascript\b/i.test(command)) return undefined;
  const targetsApp =
    /\btell\s+(?:application|app)\s+["'][^"']+["']/i.test(command) ||
    /\bApplication\s*\(\s*["'][^"']+["']\s*\)/i.test(command);
  const targetsGuiAction =
    /\b(?:bounds|position|size|keystroke|key\s+code|click|menu\s+item|menu\s+bar|system\s+events)\b/i.test(command);
  if (targetsApp && targetsGuiAction) {
    return "Blocked GUI/window osascript (triggers macOS Automation permission popups). Use native Accessibility tools instead: window(action=\"left\"|\"right\"|\"max\"|\"move_here\"|\"fullscreen\"), app_menu, click, or press_key.";
  }
  return undefined;
}

// ── Slim Orthogonal Tool Surface for Route A Action Brain (~3× fewer schema tokens) ──

const DONE_PROPS = {
  done: { type: "boolean", description: "Set true ONLY when this batch completes the entire user request." },
  say: { type: "string", description: "Concise 2-12 char Chinese spoken confirmation when done=true." },
};

export const ACTION_TOOLS: BrainToolDeclaration[] = [
  {
    name: "app_menu",
    description:
      "Discover (`list`) or trigger (`trigger`) a SPECIFIC native macOS menu command on frontmost or named app (e.g. '进入全屏幕', '放大', '移到废纸篓', 'New Tab'). Never pass a bare top-level menu name like 'Window' or 'File' to trigger.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "trigger"] },
        query: { type: "string", description: "Specific menu command keyword or path (Chinese/English)." },
        app: { type: "string" },
        repeat: { type: "number", description: "1..12 repeats when triggering." },
        ...DONE_PROPS,
      },
      required: ["action"],
    },
  },
  {
    name: "click",
    description:
      "PREFER `text` = an exact label from the latest `ui.controls` (or clearly visible on screen), e.g. text='确定', text='7', text='全部清除'. For unlabeled/icon-only controls pass `x`,`y` on the 0–1000 grid (x = left→right, y = top→bottom), or copy the exact coordinate after '@' in `ui.controls`. Pass `app` when the control belongs to a specific app. Do NOT guess `axId` unless returned in this turn's `elements`/`nearbyElements`.",
    parameters: {
      type: "object",
      properties: {
        text: { type: "string", description: "Preferred: exact label from `ui.controls` or visible on a button, tab, link, dialog, chat row, keypad key, or Dock icon." },
        app: { type: "string", description: "App that owns the control (e.g. '计算器'); Host brings it to the front first." },
        axId: { type: "string", description: "ONLY use an exact `id` returned in `elements`/`nearbyElements`; ALWAYS pair with `near` or `text`." },
        x: { type: "number", description: "0–1000 grid (0 = left edge)." },
        y: { type: "number", description: "0–1000 grid (0 = top edge)." },
        near: { type: "array", items: { type: "number" }, description: "Approximate [x,y] (0–1000) disambiguator / drift guard." },
        button: { type: "string", enum: ["left", "right"] },
        clicks: { type: "number", description: "1 for single click, 2 for double click." },
        ...DONE_PROPS,
      },
    },
  },
  {
    name: "type_text",
    description:
      "Type literal Unicode/Chinese/English text into an app (IME-immune; auto-focuses the visible chat/prompt textarea if nothing is focused). Pass `app` for the app that should receive it (e.g. 'Antigravity', '微信'); Host brings it forward first and reports `typedInto`. Defaults to submit=false; set submit=true ONLY when user asks to send/submit/search.",
    parameters: {
      type: "object",
      properties: {
        text: { type: "string" },
        app: { type: "string", description: "App that must receive the keystrokes." },
        submit: { type: "boolean", description: "Default false. Set true ONLY if user asks to send/submit/press Return." },
        ...DONE_PROPS,
      },
      required: ["text"],
    },
  },
  {
    name: "press_key",
    description: "Press a key or macOS shortcut (with optional repeat 1..12, e.g. key='=' mods=['meta'] repeat=3). Pass `app` to make sure that app receives it.",
    parameters: {
      type: "object",
      properties: {
        key: { type: "string" },
        app: { type: "string" },
        mods: { type: "array", items: { type: "string", enum: ["meta", "ctrl", "alt", "shift"] } },
        repeat: { type: "number" },
        ...DONE_PROPS,
      },
      required: ["key"],
    },
  },
  {
    name: "pointer_action",
    description:
      "Drag (`from`->`to`, optional curved `waypoints`), scroll (`x`,`y` or `from:[x,y]` inside the target scrollable panel + `direction:'down'|'up'|'left'|'right'` and optional `amount` px, or macOS `dx`/`dy` where `dy<0` scrolls down and `dy>0` scrolls up), or execute an atomic multi-step `gui_batch`.",
    parameters: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["drag", "scroll", "batch"] },
        from: { type: "array", items: { type: "number" }, description: "Start [x,y] for drag, or pointer [x,y] inside the scrollable panel for scroll." },
        to: { type: "array", items: { type: "number" } },
        waypoints: {
          type: "array",
          items: { type: "array", items: { type: "number" } },
          description: "Optional intermediate [x,y] points for curved drags.",
        },
        x: { type: "number", description: "Scroll pointer X on the 0–1000 grid (MUST be inside the scrollable list/pane)." },
        y: { type: "number", description: "Scroll pointer Y on the 0–1000 grid (MUST be inside the scrollable list/pane)." },
        direction: {
          type: "string",
          enum: ["down", "up", "left", "right"],
          description: "Preferred scroll direction: 'down' reveals lower items, 'up' scrolls back toward top.",
        },
        amount: { type: "number", description: "Optional scroll distance in px (default 480)." },
        dx: { type: "number", description: "Raw macOS horizontal scroll delta (negative=right, positive=left)." },
        dy: { type: "number", description: "Raw macOS vertical scroll delta (negative=down, positive=up)." },
        actions: { type: "array", items: { type: "object" } },
        ...DONE_PROPS,
      },
      required: ["kind"],
    },
  },
  {
    name: "window",
    description:
      "Open/focus an app (`open`, optionally with Chrome `profile` like '西天'/'Kiro') or manage window layout (`focus`, `move_here`, `left`, `right`, `max`, `fullscreen`, `exit_fullscreen`, `minimize`, `close`).",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["open", "focus", "move_here", "left", "right", "max", "fullscreen", "exit_fullscreen", "minimize", "close"],
        },
        app: { type: "string" },
        profile: { type: "string", description: "Optional Chrome profile/account display name (e.g. '西天', 'Kiro', '灵山') when opening Chrome." },
        ...DONE_PROPS,
      },
      required: ["action"],
    },
  },
  {
    name: "browser",
    description: "Fast native Chrome/Arc/Safari/Brave control (tabs, open_url, new_tab, close_other_tabs, read_page, back/forward/reload). Pass `profile` on Chrome `open_url`/`new_tab` to target a specific Chrome profile.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["list_tabs", "switch_tab", "read_page", "open_url", "new_tab", "close_other_tabs", "back", "forward", "reload", "close_tab"],
        },
        browser: { type: "string" },
        profile: { type: "string", description: "Optional Chrome profile/account display name (e.g. '西天', 'Kiro', '灵山')." },
        url: { type: "string" },
        match: { type: "string" },
        openBlankFirst: { type: "boolean" },
        ...DONE_PROPS,
      },
      required: ["action"],
    },
  },
  {
    name: "shell",
    description:
      "Run a command in a visible terminal window (`mode:'terminal'`, e.g. Terminal/Ghostty/iTerm), silently in background (`mode:'background'`), or write a UTF-8 script/file (`mode:'write_file'`, `path`+`content`).",
    parameters: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["terminal", "background", "write_file"] },
        command: { type: "string" },
        app: { type: "string", description: "Terminal app name when mode='terminal'." },
        clearLineFirst: { type: "boolean", description: "Send Ctrl+U before typing in terminal mode." },
        submit: { type: "boolean", description: "Default true: press Return after typing in terminal mode." },
        cwd: { type: "string" },
        timeoutMs: { type: "number" },
        path: { type: "string", description: "Target path when mode='write_file'." },
        content: { type: "string", description: "UTF-8 file content when mode='write_file'." },
        ...DONE_PROPS,
      },
    },
  },
  {
    name: "inspect",
    description: "Inspect all monitors/windows (`workspace`), peek another monitor (`display`), or 2× zoom a screen region (`region`, `rect:[x,y,w,h]`).",
    parameters: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["workspace", "display", "region"] },
        display: { type: "string" },
        rect: { type: "array", items: { type: "number" } },
      },
      required: ["kind"],
    },
  },
  {
    name: "canvas",
    description:
      "Draw (`svg`, prefer `prompt` for rich auto-synthesized artwork or raw `svg`), move/resize (`move`, pass exact `id` or `target` title + screen `anchor` OR object-relative `above`/`below`/`leftOf`/`rightOf`), partially patch (`patch_svg`, pass `id` + natural-language `prompt` — ZERO redraw!), inspect SVG markup (`get_svg`), highlight text (`annotate_text`), show interactive cards/scoreboards/timers (`card`), remove, clear, or list on-screen overlay objects. Use `above`/`below`/`leftOf`/`rightOf` (and OMIT `anchor`) whenever placing one object strictly above/below/beside another!",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["svg", "move", "patch_svg", "get_svg", "annotate_text", "card", "remove", "clear", "list"] },
        id: { type: "string", description: "Exact canvas object id from previous `objects` list (e.g. card_xxx, svg_xxx)." },
        target: { type: "string", description: "Title/description of an existing canvas object when moving, patching, or removing without knowing its id." },
        above: { type: "string", description: "Exact id/title of an existing canvas object to place this item STRICTLY directly above (horizontally aligned, zero overlap)." },
        below: { type: "string", description: "Exact id/title of an existing canvas object to place this item STRICTLY directly below (horizontally aligned, zero overlap)." },
        leftOf: { type: "string", description: "Exact id/title of an existing canvas object to place this item STRICTLY directly to the left (vertically aligned, zero overlap)." },
        rightOf: { type: "string", description: "Exact id/title of an existing canvas object to place this item STRICTLY directly to the right (vertically aligned, zero overlap)." },
        relativeTo: { type: "string", description: "Optional reference object id/title paired with `relation` ('above'|'below'|'left'|'right')." },
        relation: { type: "string", enum: ["above", "below", "left", "right"], description: "Relative side when using `relativeTo`." },
        anchor: {
          type: "string",
          enum: [
            "top-left",
            "top-right",
            "bottom-left",
            "bottom-right",
            "top-center",
            "bottom-center",
            "center-left",
            "center-right",
            "center",
          ],
          description: "Screen-level placement anchor (OMIT when using `above`/`below`/`leftOf`/`rightOf`).",
        },
        position: { type: "string", description: "Alias for anchor." },
        widget: { type: "string", enum: ["scoreboard", "card", "timer", "sticker"] },
        home: { type: "string" },
        away: { type: "string" },
        homeScore: { type: "string" },
        awayScore: { type: "string" },
        clock: { type: "string" },
        badge: { type: "string" },
        seconds: { type: "number" },
        style: { type: "string", enum: ["circle", "box", "underline", "arrow"] },
        color: { type: "string", enum: ["accent", "warn", "ok", "danger"] },
        accent: { type: "string", enum: ["accent", "warn", "ok", "danger"] },
        label: { type: "string" },
        find: { type: "string" },
        replace: { type: "string" },
        append: { type: "string" },
        svg: { type: "string" },
        prompt: {
          type: "string",
          description:
            "For action='svg' or 'patch_svg': natural-language description of what to draw or how to modify the SVG (e.g. '一只可爱的西高地白梗，戴红色项圈' or '把耳朵改圆、围脖换蓝色'). Prefer passing prompt for complex illustrations — Host synthesizes crisp multi-layer SVG automatically!",
        },
        text: { type: "string" },
        near: { type: "array", items: { type: "number" } },
        title: { type: "string" },
        subtitle: { type: "string" },
        body: { type: "string" },
        markdown: { type: "string" },
        items: {
          type: "array",
          items: {
            type: "object",
            properties: {
              label: { type: "string" },
              value: { type: "string" },
              checked: { type: "boolean" },
            },
            required: ["label"],
          },
        },
        rect: { type: "array", items: { type: "number" } },
        x: { type: "number" },
        y: { type: "number" },
        w: { type: "number" },
        h: { type: "number" },
        width: { type: "number" },
        ttl: { type: "number" },
        ...DONE_PROPS,
      },
      required: ["action"],
    },
  },
  {
    name: "system",
    description: "Control macOS system utilities (volume, media, dark/light appearance, Finder, clipboard) or delegate coding tasks.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["volume", "media", "appearance", "finder_selection", "reveal_in_finder", "running_apps", "clipboard_read", "clipboard_write", "delegate_agent"],
        },
        level: { type: "number" },
        delta: { type: "number" },
        mute: { type: "boolean" },
        cmd: { type: "string" },
        mode: { type: "string" },
        text: { type: "string" },
        path: { type: "string" },
        task: { type: "string" },
        agent: { type: "string" },
        ...DONE_PROPS,
      },
      required: ["action"],
    },
  },
  {
    name: "session",
    description: "Recall user memory (`recall`), search the web (`web_search`), or end the Dive session (`end`, e.g. user says goodbye).",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["recall", "web_search", "end"] },
        query: { type: "string" },
        reason: { type: "string" },
        ...DONE_PROPS,
      },
      required: ["action"],
    },
  },
];

// ── Shared Tool Context & Helper Types ──────────────────────────────────

export type WindowAction =
  | "focus"
  | "move_here"
  | "left"
  | "right"
  | "max"
  | "fullscreen"
  | "exit_fullscreen"
  | "minimize"
  | "close";

export interface WindowActionResult {
  ok: boolean;
  app?: string;
  frontApp?: string;
  movedToDisplay?: string;
  onActiveDisplay?: boolean;
  isFullScreen?: boolean;
  screenChanged?: boolean;
  screenDiff?: number;
  focusedRole?: string;
  focusedEditable?: boolean;
  error?: string;
}

export interface AppMenuResult {
  ok: boolean;
  action: "list" | "trigger";
  app?: string;
  bundle?: string;
  items?: Array<{ path: string; title: string; shortcut?: string; checked?: boolean }>;
  totalFound?: number;
  matchedPath?: string;
  shortcut?: string;
  triggeredCount?: number;
  suggestions?: string[];
  screenChanged?: boolean;
  screenDiff?: number;
  focusedRole?: string;
  focusedEditable?: boolean;
  isFullScreen?: boolean;
  error?: string;
}

export interface WorkspaceDisplayInfo {
  id: string;
  index: number;
  name: string;
  w: number;
  h: number;
  main: boolean;
  active: boolean;
  builtin: boolean;
}

export interface WorkspaceWindowInfo {
  app: string;
  bundle: string;
  title: string;
  displayId?: string;
  onActiveDisplay?: boolean;
  minimized?: boolean;
}

export interface WorkspaceResult {
  ok: boolean;
  frontApp?: { app?: string; bundle: string; title: string; pid?: number };
  displays?: WorkspaceDisplayInfo[];
  windows: WorkspaceWindowInfo[];
  error?: string;
}

export interface PeekDisplayResult {
  ok: boolean;
  display?: {
    id: string;
    name: string;
    w: number;
    h: number;
    active: boolean;
    builtin: boolean;
  };
  windows: WorkspaceWindowInfo[];
  frameDelivered?: boolean;
  error?: string;
}

export interface HitElementInfo {
  app: string;
  role: string;
  title?: string;
  bounds?: [number, number, number, number];
  bundle?: string;
}

export interface ExecResult {
  ok: boolean;
  epoch: number;
  completed: number;
  abortedReason?: "barge_in" | "out_of_fence" | "privacy" | "ax_stale" | "stale_observation" | "superseded" | "error";
  error?: string;
  postAx?: LiveAxSnapshot;
  dispatched?: boolean;
  effectObserved?: boolean;
  execMs?: number;
  displayGen?: number;
  visualChanged?: boolean;
  visualDiff?: number;
  screenChanged?: boolean;
  screenDiff?: number;
  focusedRole?: string;
  focusedEditable?: boolean;
  isFullScreen?: boolean;
  clickedPoint?: [number, number];
  hitElement?: HitElementInfo;
}

export interface ClickTextResult extends ExecResult {
  matchedBy?: "ax" | "ocr";
  matchedText?: string;
  nearbyText?: Array<{ text: string; x: number; y: number }>;
}

export interface CanvasCommandResult {
  ok: boolean;
  id?: string;
  kind?: string;
  interactive?: boolean;
  cleared?: boolean;
  removed?: boolean;
  moved?: boolean;
  patched?: boolean;
  matchedCount?: number;
  rawSvg?: string;
  elementSummary?: string[];
  matchedBy?: string;
  matchedText?: string;
  rect?: [number, number, number, number];
  nearbyText?: Array<{ text: string; x: number; y: number }>;
  activeIds?: string[];
  error?: string;
}

export interface CanvasObjectMeta {
  id: string;
  kind: string;
  title?: string;
  label?: string;
  prompt?: string;
  anchor?: string;
  rect?: [number, number, number, number];
}

export interface LiveToolContext {
  mode: () => LiveMode;
  epoch: () => number;
  displayId?: () => string;
  axDelta: AxDeltaEncoder;
  /** AX snapshot seq & frontmost bundle active when the last video frame was sent to the model. */
  lastSentFrameAx?: () => { seq: number; bundle: string } | undefined;
  /** Per-canvas-object monotonic generation counter so slower concurrent SVG syntheses never overwrite newer ones. */
  svgSynthGen?: Map<string, number>;
  guard: LiveActionGuard;
  hub?: SessionHub;
  /** True when Dive has already produced spoken audio/text in the current user turn. */
  hasSpokenInTurn?: () => boolean;
  getActiveSketches?: () => LiveOverlayItem[];
  setSketchOverlay?: (items: LiveOverlayItem[]) => void;
  clearConfirmOverlay?: () => void;
  execActions(actions: LiveAction[], epoch: number, verifyAxMs?: number): Promise<ExecResult>;
  clickText?: (params: {
    text: string;
    near?: [number, number];
    /** Reject matches farther than this from `near` (used when the model gave an explicit point). */
    maxDist?: number;
    button?: "left" | "right";
    clicks?: number;
    verifyAxMs?: number;
  }) => Promise<ClickTextResult>;
  requestRoi(rect: [number, number, number, number]): Promise<boolean | void>;
  peekDisplay?: (display?: string) => Promise<PeekDisplayResult>;
  sendCanvas?: (payload: Record<string, unknown>) => Promise<CanvasCommandResult>;
  listCanvasIds?: () => string[];
  listCanvasObjects?: () => CanvasObjectMeta[];
  checkDuplicateSubmitType?: (text: string) => boolean;
  recordSubmittedType?: (text: string) => void;
  requestEndSession?: (reason: string) => void;
  setOverlay(items: LiveOverlayItem[]): void;
  awaitConfirm(decision: GuardDecision, actionKind: string): Promise<boolean>;
  onActionTranscript(summary: string): void;
  recallMemory?: (query: string, limit?: number) => LiveMemoryRecallHit[];
  recordFact?: (fact: RecordVerifiedFactInput) => void;
  queryWorkspace?: () => Promise<WorkspaceResult>;
  manageWindow?: (action: WindowAction, app?: string, bundleId?: string) => Promise<WindowActionResult>;
  /** App the model last deliberately brought forward (open/focus/click on a control), if still current. */
  focusIntent?: () => { app: string; bundleId?: string } | undefined;
  setFocusIntent?: (intent: { app: string; bundleId?: string } | undefined) => void;
  appMenu?: (
    action: "list" | "trigger",
    query?: string,
    app?: string,
    bundleId?: string,
    repeat?: number,
  ) => Promise<AppMenuResult>;
  browserRunner?: (params: BrowserActionParams) => Promise<BrowserActionResult>;
  systemSkillRunner?: (params: SystemSkillParams) => Promise<SystemSkillResult>;
  webSearchRunner?: (query: string) => Promise<WebSearchResponse>;
  svgGenerator?: LiveSvgGenerator;
  geminiApiKey?: string;
  env?: NodeJS.ProcessEnv;
  installedAppsProvider?: () => string[];
  chromeProfilesProvider?: () => ChromeProfileInfo[];
  shellRunner?: (cmd: string, cwd?: string, timeoutMs?: number) => Promise<{ stdout: string; stderr: string }>;
  writeFileRunner?: (resolvedPath: string, content: string) => Promise<void> | void;
  openRunner?: (args: string[]) => Promise<void>;
}

const clamp01 = (v: unknown, fallback = 0): number => {
  if (typeof v !== "number" || !Number.isFinite(v)) return fallback;
  const norm = v > 1 && v <= 1000 ? v / 1000 : v;
  return Math.min(1, Math.max(0, norm));
};

/**
 * Validates and normalizes a display coordinate: accepts both `[0.0, 1.0]` decimals AND Gemini's
 * native `(1, 1000]` 0..1000 grounding grid (normalizing via `/ 1000`), while rejecting negative
 * or raw screen-pixel values (`> 1000`) so out-of-range inputs never silently clamp into Hot Corners.
 */
function parseNormalizedCoord(raw: unknown): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;
  if (raw < 0 || raw > 1000) return undefined;
  return raw > 1 ? Number((raw / 1000).toFixed(4)) : raw;
}

function parseNormalizedPoint(rawX: unknown, rawY: unknown): [number, number] | undefined {
  const x = parseNormalizedCoord(rawX);
  const y = parseNormalizedCoord(rawY);
  if (x === undefined || y === undefined) return undefined;
  return [x, y];
}

const toFinite = (v: unknown, fallback: number): number =>
  typeof v === "number" && Number.isFinite(v) ? v : fallback;

const toRect = (raw: unknown): [number, number, number, number] => {
  const arr = Array.isArray(raw) ? raw : [];
  return [clamp01(arr[0]), clamp01(arr[1]), clamp01(arr[2], 0.1), clamp01(arr[3], 0.05)];
};

const toPoint = (raw: unknown): [number, number] => {
  const arr = Array.isArray(raw) ? raw : [];
  return [clamp01(arr[0]), clamp01(arr[1])];
};

function smoothCatmullRom(pts: Array<[number, number]>, closed: boolean): Array<[number, number]> {
  if (pts.length < 3) return pts;
  const segments = closed ? pts.length : pts.length - 1;
  const stepsPerSeg = Math.max(2, Math.min(5, Math.floor((MAX_PATH_POINTS - 1) / Math.max(1, segments))));
  const out: Array<[number, number]> = [];
  const get = (i: number): [number, number] => {
    if (closed) return pts[((i % pts.length) + pts.length) % pts.length]!;
    return pts[Math.min(pts.length - 1, Math.max(0, i))]!;
  };
  for (let i = 0; i < segments; i++) {
    const p0 = get(i - 1);
    const p1 = get(i);
    const p2 = get(i + 1);
    const p3 = get(i + 2);
    for (let s = 0; s < stepsPerSeg; s++) {
      const t = s / stepsPerSeg;
      const t2 = t * t;
      const t3 = t2 * t;
      const x =
        0.5 *
        (2 * p1[0] +
          (-p0[0] + p2[0]) * t +
          (2 * p0[0] - 5 * p1[0] + 4 * p2[0] - p3[0]) * t2 +
          (-p0[0] + 3 * p1[0] - 3 * p2[0] + p3[0]) * t3);
      const y =
        0.5 *
        (2 * p1[1] +
          (-p0[1] + p2[1]) * t +
          (2 * p0[1] - 5 * p1[1] + 4 * p2[1] - p3[1]) * t2 +
          (-p0[1] + 3 * p1[1] - 3 * p2[1] + p3[1]) * t3);
      out.push([clamp01(x), clamp01(y)]);
    }
  }
  if (!closed) out.push(pts[pts.length - 1]!);
  return out.slice(0, MAX_PATH_POINTS);
}

export function tessellateSketchStroke(
  stroke: Record<string, unknown>,
  aspectRatio = 1.6,
): { pts: Array<[number, number]>; closed: boolean } | undefined {
  const shape = typeof stroke.shape === "string" ? stroke.shape.trim().toLowerCase() : "";
  const safeAspect = Number.isFinite(aspectRatio) && aspectRatio > 0.3 && aspectRatio < 4 ? aspectRatio : 1.6;

  if (shape === "circle" || shape === "ellipse") {
    const cx = clamp01(stroke.cx, 0.5);
    const cy = clamp01(stroke.cy, 0.5);
    const r = Math.min(0.49, Math.max(0.004, toFinite(stroke.r, 0.08)));
    const rx =
      shape === "circle"
        ? Math.min(0.49, Math.max(0.004, r / safeAspect))
        : Math.min(0.49, Math.max(0.004, toFinite(stroke.rx, r / safeAspect)));
    const ry = shape === "circle" ? r : Math.min(0.49, Math.max(0.004, toFinite(stroke.ry, r)));
    const segments = 32;
    const pts: Array<[number, number]> = [];
    for (let i = 0; i < segments; i++) {
      const theta = (i / segments) * Math.PI * 2;
      pts.push([clamp01(cx + rx * Math.cos(theta)), clamp01(cy + ry * Math.sin(theta))]);
    }
    return { pts, closed: true };
  }

  if (shape === "arc") {
    const cx = clamp01(stroke.cx, 0.5);
    const cy = clamp01(stroke.cy, 0.5);
    const r = Math.min(0.49, Math.max(0.004, toFinite(stroke.r, 0.08)));
    const rx = Math.min(0.49, Math.max(0.004, toFinite(stroke.rx, r / safeAspect)));
    const ry = Math.min(0.49, Math.max(0.004, toFinite(stroke.ry, r)));
    const startDeg = toFinite(stroke.startDeg, 20);
    const endDeg = toFinite(stroke.endDeg, 160);
    const span = Math.abs(endDeg - startDeg);
    const steps = Math.max(8, Math.min(48, Math.ceil(span / 10)));
    const pts: Array<[number, number]> = [];
    for (let i = 0; i <= steps; i++) {
      const deg = startDeg + ((endDeg - startDeg) * i) / steps;
      const rad = (deg * Math.PI) / 180;
      pts.push([clamp01(cx + rx * Math.cos(rad)), clamp01(cy + ry * Math.sin(rad))]);
    }
    return { pts, closed: stroke.closed === true };
  }

  if (shape === "rect") {
    const x = clamp01(stroke.x, 0.35);
    const y = clamp01(stroke.y, 0.35);
    const w = Math.min(1 - x, Math.max(0.005, toFinite(stroke.w, 0.2)));
    const h = Math.min(1 - y, Math.max(0.005, toFinite(stroke.h, 0.15)));
    return {
      pts: [
        [x, y],
        [clamp01(x + w), y],
        [clamp01(x + w), clamp01(y + h)],
        [x, clamp01(y + h)],
      ],
      closed: true,
    };
  }

  if (!Array.isArray(stroke.pts)) return undefined;
  const rawPts: Array<[number, number]> = [];
  for (const pt of stroke.pts.slice(0, MAX_PATH_POINTS)) {
    if (Array.isArray(pt) && pt.length >= 2) rawPts.push(toPoint(pt));
  }
  if (rawPts.length < 2) return undefined;
  const closed = stroke.closed === true;
  const pts = stroke.smooth === true && rawPts.length >= 3 ? smoothCatmullRom(rawPts, closed) : rawPts;
  return { pts, closed };
}

function normalizeModifiers(raw: unknown): Array<"meta" | "ctrl" | "alt" | "shift"> | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: Array<"meta" | "ctrl" | "alt" | "shift"> = [];
  for (const item of raw) {
    const m = String(item ?? "").trim().toLowerCase();
    if (m === "meta" || m === "cmd" || m === "command" || m === "super" || m === "⌘") {
      if (!out.includes("meta")) out.push("meta");
    } else if (m === "ctrl" || m === "control" || m === "⌃") {
      if (!out.includes("ctrl")) out.push("ctrl");
    } else if (m === "alt" || m === "option" || m === "opt" || m === "⌥") {
      if (!out.includes("alt")) out.push("alt");
    } else if (m === "shift" || m === "⇧") {
      if (!out.includes("shift")) out.push("shift");
    }
  }
  return out.length > 0 ? out : undefined;
}

function parseKeySpec(
  rawKey: string,
  rawMods?: unknown,
): { key: string; mods?: Array<"meta" | "ctrl" | "alt" | "shift"> } | undefined {
  const trimmed = rawKey.trim();
  if (!trimmed) return undefined;
  const baseMods = normalizeModifiers(rawMods) ?? [];
  if (trimmed.endsWith("++") && trimmed.length > 2) {
    const tokens = trimmed.slice(0, -2).split("+").map((t) => t.trim()).filter(Boolean);
    const combinedMods = normalizeModifiers([...baseMods, ...tokens]);
    return { key: "+", ...(combinedMods?.length ? { mods: combinedMods } : {}) };
  }
  if (trimmed.includes("+") && trimmed.length > 1) {
    const tokens = trimmed.split("+").map((t) => t.trim()).filter(Boolean);
    const keyPart = tokens.pop();
    if (!keyPart) return undefined;
    const combinedMods = normalizeModifiers([...baseMods, ...tokens]);
    return { key: keyPart, ...(combinedMods?.length ? { mods: combinedMods } : {}) };
  }
  return { key: trimmed, ...(baseMods.length > 0 ? { mods: baseMods } : {}) };
}

/**
 * Normalizes `gui_batch` actions, forgiving common LLM schema drift (`click_xy`, `ax_click`,
 * `type_text`, `press_key`, `hover_xy`, `drag_xy`, `id` -> `axId`, `type`/`action` -> `kind`,
 * JSON-stringified arrays, `modifiers` -> `mods`, and `"cmd+c"` chords).
 */
export function sanitizeActions(raw: unknown, axSeq: number): LiveAction[] {
  let list: unknown = raw;
  if (typeof list === "string") {
    try {
      list = JSON.parse(list);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(list)) return [];
  const out: LiveAction[] = [];
  for (const item of list.slice(0, 6)) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const rawKind = String(obj.kind ?? obj.type ?? obj.action ?? obj.tool ?? obj.name ?? "")
      .trim()
      .toLowerCase();
    const axIdRaw = typeof obj.axId === "string" ? obj.axId : typeof obj.id === "string" ? obj.id : typeof obj.elementId === "string" ? obj.elementId : "";

    if (rawKind === "ax_press" || rawKind === "ax_click" || rawKind === "axpress" || rawKind === "axclick") {
      if (axIdRaw.trim()) {
        out.push({ kind: "ax_press", axId: normalizeAxId(axIdRaw), axSeq: typeof obj.axSeq === "number" ? obj.axSeq : axSeq });
      }
    } else if (rawKind === "ax_set_value" || rawKind === "ax_set" || rawKind === "set_value") {
      const value = typeof obj.value === "string" ? obj.value : typeof obj.text === "string" ? obj.text : undefined;
      if (axIdRaw.trim() && value !== undefined) {
        out.push({ kind: "ax_set_value", axId: normalizeAxId(axIdRaw), axSeq: typeof obj.axSeq === "number" ? obj.axSeq : axSeq, value: value.slice(0, 4000) });
      }
    } else if (rawKind === "ax_show_menu" || rawKind === "ax_menu") {
      if (axIdRaw.trim()) {
        out.push({ kind: "ax_show_menu", axId: normalizeAxId(axIdRaw), axSeq: typeof obj.axSeq === "number" ? obj.axSeq : axSeq });
      }
    } else if (rawKind === "click" || rawKind === "click_xy" || rawKind === "double_click" || rawKind === "right_click") {
      const pt = Array.isArray(obj.point) ? obj.point : Array.isArray(obj.pos) ? obj.pos : undefined;
      const parsed = pt ? parseNormalizedPoint(pt[0], pt[1]) : parseNormalizedPoint(obj.x, obj.y);
      if (!parsed) continue;
      const button = rawKind === "right_click" || obj.button === "right" ? "right" : "left";
      const clicks = rawKind === "double_click" || obj.clicks === 2 ? 2 : 1;
      out.push({ kind: "click", x: parsed[0], y: parsed[1], button, clicks });
    } else if (rawKind === "move" || rawKind === "hover" || rawKind === "hover_xy" || rawKind === "move_xy") {
      const pt = Array.isArray(obj.point) ? obj.point : Array.isArray(obj.pos) ? obj.pos : undefined;
      const parsed = pt ? parseNormalizedPoint(pt[0], pt[1]) : parseNormalizedPoint(obj.x, obj.y);
      if (!parsed) continue;
      out.push({ kind: "move", x: parsed[0], y: parsed[1] });
    } else if (rawKind === "drag" || rawKind === "drag_xy") {
      const from = Array.isArray(obj.from)
        ? parseNormalizedPoint(obj.from[0], obj.from[1])
        : parseNormalizedPoint(obj.fromX ?? obj.x1, obj.fromY ?? obj.y1);
      const to = Array.isArray(obj.to)
        ? parseNormalizedPoint(obj.to[0], obj.to[1])
        : parseNormalizedPoint(obj.toX ?? obj.x2, obj.toY ?? obj.y2);
      const waypoints: Array<[number, number]> = [];
      if (Array.isArray(obj.waypoints)) {
        for (const rawWp of obj.waypoints.slice(0, 12)) {
          if (Array.isArray(rawWp) && rawWp.length === 2) {
            const parsedWp = parseNormalizedPoint(rawWp[0], rawWp[1]);
            if (parsedWp) waypoints.push(parsedWp);
          }
        }
      }
      if (from && to) out.push({ kind: "drag", from, to, ...(waypoints.length > 0 ? { waypoints } : {}) });
    } else if (rawKind === "type" || rawKind === "type_text" || rawKind === "input" || rawKind === "write") {
      const text = typeof obj.text === "string" ? obj.text : typeof obj.value === "string" ? obj.value : "";
      if (text.length > 0) out.push({ kind: "type", text: text.slice(0, 4000) });
    } else if (rawKind === "key" || rawKind === "press_key" || rawKind === "hotkey" || rawKind === "shortcut") {
      const parsed = parseKeySpec(String(obj.key ?? ""), obj.mods ?? obj.modifiers);
      if (parsed) out.push({ kind: "key", ...parsed });
    } else if (rawKind === "scroll" || rawKind === "scroll_xy") {
      out.push(resolveScrollAction(obj));
    } else if (rawKind === "wait" || rawKind === "sleep" || rawKind === "delay") {
      out.push({
        kind: "wait",
        ms: Math.min(1500, Math.max(0, Math.round(Number(obj.ms ?? obj.durationMs ?? obj.duration) || 100))),
      });
    }
  }
  return out;
}

function extractTextFromBlocks(blocks: ContentBlock[] | undefined): string {
  if (!blocks || blocks.length === 0) return "";
  const parts: string[] = [];
  for (const b of blocks) {
    if (b.type === "text" && b.text) parts.push(b.text);
  }
  return parts.join("\n").trim();
}

function summarizeSessionEvents(events: SessionEvent[], limit: number): Array<{ role: string; text: string }> {
  const byId = new Map<string, { role: string; text: string }>();
  const ordered: Array<{ role: string; text: string }> = [];

  const pushOrAppend = (id: string | undefined, role: string, text: string, replace = false) => {
    if (!text.trim()) return;
    if (id && byId.has(id)) {
      const existing = byId.get(id)!;
      existing.text = replace ? text : `${existing.text}${text}`;
      return;
    }
    const entry = { role, text };
    if (id) byId.set(id, entry);
    ordered.push(entry);
  };

  for (const ev of events) {
    const u = ev.update;
    if (u.sessionUpdate === "ls_message") {
      if (u.role === "thought") continue;
      const text = extractTextFromBlocks(u.content);
      pushOrAppend(u.messageId, u.role === "agent" ? "assistant" : u.role, text, !u.append);
    } else if (u.sessionUpdate === "user_message_chunk") {
      if (u.content.type === "text") pushOrAppend(u.messageId, "user", u.content.text);
    } else if (u.sessionUpdate === "agent_message_chunk") {
      if (u.content.type === "text") pushOrAppend(u.messageId, "assistant", u.content.text, u.replace === true);
    } else if (u.sessionUpdate === "tool_call") {
      ordered.push({ role: "tool", text: `${u.title}${u.status ? ` (${u.status})` : ""}` });
    }
  }

  return ordered.slice(-limit).map((item) => ({
    role: item.role,
    text: redactLiveSecret(item.text.trim()).slice(0, 360),
  }));
}

function actionSuccessScheduling(ctx: LiveToolContext): ToolScheduling {
  // Avoid duplicate second replies when Dive already spoke while invoking a NON_BLOCKING action.
  return ctx.hasSpokenInTurn?.() ? "SILENT" : "WHEN_IDLE";
}

function windowActionTranscript(action: WindowAction, app?: string): string {
  const target = app ? ` ${app}` : "";
  switch (action) {
    case "move_here":
      return `移至当前屏${target}`;
    case "focus":
      return `聚焦窗口${target}`;
    case "left":
      return `窗口左半屏${target}`;
    case "right":
      return `窗口右半屏${target}`;
    case "max":
      return `最大化窗口${target}`;
    case "fullscreen":
      return `全屏窗口${target}`;
    case "exit_fullscreen":
      return `退出全屏${target}`;
    case "minimize":
      return `最小化窗口${target}`;
    case "close":
      return `关闭窗口${target}`;
  }
}

const BROWSER_ACTIONS: ReadonlySet<BrowserActionKind> = new Set([
  "list_tabs",
  "switch_tab",
  "read_page",
  "open_url",
  "new_tab",
  "close_other_tabs",
  "back",
  "forward",
  "reload",
  "close_tab",
]);

const SYSTEM_SKILL_ACTIONS: ReadonlySet<SystemSkillAction> = new Set([
  "volume",
  "media",
  "appearance",
  "finder_selection",
  "reveal_in_finder",
  "running_apps",
  "dock_apps",
  "notify",
  "front_window_info",
]);

function parseBrowserParams(args: Record<string, unknown>): BrowserActionParams | { error: string } {
  const rawAction = String(args.action ?? "").trim();
  if (!BROWSER_ACTIONS.has(rawAction as BrowserActionKind)) {
    const hint =
      rawAction === "click_xy" || rawAction === "click" || rawAction === "ax_click"
        ? "; to click inside a web page, call ax_click(text=...) or click_xy directly"
        : "";
    return { error: `invalid browser_action '${rawAction}'${hint}` };
  }
  const action = rawAction as BrowserActionKind;
  const browser = typeof args.browser === "string" ? normalizeBrowserName(args.browser) : undefined;
  return {
    action,
    ...(browser ? { browser } : {}),
    ...(typeof args.match === "string" && args.match.trim() ? { match: args.match.trim() } : {}),
    ...(typeof args.windowIndex === "number" && Number.isFinite(args.windowIndex) ? { windowIndex: Math.round(args.windowIndex) } : {}),
    ...(typeof args.tabIndex === "number" && Number.isFinite(args.tabIndex) ? { tabIndex: Math.round(args.tabIndex) } : {}),
    ...(typeof args.url === "string" && args.url.trim() ? { url: args.url.trim() } : {}),
    ...(typeof args.openBlankFirst === "boolean" ? { openBlankFirst: args.openBlankFirst } : {}),
    ...(typeof args.includeLinks === "boolean" ? { includeLinks: args.includeLinks } : {}),
    ...(typeof args.maxChars === "number" && Number.isFinite(args.maxChars) ? { maxChars: Math.round(args.maxChars) } : {}),
  };
}

function parseSystemSkillParams(args: Record<string, unknown>): SystemSkillParams | { error: string } {
  const action = String(args.action ?? "").trim() as SystemSkillAction;
  if (!SYSTEM_SKILL_ACTIONS.has(action)) {
    return { error: `invalid mac_system action '${action}'` };
  }
  const cmd =
    args.cmd === "play_pause" || args.cmd === "next" || args.cmd === "previous"
      ? (args.cmd as MediaCommand)
      : undefined;
  const mode =
    args.mode === "dark" || args.mode === "light" || args.mode === "toggle"
      ? (args.mode as AppearanceMode)
      : undefined;
  return {
    action,
    ...(typeof args.level === "number" && Number.isFinite(args.level) ? { level: args.level } : {}),
    ...(typeof args.delta === "number" && Number.isFinite(args.delta) ? { delta: args.delta } : {}),
    ...(typeof args.mute === "boolean" ? { mute: args.mute } : {}),
    ...(cmd ? { cmd } : {}),
    ...(mode ? { mode } : {}),
    ...(typeof args.path === "string" && args.path.trim() ? { path: args.path.trim() } : {}),
    ...(typeof args.reveal === "boolean" ? { reveal: args.reveal } : {}),
    ...(typeof args.title === "string" && args.title.trim() ? { title: args.title.trim() } : {}),
    ...(typeof args.message === "string" && args.message.trim() ? { message: args.message.trim() } : {}),
    ...(typeof args.subtitle === "string" && args.subtitle.trim() ? { subtitle: args.subtitle.trim() } : {}),
  };
}

function browserActionTranscript(params: BrowserActionParams): string {
  switch (params.action) {
    case "list_tabs":
      return "列出浏览器标签页";
    case "switch_tab":
      return `切换标签页${params.match ? ` ${params.match.slice(0, 20)}` : ""}`;
    case "read_page":
      return "读取当前网页";
    case "open_url":
      return `浏览器打开 ${params.url?.slice(0, 32) ?? ""}`;
    case "new_tab":
      return "新建标签页";
    case "close_other_tabs":
      return params.openBlankFirst ? "新建空白页并关闭其余标签" : "关闭其他标签页";
    case "back":
      return "网页后退";
    case "forward":
      return "网页前进";
    case "reload":
      return "刷新网页";
    case "close_tab":
      return "关闭标签页";
  }
}

function systemSkillTranscript(params: SystemSkillParams): string {
  switch (params.action) {
    case "volume":
      return params.mute !== undefined ? (params.mute ? "静音" : "取消静音") : "调整音量";
    case "media":
      return params.cmd === "next" ? "下一首" : params.cmd === "previous" ? "上一首" : "播放/暂停";
    case "appearance":
      return params.mode === "dark" ? "切换深色外观" : params.mode === "light" ? "切换浅色外观" : "切换外观";
    case "finder_selection":
      return "读取访达选区";
    case "reveal_in_finder":
      return `访达定位 ${basename(params.path ?? "").slice(0, 24) || "路径"}`;
    case "running_apps":
      return "查询运行中应用";
    case "dock_apps":
      return "查询程序坞应用";
    case "notify":
      return "发送系统通知";
    case "front_window_info":
      return "查询前台窗口";
  }
}

async function launchResolvedApp(
  target: ResolvedMacAppTarget,
  rawName: string,
  runOpen: (argv: string[]) => Promise<void>,
): Promise<{ ok: true; usedArgv: string[] } | { ok: false; error: unknown }> {
  const attempts: string[][] = [];
  const seen = new Set<string>();
  const addAttempt = (argv: string[]) => {
    const key = argv.join("\0");
    if (!seen.has(key)) {
      seen.add(key);
      attempts.push(argv);
    }
  };
  if (target.path) {
    // Keep `-a <bundlePath>` first so LaunchServices opens the exact `.app` bundle AND callers expecting `-a` see it.
    addAttempt(["-a", target.path]);
    addAttempt([target.path]);
  }
  if (target.name) addAttempt(["-a", target.name]);
  if (rawName && rawName !== target.name) addAttempt(["-a", rawName]);

  let lastErr: unknown;
  for (const argv of attempts) {
    try {
      await runOpen(argv);
      return { ok: true, usedArgv: argv };
    } catch (err) {
      lastErr = err;
    }
  }
  return { ok: false, error: lastErr ?? new Error(`Unable to open application '${rawName}'`) };
}

function isTerminalBundle(bundle: string | undefined): string | undefined {
  if (!bundle) return undefined;
  return TERMINAL_BUNDLE_APP_MAP[bundle.trim().toLowerCase()];
}

function resolveScrollAction(obj: Record<string, unknown>): Extract<LiveAction, { kind: "scroll" }> {
  const fromPt = Array.isArray(obj.from) ? parseNormalizedPoint(obj.from[0], obj.from[1]) : undefined;
  const pointPt = Array.isArray(obj.point) ? parseNormalizedPoint(obj.point[0], obj.point[1]) : undefined;
  const nearPt = Array.isArray(obj.near) ? parseNormalizedPoint(obj.near[0], obj.near[1]) : undefined;
  const atPt = Array.isArray(obj.at) ? parseNormalizedPoint(obj.at[0], obj.at[1]) : undefined;
  const xyPt = obj.x !== undefined || obj.y !== undefined ? parseNormalizedPoint(obj.x ?? 0.5, obj.y ?? 0.5) : undefined;
  const pt = xyPt ?? fromPt ?? pointPt ?? nearPt ?? atPt ?? ([0.5, 0.5] as [number, number]);

  const rawAmount = Number(obj.amount ?? obj.pixels ?? obj.distance);
  const amount = Number.isFinite(rawAmount) && Math.abs(rawAmount) > 0 ? Math.min(720, Math.max(80, Math.abs(rawAmount))) : 480;
  const dir = typeof obj.direction === "string" ? obj.direction.trim().toLowerCase() : "";

  let dx = Number(obj.dx ?? obj.deltaX) || 0;
  let dy = Number(obj.dy ?? obj.deltaY) || 0;

  if (dir === "down" || dir === "向下" || dir === "往下" || dir === "下") {
    dx = 0;
    dy = -amount;
  } else if (dir === "up" || dir === "向上" || dir === "往上" || dir === "上") {
    dx = 0;
    dy = amount;
  } else if (dir === "right" || dir === "向右" || dir === "往右" || dir === "右") {
    dx = -amount;
    dy = 0;
  } else if (dir === "left" || dir === "向左" || dir === "往左" || dir === "左") {
    dx = amount;
    dy = 0;
  } else if (dx === 0 && dy === 0 && fromPt && Array.isArray(obj.to)) {
    const toPt = parseNormalizedPoint(obj.to[0], obj.to[1]);
    if (toPt) {
      dx = Math.round((toPt[0] - fromPt[0]) * 900);
      dy = Math.round((toPt[1] - fromPt[1]) * 900);
    }
  }
  return { kind: "scroll", x: pt[0], y: pt[1], dx, dy };
}

function resolveCanvasObjectMatch(
  objects: CanvasObjectMeta[],
  queries: Array<unknown>,
  kindFilter?: "svg",
): CanvasObjectMeta | undefined {
  const pool = kindFilter ? objects.filter((o) => o.kind === kindFilter) : objects;
  if (pool.length === 0) return undefined;
  const cleanQueries = queries
    .filter((q): q is string => typeof q === "string" && q.trim().length > 0)
    .map((q) => q.trim());
  for (const q of cleanQueries) {
    const exactId = pool.find((o) => o.id === q);
    if (exactId) return exactId;
  }
  let best: CanvasObjectMeta | undefined;
  let bestScore = 0;
  for (const q of cleanQueries) {
    const qNorm = q.toLowerCase().replace(/[\s，,。\.！!？?、；;：:]+/g, "");
    if (!qNorm) continue;
    for (const obj of pool) {
      const fields = [obj.title, obj.label, obj.prompt, obj.anchor, obj.id]
        .filter((f): f is string => typeof f === "string" && f.trim().length > 0)
        .map((f) => f.toLowerCase().replace(/[\s，,。\.！!？?、；;：:]+/g, ""));
      let score = 0;
      for (const f of fields) {
        if (f === qNorm) score = Math.max(score, 100);
        else if (f.includes(qNorm) && qNorm.length >= 2) score = Math.max(score, 75 + Math.min(20, qNorm.length));
        else if (qNorm.includes(f) && f.length >= 2) score = Math.max(score, 65 + Math.min(20, f.length));
      }
      // Bonus when query explicitly mentions card/scoreboard/svg semantics.
      if (score === 0) {
        if (/(?:比分|卡片|card|scoreboard|计时|timer|价格|黄金)/i.test(q) && obj.kind !== "svg") score = 20;
        else if (/(?:画|狗|猫|金毛|svg|图案|插画)/i.test(q) && obj.kind === "svg") score = 20;
      }
      if (score > bestScore) {
        bestScore = score;
        best = obj;
      }
    }
  }
  return bestScore >= 20 ? best : undefined;
}

function looksLikeSvgMarkupPatch(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const s = value.trim();
  if (!s) return false;
  return /[<>=#]|(?:fill|stroke|opacity|transform|cx|cy|rx|ry|x1|y1|x2|y2|width|height|d)\s*[:=]/i.test(s);
}

export type CanvasRelativeDirection = "above" | "below" | "left" | "right";

function normalizeRelativeDirection(raw: unknown): CanvasRelativeDirection | undefined {
  if (typeof raw !== "string") return undefined;
  const s = raw.trim().toLowerCase().replace(/[\s_]+/g, "-");
  if (!s) return undefined;
  if (["above", "over", "up", "top", "正上方", "上方", "上面", "上边", "之上", "顶部"].includes(s)) return "above";
  if (["below", "under", "down", "bottom", "正下方", "下方", "下面", "下边", "之下", "底部"].includes(s)) return "below";
  if (["left", "left-of", "leftof", "正左", "正左边", "左边", "左侧", "左面", "之左"].includes(s)) return "left";
  if (["right", "right-of", "rightof", "正右", "正右边", "右边", "右侧", "右面", "之右"].includes(s)) return "right";
  return undefined;
}

/**
 * Pure spatial layout solver for object-relative canvas placement (`above` / `below` / `leftOf` / `rightOf` /
 * `relativeTo` + `relation`). Guarantees strict horizontal alignment for `above`/`below` and strict vertical
 * alignment for `leftOf`/`rightOf`, with clean non-overlapping gaps and screen-edge clamping.
 */
export function resolveRelativeCanvasPlacement(
  args: Record<string, unknown>,
  canvasObjects: CanvasObjectMeta[],
  movingObj: CanvasObjectMeta | undefined,
  isCard: boolean,
): {
  direction: CanvasRelativeDirection;
  refId: string;
  rect: [number, number, number, number];
  x: number;
  y: number;
} | undefined {
  const strOf = (v: unknown): string | undefined =>
    typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;

  let refQuery: string | undefined;
  let direction: CanvasRelativeDirection | undefined;

  const aboveRef = strOf(args.above) ?? strOf(args.above_of);
  const belowRef = strOf(args.below) ?? strOf(args.below_of);
  const leftRef = strOf(args.leftOf) ?? strOf(args.left_of);
  const rightRef = strOf(args.rightOf) ?? strOf(args.right_of);
  const relRef = strOf(args.relativeTo) ?? strOf(args.relative_to);

  if (aboveRef) {
    refQuery = aboveRef;
    direction = "above";
  } else if (leftRef) {
    refQuery = leftRef;
    direction = "left";
  } else if (rightRef) {
    refQuery = rightRef;
    direction = "right";
  } else if (belowRef) {
    refQuery = belowRef;
    // Forgive models that pair `below=<ref>` with `anchor="above"` / `relation="above"` (e.g. Turn #11/#15).
    direction =
      normalizeRelativeDirection(args.relation) ??
      normalizeRelativeDirection(args.anchor) ??
      normalizeRelativeDirection(args.position) ??
      "below";
  } else if (relRef) {
    refQuery = relRef;
    direction =
      normalizeRelativeDirection(args.relation) ??
      normalizeRelativeDirection(args.anchor) ??
      normalizeRelativeDirection(args.position);
  }

  if (!refQuery || !direction) return undefined;
  const refObj = resolveCanvasObjectMatch(canvasObjects, [refQuery]);
  if (!refObj) return undefined;

  const refRect: [number, number, number, number] | undefined =
    refObj.rect ?? (refObj.anchor ? resolveCanvasAnchor(refObj.anchor, refObj.kind === "svg" ? "svg" : "card")?.rect : undefined);
  if (!refRect) return undefined;

  const parseDim = (v: unknown): number | undefined =>
    typeof v === "number" && Number.isFinite(v) && v > 0.03 && v <= 0.9 ? v : undefined;
  const myW = parseDim(args.w) ?? movingObj?.rect?.[2] ?? (isCard ? 0.18 : 0.24);
  const myH = parseDim(args.h) ?? movingObj?.rect?.[3] ?? (isCard ? 0.14 : 0.28);
  const gap = 0.025;
  const round4 = (n: number) => Number(n.toFixed(4));
  const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

  let rx: number;
  let ry: number;
  if (direction === "above") {
    rx = clamp(refRect[0] + (refRect[2] - myW) / 2, 0.02, Math.max(0.02, 0.98 - myW));
    ry = clamp(refRect[1] - myH - gap, 0.03, Math.max(0.03, 0.94 - myH));
  } else if (direction === "below") {
    rx = clamp(refRect[0] + (refRect[2] - myW) / 2, 0.02, Math.max(0.02, 0.98 - myW));
    ry = clamp(refRect[1] + refRect[3] + gap, 0.03, Math.max(0.03, 0.94 - myH));
  } else if (direction === "left") {
    rx = clamp(refRect[0] - myW - gap, 0.02, Math.max(0.02, 0.98 - myW));
    ry = clamp(refRect[1] + (refRect[3] - myH) / 2, 0.03, Math.max(0.03, 0.94 - myH));
  } else {
    rx = clamp(refRect[0] + refRect[2] + gap, 0.02, Math.max(0.02, 0.98 - myW));
    ry = clamp(refRect[1] + (refRect[3] - myH) / 2, 0.03, Math.max(0.03, 0.94 - myH));
  }

  const rect: [number, number, number, number] = [round4(rx), round4(ry), round4(myW), round4(myH)];
  return {
    direction,
    refId: refObj.id,
    rect,
    x: round4(rx + myW / 2),
    y: round4(ry + myH / 2),
  };
}

/** Same app? Compares bundle ids when both sides have one, else localized names. */
function sameApp(
  front: { bundle: string; title: string } | undefined,
  target: { app: string; bundleId?: string } | undefined,
): boolean {
  if (!front || !target) return false;
  if (target.bundleId && front.bundle) return front.bundle.toLowerCase() === target.bundleId.toLowerCase();
  return front.title.trim().toLowerCase() === target.app.trim().toLowerCase();
}

/**
 * Pulls a fresh AX snapshot of the front window through the helper's serial executor (a no-op
 * `wait` with post-AX verification), retrying briefly until `expect` is the front app.
 */
async function observeFrontWindow(
  ctx: LiveToolContext,
  opts: { expect?: { app: string; bundleId?: string }; tries?: number; settleMs?: number } = {},
): Promise<LiveAxSnapshot | undefined> {
  const tries = Math.max(1, opts.tries ?? 1);
  // A plain "who is in front" check needs no settle; after open/focus give the window ~140 ms.
  const settleMs = opts.settleMs ?? (opts.expect ? 140 : 15);
  let latest: LiveAxSnapshot | undefined;
  for (let i = 0; i < tries; i += 1) {
    const res = await ctx.execActions([{ kind: "wait", ms: 1 }], ctx.epoch(), settleMs).catch(() => undefined);
    // Helpers that return no post-action AX (old builds, tests) cannot be polled; stop at once.
    if (!res?.postAx) break;
    ctx.axDelta.encode(res.postAx);
    latest = res.postAx;
    if (!opts.expect || sameApp(res.postAx.frontApp, opts.expect)) return res.postAx;
    if (i + 1 < tries) await new Promise((r) => setTimeout(r, 180));
  }
  return latest ?? ctx.axDelta.latest();
}

/**
 * Brings `target` to the front unless it already is; launches it when asked and it is not
 * running. Keyboard input and text clicks land in the front app, so this is what makes
 * "open X, then type" and "click 7 in Calculator" land in X instead of whatever was in front.
 */
async function ensureFrontApp(
  ctx: LiveToolContext,
  target: { app: string; bundleId?: string; path?: string } | undefined,
  opts: { launchIfNeeded?: boolean } = {},
): Promise<{ ok: boolean; refocused?: string; launched?: boolean; error?: string }> {
  if (!target || !ctx.manageWindow) return { ok: true };
  const current = (await observeFrontWindow(ctx))?.frontApp ?? ctx.axDelta.latest()?.frontApp;
  // Unknown front app (no AX yet): don't shuffle windows on a guess.
  if (!current) return { ok: true };
  if (sameApp(current, target)) return { ok: true };
  const focused = await ctx.manageWindow("focus", target.app, target.bundleId);
  if (focused.ok) {
    const snap = await observeFrontWindow(ctx, { expect: target, tries: 3 });
    return !snap || sameApp(snap.frontApp, target)
      ? { ok: true, refocused: target.app }
      : { ok: false, error: `「${target.app}」没能切到前台` };
  }
  if (!opts.launchIfNeeded) return { ok: false, error: focused.error ?? `「${target.app}」没能切到前台` };
  const runOpen = ctx.openRunner ?? (async (argv: string[]) => { await execFileAsync("/usr/bin/open", argv, { timeout: 5000 }); });
  const launched = await launchResolvedApp({ name: target.app, ...(target.bundleId ? { bundleId: target.bundleId } : {}), ...(target.path ? { path: target.path } : {}) } as ResolvedMacAppTarget, target.app, runOpen);
  if (!launched.ok) return { ok: false, error: `「${target.app}」没有打开，启动也失败了` };
  let win = await ctx.manageWindow("move_here", target.app, target.bundleId);
  for (const waitMs of [320, 600]) {
    if (win.ok || !/no (?:accessible )?window|not running|not found/i.test(win.error ?? "")) break;
    await new Promise((r) => setTimeout(r, waitMs));
    win = await ctx.manageWindow("move_here", target.app, target.bundleId);
  }
  const snap = await observeFrontWindow(ctx, { expect: target, tries: 3 });
  return !snap || sameApp(snap.frontApp, target)
    ? { ok: true, refocused: target.app, launched: true }
    : { ok: false, error: `已启动「${target.app}」，但它没有出现在当前屏幕前台` };
}

function explicitAppTarget(
  args: Record<string, unknown>,
  ctx: LiveToolContext,
): { app: string; bundleId?: string; path?: string } | undefined {
  const raw = typeof args.app === "string" ? args.app.trim() : "";
  if (!raw) return undefined;
  const t = resolveMacAppTarget(raw, ctx.installedAppsProvider?.());
  return { app: t.name || raw, ...(t.bundleId ? { bundleId: t.bundleId } : {}), ...(t.path ? { path: t.path } : {}) };
}

/** `ui` when the front app changed (new context for the model), else small-app readouts. */
function uiFeedback(
  pre: LiveAxSnapshot | undefined,
  post: LiveAxSnapshot | undefined,
): { ui?: UiDigest; readouts?: string[] } {
  if (!post) return {};
  // New app, or a new page/view in the same app (Gmail list -> opened tab): send a fresh map.
  if (uiChangedSubstantially(pre, post)) {
    const ui = buildUiDigest(post);
    return ui ? { ui } : {};
  }
  const readouts = buildUiReadouts(post);
  return readouts ? { readouts } : {};
}

export async function executeLiveTool(
  call: BrainToolCall,
  ctx: LiveToolContext,
): Promise<{ result: Record<string, unknown>; scheduling: ToolScheduling }> {
  // Strip leaked model namespace prefixes (e.g. Gemini 4 Live `thinker:end_session` or `default_api:open_app`)
  // while leaving `call.name` intact on `functionResponse` so the wire name matches what the model emitted.
  let name = call.name.replace(/^(?:thinker|default_api|functions|tools)[:.]/i, "").trim();
  let args: Record<string, unknown> = call.args;
  if (name === "click") {
    const hasText = typeof args.text === "string" && args.text.trim().length > 0;
    const hasAxId = typeof args.axId === "string" && args.axId.trim().length > 0;
    if (hasText || hasAxId) {
      name = "ax_click";
      if (hasAxId) {
        args = { ...args, id: args.axId };
      }
    } else {
      name = "click_xy";
    }
  } else if (name === "window") {
    const act = String(args.action ?? "").trim();
    if (act === "open") {
      name = "open_app";
      args = {
        name: args.app ?? args.name,
        ...(typeof args.profile === "string" && args.profile.trim() ? { profile: args.profile.trim() } : {}),
        moveToCurrentDisplay: true,
      };
    } else {
      name = "manage_window";
    }
  } else if (name === "browser") {
    name = "browser_action";
  } else if (name === "shell") {
    const inferredMode =
      typeof args.mode === "string" && args.mode.trim()
        ? args.mode.trim().toLowerCase()
        : typeof args.path === "string" && typeof args.content === "string"
          ? "write_file"
          : "terminal";
    name = inferredMode === "write_file" ? "write_file" : inferredMode === "background" ? "exec_shell" : "run_in_terminal";
  } else if (name === "inspect") {
    const kind = String(args.kind ?? "workspace").trim().toLowerCase();
    name = kind === "region" ? "inspect_region" : kind === "display" ? "peek_display" : "list_workspace";
  } else if (name === "canvas") {
    name = "desktop_canvas";
    const rawAct = String(args.action ?? "").trim().toLowerCase();
    const hasRect = Array.isArray(args.rect) && args.rect.length === 4;
    const hasText = typeof args.text === "string" && args.text.trim().length > 0;
    const mappedAct =
      rawAct === "annotate_text"
        ? hasText && !hasRect
          ? "highlight_text"
          : "annotate"
        : rawAct === "card"
          ? "upsert_card"
          : rawAct;
    const bodyFromMarkdown =
      mappedAct === "upsert_card" && args.body === undefined && typeof args.markdown === "string" && args.markdown.trim()
        ? args.markdown.trim()
        : undefined;
    args = {
      ...args,
      action: mappedAct,
      ...(bodyFromMarkdown !== undefined ? { body: bodyFromMarkdown } : {}),
    };
  } else if (name === "pointer_action") {
    const kind = String(args.kind ?? "").trim().toLowerCase();
    name = kind === "drag" ? "drag_xy" : kind === "scroll" ? "scroll" : "gui_batch";
  } else if (name === "system") {
    const act = String(args.action ?? "").trim();
    if (act === "clipboard_read") {
      name = "clipboard_get";
    } else if (act === "clipboard_write") {
      name = "clipboard_set";
    } else if (act === "delegate_agent") {
      name = "delegate_coding_agent";
      args = { ...args, prompt: args.prompt ?? args.task };
    } else {
      name = "mac_system";
    }
  } else if (name === "session") {
    const act = String(args.action ?? "").trim();
    if (act === "end") name = "end_session";
    else if (act === "web_search") name = "web_search";
    else name = "recall_context";
  }

  // ── Universal macOS AXMenuBar Capability Discovery & Trigger (`app_menu`) ──
  if (name === "app_menu") {
    const action = String(args.action ?? "list").trim().toLowerCase() === "trigger" ? "trigger" : "list";
    if (action === "trigger" && ctx.mode() !== "copilot") {
      return { result: { ok: false, error: "app_menu trigger requires copilot mode" }, scheduling: "WHEN_IDLE" };
    }
    if (!ctx.appMenu) {
      return { result: { ok: false, error: "app_menu unavailable on this helper" }, scheduling: "WHEN_IDLE" };
    }
    const rawApp = typeof args.app === "string" ? args.app.trim() : "";
    const resolvedTarget = rawApp ? resolveMacAppTarget(rawApp, ctx.installedAppsProvider?.()) : undefined;
    const query = typeof args.query === "string" ? args.query.trim() : "";
    const rawRepeat = Number(args.repeat);
    const repeat = Number.isFinite(rawRepeat) && rawRepeat > 1 ? Math.min(12, Math.max(1, Math.round(rawRepeat))) : 1;
    const res = await ctx.appMenu(action, query || undefined, resolvedTarget?.name, resolvedTarget?.bundleId, repeat);
    if (action === "trigger") {
      ctx.onActionTranscript(
        res.ok
          ? `菜单执行 ${res.matchedPath ?? query}${repeat > 1 ? ` ×${repeat}` : ""}`
          : `菜单执行失败 ${query}`,
      );
    }
    return {
      result: {
        ok: res.ok,
        action: res.action,
        ...(res.app ? { app: res.app } : {}),
        ...(res.items ? { items: res.items } : {}),
        ...(typeof res.totalFound === "number" ? { totalFound: res.totalFound } : {}),
        ...(res.matchedPath ? { matchedPath: res.matchedPath } : {}),
        ...(res.shortcut ? { shortcut: res.shortcut } : {}),
        ...(typeof res.triggeredCount === "number" ? { triggeredCount: res.triggeredCount } : {}),
        ...(res.suggestions?.length ? { suggestions: res.suggestions } : {}),
        ...(typeof res.screenChanged === "boolean" ? { screenChanged: res.screenChanged } : {}),
        ...(typeof res.screenDiff === "number" ? { screenDiff: res.screenDiff } : {}),
        ...(res.focusedRole ? { focusedRole: res.focusedRole } : {}),
        ...(typeof res.focusedEditable === "boolean" ? { focusedEditable: res.focusedEditable } : {}),
        ...(typeof res.isFullScreen === "boolean" ? { isFullScreen: res.isFullScreen } : {}),
        ...(res.error ? { error: res.error } : {}),
      },
      scheduling: action === "trigger" && res.ok ? actionSuccessScheduling(ctx) : "WHEN_IDLE",
    };
  }

  // ── Graceful Session Goodbye (`end_session`) ──
  if (name === "end_session") {
    const reason = typeof args.reason === "string" && args.reason.trim() ? args.reason.trim().slice(0, 48) : "user_goodbye";
    ctx.requestEndSession?.(reason);
    ctx.onActionTranscript("结束 Dive 会话");
    return {
      result: { ok: true, closingAfterReply: true, reason },
      scheduling: actionSuccessScheduling(ctx),
    };
  }

  // ── Overlay Drawing & Stateful Interactive Desktop Canvas (safe in copilot and tutor modes) ──
  if (OVERLAY_TOOLS.has(name)) {
    if (name === "desktop_canvas") {
      const action = String(args.action ?? "").trim().toLowerCase();
      const canvasObjects = ctx.listCanvasObjects?.() ?? [];
      if (action === "list") {
        const activeIds = ctx.listCanvasIds?.() ?? canvasObjects.map((o) => o.id);
        return {
          result: { ok: true, action: "list", activeIds, objects: canvasObjects, count: activeIds.length },
          scheduling: "WHEN_IDLE",
        };
      }
      const valid = ["highlight_text", "upsert_card", "annotate", "svg", "move", "patch_svg", "get_svg", "remove", "clear", "list"];
      if (!valid.includes(action)) {
        return {
          result: { ok: false, error: `invalid desktop_canvas action '${action}'; expected ${valid.join("|")}` },
          scheduling: "WHEN_IDLE",
        };
      }
      if (action === "get_svg") {
        const matched = resolveCanvasObjectMatch(canvasObjects, [args.id, args.target, args.find, args.title, args.label], "svg");
        const id = matched?.id ?? (typeof args.id === "string" && args.id.trim() ? args.id.trim() : undefined);
        if (!ctx.sendCanvas) {
          return { result: { ok: false, error: "desktop_canvas requires updated Mac helper" }, scheduling: "WHEN_IDLE" };
        }
        const res = await ctx.sendCanvas({ action: "get_svg", ...(id ? { id } : {}) });
        ctx.onActionTranscript(`读取矢量图 ${String(res.id ?? id ?? "")}`.trim());
        return {
          result: { ...res, objects: ctx.listCanvasObjects?.() ?? canvasObjects },
          scheduling: "WHEN_IDLE",
        };
      }
      const payload: Record<string, unknown> = { ...args, action };
      if (action === "move" || action === "remove") {
        const rawExplicitId = typeof args.id === "string" ? args.id.trim() : "";
        const hasQuery = [args.id, args.target, args.find, args.title, args.label, args.prompt].some(
          (v) => typeof v === "string" && v.trim().length > 0,
        );
        const matched = resolveCanvasObjectMatch(canvasObjects, [
          args.id,
          args.target,
          args.find,
          args.title,
          args.label,
          args.prompt,
        ]);
        if (matched) {
          payload.id = matched.id;
        } else if (rawExplicitId && canvasObjects.length === 0) {
          // Allow direct ID forwarding in unit tests or when host has no tracked metadata yet.
          payload.id = rawExplicitId;
        } else if (!hasQuery && canvasObjects.length === 1) {
          payload.id = canvasObjects[0]!.id;
        } else if (canvasObjects.length > 0) {
          // NEVER silently move/remove the wrong object (e.g. moving the dog SVG when asked to move a card)!
          return {
            result: {
              ok: false,
              error: `Could not match canvas object for ${action}. Pass an exact id from 'objects'.`,
              objects: canvasObjects,
              hint: "Pick the exact `id` from `objects` (e.g. card_xxx vs svg_xxx) and call canvas again.",
            },
            scheduling: "WHEN_IDLE",
          };
        }
      } else if (action === "patch_svg") {
        const matchedSvg = resolveCanvasObjectMatch(
          canvasObjects,
          [args.id, args.target, args.title, args.label],
          "svg",
        );
        if (matchedSvg) {
          payload.id = matchedSvg.id;
        }
      } else if (action === "upsert_card") {
        const rawCardId = typeof args.id === "string" ? args.id.trim() : "";
        payload.id = rawCardId || `card_${Date.now()}`;
        if (payload.body === undefined && typeof args.markdown === "string" && args.markdown.trim()) {
          payload.body = args.markdown.trim();
        }
      } else if (action === "svg") {
        const rawSvgId = typeof args.id === "string" ? args.id.trim() : "";
        payload.id = rawSvgId || `svg_${Date.now()}`;
      }
      const matchedMoveObj =
        action === "move"
          ? resolveCanvasObjectMatch(canvasObjects, [args.id, args.target, args.find, args.title, args.label, args.prompt])
          : undefined;
      const relativePlacement =
        !args.rect && args.x === undefined && args.y === undefined
          ? resolveRelativeCanvasPlacement(
              args,
              canvasObjects,
              matchedMoveObj,
              action === "upsert_card" || Boolean(matchedMoveObj && matchedMoveObj.kind !== "svg"),
            )
          : undefined;

      const rawAnchor = args.anchor ?? args.position;
      const canonicalAnchor = relativePlacement ? undefined : normalizeCanvasAnchor(rawAnchor);
      const hasRawRect = Array.isArray(args.rect) && args.rect.length === 4;
      const isBogusUnitCoord = (v: unknown): boolean =>
        typeof v === "number" && Number.isFinite(v) && (v < 0 || v > 1);
      const isBogusUnitSize = (v: unknown): boolean =>
        typeof v === "number" && Number.isFinite(v) && (v <= 0 || v > 1);
      const parseUnitSize = (v: unknown): number | undefined =>
        typeof v === "number" && Number.isFinite(v) && v > 0 && v <= 1 ? v : undefined;
      // Fast voice models sometimes mix CSS pixel offsets/sizes (e.g. x=-30, w=200) with a semantic anchor;
      // ignore bogus non-[0,1] geometry whenever a canonical anchor is provided.
      const hasBogusAnchorGeometry =
        isBogusUnitCoord(args.x) ||
        isBogusUnitCoord(args.y) ||
        isBogusUnitSize(args.w) ||
        isBogusUnitSize(args.h) ||
        (hasRawRect &&
          (args.rect as unknown[]).some((v, idx) => (idx >= 2 ? isBogusUnitSize(v) : isBogusUnitCoord(v))));
      const parsedRect = hasRawRect ? toRect(args.rect) : undefined;
      const parsedX = parseNormalizedCoord(args.x);
      const parsedY = parseNormalizedCoord(args.y);
      const parsedW = parseNormalizedCoord(args.w);
      const parsedH = parseNormalizedCoord(args.h);

      if (relativePlacement) {
        delete payload.anchor;
        delete payload.position;
        payload.rect = relativePlacement.rect;
        payload.x = relativePlacement.x;
        payload.y = relativePlacement.y;
      } else if (
        canonicalAnchor &&
        (action === "svg" || action === "move" || action === "patch_svg" || action === "upsert_card" || action === "annotate")
      ) {
        const resolved = resolveCanvasAnchor(canonicalAnchor, action === "upsert_card" ? "card" : "svg")!;
        payload.anchor = canonicalAnchor;
        if (hasBogusAnchorGeometry) {
          delete payload.x;
          delete payload.y;
          delete payload.w;
          delete payload.h;
          delete payload.rect;
        }
        if (action === "upsert_card") {
          payload.x = resolved.x;
          payload.y = resolved.y;
          delete payload.rect;
        } else {
          const explicitW = hasBogusAnchorGeometry
            ? undefined
            : (parseUnitSize(args.w) ?? (hasRawRect ? parseUnitSize((args.rect as unknown[])[2]) : undefined));
          const explicitH = hasBogusAnchorGeometry
            ? undefined
            : (parseUnitSize(args.h) ?? (hasRawRect ? parseUnitSize((args.rect as unknown[])[3]) : undefined));
          payload.rect = snapRectToCanvasAnchor(canonicalAnchor, explicitW, explicitH);
          if (action === "move") {
            // Supply BOTH rect (for SVGs) and normalized center x/y (for floating cards) on move.
            payload.x = resolved.x;
            payload.y = resolved.y;
          } else {
            delete payload.x;
            delete payload.y;
          }
        }
      } else if (parsedRect) {
        payload.rect = parsedRect;
        if (parsedX !== undefined) payload.x = parsedX;
        if (parsedY !== undefined) payload.y = parsedY;
        if (parsedW !== undefined) payload.w = parsedW;
        if (parsedH !== undefined) payload.h = parsedH;
      } else {
        if (parsedX !== undefined) payload.x = parsedX;
        if (parsedY !== undefined) payload.y = parsedY;
        if (parsedW !== undefined) payload.w = parsedW;
        if (parsedH !== undefined) payload.h = parsedH;
        if (
          parsedX !== undefined &&
          parsedY !== undefined &&
          (action === "svg" || action === "annotate" || action === "patch_svg")
        ) {
          payload.rect = [parsedX, parsedY, parsedW ?? 0.25, parsedH ?? 0.25];
        } else if (action === "svg" && !payload.rect) {
          // Default to a centered artwork box instead of accidental full-screen `[0,0,1,1]`.
          payload.rect = [...CANVAS_ANCHOR_LAYOUT.center.rect];
        }
      }
      let synthesizedSvg = false;
      if (action === "svg" || (action === "upsert_card" && args.widget === "sticker")) {
        const rawSvg = typeof args.svg === "string" ? args.svg : "";
        let cleanSvg = sanitizeSvgOverlay(rawSvg);
        if (!cleanSvg) {
          const synthPrompt = extractCanvasSvgPrompt(args, "create");
          if (synthPrompt && (ctx.svgGenerator || ctx.geminiApiKey)) {
            cleanSvg = await synthesizeCanvasSvg(ctx, { mode: "create", prompt: synthPrompt });
            if (cleanSvg) synthesizedSvg = true;
          }
        }
        if (!cleanSvg) {
          return {
            result: {
              ok: false,
              error:
                'SVG 内容无效或被安全过滤，请提供合法的 <svg viewBox="0 0 1000 1000">...</svg> 或提供 prompt 描述由系统自动生成。',
            },
            scheduling: "WHEN_IDLE",
          };
        }
        payload.svg = cleanSvg;
      }
      const runAiSvgPatch = async (
        patchPrompt: string,
      ): Promise<{ ok: true; res: CanvasCommandResult; targetId?: string; superseded?: boolean } | { ok: false; error: string }> => {
        if (!ctx.sendCanvas) {
          return { ok: false, error: "desktop_canvas requires updated Mac helper" };
        }
        const patchId = typeof args.id === "string" && args.id.trim() ? args.id.trim() : undefined;
        const fetched = await ctx.sendCanvas({ action: "get_svg", ...(patchId ? { id: patchId } : {}) });
        if (!fetched.ok || typeof fetched.rawSvg !== "string" || !fetched.rawSvg.trim()) {
          return { ok: false, error: fetched.error ?? "未找到可修改的现有 SVG 图层" };
        }
        const targetId = patchId || (typeof fetched.id === "string" && fetched.id.trim() ? fetched.id.trim() : undefined);
        const genKey = targetId ?? "__default_svg__";
        const myGen = (ctx.svgSynthGen?.get(genKey) ?? 0) + 1;
        ctx.svgSynthGen?.set(genKey, myGen);
        const patchedSvg = await synthesizeCanvasSvg(ctx, {
          mode: "patch",
          prompt: patchPrompt,
          existingSvg: fetched.rawSvg,
        });
        if (ctx.svgSynthGen && ctx.svgSynthGen.get(genKey) !== myGen) {
          return { ok: true, res: { ok: true, id: targetId, patched: false }, targetId, superseded: true };
        }
        if (!patchedSvg) {
          return { ok: false, error: "SVG 局部修改生成失败，请重试或提供明确的 find/replace 参数。" };
        }
        const targetRect = payload.rect ?? fetched.rect;
        const rendered = await ctx.sendCanvas({
          action: "svg",
          ...(targetId ? { id: targetId } : {}),
          ...(targetRect ? { rect: targetRect } : {}),
          ...(payload.anchor ? { anchor: payload.anchor } : {}),
          svg: patchedSvg,
        });
        return { ok: true, res: rendered, targetId };
      };
      if (ctx.sendCanvas) {
        if (action === "patch_svg" && (ctx.svgGenerator || ctx.geminiApiKey)) {
          const hasFind = typeof args.find === "string" && args.find.length > 0;
          const hasReplace = typeof args.replace === "string" && args.replace.length > 0;
          const hasAppend = typeof args.append === "string" && args.append.trim().length > 0;
          const explicitPrompt = typeof args.prompt === "string" && args.prompt.trim() ? args.prompt.trim() : undefined;
          // If the model put natural-language prose into `find`/`replace` (e.g. find="眉毛", replace="自然手绘弯眉")
          // instead of actual SVG XML/attributes, route directly to AI SVG patch synthesis!
          const looksLikeLiteralSvgEdit =
            looksLikeSvgMarkupPatch(args.find) || looksLikeSvgMarkupPatch(args.replace) || looksLikeSvgMarkupPatch(args.append);
          if (explicitPrompt && (!hasFind && !hasReplace && !hasAppend || !looksLikeLiteralSvgEdit)) {
            const aiPatch = await runAiSvgPatch(explicitPrompt);
            if (!aiPatch.ok) {
              return { result: { ok: false, error: aiPatch.error }, scheduling: "WHEN_IDLE" };
            }
            if (aiPatch.superseded) {
              return {
                result: { ok: true, id: aiPatch.targetId, supersededByNewerPatch: true },
                scheduling: "SILENT",
              };
            }
            ctx.onActionTranscript(`微调矢量图 ${String(aiPatch.res.id ?? aiPatch.targetId ?? "")}`.trim());
            const updatedObjs = ctx.listCanvasObjects?.();
            return {
              result: {
                ...aiPatch.res,
                patched: aiPatch.res.ok,
                synthesizedSvg: true,
                ...(updatedObjs ? { objects: updatedObjs } : {}),
              },
              scheduling: aiPatch.res.ok ? actionSuccessScheduling(ctx) : "WHEN_IDLE",
            };
          }
        }
        const res = await ctx.sendCanvas(payload);
        if (action === "patch_svg" && (!res.ok || res.matchedCount === 0) && (ctx.svgGenerator || ctx.geminiApiKey)) {
          const fallbackPrompt = extractCanvasSvgPrompt(args, "patch");
          if (fallbackPrompt) {
            const aiPatch = await runAiSvgPatch(fallbackPrompt);
            if (aiPatch.ok && aiPatch.res.ok) {
              ctx.onActionTranscript(`微调矢量图 ${String(aiPatch.res.id ?? aiPatch.targetId ?? "")}`.trim());
              const updatedObjs = ctx.listCanvasObjects?.();
              return {
                result: {
                  ...aiPatch.res,
                  patched: true,
                  synthesizedSvg: true,
                  ...(updatedObjs ? { objects: updatedObjs } : {}),
                },
                scheduling: actionSuccessScheduling(ctx),
              };
            }
          }
        }
        const label =
          action === "clear"
            ? "清空桌面画布"
            : action === "remove"
              ? `移除画布对象 ${String(res.id ?? args.id ?? "")}`
              : action === "move"
                ? `移动对象 ${String(res.id ?? args.id ?? "")}`
                : action === "patch_svg"
                  ? `微调矢量图 ${String(res.id ?? args.id ?? "")}`
                  : action === "highlight_text"
                    ? res.ok
                      ? `圈出「${String(res.matchedText ?? args.text ?? "").slice(0, 14)}」`
                      : `未找到「${String(args.text ?? "").slice(0, 14)}」`
                    : action === "upsert_card"
                      ? `桌面卡片「${String(args.title ?? args.widget ?? "卡片").slice(0, 14)}」`
                      : action === "annotate"
                        ? "添加桌面标注"
                        : "绘制持久矢量图";
        ctx.onActionTranscript(label);
        const latestObjs = ctx.listCanvasObjects?.();
        return {
          result: {
            ...res,
            ...(synthesizedSvg ? { synthesizedSvg: true } : {}),
            ...(latestObjs ? { objects: latestObjs } : {}),
          },
          scheduling: res.ok ? actionSuccessScheduling(ctx) : "WHEN_IDLE",
        };
      }
      // Fallback when helper doesn't implement `live.canvas`: render SVG directly via legacy overlay.
      if (action === "clear") {
        ctx.setSketchOverlay?.([]);
        ctx.setOverlay([]);
        ctx.onActionTranscript("清空桌面画布");
        return { result: { ok: true, cleared: true }, scheduling: actionSuccessScheduling(ctx) };
      }
      if (action === "svg" && typeof payload.svg === "string") {
        const item: LiveOverlayItem = {
          k: "svg",
          id: typeof args.id === "string" && args.id.trim() ? args.id.trim() : `svg_${Date.now()}`,
          svg: payload.svg,
          ttl: 20_000,
          append: true,
        };
        ctx.setOverlay([item]);
        ctx.onActionTranscript("绘制矢量图");
        return { result: { ok: true, id: item.id, kind: "svg" }, scheduling: actionSuccessScheduling(ctx) };
      }
      return { result: { ok: false, error: "desktop_canvas requires updated Mac helper" }, scheduling: "WHEN_IDLE" };
    }
    if (name === "clear_annotations") {
      ctx.setSketchOverlay?.([]);
      ctx.setOverlay([]);
      ctx.onActionTranscript("清空画布");
      return { result: { ok: true, cleared: true }, scheduling: "SILENT" };
    }
    if (name === "render_svg_overlay") {
      const rawSvg = typeof args.svg === "string" ? args.svg : "";
      if (!rawSvg.trim() || rawSvg.trim().toLowerCase() === "clear") {
        ctx.setSketchOverlay?.([]);
        ctx.setOverlay([]);
        ctx.onActionTranscript("清空画布");
        return { result: { ok: true, cleared: true }, scheduling: actionSuccessScheduling(ctx) };
      }
      const cleanSvg = sanitizeSvgOverlay(rawSvg);
      if (!cleanSvg) {
        return {
          result: {
            ok: false,
            error: "SVG 内容无效或被安全过滤，请提供合法的 <svg viewBox=\"0 0 1000 1000\">...</svg>。",
          },
          scheduling: "WHEN_IDLE",
        };
      }
      const ttl =
        typeof args.ttl === "number" && Number.isFinite(args.ttl)
          ? Math.min(30_000, Math.max(4000, Math.round(args.ttl)))
          : 20_000;
      const append = args.append === true;
      const item: LiveOverlayItem = {
        k: "svg",
        id: `svg_${Date.now()}`,
        svg: cleanSvg,
        ttl,
        ...(append ? { append: true } : {}),
      };
      const nextStored = append && ctx.getActiveSketches
        ? [...ctx.getActiveSketches().filter((it) => it.k === "svg"), item].slice(-8)
        : [item];
      ctx.setSketchOverlay?.(nextStored);
      ctx.setOverlay([item]);
      ctx.onActionTranscript(append ? "续画 SVG 笔迹" : "绘制 SVG 画布");
      return {
        result: {
          ok: true,
          id: item.id,
          bytes: cleanSvg.length,
          layers: nextStored.length,
          animatedStrokeByStroke: true,
          visibleInNextFrame: true,
        },
        scheduling: actionSuccessScheduling(ctx),
      };
    }
    if (name === "draw_sketch") {
      const rawStrokes = Array.isArray(args.strokes) ? args.strokes : [];
      const ttl =
        typeof args.ttl === "number" && Number.isFinite(args.ttl)
          ? Math.min(30_000, Math.max(4000, Math.round(args.ttl)))
          : 20_000;
      const latestDisplay = ctx.axDelta.latest()?.display;
      const aspectRatio =
        latestDisplay && latestDisplay.w > 0 && latestDisplay.h > 0 ? latestDisplay.w / latestDisplay.h : 1.6;
      const nowId = Date.now();
      const newItems: LiveOverlayItem[] = [];

      for (let i = 0; i < Math.min(MAX_SKETCH_STROKES_PER_CALL, rawStrokes.length); i++) {
        const stroke = rawStrokes[i] as Record<string, unknown> | undefined;
        if (!stroke || typeof stroke !== "object") continue;
        const tess = tessellateSketchStroke(stroke, aspectRatio);
        if (!tess || tess.pts.length < 2) continue;
        const resolvedColor = resolveSketchColor(stroke.color, "warn");
        const width =
          typeof stroke.width === "number" && Number.isFinite(stroke.width)
            ? Math.min(12, Math.max(1.5, stroke.width))
            : 3;
        const fill = stroke.fill === true;
        const closed = tess.closed || stroke.closed === true;
        const fillOpacity =
          fill && closed
            ? typeof stroke.fillOpacity === "number" && Number.isFinite(stroke.fillOpacity)
              ? clamp01(stroke.fillOpacity, 0.85)
              : resolvedColor.hex
                ? 0.85
                : undefined
            : undefined;

        newItems.push({
          k: "path",
          id: `p_${nowId}_${i}`,
          pts: tess.pts,
          c: resolvedColor.c,
          ...(resolvedColor.hex ? { hex: resolvedColor.hex } : {}),
          ...(closed ? { closed: true } : {}),
          ...(fill ? { fill: true } : {}),
          ...(fillOpacity !== undefined ? { fillOpacity } : {}),
          w: width,
          ...(typeof stroke.label === "string" && stroke.label.trim()
            ? { label: stroke.label.trim().slice(0, 48) }
            : {}),
          ttl,
        });
      }

      if (newItems.length === 0) {
        return {
          result: {
            ok: false,
            error: "需要至少一条有效矢量路径（提供 pts 坐标数组或 shape: circle/ellipse/arc/rect）",
          },
          scheduling: "WHEN_IDLE",
        };
      }

      const combined =
        args.append === true && ctx.getActiveSketches
          ? [...ctx.getActiveSketches(), ...newItems].slice(-MAX_SKETCH_TOTAL_ITEMS)
          : newItems;
      ctx.setSketchOverlay?.(combined);
      ctx.setOverlay(combined);
      ctx.onActionTranscript(`绘制矢量图 (${combined.length}笔)`);
      return {
        result: {
          ok: true,
          strokes: newItems.length,
          totalStrokes: combined.length,
          visibleInNextFrame: true,
        },
        scheduling: actionSuccessScheduling(ctx),
      };
    }
    if (name === "annotate_box") {
      const item: LiveOverlayItem = {
        k: "box",
        id: typeof args.id === "string" && args.id.trim() ? args.id.trim().slice(0, 40) : `b_${Date.now()}`,
        r: toRect(args.rect),
        c: normalizeOverlayColor(args.color, "accent"),
        ...(typeof args.label === "string" && args.label.trim() ? { label: args.label.trim().slice(0, 80) } : {}),
        ttl: typeof args.ttl === "number" && Number.isFinite(args.ttl) ? Math.min(30_000, Math.max(2500, Math.round(args.ttl))) : 3500,
      };
      ctx.setOverlay([item]);
      return { result: { ok: true }, scheduling: "SILENT" };
    }
    const item: LiveOverlayItem = {
      k: "arrow",
      id: typeof args.id === "string" && args.id.trim() ? args.id.trim().slice(0, 40) : `a_${Date.now()}`,
      from: toPoint(args.from),
      to: toPoint(args.to),
      c: normalizeOverlayColor(args.color, "accent"),
      ...(typeof args.label === "string" && args.label.trim() ? { label: args.label.trim().slice(0, 80) } : {}),
      ttl: typeof args.ttl === "number" && Number.isFinite(args.ttl) ? Math.min(30_000, Math.max(2500, Math.round(args.ttl))) : 3500,
    };
    ctx.setOverlay([item]);
    return { result: { ok: true }, scheduling: "SILENT" };
  }

  // Allow read-only `agent_sessions`, `browser_action`, and `mac_system` queries in tutor mode.
  const isReadOnlyAgentSession =
    name === "agent_sessions" && (args.action === "list" || args.action === "read");
  const parsedBrowser = name === "browser_action" ? parseBrowserParams(args) : undefined;
  const isReadOnlyBrowser =
    parsedBrowser !== undefined && !("error" in parsedBrowser) && isReadOnlyBrowserAction(parsedBrowser);
  const rawSystemAction = name === "mac_system" ? String(args.action ?? "").trim() : "";
  const isClipboardSystemAction = rawSystemAction === "clipboard_read" || rawSystemAction === "clipboard_write";
  const parsedSystem = name === "mac_system" && !isClipboardSystemAction ? parseSystemSkillParams(args) : undefined;
  const isReadOnlySystem =
    rawSystemAction === "clipboard_read" ||
    (parsedSystem !== undefined && !("error" in parsedSystem) && isReadOnlySystemSkill(parsedSystem));

  // Enforce legacy Tutor mode read-only boundary (default mode is unified copilot).
  if (
    ctx.mode() === "tutor" &&
    !READ_ONLY_TOOLS.has(name) &&
    !isReadOnlyAgentSession &&
    !isReadOnlyBrowser &&
    !isReadOnlySystem
  ) {
    return {
      result: { ok: false, error: "当前是只读教学（Tutor）模式，只能标注指引和只读查询，不能执行操作。" },
      scheduling: "WHEN_IDLE",
    };
  }

  // ── L0 Native Browser & macOS System Fast Paths ──
  if (name === "browser_action") {
    if (!parsedBrowser || "error" in parsedBrowser) {
      return { result: { ok: false, error: parsedBrowser?.error ?? "invalid browser_action" }, scheduling: "WHEN_IDLE" };
    }
    const rawBrowserProfile = typeof args.profile === "string" ? args.profile.trim() : "";
    if (
      rawBrowserProfile &&
      (!parsedBrowser.browser || parsedBrowser.browser === "chrome") &&
      (parsedBrowser.action === "open_url" || parsedBrowser.action === "new_tab")
    ) {
      const profiles = ctx.chromeProfilesProvider ? ctx.chromeProfilesProvider() : listChromeProfiles();
      const matched = resolveChromeProfile(rawBrowserProfile, profiles);
      if (!matched) {
        const availableProfiles = profiles.map(formatChromeProfileLabel);
        return {
          result: {
            ok: false,
            error: `未找到名为「${rawBrowserProfile}」的 Chrome 资料。`,
            availableProfiles,
            hint:
              availableProfiles.length > 0
                ? `请从 availableProfiles（${availableProfiles.join("、")}）中选对资料名重试，切勿默认打开其他账号。`
                : "本机未读取到 Chrome 资料列表。",
          },
          scheduling: "WHEN_IDLE",
        };
      }
      const runOpenProfile =
        ctx.openRunner ?? (async (argv: string[]) => { await execFileAsync("/usr/bin/open", argv, { timeout: 5000 }); });
      await runOpenProfile(buildChromeProfileOpenArgv(matched.directory, parsedBrowser.url));
      let onActiveDisplay: boolean | undefined;
      if (args.moveToCurrentDisplay !== false && ctx.manageWindow) {
        if (!ctx.openRunner) await new Promise((r) => setTimeout(r, 220));
        const winRes = await ctx.manageWindow("move_here", "Google Chrome", "com.google.Chrome").catch(() => undefined);
        if (winRes) onActiveDisplay = winRes.onActiveDisplay ?? winRes.ok;
      }
      const label = formatChromeProfileLabel(matched);
      ctx.onActionTranscript(`Chrome(${label}) 打开${parsedBrowser.url ? ` ${parsedBrowser.url.slice(0, 28)}` : "新窗口"}`);
      return {
        result: {
          ok: true,
          action: parsedBrowser.action,
          browser: "chrome",
          profile: label,
          profileDirectory: matched.directory,
          ...(parsedBrowser.url ? { url: parsedBrowser.url } : {}),
          ...(onActiveDisplay !== undefined ? { onActiveDisplay } : {}),
        },
        scheduling: actionSuccessScheduling(ctx),
      };
    }
    const res = ctx.browserRunner
      ? await ctx.browserRunner(parsedBrowser)
      : await executeBrowserAction(parsedBrowser);
    let onActiveDisplay: boolean | undefined;
    const focusActions: ReadonlySet<BrowserActionKind> = new Set([
      "open_url",
      "new_tab",
      "switch_tab",
      "close_other_tabs",
    ]);
    if (
      res.ok &&
      res.browser &&
      focusActions.has(parsedBrowser.action) &&
      args.moveToCurrentDisplay !== false &&
      ctx.manageWindow &&
      !ctx.browserRunner
    ) {
      const meta = BROWSER_APP_META[res.browser];
      const winRes = await ctx.manageWindow("move_here", meta.appName, meta.bundleId).catch(() => undefined);
      if (winRes) onActiveDisplay = winRes.onActiveDisplay ?? winRes.ok;
    }
    ctx.onActionTranscript(res.ok ? browserActionTranscript(parsedBrowser) : `${browserActionTranscript(parsedBrowser)} 失败`);
    if (res.ok && parsedBrowser.action === "open_url" && parsedBrowser.url) {
      try {
        const host = new URL(parsedBrowser.url).hostname.replace(/^www\./, "");
        ctx.recordFact?.({
          kind: "url",
          title: res.title || host || parsedBrowser.url,
          value: parsedBrowser.url,
          aliases: host ? [host] : [],
          source: "verified_action",
        });
      } catch {
        // Ignore malformed host extraction.
      }
    }
    const isRead = isReadOnlyBrowserAction(parsedBrowser);
    // A navigation replaces the whole page; give the model the new page's controls so its next
    // click is by label/exact coordinate instead of a guess at a page it has barely seen.
    let pageUi: UiDigest | undefined;
    if (res.ok && !isRead && res.browser && !ctx.browserRunner) {
      const meta = BROWSER_APP_META[res.browser];
      const snap = await observeFrontWindow(ctx, { expect: { app: meta.appName, bundleId: meta.bundleId }, settleMs: 450 });
      if (snap && sameApp(snap.frontApp, { app: meta.appName, bundleId: meta.bundleId })) pageUi = buildUiDigest(snap);
    }
    return {
      result: {
        ...(res as unknown as Record<string, unknown>),
        ...(onActiveDisplay !== undefined ? { onActiveDisplay } : {}),
        ...(pageUi ? { ui: pageUi } : {}),
      },
      scheduling: isRead || !res.ok ? "WHEN_IDLE" : actionSuccessScheduling(ctx),
    };
  }

  if (name === "mac_system") {
    if (rawSystemAction === "clipboard_read") {
      const { text } = await readClipboard();
      ctx.onActionTranscript("读取剪贴板");
      return {
        result: { ok: true, action: "clipboard_read", text: text.slice(0, 8000) },
        scheduling: "WHEN_IDLE",
      };
    }
    if (rawSystemAction === "clipboard_write") {
      const text = typeof args.text === "string" ? args.text : "";
      if (!text) {
        return { result: { ok: false, action: "clipboard_write", error: "clipboard_write 需要提供非空 text" }, scheduling: "WHEN_IDLE" };
      }
      await writeClipboard(text);
      ctx.onActionTranscript("写入剪贴板");
      return {
        result: { ok: true, action: "clipboard_write", length: text.length },
        scheduling: actionSuccessScheduling(ctx),
      };
    }
    if (!parsedSystem || "error" in parsedSystem) {
      return { result: { ok: false, error: parsedSystem?.error ?? "invalid mac_system" }, scheduling: "WHEN_IDLE" };
    }
    const res = ctx.systemSkillRunner
      ? await ctx.systemSkillRunner(parsedSystem)
      : await executeSystemSkill(parsedSystem);
    ctx.onActionTranscript(res.ok ? systemSkillTranscript(parsedSystem) : `${systemSkillTranscript(parsedSystem)} 失败`);
    const isRead = isReadOnlySystemSkill(parsedSystem);
    return {
      result: res as unknown as Record<string, unknown>,
      scheduling: isRead || !res.ok ? "WHEN_IDLE" : actionSuccessScheduling(ctx),
    };
  }

  // ── L0 Memory, Search, Workspace & Coding Agent Tools ──
  if (name === "recall_context") {
    const query = String(args.query ?? "").trim();
    if (!query) return { result: { ok: false, error: "missing query" }, scheduling: "WHEN_IDLE" };
    const hits = ctx.recallMemory ? ctx.recallMemory(query, 8) : [];
    return {
      result: {
        ok: true,
        query,
        hits: hits.map((h) => ({
          kind: h.kind,
          title: h.title,
          value: h.value,
          aliases: h.aliases,
          ...(h.pinned ? { pinned: true } : {}),
        })),
      },
      scheduling: "WHEN_IDLE",
    };
  }

  if (name === "web_search") {
    const query = String(args.query ?? "").trim();
    if (!query) return { result: { ok: false, error: "missing query" }, scheduling: "WHEN_IDLE" };
    const res = ctx.webSearchRunner
      ? await ctx.webSearchRunner(query)
      : await runProxiedWebSearch(query, { geminiApiKey: ctx.geminiApiKey, env: ctx.env });
    ctx.onActionTranscript(`搜索 "${query.slice(0, 32)}"`);
    // Do NOT persist unverified top-1 search hits into permanent L0 memory — wait until `open_url` verifies a URL.
    return {
      result: {
        ok: res.ok,
        query,
        source: res.source,
        summary: res.summary,
        results: res.results,
        ...(res.error ? { error: res.error } : {}),
      },
      scheduling: "WHEN_IDLE",
    };
  }

  if (name === "list_workspace") {
    const ws = ctx.queryWorkspace
      ? await ctx.queryWorkspace()
      : {
          ok: true,
          frontApp: ctx.axDelta.latest()?.frontApp
            ? {
                bundle: ctx.axDelta.latest()!.frontApp.bundle,
                title: ctx.axDelta.latest()!.frontApp.title,
                pid: ctx.axDelta.latest()!.frontApp.pid,
              }
            : undefined,
          windows: [],
        };
    const sessions = ctx.hub
      ? ctx.hub.listSessions({ limit: 8, includeArchived: false }).sessions.map((s) => ({
          id: s.id,
          agent: s.agent,
          title: s.title || s.preview || "",
          cwd: s.cwd,
          state: s.state,
          pendingPermissions: s.pendingPermissions,
        }))
      : [];
    return {
      result: {
        ok: ws.ok,
        ...(ctx.displayId ? { activeDisplayId: ctx.displayId() } : {}),
        ...(ws.displays?.length ? { displays: ws.displays } : {}),
        ...(ws.frontApp ? { frontApp: ws.frontApp } : {}),
        windows: ws.windows,
        agentSessions: sessions,
        ...(ws.error ? { error: ws.error } : {}),
      },
      scheduling: "WHEN_IDLE",
    };
  }

  if (name === "peek_display") {
    if (!ctx.peekDisplay) {
      return { result: { ok: false, error: "multi-display peek unavailable on this helper" }, scheduling: "WHEN_IDLE" };
    }
    const spec = typeof args.display === "string" && args.display.trim() ? args.display.trim() : "other";
    const res = await ctx.peekDisplay(spec);
    if (res.ok && res.display) {
      ctx.onActionTranscript(`查看 ${res.display.name}`);
    }
    return {
      result: {
        ok: res.ok,
        ...(res.display ? { display: res.display } : {}),
        windows: res.windows,
        ...(typeof res.frameDelivered === "boolean" ? { frameDelivered: res.frameDelivered } : {}),
        ...(res.display && !res.display.active
          ? { note: "Snapshot shown with PEEK banner is for reading only; call manage_window(action='move_here', app) before clicking its UI." }
          : {}),
        ...(res.error ? { error: res.error } : {}),
      },
      scheduling: "WHEN_IDLE",
    };
  }

  if (name === "manage_window") {
    const action = String(args.action ?? "").trim() as WindowAction;
    const valid: WindowAction[] = [
      "focus",
      "move_here",
      "left",
      "right",
      "max",
      "fullscreen",
      "exit_fullscreen",
      "minimize",
      "close",
    ];
    if (!valid.includes(action)) {
      return {
        result: { ok: false, error: `invalid action '${action}'; expected one of ${valid.join("|")}` },
        scheduling: "WHEN_IDLE",
      };
    }
    if (!ctx.manageWindow) {
      return { result: { ok: false, error: "window manager unavailable on this helper" }, scheduling: "WHEN_IDLE" };
    }
    const rawApp = typeof args.app === "string" ? args.app.trim() : "";
    const resolvedTarget = rawApp ? resolveMacAppTarget(rawApp, ctx.installedAppsProvider?.()) : undefined;
    const resolvedApp = resolvedTarget?.name || undefined;
    const res = await ctx.manageWindow(action, resolvedApp, resolvedTarget?.bundleId);
    ctx.onActionTranscript(res.ok ? windowActionTranscript(action, resolvedApp) : `${windowActionTranscript(action, resolvedApp)} 失败`);
    let windowUi: UiDigest | undefined;
    if (res.ok) {
      const bringsForward = action !== "minimize" && action !== "close";
      const intentApp = res.app ?? resolvedApp;
      if (bringsForward && intentApp) {
        ctx.setFocusIntent?.({ app: intentApp, ...(resolvedTarget?.bundleId ? { bundleId: resolvedTarget.bundleId } : {}) });
        const snap = await observeFrontWindow(ctx, {
          expect: { app: intentApp, ...(resolvedTarget?.bundleId ? { bundleId: resolvedTarget.bundleId } : {}) },
          tries: 2,
        });
        windowUi = buildUiDigest(snap);
      } else if (!bringsForward) {
        const intent = ctx.focusIntent?.();
        if (!intentApp || (intent && intent.app.toLowerCase() === intentApp.toLowerCase())) ctx.setFocusIntent?.(undefined);
      }
    }
    return {
      result: {
        ok: res.ok,
        action,
        ...(res.app ?? resolvedApp ? { app: res.app ?? resolvedApp } : {}),
        ...(res.onActiveDisplay !== undefined ? { onActiveDisplay: res.onActiveDisplay } : {}),
        ...(res.movedToDisplay ? { movedToDisplay: res.movedToDisplay } : {}),
        ...(typeof res.isFullScreen === "boolean" ? { isFullScreen: res.isFullScreen } : {}),
        ...(typeof res.screenChanged === "boolean" ? { screenChanged: res.screenChanged } : {}),
        ...(typeof res.screenDiff === "number" ? { screenDiff: res.screenDiff } : {}),
        ...(res.focusedRole ? { focusedRole: res.focusedRole } : {}),
        ...(typeof res.focusedEditable === "boolean" ? { focusedEditable: res.focusedEditable } : {}),
        ...(res.frontApp ? { frontApp: res.frontApp } : {}),
        ...(res.error ? { error: res.error } : {}),
        ...(windowUi ? { ui: windowUi } : {}),
      },
      scheduling: res.ok ? actionSuccessScheduling(ctx) : "WHEN_IDLE",
    };
  }

  if (name === "agent_sessions") {
    if (!ctx.hub) return { result: { ok: false, error: "SessionHub unavailable" }, scheduling: "WHEN_IDLE" };
    const action = String(args.action ?? "list").trim().toLowerCase();
    const limit = Math.min(20, Math.max(1, Math.round(Number(args.limit) || 8)));
    if (action === "list") {
      const { sessions } = ctx.hub.listSessions({ limit, includeArchived: false });
      return {
        result: {
          ok: true,
          sessions: sessions.map((s) => ({
            id: s.id,
            agent: s.agent,
            title: s.title || s.preview || "",
            cwd: s.cwd,
            state: s.state,
            pendingPermissions: s.pendingPermissions,
            updatedAt: s.updatedAt,
          })),
        },
        scheduling: "WHEN_IDLE",
      };
    }
    if (action === "read") {
      let sessionId = typeof args.sessionId === "string" ? args.sessionId.trim() : "";
      let summary = sessionId ? ctx.hub.findSession(sessionId) : undefined;
      if (!summary && !sessionId) {
        summary = ctx.hub.listSessions({ limit: 1, includeArchived: false }).sessions[0];
        sessionId = summary?.id ?? "";
      }
      if (!summary || !sessionId) {
        return { result: { ok: false, error: `找不到会话 ${sessionId || "(empty)"}` }, scheduling: "WHEN_IDLE" };
      }
      const page = summary.lastSeq > 0 ? ctx.hub.history(sessionId, summary.lastSeq + 1) : { events: [], startSeq: 0 };
      const messages = summarizeSessionEvents(page.events, limit);
      return {
        result: {
          ok: true,
          session: {
            id: summary.id,
            agent: summary.agent,
            title: summary.title || summary.preview || "",
            cwd: summary.cwd,
            state: summary.state,
            pendingPermissions: summary.pendingPermissions,
          },
          messages,
        },
        scheduling: "WHEN_IDLE",
      };
    }
    if (action === "steer") {
      const sessionId = typeof args.sessionId === "string" ? args.sessionId.trim() : "";
      const text = typeof args.text === "string" ? args.text.trim() : "";
      if (!sessionId || !text) {
        return { result: { ok: false, error: "steer requires both sessionId and text" }, scheduling: "WHEN_IDLE" };
      }
      const summary = ctx.hub.findSession(sessionId);
      if (!summary) return { result: { ok: false, error: `找不到会话 ${sessionId}` }, scheduling: "WHEN_IDLE" };
      const delivery = await ctx.hub.prompt(
        sessionId,
        `dive_${Date.now()}_${randomBytes(3).toString("hex")}`,
        [{ type: "text", text }],
        "steer",
      );
      ctx.onActionTranscript(`指挥 ${summary.agent}: ${text.slice(0, 36)}`);
      return { result: { ok: true, sessionId, agent: summary.agent, delivery }, scheduling: actionSuccessScheduling(ctx) };
    }
    return { result: { ok: false, error: `unknown agent_sessions action '${action}'` }, scheduling: "WHEN_IDLE" };
  }

  const runOpen = ctx.openRunner ?? (async (argv: string[]) => { await execFileAsync("/usr/bin/open", argv, { timeout: 5000 }); });
  const runShell =
    ctx.shellRunner ??
    (async (command: string, cwd?: string, timeoutMs = SHELL_TIMEOUT_MS) => {
      const { stdout, stderr } = await execFileAsync("/bin/zsh", ["-lc", command], {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 256 * 1024,
        encoding: "utf8",
      });
      return { stdout, stderr };
    });

  // ── L0 Native Tools ──
  if (name === "open_app") {
    const rawName = String(args.name ?? "").trim();
    if (!rawName) return { result: { ok: false, error: "missing app name" }, scheduling: "WHEN_IDLE" };
    const installed = ctx.installedAppsProvider?.();
    const target = resolveMacAppTarget(rawName, installed);
    const resolvedApp = target.name || rawName;
    const rawProfile = typeof args.profile === "string" ? args.profile.trim() : "";
    const isChromeTarget =
      target.bundleId?.toLowerCase() === "com.google.chrome" ||
      /^(?:google\s*chrome|chrome|谷歌(?:浏览器)?)$/i.test(resolvedApp) ||
      /^(?:google\s*chrome|chrome|谷歌(?:浏览器)?)$/i.test(rawName);
    let matchedChromeProfile: ChromeProfileInfo | undefined;
    if (rawProfile && isChromeTarget) {
      const profiles = ctx.chromeProfilesProvider ? ctx.chromeProfilesProvider() : listChromeProfiles();
      matchedChromeProfile = resolveChromeProfile(rawProfile, profiles);
      if (!matchedChromeProfile) {
        const availableProfiles = profiles.map(formatChromeProfileLabel);
        return {
          result: {
            ok: false,
            launched: false,
            requestedName: rawName,
            requestedProfile: rawProfile,
            availableProfiles,
            error: `未找到名为「${rawProfile}」的 Chrome 资料。`,
            hint:
              availableProfiles.length > 0
                ? `请从 availableProfiles（${availableProfiles.join("、")}）中挑选准确的 Chrome 资料名重试 window(action='open', app='Google Chrome', profile=...)。`
                : "本机未找到 Chrome 多资料配置。",
          },
          scheduling: "WHEN_IDLE",
        };
      }
    }

    const launched = matchedChromeProfile
      ? await (async () => {
          try {
            const argv = buildChromeProfileOpenArgv(matchedChromeProfile.directory);
            await runOpen(argv);
            return { ok: true as const, usedArgv: argv };
          } catch (err) {
            return { ok: false as const, error: err };
          }
        })()
      : await launchResolvedApp(target, rawName, runOpen);
    if (!launched.ok) {
      const closestApps = findClosestMacApps(rawName, installed, 6);
      const msg = launched.error instanceof Error ? launched.error.message : String(launched.error);
      return {
        result: {
          ok: false,
          launched: false,
          requestedName: rawName,
          resolvedAttempt: resolvedApp,
          error: redactLiveSecret(msg),
          closestApps,
          hint:
            closestApps.length > 0
              ? `未找到 '${rawName}'，本机最接近的已安装应用：${closestApps.join("、")}。如目标在列表中，请直接用准确名称重试 open_app。`
              : `本机未找到应用 '${rawName}'，请核对应用名称或用 mac_system(action='running_apps') / exec_shell 检查 /Applications。`,
        },
        scheduling: "WHEN_IDLE",
      };
    }

    const shouldMove = args.moveToCurrentDisplay !== false;
    let winRes: WindowActionResult | undefined;
    if (shouldMove && ctx.manageWindow) {
      winRes = await ctx.manageWindow("move_here", resolvedApp, target.bundleId);
      // Newly launched apps (e.g. cold Chrome / Ghostty / Gemini) can take 300-900ms to materialize their first window.
      for (const waitMs of [320, 600]) {
        if (winRes.ok || !/no (?:accessible )?window|not running|not found/i.test(winRes.error ?? "")) break;
        await new Promise((r) => setTimeout(r, waitMs));
        winRes = await ctx.manageWindow("move_here", resolvedApp, target.bundleId);
      }
    }

    ctx.recordFact?.({
      kind: "app",
      title: resolvedApp,
      value: resolvedApp,
      aliases: resolvedApp.toLowerCase() !== rawName.toLowerCase() ? [rawName] : [],
      source: "verified_action",
    });

    const onActive = winRes ? (winRes.onActiveDisplay ?? winRes.ok) : undefined;
    const profileLabel = matchedChromeProfile ? formatChromeProfileLabel(matchedChromeProfile) : undefined;
    const openedTarget = { app: resolvedApp, ...(target.bundleId ? { bundleId: target.bundleId } : {}) };
    ctx.setFocusIntent?.(openedTarget);
    // Hand the model the new window's controls so its next click/typing targets exact labels.
    const openedSnap = await observeFrontWindow(ctx, { expect: openedTarget, tries: 3 });
    const openedUi = openedSnap && sameApp(openedSnap.frontApp, openedTarget) ? buildUiDigest(openedSnap) : undefined;
    ctx.onActionTranscript(
      profileLabel
        ? `打开 ${resolvedApp}（${profileLabel}）`
        : onActive === true
          ? `打开 ${resolvedApp}（当前屏）`
          : `打开 ${resolvedApp}`,
    );
    return {
      result: {
        ok: true,
        launched: true,
        app: resolvedApp,
        ...(profileLabel ? { profile: profileLabel, profileDirectory: matchedChromeProfile!.directory } : {}),
        ...(target.path ? { path: target.path } : {}),
        ...(target.bundleId ? { bundleId: target.bundleId } : {}),
        ...(resolvedApp !== rawName ? { requestedName: rawName } : {}),
        ...(winRes
          ? {
              onActiveDisplay: onActive,
              ...(winRes.movedToDisplay ? { movedToDisplay: winRes.movedToDisplay } : {}),
              ...(winRes.frontApp ? { frontApp: winRes.frontApp } : {}),
              ...(!winRes.ok && winRes.error
                ? {
                    windowWarning: winRes.error,
                    note: `应用「${resolvedApp}」已成功启动，但未能自动将窗口移至当前屏（${winRes.error}）。切勿说“找不到应用”或“未打开”，请如实说明应用已打开。`,
                  }
                : {}),
            }
          : {}),
        ...(openedUi ? { ui: openedUi } : {}),
      },
      scheduling: onActive === false ? "WHEN_IDLE" : actionSuccessScheduling(ctx),
    };
  }
  if (name === "open_url") {
    const url = String(args.url ?? "").trim();
    if (isSafeBrowserInternalUrl(url)) {
      const browserRes = ctx.browserRunner
        ? await ctx.browserRunner({ action: "open_url", url })
        : await executeBrowserAction({ action: "open_url", url });
      ctx.onActionTranscript(browserRes.ok ? `打开浏览器页面 ${url}` : `打开浏览器页面失败`);
      return {
        result: browserRes as unknown as Record<string, unknown>,
        scheduling: browserRes.ok ? actionSuccessScheduling(ctx) : "WHEN_IDLE",
      };
    }
    if (!/^https?:\/\//i.test(url)) return { result: { ok: false, error: "only http/https URLs allowed" }, scheduling: "WHEN_IDLE" };
    await runOpen([url]);
    let onActiveDisplay: boolean | undefined;
    if (args.moveToCurrentDisplay !== false && ctx.manageWindow && (!ctx.openRunner || args.moveToCurrentDisplay === true)) {
      if (!ctx.openRunner) {
        await new Promise((r) => setTimeout(r, 120));
      }
      const winRes = await ctx.manageWindow("move_here").catch(() => undefined);
      if (winRes) onActiveDisplay = winRes.onActiveDisplay ?? winRes.ok;
    }
    try {
      const host = new URL(url).hostname.replace(/^www\./, "");
      ctx.recordFact?.({
        kind: "url",
        title: host || url,
        value: url,
        aliases: host ? [host] : [],
        source: "verified_action",
      });
    } catch {
      // Ignore malformed host extraction.
    }
    ctx.onActionTranscript(`打开网页 ${url}`);
    return {
      result: {
        ok: true,
        url,
        ...(onActiveDisplay !== undefined ? { onActiveDisplay } : {}),
      },
      scheduling: actionSuccessScheduling(ctx),
    };
  }
  if (name === "run_in_terminal") {
    const command = String(args.command ?? "").replace(/[\r\n]+$/g, "").trim();
    if (!command) return { result: { ok: false, error: "empty command" }, scheduling: "WHEN_IDLE" };
    const decision = ctx.guard.evaluateShell(command);
    if (decision.requireConfirm) {
      const allowed = await ctx.awaitConfirm(decision, "run_in_terminal");
      if (!allowed) return { result: { ok: false, abortedReason: "denied_by_user" }, scheduling: "SILENT" };
    }

    const installed = ctx.installedAppsProvider?.();
    const rawApp = typeof args.app === "string" ? args.app.trim() : "";
    const latestFront = ctx.axDelta.latest()?.frontApp;
    const frontTermName = isTerminalBundle(latestFront?.bundle);

    let target: ResolvedMacAppTarget;
    let alreadyFocused = false;

    if (rawApp) {
      target = resolveMacAppTarget(rawApp, installed);
      if (
        frontTermName &&
        (frontTermName.toLowerCase() === target.name.toLowerCase() ||
          (target.bundleId && latestFront?.bundle.toLowerCase() === target.bundleId.toLowerCase()))
      ) {
        alreadyFocused = true;
      }
    } else if (frontTermName) {
      target = {
        name: frontTermName,
        bundleId: latestFront?.bundle,
        matchedBy: "exact",
      };
      alreadyFocused = true;
    } else {
      // Prefer an already-open terminal window (on active display first) before opening default Terminal.
      let openTerm: { app: string; bundle: string } | undefined;
      if (ctx.queryWorkspace) {
        const ws = await ctx.queryWorkspace().catch(() => undefined);
        if (ws?.ok) {
          const termWins = ws.windows.filter((w) => Boolean(isTerminalBundle(w.bundle)) && !w.minimized);
          const onCur = termWins.find((w) => w.onActiveDisplay !== false);
          const chosen = onCur ?? termWins[0];
          if (chosen) {
            openTerm = { app: isTerminalBundle(chosen.bundle) ?? chosen.app, bundle: chosen.bundle };
          }
        }
      }
      target = openTerm
        ? { name: openTerm.app, bundleId: openTerm.bundle, matchedBy: "exact" }
        : resolveMacAppTarget("Terminal", installed);
    }

    let onActiveDisplay: boolean | undefined = alreadyFocused ? true : undefined;
    if (!alreadyFocused) {
      const launched = await launchResolvedApp(target, rawApp || target.name, runOpen);
      if (!launched.ok) {
        const msg = launched.error instanceof Error ? launched.error.message : String(launched.error);
        return {
          result: {
            ok: false,
            app: target.name,
            error: `无法打开终端「${target.name}」：${redactLiveSecret(msg)}`,
            closestApps: findClosestMacApps(rawApp || target.name, installed, 6),
          },
          scheduling: "WHEN_IDLE",
        };
      }
      if (ctx.manageWindow) {
        let winRes = await ctx.manageWindow("move_here", target.name, target.bundleId);
        for (const waitMs of [260, 520]) {
          if (winRes.ok || !/no (?:accessible )?window|not running|not found/i.test(winRes.error ?? "")) break;
          await new Promise((r) => setTimeout(r, waitMs));
          winRes = await ctx.manageWindow("move_here", target.name, target.bundleId);
        }
        onActiveDisplay = winRes.onActiveDisplay ?? winRes.ok;
      }
      if (!ctx.openRunner) {
        // Give macOS focus a brief beat so keystrokes land inside the terminal rather than the previous app.
        await new Promise((r) => setTimeout(r, 160));
      }
    }

    const submit = args.submit !== false;
    const isMultilineOrHeredoc = /[\r\n]/.test(command) || /<<-?\s*['"]?[A-Za-z_][\w-]*['"]?/.test(command);
    let typedCommand = command.slice(0, 4000);
    let tempScriptPath: string | undefined;
    if (isMultilineOrHeredoc) {
      tempScriptPath = `/tmp/linkshell-term-${randomBytes(4).toString("hex")}.sh`;
      const normalizedScript = `#!/bin/sh\n${command.replace(/\r\n/g, "\n")}\n`;
      if (ctx.writeFileRunner) {
        await ctx.writeFileRunner(tempScriptPath, normalizedScript);
      } else {
        writeFileSync(tempScriptPath, normalizedScript, { encoding: "utf8", mode: 0o600 });
      }
      typedCommand = `sh ${tempScriptPath}; rm -f ${tempScriptPath}`;
    }

    const termActions: LiveAction[] = [];
    if (args.clearLineFirst === true) {
      termActions.push({ kind: "key", key: "u", mods: ["ctrl"] });
    }
    termActions.push({ kind: "type", text: typedCommand });
    if (submit) {
      termActions.push({ kind: "key", key: "Return" });
    }

    const startEpoch = ctx.epoch();
    const execRes = await ctx.execActions(termActions, startEpoch, 150);
    if (tempScriptPath && !execRes.ok && execRes.completed === 0 && !ctx.writeFileRunner) {
      try {
        unlinkSync(tempScriptPath);
      } catch {
        // Best-effort cleanup when nothing was typed.
      }
    }
    if (execRes.postAx) {
      ctx.axDelta.encode(execRes.postAx);
    }
    const displayCmd = command.replace(/[\r\n]+/g, " ").slice(0, 48);
    ctx.onActionTranscript(execRes.ok ? `终端执行：${displayCmd}` : `终端执行中断`);
    const abortedByHumanOrPrivacy = execRes.abortedReason === "barge_in" || execRes.abortedReason === "privacy";
    return {
      result: {
        ok: execRes.ok,
        app: target.name,
        command,
        ...(tempScriptPath ? { scriptPath: tempScriptPath, fastTempScript: true } : {}),
        submitted: submit,
        visibleInTerminal: true,
        ...(onActiveDisplay !== undefined ? { onActiveDisplay } : {}),
        ...(execRes.visualChanged !== undefined ? { visualChanged: execRes.visualChanged } : {}),
        ...(execRes.abortedReason ? { abortedReason: execRes.abortedReason } : {}),
        ...(execRes.error ? { error: execRes.error } : {}),
      },
      scheduling: execRes.ok ? actionSuccessScheduling(ctx) : abortedByHumanOrPrivacy ? "SILENT" : "WHEN_IDLE",
    };
  }
  if (name === "clipboard_get") {
    const { text } = await readClipboard();
    return { result: { ok: true, text: text.slice(0, 8000) }, scheduling: "WHEN_IDLE" };
  }
  if (name === "clipboard_set") {
    const text = String(args.text ?? "");
    await writeClipboard(text);
    ctx.onActionTranscript("写入剪贴板");
    return { result: { ok: true }, scheduling: "SILENT" };
  }
  if (name === "read_file") {
    const path = String(args.path ?? "").trim();
    if (!path) return { result: { ok: false, error: "missing file path" }, scheduling: "WHEN_IDLE" };
    const maxBytes = typeof args.maxBytes === "number" ? Math.min(32_000, Math.max(256, args.maxBytes)) : 12_000;
    const res = await readFile({ path, offset: 0, maxBytes });
    const text = "text" in res && typeof res.text === "string" ? res.text : "";
    return { result: { ok: true, path: res.path, text, truncated: res.truncated }, scheduling: "WHEN_IDLE" };
  }
  if (name === "write_file") {
    const rawPath = String(args.path ?? "").trim();
    const content = typeof args.content === "string" ? args.content : "";
    if (!rawPath) return { result: { ok: false, error: "missing file path" }, scheduling: "WHEN_IDLE" };
    const byteLength = Buffer.byteLength(content, "utf8");
    if (byteLength > MAX_WRITE_FILE_BYTES) {
      return {
        result: { ok: false, error: `file exceeds 200 KB limit (${byteLength} bytes)` },
        scheduling: "WHEN_IDLE",
      };
    }
    const check = validateWritePath(rawPath);
    if (!check.ok) {
      return { result: { ok: false, error: check.reason }, scheduling: "WHEN_IDLE" };
    }
    if (ctx.writeFileRunner) {
      await ctx.writeFileRunner(check.resolved, content);
    } else {
      mkdirSync(dirname(check.resolved), { recursive: true });
      writeFileSync(check.resolved, content, "utf8");
    }
    ctx.onActionTranscript(`写入文件 ${basename(check.resolved)}`);
    return {
      result: { ok: true, path: check.resolved, bytes: byteLength },
      scheduling: actionSuccessScheduling(ctx),
    };
  }
  if (name === "exec_shell") {
    const command = String(args.command ?? "").trim();
    if (!command) return { result: { ok: false, error: "empty command" }, scheduling: "WHEN_IDLE" };
    const blockedOsascript = detectBlockedGuiOsascript(command);
    if (blockedOsascript) {
      ctx.onActionTranscript("拦截 GUI osascript，改用原生窗口/菜单工具");
      return {
        result: {
          ok: false,
          abortedReason: "use_native_tool",
          error: blockedOsascript,
          hint: "Use window(action='left'|'right'|'max'|'move_here'|'fullscreen'), app_menu, click, or press_key — zero macOS Automation popups.",
        },
        scheduling: "WHEN_IDLE",
      };
    }
    const decision = ctx.guard.evaluateShell(command);
    if (decision.requireConfirm) {
      const allowed = await ctx.awaitConfirm(decision, "exec_shell");
      if (!allowed) return { result: { ok: false, abortedReason: "denied_by_user" }, scheduling: "SILENT" };
    }
    const timeoutMs =
      typeof args.timeoutMs === "number" && Number.isFinite(args.timeoutMs)
        ? Math.min(MAX_SHELL_TIMEOUT_MS, Math.max(1000, Math.round(args.timeoutMs)))
        : SHELL_TIMEOUT_MS;
    try {
      const { stdout, stderr } = await runShell(command, typeof args.cwd === "string" ? args.cwd : undefined, timeoutMs);
      ctx.onActionTranscript(`运行命令：${command.slice(0, 60)}`);
      return {
        result: { ok: true, stdout: stdout.slice(0, MAX_SHELL_OUTPUT), stderr: stderr.slice(0, 2000) },
        scheduling: "WHEN_IDLE",
      };
    } catch (err) {
      const e = err as { code?: unknown; stdout?: unknown; stderr?: unknown; message?: string };
      const stdout = typeof e?.stdout === "string" ? e.stdout.slice(0, MAX_SHELL_OUTPUT) : "";
      const stderr = typeof e?.stderr === "string" ? e.stderr.slice(0, 2000) : "";
      const msg = redactLiveSecret(e instanceof Error ? e.message : String(err));
      ctx.onActionTranscript(`命令失败：${command.slice(0, 48)}`);
      return {
        result: {
          ok: false,
          ...(typeof e?.code === "number" ? { exitCode: e.code } : {}),
          ...(stdout ? { stdout } : {}),
          ...(stderr ? { stderr } : {}),
          error: msg,
        },
        scheduling: "WHEN_IDLE",
      };
    }
  }
  if (name === "delegate_coding_agent") {
    if (!ctx.hub) return { result: { ok: false, error: "SessionHub unavailable" }, scheduling: "WHEN_IDLE" };
    const agent = String(args.agent ?? "claude").trim().toLowerCase() || "claude";
    const cwd = String(args.cwd ?? "").trim() || process.cwd();
    const prompt = String(args.prompt ?? "").trim();
    if (!prompt) return { result: { ok: false, error: "missing prompt" }, scheduling: "WHEN_IDLE" };
    const session = await ctx.hub.createSession({
      agent,
      cwd,
      prompt: [{ type: "text", text: prompt }],
    });
    ctx.onActionTranscript(`委派给 ${agent}: ${prompt.slice(0, 48)}`);
    return { result: { ok: true, sessionId: session.id, state: session.state }, scheduling: "WHEN_IDLE" };
  }
  if (name === "inspect_region") {
    const rawRect = toRect(args.rect);
    const rect: [number, number, number, number] = [
      rawRect[0],
      rawRect[1],
      Math.min(1 - rawRect[0], Math.max(0.02, rawRect[2])),
      Math.min(1 - rawRect[1], Math.max(0.02, rawRect[3])),
    ];
    const delivered = await ctx.requestRoi(rect);
    // Include interactive AX elements inside (or within 0.04 of) the inspected region so Gemini
    // sees exact labels & centers even for elements beyond the 42-tag full-screen SoM overlay
    // (e.g. Apple Music's AirPlay button or Antigravity's queued-message Delete button).
    const snap = ctx.axDelta.latest();
    const pad = 0.04;
    const regionElements = snap
      ? snap.elements
          .filter((el) => {
            if (el.dis || !isValidAxBounds(el.b) || isSuspiciousEdgeSliver(el)) return false;
            const cx = el.b[0] + el.b[2] * 0.5;
            const cy = el.b[1] + el.b[3] * 0.5;
            return (
              cx >= rect[0] - pad &&
              cx <= rect[0] + rect[2] + pad &&
              cy >= rect[1] - pad &&
              cy <= rect[1] + rect[3] + pad
            );
          })
          .slice(0, 16)
          .map((el) => ({
            id: el.id,
            r: el.r,
            ...(el.t ? { t: el.t } : {}),
            center: axElementCenter(el.b),
          }))
      : [];
    return {
      result: {
        ok: true,
        rect,
        ...(typeof delivered === "boolean" ? { frameDelivered: delivered } : {}),
        ...(regionElements.length > 0 ? { elements: regionElements } : {}),
      },
      scheduling: "WHEN_IDLE",
    };
  }

  // ── L1 Semantic / Vision OCR Text Click & AX Drift-Guarded Element Click ──
  const rawAxId = typeof args.id === "string" ? args.id.trim() : typeof args.axId === "string" ? args.axId.trim() : "";
  const rawTargetTextRaw =
    typeof args.text === "string"
      ? args.text.trim()
      : typeof args.label === "string"
        ? args.label.trim()
        : typeof args.query === "string"
          ? args.query.trim()
          : "";
  // Strip visual UI truncation ellipsis ("电表&智睿源、中心整改.." / "…") so AX & OCR substring matching succeeds.
  const rawTargetText = rawTargetTextRaw.replace(/(?:\.{2,}|…+)$/, "").trim();
  const rawParsedNear = Array.isArray(args.near) ? parseNormalizedPoint(args.near[0], args.near[1]) : undefined;
  const rawExplicitXY = args.x !== undefined && args.y !== undefined ? parseNormalizedPoint(args.x, args.y) : undefined;
  // Auto-correct Gemini's occasional `[y, x]` ordering in `near` when named `x`/`y` prove it was swapped,
  // and ALWAYS propagate explicit `x`/`y` as `near` when `near` was omitted (so `clickText` stays localized!).
  const parsedNear: [number, number] | undefined =
    rawParsedNear &&
    rawExplicitXY &&
    Math.abs(rawParsedNear[0] - rawExplicitXY[1]) <= 0.035 &&
    Math.abs(rawParsedNear[1] - rawExplicitXY[0]) <= 0.035 &&
    Math.abs(rawExplicitXY[0] - rawExplicitXY[1]) >= 0.06
      ? rawExplicitXY
      : rawParsedNear ?? rawExplicitXY;
  const clickButton: "left" | "right" = args.button === "right" ? "right" : "left";
  const clickCount: 1 | 2 = args.clicks === 2 ? 2 : 1;
  const verifyAxMs = typeof args.verifyAxMs === "number" ? args.verifyAxMs : 120;

  const runClickText = async (
    targetText: string,
    near: [number, number] | undefined,
    extra: Record<string, unknown> = {},
  ): Promise<{ result: Record<string, unknown>; scheduling: ToolScheduling }> => {
    if (!ctx.clickText) {
      return {
        result: { ok: false, error: "text click unavailable on this helper; use ax_click(id) or click_xy.", ...extra },
        scheduling: "WHEN_IDLE",
      };
    }
    const textDecision = ctx.guard.evaluateAction(
      { kind: "click", x: near?.[0] ?? 0.5, y: near?.[1] ?? 0.5, button: clickButton, clicks: clickCount },
      { id: "text", r: "btn", t: targetText, b: [0, 0, 0.1, 0.05] },
    );
    if (textDecision.requireConfirm) {
      const allowed = await ctx.awaitConfirm(textDecision, "click");
      if (!allowed) return { result: { ok: false, abortedReason: "denied_by_user" }, scheduling: "SILENT" };
    }
    // With an explicit x/y the model told us WHERE; a same-named control elsewhere (a row's own
    // "删除" instead of the toolbar's) is a different control, so cap the search radius.
    const res = await ctx.clickText({
      text: targetText,
      near,
      ...(rawExplicitXY ? { maxDist: 0.06 } : {}),
      button: clickButton,
      clicks: clickCount,
      verifyAxMs,
    });
    if (res.ok && res.hitElement && UI_INTERACTIVE_ROLES.has(res.hitElement.role)) {
      ctx.setFocusIntent?.({ app: res.hitElement.app, ...(res.hitElement.bundle ? { bundleId: res.hitElement.bundle } : {}) });
    }
    if (res.ok && res.clickedPoint) {
      // Emit only a clean click ripple halo around macOS's real cursor (never a duplicate second arrow pointer!).
      ctx.setOverlay([
        { k: "ripple", id: `r-${Date.now()}`, x: res.clickedPoint[0], y: res.clickedPoint[1], c: "accent", ttl: 650 },
      ]);
    }
    let axDeltaText: string | undefined;
    const preClickTextAx = ctx.axDelta.latest();
    if (res.postAx) {
      const encoded = ctx.axDelta.encode(res.postAx);
      if (!encoded.unchanged) axDeltaText = encoded.text;
    }
    const failUi = res.ok || res.abortedReason === "barge_in" || res.abortedReason === "privacy" ? undefined : buildUiDigest(ctx.axDelta.latest());
    const clickTextUi = res.ok ? uiFeedback(preClickTextAx, res.postAx) : failUi ? { ui: failUi } : {};
    ctx.onActionTranscript(res.ok ? `点击「${(res.matchedText ?? targetText).slice(0, 16)}」` : `未找到「${targetText.slice(0, 14)}」`);
    const abortedByHumanOrPrivacy = res.abortedReason === "barge_in" || res.abortedReason === "privacy";
    const hint = !res.ok && !abortedByHumanOrPrivacy
      ? res.nearbyText?.length
        ? "Target text was not matched; check `nearbyText` exact coordinates or call inspect_region."
        : "Target text was not found on the active display; try inspect_region or a shorter visible keyword."
      : undefined;
    return {
      result: {
        ok: res.ok,
        completed: res.completed,
        epoch: res.epoch,
        ...extra,
        ...(res.matchedBy ? { matchedBy: res.matchedBy } : {}),
        ...(res.matchedText ? { matchedText: res.matchedText } : {}),
        ...(res.clickedPoint ? { clickedPoint: res.clickedPoint } : {}),
        ...(res.hitElement ? { hitElement: res.hitElement } : {}),
        ...(res.visualChanged !== undefined ? { visualChanged: res.visualChanged } : {}),
        ...(res.visualDiff !== undefined ? { visualDiff: Number(res.visualDiff.toFixed(2)) } : {}),
        ...(res.nearbyText?.length ? { nearbyText: res.nearbyText } : {}),
        ...(res.abortedReason ? { abortedReason: res.abortedReason } : {}),
        ...(res.error ? { error: res.error } : {}),
        ...(hint ? { hint } : {}),
        ...(axDeltaText ? { axDelta: axDeltaText } : {}),
        ...clickTextUi,
      },
      scheduling: res.ok ? actionSuccessScheduling(ctx) : abortedByHumanOrPrivacy ? "SILENT" : "WHEN_IDLE",
    };
  };

  // An explicit `app` on click/type_text/press_key means "do this in that app": bring it forward
  // first. Without one, keyboard input follows the app the model last deliberately opened/focused.
  let refocusedApp: string | undefined;
  const explicitTarget =
    name === "ax_click" || name === "click_xy" || name === "type_text" || name === "press_key" || name === "gui_batch"
      ? explicitAppTarget(args, ctx)
      : undefined;
  const isKeyboardTool =
    name === "type_text" ||
    name === "press_key" ||
    (name === "gui_batch" &&
      Array.isArray(args.actions) &&
      (args.actions as unknown[]).some(
        (a) => !!a && typeof a === "object" && ((a as { kind?: unknown }).kind === "type" || (a as { kind?: unknown }).kind === "key"),
      ));
  const inputTarget = explicitTarget ?? (isKeyboardTool ? ctx.focusIntent?.() : undefined);
  if (inputTarget && ctx.mode() === "copilot") {
    const front = await ensureFrontApp(ctx, inputTarget, { launchIfNeeded: Boolean(explicitTarget) });
    refocusedApp = front.refocused;
    if (explicitTarget) {
      if (!front.ok) {
        // Never click/type into some other app when the model named where the action belongs.
        ctx.onActionTranscript(`${explicitTarget.app} 不在前台，未操作`);
        return {
          result: {
            ok: false,
            dispatched: false,
            error: front.error ?? `「${explicitTarget.app}」不在前台`,
            hint: `先 window(action="open", app="${explicitTarget.app}")，确认 ui 里出现它的控件后再操作。`,
          },
          scheduling: "WHEN_IDLE",
        };
      }
      ctx.setFocusIntent?.({ app: explicitTarget.app, ...(explicitTarget.bundleId ? { bundleId: explicitTarget.bundleId } : {}) });
    } else if (!front.ok) {
      // The app we were typing into is gone; stop steering keystrokes toward it.
      ctx.setFocusIntent?.(undefined);
    }
  }

  if (name === "ax_click" && !rawAxId && rawTargetText) {
    const textRes = await runClickText(rawTargetText, parsedNear, refocusedApp ? { refocusedApp } : {});
    if (textRes.result.ok === true || !rawExplicitXY || textRes.result.abortedReason === "barge_in" || textRes.result.abortedReason === "privacy") {
      return textRes;
    }
    // Model supplied explicit `x`/`y` alongside truncated/misread `text` (e.g. WeChat truncated row name):
    // fall through to execute the exact coordinate click cleanly instead of failing!
    name = "click_xy";
    args = { ...args, x: rawExplicitXY[0], y: rawExplicitXY[1] };
  }

  // ── L1 / L2 / L3 GUI Actions ──
  const latestAx = ctx.axDelta.latest();
  const axSeq = latestAx?.seq ?? 0;
  let actions: LiveAction[];
  let guardTargetOverride: LiveAxElement | undefined;
  let snappedTo: string | undefined;

  if (name === "ax_click") {
    let axId = normalizeAxId(rawAxId);
    if (!axId) return { result: { ok: false, error: "ax_click requires either id (e.g. 'e12') or text (e.g. '设置')" }, scheduling: "WHEN_IDLE" };
    const driftLimitFor = (el: LiveAxElement | undefined): number =>
      el && !el.t?.trim() && !el.v?.trim() ? AX_UNLABELED_NEAR_DRIFT_THRESHOLD : AX_NEAR_DRIFT_THRESHOLD;
    let fallbackToExplicitXY: [number, number] | undefined;

    if (latestAx) {
      let currentEl = ctx.axDelta.findElement(axId);
      const validCurrent = Boolean(currentEl && isValidAxBounds(currentEl.b) && !isSuspiciousEdgeSliver(currentEl));

      // Case A: Model supplied BOTH `id` AND `text` — verify `id` still matches `text` (and `near` if given);
      // if drifted or mismatched, route to `clickText(text, near)` — and if `clickText` fails (e.g.
      // Chromium placeholder text "Ask anything..." isn't exposed as AX title) while `id` is still a
      // valid nearby element, fall back cleanly to clicking `id` instead of throwing away a valid anchor!
      if (rawTargetText) {
        const textMatches = Boolean(currentEl && validCurrent && axElementMatchesText(currentEl, rawTargetText));
        const nearMatches = Boolean(!parsedNear || (currentEl && axRectDistance(parsedNear, currentEl.b) <= driftLimitFor(currentEl)));
        if (!textMatches || !nearMatches) {
          if (ctx.clickText) {
            const textRes = await runClickText(rawTargetText, parsedNear, {
              recoveredFromAxDrift: true,
              originalAxId: axId,
            });
            if (textRes.result.ok === true) return textRes;
            // Fallback to valid nearby AX element (e.g. textarea/input whose placeholder text wasn't matched).
            if (!(currentEl && validCurrent && nearMatches)) {
              if (rawExplicitXY && textRes.result.abortedReason !== "barge_in" && textRes.result.abortedReason !== "privacy") {
                fallbackToExplicitXY = rawExplicitXY;
              } else {
                return textRes;
              }
            }
          } else {
            const remapped = ctx.axDelta.findMatchingElement({ text: rawTargetText, near: parsedNear });
            if (remapped) {
              axId = remapped.id;
              currentEl = remapped;
            } else if (!(currentEl && validCurrent && nearMatches)) {
              const nearbyElements = parsedNear ? ctx.axDelta.findNearbyElements(parsedNear) : [];
              return {
                result: {
                  ok: false,
                  abortedReason: "ax_drifted",
                  error: `AX element ${axId} does not match requested text "${rawTargetText}" in latest snapshot #${axSeq}. Refused to click drifted element.`,
                  ...(currentEl ? { driftedElement: { id: currentEl.id, role: currentEl.r, title: currentEl.t, bounds: currentEl.b } } : {}),
                  ...(nearbyElements.length > 0 ? { nearbyElements } : {}),
                  hint: `Use ax_click(text="${rawTargetText}") or pick the updated [eN] from nearbyElements.`,
                },
                scheduling: "WHEN_IDLE",
              };
            }
          }
        }
      } else if (parsedNear) {
        // Case B: Model supplied `id` AND `near` (and possibly explicit `x`/`y` visual coordinates).
        // Verify `id` in the latest snapshot is strictly close to `near` (especially tight 0.025 for
        // unlabeled `other` nodes so Chrome profile cards 340px away NEVER hijack an explicit click!).
        const dist = currentEl && validCurrent ? axRectDistance(parsedNear, currentEl.b) : Infinity;
        if (!validCurrent || dist > driftLimitFor(currentEl)) {
          const hist = ctx.axDelta.findElementInHistory(axId, { near: parsedNear, maxDistance: 0.06 });
          const histTitle = hist?.element.t?.trim();
          const histSameApp = Boolean(hist && (!latestAx.frontApp.bundle || !hist.appBundle || hist.appBundle === latestAx.frontApp.bundle));
          const histIsCompactControl = Boolean(hist && histTitle && histTitle.length <= 24 && hist.element.b[2] <= 0.35);
          if (histSameApp && histIsCompactControl && histTitle) {
            if (ctx.clickText) {
              const recovered = await runClickText(histTitle, parsedNear, {
                recoveredFromAxDrift: true,
                originalAxId: axId,
              });
              if (recovered.result.ok === true) return recovered;
              if (!rawExplicitXY) {
                const nearbyElements = ctx.axDelta.findNearbyElements(parsedNear);
                return {
                  result: {
                    ...recovered.result,
                    abortedReason: "ax_drifted",
                    ...(currentEl ? { driftedElement: { id: currentEl.id, role: currentEl.r, title: currentEl.t, bounds: currentEl.b } } : {}),
                    ...(nearbyElements.length > 0 ? { nearbyElements } : {}),
                    hint: `AX ${axId} drifted away from [${parsedNear[0].toFixed(3)},${parsedNear[1].toFixed(3)}] and fallback text "${histTitle}" did not match. Use ax_click(text=...) or an updated ID from nearbyElements.`,
                  },
                  scheduling: "WHEN_IDLE",
                };
              }
            }
            const remapped = ctx.axDelta.findMatchingElement({
              text: histTitle,
              role: hist?.element.r,
              near: parsedNear,
              maxDistance: 0.08,
            });
            if (remapped) {
              axId = remapped.id;
              currentEl = remapped;
            }
          }
          // Still drifted after history check: if the model supplied EXPLICIT visual `(x, y)` coordinates,
          // honor the exact visual point via `click_xy` instead of teleporting to a stale `axId` or aborting!
          const stillDrifted =
            !currentEl ||
            !isValidAxBounds(currentEl.b) ||
            isSuspiciousEdgeSliver(currentEl) ||
            axRectDistance(parsedNear, currentEl.b) > driftLimitFor(currentEl);
          if (stillDrifted) {
            if (rawExplicitXY) {
              fallbackToExplicitXY = rawExplicitXY;
            } else {
              const nearbyElements = ctx.axDelta.findNearbyElements(parsedNear);
              return {
                result: {
                  ok: false,
                  abortedReason: "ax_drifted",
                  error: currentEl
                    ? `AX element ${axId} drifted away from near=[${parsedNear[0].toFixed(3)},${parsedNear[1].toFixed(3)}] (latest ${axId} is ${currentEl.r}${currentEl.t ? ` "${currentEl.t}"` : ""} at center [${axElementCenter(currentEl.b).join(",")}]). Refused to click off-target element.`
                    : `AX element ${axId} no longer exists in latest snapshot #${axSeq}.`,
                  ...(currentEl ? { driftedElement: { id: currentEl.id, role: currentEl.r, title: currentEl.t, bounds: currentEl.b } } : {}),
                  ...(nearbyElements.length > 0 ? { nearbyElements } : {}),
                  hint: "Call ax_click(text='可见文字', near=[...]) or use an updated [eN] from nearbyElements / newest AX snapshot.",
                },
                scheduling: "WHEN_IDLE",
              };
            }
          }
        }
      } else {
        // Case C: Only `id` supplied (no `text`, no `near`).
        // Guard 1: If the frontmost app changed AFTER the last video frame sent to the model,
        // refuse to click a completely different app's recycled `[eN]` tag (e.g. Chrome e41 -> ChatGPT e41).
        const sentFrameAx = ctx.lastSentFrameAx?.();
        if (
          sentFrameAx?.bundle &&
          latestAx.frontApp.bundle &&
          sentFrameAx.bundle !== latestAx.frontApp.bundle
        ) {
          return {
            result: {
              ok: false,
              abortedReason: "ax_drifted",
              error: `Frontmost app changed (${sentFrameAx.bundle} -> ${latestAx.frontApp.bundle}) since the last frame; refused to click recycled AX tag ${axId}.`,
              hint: "Use click(text='可见文字') or wait for the refreshed frame before clicking by axId.",
            },
            scheduling: "WHEN_IDLE",
          };
        }
        // Guard 2: Catch glaring semantic contradictions between `args.say` and the resolved AX target
        // (e.g. model said "已确认删除" while e42 is actually "取消", or said "聚焦输入框" while e41 is "置顶聊天").
        const sayText = typeof args.say === "string" ? args.say.trim() : "";
        if (currentEl && sayText) {
          const elTitle = (currentEl.t ?? "").trim();
          const elTitleLower = elTitle.toLowerCase();
          const wantsConfirm = /(?:确认|确定|confirm|ok)/i.test(sayText) && !/(?:取消|cancel)/i.test(sayText);
          const isCancelTarget = /^(?:取消|cancel|关闭|close)$/i.test(elTitleLower);
          if (wantsConfirm && isCancelTarget) {
            const confirmMatch =
              ctx.axDelta.findMatchingElement({ text: "确定" }) ??
              ctx.axDelta.findMatchingElement({ text: "确认" }) ??
              ctx.axDelta.findMatchingElement({ text: "OK" });
            if (ctx.clickText) {
              return await runClickText(confirmMatch?.t?.trim() || "确定", undefined, {
                recoveredFromAxMismatch: true,
                originalAxId: axId,
                avoidedElement: elTitle,
              });
            }
            return {
              result: {
                ok: false,
                abortedReason: "ax_mismatch",
                error: `Refused to click ${axId} ("${elTitle}") when intent was confirm ("${sayText}").`,
                ...(confirmMatch ? { suggestedElement: { id: confirmMatch.id, role: confirmMatch.r, title: confirmMatch.t, center: axElementCenter(confirmMatch.b) } } : {}),
                hint: `Use click(text="确定") instead of raw axId.`,
              },
              scheduling: "WHEN_IDLE",
            };
          }
          const wantsInput = /(?:输入框|对话栏|文本框|聚焦输入|input|composer)/i.test(sayText);
          const isEditableRole = currentEl.r === "input" || currentEl.r === "textarea" || currentEl.r === "search" || currentEl.r === "combo";
          if (wantsInput && !isEditableRole) {
            const inputCandidates = latestAx.elements
              .filter(
                (el) =>
                  (el.r === "textarea" || el.r === "input" || el.r === "search" || el.r === "combo") &&
                  isValidAxBounds(el.b) &&
                  !isSuspiciousEdgeSliver(el),
              )
              .slice(0, 4)
              .map((el) => ({ id: el.id, role: el.r, title: el.t, center: axElementCenter(el.b) }));
            return {
              result: {
                ok: false,
                abortedReason: "ax_mismatch",
                error: `Refused to click ${axId} (${currentEl.r}${elTitle ? ` "${elTitle}"` : ""}) because it is not an input box.`,
                ...(inputCandidates.length > 0 ? { inputCandidates } : {}),
                hint: inputCandidates.length > 0
                  ? `Click one of inputCandidates (e.g. click(axId="${inputCandidates[0]!.id}", near=${JSON.stringify(inputCandidates[0]!.center)})) or call type_text directly.`
                  : "Click the visible input box directly using inspect(kind='region') or click_xy, then call type_text.",
              },
              scheduling: "WHEN_IDLE",
            };
          }
        }
        // Guard 3: Collapsed/off-screen/edge-sliver targets & transparent history remap.
        if (currentEl && !validCurrent) {
          return {
            result: {
              ok: false,
              abortedReason: "ax_drifted",
              error: `AX element ${axId} has invalid or off-screen edge bounds [${currentEl.b.map((v) => v.toFixed(3)).join(",")}]. Refused to click off-target element.`,
              driftedElement: { id: currentEl.id, role: currentEl.r, title: currentEl.t, bounds: currentEl.b },
              hint: "Use ax_click(text='可见文字', near=[x,y]) or call inspect_region instead of clicking an off-screen/edge AX tag.",
            },
            scheduling: "WHEN_IDLE",
          };
        }
        if (!currentEl) {
          const hist = ctx.axDelta.findElementInHistory(axId, { excludeLatest: true });
          const histTitle = hist?.element.t?.trim();
          if (hist && histTitle) {
            const remapped = ctx.axDelta.findMatchingElement({
              text: histTitle,
              role: hist.element.r,
              near: axElementCenter(hist.element.b),
              maxDistance: 0.08,
            });
            if (remapped) {
              axId = remapped.id;
              currentEl = remapped;
            }
          }
        }
      }

      // Honor explicit visual `(x, y)` fallback when guessed/drifted `axId` failed validation,
      // or right-click / double-click when clicking a resolved AX element by ID.
      if (fallbackToExplicitXY) {
        actions = [{ kind: "click", x: fallbackToExplicitXY[0], y: fallbackToExplicitXY[1], button: clickButton, clicks: clickCount }];
      } else if ((clickButton === "right" || clickCount === 2) && currentEl && isValidAxBounds(currentEl.b)) {
        const center = axElementCenter(currentEl.b);
        guardTargetOverride = currentEl;
        actions = [{ kind: "click", x: center[0], y: center[1], button: clickButton, clicks: clickCount }];
      } else {
        actions = [{ kind: "ax_press", axId, axSeq }];
      }
    } else {
      actions = [{ kind: "ax_press", axId, axSeq }];
    }
  } else if (name === "ax_set_value") {
    const axId = normalizeAxId(String(args.id ?? args.axId ?? ""));
    if (!axId) return { result: { ok: false, error: "missing AX element id" }, scheduling: "WHEN_IDLE" };
    actions = [{ kind: "ax_set_value", axId, axSeq, value: String(args.value ?? "") }];
  } else if (name === "click_xy") {
    const pt = parseNormalizedPoint(args.x, args.y);
    if (!pt) {
      return {
        result: {
          ok: false,
          error: `click_xy coordinates must be normalized decimals in [0.0, 1.0] (got x=${String(args.x)}, y=${String(args.y)}). Read the 0.1-0.9 edge ruler and retry.`,
        },
        scheduling: "WHEN_IDLE",
      };
    }
    const snap = snapToNearbyControl(latestAx, pt);
    if (snap) snappedTo = snap.label;
    const target = snap?.point ?? pt;
    actions = [{ kind: "click", x: target[0], y: target[1], button: args.button === "right" ? "right" : "left", clicks: args.clicks === 2 ? 2 : 1 }];
  } else if (name === "drag_xy") {
    const from = Array.isArray(args.from)
      ? parseNormalizedPoint(args.from[0], args.from[1])
      : parseNormalizedPoint(args.fromX ?? args.x1, args.fromY ?? args.y1);
    const to = Array.isArray(args.to)
      ? parseNormalizedPoint(args.to[0], args.to[1])
      : parseNormalizedPoint(args.toX ?? args.x2, args.toY ?? args.y2);
    if (!from || !to) {
      return {
        result: {
          ok: false,
          error: "drag_xy requires normalized [0.0, 1.0] coordinates for from:[x1,y1] and to:[x2,y2].",
        },
        scheduling: "WHEN_IDLE",
      };
    }
    const waypoints: Array<[number, number]> = [];
    if (Array.isArray(args.waypoints)) {
      for (const rawWp of args.waypoints.slice(0, 12)) {
        if (Array.isArray(rawWp) && rawWp.length === 2) {
          const parsedWp = parseNormalizedPoint(rawWp[0], rawWp[1]);
          if (parsedWp) waypoints.push(parsedWp);
        }
      }
    }
    actions = [{ kind: "drag", from, to, ...(waypoints.length > 0 ? { waypoints } : {}) }];
  } else if (name === "hover_xy") {
    const pt = parseNormalizedPoint(args.x, args.y);
    if (!pt) {
      return {
        result: {
          ok: false,
          error: `hover_xy coordinates must be normalized decimals in [0.0, 1.0] (got x=${String(args.x)}, y=${String(args.y)}).`,
        },
        scheduling: "WHEN_IDLE",
      };
    }
    actions = [{ kind: "move", x: pt[0], y: pt[1] }];
  } else if (name === "type_text") {
    const text = String(args.text ?? "").slice(0, 4000);
    if (!text) return { result: { ok: false, error: "empty text" }, scheduling: "WHEN_IDLE" };
    // Prevent duplicate submit when a WHEN_IDLE follow-up turn re-emits type_text(submit=true)
    // right after the same user request already submitted cleanly (live-c0d8e2315020 Turn #21 -> #22).
    if (args.submit === true && ctx.checkDuplicateSubmitType?.(text)) {
      return {
        result: {
          ok: true,
          alreadySubmitted: true,
          hint: "Text was already typed and submitted for this user request. Do NOT call type_text again; briefly confirm.",
        },
        scheduling: actionSuccessScheduling(ctx),
      };
    }
    const typingSteps: LiveAction[] =
      args.submit === true ? [{ kind: "type", text }, { kind: "key", key: "Return" }] : [{ kind: "type", text }];
    // Auto-focus guard for non-terminal GUI apps (e.g. Antigravity, Codex, ChatGPT, WeChat, Feishu):
    // when no editable control is currently focused in the latest AX tree, focus the primary visible
    // textarea/composer input before pasting so dictated text never vanishes into an unfocused window.
    const frontBundle = latestAx?.frontApp.bundle ?? "";
    const isTerminalFront = Boolean(isTerminalBundle(frontBundle));
    if (latestAx && !isTerminalFront) {
      const editableRoles = new Set(["textarea", "input", "search", "combo"]);
      const hasFocusedEditable = latestAx.elements.some((el) => el.f === true && editableRoles.has(el.r));
      if (!hasFocusedEditable) {
        const candidates = latestAx.elements.filter(
          (el) =>
            !el.dis &&
            (el.r === "textarea" || el.r === "input") &&
            isValidAxBounds(el.b) &&
            !isSuspiciousEdgeSliver(el) &&
            el.b[2] >= 0.08 &&
            el.b[3] >= 0.018,
        );
        if (candidates.length > 0) {
          // Prefer multi-line chat composers (`textarea`) and lower-half prompt inputs over top search bars.
          const ranked = [...candidates].sort((a, b) => {
            const score = (el: LiveAxElement): number => {
              const titleLower = (el.t ?? "").toLowerCase();
              const isSearch = /(?:search|搜索|查找|地址|url)/.test(titleLower);
              const cy = el.b[1] + el.b[3] / 2;
              return (
                (el.r === "textarea" ? 40 : 15) +
                (cy >= 0.45 ? 25 : 0) +
                (isSearch ? -35 : 0) +
                Math.min(20, el.b[2] * 30)
              );
            };
            return score(b) - score(a);
          });
          const best = ranked[0]!;
          const center = axElementCenter(best.b);
          actions = [
            { kind: "click", x: center[0], y: center[1], button: "left", clicks: 1 },
            { kind: "wait", ms: 60 },
            ...typingSteps,
          ];
        } else {
          actions = typingSteps;
        }
      } else {
        actions = typingSteps;
      }
    } else {
      actions = typingSteps;
    }
  } else if (name === "press_key") {
    const parsed = parseKeySpec(String(args.key ?? ""), args.mods ?? args.modifiers);
    if (!parsed) return { result: { ok: false, error: "missing key name" }, scheduling: "WHEN_IDLE" };
    const rawRepeat = Number(args.repeat);
    const repeat = Number.isFinite(rawRepeat) && rawRepeat > 1 ? Math.min(12, Math.max(1, Math.round(rawRepeat))) : 1;
    actions = Array.from({ length: repeat }, () => ({ kind: "key" as const, ...parsed }));
  } else if (name === "scroll") {
    actions = [resolveScrollAction(args)];
  } else if (name === "gui_batch") {
    actions = sanitizeActions(args.actions, axSeq);
    if (actions.length === 0) {
      return {
        result: {
          ok: false,
          error:
            "no valid actions in gui_batch; expected array of {kind:'click'|'ax_press'|'ax_set_value'|'type'|'key'|'scroll'|'move'|'drag'|'wait', ...}",
        },
        scheduling: "WHEN_IDLE",
      };
    }
  } else {
    return { result: { ok: false, error: `unknown tool: ${name}` }, scheduling: "WHEN_IDLE" };
  }

  if (actions.length === 0) return { result: { ok: false, error: "no valid actions" }, scheduling: "WHEN_IDLE" };

  // Unbypassable local high-risk confirmation gate for every action in the batch.
  for (const action of actions) {
    const element =
      "axId" in action
        ? ctx.axDelta.findElement(action.axId)
        : action.kind === "click"
          ? (guardTargetOverride ?? ctx.axDelta.findElementAtPoint(action.x, action.y))
          : undefined;
    const decision = ctx.guard.evaluateAction(action, element);
    if (decision.requireConfirm) {
      if (decision.targetRect) {
        ctx.setOverlay([{ k: "box", id: "confirm", r: decision.targetRect, c: "danger", label: decision.reason, ttl: 30_000 }]);
      }
      const allowed = await ctx.awaitConfirm(decision, action.kind);
      if (ctx.clearConfirmOverlay) ctx.clearConfirmOverlay();
      else ctx.setOverlay([]);
      if (!allowed) {
        return { result: { ok: false, abortedReason: "denied_by_user" }, scheduling: "SILENT" };
      }
    }
  }

  // Never paint a duplicate fake pointer arrow over macOS's real mouse cursor; emit only a clean
  // aurora click ripple halo AFTER `execActions` returns (zero double-cursor clutter & clean visualDiff).
  const firstAction = actions[0]!;
  const targetElement = "axId" in firstAction ? ctx.axDelta.findElement(firstAction.axId) : guardTargetOverride;
  const targetCenter: [number, number] | undefined = targetElement
    ? [
        Number(clamp01(targetElement.b[0] + targetElement.b[2] / 2).toFixed(4)),
        Number(clamp01(targetElement.b[1] + targetElement.b[3] / 2).toFixed(4)),
      ]
    : undefined;

  const startEpoch = ctx.epoch();
  let execRes = await ctx.execActions(actions, startEpoch, verifyAxMs);
  let usedCoordinateFallback = false;

  // Automatic text-click fallback when `ax_press` returns `ax_stale` (e.g. button moved 56pt after
  // collapse/expand) and the caller supplied `text` — finds the button at its new position immediately!
  if (
    !execRes.ok &&
    execRes.abortedReason === "ax_stale" &&
    firstAction.kind === "ax_press" &&
    rawTargetText &&
    ctx.clickText &&
    ctx.epoch() === startEpoch &&
    actions.length === 1
  ) {
    return await runClickText(rawTargetText, parsedNear, {
      recoveredFromAxStale: true,
      originalAxId: firstAction.axId,
    });
  }

  // Automatic center-click fallback when AXPress / AXSetValue fails with a non-stale, non-barge-in error
  // (common on Electron/Chrome/custom macOS views) so single clicks land reliably on the first try.
  if (
    !execRes.ok &&
    execRes.abortedReason === "error" &&
    targetCenter &&
    ctx.epoch() === startEpoch &&
    actions.length === 1
  ) {
    if (firstAction.kind === "ax_press") {
      usedCoordinateFallback = true;
      execRes = await ctx.execActions(
        [{ kind: "click", x: targetCenter[0], y: targetCenter[1], button: "left", clicks: 1 }],
        startEpoch,
        verifyAxMs,
      );
    } else if (firstAction.kind === "ax_set_value" && firstAction.value.length > 0) {
      usedCoordinateFallback = true;
      execRes = await ctx.execActions(
        [
          { kind: "click", x: targetCenter[0], y: targetCenter[1], button: "left", clicks: 1 },
          { kind: "key", key: "a", mods: ["meta"] },
          { kind: "type", text: firstAction.value.slice(0, 4000) },
        ],
        startEpoch,
        verifyAxMs,
      );
    }
  }

  // Record successful submit-type so an immediately following WHEN_IDLE continuation never double-submits.
  if (execRes.ok && name === "type_text" && args.submit === true) {
    ctx.recordSubmittedType?.(String(args.text ?? ""));
  }

  // A coordinate click that hit only the empty background of a DIFFERENT app than the one on
  // screen hit no control, and it pulled that app to the front. Undo the focus change and tell
  // the model plainly, with the real controls of the app it meant, instead of reporting ok.
  const preFront = latestAx?.frontApp;
  const isPointerClick = firstAction.kind === "click" && actions.length === 1;
  // Only a near miss counts: a click deep inside another app's window is how people switch apps.
  const preWin = latestAx?.windowRect;
  const clickPt = firstAction.kind === "click" ? ([firstAction.x, firstAction.y] as [number, number]) : undefined;
  const nearPreWindow = Boolean(preWin && clickPt && axRectDistance(clickPt, preWin) <= 0.08);
  const missedExplicitApp = Boolean(explicitTarget && execRes.hitElement && !sameApp(
    { bundle: execRes.hitElement.bundle ?? "", title: execRes.hitElement.app },
    execRes.hitElement.bundle ? explicitTarget : { app: explicitTarget.app },
  ));
  if (
    execRes.ok &&
    isPointerClick &&
    preFront &&
    isBackgroundMiss(execRes.hitElement, preFront) &&
    (nearPreWindow || missedExplicitApp)
  ) {
    const restoreTarget = { app: preFront.title, ...(preFront.bundle ? { bundleId: preFront.bundle } : {}) };
    if (ctx.manageWindow) await ctx.manageWindow("focus", restoreTarget.app, restoreTarget.bundleId).catch(() => undefined);
    const restored = await observeFrontWindow(ctx, { expect: restoreTarget, tries: 2 });
    const ui = buildUiDigest(restored && sameApp(restored.frontApp, restoreTarget) ? restored : latestAx);
    const hitApp = execRes.hitElement?.app ?? "另一个应用";
    ctx.onActionTranscript(`点空了（${hitApp} 背景）`);
    return {
      result: {
        ok: false,
        missedTarget: true,
        dispatched: true,
        ...(execRes.clickedPoint ? { clickedPoint: execRes.clickedPoint } : {}),
        ...(execRes.hitElement ? { hitElement: execRes.hitElement } : {}),
        error: `点击落在「${hitApp}」的空白背景上，没有命中「${preFront.title}」里的任何控件；已把「${preFront.title}」切回前台。`,
        hint: "从 ui.controls 里选准确标签用 click(text=...) 重试，或直接用该标签后面的坐标（0–1000）。",
        ...(ui ? { ui } : {}),
      },
      scheduling: "WHEN_IDLE",
    };
  }
  // Same app, empty container, nothing changed: the click hit no control. Say so and list what
  // is actually around that point instead of letting the model believe it worked.
  const hitBg = execRes.hitElement;
  if (
    execRes.ok &&
    isPointerClick &&
    execRes.visualChanged === false &&
    hitBg &&
    UI_BACKGROUND_ROLES.has(hitBg.role) &&
    !hitBg.title &&
    (hitBg.bounds ? hitBg.bounds[2] * hitBg.bounds[3] >= 0.01 : false)
  ) {
    const at = execRes.clickedPoint ?? (clickPt as [number, number]);
    const around = nearbyControls(ctx.axDelta.latest() ?? latestAx, at);
    ctx.onActionTranscript("点空了");
    return {
      result: {
        ok: false,
        missedTarget: true,
        dispatched: true,
        clickedPoint: at,
        hitElement: hitBg,
        error: "点击落在空白区域，没有命中任何控件，界面没有变化。",
        ...(around.length > 0 ? { nearby: around } : {}),
        hint: "从 nearby 里选目标：有名字的用 click(text=...)，图标/复选框直接用 @ 后面的坐标（0–1000）。不要重复点同一个点。",
      },
      scheduling: "WHEN_IDLE",
    };
  }
  if (execRes.ok && execRes.hitElement && UI_INTERACTIVE_ROLES.has(execRes.hitElement.role)) {
    ctx.setFocusIntent?.({ app: execRes.hitElement.app, ...(execRes.hitElement.bundle ? { bundleId: execRes.hitElement.bundle } : {}) });
  }

  // Emit clean click ripple halo around macOS's real cursor right after the click settles.
  if (execRes.ok) {
    const clickPt =
      execRes.clickedPoint ??
      (firstAction.kind === "click" ? ([firstAction.x, firstAction.y] as [number, number]) : targetCenter);
    if (clickPt && (firstAction.kind === "click" || firstAction.kind === "ax_press" || firstAction.kind === "ax_set_value")) {
      ctx.setOverlay([
        { k: "ripple", id: `r-${Date.now()}`, x: clickPt[0], y: clickPt[1], c: "accent", ttl: 650 },
      ]);
    }
  }

  let axDeltaText: string | undefined;
  if (execRes.postAx) {
    const encoded = ctx.axDelta.encode(execRes.postAx);
    if (!encoded.unchanged) axDeltaText = encoded.text;
  }
  const firstLabel =
    firstAction.kind === "ax_press"
      ? `点击 ${targetElement?.t ? targetElement.t.slice(0, 16) : firstAction.axId}`
      : firstAction.kind === "click"
        ? `点击 (${Math.round(firstAction.x * 100)}%,${Math.round(firstAction.y * 100)}%)`
        : firstAction.kind === "drag"
          ? `拖拽 (${Math.round(firstAction.from[0] * 100)}%,${Math.round(firstAction.from[1] * 100)}% → ${Math.round(firstAction.to[0] * 100)}%,${Math.round(firstAction.to[1] * 100)}%)`
          : firstAction.kind === "move"
            ? `悬停 (${Math.round(firstAction.x * 100)}%,${Math.round(firstAction.y * 100)}%)`
            : firstAction.kind === "type"
              ? `输入 (${firstAction.text.length}字)`
              : actions.length > 1
                ? `连招 (${actions.length}步)`
                : firstAction.kind;
  ctx.onActionTranscript(execRes.ok ? firstLabel : `${firstLabel} 中断`);

  const abortedByHumanOrPrivacy =
    execRes.abortedReason === "barge_in" ||
    execRes.abortedReason === "privacy" ||
    execRes.abortedReason === "superseded";
  let hint: string | undefined;
  if (execRes.abortedReason === "stale_observation") {
    hint = "Display layout or active screen changed before this action could land; inspect the latest frame and re-target on the new display.";
  } else if (!execRes.ok && !abortedByHumanOrPrivacy && execRes.abortedReason !== "out_of_fence") {
    if (firstAction.kind === "ax_press") {
      hint = targetCenter
        ? `AX click failed; immediately call click_xy(x=${targetCenter[0]}, y=${targetCenter[1]}).`
        : "AX element is stale or missing; pick an id from the newest AX snapshot or call click_xy using the 0.1-0.9 edge ruler.";
    } else if (firstAction.kind === "ax_set_value") {
      hint = targetCenter
        ? `AX set_value failed; immediately call gui_batch with click(${targetCenter[0]}, ${targetCenter[1]}) then type.`
        : "AX input is stale; use click_xy on the input field then gui_batch type.";
    }
  } else if (
    execRes.ok &&
    name === "type_text" &&
    !isTerminalBundle(latestAx?.frontApp.bundle) &&
    execRes.focusedEditable === false &&
    execRes.screenChanged === false
  ) {
    hint =
      "Text was dispatched, but focusedEditable=false and screenChanged=false (no text field had focus). Click the visible chat/input box first, then call type_text again.";
  } else if (
    execRes.ok &&
    execRes.visualChanged === false &&
    !axDeltaText &&
    (firstAction.kind === "click" || usedCoordinateFallback)
  ) {
    const hitDesc = execRes.hitElement
      ? ` (hit ${execRes.hitElement.app} ${execRes.hitElement.role}${execRes.hitElement.title ? ` "${execRes.hitElement.title}"` : ""})`
      : "";
    hint = `Click landed${hitDesc} but pixels did not change (visualChanged=false). Check nearbyElements for exact labeled buttons, prefer click(text=...) for labeled controls, or call inspect(kind="region") to zoom 2x before clicking again.`;
  } else if (
    execRes.ok &&
    firstAction.kind === "scroll" &&
    execRes.visualChanged === false &&
    execRes.screenChanged === false
  ) {
    hint = `Scroll at [${firstAction.x.toFixed(3)},${firstAction.y.toFixed(3)}] produced no visual change. Check if pointer is inside the scrollable list or reverse direction ('down' vs 'up').`;
  }

  const missedClickNearbyElements =
    execRes.ok &&
    execRes.visualChanged === false &&
    !axDeltaText &&
    (firstAction.kind === "click" || usedCoordinateFallback)
      ? ctx.axDelta.findNearbyElements(
          execRes.clickedPoint ?? (firstAction.kind === "click" ? [firstAction.x, firstAction.y] : targetCenter ?? [0.5, 0.5]),
          8,
        )
      : [];

  // Keypad-style apps show what was typed in a static readout; if that did not move, the
  // keystrokes were not taken even though they were dispatched.
  const preReadouts = buildUiReadouts(latestAx)?.join("|");
  const postReadouts = buildUiReadouts(execRes.postAx)?.join("|");
  const typeReadoutsUnchanged =
    execRes.ok &&
    name === "type_text" &&
    execRes.focusedEditable !== true &&
    Boolean(preReadouts) &&
    preReadouts === postReadouts &&
    latestAx?.frontApp.bundle === execRes.postAx?.frontApp.bundle;
  if (typeReadoutsUnchanged && !hint) {
    hint = "Keystrokes were dispatched but the app's display (readouts) did not change. Press the on-screen keys with click(text=<label from ui.controls>) instead.";
  }
  const typeTextUnfocusedMiss =
    typeReadoutsUnchanged ||
    (execRes.ok &&
      name === "type_text" &&
      !isTerminalBundle(latestAx?.frontApp.bundle) &&
      execRes.focusedEditable === false &&
      execRes.screenChanged === false);

  const scrollNoEffect =
    execRes.ok && firstAction.kind === "scroll" && execRes.visualChanged === false && execRes.screenChanged === false;

  const scheduling: ToolScheduling = execRes.ok
    ? typeTextUnfocusedMiss || scrollNoEffect || (execRes.visualChanged === false && !axDeltaText && (firstAction.kind === "click" || usedCoordinateFallback))
      ? "WHEN_IDLE"
      : actionSuccessScheduling(ctx)
    : abortedByHumanOrPrivacy
      ? "SILENT"
      : "WHEN_IDLE";

  return {
    result: {
      ok: execRes.ok,
      completed: execRes.completed,
      epoch: execRes.epoch,
      ...(usedCoordinateFallback ? { fallbackUsed: "click_xy" } : {}),
      ...(firstAction.kind === "scroll" ? { scrolledPoint: [firstAction.x, firstAction.y] } : {}),
      ...(execRes.clickedPoint ? { clickedPoint: execRes.clickedPoint } : {}),
      ...(execRes.hitElement ? { hitElement: execRes.hitElement } : {}),
      ...(missedClickNearbyElements.length > 0 ? { nearbyElements: missedClickNearbyElements } : {}),
      ...(execRes.visualChanged !== undefined ? { visualChanged: execRes.visualChanged } : {}),
      ...(execRes.visualDiff !== undefined ? { visualDiff: Number(execRes.visualDiff.toFixed(2)) } : {}),
      ...(typeof execRes.screenChanged === "boolean" ? { screenChanged: execRes.screenChanged } : {}),
      ...(typeof execRes.screenDiff === "number" ? { screenDiff: Number(execRes.screenDiff.toFixed(2)) } : {}),
      ...(typeof execRes.focusedRole === "string" ? { focusedRole: execRes.focusedRole } : {}),
      ...(typeof execRes.focusedEditable === "boolean" ? { focusedEditable: execRes.focusedEditable } : {}),
      ...(typeof execRes.isFullScreen === "boolean" ? { isFullScreen: execRes.isFullScreen } : {}),
      ...(typeof execRes.dispatched === "boolean" ? { dispatched: execRes.dispatched } : {}),
      ...(typeof execRes.effectObserved === "boolean" ? { effectObserved: execRes.effectObserved } : {}),
      ...(typeof execRes.execMs === "number" ? { execMs: execRes.execMs } : {}),
      ...(execRes.abortedReason ? { abortedReason: execRes.abortedReason } : {}),
      ...(execRes.error ? { error: execRes.error } : {}),
      ...(!execRes.ok && targetCenter ? { fallbackPoint: targetCenter } : {}),
      ...(hint ? { hint } : {}),
      ...(axDeltaText ? { axDelta: axDeltaText } : {}),
      ...(refocusedApp ? { refocusedApp } : {}),
      ...(snappedTo ? { snappedTo } : {}),
      ...(isKeyboardTool && execRes.ok && (execRes.postAx ?? ctx.axDelta.latest())
        ? { typedInto: (execRes.postAx ?? ctx.axDelta.latest())!.frontApp.title }
        : {}),
      ...(execRes.ok ? uiFeedback(latestAx, execRes.postAx) : {}),
    },
    scheduling,
  };
}
