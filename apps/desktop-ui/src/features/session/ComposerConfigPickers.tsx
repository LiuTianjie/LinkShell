import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  formatCachedSnapshotAge,
  formatConfigOptionDescription,
  formatModelTriggerDisplay,
  formatQuotaRemaining,
  formatQuotaResetCountdown,
  groupModelPickerEntries,
  quotaWindowTone,
  type GroupedModelFamily,
} from "@linkshell/client-core";
import type { ModelQuotaGroup, SessionConfigOption } from "@linkshell/wire";
import type { Locale } from "@/core";
import { DesktopIcon, ModelVendorMark } from "@/icons";
import { Popover, PopoverContent, PopoverTrigger } from "@/primitives";
import {
  configCategoryIcon,
  configOptionDisplayLabel,
  configValueDisplayName,
  formatConfigOptionLabel,
  formatConfigValueHint,
} from "./session-helpers";
import "./ComposerConfigPickers.css";

const ELEVATED_PERMISSION_RE =
  /bypass|full[-_ ]?access|yolo|danger|never|unrestricted|dontask/i;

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

function ratioFromClientX(clientX: number, rect: DOMRect): number {
  const usable = Math.max(1, rect.width - SLIDER_THUMB_SIZE);
  const offset = clientX - rect.left - SLIDER_THUMB_HALF;
  return Math.min(1, Math.max(0, offset / usable));
}

function nearestStopIndex(ratio: number, count: number): number {
  if (count <= 1) return 0;
  return Math.min(count - 1, Math.max(0, Math.round(ratio * (count - 1))));
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/**
 * Animates short inline label changes (e.g. `高` <-> `极高`, 1 char <-> 2 chars) with a smooth
 * `inline-size` glide + directional cross-fade instead of a jarring 1-frame layout snap.
 * Measures the visible in-flow text directly (no hidden duplicate text node in `textContent`).
 */
function MorphingLabel({
  text,
  direction = 0,
  className,
}: {
  text: string;
  direction?: -1 | 0 | 1;
  className?: string;
}) {
  const currentRef = useRef<HTMLSpanElement | null>(null);
  const hasMeasuredRef = useRef(false);
  const prevTextRef = useRef(text);
  const [widthPx, setWidthPx] = useState<number | null>(null);
  const [ready, setReady] = useState(false);
  const [transitionState, setTransitionState] = useState<{
    exitText: string;
    dir: -1 | 1;
    seq: number;
  } | null>(null);
  const [inSeq, setInSeq] = useState(0);

  useLayoutEffect(() => {
    const el = currentRef.current;
    const measured = el ? el.getBoundingClientRect().width : 0;
    const prevText = prevTextRef.current;
    prevTextRef.current = text;

    if (measured > 0) {
      const rounded = Math.ceil(measured * 10) / 10;
      setWidthPx(rounded);
      if (!hasMeasuredRef.current) {
        hasMeasuredRef.current = true;
        const raf =
          typeof window !== "undefined" && typeof window.requestAnimationFrame === "function"
            ? window.requestAnimationFrame(() => setReady(true))
            : null;
        if (raf === null) setReady(true);
        return () => {
          if (raf !== null) window.cancelAnimationFrame(raf);
        };
      }
      if (prevText !== text && !prefersReducedMotion()) {
        const dir: -1 | 1 = direction < 0 ? -1 : 1;
        setInSeq((n) => n + 1);
        setTransitionState((prev) => ({
          exitText: prevText,
          dir,
          seq: (prev?.seq ?? 0) + 1,
        }));
      }
    } else if (prevText !== text) {
      setTransitionState(null);
    }
    return undefined;
  }, [text, direction]);

  useEffect(() => {
    if (!transitionState) return undefined;
    const timer = window.setTimeout(() => {
      setTransitionState((curr) =>
        curr && curr.seq === transitionState.seq ? null : curr,
      );
    }, 200);
    return () => window.clearTimeout(timer);
  }, [transitionState]);

  const animDir = transitionState ? (transitionState.dir > 0 ? "up" : "down") : undefined;

  return (
    <span
      className={className ? `ls-morph-label ${className}` : "ls-morph-label"}
      data-ready={ready ? "true" : undefined}
      style={widthPx !== null ? { inlineSize: `${widthPx}px` } : undefined}
    >
      {transitionState ? (
        <span
          key={`out-${transitionState.seq}`}
          className="ls-morph-label__exit"
          data-dir={animDir}
          aria-hidden="true"
        >
          {transitionState.exitText}
        </span>
      ) : null}
      <span
        key={`in-${inSeq}`}
        ref={currentRef}
        className="ls-morph-label__current"
        data-entering={transitionState ? animDir : undefined}
      >
        {text}
      </span>
    </span>
  );
}

interface EffortSliderController {
  heading: string;
  currentLabel: string;
  shownLabel: string;
  iconName: ReturnType<typeof configCategoryIcon>;
  values: SessionConfigOption["values"];
  activeIdx: number;
  shownIdx: number;
  direction: -1 | 0 | 1;
  dragging: boolean;
  visualRatio: number;
  fastMeta: ReturnType<typeof resolveFastToggleMeta>;
  fastOn: boolean;
  fastLabel: string | undefined;
  resetTitle: string;
  canReset: boolean;
  defaultIdx: number;
  sliderRef: React.RefObject<HTMLDivElement | null>;
  commitIndex: (idx: number) => void;
  handlePointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void;
  handlePointerMove: (event: ReactPointerEvent<HTMLDivElement>) => void;
  finishDrag: (event: ReactPointerEvent<HTMLDivElement>, commit: boolean) => void;
  handleLostPointerCapture: () => void;
  handleSliderKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
}

function useEffortSliderController({
  option,
  fastToggle,
  locale,
  open,
  onSelect,
}: {
  option: SessionConfigOption;
  fastToggle?: SessionConfigOption;
  locale: Locale;
  open: boolean;
  onSelect: (value: string) => void;
}): EffortSliderController {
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
  const lastIdxRef = useRef(shownIdx);
  const directionRef = useRef<-1 | 0 | 1>(0);
  if (shownIdx !== lastIdxRef.current) {
    directionRef.current = shownIdx > lastIdxRef.current ? 1 : -1;
    lastIdxRef.current = shownIdx;
  }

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
      setDragging(false);
      setDragRatio(null);
      setDragIdx(null);
      dragPointerIdRef.current = null;
      dragIdxRef.current = null;
    }
  }, [open]);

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

  return {
    heading,
    currentLabel,
    shownLabel,
    iconName,
    values,
    activeIdx,
    shownIdx,
    direction: directionRef.current,
    dragging,
    visualRatio,
    fastMeta,
    fastOn,
    fastLabel,
    resetTitle,
    canReset,
    defaultIdx,
    sliderRef,
    commitIndex,
    handlePointerDown,
    handlePointerMove,
    finishDrag,
    handleLostPointerCapture,
    handleSliderKeyDown,
  };
}

