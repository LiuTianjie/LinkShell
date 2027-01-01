import { useId, type CSSProperties } from "react";
import type { ModelVendor } from "@linkshell/client-core";
import { AgentMark } from "./AgentMark";

interface ModelVendorMarkProps {
  vendor: ModelVendor;
  fallbackAgent?: string;
  size?: number;
  /** When true, Orchestrator renders an empty aligned slot inside menus (matching Antigravity). */
  allowBlankOrchestrator?: boolean;
  className?: string;
  style?: CSSProperties;
}

/**
 * Renders the underlying model family's crisp brand glyph inside model pickers and chips:
 * - Gemini -> iconic 4-point Gemini sparkle
 * - Orchestrator -> aligned blank slot inside menus (or fallback agent mark on triggers)
 * - Claude / Codex / Grok / Qwen / Kimi / DeepSeek / GLM / etc. -> official `AgentMark`
 */
export function ModelVendorMark({
  vendor,
  fallbackAgent,
  size = 15,
  allowBlankOrchestrator = false,
  className,
  style,
}: ModelVendorMarkProps) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");

  if (vendor === "gemini") {
    const gradId = `ls-gemini-sparkle-${uid}`;
    return (
      <svg
        viewBox="0 0 24 24"
        width={size}
        height={size}
        fill="none"
        aria-hidden="true"
        data-model-vendor="gemini"
        className={className}
        style={{ flexShrink: 0, display: "block", ...style }}
      >
        <defs>
          <linearGradient id={gradId} x1="3" y1="3" x2="21" y2="21" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#60A5FA" />
            <stop offset="48%" stopColor="#818CF8" />
            <stop offset="82%" stopColor="#C084FC" />
            <stop offset="100%" stopColor="#FBBF24" />
          </linearGradient>
        </defs>
        <path
          d="M12 2.2C12.75 7.25 16.75 11.25 21.8 12C16.75 12.75 12.75 16.75 12 21.8C11.25 16.75 7.25 12.75 2.2 12C7.25 11.25 11.25 7.25 12 2.2Z"
          fill={`url(#${gradId})`}
        />
      </svg>
    );
  }

  if (vendor === "orchestrator" && allowBlankOrchestrator) {
    return (
      <span
        aria-hidden="true"
        data-model-vendor="orchestrator"
        className={className}
        style={{ display: "inline-block", inlineSize: size, blockSize: size, flexShrink: 0, ...style }}
      />
    );
  }

  const targetAgent = vendor === "orchestrator" ? (fallbackAgent || "antigravity") : vendor;
  return <AgentMark agent={targetAgent} modelVendor={vendor} size={size} className={className} style={style} />;
}
