import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { formatConfigOptionDescription } from "@linkshell/client-core";
import type { SessionConfigOption } from "@linkshell/wire";
import type { Locale } from "@/core";
import { AgentMark, DesktopIcon } from "@/icons";
import { Popover, PopoverContent, PopoverTrigger } from "@/primitives";
import {
  configCategoryIcon,
  configOptionDisplayLabel,
  configValueDisplayName,
  formatConfigOptionLabel,
  formatConfigValueHint,
} from "./session-helpers";

const ELEVATED_PERMISSION_RE =
  /bypass|full[-_ ]?access|yolo|danger|never|unrestricted|dontask/i;

const HIGH_EFFORT_RE = /high|max|xhigh|extra|deep|extended|ultra/i;

const SLIDER_THUMB_SIZE = 36;
const SLIDER_THUMB_HALF = SLIDER_THUMB_SIZE / 2;

function isElevatedPermissionMode(value: string | undefined): boolean {
  return Boolean(value && ELEVATED_PERMISSION_RE.test(value));
}

export function isEffortConfigOption(option: SessionConfigOption): boolean {
  return (
    option.values.length >= 2 &&
    (option.category === "effort" ||
      option.id === "effort" ||
      option.id === "reasoning_effort" ||
      option.id === "thought_level")
  );
}

export function resolveFastToggleMeta(option: SessionConfigOption | undefined): {
  isOn: boolean;
  onValue: string;
  offValue: string;
} | null {
  if (!option || option.values.length < 2) return null;
  if (option.id === "fast") {
    const hasOn = option.values.some((v) => v.value === "on");
    const hasOff = option.values.some((v) => v.value === "off");
    if (!hasOn || !hasOff) return null;
    return { isOn: option.current === "on", onValue: "on", offValue: "off" };
  }
  if (option.id === "service_tier") {
    const fastEntry = option.values.find((v) => v.value === "fast");
    const offEntry =
      option.values.find((v) => v.value === "default" || v.value === "standard") ??
      option.values.find((v) => v.value !== "fast");
    if (!fastEntry || !offEntry) return null;
    return {
      isOn: option.current === fastEntry.value,
      onValue: fastEntry.value,
      offValue: offEntry.value,
    };
  }
  return null;
}

function isElevatedEffortValue(value: string | undefined): boolean {
  return Boolean(value && HIGH_EFFORT_RE.test(value));
}

function ratioFromClientX(clientX: number, rect: DOMRect): number {
  const usable = Math.max(1, rect.width - SLIDER_THUMB_SIZE);
  const offset = clientX - rect.left - SLIDER_THUMB_HALF;
  return Math.min(1, Math.max(0, offset / usable));
}

function nearestStopIndex(ratio: number, count: number): number {
  if (count <= 1) return 0;
  return Math.min(count - 1, Math.max(0, Math.round(ratio * (count - 1))));
}

export interface ModelPickerEntry {
  value: string;
  label: string;
  description?: string;
  isDefault?: boolean;
}

interface ModelListPanelProps {
  agent?: string;
  optionClassName: "composer-chip-option" | "new-session-option";
  heading: string;
  currentValue: string;
  entries: readonly ModelPickerEntry[];
  defaultBadgeLabel: string;
  refreshLabel?: string;
  onBack?: () => void;
  onRefresh?: () => void;
  onSelect: (value: string) => void;
  active: boolean;
}

