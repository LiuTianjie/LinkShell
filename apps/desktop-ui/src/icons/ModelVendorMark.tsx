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
 * - Claude -> iconic Anthropic 12-ray sunburst
 * - Orchestrator -> aligned blank slot inside menus (or fallback agent mark on triggers)
 * - Codex / Grok / Qwen / Kimi / DeepSeek / GLM / etc. -> official `AgentMark`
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

  if (vendor === "claude") {
    return (
      <svg
        viewBox="0 0 24 24"
        width={size}
        height={size}
        fill="none"
        aria-hidden="true"
        data-model-vendor="claude"
        className={className}
        style={{ flexShrink: 0, display: "block", ...style }}
      >
        <g stroke="#D97757" strokeWidth="1.9" strokeLinecap="round">
          <line x1="12" y1="3" x2="12" y2="8.2" />
          <line x1="12" y1="15.8" x2="12" y2="21" />
          <line x1="3" y1="12" x2="8.2" y2="12" />
          <line x1="15.8" y1="12" x2="21" y2="12" />
          <line x1="5.64" y1="5.64" x2="9.32" y2="9.32" />
          <line x1="14.68" y1="14.68" x2="18.36" y2="18.36" />
          <line x1="18.36" y1="5.64" x2="14.68" y2="9.32" />
          <line x1="9.32" y1="14.68" x2="5.64" y2="18.36" />
          <line x1="8.56" y1="3.69" x2="10.55" y2="8.49" />
          <line x1="13.45" y1="15.51" x2="15.44" y2="20.31" />
          <line x1="20.31" y1="8.56" x2="15.51" y2="10.55" />
          <line x1="8.49" y1="13.45" x2="3.69" y2="15.44" />
        </g>
        <circle cx="12" cy="12" r="2.2" fill="#D97757" />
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
  return <AgentMark agent={targetAgent} size={size} className={className} style={style} />;
}
