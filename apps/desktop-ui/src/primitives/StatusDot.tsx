import type { HTMLAttributes } from "react";
import { cn } from "./utils";
import "./StatusDot.css";

export type StatusDotTone =
  | "online"
  | "ok"
  | "running"
  | "waiting"
  | "danger"
  | "error"
  | "idle"
  | "offline"
  | "neutral";

interface StatusDotProps extends HTMLAttributes<HTMLSpanElement> {
  tone?: StatusDotTone;
  size?: "sm" | "md";
  /** Accessible label when the dot conveys status without adjacent text. */
  label?: string;
}

export function StatusDot({
  tone = "neutral",
  size = "sm",
  label,
  className,
  ...props
}: StatusDotProps) {
  const normalizedTone =
    tone === "online"
      ? "ok"
      : tone === "error"
        ? "danger"
        : tone === "offline" || tone === "idle"
          ? "neutral"
          : tone;

  return (
    <span
      className={cn("ls-status-dot", className)}
      data-tone={normalizedTone}
      data-size={size}
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      {...props}
    />
  );
}

interface SessionRunningIconProps extends HTMLAttributes<HTMLSpanElement> {
  size?: "xs" | "sm" | "md";
  /** Accessible label for screen readers (e.g. "运行中" / "Running"). */
  label?: string;
}

/**
 * Precision animated orbital activity indicator for live/running sessions.
 * Replaces verbose text badges ("运行中") with a crisp, quiet, machined kinetic arc.
 */
export function SessionRunningIcon({
  size = "sm",
  label,
  className,
  ...props
}: SessionRunningIconProps) {
  const px = size === "xs" ? 12 : size === "md" ? 16 : 14;
  return (
    <span
      className={cn("ls-running-icon", className)}
      data-size={size}
      data-activity="running"
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      {...props}
    >
      <svg
        viewBox="0 0 16 16"
        width={px}
        height={px}
        fill="none"
        focusable="false"
        aria-hidden="true"
      >
        <circle
          cx="8"
          cy="8"
          r="5.5"
          stroke="currentColor"
          strokeOpacity="0.22"
          strokeWidth="1.75"
        />
        <path
          className="ls-running-icon__arc"
          d="M8 2.5A5.5 5.5 0 0 1 13.5 8"
          stroke="currentColor"
          strokeWidth="1.85"
          strokeLinecap="round"
        />
      </svg>
    </span>
  );
}
