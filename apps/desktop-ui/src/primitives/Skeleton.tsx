import type { CSSProperties, JSX } from "react";
import { cn } from "./utils";
import "./Skeleton.css";

export type SkeletonRadius = "xs" | "sm" | "md" | "lg" | "pill";

export interface SkeletonProps {
  width?: string | number;
  height?: string | number;
  radius?: SkeletonRadius;
  lines?: number;
  className?: string;
}

function toCssDimension(value: string | number | undefined): string | undefined {
  if (typeof value === "number") return `${value}px`;
  if (typeof value === "string" && value.trim().length > 0) return value;
  return undefined;
}

export function Skeleton({
  width,
  height,
  radius = "sm",
  lines,
  className,
}: SkeletonProps): JSX.Element {
  const inlineSize = toCssDimension(width);
  const blockSize = toCssDimension(height);

  if (lines !== undefined && lines > 1) {
    const lineCount = Math.max(1, Math.floor(lines));
    const groupStyle: CSSProperties | undefined =
      inlineSize !== undefined ? { inlineSize } : undefined;
    const lineStyle: CSSProperties | undefined =
      blockSize !== undefined ? { blockSize } : undefined;

    return (
      <span
        aria-hidden="true"
        className={cn("ls-skeleton-group", className)}
        style={groupStyle}
      >
        {Array.from({ length: lineCount }, (_, index) => (
          <span
            key={index}
            data-radius={radius}
            className="ls-skeleton ls-skeleton--line"
            style={lineStyle}
          />
        ))}
      </span>
    );
  }

  const style: CSSProperties | undefined =
    inlineSize !== undefined || blockSize !== undefined
      ? {
          ...(inlineSize !== undefined ? { inlineSize } : {}),
          ...(blockSize !== undefined ? { blockSize } : {}),
        }
      : undefined;

  return (
    <span
      aria-hidden="true"
      data-radius={radius}
      className={cn("ls-skeleton", className)}
      style={style}
    />
  );
}