function ModelListPanel({
  agent,
  optionClassName,
  heading,
  currentValue,
  entries,
  defaultBadgeLabel,
  refreshLabel,
  onBack,
  onRefresh,
  onSelect,
  active,
}: ModelListPanelProps) {
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!active) return;
    const container = listRef.current;
    if (!container) return;
    const checked =
      container.querySelector<HTMLButtonElement>('[role="menuitemradio"][aria-checked="true"]') ??
      container.querySelector<HTMLButtonElement>('[role="menuitemradio"]');
    checked?.focus({ preventScroll: true });
  }, [active]);

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(
      listRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]:not(:disabled)') ??
        [],
    );
    if (items.length === 0) return;

    if (event.key >= "1" && event.key <= "9" && !event.metaKey && !event.ctrlKey && !event.altKey) {
      const idx = Number(event.key) - 1;
      const target = entries[idx];
      if (target) {
        event.preventDefault();
        onSelect(target.value);
      }
      return;
    }

    const currentIdx = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      items[(currentIdx + 1) % items.length]?.focus({ preventScroll: true });
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      items[(currentIdx - 1 + items.length) % items.length]?.focus({ preventScroll: true });
    } else if (event.key === "Home") {
      event.preventDefault();
      items[0]?.focus({ preventScroll: true });
    } else if (event.key === "End") {
      event.preventDefault();
      items[items.length - 1]?.focus({ preventScroll: true });
    } else if (event.key === "ArrowLeft" && onBack) {
      event.preventDefault();
      onBack();
    }
  };

  return (
    <>
      <div className="ls-picker-header">
        <div className="ls-picker-header__lead">
          {onBack ? (
            <button
              type="button"
              className="ls-picker-header__action"
              aria-label={heading}
              onClick={onBack}
            >
              <DesktopIcon name="chevron-left" size="xs" />
            </button>
          ) : null}
          <span className="ls-picker-header__title">{heading}</span>
        </div>
        {onRefresh ? (
          <button
            type="button"
            className="ls-picker-header__action"
            aria-label={refreshLabel ?? heading}
            title={refreshLabel ?? heading}
            onClick={() => onRefresh()}
          >
            <DesktopIcon name="refresh" size="xs" />
          </button>
        ) : null}
      </div>

      <div
        ref={listRef}
        role="menu"
        aria-label={heading}
        className="ls-picker-list"
        onKeyDown={handleKeyDown}
      >
        {entries.map((entry, idx) => {
          const checked = entry.value === currentValue;
          return (
            <button
              key={entry.value}
              type="button"
              role="menuitemradio"
              aria-checked={checked}
              data-checked={checked ? "true" : undefined}
              className="ls-picker-row"
              onClick={() => onSelect(entry.value)}
            >
              {agent ? (
                <span className="ls-picker-row__mark" aria-hidden="true">
                  <AgentMark agent={agent} size={14} />
                </span>
              ) : null}

              <span className={`${optionClassName} ls-composer-chip-option ls-picker-row__copy`}>
                <span>{entry.label}</span>
                {entry.description ? (
                  <small className="ls-composer-chip-desc">{entry.description}</small>
                ) : null}
              </span>

              {entry.isDefault ? (
                <span className="ls-picker-badge">{defaultBadgeLabel}</span>
              ) : null}

              <span className="ls-picker-row__trail" aria-hidden="true">
                {checked ? (
                  <DesktopIcon name="check" size="sm" className="ls-picker-row__check" />
                ) : idx < 9 ? (
                  <span className="ls-picker-row__index">{idx + 1}</span>
                ) : null}
              </span>
            </button>
          );
        })}
      </div>
    </>
  );
}

interface ComposerModelPickerProps {
  agent?: string;
  menuClassName: "composer-chip-menu" | "new-session-menu";
  optionClassName: "composer-chip-option" | "new-session-option";
  triggerClassName?: string;
  triggerAriaLabel: string;
  triggerTitle?: string;
  dataCategory?: string;
  heading: string;
  currentValue: string;
  currentLabel: string;
  entries: readonly ModelPickerEntry[];
  disabled?: boolean;
  defaultBadgeLabel: string;
  refreshLabel?: string;
  onRefresh?: () => void;
  onOpen?: () => void;
  onSelect: (value: string) => void;
}

/**
 * Antigravity × Codex × Claude Code Desktop inspired Model Picker:
 * - Clean header with optional refresh action
 * - Spacious 2-line rows with brand mark, optional Default badge, subtle 1–9 shortcut numerals,
 *   and right-aligned brand checkmark
 * - Preserves mandatory E2E DOM hooks (`.composer-chip-menu` / `.new-session-menu`,
 *   `[role="menuitemradio"]`, `.composer-chip-option > span` / `.new-session-option > span`).
 */
