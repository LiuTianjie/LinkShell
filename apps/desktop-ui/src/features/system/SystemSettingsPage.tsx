import { useEffect, useState } from "react";
import { LOCALE_LABELS, type LocalePreference } from "@linkshell/client-core";
import {
  DESKTOP_APPEARANCE_EVENT,
  getShellAppearance,
  revealOnDesktop,
  setAppearanceBridge,
} from "../../bridge/desktop-bridge";
import {
  DEFAULT_CODE_FONT_SIZE,
  MAX_CODE_FONT_SIZE,
  MIN_CODE_FONT_SIZE,
  STORAGE_KEYS,
  copyCommandPath,
  healthy as isHealthy,
  installCommand,
  refreshKeepAwake,
  openLoginItems,
  openSetup,
  playGentleAttentionChime,
  readLocal,
  reportDesktopError,
  saveLocal,
  serviceAction,
  setCodeFontCustomFamily,
  setCodeFontPreset,
  setCodeFontSize,
  setComposerSendKey,
  setSoundCueEnabled,
  stepCodeFontSize,
  setDesktopSetting,
  setElevatedScreenService,
  setHostMode,
  setVirtualDisplay,
  setVirtualMic,
  setKeepAwakeMode,
  setLaunchAtLogin,
  setScreenSharing,
  splitPath,
  standalone as isStandalone,
  useActiveDesktopPlatform,
  useCodeFontPreferences,
  useComposerSendKey,
  useManagement,
  useSoundCueEnabled,
  type CodeFontPreset,
  type ComposerSendKeyMode,
} from "../../core";
import { DesktopIcon } from "../../icons";
import {
  AlertDialog,
  Badge,
  Button,
  IconButton,
  Input,
  Select,
  Switch,
  Tab,
  TabList,
  Tabs,
} from "../../primitives";
import { applyDesktopAppearance, type ThemeMode } from "../../theme";
import type { SystemConfirmAction } from "./SystemOverviewPage";
import { useSystemI18n } from "./system-i18n";
import "./SystemSettingsPage.css";

/** An Electron accelerator as the system writes it: ⌥⌘L on a Mac, Ctrl+Alt+L elsewhere. */
function acceleratorLabel(accelerator: string, isMac: boolean): string {
  const keys = accelerator.split("+");
  if (!isMac) return keys.map((key) => (key === "Control" ? "Ctrl" : key)).join("+");
  // macOS writes modifiers in this order, then the key: ⌃⌥⇧⌘L.
  const order = ["Control", "Alt", "Shift", "Command"];
  const rank = (key: string) => (order.includes(key) ? order.indexOf(key) : order.length);
  return keys.sort((a, b) => rank(a) - rank(b)).map((key) => ["⌃", "⌥", "⇧", "⌘"][order.indexOf(key)] ?? key).join("");
}

function readAppearanceMode(): ThemeMode {
  const fromShell = getShellAppearance();
  if (fromShell === "light" || fromShell === "dark" || fromShell === "system") {
    return fromShell;
  }
  const saved = readLocal<string>(STORAGE_KEYS.appearance, "system");
  return saved === "light" || saved === "dark" ? saved : "system";
}

function MiddleTruncatedPath({ path }: { path: string }) {
  const [head, tail] = splitPath(path);
  return (
    <span className="ls-system-path" title={path}>
      <span className="ls-system-path__head">{head}</span>
      <span className="ls-system-path__tail">{tail}</span>
    </span>
  );
}