function EffortSliderTrack({ ctrl }: { ctrl: EffortSliderController }) {
  return (
    <div
      ref={ctrl.sliderRef}
      role="slider"
      tabIndex={0}
      aria-label={ctrl.heading}
      aria-valuemin={0}
      aria-valuemax={Math.max(0, ctrl.values.length - 1)}
      aria-valuenow={ctrl.shownIdx}
      aria-valuetext={ctrl.shownLabel}
      className="ls-effort-slider"
      data-dragging={ctrl.dragging ? "true" : undefined}
      onPointerDown={ctrl.handlePointerDown}
      onPointerMove={ctrl.handlePointerMove}
      onPointerUp={(event) => ctrl.finishDrag(event, true)}
      onPointerCancel={(event) => ctrl.finishDrag(event, false)}
      onLostPointerCapture={ctrl.handleLostPointerCapture}
      onKeyDown={ctrl.handleSliderKeyDown}
    >
      <div className="ls-effort-track" aria-hidden="true">
        <span
          className="ls-effort-track__fill"
          style={{
            inlineSize: `calc(18px + (100% - 36px) * ${ctrl.visualRatio})`,
          }}
        />
        {ctrl.values.map((entry, idx) => {
          const stopRatio = ctrl.values.length <= 1 ? 0 : idx / (ctrl.values.length - 1);
          const covered = stopRatio < ctrl.visualRatio - 0.04;
          const underThumb = Math.abs(stopRatio - ctrl.visualRatio) < 0.055;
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
          insetInlineStart: `calc((100% - 36px) * ${ctrl.visualRatio})`,
        }}
      />
    </div>
  );
}

export interface ModelPickerEntry {
  value: string;
  label: string;
  description?: string;
  badge?: string;
  group?: string;
  isDefault?: boolean;
}

function QuotaProgressRing({
  fraction,
  tone,
}: {
  fraction: number;
  tone: "ok" | "warning" | "danger";
}) {
  const clamped = Math.min(1, Math.max(0, fraction));
  const r = 7;
  const c = 2 * Math.PI * r;
  const dash = c * clamped;
  return (
    <svg
      viewBox="0 0 18 18"
      width={18}
      height={18}
      className="ls-quota-ring"
      data-tone={tone}
      aria-hidden="true"
    >
      <circle cx="9" cy="9" r={r} className="ls-quota-ring__track" />
      {clamped > 0 ? (
        <circle
          cx="9"
          cy="9"
          r={r}
          className="ls-quota-ring__fill"
          strokeDasharray={`${dash} ${c}`}
          transform="rotate(-90 9 9)"
        />
      ) : null}
    </svg>
  );
}

interface ModelListPanelProps {
  agent?: string;
  locale: Locale;
  optionClassName: "composer-chip-option" | "new-session-option";
  heading: string;
  currentValue: string;
  entries: readonly ModelPickerEntry[];
  quotas?: readonly ModelQuotaGroup[];
  cached?: boolean;
  cachedAt?: number;
  canLaunch?: boolean;
  refreshing?: boolean;
  defaultBadgeLabel: string;
  refreshLabel?: string;
  onBack?: () => void;
  onRefresh?: () => void;
  onSelect: (value: string) => void;
  active: boolean;
}

type ActiveFlyout =
  | { kind: "family"; familyId: string; top: number }
  | { kind: "quota" }
  | null;

function ModelListPanel({
  agent,
  locale,
  optionClassName,
  heading,
  currentValue,
  entries,
  quotas,
  cached = false,
  cachedAt,
  canLaunch = false,
  refreshing = false,
  defaultBadgeLabel,
  refreshLabel,
  onBack,
  onRefresh,
  onSelect,
  active,
}: ModelListPanelProps) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const submenuRef = useRef<HTMLDivElement | null>(null);
  const [flyout, setFlyout] = useState<ActiveFlyout>(null);
  const [flyoutSide, setFlyoutSide] = useState<"right" | "left">("right");
  const [refreshSpin, setRefreshSpin] = useState(false);

  const families = useMemo(
    () => groupModelPickerEntries(entries, currentValue, locale, agent),
    [entries, currentValue, locale, agent],
  );
  const hasQuotas = Boolean(quotas && quotas.length > 0);

  const activeFamily = useMemo<GroupedModelFamily | undefined>(
    () =>
      flyout?.kind === "family"
        ? families.find((f) => f.id === flyout.familyId && f.hasSubmenu)
        : undefined,
    [families, flyout],
  );

  useEffect(() => {
    if (!active) {
      setFlyout(null);
      return;
    }
    const container = listRef.current;
    if (!container) return;
    const checked =
      container.querySelector<HTMLButtonElement>('[role="menuitemradio"][aria-checked="true"]') ??
      container.querySelector<HTMLButtonElement>('[role="menuitemradio"]');
    checked?.focus({ preventScroll: true });
  }, [active]);

  useEffect(() => {
    if (!refreshSpin) return undefined;
    const timer = window.setTimeout(() => setRefreshSpin(false), 600);
    return () => window.clearTimeout(timer);
  }, [refreshSpin]);

  const computeFlyoutSide = () => {
    if (typeof window === "undefined") return "right" as const;
    const rect = rootRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0) return "right" as const;
    const spaceRight = window.innerWidth - rect.right;
    const spaceLeft = rect.left;
    return spaceRight < 264 && spaceLeft > spaceRight ? ("left" as const) : ("right" as const);
  };

  const openFamilyFlyout = (family: GroupedModelFamily, anchorEl: HTMLElement | null) => {
    if (!family.hasSubmenu) {
      setFlyout(null);
      return;
    }
    const rootRect = rootRef.current?.getBoundingClientRect();
    const rowRect = anchorEl?.getBoundingClientRect();
    const rawTop =
      rootRect && rowRect && rootRect.height > 0 ? Math.max(0, rowRect.top - rootRect.top - 6) : 34;
    const maxTop = rootRect && rootRect.height > 120 ? Math.max(0, rootRect.height - 130) : rawTop;
    setFlyoutSide(computeFlyoutSide());
    setFlyout({ kind: "family", familyId: family.id, top: Math.min(rawTop, maxTop) });
  };

  const openQuotaFlyout = () => {
    if (!hasQuotas) return;
    setFlyoutSide(computeFlyoutSide());
    setFlyout({ kind: "quota" });
  };

  const focusSubmenu = () => {
    window.requestAnimationFrame(() => {
      const box = submenuRef.current;
      if (!box) return;
      const target =
        box.querySelector<HTMLButtonElement>('[role="menuitemradio"][aria-checked="true"]') ??
        box.querySelector<HTMLButtonElement>('[role="menuitemradio"]');
      target?.focus({ preventScroll: true });
    });
  };

  const handleListKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(
      listRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]:not(:disabled)') ??
        [],
    );
    if (items.length === 0) return;

    if (event.key >= "1" && event.key <= "9" && !event.metaKey && !event.ctrlKey && !event.altKey) {
      const idx = Number(event.key) - 1;
      const target = families[idx];
      if (target) {
        event.preventDefault();
        onSelect(target.activeVariant.value);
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
    } else if (event.key === "ArrowRight") {
      const fam = currentIdx >= 0 ? families[currentIdx] : undefined;
      if (fam?.hasSubmenu) {
        event.preventDefault();
        openFamilyFlyout(fam, items[currentIdx] ?? null);
        focusSubmenu();
      }
    } else if (event.key === "ArrowLeft") {
      if (flyout) {
        event.preventDefault();
        setFlyout(null);
      } else if (onBack) {
        event.preventDefault();
        onBack();
      }
    }
  };

  const handleSubmenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(
      submenuRef.current?.querySelectorAll<HTMLButtonElement>(
        '[role="menuitemradio"]:not(:disabled)',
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
    } else if (event.key === "ArrowLeft" || event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      const parentId = activeFamily?.id;
      setFlyout(null);
      if (parentId) {
        const escapedId =
          typeof CSS !== "undefined" && typeof CSS.escape === "function"
            ? CSS.escape(parentId)
            : parentId.replace(/["\\]/g, "\\$&");
        listRef.current
          ?.querySelector<HTMLButtonElement>(`[data-family-id="${escapedId}"]`)
          ?.focus({ preventScroll: true });
      }
    }
  };

  const usageLabel =
    locale === "zh" ? "查看用量" : locale === "ja" ? "使用量を表示" : "View usage";
  const usageHeading = locale === "zh" ? "用量" : locale === "ja" ? "使用量" : "Usage";
  const cachedAge = cached ? formatCachedSnapshotAge(cachedAt, locale) : undefined;
  const cachedWord =
    locale === "zh" ? "缓存" : locale === "ja" ? "キャッシュ" : "Cached";
  const cachedHeaderActionLabel = refreshing
    ? locale === "zh"
      ? "拉取中"
      : locale === "ja"
        ? "取得中"
        : "Fetching"
    : locale === "zh"
      ? "缓存 · 刷新"
      : locale === "ja"
        ? "キャッシュ · 更新"
        : "Cached · Refresh";
  const cachedRefreshTitle = canLaunch
    ? locale === "zh"
      ? "桌面端未运行，当前显示缓存。点击启动并重新拉取"
      : locale === "ja"
        ? "デスクトップ未起動のためキャッシュ表示中。クリックで起動して再取得"
        : "Desktop app is not running (showing cached data). Click to launch and refresh."
    : locale === "zh"
      ? "当前显示缓存数据，点击重新拉取"
      : locale === "ja"
        ? "キャッシュを表示中。クリックして再取得"
        : "Showing cached data. Click to refresh.";
  const cachedQuotaMeta = cachedAge ? `${cachedWord} · ${cachedAge}` : cachedWord;

  return (
    <div
      ref={rootRef}
      className="ls-picker-shell"
      onPointerLeave={(event) => {
        if (event.pointerType !== "touch") setFlyout(null);
      }}
    >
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
          cached ? (
            <button
              type="button"
              className="ls-picker-header__refresh"
              data-spinning={refreshSpin && !refreshing ? "true" : undefined}
              disabled={refreshing}
              aria-label={cachedRefreshTitle}
              title={cachedRefreshTitle}
              onClick={() => {
                setRefreshSpin(true);
                onRefresh();
              }}
            >
              <DesktopIcon name={refreshing ? "spinner" : "refresh"} size="xs" />
              <span>{cachedHeaderActionLabel}</span>
            </button>
          ) : (
            <button
              type="button"
              className="ls-picker-header__action"
              data-spinning={refreshSpin && !refreshing ? "true" : undefined}
              disabled={refreshing}
              aria-label={refreshLabel ?? heading}
              title={refreshLabel ?? heading}
              onClick={() => {
                setRefreshSpin(true);
                onRefresh();
              }}
            >
              <DesktopIcon name={refreshing ? "spinner" : "refresh"} size="xs" />
            </button>
          )
        ) : null}
      </div>

      <div
        ref={listRef}
        role="menu"
        aria-label={heading}
        className="ls-picker-list"
        onKeyDown={handleListKeyDown}
      >
        {families.map((family) => {
          const isSubOpen = flyout?.kind === "family" && flyout.familyId === family.id;
          return (
            <button
              key={family.id}
              type="button"
              role="menuitemradio"
              aria-checked={family.isCurrent}
              aria-haspopup={family.hasSubmenu ? "menu" : undefined}
              aria-expanded={family.hasSubmenu ? isSubOpen : undefined}
              data-checked={family.isCurrent ? "true" : undefined}
              data-submenu-open={isSubOpen ? "true" : undefined}
              data-family-id={family.id}
              className="ls-picker-row ls-picker-row--model"
              onPointerEnter={(event) => {
                if (event.pointerType === "touch") return;
                if (family.hasSubmenu) {
                  openFamilyFlyout(family, event.currentTarget);
                } else {
                  setFlyout(null);
                }
              }}
              onClick={(event) => {
                if (!family.hasSubmenu) {
                  onSelect(family.activeVariant.value);
                  return;
                }
                // Desktop hover already showed the variant submenu: clicking an inactive family
                // selects its recommended variant immediately; otherwise toggle/open the submenu.
                if (isSubOpen && !family.isCurrent) {
                  onSelect(family.activeVariant.value);
                  return;
                }
                if (isSubOpen) {
                  setFlyout(null);
                } else {
                  openFamilyFlyout(family, event.currentTarget);
                }
              }}
            >
              <span className="ls-picker-row__mark" aria-hidden="true">
                <ModelVendorMark
                  vendor={family.vendor}
                  fallbackAgent={agent}
                  size={15}
                  allowBlankOrchestrator
                />
              </span>

              <span
                className={`${optionClassName} ls-composer-chip-option ls-picker-row__copy ls-picker-row__copy--inline`}
              >
                <span className="ls-picker-row__name">{family.familyName}</span>
                {family.inlineVariantLabel ? (
                  <span className="ls-picker-row__variant">{family.inlineVariantLabel}</span>
                ) : null}
                {family.badge ? <span className="ls-picker-pill">{family.badge}</span> : null}
                {family.info ? (
                  <span
                    className="ls-picker-info-icon"
                    title={family.info}
                    aria-label={family.info}
                  >
                    <DesktopIcon name="info" size="xs" />
                  </span>
                ) : null}
              </span>

              {!family.hasSubmenu && family.activeVariant.isDefault ? (
                <span className="ls-picker-badge">{defaultBadgeLabel}</span>
              ) : null}

              <span className="ls-picker-row__trail" aria-hidden="true">
                {family.isCurrent ? (
                  <DesktopIcon name="check" size="sm" className="ls-picker-row__check" />
                ) : family.hasSubmenu ? (
                  <DesktopIcon name="chevron-right" size="xs" className="ls-picker-row__chevron" />
                ) : null}
              </span>
            </button>
          );
        })}
      </div>

      {hasQuotas ? (
        <>
          <div className="ls-picker-separator" role="separator" />
          <button
            type="button"
            className="ls-picker-row ls-picker-quota-trigger"
            data-submenu-open={flyout?.kind === "quota" ? "true" : undefined}
            aria-haspopup="dialog"
            aria-expanded={flyout?.kind === "quota"}
            onPointerEnter={(event) => {
              if (event.pointerType !== "touch") openQuotaFlyout();
            }}
            onClick={() => {
              if (flyout?.kind === "quota") {
                setFlyout(null);
              } else {
                openQuotaFlyout();
              }
            }}
          >
            <span className="ls-picker-row__mark" aria-hidden="true">
              <DesktopIcon name="usage-meter" size="sm" />
            </span>
            <span className="ls-picker-row__copy">{usageLabel}</span>
            <span className="ls-picker-row__trail" aria-hidden="true">
              <DesktopIcon name="chevron-right" size="xs" className="ls-picker-row__chevron" />
            </span>
          </button>
        </>
      ) : null}

      {activeFamily ? (
        <div
          ref={submenuRef}
          role="menu"
          aria-label={activeFamily.familyName}
          className="ls-picker-flyout ls-picker-flyout--variants"
          data-side={flyoutSide}
          style={{ insetBlockStart: `${flyout?.kind === "family" ? flyout.top : 0}px` }}
          onKeyDown={handleSubmenuKeyDown}
        >
          <div className="ls-picker-flyout__head">
            <ModelVendorMark
              vendor={activeFamily.vendor}
              fallbackAgent={agent}
              size={14}
              allowBlankOrchestrator={false}
            />
            <span>{activeFamily.familyName}</span>
          </div>
          <div className="ls-picker-flyout__list">
            {activeFamily.variants.map((variant) => (
              <button
                key={variant.value}
                type="button"
                role="menuitemradio"
                aria-checked={variant.isCurrent}
                data-checked={variant.isCurrent ? "true" : undefined}
                className="ls-picker-row ls-picker-row--variant"
                onClick={() => onSelect(variant.value)}
              >
                <span className="ls-picker-row__copy ls-picker-row__copy--inline">
                  <span>{variant.variantLabel}</span>
                  {variant.badge ? <span className="ls-picker-pill">{variant.badge}</span> : null}
                </span>
                <span className="ls-picker-row__trail" aria-hidden="true">
                  {variant.isCurrent ? (
                    <DesktopIcon name="check" size="sm" className="ls-picker-row__check" />
                  ) : null}
                </span>
              </button>
            ))}
          </div>
        </div>
      ) : null}

      {flyout?.kind === "quota" && quotas && quotas.length > 0 ? (
        <div
          role="region"
          aria-label={usageHeading}
          className="ls-picker-flyout ls-quota-flyout"
          data-side={flyoutSide}
        >
          <div className="ls-quota-flyout__head">
            <div className="ls-quota-flyout__lead">
              <span className="ls-quota-flyout__title">{usageHeading}</span>
              {cached ? <span className="ls-quota-flyout__meta">{cachedQuotaMeta}</span> : null}
            </div>
            {cached && onRefresh ? (
              <button
                type="button"
                className="ls-picker-header__action"
                disabled={refreshing}
                aria-label={cachedRefreshTitle}
                title={cachedRefreshTitle}
                onClick={() => {
                  setRefreshSpin(true);
                  onRefresh();
                }}
              >
                <DesktopIcon name={refreshing ? "spinner" : "refresh"} size="xs" />
              </button>
            ) : null}
          </div>
          <div className="ls-quota-flyout__groups">
            {quotas.map((group) => (
              <section key={group.label} className="ls-quota-group">
                <h4 className="ls-quota-group__title">{group.label}</h4>
                <div className="ls-quota-group__rows">
                  {group.windows.map((win) => {
                    const tone = quotaWindowTone(win.remainingFraction);
                    const countdown = formatQuotaResetCountdown(win.resetAt, locale);
                    return (
                      <div key={`${group.label}:${win.label}`} className="ls-quota-row">
                        <div className="ls-quota-row__meta">
                          <span className="ls-quota-row__label">{win.label}</span>
                          {countdown ? (
                            <span className="ls-quota-row__reset">{countdown}</span>
                          ) : null}
                        </div>
                        <div className="ls-quota-row__stat">
                          <span className="ls-quota-row__pct" data-tone={tone}>
                            {formatQuotaRemaining(win.remainingFraction, locale)}
                          </span>
                          <QuotaProgressRing fraction={win.remainingFraction} tone={tone} />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}

export interface CombinedEffortConfig {
  option: SessionConfigOption;
  locale: Locale;
  fastToggle?: SessionConfigOption;
  onSelectFastValue?: (value: string) => void;
  onSelect: (value: string) => void;
}

interface ComposerModelPickerProps {
  agent?: string;
  locale?: Locale;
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
  quotas?: readonly ModelQuotaGroup[];
  cached?: boolean;
  cachedAt?: number;
  canLaunch?: boolean;
  refreshing?: boolean;
  disabled?: boolean;
  defaultBadgeLabel: string;
  refreshLabel?: string;
  /** Optional paired Reasoning / Thinking Effort slider rendered inside the same Codex-style picker. */
  effort?: CombinedEffortConfig;
  onRefresh?: () => void;
  onOpen?: () => void;
  onSelect: (value: string) => void;
}

const NOOP_EFFORT_OPTION: SessionConfigOption = {
  id: "effort",
  name: "Effort",
  category: "effort",
  current: "",
  values: [],
};
const NOOP_SELECT = () => {};

/**
 * Unified Antigravity × Codex Desktop Model Picker:
 * - Groups multi-variant model families (e.g. `Gemini Neon (Low/Medium/High/XHigh)`,
 *   `Claude Opus 5.5 (Low/Medium/High)`, `Orchestrator (Neon/Carbon)`) into compact family rows
 *   with vendor brand marks, inline variant preview, pill badges, and floating right-side submenus
 * - Exposes live quota/usage pools (`查看用量 >`) when reported by the agent
 * - Keeps Codex/Claude combined draggable effort slider and all mandatory E2E DOM hooks intact.
 */
export function ComposerModelPicker({
  agent,
  locale,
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
  quotas,
  cached = false,
  cachedAt,
  canLaunch = false,
  refreshing = false,
  disabled = false,
  defaultBadgeLabel,
  refreshLabel,
  effort,
  onRefresh,
  onOpen,
  onSelect,
}: ComposerModelPickerProps) {
  const [open, setOpen] = useState(false);
  const resolvedLocale: Locale = locale ?? effort?.locale ?? "zh";

  const effortCtrl = useEffortSliderController({
    option: effort?.option ?? NOOP_EFFORT_OPTION,
    fastToggle: effort?.fastToggle,
    locale: resolvedLocale,
    open: open && Boolean(effort),
    onSelect: effort?.onSelect ?? NOOP_SELECT,
  });
  const hasEffort = Boolean(effort && effort.option.values.length >= 2);

  const activeEntry = useMemo(
    () => entries.find((entry) => entry.value === currentValue),
    [entries, currentValue],
  );
  const triggerDisplay = useMemo(
    () => formatModelTriggerDisplay(activeEntry, currentLabel, agent, resolvedLocale),
    [activeEntry, currentLabel, agent, resolvedLocale],
  );

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (next) onOpen?.();
  };

  const resolvedTitle =
    triggerTitle ??
    (hasEffort
      ? `${heading}: ${triggerDisplay.primaryLabel} · ${effortCtrl.heading}: ${effortCtrl.currentLabel}`
      : triggerDisplay.variantLabel
        ? `${heading}: ${triggerDisplay.primaryLabel} ${triggerDisplay.variantLabel}`
        : `${heading}: ${triggerDisplay.primaryLabel}`);

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger>
        <button
          type="button"
          className={triggerClassName ?? "ls-composer-chip"}
          data-category={dataCategory}
          data-has-effort={hasEffort ? "true" : undefined}
          disabled={disabled}
          aria-label={triggerAriaLabel}
          title={resolvedTitle}
        >
          {agent || activeEntry ? (
            <ModelVendorMark vendor={triggerDisplay.vendor} fallbackAgent={agent} size={14} />
          ) : (
            <DesktopIcon name="cpu" size="xs" />
          )}
          <span className="ls-truncate">{triggerDisplay.primaryLabel}</span>
          {hasEffort ? (
            <span className="ls-composer-chip__effort-wrap">
              {effortCtrl.fastOn ? (
                <DesktopIcon name="zap" size="xs" className="ls-composer-chip__fast" />
              ) : null}
              <MorphingLabel
                text={effortCtrl.shownLabel}
                direction={effortCtrl.direction}
                className="ls-composer-chip__effort"
              />
            </span>
          ) : triggerDisplay.variantLabel ? (
            <span className="ls-composer-chip__effort">{triggerDisplay.variantLabel}</span>
          ) : null}
          <DesktopIcon name="chevron-down" size="xs" className="ls-composer-chip__chevron" />
        </button>
      </PopoverTrigger>

      <PopoverContent
        placement="top-start"
        className={`${menuClassName} ls-picker-popover ls-picker-popover--model${
          hasEffort ? " ls-picker-popover--combined" : ""
        }`}
      >
        <ModelListPanel
          agent={agent}
          locale={resolvedLocale}
          optionClassName={optionClassName}
          heading={heading}
          currentValue={currentValue}
          entries={entries}
          quotas={quotas}
          cached={cached}
          cachedAt={cachedAt}
          canLaunch={canLaunch}
          refreshing={refreshing}
          defaultBadgeLabel={defaultBadgeLabel}
          refreshLabel={refreshLabel}
          onRefresh={onRefresh}
          onSelect={(value) => {
            onSelect(value);
            setOpen(false);
          }}
          active={open}
        />

        {hasEffort && effort ? (
          <>
            <div className="ls-picker-separator" role="separator" />
            <div className="ls-effort-section">
              <div className="ls-effort-section__head">
                <div className="ls-effort-section__lead">
                  {effortCtrl.fastMeta && effort.onSelectFastValue ? (
                    <button
                      type="button"
                      className="ls-effort-card__icon-btn ls-effort-section__icon-btn"
                      data-active={effortCtrl.fastOn ? "true" : undefined}
                      aria-pressed={effortCtrl.fastOn}
                      aria-label={effortCtrl.fastLabel}
                      title={effortCtrl.fastLabel}
                      onClick={() =>
                        effort.onSelectFastValue?.(
                          effortCtrl.fastOn
                            ? effortCtrl.fastMeta!.offValue
                            : effortCtrl.fastMeta!.onValue,
                        )
                      }
                    >
                      <DesktopIcon name="zap" size="xs" />
                    </button>
                  ) : null}
                  <span className="ls-effort-section__label">{effortCtrl.heading}</span>
                </div>

                <div className="ls-effort-section__trail">
                  <strong className="ls-effort-section__value">
                    <MorphingLabel
                      text={effortCtrl.shownLabel}
                      direction={effortCtrl.direction}
                    />
                  </strong>
                  <button
                    type="button"
                    className="ls-effort-card__icon-btn ls-effort-section__icon-btn"
                    aria-label={effortCtrl.resetTitle}
                    title={effortCtrl.resetTitle}
                    disabled={!effortCtrl.canReset}
                    onClick={() => effortCtrl.commitIndex(effortCtrl.defaultIdx)}
                  >
                    <DesktopIcon name="refresh" size="xs" />
                  </button>
                </div>
              </div>

              <EffortSliderTrack ctrl={effortCtrl} />
            </div>
          </>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}

/**
 * Quiet inline chip placed right beside the model picker when models/quotas come from cache
 * because the agent's local desktop app is not running. Never uses a toast or alert; one click
 * launches the desktop app in the background (when supported) and re-fetches live models & quotas.
 */
export function CachedModelsRefreshChip({
  label,
  fetchingLabel,
  title,
  refreshing = false,
  disabled = false,
  onRefresh,
}: {
  label: string;
  fetchingLabel: string;
  title: string;
  refreshing?: boolean;
  disabled?: boolean;
  onRefresh: () => void;
}) {
  return (
    <button
      type="button"
      className="ls-composer-chip ls-composer-chip--cached"
      disabled={disabled || refreshing}
      aria-label={title}
      title={title}
      onClick={onRefresh}
    >
      <DesktopIcon name={refreshing ? "spinner" : "refresh"} size="xs" />
      <span>{refreshing ? fetchingLabel : label}</span>
    </button>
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
  const ctrl = useEffortSliderController({
    option,
    fastToggle,
    locale,
    open,
    onSelect,
  });

  useEffect(() => {
    if (!open) {
      setView("effort");
      return;
    }
    if (view === "effort") {
      ctrl.sliderRef.current?.focus({ preventScroll: true });
    }
  }, [ctrl.sliderRef, open, view]);

  const effectiveModelLabel = modelSwitch?.currentLabel ?? modelLabel;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger>
        <button
          type="button"
          className={triggerClassName ?? "ls-composer-chip"}
          data-category={option.category}
          disabled={disabled}
          aria-label={ctrl.heading}
          title={`${ctrl.heading}: ${ctrl.currentLabel}`}
        >
          <DesktopIcon name={ctrl.iconName} size="xs" />
          <MorphingLabel text={ctrl.shownLabel} direction={ctrl.direction} />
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
            locale={locale}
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
              {ctrl.fastMeta && onSelectFastValue ? (
                <button
                  type="button"
                  className="ls-effort-card__icon-btn"
                  data-active={ctrl.fastOn ? "true" : undefined}
                  aria-pressed={ctrl.fastOn}
                  aria-label={ctrl.fastLabel}
                  title={ctrl.fastLabel}
                  onClick={() =>
                    onSelectFastValue(ctrl.fastOn ? ctrl.fastMeta!.offValue : ctrl.fastMeta!.onValue)
                  }
                >
                  <DesktopIcon name="zap" size="sm" />
                </button>
              ) : (
                <span className="ls-effort-card__spacer" aria-hidden="true" />
              )}

              <div className="ls-effort-card__hero">
                <strong className="ls-effort-card__value">
                  <MorphingLabel text={ctrl.shownLabel} direction={ctrl.direction} />
                </strong>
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
                    {effectiveModelLabel ?? ctrl.heading}
                  </span>
                )}
              </div>

              <button
                type="button"
                className="ls-effort-card__icon-btn"
                aria-label={ctrl.resetTitle}
                title={ctrl.resetTitle}
                disabled={!ctrl.canReset}
                onClick={() => ctrl.commitIndex(ctrl.defaultIdx)}
              >
                <DesktopIcon name="refresh" size="sm" />
              </button>
            </div>

            <EffortSliderTrack ctrl={ctrl} />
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