export function ComposerModelPicker({
  agent,
  menuClassName,
  optionClassName,
  triggerClassName,
  triggerAriaLabel,
  triggerTitle,
  dataCategory,
  heading,
  currentValue,
  currentLabel,
  entries,
  disabled = false,
  defaultBadgeLabel,
  refreshLabel,
  onRefresh,
  onOpen,
  onSelect,
}: ComposerModelPickerProps) {
  const [open, setOpen] = useState(false);

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (next) onOpen?.();
  };

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger>
        <button
          type="button"
          className={
            triggerClassName
              ? `${triggerClassName} ls-composer-chip--model`
              : "ls-composer-chip ls-composer-chip--model"
          }
          data-category={dataCategory}
          disabled={disabled}
          aria-label={triggerAriaLabel}
          title={triggerTitle ?? `${heading}: ${currentLabel}`}
        >
          {agent ? <AgentMark agent={agent} size={13} /> : <DesktopIcon name="cpu" size="xs" />}
          <span className="ls-truncate">{currentLabel}</span>
          <DesktopIcon name="chevron-down" size="xs" className="ls-composer-chip__chevron" />
        </button>
      </PopoverTrigger>

      <PopoverContent
        placement="top-start"
        className={`${menuClassName} ls-picker-popover ls-picker-popover--model`}
      >
        <ModelListPanel
          agent={agent}
          optionClassName={optionClassName}
          heading={heading}
          currentValue={currentValue}
          entries={entries}
          defaultBadgeLabel={defaultBadgeLabel}
          refreshLabel={refreshLabel}
          onRefresh={onRefresh}
          onSelect={(value) => {
            onSelect(value);
            setOpen(false);
          }}
          active={open}
        />
      </PopoverContent>
    </Popover>
  );
}

export interface EffortInlineModelSwitch {
  heading: string;
  currentValue: string;
  currentLabel: string;
  entries: readonly ModelPickerEntry[];
  defaultBadgeLabel: string;
  refreshLabel?: string;
  optionClassName: "composer-chip-option" | "new-session-option";
  onRefresh?: () => void;
  onSelect: (value: string) => void;
}

interface ComposerEffortPickerProps {
  agent?: string;
  modelLabel?: string;
  modelSwitch?: EffortInlineModelSwitch;
  fastToggle?: SessionConfigOption;
  onSelectFastValue?: (value: string) => void;
  menuClassName: "composer-chip-menu" | "new-session-menu";
  triggerClassName?: string;
  option: SessionConfigOption;
  locale: Locale;
  disabled?: boolean;
  onSelect: (value: string) => void;
}

/**
 * Codex Desktop inspired tactile Reasoning / Thinking Effort Popover:
 * - True 60/120fps pointer-draggable capsule slider (`setPointerCapture`, fluid thumb tracking,
 *   live stop preview during drag, crisp spring-like snap on release, plus tap & arrow keys)
 * - Centered hero effort readout + clickable model link (`GPT-5.4 >`) that flips into the
 *   clean inline Model List view inside the same popover
 * - Optional top-left Fast-mode bolt (`⚡`) toggle + top-right reset (`↻`).
 */