export function SystemSettingsPage({
  onRequestConfirm,
}: {
  onRequestConfirm?: (action: SystemConfirmAction) => void;
} = {}) {
  const { preference, setPreference, tCore, ts, tm, revealInFiles } = useSystemI18n();
  const activePlatform = useActiveDesktopPlatform();
  const isWin = activePlatform === "windows";
  const state = useManagement();
  const standalone = isStandalone(state);
  const permissions = state.permissions;
  const homePath = state.about?.home ?? state.snapshot?.home ?? "~/.linkshell";
  const revealable = /^(?:\/|[A-Za-z]:[\\/])/.test(homePath);

  const [themeMode, setThemeMode] = useState<ThemeMode>(readAppearanceMode);
  const [pendingHostMode, setPendingHostMode] = useState<"app" | "service" | null>(null);
  const [confirmingHostMode, setConfirmingHostMode] = useState(false);
  const codeFont = useCodeFontPreferences();
  const sendKeyMode = useComposerSendKey();
  const soundCueEnabled = useSoundCueEnabled();
  const hostRunning = isHealthy(state);
  const isMac = activePlatform === "macos";
  const fontDisplayLabel =
    codeFont.preset === "system"
      ? ts("settings.codeFontSystem")
      : codeFont.preset === "custom"
        ? codeFont.customFamily.trim() || ts("settings.codeFontSystem")
        : codeFont.preset;

  useEffect(() => {
    if (hostRunning) void refreshKeepAwake();
  }, [hostRunning]);

  useEffect(() => {
    const syncAppearance = () => setThemeMode(readAppearanceMode());
    window.addEventListener(DESKTOP_APPEARANCE_EVENT, syncAppearance);
    return () => window.removeEventListener(DESKTOP_APPEARANCE_EVENT, syncAppearance);
  }, []);

  const handleThemeChange = (next: ThemeMode) => {
    setThemeMode(next);
    saveLocal(STORAGE_KEYS.appearance, next);
    applyDesktopAppearance(next);
    setAppearanceBridge(next);
  };

  // The Host's own mode; until it has answered, nothing is selected rather than a guess.
  const keepAwakeMode: "smart" | "always" | "off" | "" =
    state.keepAwake?.mode ?? "";
  const hostMode = state.snapshot?.hostMode ?? "app";
  const serviceInstalled = state.snapshot?.serviceInstalled === true;
  const serviceRunning = state.snapshot?.serviceRunning === true;

  return (
    <div className="ls-system-stack">
      {/* 1. Appearance, Language & Startup */}
      <section
        className="ls-system-group"
        aria-label={ts("settings.appearanceGroup")}
      >
        <div className="ls-system-group__head">
          <h3 className="ls-system-group__title">
            {ts("settings.appearanceGroup")}
          </h3>
        </div>
        <div className="ls-system-card">
          <div className="ls-system-row">
            <div className="ls-system-row__copy">
              <span className="ls-system-row__title">
                <DesktopIcon name="globe" size="sm" />
                {ts("settings.language")}
              </span>
            </div>
            <div className="ls-system-row__controls">
              <Select
                size="sm"
                ariaLabel={ts("settings.language")}
                value={preference}
                onValueChange={(next) =>
                  setPreference(next as LocalePreference)
                }
                options={[
                  { value: "system", label: ts("settings.languageSystem") },
                  { value: "zh", label: LOCALE_LABELS.zh },
                  { value: "en", label: LOCALE_LABELS.en },
                  { value: "ja", label: LOCALE_LABELS.ja },
                ]}
              />
            </div>
          </div>

          <div className="ls-system-row">
            <div className="ls-system-row__copy">
              <span className="ls-system-row__title">
                <DesktopIcon
                  name={themeMode === "dark" ? "moon" : "sun"}
                  size="sm"
                />
                {ts("settings.theme")}
              </span>
            </div>
            <div className="ls-system-row__controls">
              <Tabs
                value={themeMode}
                variant="segmented"
                onValueChange={(next) => handleThemeChange(next as ThemeMode)}
              >
                <TabList label={ts("settings.theme")}>
                  <Tab value="system">{ts("settings.themeSystem")}</Tab>
                  <Tab value="light">{ts("settings.themeLight")}</Tab>
                  <Tab value="dark">{ts("settings.themeDark")}</Tab>
                </TabList>
              </Tabs>
            </div>
          </div>

          <div className="ls-system-row">
            <div className="ls-system-row__copy">
              <span className="ls-system-row__title">
                <DesktopIcon name="code" size="sm" />
                {ts("settings.codeFont")}
              </span>
              <span className="ls-system-row__detail">
                {ts("settings.codeFontDesc")}
              </span>
            </div>
            <div className="ls-system-row__controls">
              <Select
                size="sm"
                ariaLabel={ts("settings.codeFont")}
                value={codeFont.preset}
                onValueChange={(next) =>
                  setCodeFontPreset(next as CodeFontPreset)
                }
                options={[
                  { value: "system", label: ts("settings.codeFontSystem") },
                  { value: "JetBrains Mono", label: "JetBrains Mono" },
                  { value: "Fira Code", label: "Fira Code" },
                  { value: "Cascadia Mono", label: "Cascadia Mono" },
                  { value: "SF Mono", label: "SF Mono" },
                  { value: "Menlo", label: "Menlo" },
                  { value: "Monaco", label: "Monaco" },
                  { value: "Consolas", label: "Consolas" },
                  { value: "Maple Mono", label: "Maple Mono" },
                  { value: "Sarasa Mono SC", label: "Sarasa Mono SC" },
                  { value: "Source Code Pro", label: "Source Code Pro" },
                  { value: "IBM Plex Mono", label: "IBM Plex Mono" },
                  { value: "custom", label: ts("settings.codeFontCustom") },
                ]}
              />
              {codeFont.preset === "custom" ? (
                <Input
                  size="sm"
                  className="ls-system-font-input"
                  aria-label={ts("settings.codeFontCustomLabel")}
                  placeholder={ts("settings.codeFontCustomPlaceholder")}
                  value={codeFont.customFamily}
                  onChange={(e) => setCodeFontCustomFamily(e.target.value)}
                />
              ) : null}
            </div>
          </div>

          <div className="ls-system-row">
            <div className="ls-system-row__copy">
              <span className="ls-system-row__title">
                {ts("settings.codeFontSize")}
              </span>
              <span className="ls-system-row__detail">
                {ts("settings.codeFontSizeDesc")}
              </span>
            </div>
            <div className="ls-system-row__controls">
              <IconButton
                icon="minus"
                size="icon-sm"
                label={ts("settings.codeFontSmaller")}
                disabled={codeFont.fontSize <= MIN_CODE_FONT_SIZE}
                onClick={() => stepCodeFontSize(-1)}
              />
              <Badge variant="tag" tone="neutral" data-tabular="">
                {`${codeFont.fontSize}px`}
              </Badge>
              <IconButton
                icon="plus"
                size="icon-sm"
                label={ts("settings.codeFontLarger")}
                disabled={codeFont.fontSize >= MAX_CODE_FONT_SIZE}
                onClick={() => stepCodeFontSize(1)}
              />
              {codeFont.fontSize !== DEFAULT_CODE_FONT_SIZE ? (
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => setCodeFontSize(DEFAULT_CODE_FONT_SIZE)}
                >
                  {ts("settings.codeFontSizeReset")}
                </Button>
              ) : null}
            </div>
          </div>

          <div
            className="ls-font-preview"
            aria-label={ts("settings.codeFontPreview")}
          >
            <div className="ls-font-preview__meta">
              <span className="ls-font-preview__family ls-truncate">
                {fontDisplayLabel}
              </span>
              <span className="ls-font-preview__size">
                {`${codeFont.fontSize}px / ${codeFont.lineHeightPx}px`}
              </span>
            </div>
            <pre
              className="ls-font-preview__code"
              style={{
                fontFamily: codeFont.fontFamily,
                fontSize: `${codeFont.fontSize}px`,
                lineHeight: `${codeFont.lineHeightPx}px`,
              }}
            >{`const ok = await link.call("session.send", { id });\n// 0O 1lI !== === -> =>  中文排版与等宽代码预览\n$ linkshell host --status  # 200 OK · 12ms`}</pre>
          </div>

          <div className="ls-system-row">
            <div className="ls-system-row__copy">
              <span className="ls-system-row__title">
                <DesktopIcon name="corner-down-left" size="sm" />
                {ts("settings.sendKey")}
              </span>
              <span className="ls-system-row__detail">
                {sendKeyMode === "mod-enter"
                  ? isMac
                    ? ts("settings.sendKeyModEnterDescMac")
                    : ts("settings.sendKeyModEnterDescOther")
                  : isMac
                    ? ts("settings.sendKeyEnterDescMac")
                    : ts("settings.sendKeyEnterDescOther")}
              </span>
            </div>
            <div className="ls-system-row__controls">
              <Tabs
                value={sendKeyMode}
                variant="segmented"
                onValueChange={(next) =>
                  setComposerSendKey(next as ComposerSendKeyMode)
                }
              >
                <TabList label={ts("settings.sendKey")}>
                  <Tab value="enter">{ts("settings.sendKeyEnter")}</Tab>
                  <Tab value="mod-enter">
                    {isMac
                      ? ts("settings.sendKeyCmdEnter")
                      : ts("settings.sendKeyCtrlEnter")}
                  </Tab>
                </TabList>
              </Tabs>
            </div>
          </div>

          {!isWin ? (
            <div className="ls-system-row">
              <div className="ls-system-row__copy">
                <span className="ls-system-row__title">
                  {ts("settings.opaqueWindow")}
                </span>
                <span className="ls-system-row__detail">
                  {ts("settings.opaqueWindowDesc")}
                </span>
              </div>
              <div className="ls-system-row__controls">
                <Switch
                  checked={state.settings.opaqueWindow}
                  aria-label={ts("settings.opaqueWindow")}
                  onCheckedChange={(checked) =>
                    void setDesktopSetting("opaqueWindow", checked)
                  }
                />
              </div>
            </div>
          ) : null}

          {standalone ? (
            <div className="ls-system-row">
              <div className="ls-system-row__copy">
                <span className="ls-system-row__title">
                  {ts("settings.launchAtLogin")}
                </span>
                <span className="ls-system-row__detail">
                  {ts("settings.launchAtLoginDesc")}
                </span>
              </div>
              <div className="ls-system-row__controls">
                <Switch
                  checked={state.loginItem.enabled}
                  aria-label={ts("settings.launchAtLogin")}
                  onCheckedChange={(checked) => void setLaunchAtLogin(checked)}
                />
              </div>
            </div>
          ) : null}

          {state.loginItem.approval ? (
            <div className="ls-system-row">
              <div className="ls-system-row__copy">
                <span className="ls-system-row__title">
                  {ts("settings.loginItemApproval")}
                </span>
                <span className="ls-system-row__detail">
                  {ts("settings.loginItemApprovalDesc")}
                </span>
              </div>
              <div className="ls-system-row__controls">
                <Badge tone="waiting" dot="waiting">
                  {ts("settings.permMissing")}
                </Badge>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={openLoginItems}
                >
                  {ts("settings.openLoginItems")}
                </Button>
              </div>
            </div>
          ) : null}

          {state.settings.summonChoices.length ? (
            <div className="ls-system-row">
              <div className="ls-system-row__copy">
                <span className="ls-system-row__title">{ts("settings.summon")}</span>
                <span className="ls-system-row__detail">{ts("settings.summonDesc")}</span>
              </div>
              <div className="ls-system-row__controls">
                <Select
                  size="sm"
                  ariaLabel={ts("settings.summon")}
                  value={state.settings.summonShortcut || "off"}
                  onValueChange={(next) => void setDesktopSetting("summonShortcut", next === "off" ? "" : next)}
                  options={[
                    { value: "off", label: ts("settings.summonOff") },
                    ...state.settings.summonChoices.map((value) => ({ value, label: acceleratorLabel(value, isMac) })),
                  ]}
                />
              </div>
            </div>
          ) : null}

          <div className="ls-system-row">
            <div className="ls-system-row__copy">
              <span className="ls-system-row__title">
                {ts("settings.notifications")}
              </span>
              <span className="ls-system-row__detail">
                {ts("settings.notificationsDesc")}
              </span>
            </div>
            <div className="ls-system-row__controls">
              <Switch
                checked={state.settings.notifications}
                aria-label={ts("settings.notifications")}
                onCheckedChange={(checked) =>
                  void setDesktopSetting("notifications", checked)
                }
              />
            </div>
          </div>

          <div className="ls-system-row">
            <div className="ls-system-row__copy">
              <span className="ls-system-row__title">
                <DesktopIcon
                  name={soundCueEnabled ? "volume-2" : "volume-x"}
                  size="sm"
                />
                {ts("settings.soundCue")}
              </span>
              <span className="ls-system-row__detail">
                {ts("settings.soundCueDesc")}
              </span>
            </div>
            <div className="ls-system-row__controls">
              <Button
                size="xs"
                variant="ghost"
                leadingIcon="volume-2"
                disabled={!soundCueEnabled}
                onClick={() => playGentleAttentionChime("waiting")}
              >
                {ts("settings.soundCueTest")}
              </Button>
              <Switch
                checked={soundCueEnabled}
                aria-label={ts("settings.soundCue")}
                onCheckedChange={(checked) => setSoundCueEnabled(checked)}
              />
            </div>
          </div>
        </div>
        {state.loginItemMessage ? (
          <p className="ls-system-note" data-tone="warning">
            {tm(state.loginItemMessage)}
          </p>
        ) : null}
        <p className="ls-system-note">{ts("settings.trayFoot")}</p>
      </section>

      {/* 1b. Host Service Lifecycle (`hostMode`: app vs 24/7 OS service) */}
      <section
        className="ls-system-group"
        aria-label={ts("settings.hostModeGroup")}
      >
        <div className="ls-system-group__head">
          <h3 className="ls-system-group__title">
            {ts("settings.hostModeGroup")}
          </h3>
        </div>
        <div className="ls-system-card">
          <div className="ls-system-row">
            <div className="ls-system-row__copy">
              <span className="ls-system-row__title">
                <DesktopIcon name="host-daemon" size="sm" />
                {ts("settings.hostModeTitle")}
              </span>
              <span className="ls-system-row__detail">
                {hostMode === "service"
                  ? ts("settings.hostModeServiceDesc")
                  : ts("settings.hostModeAppDesc")}
              </span>
            </div>
            <div className="ls-system-row__controls">
              <Badge
                tone={
                  serviceInstalled && serviceRunning
                    ? "ok"
                    : serviceInstalled
                      ? "waiting"
                      : "neutral"
                }
                dot={
                  serviceInstalled && serviceRunning
                    ? "ok"
                    : serviceInstalled
                      ? "waiting"
                      : undefined
                }
              >
                {serviceInstalled && serviceRunning
                  ? ts("settings.hostModeServiceActive")
                  : serviceInstalled
                    ? ts("settings.hostModeServiceInstalled")
                    : ts("settings.hostModeServiceNotInstalled")}
              </Badge>
              <Tabs
                value={hostMode}
                variant="segmented"
                onValueChange={(next) => {
                  if (
                    (next === "app" || next === "service") &&
                    next !== hostMode
                  ) {
                    if (onRequestConfirm) {
                      onRequestConfirm({ kind: "set-host-mode", mode: next });
                    } else {
                      setPendingHostMode(next);
                    }
                  }
                }}
              >
                <TabList label={ts("settings.hostModeTitle")}>
                  <Tab value="app" disabled={state.busy}>
                    {ts("settings.hostModeApp")}
                  </Tab>
                  <Tab value="service" disabled={state.busy}>
                    {ts("settings.hostModeService")}
                  </Tab>
                </TabList>
              </Tabs>
            </div>
          </div>
        </div>
        {state.hostModeError ? (
          <p className="ls-system-note" data-tone="danger" role="alert">
            {state.hostModeError}
          </p>
        ) : null}
        <p className="ls-system-note">{ts("settings.hostModeFoot")}</p>
      </section>

      {/* 2. Keep-Awake Power Control */}
      <section
        className="ls-system-group"
        aria-label={ts("settings.keepAwakeGroup")}
      >
        <div className="ls-system-group__head">
          <h3 className="ls-system-group__title">
            {ts("settings.keepAwakeGroup")}
          </h3>
        </div>
        <div className="ls-system-card">
          <div className="ls-system-row">
            <div className="ls-system-row__copy">
              <span className="ls-system-row__title">
                <DesktopIcon
                  name={keepAwakeMode === "off" ? "keep-awake-off" : "keep-awake"}
                  size="sm"
                />
                {tCore("power.keepAwake")}
              </span>
              <span className="ls-system-row__detail">
                {!hostRunning
                  ? ts("settings.keepAwakeNeedsHost")
                  : keepAwakeMode === "smart"
                    ? tCore("power.keepAwakeSmartDesc")
                    : keepAwakeMode === "always"
                      ? tCore("power.keepAwakeAlwaysDesc")
                      : keepAwakeMode === "off"
                        ? tCore("power.keepAwakeOffDesc")
                        : ts("status.connecting")}
              </span>
            </div>
            <div className="ls-system-row__controls">
              {hostRunning && state.keepAwake ? (
                <Badge
                  tone={state.keepAwake.active ? "ok" : "neutral"}
                  dot={state.keepAwake.active ? "ok" : "offline"}
                >
                  {state.keepAwake.active
                    ? ts("settings.keepAwakeActive")
                    : ts("settings.keepAwakeIdle")}
                </Badge>
              ) : null}
              <Tabs
                value={keepAwakeMode}
                variant="segmented"
                onValueChange={(next) => {
                  const resolved =
                    next === "always" || next === "off" ? next : "smart";
                  void setKeepAwakeMode(resolved);
                }}
              >
                <TabList label={tCore("power.keepAwake")}>
                  <Tab value="smart" disabled={!hostRunning}>
                    {tCore("power.keepAwakeSmart")}
                  </Tab>
                  <Tab value="always" disabled={!hostRunning}>
                    {tCore("power.keepAwakeAlways")}
                  </Tab>
                  <Tab value="off" disabled={!hostRunning}>
                    {tCore("power.keepAwakeOff")}
                  </Tab>
                </TabList>
              </Tabs>
            </div>
          </div>
        </div>
        {state.keepAwakeError ? (
          <p className="ls-system-note" data-tone="danger" role="alert">
            {tm(state.keepAwakeError)}
          </p>
        ) : null}
        <p className="ls-system-note">{ts("settings.keepAwakeNote")}</p>
      </section>

      {/* 3. Screen Capture & Input Permissions */}
      <section
        className="ls-system-group"
        aria-label={ts("settings.screenGroup")}
      >
        <div className="ls-system-group__head">
          <h3 className="ls-system-group__title">
            {ts("settings.screenGroup")}
          </h3>
        </div>
        <div className="ls-system-card">
          {isWin ? (
            <>
              <div className="ls-system-row">
                <div className="ls-system-row__copy">
                  <span className="ls-system-row__title">
                    {ts("settings.winSharing")}
                  </span>
                  <span className="ls-system-row__detail">
                    {ts("settings.winSharingDesc")}
                  </span>
                </div>
                <div className="ls-system-row__controls">
                  <Switch
                    checked={permissions.sharing !== false}
                    aria-label={ts("settings.winSharing")}
                    onCheckedChange={(checked) => void setScreenSharing(checked)}
                  />
                </div>
              </div>
              {permissions.elevatedService ? (
                <div className="ls-system-row">
                  <div className="ls-system-row__copy">
                    <span className="ls-system-row__title">
                      {ts("settings.winElevated")}
                    </span>
                    <span className="ls-system-row__detail">
                      {ts("settings.winElevatedDesc")}
                    </span>
                  </div>
                  <div className="ls-system-row__controls">
                    {permissions.elevatedService.installed &&
                    permissions.elevatedService.running &&
                    permissions.elevatedService.authorized ? (
                      <>
                        <Badge
                          tone={permissions.elevatedService.outdated ? "waiting" : "ok"}
                          dot={permissions.elevatedService.outdated ? "waiting" : "ok"}
                        >
                          {permissions.elevatedService.outdated
                            ? ts("settings.winElevatedOutdated")
                            : ts("settings.winElevatedEnabled")}
                        </Badge>
                        {permissions.elevatedService.outdated ? (
                          <Button
                            size="sm"
                            variant="primary"
                            loading={state.elevatedServiceBusy}
                            disabled={state.elevatedServiceBusy}
                            onClick={() => void setElevatedScreenService(true)}
                          >
                            {ts("settings.winElevatedUpdateBtn")}
                          </Button>
                        ) : null}
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={state.elevatedServiceBusy}
                          onClick={() => void setElevatedScreenService(false)}
                        >
                          {ts("settings.winElevatedRemoveBtn")}
                        </Button>
                      </>
                    ) : (
                      <>
                        <Badge tone="neutral">{ts("settings.winElevatedOff")}</Badge>
                        <Button
                          size="sm"
                          variant="primary"
                          loading={state.elevatedServiceBusy}
                          disabled={state.elevatedServiceBusy}
                          onClick={() => void setElevatedScreenService(true)}
                        >
                          {state.elevatedServiceBusy
                            ? ts("settings.winElevatedBusy")
                            : ts("settings.winElevatedEnableBtn")}
                        </Button>
                      </>
                    )}
                  </div>
                </div>
              ) : null}
              {permissions.virtualDisplay ? (
                <div className="ls-system-row">
                  <div className="ls-system-row__copy">
                    <span className="ls-system-row__title">
                      {ts("settings.winVdd")}
                    </span>
                    <span className="ls-system-row__detail">
                      {ts("settings.winVddDesc")}
                    </span>
                  </div>
                  <div className="ls-system-row__controls">
                    {permissions.virtualDisplay.installed ? (
                      <>
                        <Badge
                          tone={permissions.virtualDisplay.enabled ? "ok" : "neutral"}
                          dot={permissions.virtualDisplay.enabled ? "ok" : undefined}
                        >
                          {permissions.virtualDisplay.enabled
                            ? ts("settings.winVddEnabled")
                            : ts("settings.winVddStandby")}
                        </Badge>
                        <Button
                          size="sm"
                          variant="secondary"
                          loading={state.virtualDisplayBusy}
                          disabled={state.virtualDisplayBusy}
                          onClick={() =>
                            void setVirtualDisplay(
                              permissions.virtualDisplay?.enabled ? "disable" : "enable",
                            )
                          }
                        >
                          {permissions.virtualDisplay.enabled
                            ? ts("settings.winVddDisableBtn")
                            : ts("settings.winVddEnableBtn")}
                        </Button>
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={state.virtualDisplayBusy}
                          onClick={() => void setVirtualDisplay("uninstall")}
                        >
                          {ts("settings.winVddRemoveBtn")}
                        </Button>
                      </>
                    ) : (
                      <>
                        <Badge tone="neutral">{ts("settings.winVddOff")}</Badge>
                        <Button
                          size="sm"
                          variant="primary"
                          loading={state.virtualDisplayBusy}
                          disabled={state.virtualDisplayBusy || !permissions.virtualDisplay.driverBundled}
                          onClick={() => void setVirtualDisplay("install")}
                        >
                          {state.virtualDisplayBusy
                            ? ts("settings.winVddBusy")
                            : ts("settings.winVddInstallBtn")}
                        </Button>
                      </>
                    )}
                  </div>
                </div>
              ) : null}
            </>
          ) : (
            <>
              <div className="ls-system-row">
                <div className="ls-system-row__copy">
                  <span className="ls-system-row__title">
                    {ts("settings.macRecording")}
                  </span>
                  <span className="ls-system-row__detail">
                    {ts("settings.macRecordingDesc")}
                  </span>
                </div>
                <div className="ls-system-row__controls">
                  <PermissionStatusControl
                    known={permissions.known}
                    granted={permissions.recording}
                    permission="recording"
                  />
                </div>
              </div>
              <div className="ls-system-row">
                <div className="ls-system-row__copy">
                  <span className="ls-system-row__title">
                    {ts("settings.macAccessibility")}
                  </span>
                  <span className="ls-system-row__detail">
                    {ts("settings.macAccessibilityDesc")}
                  </span>
                </div>
                <div className="ls-system-row__controls">
                  <PermissionStatusControl
                    known={permissions.known}
                    granted={permissions.control}
                    permission="control"
                  />
                </div>
              </div>
              {permissions.virtualMic ? (
                <div className="ls-system-row">
                  <div className="ls-system-row__copy">
                    <span className="ls-system-row__title">
                      {ts("settings.macMic")}
                    </span>
                    <span className="ls-system-row__detail">
                      {ts("settings.macMicDesc")}
                    </span>
                  </div>
                  <div className="ls-system-row__controls">
                    {permissions.virtualMic.installed ? (
                      <>
                        <Badge tone="ok" dot="ok">
                          {ts("settings.macMicInstalled")}
                        </Badge>
                        <Button
                          size="sm"
                          variant="secondary"
                          loading={state.virtualMicBusy}
                          disabled={state.virtualMicBusy}
                          onClick={() => void setVirtualMic("uninstall")}
                        >
                          {ts("settings.macMicRemoveBtn")}
                        </Button>
                      </>
                    ) : (
                      <>
                        <Badge tone="neutral">{ts("settings.macMicOff")}</Badge>
                        <Button
                          size="sm"
                          variant="primary"
                          loading={state.virtualMicBusy}
                          disabled={state.virtualMicBusy || !permissions.virtualMic.bundled}
                          onClick={() => void setVirtualMic("install")}
                        >
                          {state.virtualMicBusy
                            ? ts("settings.macMicBusy")
                            : ts("settings.macMicInstallBtn")}
                        </Button>
                      </>
                    )}
                  </div>
                </div>
              ) : null}
            </>
          )}
        </div>
        {!isWin && state.virtualMicMessage ? (
          <p className="ls-system-note" role="status">
            {tm(state.virtualMicMessage)}
          </p>
        ) : null}
        {isWin && state.elevatedServiceMessage ? (
          <p className="ls-system-note" role="status">
            {tm(state.elevatedServiceMessage)}
          </p>
        ) : null}
        {isWin && state.virtualDisplayMessage ? (
          <p className="ls-system-note" role="status">
            {tm(state.virtualDisplayMessage)}
          </p>
        ) : null}
        {isWin ? (
          <>
            <p className="ls-system-note">{ts("settings.winSharingNote")}</p>
            <p className="ls-system-note">{ts("settings.winHeadlessNote")}</p>
          </>
        ) : null}
      </section>

      {/* 4. Data Directory & Bundled CLI */}
      <section className="ls-system-group" aria-label={ts("settings.dataGroup")}>
        <div className="ls-system-group__head">
          <h3 className="ls-system-group__title">{ts("settings.dataGroup")}</h3>
        </div>
        <div className="ls-system-card">
          <div className="ls-system-row">
            <div className="ls-system-row__copy">
              <span className="ls-system-row__title">
                <DesktopIcon name="folder" size="sm" />
                {ts("settings.dataDir")}
              </span>
              <span className="ls-system-row__detail">
                <MiddleTruncatedPath path={homePath} />
              </span>
            </div>
            <div className="ls-system-row__controls">
              <Button
                size="sm"
                variant="secondary"
                disabled={!revealable}
                onClick={() =>
                  void revealOnDesktop(homePath).catch(reportDesktopError)
                }
              >
                {revealInFiles}
              </Button>
            </div>
          </div>

          {standalone ? (
            <>
              <div className="ls-system-row">
                <div className="ls-system-row__copy">
                  <span className="ls-system-row__title">
                    <DesktopIcon name="terminal" size="sm" />
                    {ts("settings.cliCommand")}
                  </span>
                  <span className="ls-system-row__detail">
                    {isWin
                      ? ts("settings.cliWinDesc")
                      : ts("settings.cliMacDesc")}
                  </span>
                </div>
                <div className="ls-system-row__controls">
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() =>
                      void (isWin
                        ? copyCommandPath()
                        : installCommand())
                    }
                  >
                    {isWin
                      ? ts("settings.cliWinCopy")
                      : ts("settings.cliMacInstall")}
                  </Button>
                </div>
              </div>

              <div className="ls-system-row">
                <div className="ls-system-row__copy">
                  <span className="ls-system-row__title">
                    {ts("settings.recoverService")}
                  </span>
                  <span className="ls-system-row__detail">
                    {ts("settings.recoverServiceDesc")}
                  </span>
                </div>
                <div className="ls-system-row__controls">
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={state.busy}
                    onClick={() => void serviceAction("recover-update")}
                  >
                    {ts("settings.recoverBtn")}
                  </Button>
                </div>
              </div>
            </>
          ) : null}
        </div>
        {state.commandMessage ? (
          <p className="ls-system-note" role="status">
            {tm(state.commandMessage)}
          </p>
        ) : null}
      </section>

      {!onRequestConfirm ? (
        <AlertDialog
          open={pendingHostMode !== null}
          onOpenChange={(nextOpen) => {
            if (!nextOpen && !confirmingHostMode) setPendingHostMode(null);
          }}
          title={
            pendingHostMode === "service"
              ? ts("confirm.hostModeServiceTitle")
              : ts("confirm.hostModeAppTitle")
          }
          description={
            pendingHostMode === "service"
              ? ts("confirm.hostModeServiceDesc")
              : ts("confirm.hostModeAppDesc")
          }
          cancelLabel={ts("modal.cancel")}
          confirmLabel={
            pendingHostMode === "service"
              ? ts("confirm.hostModeServiceAction")
              : ts("confirm.hostModeAppAction")
          }
          destructive
          loading={confirmingHostMode}
          onCancel={() => setPendingHostMode(null)}
          onConfirm={() => {
            if (!pendingHostMode || confirmingHostMode) return;
            const targetMode = pendingHostMode;
            setConfirmingHostMode(true);
            void setHostMode(targetMode).finally(() => {
              setConfirmingHostMode(false);
              setPendingHostMode(null);
            });
          }}
        />
      ) : null}
    </div>
  );
}

function PermissionStatusControl({
  known,
  granted,
  permission,
}: {
  known: boolean;
  granted: boolean;
  permission: "recording" | "control";
}) {
  const { ts } = useSystemI18n();
  if (!known) {
    return <Badge tone="neutral">{ts("status.unknown")}</Badge>;
  }
  if (granted) {
    return (
      <Badge tone="ok" dot="ok">
        {ts("settings.permGranted")}
      </Badge>
    );
  }
  return (
    <>
      <Badge tone="waiting" dot="waiting">
        {ts("settings.permMissing")}
      </Badge>
      <Button size="sm" variant="secondary" onClick={() => openSetup(permission)}>
        {ts("overview.authorizeBtn")}
      </Button>
    </>
  );
}
