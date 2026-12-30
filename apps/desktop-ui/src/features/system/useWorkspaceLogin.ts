import { useCallback, useEffect, useRef, useState } from "react";
import { postDesktopMessage } from "../../bridge/desktop-bridge";
import {
  cancelDesktopLoginRequest,
  engine,
  isSidecarEventsConnected,
  notifyDesktopHostChanged,
  pollDesktopLoginState,
  refreshManagement,
  startDesktopLogin,
  subscribeSidecarEvents,
  type DesktopSignInMethod,
  type DesktopSignInRequest,
} from "../../core";

const LINK_POLL_MS = 400;

interface UseWorkspaceLoginOptions {
  /** Subscribe to sidecar PKCE URL push events only while the sign-in surface is active. */
  active?: boolean;
  /** Called after `startDesktopLogin` and `engine.connectAccount()` succeed. */
  onSuccess?: () => void;
}

interface WorkspaceLoginController {
  pendingMethod: DesktopSignInMethod | undefined;
  waitingOnBrowser: boolean;
  authLink: string | undefined;
  authError: string | undefined;
  setAuthError: (error: string | undefined) => void;
  clearError: () => void;
  runLogin: (request: DesktopSignInRequest) => Promise<void>;
  cancelLogin: () => void;
  isRunning: () => boolean;
}

/**
 * Shared sign-in lifecycle for both `SignInPairModal` and the full-stage `BrowserAuthGate`.
 * Handles password auth, Google/GitHub PKCE OAuth, SSE/polling auth-link delivery,
 * cancellation on unmount/close, and post-login `engine.connectAccount()` sync.
 */
export function useWorkspaceLogin(
  options: UseWorkspaceLoginOptions = {},
): WorkspaceLoginController {
  const { active = true, onSuccess } = options;
  const [pendingMethod, setPendingMethod] = useState<DesktopSignInMethod>();
  const [authLink, setAuthLink] = useState<string>();
  const [authError, setAuthError] = useState<string>();

  const loginRunningRef = useRef(false);
  const loginCancelledRef = useRef(false);
  const pendingMethodRef = useRef<DesktopSignInMethod | undefined>(undefined);
  const onSuccessRef = useRef(onSuccess);
  onSuccessRef.current = onSuccess;

  const cancelLogin = useCallback(() => {
    loginCancelledRef.current = true;
    setPendingMethod(undefined);
    setAuthLink(undefined);
    void cancelDesktopLoginRequest().catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!active) {
      if (loginRunningRef.current) {
        loginCancelledRef.current = true;
        void cancelDesktopLoginRequest().catch(() => undefined);
      }
      return undefined;
    }
    return subscribeSidecarEvents({
      onLogin: (event) => {
        if (
          loginRunningRef.current &&
          event.state === "authorize" &&
          event.url &&
          event.method === pendingMethodRef.current
        ) {
          setAuthLink(event.url);
        }
      },
    });
  }, [active]);

  useEffect(
    () => () => {
      if (loginRunningRef.current) {
        loginCancelledRef.current = true;
        void cancelDesktopLoginRequest().catch(() => undefined);
      }
    },
    [],
  );

  const runLogin = useCallback(async (request: DesktopSignInRequest) => {
    if (loginRunningRef.current) return;
    loginRunningRef.current = true;
    loginCancelledRef.current = false;
    pendingMethodRef.current = request.method;
    setPendingMethod(request.method);
    setAuthLink(undefined);
    setAuthError(undefined);

    let pollingLink =
      (request.method === "github" || request.method === "google") &&
      !isSidecarEventsConnected();
    const pollLinkLoop = async () => {
      while (pollingLink) {
        await new Promise((resolve) => setTimeout(resolve, LINK_POLL_MS));
        if (!pollingLink) return;
        try {
          const state = await pollDesktopLoginState();
          if (pollingLink && state?.method === request.method && state.url) {
            setAuthLink(state.url);
            return;
          }
        } catch {
          // Next tick retries while PKCE loopback server starts.
        }
      }
    };
    if (pollingLink) void pollLinkLoop();

    try {
      await startDesktopLogin(request);
      if (request.method !== "password") {
        postDesktopMessage({ action: "focusWindow" });
      }
      await engine.connectAccount();
      notifyDesktopHostChanged();
      void refreshManagement();
      onSuccessRef.current?.();
    } catch (err) {
      if (!loginCancelledRef.current) {
        setAuthError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      pollingLink = false;
      loginRunningRef.current = false;
      pendingMethodRef.current = undefined;
      setPendingMethod(undefined);
      setAuthLink(undefined);
    }
  }, []);

  const clearError = useCallback(() => setAuthError(undefined), []);
  const isRunning = useCallback(() => loginRunningRef.current, []);

  return {
    pendingMethod,
    waitingOnBrowser: pendingMethod !== undefined && pendingMethod !== "password",
    authLink,
    authError,
    setAuthError,
    clearError,
    runLogin,
    cancelLogin,
    isRunning,
  };
}
