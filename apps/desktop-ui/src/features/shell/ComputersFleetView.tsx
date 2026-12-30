import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useStore } from "zustand";
import type { MachineInfo, MachineMetrics } from "@linkshell/wire";
import { DESKTOP_LOCAL, gatewayDeployment, hasDesktopSidecar } from "../../bridge/desktop-bridge";
import {
  OFFICIAL_GATEWAY,
  canUseFusionMode,
  computerNames,
  connectAndStartComputerFusion,
  describeActionError,
  engine,
  gatewayLabel,
  routerStore,
  healthy,
  memoryPercent,
  observeMachineMetrics,
  serviceLabel,
  useFusionState,
  useI18n,
  useLocalHostState,
  useManagement,
  useRouter,
  type Computer,
  type Connection,
  type MachineMetricsState,
} from "../../core";
import { DesktopIcon } from "../../icons";
import {
  Badge,
  Button,
  EmptyState,
  IconButton,
  Input,
  Menu,
  MenuItem,
  MenuSeparator,
  showToast,
  StatusDot,
  useDialogs,
} from "../../primitives";
import {
  ComputerArt,
  formatComputerModel,
  rememberComputerProfile,
  resolveComputerProfile,
} from "./ComputerArt";
import {
  connectionRouteBadge,
  currentFusionCapabilityEnv,
  DefaultFusionStatusBadge,
  displayComputerName,
  formatPlatformLabel,
  formatSessionCountLabel,
  isLocalComputer,
  reportShellError,
  shortenHomePath,
  switchToComputer,
} from "./shell-helpers";

function diskPercent(disk: MachineMetrics["disk"]): number | null {
  if (!disk || !Number.isFinite(disk.totalBytes) || disk.totalBytes <= 0) return null;
  return Math.min(100, Math.max(0, (disk.usedBytes / disk.totalBytes) * 100));
}

function formatStorageBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  const tb = 1024 ** 4;
  const gb = 1024 ** 3;
  const mb = 1024 ** 2;
  if (bytes >= tb) {
    const val = bytes / tb;
    return `${val >= 100 ? Math.round(val) : val.toFixed(1)} TB`;
  }
  if (bytes >= gb) {
    const val = bytes / gb;
    return `${val >= 100 ? Math.round(val) : val.toFixed(1)} GB`;
  }
  if (bytes >= mb) {
    return `${Math.round(bytes / mb)} MB`;
  }
  return `${Math.round(bytes / 1024)} KB`;
}

function buildSparklinePoints(
  values: ReadonlyArray<number | null>,
  width: number,
  height: number,
  padY: number,
): string {
  const usableHeight = Math.max(1, height - padY * 2);
  const count = values.length;
  const segments: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const raw = values[i];
    if (raw === null || !Number.isFinite(raw)) continue;
    const clamped = Math.min(100, Math.max(0, raw));
    const x = count === 1 ? width : (i / (count - 1)) * width;
    const y = padY + ((100 - clamped) / 100) * usableHeight;
    segments.push(`${segments.length === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`);
  }
  return segments.join(" ");
}

function buildSparklineArea(
  linePath: string,
  values: ReadonlyArray<number | null>,
  width: number,
  height: number,
  padY: number,
): string {
  if (!linePath) return "";
  const count = values.length;
  let firstIdx = -1;
  let lastIdx = -1;
  for (let i = 0; i < count; i += 1) {
    const raw = values[i];
    if (raw !== null && Number.isFinite(raw)) {
      if (firstIdx < 0) firstIdx = i;
      lastIdx = i;
    }
  }
  if (firstIdx < 0 || lastIdx < 0) return "";
  const xStart = count === 1 ? width : (firstIdx / (count - 1)) * width;
  const xEnd = count === 1 ? width : (lastIdx / (count - 1)) * width;
  const baseline = height - padY;
  return `${linePath} L${xEnd.toFixed(1)},${baseline} L${xStart.toFixed(1)},${baseline} Z`;
}