export function ComposerEffortPicker({
  agent,
  modelLabel,
  modelSwitch,
  fastToggle,
  onSelectFastValue,
  menuClassName,
  triggerClassName,
  option,
  locale,
  disabled = false,
  onSelect,
}: ComposerEffortPickerProps) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<"effort" | "models">("effort");
  const [dragging, setDragging] = useState(false);
  const [dragRatio, setDragRatio] = useState<number | null>(null);
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [pending, setPending] = useState<{ value: string; baseCurrent: string } | null>(null);
  const sliderRef = useRef<HTMLDivElement | null>(null);
  const dragPointerIdRef = useRef<number | null>(null);
  const dragIdxRef = useRef<number | null>(null);

  // Optimistic value prevents rubber-band snap-back while remote gateway `setConfig` RPC is in flight.
  const optionCurrent = option.current;
  const effectiveCurrent =
    pending && pending.baseCurrent === optionCurrent ? pending.value : optionCurrent;

  useEffect(() => {
    if (!pending) return;
    if (optionCurrent !== pending.baseCurrent) {
      setPending(null);
      return;
    }
    const timer = window.setTimeout(() => setPending(null), 3500);
    return () => window.clearTimeout(timer);
  }, [optionCurrent, pending]);

  const values = option.values;
  const activeIdx = Math.max(
    0,
    values.findIndex((entry) => entry.value === effectiveCurrent),
  );
  const shownIdx = dragging && dragIdx !== null ? dragIdx : activeIdx;
  const shownEntry = values[shownIdx] ?? values[activeIdx];
  const activeEntry = values[activeIdx];

  const heading = formatConfigOptionLabel(option, locale);
  const currentLabel = activeEntry
    ? configValueDisplayName(option, activeEntry, locale)
    : configOptionDisplayLabel(option, locale);
  const shownLabel = shownEntry
    ? configValueDisplayName(option, shownEntry, locale)
    : currentLabel;
  const iconName = configCategoryIcon(option.category, effectiveCurrent, option.id);
  const elevated = isElevatedEffortValue(effectiveCurrent);
  const fastMeta = resolveFastToggleMeta(fastToggle);
  const fastOn = fastMeta?.isOn ?? false;
  const fastLabel = fastToggle ? formatConfigOptionLabel(fastToggle, locale) : undefined;
  const resetTitle =
    locale === "zh"
      ? "恢复默认思考力度"
      : locale === "ja"
        ? "デフォルトの思考強度に戻す"
        : "Reset to default effort";

  const defaultIdx = Math.min(
    values.length - 1,
    Math.max(
      0,
      values.findIndex((entry) => /medium|default|auto|normal/i.test(entry.value)),
    ),
  );
  const defaultEntry = values[defaultIdx];
  const canReset = Boolean(defaultEntry && defaultEntry.value !== effectiveCurrent);

  const snappedRatio = values.length <= 1 ? 0 : activeIdx / (values.length - 1);
  const visualRatio = dragging && dragRatio !== null ? dragRatio : snappedRatio;

  useEffect(() => {
    if (!open) {
      setView("effort");
      setDragging(false);
      setDragRatio(null);
      setDragIdx(null);
      dragPointerIdRef.current = null;
      dragIdxRef.current = null;
      return;
    }
    if (view === "effort") {
      sliderRef.current?.focus({ preventScroll: true });
    }
  }, [open, view]);

  const commitIndex = (idx: number) => {
    const target = values[idx];
    if (target && target.value !== effectiveCurrent) {
      setPending({ value: target.value, baseCurrent: option.current });
      onSelect(target.value);
    }
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || values.length <= 1) return;
    const el = sliderRef.current;
    if (!el) return;
    event.preventDefault();
    try {
      el.setPointerCapture(event.pointerId);
    } catch {
      // jsdom / unsupported environments skip pointer capture cleanly.
    }
    dragPointerIdRef.current = event.pointerId;
    const ratio = ratioFromClientX(event.clientX, el.getBoundingClientRect());
    const idx = nearestStopIndex(ratio, values.length);
    dragIdxRef.current = idx;
    setDragging(true);
    setDragRatio(ratio);
    setDragIdx(idx);
    el.focus({ preventScroll: true });
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragPointerIdRef.current !== event.pointerId) return;
    const el = sliderRef.current;
    if (!el) return;
    const ratio = ratioFromClientX(event.clientX, el.getBoundingClientRect());
    const idx = nearestStopIndex(ratio, values.length);
    dragIdxRef.current = idx;
    setDragRatio(ratio);
    setDragIdx(idx);
  };

  const finishDrag = (event: ReactPointerEvent<HTMLDivElement>, commit: boolean) => {
    if (dragPointerIdRef.current !== event.pointerId) return;
    const el = sliderRef.current;
    if (el) {
      try {
        if (el.hasPointerCapture?.(event.pointerId)) {
          el.releasePointerCapture(event.pointerId);
        }
      } catch {
        // Ignore release errors when detached.
      }
    }
    const finalIdx =
      el && commit
        ? nearestStopIndex(ratioFromClientX(event.clientX, el.getBoundingClientRect()), values.length)
        : dragIdxRef.current;
    dragPointerIdRef.current = null;
    dragIdxRef.current = null;
    setDragging(false);
    setDragRatio(null);
    setDragIdx(null);
    if (commit && finalIdx !== null) {
      commitIndex(finalIdx);
    }
  };

  const handleLostPointerCapture = () => {
    if (dragPointerIdRef.current === null) return;
    const finalIdx = dragIdxRef.current;
    dragPointerIdRef.current = null;
    dragIdxRef.current = null;
    setDragging(false);
    setDragRatio(null);
    setDragIdx(null);
    if (finalIdx !== null) {
      commitIndex(finalIdx);
    }
  };

  const handleSliderKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (values.length <= 1) return;
    let nextIdx: number | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowUp") {
      nextIdx = Math.min(values.length - 1, activeIdx + 1);
    } else if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
      nextIdx = Math.max(0, activeIdx - 1);
    } else if (event.key === "Home") {
      nextIdx = 0;
    } else if (event.key === "End") {
      nextIdx = values.length - 1;
    }
    if (nextIdx !== null && nextIdx !== activeIdx) {
      event.preventDefault();
      commitIndex(nextIdx);
    }
  };

  const effectiveModelLabel = modelSwitch?.currentLabel ?? modelLabel;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger>
        <button
          type="button"
          className={
            triggerClassName
              ? `${triggerClassName} ls-composer-chip--effort`
              : "ls-composer-chip ls-composer-chip--effort"
          }
          data-category={option.category}
          data-elevated={elevated ? "true" : undefined}
          disabled={disabled}
          aria-label={heading}
          title={`${heading}: ${currentLabel}`}
        >
          <DesktopIcon name={iconName} size="xs" />
          <span>{currentLabel}</span>
          <DesktopIcon name="chevron-down" size="xs" className="ls-composer-chip__chevron" />
        </button>
      </PopoverTrigger>

      <PopoverContent
        placement="top"
        className={`${menuClassName} ls-picker-popover ${
          view === "models" ? "ls-picker-popover--model" : "ls-effort-popover"
        }`}
      >
        {view === "models" && modelSwitch ? (
          <ModelListPanel
            agent={agent}
            optionClassName={modelSwitch.optionClassName}
            heading={modelSwitch.heading}
            currentValue={modelSwitch.currentValue}
            entries={modelSwitch.entries}
            defaultBadgeLabel={modelSwitch.defaultBadgeLabel}
            refreshLabel={modelSwitch.refreshLabel}
            onBack={() => setView("effort")}
            onRefresh={modelSwitch.onRefresh}
            onSelect={(value) => {
              modelSwitch.onSelect(value);
              setView("effort");
            }}
            active={open && view === "models"}
          />
        ) : (
          <div className="ls-effort-card">
            <div className="ls-effort-card__head">
              {fastMeta && onSelectFastValue ? (
                <button
                  type="button"
                  className="ls-effort-card__icon-btn"
                  data-active={fastOn ? "true" : undefined}
                  aria-pressed={fastOn}
                  aria-label={fastLabel}
                  title={fastLabel}
                  onClick={() => onSelectFastValue(fastOn ? fastMeta.offValue : fastMeta.onValue)}
                >
                  <DesktopIcon name="zap" size="sm" />
                </button>
              ) : (
                <span className="ls-effort-card__spacer" aria-hidden="true" />
              )}

              <div className="ls-effort-card__hero">
                <strong className="ls-effort-card__value">{shownLabel}</strong>
                {modelSwitch && modelSwitch.entries.length > 1 ? (
                  <button
                    type="button"
                    className="ls-effort-card__model-btn"
                    onClick={() => setView("models")}
                  >
                    <span className="ls-truncate">{effectiveModelLabel}</span>
                    <DesktopIcon name="chevron-right" size="xs" />
                  </button>
                ) : (
                  <span className="ls-effort-card__sub ls-truncate">
                    {effectiveModelLabel ?? heading}
                  </span>
                )}
              </div>

              <button
                type="button"
                className="ls-effort-card__icon-btn"
                aria-label={resetTitle}
                title={resetTitle}
                disabled={!canReset}
                onClick={() => commitIndex(defaultIdx)}
              >
                <DesktopIcon name="refresh" size="sm" />
              </button>
            </div>

            <div
              ref={sliderRef}
              role="slider"
              tabIndex={0}
              aria-label={heading}
              aria-valuemin={0}
              aria-valuemax={Math.max(0, values.length - 1)}
              aria-valuenow={shownIdx}
              aria-valuetext={shownLabel}
              className="ls-effort-slider"
              data-dragging={dragging ? "true" : undefined}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={(event) => finishDrag(event, true)}
              onPointerCancel={(event) => finishDrag(event, false)}
              onLostPointerCapture={handleLostPointerCapture}
              onKeyDown={handleSliderKeyDown}
            >
              <div className="ls-effort-track" aria-hidden="true">
                <span
                  className="ls-effort-track__fill"
                  style={{
                    inlineSize: `calc(18px + (100% - 36px) * ${visualRatio})`,
                  }}
                />
                {values.map((entry, idx) => {
                  const stopRatio = values.length <= 1 ? 0 : idx / (values.length - 1);
                  const covered = stopRatio < visualRatio - 0.04;
                  const underThumb = Math.abs(stopRatio - visualRatio) < 0.055;
                  return (
                    <span
                      key={entry.value}
                      className="ls-effort-dot"
                      data-filled={covered ? "true" : undefined}
                      data-hidden={underThumb ? "true" : undefined}
                      style={{
                        insetInlineStart: `calc(18px + (100% - 36px) * ${stopRatio})`,
                      }}
                    />
                  );
                })}
              </div>
              <span
                className="ls-effort-track__thumb"
                aria-hidden="true"
                style={{
                  insetInlineStart: `calc((100% - 36px) * ${visualRatio})`,
                }}
              />
            </div>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

interface ComposerModePickerProps {
  menuClassName: "composer-chip-menu" | "new-session-menu";
  optionClassName: "composer-chip-option" | "new-session-option";
  triggerClassName?: string;
  option: SessionConfigOption;
  toggles?: readonly SessionConfigOption[];
  togglesLabel?: string;
  locale: Locale;
  disabled?: boolean;
  onSelect: (value: string) => void;
  onToggleOption?: (toggle: SessionConfigOption, nextOn: boolean) => void;
}

/**
 * Claude Code Desktop × Antigravity inspired Mode / Permissions Popover:
 * - Warm amber warning surface on trigger when elevated/bypass permissions are active
 * - Spacious 2-line radio rows with right-aligned checkmark
 * - Folded binary toggles (Plan / Fast) rendered with crisp mini toggle switches on the right.
 */
export function ComposerModePicker({
  menuClassName,
  optionClassName,
  triggerClassName,
  option,
  toggles,
  togglesLabel,
  locale,
  disabled = false,
  onSelect,
  onToggleOption,
}: ComposerModePickerProps) {
  const [open, setOpen] = useState(false);
  const listRef = useRef<HTMLDivElement | null>(null);

  const baseLabel = configOptionDisplayLabel(option, locale);
  const activeToggles = toggles?.filter((toggle) => toggle.current === "on") ?? [];
  const displayLabel =
    activeToggles.length > 0
      ? [baseLabel, ...activeToggles.map((toggle) => formatConfigOptionLabel(toggle, locale))].join(
          " · ",
        )
      : baseLabel;
  const iconName = configCategoryIcon(option.category, option.current, option.id);
  const heading = formatConfigOptionLabel(option, locale);
  const warningTone =
    option.category === "mode" && isElevatedPermissionMode(option.current);

  useEffect(() => {
    if (!open) return;
    const container = listRef.current;
    if (!container) return;
    const active =
      container.querySelector<HTMLButtonElement>('[role="menuitemradio"][aria-checked="true"]') ??
      container.querySelector<HTMLButtonElement>('[role="menuitemradio"], [role="menuitemcheckbox"]');
    active?.focus({ preventScroll: true });
  }, [open]);

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(
      listRef.current?.querySelectorAll<HTMLButtonElement>(
        '[role="menuitemradio"]:not(:disabled), [role="menuitemcheckbox"]:not(:disabled)',
      ) ?? [],
    );
    if (items.length === 0) return;
    const currentIdx = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      items[(currentIdx + 1) % items.length]?.focus({ preventScroll: true });
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      items[(currentIdx - 1 + items.length) % items.length]?.focus({ preventScroll: true });
    } else if (event.key === "Home") {
      event.preventDefault();
      items[0]?.focus({ preventScroll: true });
    } else if (event.key === "End") {
      event.preventDefault();
      items[items.length - 1]?.focus({ preventScroll: true });
    }
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger>
        <button
          type="button"
          className={triggerClassName ?? "ls-composer-chip"}
          data-category={option.category}
          data-active={activeToggles.length > 0 ? "true" : undefined}
          data-tone={warningTone ? "warning" : undefined}
          disabled={disabled}
          aria-label={heading}
          title={`${heading}: ${displayLabel}`}
        >
          <DesktopIcon name={iconName} size="xs" />
          <span className="ls-truncate">{displayLabel}</span>
          <DesktopIcon name="chevron-down" size="xs" className="ls-composer-chip__chevron" />
        </button>
      </PopoverTrigger>

      <PopoverContent
        placement="top-start"
        className={`${menuClassName} ls-picker-popover`}
      >
        <div className="ls-picker-header">
          <div className="ls-picker-header__lead">
            <span className="ls-picker-header__title">{heading}</span>
          </div>
        </div>

        <div
          ref={listRef}
          role="menu"
          aria-label={heading}
          className="ls-picker-list"
          onKeyDown={handleKeyDown}
        >
          {option.values.map((entry) => {
            const checked = entry.value === option.current;
            const hint = formatConfigValueHint(option, entry.value, locale);
            const itemWarning =
              option.category === "mode" && isElevatedPermissionMode(entry.value);
            return (
              <button
                key={entry.value}
                type="button"
                role="menuitemradio"
                aria-checked={checked}
                data-checked={checked ? "true" : undefined}
                data-tone={itemWarning ? "warning" : undefined}
                className="ls-picker-row"
                onClick={() => {
                  onSelect(entry.value);
                  setOpen(false);
                }}
              >
                <span className={`${optionClassName} ls-composer-chip-option ls-picker-row__copy`}>
                  <span>{configValueDisplayName(option, entry, locale)}</span>
                  {hint ? <small className="ls-composer-chip-desc">{hint}</small> : null}
                </span>

                <span className="ls-picker-row__trail" aria-hidden="true">
                  {checked ? (
                    <DesktopIcon name="check" size="sm" className="ls-picker-row__check" />
                  ) : null}
                </span>
              </button>
            );
          })}

          {toggles && toggles.length > 0 && onToggleOption ? (
            <>
              <div className="ls-picker-separator" role="separator" />
              {togglesLabel ? (
                <div className="ls-picker-section-label">{togglesLabel}</div>
              ) : null}
              {toggles.map((toggle) => {
                const isOn = toggle.current === "on";
                const label = formatConfigOptionLabel(toggle, locale);
                const hint =
                  formatConfigValueHint(toggle, "on", locale) ??
                  formatConfigOptionDescription(toggle, locale);
                const toggleIcon = configCategoryIcon(toggle.category, toggle.current, toggle.id);
                return (
                  <button
                    key={toggle.id}
                    type="button"
                    role="menuitemcheckbox"
                    aria-checked={isOn}
                    data-checked={isOn ? "true" : undefined}
                    className="ls-picker-row ls-picker-row--toggle"
                    onClick={() => onToggleOption(toggle, !isOn)}
                  >
                    <span className="ls-picker-row__mark" aria-hidden="true">
                      <DesktopIcon name={toggleIcon} size="xs" />
                    </span>
                    <span className={`${optionClassName} ls-composer-chip-option ls-picker-row__copy`}>
                      <span>{label}</span>
                      {hint ? <small className="ls-composer-chip-desc">{hint}</small> : null}
                    </span>
                    <span
                      className="ls-picker-switch"
                      data-checked={isOn ? "true" : undefined}
                      aria-hidden="true"
                    >
                      <span className="ls-picker-switch__thumb" />
                    </span>
                  </button>
                );
              })}
            </>
          ) : null}
        </div>
      </PopoverContent>
    </Popover>
  );
}
