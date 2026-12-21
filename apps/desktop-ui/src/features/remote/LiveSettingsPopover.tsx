import { useEffect, useState, type FormEvent, type JSX } from "react";
import { useStore } from "zustand";
import {
  resolveDisplayProfiles,
  type LiveController,
} from "../../core/live-store";
import { useI18n } from "../../core/i18n";
import {
  Button,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Select,
  StatusDot,
} from "../../primitives";
import { getLiveCopy } from "./live-copy";

export interface LiveSettingsPopoverProps {
  controller: LiveController;
  triggerLabel: string;
}

const BUDGET_PRESETS = ["0.5", "1", "2", "5", "10"] as const;

export function LiveSettingsPopover({
  controller,
  triggerLabel,
}: LiveSettingsPopoverProps): JSX.Element {
  const { locale } = useI18n();
  const copy = getLiveCopy(locale);
  const state = useStore(controller.store);
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [savedNotice, setSavedNotice] = useState(false);
  const [memoryDraft, setMemoryDraft] = useState(state.memory?.markdown ?? "");
  const [memoryDirty, setMemoryDirty] = useState(false);
  const [memoryBookmarks, setMemoryBookmarks] = useState(state.memory?.includeBookmarks ?? false);
  const [memorySavedNotice, setMemorySavedNotice] = useState(false);

  useEffect(() => {
    if (!memoryDirty) {
      setMemoryDraft(state.memory?.markdown ?? "");
    }
  }, [state.memory?.markdown, memoryDirty]);

  useEffect(() => {
    if (state.memory) {
      setMemoryBookmarks(state.memory.includeBookmarks);
    }
  }, [state.memory?.includeBookmarks, state.memory]);

  const profiles = resolveDisplayProfiles(state.profiles);
  const activeProfileId =
    state.selectedProfileId ?? state.defaultProfileId ?? profiles[0]?.id ?? "";
  const activeProfile =
    profiles.find((p) => p.id === activeProfileId) ?? profiles[0];

  const profileOptions = profiles.map((profile) => ({
    value: profile.id,
    label: profile.configured ? profile.label : `${profile.label} (${copy.apiKeyMissing})`,
  }));

  const budgetOptions = BUDGET_PRESETS.map((value) => ({
    value,
    label: `$${value}`,
  }));

  const handleSaveKey = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = apiKeyInput.trim();
    if (!activeProfile || !trimmed) return;
    setSavedNotice(false);
    // Clear input immediately after sending so secrets never linger in component state/DOM.
    const result = await controller.setSecret(activeProfile.id, trimmed);
    setApiKeyInput("");
    if (result.ok && result.configured) {
      setSavedNotice(true);
    }
  };

  const handleClearKey = async () => {
    if (!activeProfile) return;
    setSavedNotice(false);
    await controller.setSecret(activeProfile.id, "");
  };

  const handleSaveMemory = async () => {
    setMemorySavedNotice(false);
    const ok = await controller.saveMemory(memoryDraft, memoryBookmarks);
    if (ok) {
      setMemoryDirty(false);
      setMemorySavedNotice(true);
    }
  };

  const handleRescanMemory = async () => {
    setMemorySavedNotice(false);
    setMemoryDirty(false);
    await controller.scanMemory({ includeBookmarks: memoryBookmarks, background: true });
  };

  const handleClearMemory = async () => {
    setMemorySavedNotice(false);
    const ok = await controller.clearMemory();
    if (ok) {
      setMemoryDraft("");
      setMemoryDirty(false);
    }
  };

  return (
    <Popover
      onOpenChange={(open) => {
        if (open) {
          setSavedNotice(false);
          setMemorySavedNotice(false);
          setMemoryDirty(false);
          void controller.loadProfiles();
          void controller.loadMemory();
        } else {
          setApiKeyInput("");
        }
      }}
    >
      <PopoverTrigger>
        <button
          type="button"
          className="ls-live-dock__cost"
          aria-label={copy.settingsLabel}
          title={copy.costLabel}
        >
          <span>{triggerLabel}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent
        placement="top-end"
        aria-label={copy.settingsTitle}
        className="ls-remote-popover-panel ls-live-settings-panel"
        style={{
          inlineSize: 320,
          maxBlockSize: "min(74vh, 560px)",
          overflowY: "auto",
        }}
      >
        <div className="ls-live-settings-panel__head">
          <h3 className="ls-remote-popover-panel__title">{copy.settingsTitle}</h3>
          <span className="ls-live-settings-panel__key-state">
            <StatusDot
              size="sm"
              tone={activeProfile?.configured ? "ok" : "waiting"}
            />
            <span>
              {activeProfile?.configured
                ? activeProfile.hint
                  ? `${copy.apiKeyConfigured} · ${activeProfile.hint}`
                  : copy.apiKeyConfigured
                : copy.apiKeyMissing}
            </span>
          </span>
        </div>

        <Select
          size="sm"
          fullWidth
          label={copy.modelLabel}
          value={activeProfileId}
          options={profileOptions}
          onValueChange={(val) => {
            controller.selectProfile(val);
            setSavedNotice(false);
          }}
        />

        <Select
          size="sm"
          fullWidth
          label={copy.budgetLabel}
          value={String(state.budgetUsd)}
          options={
            BUDGET_PRESETS.includes(String(state.budgetUsd) as (typeof BUDGET_PRESETS)[number])
              ? budgetOptions
              : [...budgetOptions, { value: String(state.budgetUsd), label: `$${state.budgetUsd}` }]
          }
          onValueChange={(val) => controller.setBudgetUsd(Number(val))}
        />

        <form className="ls-live-key-form" onSubmit={(e) => void handleSaveKey(e)}>
          <label className="ls-live-key-form__label" htmlFor="ls-live-api-key">
            {copy.apiKeyLabel}
          </label>
          <input
            id="ls-live-api-key"
            type="password"
            autoComplete="off"
            spellCheck={false}
            className="ls-live-key-form__input"
            placeholder={copy.apiKeyPlaceholder}
            value={apiKeyInput}
            onChange={(e) => {
              setApiKeyInput(e.target.value);
              if (savedNotice) setSavedNotice(false);
            }}
          />
          <div className="ls-live-key-form__actions">
            <Button
              size="xs"
              variant="primary"
              type="submit"
              loading={state.secretSaving}
              disabled={!activeProfile || !apiKeyInput.trim()}
            >
              {state.secretSaving ? copy.apiKeySaving : copy.apiKeySave}
            </Button>
            {activeProfile?.configured ? (
              <Button
                size="xs"
                variant="ghost"
                disabled={state.secretSaving}
                onClick={() => void handleClearKey()}
              >
                {copy.apiKeyClear}
              </Button>
            ) : null}
          </div>
          {savedNotice ? (
            <p className="ls-live-settings-note" data-tone="ok">
              {copy.apiKeySavedNote}
            </p>
          ) : state.secretError ? (
            <p className="ls-live-settings-note" data-tone="danger">
              {state.secretError}
            </p>
          ) : null}
        </form>

        <div
          className="ls-live-key-form"
          style={{
            paddingBlockStart: 10,
            borderBlockStart: "var(--ls-hairline, 1px) solid var(--ls-border-subtle)",
          }}
        >
          <div className="ls-live-settings-panel__head">
            <label className="ls-live-key-form__label" htmlFor="ls-live-memory-md">
              {copy.memorySectionTitle}
            </label>
            <span className="ls-live-settings-panel__key-state">
              {state.memory?.scanning
                ? copy.memoryScanning
                : state.memory
                  ? copy.memoryCounts(
                      state.memory.counts.projects,
                      state.memory.counts.apps,
                      state.memory.counts.urls,
                    )
                  : null}
            </span>
          </div>

          <textarea
            id="ls-live-memory-md"
            rows={5}
            spellCheck={false}
            placeholder={copy.memoryPlaceholder}
            value={memoryDraft}
            onChange={(e) => {
              setMemoryDraft(e.target.value);
              setMemoryDirty(true);
              if (memorySavedNotice) setMemorySavedNotice(false);
            }}
            style={{
              inlineSize: "100%",
              minBlockSize: 88,
              resize: "vertical",
              padding: "6px 8px",
              borderRadius: 6,
              border: "var(--ls-hairline, 1px) solid var(--ls-border-strong)",
              backgroundColor: "var(--ls-inset)",
              color: "var(--ls-fg)",
              fontFamily: "var(--ls-font-mono, ui-monospace, Menlo, monospace)",
              fontSize: 12,
              lineHeight: 1.45,
            }}
          />

          <label
            htmlFor="ls-live-memory-bookmarks"
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              fontSize: 12,
              color: "var(--ls-fg-2)",
              cursor: "pointer",
            }}
          >
            <input
              id="ls-live-memory-bookmarks"
              type="checkbox"
              checked={memoryBookmarks}
              onChange={(e) => setMemoryBookmarks(e.target.checked)}
            />
            <span>{copy.memoryIncludeBookmarks}</span>
          </label>

          <div className="ls-live-key-form__actions">
            <Button
              size="xs"
              variant="primary"
              loading={state.memorySaving}
              disabled={!memoryDirty || state.memorySaving || Boolean(state.memory?.scanning)}
              onClick={() => void handleSaveMemory()}
            >
              {state.memorySaving ? copy.memorySaving : copy.memorySave}
            </Button>
            <Button
              size="xs"
              variant="secondary"
              loading={Boolean(state.memory?.scanning)}
              disabled={state.memorySaving}
              onClick={() => void handleRescanMemory()}
            >
              {copy.memoryRescan}
            </Button>
            <Button
              size="xs"
              variant="ghost"
              disabled={
                state.memorySaving ||
                Boolean(state.memory?.scanning) ||
                (!memoryDraft.trim() && !state.memory?.markdown && (state.memory?.counts.total ?? 0) === 0)
              }
              onClick={() => void handleClearMemory()}
            >
              {copy.memoryClear}
            </Button>
          </div>

          {memorySavedNotice ? (
            <p className="ls-live-settings-note" data-tone="ok">
              {copy.memorySavedNote}
            </p>
          ) : state.memoryError ? (
            <p className="ls-live-settings-note" data-tone="danger">
              {state.memoryError}
            </p>
          ) : null}
        </div>

        {!state.recording || !state.axTrusted ? (
          <div className="ls-live-settings-perms">
            {!state.recording ? (
              <p className="ls-live-settings-note" data-tone="waiting">
                {copy.permissionRecordingMissing}
              </p>
            ) : null}
            {!state.axTrusted ? (
              <p className="ls-live-settings-note" data-tone="waiting">
                {copy.permissionAxMissing}
              </p>
            ) : null}
          </div>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}
