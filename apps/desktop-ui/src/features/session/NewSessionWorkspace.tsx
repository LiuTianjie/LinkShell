import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  createSubmissionRequestId,
  isToggleConfigOption,
  resolveSubmissionId,
  type ClientState,
} from "@linkshell/client-core";
import type { AgentInfo, GitInfo, ProjectSummary } from "@linkshell/wire";
import { DESKTOP_LOCAL } from "@/bridge";
import {
  composerAttachments,
  composerDrafts,
  composerPastedDrafts,
  composerPendingSubmissions,
  configToCreate,
  creationOptions,
  draftKeyFor,
  formatOptionValueName,
  isLocalHostUnavailable,
  modelToCreate,
  newSessionDraftMeta,
  reportDesktopError,
  routerStore,
  sessionPreferences,
  useAgentModels,
  useComposerDraft,
  useComposerSendKey,
  useI18n,
  useLocalHostState,
  useNewSessionDraftMeta,
} from "@/core";
import { AgentMark, DesktopIcon } from "@/icons";
import {
  ErrorBoundary,
  Menu,
  MenuItem,
  MenuLabel,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  Tooltip,
} from "@/primitives";
import { LocalHostRecovery } from "../shell/LocalHostRecovery";
import { ApprovalCard } from "./ApprovalQuestionCards";
import { ComposerBox } from "./ComposerBox";
import {
  CachedModelsRefreshChip,
  ComposerEffortPicker,
  ComposerModePicker,
  ComposerModelPicker,
  isEffortConfigOption,
  resolveFastToggleMeta,
} from "./ComposerConfigPickers";
import { DirectoryPickerDialog } from "./DirectoryPickerDialog";
import {
  attachmentsNeedUpload,
  basenameOfPath,
  buildPromptContentBlocks,
  describeActionError,
  formatModelOptionLabel,
  newSessionCommands,
  reportOnFailure,
  resolveSlashExecution,
  revokeAttachmentPreviews,
  shortenHomePath,
  useClientSelector,
  useSessionConnection,
  useSessionCopy,
  useTransientActionError,
  type UploadCall,
} from "./session-helpers";
import "./NewSessionWorkspace.css";

const EMPTY_PROJECTS: ProjectSummary[] = [];
const EMPTY_INTERACTIONS: ClientState["interactions"][string] = [];

function isUsableAgent(entry: AgentInfo): boolean {
  return (
    entry.installed &&
    !entry.problem &&
    entry.auth?.state !== "missing" &&
    entry.tier !== "terminal"
  );
}

/**
 * Splits a shortened display path (e.g. `~/claude-remote` or `/Volumes/m4/Projects/foo`)
 * into a shrinkable muted parent prefix and an always-readable leaf folder name while
 * keeping concatenated `textContent` identical to the original shortened path.
 */
function splitDisplayPath(displayPath: string): { parent: string; name: string } {
  const trimmed = displayPath.replace(/[\\/]+$/, "");
  if (!trimmed) return { parent: "", name: displayPath };
  const lastSep = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (lastSep < 0 || lastSep === trimmed.length - 1) {
    return { parent: "", name: displayPath };
  }
  return {
    parent: displayPath.slice(0, lastSep + 1),
    name: displayPath.slice(lastSep + 1),
  };
}

interface NewSessionWorkspaceProps {
  computerKey: string;
  initialCwd?: string;
}