function FleetResourceSparkline({
  samples,
  cpuLabel,
  memoryLabel,
  chartLabel,
  caption,
}: {
  samples: readonly MachineMetrics[];
  cpuLabel: string;
  memoryLabel: string;
  chartLabel: string;
  caption: string;
}) {
  const cpuGradId = useId();
  const memGradId = useId();
  const width = 480;
  const height = 56;
  const padY = 5;
  const cpuValues = samples.map((s) => (typeof s.cpu.usage === "number" ? s.cpu.usage : null));
  const memValues = samples.map((s) => memoryPercent(s));
  const cpuPath = buildSparklinePoints(cpuValues, width, height, padY);
  const cpuArea = buildSparklineArea(cpuPath, cpuValues, width, height, padY);
  const memPath = buildSparklinePoints(memValues, width, height, padY);
  const memArea = buildSparklineArea(memPath, memValues, width, height, padY);
  const latestCpu = cpuValues[cpuValues.length - 1] ?? null;
  const latestMem = memValues[memValues.length - 1] ?? null;
  const toY = (val: number) =>
    padY + ((100 - Math.min(100, Math.max(0, val))) / 100) * (height - padY * 2);

  return (
    <div className="fleet-resource-panel fleet-resource-chart">
      <div className="fleet-resource-chart__legend">
        <span className="fleet-resource-chart__series fleet-resource-chart__series--cpu">
          <span className="fleet-resource-chart__swatch" aria-hidden="true" />
          <span>{cpuLabel}</span>
          {latestCpu !== null ? (
            <strong className="fleet-resource-chart__stat">{Math.round(latestCpu)}%</strong>
          ) : null}
        </span>
        <span className="fleet-resource-chart__series fleet-resource-chart__series--mem">
          <span className="fleet-resource-chart__swatch" aria-hidden="true" />
          <span>{memoryLabel}</span>
          {latestMem !== null ? (
            <strong className="fleet-resource-chart__stat">{Math.round(latestMem)}%</strong>
          ) : null}
        </span>
        <span className="fleet-resource-chart__caption">{caption}</span>
      </div>
      <div className="fleet-resource-chart__stage">
        <svg
          className="fleet-resource-chart__svg"
          viewBox={`0 0 ${width} ${height}`}
          preserveAspectRatio="xMinYMid meet"
          role="img"
          aria-label={chartLabel}
        >
          <defs>
            <linearGradient id={cpuGradId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--ls-accent)" stopOpacity="0.24" />
              <stop offset="100%" stopColor="var(--ls-accent)" stopOpacity="0.01" />
            </linearGradient>
            <linearGradient id={memGradId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--ls-fg-3)" stopOpacity="0.14" />
              <stop offset="100%" stopColor="var(--ls-fg-3)" stopOpacity="0" />
            </linearGradient>
          </defs>
          <line x1={0} y1={padY} x2={width} y2={padY} stroke="var(--ls-border-subtle)" strokeWidth={1} />
          <line
            x1={0}
            y1={height / 2}
            x2={width}
            y2={height / 2}
            stroke="var(--ls-border-subtle)"
            strokeDasharray="3 3"
            strokeWidth={1}
          />
          <line
            x1={0}
            y1={height - padY}
            x2={width}
            y2={height - padY}
            stroke="var(--ls-border-subtle)"
            strokeWidth={1}
          />
          {memArea ? <path d={memArea} fill={`url(#${memGradId})`} stroke="none" /> : null}
          {cpuArea ? <path d={cpuArea} fill={`url(#${cpuGradId})`} stroke="none" /> : null}
          {memPath ? (
            <path
              d={memPath}
              fill="none"
              stroke="var(--ls-fg-3)"
              strokeWidth={1.6}
              strokeLinecap="round"
              strokeLinejoin="round"
              data-series="memory"
            />
          ) : null}
          {cpuPath ? (
            <path
              d={cpuPath}
              fill="none"
              stroke="var(--ls-accent)"
              strokeWidth={1.85}
              strokeLinecap="round"
              strokeLinejoin="round"
              data-series="cpu"
            />
          ) : null}
          {latestMem !== null ? (
            <circle cx={width - 2} cy={toY(latestMem)} r={2.5} fill="var(--ls-fg-3)" />
          ) : null}
          {latestCpu !== null ? (
            <circle cx={width - 2} cy={toY(latestCpu)} r={2.75} fill="var(--ls-accent)" />
          ) : null}
        </svg>
        <div className="fleet-resource-chart__axis" aria-hidden="true">
          <span>100%</span>
          <span>50%</span>
          <span>0%</span>
        </div>
      </div>
    </div>
  );
}

interface ComputersFleetViewProps {
  onRequestNewSession: (computerKey?: string, cwd?: string) => void;
  onOpenLocalPairingQr?: () => void;
  renderFusionQuickTrigger?: (props: { computerKey: string; compact?: boolean }) => ReactNode;
  renderFusionStatusBadge?: (props: { computerKey: string; onClick?: () => void }) => ReactNode;
}

interface FleetComputerRowProps {
  computer: Computer;
  rowIndex: number;
  isSelected: boolean;
  onRequestNewSession: (computerKey?: string, cwd?: string) => void;
  renderFusionStatusBadge?: (props: { computerKey: string; onClick?: () => void }) => ReactNode;
}

const cachedFleetMetrics = new Map<string, MachineMetricsState>();

