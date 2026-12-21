import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type JSX,
  type MutableRefObject,
} from "react";
import { useStore } from "zustand";
import { isEditableTarget } from "../../bridge/shortcuts";
import { useI18n } from "../../core/i18n";
import type { DiveActivity, LiveMemorySnapshot, LiveState, LiveVoiceMode } from "@linkshell/wire";
import {
  createDoubleEscDetector,
  isLiveSessionActive,
  type LiveController,
} from "../../core/live-store";
import { DesktopIcon } from "../../icons";
import {
  Button,
  IconButton,
  Popover,
  PopoverContent,
  PopoverTrigger,
  StatusDot,
  isImeComposing,
  type StatusDotTone,
} from "../../primitives";
import { getLiveCopy, type LiveCopy } from "./live-copy";
import { LiveSettingsPopover } from "./LiveSettingsPopover";

export interface LiveToolbarButtonProps {
  active: boolean;
  disabled?: boolean;
  onClick: () => void;
}

/** Single calm `"Dive"` entry pill in `.ls-remote-subbar`, rendered only when host advertises `capabilities.live`. */
export function LiveToolbarButton({
  active,
  disabled,
  onClick,
}: LiveToolbarButtonProps): JSX.Element {
  const { locale } = useI18n();
  const copy = getLiveCopy(locale);
  return (
    <Button
      size="sm"
      variant={active ? "secondary" : "ghost"}
      leadingIcon="sparkles"
      aria-pressed={active}
      disabled={disabled}
      tooltip={copy.entryTooltip}
      onClick={onClick}
    >
      <span>{copy.entryLabel}</span>
    </Button>
  );
}

export interface LiveHudProps {
  controller: LiveController;
  /** When true, marks the single static dock root with `data-native-overlay` for macOS Metal cutout. */
  useNativeMetal?: boolean;
  /** Optional imperative mic-level ref writer wired from LiveWebAudio (avoids React re-renders). */
  levelSetterRef?: MutableRefObject<((level: number) => void) | undefined>;
}

function stateDotTone(state: LiveState, activity?: DiveActivity): StatusDotTone {
  if (state === "error" || state === "emergency_stop") return "danger";
  if (state === "awaiting_confirm" || state === "paused_privacy" || state === "human_override") {
    return "waiting";
  }
  if (state === "connecting") return "idle";
  if (activity === "speaking" || activity === "acting") return "ok";
  return "running";
}

export function resolveDiveStatusLabel(
  copy: LiveCopy,
  state: LiveState,
  activity: DiveActivity | undefined,
  opts: { voiceMode: LiveVoiceMode; pttPressed: boolean; micMuted: boolean; error?: string },
): string {
  switch (state) {
    case "connecting":
      return copy.stateConnecting;
    case "awaiting_confirm":
      return copy.stateAwaitingConfirm;
    case "paused_privacy":
      return copy.statePrivacy;
    case "human_override":
      return copy.stateOverride;
    case "emergency_stop":
      return copy.stateEmergencyStop;
    case "error":
      return opts.error || copy.stateError;
    case "active":
    case "tutor":
      if (activity === "speaking") return copy.stateSpeaking;
      if (activity === "thinking") return copy.stateThinking;
      if (activity === "acting") return copy.stateActing;
      if (opts.micMuted || (opts.voiceMode === "ptt" && !opts.pttPressed)) {
        return copy.stateStandby;
      }
      return copy.stateListening;
    default:
      return copy.stateStandby;
  }
}

function formatCost(usd: number | undefined): string {
  if (usd === undefined || !Number.isFinite(usd)) return "$0.00";
  return `$${usd < 0.01 && usd > 0 ? "<0.01" : usd.toFixed(2)}`;
}

/**
 * Refined, ultra-minimal bottom-center Live dock + on-demand confirm toast & 2-line transcript.
 * Mounted inside ONE static `data-native-overlay` wrapper so macOS Metal never rebuilds holes per frame.
 */
