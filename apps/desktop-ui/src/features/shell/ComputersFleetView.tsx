import { useEffect, useRef, useState, type ReactNode } from "react";
import { useStore } from "zustand";
import type { MachineMetrics } from "@linkshell/wire";
import { DESKTOP_LOCAL, hasDesktopSidecar } from "../../bridge/desktop-bridge";
import {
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
  computerPlatformIcon,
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
  const width = 480;
  const height = 56;
  const padY = 5;
  const cpuValues = samples.map((s) => (typeof s.cpu.usage === "number" ? s.cpu.usage : null));
  const memValues = samples.map((s) => memoryPercent(s));
  const cpuPath = buildSparklinePoints(cpuValues, width, height, padY);
  const memPath = buildSparklinePoints(memValues, width, height, padY);
  const latestCpu = cpuValues[cpuValues.length - 1] ?? null;
  const latestMem = memValues[memValues.length - 1] ?? null;
  const toY = (val: number) =>
    padY + ((100 - Math.min(100, Math.max(0, val))) / 100) * (height - padY * 2);

  return (
    <div className="fleet-resource-chart">
      <div className="fleet-resource-chart__legend">
        <span className="fleet-resource-chart__series fleet-resource-chart__series--cpu">
          <span className="fleet-resource-chart__swatch" aria-hidden="true" />
          <span>
            {cpuLabel}
            {latestCpu !== null ? ` ${Math.round(latestCpu)}%` : ""}
          </span>
        </span>
        <span className="fleet-resource-chart__series fleet-resource-chart__series--mem">
          <span className="fleet-resource-chart__swatch" aria-hidden="true" />
          <span>
            {memoryLabel}
            {latestMem !== null ? ` ${Math.round(latestMem)}%` : ""}
          </span>
        </span>
        <span className="fleet-resource-chart__caption">{caption}</span>
      </div>
      <svg
        className="fleet-resource-chart__svg"
        viewBox={`0 0 ${width} ${height}`}
        preserveAspectRatio="xMinYMid meet"
        role="img"
        aria-label={chartLabel}
      >
        <line x1={0} y1={padY} x2={width} y2={padY} stroke="var(--ls-border-subtle)" strokeWidth={1} />
        <line
          x1={0}
          y1={height / 2}
          x2={width}
          y2={height / 2}
          stroke="var(--ls-border-subtle)"
          strokeDasharray="2 3"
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
        {memPath ? (
          <path
            d={memPath}
            fill="none"
            stroke="var(--ls-fg-3)"
            strokeWidth={1.5}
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
            strokeWidth={1.75}
            strokeLinecap="round"
            strokeLinejoin="round"
            data-series="cpu"
          />
        ) : null}
        {latestMem !== null ? (
          <circle cx={width} cy={toY(latestMem)} r={2.25} fill="var(--ls-fg-3)" />
        ) : null}
        {latestCpu !== null ? (
          <circle cx={width} cy={toY(latestCpu)} r={2.5} fill="var(--ls-accent)" />
        ) : null}
      </svg>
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

  const isLocal = isLocalComputer(computer);
  const isOnline = computer.machine.online || isLocal;
  const displayName = displayComputerName(computer, names, locale);
  const routeBadge = connectionRouteBadge(computer, undefined, locale);
  const fusionState = useFusionState(computer.key);
  const supportsFusion =
    !isLocal &&
    canUseFusionMode(computer.key, computer.machine.platform, currentFusionCapabilityEnv());

  // Observe live telemetry & session counts via metadata-only connection when online.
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
      return undefined;
    }
    let retained: ReturnType<typeof engine.retainComputer>;
    try {
      retained = engine.retainComputer(computerRef.current, { metadataOnly: true });
    } catch {
      setMetricsState({ history: [] });
      return undefined;
    }
    let prevSessions: unknown = null;
    const syncStore = () => {
      const state = retained.connection.store.getState();
      if (state.sessions === prevSessions) return;
      prevSessions = state.sessions;
      let count = 0;
      for (const session of Object.values(state.sessions)) {
        if (!session.archived) count += 1;
      }
      setSessionCount(count);
    };
    syncStore();
    const unsubStore = retained.connection.store.subscribe(syncStore);
    // Stagger initial metrics fetches across fleet rows and poll collapsed rows at a calmer
    // cadence (10s vs 5s when resource details are open) without ever dropping the connection lease.
    const unsubMetrics = observeMachineMetrics(
      () => retained.connection.link.call("machine.metrics", {}),
      (next) => {
        cachedFleetMetrics.set(computerKey, next);
        setMetricsState(next);
      },
      {
        initialDelayMs: detailsOpenRef.current || rowIndexRef.current < 3 ? 0 : Math.min((rowIndexRef.current - 2) * 180, 1_500),
        intervalMs: () => (detailsOpenRef.current ? 5_000 : 10_000),
      },
    );
    return () => {
      unsubMetrics();
      unsubStore();
      retained.release();
    };
  }, [computerKey, reachable]);

  const metrics = metricsState.metrics;
  const memPct = metrics ? memoryPercent(metrics) : null;
  const diskPct = metrics ? diskPercent(metrics.disk) : null;
  const osLabel = formatPlatformLabel(computer.machine.platform);
  const samples =
    metricsState.history.length > 0
      ? metricsState.history
      : metrics
        ? [metrics]
        : [];
  const hasResourceDetails = isOnline && (Boolean(metrics) || samples.length > 0);

  const inlineTelemetry = (() => {
    if (!computer.machine.online && !isLocal) {
      return [osLabel, t("desktop.shell.offline")].filter(Boolean).join(" · ");
    }
    const parts: string[] = [];
    if (osLabel) parts.push(osLabel);
    parts.push(formatSessionCountLabel(sessionCount, locale));
    if (metrics && metrics.cpu.usage !== null) {
      parts.push(`${t("desktop.fleet.cpu")} ${Math.round(metrics.cpu.usage)}%`);
    } else if (isOnline) {
      parts.push(`${t("desktop.fleet.cpu")} —`);
    }
    if (metrics && memPct !== null) {
      parts.push(`${t("desktop.fleet.memory")} ${Math.round(memPct)}%`);
    } else if (isOnline) {
      parts.push(`${t("desktop.fleet.memory")} —`);
    }
    if (metrics) {
      parts.push(
        diskPct !== null
          ? `${t("desktop.fleet.disk")} ${Math.round(diskPct)}%`
          : `${t("desktop.fleet.disk")} ${t("desktop.fleet.notProvided")}`,
      );
    } else if (isOnline) {
      parts.push(`${t("desktop.fleet.disk")} —`);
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
      className="ls-entity-group"
      data-open={detailsOpen ? "true" : "false"}
      data-computer-key={computer.key}
    >
      <div
        className="ls-entity-row"
        data-selected={isSelected ? "true" : undefined}
        data-computer-key={computer.key}
      >
      {renaming ? (
        <div className="ls-entity-row__main ls-entity-row__main--static">
          <span className="ls-entity-row__lead" aria-hidden="true">
            <DesktopIcon
              name={computerPlatformIcon(computer.machine.platform)}
              size="md"
            />
            <StatusDot
              tone={computer.machine.online ? "online" : "offline"}
              size="sm"
              className="ls-entity-row__status-dot"
            />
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
          className="ls-entity-row__main"
          onClick={() => switchToComputer(computer)}
        >
          <span className="ls-entity-row__lead" aria-hidden="true">
            <DesktopIcon
              name={computerPlatformIcon(computer.machine.platform)}
              size="md"
            />
            <StatusDot
              tone={computer.machine.online ? "online" : "offline"}
              size="sm"
              className="ls-entity-row__status-dot"
            />
          </span>

          <span className="ls-entity-row__title ls-truncate">{displayName}</span>

          <Badge icon={routeBadge.icon} tone={routeBadge.tone}>
            {routeBadge.label}
          </Badge>

          <span className="ls-entity-row__secondary ls-truncate">
            {inlineTelemetry}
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
                <div className="fleet-resource-breakdown">
                  <div className="fleet-resource-breakdown__row">
                    <span className="fleet-resource-breakdown__label">
                      {t("desktop.fleet.memory")}
                    </span>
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
                    <span className="fleet-resource-breakdown__label">
                      {metrics.disk?.path
                        ? `${t("desktop.fleet.disk")} (${shortenHomePath(metrics.disk.path)})`
                        : t("desktop.fleet.disk")}
                    </span>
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
  const gatewayUrl = useStore(engine.state, (s) => s.gateway);
  const [refreshing, setRefreshing] = useState(false);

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
  const subtitle = pureBrowserMode
    ? `${gatewayTitle} ${gatewayUrl} · ${t("desktop.shell.onlineCount", {
        online: onlineCount,
        total: allComputers.length,
      })}`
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

            <Button
              size="md"
              variant="primary"
              leadingIcon="plus"
              onClick={() => setConnectModalOpen(true)}
            >
              {t("desktop.fleet.connectComputer")}
            </Button>
          </div>
        </div>

        {allComputers.length > 0 ? (
          <div className="ls-entity-list" role="list" aria-label={t("desktop.nav.computers")}>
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
        ) : (
          <EmptyState
            icon="computer-pc"
            title={t("desktop.shell.computersEmptyTitle")}
            description={t("desktop.shell.fleetEmpty")}
            actions={
              <Button
                variant="primary"
                leadingIcon="pair-qr"
                onClick={() => setConnectModalOpen(true)}
              >
                {t("desktop.fleet.connectComputer")}
              </Button>
            }
          />
        )}
      </div>
    </div>
  );
}