function FleetComputerRow({
  computer,
  rowIndex,
  isSelected,
  onRequestNewSession,
  renderFusionStatusBadge,
}: FleetComputerRowProps) {
  const { locale, t } = useI18n();
  const dialogs = useDialogs();
  const names = useStore(computerNames.store);
  const openScreen = useRouter((s) => s.openScreen);
  const openFusion = useRouter((s) => s.openFusion);
  const openSystemModal = useRouter((s) => s.openSystemModal);
  const navigate = useRouter((s) => s.navigate);

  const [renaming, setRenaming] = useState(false);
  const [draftName, setDraftName] = useState("");
  const [renameError, setRenameError] = useState<string | undefined>();
  const [upgrading, setUpgrading] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [metricsState, setMetricsState] = useState<MachineMetricsState>(
    () => cachedFleetMetrics.get(computer.key) ?? { history: [] },
  );
  const [sessionCount, setSessionCount] = useState(0);
  const [sessionsReady, setSessionsReady] = useState(false);
  const [liveMachine, setLiveMachine] = useState<MachineInfo | undefined>(undefined);
  const [connStatus, setConnStatus] = useState<string>("idle");
  const [retainedConn, setRetainedConn] = useState<Connection | undefined>(undefined);

  const isLocal = isLocalComputer(computer);
  const isOnline = computer.machine.online || isLocal;
  const displayName = displayComputerName(computer, names, locale);
  const routeBadge = connectionRouteBadge(
    computer,
    retainedConn?.transportMode,
    locale,
  );
  const fusionState = useFusionState(computer.key);
  const supportsFusion =
    !isLocal &&
    canUseFusionMode(computer.key, computer.machine.platform, currentFusionCapabilityEnv());

  // Observe live telemetry, hardware profile, artwork & session counts via metadata-only connection when online.
  // Held by key, not by the `computer` object: that object is replaced whenever the computer's
  // presence or name is refreshed, and a row that let go of its connection each time would close
  // and reopen it — the last holder doing so reconnects to the computer over and over.
  const computerRef = useRef(computer);
  computerRef.current = computer;
  const detailsOpenRef = useRef(detailsOpen);
  detailsOpenRef.current = detailsOpen;
  const rowIndexRef = useRef(rowIndex);
  rowIndexRef.current = rowIndex;
  const computerKey = computer.key;
  const reachable = computer.machine.online || isLocal;
  useEffect(() => {
    if (!reachable) {
      setMetricsState({ history: [] });
      setLiveMachine(undefined);
      setConnStatus("offline");
      setSessionsReady(false);
      setRetainedConn(undefined);
      return undefined;
    }
    let retained: ReturnType<typeof engine.retainComputer>;
    try {
      retained = engine.retainComputer(computerRef.current, { metadataOnly: true });
    } catch {
      setMetricsState({ history: [] });
      setRetainedConn(undefined);
      return undefined;
    }
    setRetainedConn(retained.connection);
    let prevSessions: unknown = null;
    let prevMachine: MachineInfo | undefined;
    let prevStatus: string | undefined;
    let prevLoaded: boolean | undefined;
    const syncStore = () => {
      const state = retained.connection.store.getState();
      if (state.status !== prevStatus) {
        prevStatus = state.status;
        setConnStatus(state.status ?? "online");
      }
      if (state.machine !== prevMachine) {
        prevMachine = state.machine;
        setLiveMachine(state.machine);
        rememberComputerProfile(computerRef.current.machine.id, state.machine);
      }
      if (state.sessionsLoaded !== prevLoaded) {
        prevLoaded = state.sessionsLoaded;
        setSessionsReady(Boolean(state.sessionsLoaded));
      }
      if (state.sessions !== prevSessions) {
        prevSessions = state.sessions;
        let count = 0;
        for (const session of Object.values(state.sessions)) {
          if (!session.archived) count += 1;
        }
        setSessionCount(count);
      }
    };
    syncStore();
    const unsubStore = retained.connection.store.subscribe(syncStore);
    return () => {
      unsubStore();
      retained.release();
      setRetainedConn(undefined);
    };
  }, [computerKey, reachable]);

  const isLocked =
    connStatus === "locked" ||
    Boolean(liveMachine?.locked) ||
    Boolean(!liveMachine && computer.machine.locked);
  const connOnline = reachable && connStatus === "online" && !isLocked;

  // Start metrics polling immediately once the E2EE link reaches `online` (instead of failing
  // during initial handshake and waiting 10 seconds before the first real sample arrives).
  useEffect(() => {
    if (!connOnline || !retainedConn) return undefined;
    const unsubMetrics = observeMachineMetrics(
      () => retainedConn.link.call("machine.metrics", {}),
      (next) => {
        cachedFleetMetrics.set(computerKey, next);
        setMetricsState(next);
      },
      {
        initialDelayMs:
          detailsOpenRef.current || rowIndexRef.current < 3
            ? 0
            : Math.min((rowIndexRef.current - 2) * 160, 1_200),
        intervalMs: () => (detailsOpenRef.current ? 5_000 : 10_000),
      },
    );
    return () => {
      unsubMetrics();
    };
  }, [computerKey, connOnline, retainedConn]);

  const metrics = metricsState.metrics;
  const cpuPct =
    metrics && metrics.cpu.usage !== null ? Math.round(metrics.cpu.usage) : null;
  const memPct = metrics ? memoryPercent(metrics) : null;
  const memRounded = memPct !== null ? Math.round(memPct) : null;
  const diskPct = metrics ? diskPercent(metrics.disk) : null;
  const diskRounded = diskPct !== null ? Math.round(diskPct) : null;
  const power = isOnline ? metrics?.power : undefined;
  const batteryPct =
    power && typeof power.percent === "number" ? Math.round(power.percent) : null;
  const lowBattery = Boolean(
    power && power.onBattery && !power.charging && batteryPct !== null && batteryPct < 20,
  );

  const profile = resolveComputerProfile(computer, liveMachine);
  const osLabel = formatPlatformLabel(profile.platform || computer.machine.platform);
  const modelLabel = formatComputerModel(profile, locale);
  const samples =
    metricsState.history.length > 0
      ? metricsState.history
      : metrics
        ? [metrics]
        : [];
  const hasResourceDetails = isOnline && (Boolean(metrics) || samples.length > 0);
  const showSessionMeta = isOnline && !isLocked && (sessionsReady || sessionCount > 0);

  const primaryMetaParts = (() => {
    const parts: string[] = [];
    if (osLabel) parts.push(osLabel);
    if (modelLabel && modelLabel !== osLabel) parts.push(modelLabel);
    if (!isOnline) {
      parts.push(t("desktop.shell.offline"));
    } else if (isLocked) {
      parts.push(t("desktop.fleet.accessLocked"));
    } else if (showSessionMeta) {
      parts.push(formatSessionCountLabel(sessionCount, locale));
    }
    return parts.join(" · ");
  })();

  const handleStartRename = () => {
    setDraftName(displayName);
    setRenameError(undefined);
    setRenaming(true);
  };

  const handleSaveRename = async () => {
    const trimmed = draftName.trim();
    if (!trimmed || trimmed === displayName) {
      setRenaming(false);
      setRenameError(undefined);
      return;
    }
    let retained: ReturnType<typeof engine.retainComputer> | undefined;
    try {
      retained = engine.retainComputer(computer, { metadataOnly: true });
      await computerNames.rename(computer, trimmed, retained.connection.link);
      setRenaming(false);
      setRenameError(undefined);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      setRenameError(
        /method not found|machine\.rename|-32601/i.test(msg)
          ? t("desktop.fleet.renameOutdated")
          : describeActionError(error, locale),
      );
    } finally {
      retained?.release();
    }
  };

  const handleForget = async () => {
    const confirmed = await dialogs.confirm(t("desktop.shell.forgetConfirm", { name: displayName }), {
      destructive: true,
      confirmLabel: t("desktop.fleet.forgetComputer"),
    });
    if (!confirmed) return;
    try {
      await engine.forget(computer);
      // Back must not lead into a computer that is no longer paired.
      routerStore.getState().forgetComputer(computer.key);
    } catch (error) {
      reportShellError(error, locale);
    }
  };

  const handleRemoteUpgrade = async () => {
    if (upgrading || isLocal || !isOnline) return;
    setUpgrading(true);
    let retained: ReturnType<typeof engine.retainComputer> | undefined;
    try {
      retained = engine.retainComputer(computerRef.current, { metadataOnly: true });
      const status = await retained.connection.link.call("machine.upgrade", { action: "check" });
      if (!status.supported) {
        showToast({
          tone: "waiting",
          message: status.reason ?? t("desktop.fleet.remoteUpgradeOutdated"),
        });
        return;
      }
      if (status.state === "running") {
        showToast({
          tone: "neutral",
          message:
            status.message ??
            t("desktop.fleet.remoteUpgradeStarted", {
              name: displayName,
              latest: status.targetVersion ?? status.latestVersion ?? "",
            }),
        });
        return;
      }
      if (!status.latestVersion) {
        showToast({
          tone: "waiting",
          message: t("desktop.fleet.remoteUpgradeCheckFailed", { name: displayName }),
        });
        return;
      }
      if (!status.updateAvailable) {
        showToast({
          tone: "ok",
          message: t("desktop.fleet.remoteUpgradeUpToDate", {
            name: displayName,
            version: status.currentVersion,
          }),
        });
        return;
      }
      const basePrompt =
        status.mode === "interactive"
          ? t("desktop.fleet.remoteUpgradeConfirmInteractive", {
              name: displayName,
              current: status.currentVersion,
              latest: status.latestVersion,
            })
          : status.activeTurns > 0
            ? t("desktop.fleet.remoteUpgradeConfirmBusy", {
                name: displayName,
                current: status.currentVersion,
                latest: status.latestVersion,
                turns: status.activeTurns,
              })
            : t("desktop.fleet.remoteUpgradeConfirm", {
                name: displayName,
                current: status.currentVersion,
                latest: status.latestVersion,
              });
      const prompt =
        status.state === "failed" && status.message
          ? `${status.message}\n\n${basePrompt}`
          : basePrompt;
      const confirmed = await dialogs.confirm(prompt, {
        confirmLabel: t("desktop.fleet.remoteUpgradeAction"),
      });
      if (!confirmed) return;
      const started = await retained.connection.link.call("machine.upgrade", {
        action: "start",
        force: status.activeTurns > 0,
      });
      showToast({
        tone: "neutral",
        message:
          started.message ??
          t("desktop.fleet.remoteUpgradeStarted", {
            name: displayName,
            latest: started.targetVersion ?? status.latestVersion,
          }),
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      showToast({
        tone: "danger",
        message: /method not found|machine\.upgrade|-32601/i.test(msg)
          ? t("desktop.fleet.remoteUpgradeOutdated")
          : describeActionError(error, locale),
      });
    } finally {
      retained?.release();
      setUpgrading(false);
    }
  };

  const copyMachineIdLabel = t("desktop.shell.copyMachineId");
  const localSettingsLabel = t("desktop.localManagement");
  const moreActionsLabel = t("desktop.shell.computerActions", { name: displayName });

  const resourceToggleLabel = detailsOpen
    ? t("desktop.fleet.hideResourceDetails")
    : t("desktop.fleet.resourceDetails");

  return (
    <div
      role="listitem"
      className="ls-entity-group fleet-entity-card"
      data-open={detailsOpen ? "true" : "false"}
      data-selected={isSelected ? "true" : undefined}
      data-computer-key={computer.key}
    >
      <div
        className="ls-entity-row"
        data-selected={isSelected ? "true" : undefined}
        data-computer-key={computer.key}
      >
      {renaming ? (
        <div className="ls-entity-row__main ls-entity-row__main--static fleet-card__main">
          <span
            className="fleet-card__art"
            data-offline={!isOnline ? "true" : undefined}
            aria-hidden="true"
          >
            <ComputerArt
              profile={profile}
              link={retainedConn?.link}
              canFetchArtwork={connOnline}
              width={56}
              height={42}
            />
            <span className="fleet-card__status-badge">
              {isLocked ? (
                <DesktopIcon name="lock" size="xs" />
              ) : (
                <StatusDot tone={isOnline ? "online" : "offline"} size="sm" />
              )}
            </span>
          </span>

          <div className="ls-entity-row__inline-edit">
            <Input
              size="sm"
              value={draftName}
              aria-label={t("desktop.fleet.renameComputer")}
              onChange={(e) => setDraftName(e.target.value)}
              onEnterSubmit={() => void handleSaveRename()}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  setRenaming(false);
                  setRenameError(undefined);
                }
              }}
            />
            <Button size="sm" variant="primary" onClick={() => void handleSaveRename()}>
              {t("desktop.shell.save")}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setRenaming(false);
                setRenameError(undefined);
              }}
            >
              {t("desktop.shell.cancel")}
            </Button>
          </div>
          {renameError ? (
            <span className="ls-entity-row__error ls-truncate">{renameError}</span>
          ) : null}
        </div>
      ) : (
        <button
          type="button"
          className="ls-entity-row__main fleet-card__main"
          onClick={() => switchToComputer(computer)}
        >
          <span
            className="fleet-card__art"
            data-offline={!isOnline ? "true" : undefined}
            aria-hidden="true"
          >
            <ComputerArt
              profile={profile}
              link={retainedConn?.link}
              canFetchArtwork={connOnline}
              width={56}
              height={42}
            />
            <span className="fleet-card__status-badge" data-locked={isLocked ? "true" : undefined}>
              {isLocked ? (
                <DesktopIcon name="lock" size="xs" />
              ) : (
                <StatusDot tone={isOnline ? "online" : "offline"} size="sm" />
              )}
            </span>
          </span>

          <span className="fleet-card__body">
            <span className="fleet-card__head">
              <span className="ls-entity-row__title fleet-card__name ls-truncate">
                {displayName}
              </span>
              <Badge icon={routeBadge.icon} tone={routeBadge.tone}>
                {routeBadge.label}
              </Badge>
            </span>

            <span className="fleet-card__meta-row">
              {primaryMetaParts ? (
                <span className="fleet-card__meta ls-truncate">
                  {primaryMetaParts}
                </span>
              ) : null}

              {isOnline && metrics ? (
                <span className="fleet-telemetry-strip">
                  {cpuPct !== null ? (
                    <span
                      className="fleet-metric-chip"
                      title={`${t("desktop.fleet.cpu")} ${cpuPct}%`}
                    >
                      <DesktopIcon name="cpu" size="xs" />
                      <span className="ls-sr-only">{t("desktop.fleet.cpu")} </span>
                      <span className="fleet-metric-chip__val">{cpuPct}%</span>
                      <span className="fleet-meter" aria-hidden="true">
                        <span
                          className="fleet-meter__fill"
                          data-warn={cpuPct >= 85 ? "true" : undefined}
                          style={{ inlineSize: `${Math.min(100, Math.max(4, cpuPct))}%` }}
                        />
                      </span>
                    </span>
                  ) : null}

                  {memRounded !== null ? (
                    <span
                      className="fleet-metric-chip"
                      title={`${t("desktop.fleet.memory")} ${memRounded}% (${formatStorageBytes(
                        metrics.memory.usedBytes,
                      )} / ${formatStorageBytes(metrics.memory.totalBytes)})`}
                    >
                      <DesktopIcon name="memory" size="xs" />
                      <span className="ls-sr-only">{t("desktop.fleet.memory")} </span>
                      <span className="fleet-metric-chip__val">{memRounded}%</span>
                      <span className="fleet-meter" aria-hidden="true">
                        <span
                          className="fleet-meter__fill"
                          data-warn={memRounded >= 85 ? "true" : undefined}
                          style={{ inlineSize: `${Math.min(100, Math.max(4, memRounded))}%` }}
                        />
                      </span>
                    </span>
                  ) : null}

                  {diskRounded !== null ? (
                    <span
                      className="fleet-metric-chip"
                      data-warn={diskRounded >= 90 ? "true" : undefined}
                      title={`${t("desktop.fleet.disk")} ${diskRounded}%`}
                    >
                      <DesktopIcon name="hard-drive" size="xs" />
                      <span className="ls-sr-only">{t("desktop.fleet.disk")} </span>
                      <span className="fleet-metric-chip__val">{diskRounded}%</span>
                    </span>
                  ) : (
                    <span className="ls-sr-only">
                      {`${t("desktop.fleet.disk")} ${t("desktop.fleet.notProvided")}`}
                    </span>
                  )}

                  {batteryPct !== null ? (
                    <span
                      className="fleet-metric-chip"
                      data-warn={lowBattery ? "true" : undefined}
                    >
                      <DesktopIcon
                        name={power?.charging ? "battery-charging" : "battery"}
                        size="xs"
                      />
                      <span className="fleet-metric-chip__val">{batteryPct}%</span>
                    </span>
                  ) : null}
                </span>
              ) : null}
            </span>
          </span>
        </button>
      )}

      {!isLocal && !renaming ? (
        renderFusionStatusBadge ? (
          renderFusionStatusBadge({
            computerKey: computer.key,
            onClick: () => {
              engine.select(computer);
              openFusion(computer.key);
            },
          })
        ) : (
          <DefaultFusionStatusBadge
            computerKey={computer.key}
            onClick={() => {
              engine.select(computer);
              openFusion(computer.key);
            }}
          />
        )
      ) : null}

      <div className="ls-entity-row__actions">
        {hasResourceDetails ? (
          <IconButton
            icon="activity"
            size="icon-sm"
            variant="ghost"
            aria-pressed={detailsOpen}
            aria-expanded={detailsOpen}
            label={resourceToggleLabel}
            tooltip={resourceToggleLabel}
            onClick={() => setDetailsOpen((prev) => !prev)}
          />
        ) : null}

        {isLocal ? (
          <Button
            size="sm"
            variant="ghost"
            leadingIcon="settings"
            onClick={() => openSystemModal("overview")}
          >
            {localSettingsLabel}
          </Button>
        ) : computer.machine.online ? (
          <>
            <Button
              size="sm"
              variant="ghost"
              leadingIcon="remote-screen"
              onClick={() => {
                engine.select(computer);
                openScreen(computer.key);
              }}
            >
              {t("desktop.nav.screen")}
            </Button>

            {supportsFusion ? (
              <Button
                size="sm"
                variant="ghost"
                aria-pressed={fusionState.connected}
                leadingIcon="fusion-mode"
                loading={fusionState.phase === "starting"}
                onClick={() => {
                  engine.select(computer);
                  openFusion(computer.key);
                  if (fusionState.phase === "idle") {
                    void connectAndStartComputerFusion(computer.key);
                  }
                }}
              >
                {t("desktop.nav.fusion")}
              </Button>
            ) : null}
          </>
        ) : null}

        <Menu
          placement="bottom-end"
          label={moreActionsLabel}
          trigger={
            <IconButton
              icon="more-horizontal"
              variant="ghost"
              label={moreActionsLabel}
            />
          }
        >
          {isOnline ? (
            <>
              <MenuItem
                icon="plus"
                onSelect={() => {
                  engine.select(computer);
                  onRequestNewSession(computer.key);
                }}
              >
                {t("desktop.newSession")}
              </MenuItem>
              <MenuItem icon="edit" onSelect={handleStartRename}>
                {t("desktop.menu.rename")}
              </MenuItem>
              {!isLocal ? (
                <MenuItem
                  icon="refresh"
                  disabled={upgrading}
                  onSelect={() => void handleRemoteUpgrade()}
                >
                  {upgrading
                    ? t("desktop.fleet.remoteUpgrading")
                    : t("desktop.fleet.remoteUpgrade")}
                </MenuItem>
              ) : null}
              <MenuSeparator />
              <MenuItem
                icon="terminal"
                onSelect={() => {
                  engine.select(computer);
                  navigate({ kind: "terminals", computerKey: computer.key });
                }}
              >
                {t("desktop.shell.openTerminal")}
              </MenuItem>
              <MenuItem
                icon="file-code"
                onSelect={() => {
                  engine.select(computer);
                  navigate({ kind: "files", computerKey: computer.key });
                }}
              >
                {t("desktop.shell.browseFiles")}
              </MenuItem>
              <MenuItem
                icon="port-preview"
                onSelect={() => {
                  engine.select(computer);
                  navigate({ kind: "ports", computerKey: computer.key });
                }}
              >
                {t("desktop.nav.ports")}
              </MenuItem>
              <MenuSeparator />
            </>
          ) : (
            <MenuItem
              icon="edit"
              disabled
              disabledReason={t("desktop.fusion.offlineHost", { name: displayName })}
            >
              {t("desktop.menu.rename")}
            </MenuItem>
          )}

          <MenuItem
            icon="copy"
            onSelect={() => {
              void navigator.clipboard?.writeText(computer.machine.id);
            }}
          >
            {copyMachineIdLabel}
          </MenuItem>

          {!isLocal ? (
            <>
              <MenuSeparator />
              <MenuItem
                icon="trash"
                destructive
                onSelect={() => void handleForget()}
              >
                {t("desktop.fleet.forgetComputer")}
              </MenuItem>
            </>
          ) : null}
        </Menu>
      </div>
      </div>

      {hasResourceDetails ? (
        <div
          className="ls-collapse-grid"
          data-open={detailsOpen ? "true" : "false"}
        >
          <div className="ls-collapse-grid__inner" inert={!detailsOpen || undefined}>
            <div className="fleet-resource-detail">
              {samples.length > 0 ? (
                <FleetResourceSparkline
                  samples={samples}
                  cpuLabel={t("desktop.fleet.cpu")}
                  memoryLabel={t("desktop.fleet.memory")}
                  chartLabel={t("desktop.fleet.historyChartLabel")}
                  caption={t("desktop.fleet.historyCaption", { count: samples.length })}
                />
              ) : (
                <div className="fleet-resource-detail__waiting">
                  {t("desktop.fleet.waitingHistory")}
                </div>
              )}

              {metrics ? (
                <div className="fleet-resource-panel fleet-resource-breakdown">
                  <div className="fleet-resource-breakdown__row">
                    <div className="fleet-resource-breakdown__head">
                      <span className="fleet-resource-breakdown__label">
                        <DesktopIcon name="memory" size="xs" />
                        <span>{t("desktop.fleet.memory")}</span>
                      </span>
                      {memRounded !== null ? (
                        <strong
                          className="fleet-resource-breakdown__pct"
                          data-tone={
                            memRounded >= 90
                              ? "danger"
                              : memRounded >= 80
                                ? "waiting"
                                : undefined
                          }
                        >
                          {memRounded}%
                        </strong>
                      ) : null}
                    </div>
                    {memRounded !== null ? (
                      <div className="fleet-resource-bar" aria-hidden="true">
                        <span
                          className="fleet-resource-bar__fill"
                          data-tone={
                            memRounded >= 90
                              ? "danger"
                              : memRounded >= 80
                                ? "waiting"
                                : undefined
                          }
                          style={{ inlineSize: `${Math.min(100, Math.max(2, memRounded))}%` }}
                        />
                      </div>
                    ) : null}
                    <span className="fleet-resource-breakdown__value">
                      {t("desktop.fleet.memoryDetail", {
                        used: formatStorageBytes(metrics.memory.usedBytes),
                        total: formatStorageBytes(metrics.memory.totalBytes),
                        avail: formatStorageBytes(
                          Math.max(0, metrics.memory.totalBytes - metrics.memory.usedBytes),
                        ),
                      })}
                    </span>
                  </div>

                  <div className="fleet-resource-breakdown__row">
                    <div className="fleet-resource-breakdown__head">
                      <span className="fleet-resource-breakdown__label">
                        <DesktopIcon name="hard-drive" size="xs" />
                        <span>
                          {metrics.disk?.path
                            ? `${t("desktop.fleet.disk")} (${shortenHomePath(metrics.disk.path)})`
                            : t("desktop.fleet.disk")}
                        </span>
                      </span>
                      {diskRounded !== null ? (
                        <strong
                          className="fleet-resource-breakdown__pct"
                          data-tone={
                            diskRounded >= 90
                              ? "danger"
                              : diskRounded >= 80
                                ? "waiting"
                                : undefined
                          }
                        >
                          {diskRounded}%
                        </strong>
                      ) : null}
                    </div>
                    {diskRounded !== null ? (
                      <div className="fleet-resource-bar" aria-hidden="true">
                        <span
                          className="fleet-resource-bar__fill"
                          data-tone={
                            diskRounded >= 90
                              ? "danger"
                              : diskRounded >= 80
                                ? "waiting"
                                : undefined
                          }
                          style={{ inlineSize: `${Math.min(100, Math.max(2, diskRounded))}%` }}
                        />
                      </div>
                    ) : null}
                    <span className="fleet-resource-breakdown__value">
                      {metrics.disk && metrics.disk.totalBytes > 0
                        ? t("desktop.fleet.diskDetail", {
                            used: formatStorageBytes(metrics.disk.usedBytes),
                            total: formatStorageBytes(metrics.disk.totalBytes),
                            avail: formatStorageBytes(metrics.disk.availableBytes),
                          })
                        : t("desktop.fleet.notProvided")}
                    </span>
                  </div>
                </div>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function ComputersFleetView({
  onRequestNewSession,
  onOpenLocalPairingQr,
  renderFusionStatusBadge,
}: ComputersFleetViewProps) {
  const { locale, t } = useI18n();
  const mgmt = useLocalHostState();
  const isLocalHealthy = useManagement(healthy);
  const setConnectModalOpen = useRouter((s) => s.setConnectModalOpen);

  const computers = useStore(engine.state, (s) => s.computers);
  const localComputer = useStore(engine.state, (s) => s.localComputer);
  const activeConnection = useStore(engine.state, (s) => s.connection);
  const account = useStore(engine.state, (s) => s.account);
  const accountUserId = useStore(engine.state, (s) => s.accountUserId);
  const gatewayUrl = useStore(engine.state, (s) => s.gateway);
  const [refreshing, setRefreshing] = useState(false);

  const signedIn = Boolean(accountUserId || account);
  const selfHostedBrowser = !hasDesktopSidecar() && gatewayDeployment() === "self-hosted";
  const allComputers =
    computers.length > 0 ? computers : localComputer ? [localComputer] : [];
  const activeKey = activeConnection?.computer.key ?? DESKTOP_LOCAL;
  const onlineCount = allComputers.filter((c) => c.machine.online).length;

  const pureBrowserMode =
    !hasDesktopSidecar() &&
    !localComputer &&
    !mgmt.snapshot &&
    !mgmt.starting &&
    !mgmt.problem;

  const gatewayTitle = t("desktop.shell.gateway");
  const isOfficialGateway = gatewayUrl === OFFICIAL_GATEWAY;
  const gatewaySummary = isOfficialGateway
    ? t("desktop.shell.officialGateway")
    : `${gatewayTitle} ${gatewayUrl}`;
  const subtitle = pureBrowserMode
    ? allComputers.length > 0
      ? `${gatewaySummary} · ${t("desktop.shell.onlineCount", {
          online: onlineCount,
          total: allComputers.length,
        })}`
      : gatewaySummary
    : `${t("desktop.shell.localService")} ${serviceLabel(
        mgmt.snapshot,
        mgmt.problem,
      )} · ${gatewayTitle} ${gatewayLabel(mgmt.snapshot, isLocalHealthy)} · ${t(
        "desktop.shell.onlineCount",
        { online: onlineCount, total: allComputers.length },
      )}`;

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await engine.refreshComputers();
    } catch (error) {
      reportShellError(error, locale);
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <div className="shell-page">
      <div className="shell-page__inner">
        <div className="shell-page__header">
          <div className="shell-page__heading">
            <h1 className="shell-page__title">{t("desktop.nav.computers")}</h1>
            <p className="shell-page__subtitle">{subtitle}</p>
          </div>

          <div className="shell-page__actions">
            <Button
              size="md"
              variant="secondary"
              leadingIcon="refresh"
              loading={refreshing}
              onClick={() => void handleRefresh()}
            >
              {t("desktop.shell.refresh")}
            </Button>

            {onOpenLocalPairingQr && !pureBrowserMode ? (
              <Button
                size="md"
                variant="secondary"
                leadingIcon="pair-qr"
                onClick={onOpenLocalPairingQr}
              >
                {t("desktop.fleet.pairDevice")}
              </Button>
            ) : null}

            {!signedIn && !selfHostedBrowser ? (
              <>
                <Button
                  size="md"
                  variant="primary"
                  leadingIcon="user"
                  onClick={() => setConnectModalOpen(true, "account")}
                >
                  {t("desktop.auth.signIn")}
                </Button>
                <Button
                  size="md"
                  variant="secondary"
                  leadingIcon="pair-qr"
                  onClick={() => setConnectModalOpen(true, "pair")}
                >
                  {t("desktop.fleet.connectComputer")}
                </Button>
              </>
            ) : (
              <Button
                size="md"
                variant="primary"
                leadingIcon="plus"
                onClick={() => setConnectModalOpen(true, "pair")}
              >
                {t("desktop.fleet.connectComputer")}
              </Button>
            )}
          </div>
        </div>

        {allComputers.length > 0 ? (
          <div className="ls-entity-list fleet-entity-list" role="list" aria-label={t("desktop.nav.computers")}>
            {allComputers.map((computer, index) => (
              <FleetComputerRow
                key={computer.key}
                computer={computer}
                rowIndex={index}
                isSelected={computer.key === activeKey}
                onRequestNewSession={onRequestNewSession}
                renderFusionStatusBadge={renderFusionStatusBadge}
              />
            ))}
          </div>
        ) : signedIn ? (
          <EmptyState
            icon="computer-pc"
            title={t("desktop.auth.waitingComputerTitle")}
            description={t("desktop.auth.waitingComputerDesc", {
              account: account ?? accountUserId ?? "",
            })}
            actions={
              <>
                <Button
                  variant="primary"
                  leadingIcon="refresh"
                  loading={refreshing}
                  onClick={() => void handleRefresh()}
                >
                  {t("desktop.shell.refresh")}
                </Button>
                <Button
                  variant="secondary"
                  leadingIcon="pair-qr"
                  onClick={() => setConnectModalOpen(true, "pair")}
                >
                  {t("desktop.auth.pairComputer")}
                </Button>
              </>
            }
          />
        ) : (
          <EmptyState
            icon="computer-pc"
            title={t("desktop.shell.computersEmptyTitle")}
            description={t("desktop.shell.fleetEmpty")}
            actions={
              !selfHostedBrowser ? (
                <>
                  <Button
                    variant="primary"
                    leadingIcon="user"
                    onClick={() => setConnectModalOpen(true, "account")}
                  >
                    {t("desktop.auth.signInAccount")}
                  </Button>
                  <Button
                    variant="secondary"
                    leadingIcon="pair-qr"
                    onClick={() => setConnectModalOpen(true, "pair")}
                  >
                    {t("desktop.fleet.connectComputer")}
                  </Button>
                </>
              ) : (
                <Button
                  variant="primary"
                  leadingIcon="pair-qr"
                  onClick={() => setConnectModalOpen(true, "pair")}
                >
                  {t("desktop.fleet.connectComputer")}
                </Button>
              )
            }
          />
        )}
      </div>
    </div>
  );
}