export function NewSessionWorkspace({
  computerKey,
  initialCwd,
}: NewSessionWorkspaceProps) {
  const { locale, t } = useI18n();
  const copy = useSessionCopy();
  const sendKeyMode = useComposerSendKey();
  const mgmt = useLocalHostState();
  const newSessionCommandItems = useMemo(
    () => newSessionCommands(copy, locale),
    [copy, locale],
  );
  const connection = useSessionConnection(computerKey);

  const online = useClientSelector(connection, (s) => s.status === "online", false);
  const machine = useClientSelector(connection, (s) => s.machine, undefined);
  const projects = useClientSelector(connection, (s) => s.projects, EMPTY_PROJECTS);
  const remembered = useMemo(
    () => sessionPreferences.read(machine?.machineId),
    [machine?.machineId],
  );

  const [agentOverride, setAgentOverride] = useState<{
    machineId?: string;
    agent: string;
  }>();

  const preferredAgentId =
    agentOverride?.machineId === machine?.machineId
      ? agentOverride?.agent ?? remembered.agent
      : remembered.agent;

  const selectedAgent =
    machine?.agents.find((a) => a.id === preferredAgentId && isUsableAgent(a)) ??
    machine?.agents.find(isUsableAgent) ??
    machine?.agents[0];

  const agentId = selectedAgent?.id ?? "";
  const usable = Boolean(selectedAgent && isUsableAgent(selectedAgent));

  const selectAgent = (nextAgentId: string) => {
    setAgentOverride({ machineId: machine?.machineId, agent: nextAgentId });
    sessionPreferences.remember(machine?.machineId, nextAgentId);
  };

  const { meta: draftMeta, updateMeta: updateDraftMeta } = useNewSessionDraftMeta(computerKey);
  const [localOverrideCwd, setLocalOverrideCwd] = useState<string | undefined>(undefined);
  const lastInitialCwdRef = useRef<string | undefined>(initialCwd);
  useEffect(() => {
    if (initialCwd !== undefined) {
      lastInitialCwdRef.current = initialCwd;
      setLocalOverrideCwd(undefined);
      const prev = newSessionDraftMeta.getState().read(computerKey);
      updateDraftMeta({
        cwd: initialCwd,
        ...(initialCwd !== prev.cwd ? { worktree: false } : {}),
      });
    }
  }, [computerKey, initialCwd, updateDraftMeta]);

  const setExplicitCwd = useCallback(
    (nextCwd: string) => {
      setLocalOverrideCwd(nextCwd);
      const prev = newSessionDraftMeta.getState().read(computerKey);
      updateDraftMeta({
        cwd: nextCwd,
        worktree: nextCwd === prev.cwd ? prev.worktree : false,
      });
    },
    [computerKey, updateDraftMeta],
  );

  const explicitCwd =
    localOverrideCwd ??
    (initialCwd !== undefined && lastInitialCwdRef.current === initialCwd
      ? initialCwd
      : draftMeta.cwd);

  const cwd = explicitCwd ?? machine?.home ?? projects[0]?.cwd ?? "";

  const worktree = Boolean(draftMeta.worktree);
  const setWorktree = useCallback(
    (change: boolean | ((prev: boolean) => boolean)) => {
      const prev = Boolean(newSessionDraftMeta.getState().read(computerKey).worktree);
      const next = typeof change === "function" ? change(prev) : change;
      updateDraftMeta({ worktree: next });
    },
    [computerKey, updateDraftMeta],
  );
  const [dirDialogOpen, setDirDialogOpen] = useState(false);
  const [showUnavailableAgents, setShowUnavailableAgents] = useState(false);
  const [gitInfo, setGitInfo] = useState<GitInfo | undefined>();

  useEffect(() => {
    const trimmed = cwd.trim();
    if (!connection || !online || !trimmed) {
      setGitInfo(undefined);
      return;
    }
    let alive = true;
    void connection.store
      .getState()
      .gitInfo(trimmed)
      .then((info) => {
        if (alive) setGitInfo(info);
      })
      .catch(() => {
        if (alive) setGitInfo(undefined);
      });
    return () => {
      alive = false;
    };
  }, [connection, cwd, online]);

  const [pickedModelState, setPickedModelState] = useState<{
    agent: string;
    model: string;
  }>();
  const [pickedConfigState, setPickedConfigState] = useState<{
    key: string;
    values: Record<string, string>;
  }>();
  const [modelsRevision, setModelsRevision] = useState(0);
  const [modelsForceRefresh, setModelsForceRefresh] = useState(0);

  const rememberedAgent = remembered.agents[agentId];
  const pickedModelForQuery =
    pickedModelState?.agent === agentId
      ? pickedModelState.model
      : rememberedAgent?.model;

  const listedModels = useAgentModels(
    connection?.store,
    agentId,
    cwd,
    online && usable,
    pickedModelForQuery,
    modelsRevision,
    modelsForceRefresh,
  );

  // If the agent's provider/config changed since the last saved preference, drop the stale
  // remembered model/config and immediately adopt the new provider's default.
  const staleRememberedProvider = Boolean(
    rememberedAgent?.configEpoch &&
      listedModels?.configEpoch &&
      rememberedAgent.configEpoch !== listedModels.configEpoch,
  );
  const pickedModel =
    pickedModelState?.agent === agentId
      ? pickedModelState.model
      : staleRememberedProvider
        ? undefined
        : rememberedAgent?.model;

  const validatedModel = modelToCreate(listedModels, pickedModel);
  const shownModel = listedModels?.models.find(
    (entry) => entry.value === (validatedModel ?? listedModels.current),
  );

  const configScopeKey = JSON.stringify([agentId, cwd.trim()]);
  const rememberedConfig = staleRememberedProvider ? undefined : rememberedAgent?.config;
  const effectivePickedConfig = useMemo(
    () => ({
      ...rememberedConfig,
      ...(pickedConfigState?.key === configScopeKey ? pickedConfigState.values : {}),
    }),
    [configScopeKey, pickedConfigState, rememberedConfig],
  );

  const options = useMemo(
    () => creationOptions(listedModels?.config, effectivePickedConfig),
    [effectivePickedConfig, listedModels?.config],
  );

  const modeOption = useMemo(
    () => options.find((opt) => opt.category === "mode" && !isToggleConfigOption(opt)),
    [options],
  );

  const fastToggleOption = useMemo(
    () => options.find((opt) => resolveFastToggleMeta(opt) !== null),
    [options],
  );

  const { primaryOptions, foldedToggles, combinedEffortOption } = useMemo(() => {
    const toggles: typeof options = [];
    const primary: typeof options = [];
    for (const opt of options) {
      if (modeOption && isToggleConfigOption(opt)) toggles.push(opt);
      else primary.push(opt);
    }
    const hasModelPicker = Boolean(listedModels && listedModels.models.length > 0);
    const pairedEffort = hasModelPicker
      ? primary.find((opt) => isEffortConfigOption(opt))
      : undefined;
    const visiblePrimary = pairedEffort
      ? primary.filter((opt) => opt.id !== pairedEffort.id)
      : primary;
    return {
      primaryOptions: visiblePrimary,
      foldedToggles: toggles,
      combinedEffortOption: pairedEffort,
    };
  }, [listedModels, modeOption, options]);

  const updateConfigOption = useCallback(
    (optionId: string, value: string) => {
      setPickedConfigState({
        key: configScopeKey,
        values: { ...effectivePickedConfig, [optionId]: value },
      });
      sessionPreferences.remember(machine?.machineId, agentId, {
        config: { [optionId]: value },
        ...(listedModels?.configEpoch ? { configEpoch: listedModels.configEpoch } : {}),
      });
    },
    [agentId, configScopeKey, effectivePickedConfig, listedModels?.configEpoch, machine?.machineId],
  );

  const handleCycleMode = useCallback(() => {
    if (!modeOption || modeOption.values.length < 2) return;
    const currentIdx = modeOption.values.findIndex((v) => v.value === modeOption.current);
    const next = modeOption.values[(currentIdx + 1) % modeOption.values.length];
    if (next) updateConfigOption(modeOption.id, next.value);
  }, [modeOption, updateConfigOption]);

  // Composer draft & attachments (persisted across route switches per computer)
  const draftKey = draftKeyFor(computerKey, "new");
  const {
    text,
    setText,
    clearSubmitted,
    pastedBlocks,
    setPastedBlocks,
    attachments,
    setAttachments,
    setPendingSubmission,
    clearPendingSubmission,
  } = useComposerDraft(draftKey);
  const [creating, setCreating] = useState(false);
  const {
    error: createError,
    setError: setCreateError,
    clearError: clearCreateError,
  } = useTransientActionError({
    ready: online,
    readReadyNow: () => Boolean(connection && connection.store.getState().status === "online"),
    resetKey: computerKey,
  });

  const aliveRef = useRef(true);
  const uploadCacheRef = useRef(new Map<string, string>());
  const createRequestRef = useRef<{ signature: string; requestId: string } | undefined>(undefined);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  // Only the chosen agent's list: the map changes whenever any session asks something.
  const preSessionInteractions = useClientSelector(
    connection,
    (s) => (agentId ? s.interactions[agentId] : undefined) ?? EMPTY_INTERACTIONS,
    EMPTY_INTERACTIONS,
  );

  /**
   * CRITICAL E2E & UX INVARIANT (`apps/windows/scripts/model-ui-e2e.mjs`):
   * `button[aria-label="开始会话"]` MUST be enabled even when `textarea[aria-label="任务描述"]`
   * is empty! When prompt + attachments + pastedBlocks are empty, `createSession` is called with
   * `prompt: undefined` (omitted) and ZERO `sessions.send` / `sessions.prompt` calls!
   */
  const canStartSession =
    Boolean(connection) &&
    online &&
    usable &&
    Boolean(cwd.trim()) &&
    !creating;

  const handleStartSession = async () => {
    if (!connection || !canStartSession) return;
    clearCreateError();

    let effectiveText = text;
    if (attachments.length === 0 && pastedBlocks.length === 0 && text.trim()) {
      const slash = resolveSlashExecution({
        text,
        commands: newSessionCommandItems,
        agent: agentId,
        locale,
      });
      if (slash.kind === "error") {
        setCreateError(slash.message);
        return;
      }
      if (slash.kind === "execute" && slash.action === "clear_draft") {
        clearSubmitted(text);
        clearPendingSubmission();
        setPastedBlocks([]);
        revokeAttachmentPreviews(attachments);
        setAttachments([]);
        return;
      }
      if (slash.kind === "passthrough") {
        effectiveText = slash.text;
      }
    }

    const trimmedCwd = cwd.trim();
    const useWorktree = worktree && Boolean(gitInfo);
    const submittedText = text;
    const currentAttachments = attachments;
    const currentPasted = pastedBlocks;
    const hasPromptContent =
      Boolean(effectiveText.trim()) ||
      currentAttachments.length > 0 ||
      currentPasted.length > 0;
    const capabilities = selectedAgent?.capabilities;
    const callUpload: UploadCall = (params, timeoutMs) =>
      connection.link.call("fs.upload", params, timeoutMs);
    const clearComposer = (options?: { preserveAttachmentPreviews?: boolean }) => {
      clearPendingSubmission();
      createRequestRef.current = undefined;
      clearSubmitted(submittedText);
      setPastedBlocks([]);
      if (!options?.preserveAttachmentPreviews) {
        revokeAttachmentPreviews(currentAttachments);
      }
      setAttachments([]);
      updateDraftMeta({ worktree: false });
    };

    const resolveCreateRequestId = (signature: string): string => {
      if (createRequestRef.current?.signature === signature) {
        return createRequestRef.current.requestId;
      }
      const next = createSubmissionRequestId(crypto.randomUUID());
      createRequestRef.current = { signature, requestId: next };
      return next;
    };

    setCreating(true);
    try {
      const configPayload = configToCreate(listedModels?.config, effectivePickedConfig);
      const sessionSignature = JSON.stringify([
        agentId,
        trimmedCwd,
        useWorktree,
        validatedModel ?? "",
        configPayload ?? {},
      ]);

      // Files have to land inside the new worktree, so it is created first and the message follows.
      if (useWorktree && hasPromptContent && attachmentsNeedUpload(currentAttachments, capabilities)) {
        const requestId = resolveCreateRequestId(sessionSignature);
        const created = await connection.store.getState().createSession({
          agent: agentId,
          cwd: trimmedCwd,
          worktree: true,
          requestId,
          model: validatedModel,
          config: configPayload,
        });
        createRequestRef.current = undefined;
        // From here on the session exists: whatever happens to the message, a retry must not
        // create a second one, so the person is taken to it and the message is handled there.
        try {
          const blocks = await buildPromptContentBlocks({
            text: effectiveText,
            pastedBlocks: currentPasted,
            attachments: currentAttachments,
            capabilities,
            uploadDir: created.cwd,
            uploadCache: uploadCacheRef.current,
            callUpload,
            locale,
          });
          if (blocks.length > 0) {
            const { submission } = resolveSubmissionId(
              composerPendingSubmissions.getState().read(draftKey),
              blocks,
              () => crypto.randomUUID(),
            );
            setPendingSubmission(submission);
            // A failed delivery stays in the new session's timeline with its own retry.
            reportOnFailure(
              connection.store
                .getState()
                .send(created.id, blocks, { clientMessageId: submission.clientMessageId }),
            );
          }
          clearComposer();
        } catch (error) {
          const targetDraftKey = draftKeyFor(computerKey, created.id);
          composerDrafts.getState().update(targetDraftKey, submittedText);
          if (currentPasted.length > 0) {
            composerPastedDrafts.getState().update(targetDraftKey, currentPasted);
          }
          if (currentAttachments.length > 0) {
            composerAttachments.getState().update(targetDraftKey, currentAttachments);
          }
          clearComposer({ preserveAttachmentPreviews: currentAttachments.length > 0 });
          reportDesktopError(
            new Error(
              copy.firstMessageNotSent(describeActionError(error, copy.actionFailed, locale)),
            ),
          );
        }
        routerStore.getState().openSession(computerKey, created.id);
        return;
      }

      let promptBlocks = undefined;
      if (hasPromptContent) {
        const built = await buildPromptContentBlocks({
          text: effectiveText,
          pastedBlocks: currentPasted,
          attachments: currentAttachments,
          capabilities,
          uploadDir: trimmedCwd,
          uploadCache: uploadCacheRef.current,
          callUpload,
          locale,
        });
        if (built.length > 0) promptBlocks = built;
      }

      // U1 Retry Idempotency: unedited retry reuses both `clientMessageId` and `requestId`.
      let clientMessageId: string | undefined;
      let requestId: string;
      if (promptBlocks) {
        const { submission } = resolveSubmissionId(
          composerPendingSubmissions.getState().read(draftKey),
          promptBlocks,
          () => crypto.randomUUID(),
        );
        setPendingSubmission(submission);
        clientMessageId = submission.clientMessageId;
        requestId = createSubmissionRequestId(submission.clientMessageId);
      } else {
        requestId = resolveCreateRequestId(sessionSignature);
      }

      const created = await connection.store.getState().createSession({
        agent: agentId,
        cwd: trimmedCwd,
        requestId,
        ...(promptBlocks ? { prompt: promptBlocks, clientMessageId } : {}),
        ...(useWorktree ? { worktree: true } : {}),
        ...(validatedModel ? { model: validatedModel } : {}),
        ...(configPayload ? { config: configPayload } : {}),
      });

      if (hasPromptContent) clearComposer();
      else createRequestRef.current = undefined;

      routerStore.getState().openSession(computerKey, created.id);
    } catch (error) {
      if (aliveRef.current) {
        setCreateError(describeActionError(error, copy.actionFailed, locale), { source: error });
      }
    } finally {
      if (aliveRef.current) setCreating(false);
    }
  };

  const recentProjects = useMemo(() => projects.slice(0, 5), [projects]);

  const { usableAgents, unavailableAgents } = useMemo(() => {
    const all = machine?.agents ?? [];
    const ready: AgentInfo[] = [];
    const unavailable: AgentInfo[] = [];
    for (const entry of all) {
      if (isUsableAgent(entry)) ready.push(entry);
      else unavailable.push(entry);
    }
    return { usableAgents: ready, unavailableAgents: unavailable };
  }, [machine?.agents]);

  const unavailableReason = useCallback(
    (entry: AgentInfo) =>
      !entry.installed
        ? copy.agentUnavailable
        : entry.auth?.state === "missing"
          ? entry.auth.hint || copy.agentUnavailable
          : entry.problem || copy.agentUnavailable,
    [copy.agentUnavailable],
  );

  // An agent that can't start here yet: its page says why and how to fix it.
  const setUpAgent = useCallback(
    (id: string) => routerStore.getState().navigate({ kind: "agents", computerKey, agentId: id }),
    [computerKey],
  );

  const displayPath = shortenHomePath(cwd, machine?.home);
  const pathParts = useMemo(
    () => (displayPath ? splitDisplayPath(displayPath) : { parent: "", name: copy.selectDirectory }),
    [copy.selectDirectory, displayPath],
  );

  if (!connection && computerKey === DESKTOP_LOCAL && isLocalHostUnavailable(mgmt)) {
    return (
      <div className="ls-new-session ls-new-session--placeholder">
        <LocalHostRecovery compact />
      </div>
    );
  }

  return (
    <div className="ls-new-session ls-start">
      <ErrorBoundary resetKeys={[computerKey, cwd]}>
      <div className="ls-start-stage">
        <div className="ls-start-header">
          <header className="ls-start-hero">
            <span className="ls-start-mark" aria-hidden="true">
              {agentId ? (
                <span className="ls-start-agent-emblem">
                  <AgentMark agent={agentId} size={26} />
                </span>
              ) : (
                <img
                  src="/favicon.png"
                  alt=""
                  draggable={false}
                  width={32}
                  height={32}
                  data-icon="linkshell-mark"
                  className="desktop-sidebar-brand__logo desktop-sidebar-brand__logo--hero"
                />
              )}
            </span>
            <h1 className="ls-start-heading">{copy.newSessionHeading}</h1>
          </header>

          {/* Centered Agent Selector — cleanly separated from composer and workspace target */}
          {machine && machine.agents.length > 0 ? (
            <div className="ls-start-agent-bar">
              {usableAgents.length > 0 && usableAgents.length <= 5 ? (
                <div
                  className="ls-start-agent-strip"
                  role="radiogroup"
                  aria-label={t("desktop.composer.agent")}
                  onKeyDown={(event) => {
                    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
                    const idx = usableAgents.findIndex((a) => a.id === agentId);
                    if (idx < 0) return;
                    event.preventDefault();
                    const delta = event.key === "ArrowRight" ? 1 : -1;
                    const next = usableAgents[(idx + delta + usableAgents.length) % usableAgents.length];
                    if (next) {
                      selectAgent(next.id);
                      const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]');
                      buttons[(idx + delta + usableAgents.length) % usableAgents.length]?.focus();
                    }
                  }}
                >
                  <span
                    className="ls-start-agent-strip__indicator"
                    aria-hidden="true"
                  />
                  {usableAgents.map((entry) => {
                    const isSelected = entry.id === agentId;
                    return (
                      <button
                        key={entry.id}
                        type="button"
                        role="radio"
                        tabIndex={isSelected ? 0 : -1}
                        aria-checked={isSelected}
                        className="ls-start-agent-pill"
                        data-selected={isSelected ? "true" : undefined}
                        onClick={() => selectAgent(entry.id)}
                      >
                        <AgentMark agent={entry.id} size={14} />
                        <span>{entry.label}</span>
                      </button>
                    );
                  })}
                </div>
              ) : usableAgents.length > 5 ? (
                <Menu
                  className="ls-start-agent-menu"
                  placement="bottom-start"
                  label={t("desktop.composer.agent")}
                  onOpenChange={(nextOpen) => {
                    if (!nextOpen) setShowUnavailableAgents(false);
                  }}
                  trigger={
                    <button
                      type="button"
                      className="ls-start-agent-trigger"
                      aria-label={t("desktop.composer.agent")}
                      disabled={creating}
                    >
                      {agentId ? <AgentMark agent={agentId} size={14} /> : null}
                      <span>{selectedAgent?.label ?? t("desktop.composer.agent")}</span>
                      <DesktopIcon name="chevron-down" size="xs" />
                    </button>
                  }
                >
                  <MenuLabel>{t("desktop.composer.agent")}</MenuLabel>
                  <MenuRadioGroup value={agentId} onValueChange={selectAgent}>
                    {usableAgents.map((entry) => (
                      <MenuRadioItem
                        key={entry.id}
                        value={entry.id}
                        icon={<AgentMark agent={entry.id} size={14} />}
                      >
                        <span className="ls-start-agent-option">
                          <span>{entry.label}</span>
                          {entry.version ? (
                            <small className="ls-start-agent-option__meta">
                              {entry.version}
                            </small>
                          ) : null}
                        </span>
                      </MenuRadioItem>
                    ))}
                  </MenuRadioGroup>
                  {unavailableAgents.length > 0 ? (
                    <>
                      <MenuSeparator />
                      <MenuItem
                        keepOpen
                        icon={showUnavailableAgents ? "chevron-down" : "chevron-right"}
                        onSelect={() => setShowUnavailableAgents((prev) => !prev)}
                      >
                        {t("desktop.composer.moreAgents", {
                          count: unavailableAgents.length,
                        })}
                      </MenuItem>
                      {showUnavailableAgents
                        ? unavailableAgents.map((entry) => (
                            <MenuItem
                              key={entry.id}
                              icon={<AgentMark agent={entry.id} size={14} />}
                              onSelect={() => setUpAgent(entry.id)}
                            >
                              <span className="ls-start-agent-option">
                                <span>{entry.label}</span>
                                <small className="ls-start-agent-option__meta">
                                  {unavailableReason(entry)}
                                </small>
                              </span>
                            </MenuItem>
                          ))
                        : null}
                    </>
                  ) : null}
                </Menu>
              ) : (
                <span className="ls-start-note">{copy.noAgentsInstalled}</span>
              )}

              {usableAgents.length <= 5 && unavailableAgents.length > 0 ? (
                <Menu
                  className="ls-start-agent-menu"
                  placement="bottom-end"
                  label={t("desktop.composer.unavailableAgentsLabel")}
                  trigger={
                    <button
                      type="button"
                      className="ls-start-more-agents"
                      aria-label={t("desktop.composer.moreAgents", {
                        count: unavailableAgents.length,
                      })}
                      title={t("desktop.composer.moreAgents", {
                        count: unavailableAgents.length,
                      })}
                    >
                      <span className="tabular-nums">+{unavailableAgents.length}</span>
                      <DesktopIcon name="chevron-down" size="xs" />
                    </button>
                  }
                >
                  <MenuLabel>{t("desktop.composer.unavailableAgentsLabel")}</MenuLabel>
                  {unavailableAgents.map((entry) => (
                    <MenuItem
                      key={entry.id}
                      icon={<AgentMark agent={entry.id} size={14} />}
                      onSelect={() => setUpAgent(entry.id)}
                    >
                      <span className="ls-start-agent-option">
                        <span>{entry.label}</span>
                        <small className="ls-start-agent-option__meta">
                          {unavailableReason(entry)}
                        </small>
                      </span>
                    </MenuItem>
                  ))}
                </Menu>
              ) : null}
            </div>
          ) : (
            <div className="ls-start-note">
              {!online ? <DesktopIcon name="spinner" size="xs" /> : null}
              <span>{online ? copy.noAgentsInstalled : copy.connectingComputer}</span>
            </div>
          )}
        </div>

        {/* Pre-session ACP auth / elicitation cards */}
        {connection &&
          preSessionInteractions.map((interaction) => (
            <ApprovalCard
              key={interaction.requestId}
              permission={interaction}
              connection={connection}
              agent={agentId}
              cwd={cwd}
            />
          ))}

        {/* Pure Composer Surface — clean writing area & bottom controls, zero header clutter */}
        <ComposerBox
          value={text}
          onChange={(next) => {
            setText(next);
            clearCreateError();
          }}
          placeholder={copy.composerPlaceholder}
          textareaAriaLabel={copy.taskLabel}
          disabled={!online || !usable || creating}
          connection={connection}
          cwd={cwd}
          commands={newSessionCommandItems}
          attachments={attachments}
          onAddAttachments={(added) => {
            setAttachments((prev) => [...prev, ...added]);
            clearCreateError();
          }}
          onRemoveAttachment={(id) => {
            setAttachments((prev) => {
              const found = prev.find((a) => a.id === id);
              if (found) revokeAttachmentPreviews([found]);
              return prev.filter((a) => a.id !== id);
            });
            clearCreateError();
          }}
          pastedBlocks={pastedBlocks}
          onAddPastedBlock={(block) => {
            setPastedBlocks((prev) => [...prev, block]);
            clearCreateError();
          }}
          onExpandPastedBlock={(id) => {
            const found = pastedBlocks.find((b) => b.id === id);
            if (!found) return;
            setPastedBlocks((prev) => prev.filter((b) => b.id !== id));
            setText((curr) => (curr ? `${curr}\n${found.text}` : found.text));
            clearCreateError();
          }}
          onRemovePastedBlock={(id) => {
            setPastedBlocks((prev) => prev.filter((b) => b.id !== id));
            clearCreateError();
          }}
          onSubmit={() => void handleStartSession()}
          onCycleMode={modeOption ? handleCycleMode : undefined}
          autoFocus
          leftControls={
            <>
              {/* Mandatory E2E Model Picker:
                  button[aria-label="选择模型"] -> .new-session-menu[data-state="open"] [role="menuitemradio"] -> .new-session-option > span */}
              {online && usable && !listedModels && (
                <span className="ls-composer-chip" role="status">
                  <DesktopIcon name="spinner" size="xs" />
                  <span>{copy.loadingModels}</span>
                </span>
              )}

              {listedModels?.error && (
                <button
                  type="button"
                  className="ls-composer-chip"
                  disabled={creating || Boolean(listedModels.refreshing)}
                  onClick={() => setModelsForceRefresh((v) => v + 1)}
                >
                  <DesktopIcon name={listedModels.refreshing ? "spinner" : "refresh"} size="xs" />
                  <span>{listedModels.refreshing ? copy.fetchingModels : copy.retryModels}</span>
                </button>
              )}

              {listedModels && listedModels.models.length === 0 && !listedModels.error && (
                <button
                  type="button"
                  className={
                    listedModels.cached
                      ? "ls-composer-chip ls-composer-chip--cached"
                      : "ls-composer-chip"
                  }
                  disabled={creating || Boolean(listedModels.refreshing)}
                  title={
                    listedModels.cached
                      ? listedModels.canLaunch
                        ? copy.modelsOfflineLaunchHint
                        : copy.modelsCachedRefreshHint
                      : copy.refreshModels
                  }
                  onClick={() => setModelsForceRefresh((v) => v + 1)}
                >
                  {listedModels.refreshing ? (
                    <DesktopIcon name="spinner" size="xs" />
                  ) : agentId ? (
                    <AgentMark agent={agentId} size={13} />
                  ) : (
                    <DesktopIcon name="cpu" size="xs" />
                  )}
                  <span>
                    {listedModels.refreshing
                      ? copy.fetchingModels
                      : listedModels.cached
                        ? copy.modelsNotRunningAction
                        : copy.defaultModel}
                  </span>
                  {listedModels.cached && !listedModels.refreshing ? (
                    <DesktopIcon
                      name="refresh"
                      size="xs"
                      className="ls-composer-chip__refresh-icon"
                    />
                  ) : null}
                </button>
              )}

              {Boolean(listedModels && listedModels.models.length > 0) && (
                <>
                  <ComposerModelPicker
                    agent={agentId}
                    locale={locale}
                    menuClassName="new-session-menu"
                    optionClassName="new-session-option"
                    triggerClassName="ls-composer-chip"
                    triggerAriaLabel="选择模型"
                    heading={t("desktop.composer.model")}
                    currentValue={shownModel?.value ?? ""}
                    currentLabel={
                      shownModel ? formatModelOptionLabel(shownModel, locale) : copy.defaultModel
                    }
                    defaultBadgeLabel={formatOptionValueName("default", locale)}
                    refreshLabel={copy.refreshModels}
                    quotas={listedModels?.quotas}
                    cached={listedModels?.cached}
                    cachedAt={listedModels?.cachedAt}
                    canLaunch={listedModels?.canLaunch}
                    refreshing={listedModels?.refreshing}
                    disabled={creating}
                    effort={
                      combinedEffortOption
                        ? {
                            option: combinedEffortOption,
                            locale,
                            fastToggle: fastToggleOption,
                            onSelectFastValue: fastToggleOption
                              ? (nextVal) => updateConfigOption(fastToggleOption.id, nextVal)
                              : undefined,
                            onSelect: (val) => updateConfigOption(combinedEffortOption.id, val),
                          }
                        : undefined
                    }
                    entries={listedModels!.models.map((entry) => {
                      const label = formatModelOptionLabel(entry, locale);
                      const defaultTag = formatOptionValueName("default", locale);
                      return {
                        value: entry.value,
                        label,
                        description: entry.description,
                        badge: entry.badge,
                        group: entry.group,
                        isDefault:
                          entry.value === listedModels!.current && !label.startsWith(defaultTag),
                      };
                    })}
                    onRefresh={online ? () => setModelsForceRefresh((v) => v + 1) : undefined}
                    onOpen={online ? () => setModelsRevision((v) => v + 1) : undefined}
                    onSelect={(value) => {
                      setPickedModelState({ agent: agentId, model: value });
                      sessionPreferences.remember(machine?.machineId, agentId, {
                        model: value,
                        ...(listedModels?.configEpoch ? { configEpoch: listedModels.configEpoch } : {}),
                      });
                    }}
                  />
                  {listedModels?.cached && online ? (
                    <CachedModelsRefreshChip
                      label={copy.cachedModelsChip}
                      fetchingLabel={copy.fetchingModels}
                      title={
                        listedModels.canLaunch
                          ? copy.modelsOfflineLaunchHint
                          : copy.modelsCachedRefreshHint
                      }
                      refreshing={listedModels.refreshing}
                      disabled={creating}
                      onRefresh={() => setModelsForceRefresh((v) => v + 1)}
                    />
                  ) : null}
                </>
              )}

              {/* Pre-session Mode & Reasoning Effort pickers */}
              {primaryOptions.map((option) =>
                isEffortConfigOption(option) ? (
                  <ComposerEffortPicker
                    key={option.id}
                    agent={agentId}
                    modelLabel={
                      shownModel ? formatModelOptionLabel(shownModel, locale) : undefined
                    }
                    fastToggle={fastToggleOption}
                    onSelectFastValue={
                      fastToggleOption
                        ? (nextVal) => updateConfigOption(fastToggleOption.id, nextVal)
                        : undefined
                    }
                    modelSwitch={
                      listedModels && listedModels.models.length > 1
                        ? {
                            heading: t("desktop.composer.model"),
                            currentValue: shownModel?.value ?? "",
                            currentLabel: shownModel
                              ? formatModelOptionLabel(shownModel, locale)
                              : copy.defaultModel,
                            defaultBadgeLabel: formatOptionValueName("default", locale),
                            refreshLabel: copy.refreshModels,
                            optionClassName: "new-session-option",
                            entries: listedModels.models.map((entry) => {
                              const label = formatModelOptionLabel(entry, locale);
                              const defaultTag = formatOptionValueName("default", locale);
                              return {
                                value: entry.value,
                                label,
                                description: entry.description,
                                badge: entry.badge,
                                group: entry.group,
                                isDefault:
                                  entry.value === listedModels.current &&
                                  !label.startsWith(defaultTag),
                              };
                            }),
                            onRefresh: online ? () => setModelsForceRefresh((v) => v + 1) : undefined,
                            onSelect: (value) => {
                              setPickedModelState({ agent: agentId, model: value });
                              sessionPreferences.remember(machine?.machineId, agentId, {
                                model: value,
                                ...(listedModels.configEpoch
                                  ? { configEpoch: listedModels.configEpoch }
                                  : {}),
                              });
                            },
                          }
                        : undefined
                    }
                    menuClassName="new-session-menu"
                    triggerClassName="ls-composer-chip"
                    option={option}
                    locale={locale}
                    disabled={creating}
                    onSelect={(val) => updateConfigOption(option.id, val)}
                  />
                ) : (
                  <ComposerModePicker
                    key={option.id}
                    menuClassName="new-session-menu"
                    optionClassName="new-session-option"
                    triggerClassName="ls-composer-chip"
                    option={option}
                    toggles={option.id === modeOption?.id ? foldedToggles : undefined}
                    togglesLabel={t("desktop.composer.modeToggles")}
                    locale={locale}
                    disabled={creating}
                    onSelect={(val) => updateConfigOption(option.id, val)}
                    onToggleOption={(toggleOpt, nextOn) =>
                      updateConfigOption(toggleOpt.id, nextOn ? "on" : "off")
                    }
                  />
                ),
              )}
            </>
          }
          rightControls={
            <Tooltip
              content={copy.startSessionLabel}
              shortcut={sendKeyMode === "mod-enter" ? "Mod+Enter" : "Enter"}
            >
              <button
                type="button"
                className="ls-composer-send-btn"
                aria-label="开始会话"
                disabled={!canStartSession}
                onClick={() => void handleStartSession()}
              >
                {creating ? (
                  <DesktopIcon name="spinner" size="sm" />
                ) : (
                  <DesktopIcon name="arrow-up" size="sm" />
                )}
              </button>
            </Tooltip>
          }
        />

        {/* Structured Workspace Target Bar + Connected Recent Projects Shelf */}
        <div className="ls-start-workspace-footer">
          <div className="ls-start-context-bar">
            <button
              type="button"
              className="ls-start-context-chip ls-start-folder-chip"
              aria-label={copy.workspaceFolderLabel}
              onClick={() => setDirDialogOpen(true)}
              title={cwd}
            >
              <DesktopIcon name="folder-open" size="xs" />
              <span className="ls-start-context-path">
                {pathParts.parent ? (
                  <span className="ls-start-context-dir">{pathParts.parent}</span>
                ) : null}
                <span className="ls-start-context-name">{pathParts.name}</span>
              </span>
              <DesktopIcon name="chevron-down" size="xs" className="ls-start-chevron" />
            </button>

            {gitInfo ? (
              <div className="ls-start-git-group">
                <span className="ls-start-branch" title={gitInfo.root}>
                  <DesktopIcon name="git-branch" size="xs" />
                  <span>{gitInfo.branch ?? gitInfo.head ?? "HEAD"}</span>
                </span>

                <Tooltip
                  content={`${t("desktop.composer.startInWorktree")} · ${gitInfo.dirty ? copy.worktreeHintDirty : copy.worktreeHintClean}`}
                >
                  <button
                    type="button"
                    className="ls-start-context-chip ls-start-worktree-chip"
                    data-active={worktree ? "true" : undefined}
                    aria-pressed={worktree}
                    aria-label={t("desktop.composer.startInWorktree")}
                    onClick={() => setWorktree((v) => !v)}
                  >
                    <DesktopIcon name="worktree" size="xs" />
                    <span>{copy.worktreeChipLabel}</span>
                  </button>
                </Tooltip>
              </div>
            ) : null}
          </div>

          {gitInfo && worktree ? (
            <p
              className="ls-start-worktree-hint"
              data-dirty={gitInfo.dirty ? "true" : undefined}
              role="note"
            >
              {gitInfo.dirty ? copy.worktreeHintDirty : copy.worktreeHintClean}
            </p>
          ) : null}

          {recentProjects.length > 0 ? (
            <div className="ls-start-recent" aria-label={copy.recentProjects}>
              <span className="ls-start-recent-label">{copy.recentProjects}</span>
              <div className="ls-start-recent-list">
                {recentProjects.map((proj) => {
                  const active = proj.cwd === cwd;
                  return (
                    <button
                      key={proj.cwd}
                      type="button"
                      className="ls-start-recent-chip"
                      data-active={active ? "true" : undefined}
                      onClick={() => setExplicitCwd(proj.cwd)}
                      title={proj.cwd}
                    >
                      <DesktopIcon name="folder" size="xs" />
                      <span>{proj.name || basenameOfPath(proj.cwd)}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}
        </div>

        {listedModels?.error && (
          <div className="ls-composer-send-error" role="alert">
            {describeActionError(listedModels.error, copy.actionFailed, locale)}
          </div>
        )}

        {createError && (
          <div className="ls-composer-send-error" role="alert">
            {createError}
          </div>
        )}
      </div>
      </ErrorBoundary>

      <DirectoryPickerDialog
        open={dirDialogOpen}
        onOpenChange={setDirDialogOpen}
        connection={connection}
        initialPath={cwd}
        onSelect={(pickedPath) => setExplicitCwd(pickedPath)}
      />
    </div>
  );
}
