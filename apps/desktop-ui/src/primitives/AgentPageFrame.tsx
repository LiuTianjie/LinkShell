import { forwardRef, useCallback, useLayoutEffect, useRef, type IframeHTMLAttributes } from "react";

/**
 * An iframe for HTML an agent made. `srcdoc` would inherit the workspace's content policy and run
 * none of its scripts; this loads `widget-frame.html` and hands it the page instead.
 */
export const AgentPageFrame = forwardRef<HTMLIFrameElement, { html: string } & Omit<IframeHTMLAttributes<HTMLIFrameElement>, "src" | "srcDoc">>(
  function AgentPageFrame({ html, ...props }, ref) {
    const frame = useRef<HTMLIFrameElement | null>(null);
    const attach = useCallback((node: HTMLIFrameElement | null) => {
      frame.current = node;
      if (typeof ref === "function") ref(node);
      else if (ref) ref.current = node;
    }, [ref]);
    // Listening before the frame can load: its ready message must not be missed.
    useLayoutEffect(() => {
      const hand = (event: MessageEvent) => {
        if (!frame.current || event.source !== frame.current.contentWindow || event.data?.type !== "linkshell:frame-ready") return;
        frame.current.contentWindow?.postMessage({ type: "linkshell:document", html }, "*");
      };
      window.addEventListener("message", hand);
      return () => window.removeEventListener("message", hand);
    }, [html]);
    // A new page needs a fresh document: one already written can't take another.
    return <iframe key={html} ref={attach} src="/widget-frame.html" {...props} />;
  },
);