export function LiveHud({
  controller,
  useNativeMetal = false,
  levelSetterRef,
}: LiveHudProps): JSX.Element | null {
  const { locale } = useI18n();
  const copy = getLiveCopy(locale);
  const state = useStore(controller.store);
  const active = isLiveSessionActive(state.state);

  const [steerOpen, setSteerOpen] = useState(false);
  const [steerText, setSteerText] = useState("");
  const [rememberConfirm, setRememberConfirm] = useState(false);
  const [includeBookmarks, setIncludeBookmarks] = useState(false);
  const [transcriptVisible, setTranscriptVisible] = useState(false);
  const [memoryToast, setMemoryToast] = useState<string | null>(null);
  const prevMemoryRef = useRef<LiveMemorySnapshot | undefined>(state.memory);
  const memoryToastTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const bar1Ref = useRef<HTMLSpanElement | null>(null);
  const bar2Ref = useRef<HTMLSpanElement | null>(null);
  const bar3Ref = useRef<HTMLSpanElement | null>(null);
  const doubleEscRef = useRef(createDoubleEscDetector(350));

  const recentBubbles = state.transcripts
    .filter((entry) => entry.text.trim().length > 0)
    .slice(-3);
  const lastBubble = recentBubbles[recentBubbles.length - 1];

  // Auto-fade conversation bubbles 6s after the latest line becomes final.
  useEffect(() => {
    if (!lastBubble) {
      setTranscriptVisible(false);
      return undefined;
    }
    setTranscriptVisible(true);
    if (!lastBubble.final) return undefined;
    const timer = setTimeout(() => {
      setTranscriptVisible(false);
    }, 6_000);
    return () => clearTimeout(timer);
  }, [lastBubble]);

  // Show 4s auto-fading completion toast when a background Dive Startup scan finishes.
  useEffect(() => {
    const prev = prevMemoryRef.current;
    const next = state.memory;
    prevMemoryRef.current = next;
    const completed =
      Boolean(next && !next.scanning && !next.error) &&
      (Boolean(prev?.scanning) ||
        Boolean(
          prev !== undefined &&
            next?.lastScanAt !== undefined &&
            (prev.lastScanAt === undefined || next.lastScanAt > prev.lastScanAt),
        ));
    if (completed && next) {
      setMemoryToast(copy.memoryScanDone(next.counts.projects, next.counts.apps));
      if (memoryToastTimerRef.current !== undefined) {
        clearTimeout(memoryToastTimerRef.current);
      }
      memoryToastTimerRef.current = setTimeout(() => {
        setMemoryToast(null);
      }, 4_000);
    }
  }, [copy, state.memory]);

  useEffect(
    () => () => {
      if (memoryToastTimerRef.current !== undefined) {
        clearTimeout(memoryToastTimerRef.current);
      }
    },
    [],
  );

  // Reset confirm remember toggle whenever a new confirm prompt arrives.
  useEffect(() => {
    setRememberConfirm(false);
  }, [state.pendingConfirm?.actionId]);

  // Register imperative 3-bar level meter updater (zero React re-renders per audio tick).
  useEffect(() => {
    if (!levelSetterRef) return undefined;
    const updateBars = (level: number) => {
      const clamped = Math.max(0, Math.min(1, level));
      const scales = [
        0.22 + clamped * 0.58,
        0.26 + clamped * 0.74,
        0.22 + clamped * 0.52,
      ];
      if (bar1Ref.current) bar1Ref.current.style.transform = `scaleY(${scales[0]!.toFixed(2)})`;
      if (bar2Ref.current) bar2Ref.current.style.transform = `scaleY(${scales[1]!.toFixed(2)})`;
      if (bar3Ref.current) bar3Ref.current.style.transform = `scaleY(${scales[2]!.toFixed(2)})`;
    };
    levelSetterRef.current = updateBars;
    return () => {
      if (levelSetterRef.current === updateBars) {
        levelSetterRef.current = undefined;
      }
    };
  }, [levelSetterRef]);

  // Double-Esc emergency stop + PTT Spacebar hold while Live is active.
  useEffect(() => {
    if (!active || typeof window === "undefined") return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return;
      if (event.key === "Escape" && !event.repeat) {
        if (doubleEscRef.current()) {
          event.preventDefault();
          void controller.emergencyStop();
          return;
        }
      }
      if (
        event.code === "Space" &&
        !event.repeat &&
        state.voiceMode === "ptt" &&
        !state.micMuted &&
        !isEditableTarget(event.target)
      ) {
        event.preventDefault();
        controller.setPttPressed(true);
      }
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.code === "Space" && state.voiceMode === "ptt" && state.pttPressed) {
        controller.setPttPressed(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
    };
  }, [active, controller, state.micMuted, state.pttPressed, state.voiceMode]);

  if (!active && state.state !== "error") return null;

  const handleSteerSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = steerText.trim();
    if (!trimmed) return;
    const ok = await controller.steer(trimmed);
    if (ok) {
      setSteerText("");
      setSteerOpen(false);
    }
  };

  const privacyText =
    state.state === "paused_privacy"
      ? (state.privacyReason && copy.privacyReasons[state.privacyReason]) || copy.statePrivacy
      : undefined;

  const statusText = resolveDiveStatusLabel(copy, state.state, state.activity, {
    voiceMode: state.voiceMode,
    pttPressed: state.pttPressed,
    micMuted: state.micMuted,
    error: state.error,
  });

  const showMemoryPrompt =
    !state.pendingConfirm && Boolean(state.memory?.needsPrompt && !state.memory.scanning);

  return (
    <div
      className="ls-live-hud-anchor"
      data-native-overlay={useNativeMetal ? "" : undefined}
    >
      {state.pendingConfirm ? (
        <div role="alertdialog" aria-label={copy.confirmTitle} className="ls-live-confirm">
          <div className="ls-live-confirm__body">
            <div className="ls-live-confirm__head">
              <StatusDot tone="waiting" size="sm" />
              <span className="ls-live-confirm__summary">
                {state.pendingConfirm.summary}
              </span>
            </div>
            {state.pendingConfirm.reason ? (
              <p className="ls-live-confirm__reason">{state.pendingConfirm.reason}</p>
            ) : null}
          </div>
          <div className="ls-live-confirm__actions">
            <label className="ls-live-confirm__remember">
              <input
                type="checkbox"
                checked={rememberConfirm}
                onChange={(e) => setRememberConfirm(e.target.checked)}
              />
              <span>{copy.confirmRemember}</span>
            </label>
            <Button
              size="xs"
              variant="secondary"
              onClick={() =>
                void controller.confirm(state.pendingConfirm!.actionId, false)
              }
            >
              {copy.confirmDeny}
            </Button>
            <Button
              size="xs"
              variant="primary"
              onClick={() =>
                void controller.confirm(
                  state.pendingConfirm!.actionId,
                  true,
                  rememberConfirm,
                )
              }
            >
              {copy.confirmAllow}
            </Button>
          </div>
        </div>
      ) : null}

      {showMemoryPrompt ? (
        <div
          role="region"
          aria-label={copy.memoryPromptTitle}
          className="ls-live-confirm"
          style={{ borderColor: "rgb(255 255 255 / 0.14)" }}
        >
          <div className="ls-live-confirm__body">
            <div className="ls-live-confirm__head">
              <StatusDot tone="running" size="sm" />
              <span className="ls-live-confirm__summary">{copy.memoryPromptTitle}</span>
            </div>
            <p className="ls-live-confirm__reason">{copy.memoryPromptDesc}</p>
          </div>
          <div className="ls-live-confirm__actions">
            <label className="ls-live-confirm__remember">
              <input
                type="checkbox"
                checked={includeBookmarks}
                onChange={(e) => setIncludeBookmarks(e.target.checked)}
              />
              <span>{copy.memoryIncludeBookmarks}</span>
            </label>
            <Button
              size="xs"
              variant="secondary"
              onClick={() => void controller.dismissMemoryPrompt()}
            >
              {copy.memoryDismiss}
            </Button>
            <Button
              size="xs"
              variant="primary"
              onClick={() =>
                void controller.scanMemory({ includeBookmarks, background: true })
              }
            >
              {copy.memoryScanAction}
            </Button>
          </div>
        </div>
      ) : null}

      {!state.pendingConfirm && !showMemoryPrompt && state.memory?.scanning ? (
        <div
          role="status"
          className="ls-live-status-pill"
          style={{
            backgroundColor: "rgb(17 19 24 / 0.90)",
            borderColor: "rgb(255 255 255 / 0.14)",
            color: "#f0f2f5",
          }}
        >
          <StatusDot tone="running" size="sm" />
          <span>{copy.memoryScanning}</span>
        </div>
      ) : !state.pendingConfirm && !showMemoryPrompt && memoryToast ? (
        <div
          role="status"
          className="ls-live-status-pill"
          style={{
            backgroundColor: "rgb(17 19 24 / 0.90)",
            borderColor: "color-mix(in oklab, var(--ls-ok) 42%, transparent)",
            color: "#f0f2f5",
          }}
        >
          <StatusDot tone="ok" size="sm" />
          <span>{memoryToast}</span>
        </div>
      ) : null}

      {privacyText ? (
        <div role="status" className="ls-live-status-pill" data-tone="waiting">
          <DesktopIcon name="lock" size="xs" />
          <span>{privacyText}</span>
        </div>
      ) : null}

      {transcriptVisible && recentBubbles.length > 0 && !state.pendingConfirm && !showMemoryPrompt ? (
        <div
          role="status"
          aria-label={copy.transcriptLabel}
          style={{
            pointerEvents: "none",
            display: "flex",
            flexDirection: "column",
            gap: 5,
            inlineSize: "min(360px, calc(100% - 24px))",
          }}
        >
          {recentBubbles.map((entry) => {
            const text = entry.text.trim();
            if (entry.role === "action") {
              return (
                <span
                  key={entry.id}
                  style={{
                    alignSelf: "center",
                    maxInlineSize: "92%",
                    padding: "3px 9px",
                    borderRadius: 8,
                    backgroundColor: "rgb(17 19 24 / 0.78)",
                    border: "1px solid rgb(255 255 255 / 0.08)",
                    color: "rgb(240 242 245 / 0.68)",
                    fontSize: 11,
                    lineHeight: 1.35,
                    whiteSpace: "nowrap",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                  }}
                >
                  {`${copy.bubbleActionPrefix}${text}`}
                </span>
              );
            }
            const isUser = entry.role === "user";
            return (
              <span
                key={entry.id}
                style={{
                  alignSelf: isUser ? "flex-end" : "flex-start",
                  maxInlineSize: "88%",
                  padding: "5px 11px",
                  borderRadius: 10,
                  backgroundColor: isUser
                    ? "color-mix(in oklab, var(--ls-accent-fill) 32%, rgb(17 19 24 / 0.88))"
                    : "rgb(17 19 24 / 0.88)",
                  border: isUser
                    ? "1px solid color-mix(in oklab, var(--ls-accent) 44%, transparent)"
                    : "1px solid rgb(255 255 255 / 0.12)",
                  color: "#f0f2f5",
                  fontSize: 12,
                  lineHeight: 1.4,
                  display: "-webkit-box",
                  WebkitLineClamp: 2,
                  WebkitBoxOrient: "vertical",
                  overflow: "hidden",
                }}
              >
                {`${isUser ? copy.bubbleUserPrefix : copy.bubbleAssistantPrefix}${text}`}
              </span>
            );
          })}
        </div>
      ) : null}

      <div
        role="region"
        aria-label={copy.dockLabel}
        className="ls-live-dock"
      >
        <StatusDot
          size="sm"
          tone={stateDotTone(state.state, state.activity)}
        />

        <span className="ls-live-dock__status" title={`${copy.entryLabel} · ${statusText}`}>
          {`${copy.entryLabel} · ${statusText}`}
        </span>

        <span className="ls-live-dock__sep" aria-hidden="true" />

        {state.voiceMode === "ptt" ? (
          <button
            type="button"
            className="ls-live-voice-btn"
            data-active={state.pttPressed ? "true" : undefined}
            title={copy.voicePttHoldHint}
            disabled={state.micMuted}
            onPointerDown={() => controller.setPttPressed(true)}
            onPointerUp={() => controller.setPttPressed(false)}
            onPointerLeave={() => {
              if (state.pttPressed) controller.setPttPressed(false);
            }}
            onPointerCancel={() => {
              if (state.pttPressed) controller.setPttPressed(false);
            }}
          >
            <DesktopIcon name="mic" size="xs" />
            <span>{state.pttPressed ? copy.voicePttTalking : copy.voicePtt}</span>
          </button>
        ) : (
          <button
            type="button"
            className="ls-live-voice-btn"
            data-muted={state.micMuted ? "true" : undefined}
            aria-label={state.micMuted ? copy.micUnmute : copy.micMute}
            aria-pressed={!state.micMuted}
            onClick={() => controller.setMicMuted(!state.micMuted)}
          >
            <DesktopIcon name="mic" size="xs" />
            <span>{copy.voiceHandsFree}</span>
            <span className="ls-live-meter" aria-hidden="true">
              <span ref={bar1Ref} />
              <span ref={bar2Ref} />
              <span ref={bar3Ref} />
            </span>
          </button>
        )}

        <button
          type="button"
          className="ls-live-voice-mode-toggle"
          onClick={() =>
            controller.setVoiceMode(
              state.voiceMode === "handsfree" ? "ptt" : "handsfree",
            )
          }
          title={state.voiceMode === "handsfree" ? copy.voicePtt : copy.voiceHandsFree}
        >
          {state.voiceMode === "handsfree" ? copy.voicePtt : copy.voiceHandsFree}
        </button>

        <Popover open={steerOpen} onOpenChange={setSteerOpen}>
          <PopoverTrigger>
            <IconButton
              size="icon-sm"
              variant={steerOpen ? "subtle" : "ghost"}
              icon="send-to-agent"
              label={copy.steerTrigger}
            />
          </PopoverTrigger>
          <PopoverContent
            placement="top"
            aria-label={copy.steerTrigger}
            className="ls-live-steer-popover"
          >
            <form
              className="ls-live-steer-form"
              onSubmit={(e) => void handleSteerSubmit(e)}
            >
              <input
                type="text"
                className="ls-live-steer-form__input"
                placeholder={copy.steerPlaceholder}
                value={steerText}
                onChange={(e) => setSteerText(e.target.value)}
                autoFocus
              />
              <Button
                size="xs"
                variant="primary"
                type="submit"
                disabled={!steerText.trim()}
              >
                {copy.steerSend}
              </Button>
            </form>
          </PopoverContent>
        </Popover>

        <LiveSettingsPopover
          controller={controller}
          triggerLabel={formatCost(state.usage?.estimatedUsd)}
        />

        <button
          type="button"
          className="ls-live-stop-btn"
          aria-label={copy.stopLabel}
          title={copy.stopTooltip}
          onClick={() => void controller.emergencyStop()}
        >
          <DesktopIcon name="stop-square" size="xs" />
        </button>
      </div>
    </div>
  );
}
