import { hasHostFeature } from "@linkshell/client-core";
import type { SessionSummary } from "@linkshell/wire";
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert } from "react-native";
import { useClient, useConnection } from "@/lib/client";
import { describeActionError, useLocale } from "@/lib/locale";
import { terminalState, useTerminals } from "@/lib/terminals";
import type { Panel } from "@/components/session-workspace";

/**
 * Manages iPad's embedded right-side terminal tab state. Tags created terminals with
 * `sessionId` (matching desktop-ui) when the host advertises `sessionTerminals`, so
 * they stay scoped to their session instead of cluttering the sidebar. Strictly inert
 * when `enabled` is false so phones, iPhone Duo, and Android issue zero extra RPCs.
 */
export function usePadTerminalTabs({
  enabled,
  threePane = false,
  selected,
  onShowPanel,
  onCollapseSidebar,
}: {
  enabled: boolean;
  threePane?: boolean;
  selected: SessionSummary | undefined;
  onShowPanel: (panel: Panel) => void;
  onCollapseSidebar: () => void;
}) {
  const { link } = useConnection();
  const { pick } = useLocale();
  const machine = useClient((state) => state.machine);
  const supportsSessionTerminals = hasHostFeature(machine, "sessionTerminals");
  const { terminals } = useTerminals(enabled);
  const [terminalBySession, setTerminalBySession] = useState<Record<string, string>>({});
  const creatingRef = useRef(false);
  const linkRef = useRef(link);
  linkRef.current = link;

  useEffect(() => {
    creatingRef.current = false;
  }, [link]);

  const setTerminalForSession = useCallback((sessionId: string, terminalId: string | null) => {
    setTerminalBySession((prev) => {
      if (terminalId) return { ...prev, [sessionId]: terminalId };
      if (!(sessionId in prev)) return prev;
      const next = { ...prev };
      delete next[sessionId];
      return next;
    });
  }, []);

  const findLiveForSession = useCallback(
    (sessionId: string): string | null => {
      const pinnedId = terminalBySession[sessionId];
      if (pinnedId && terminals.some((entry) => entry.id === pinnedId && !terminalState(entry).ended)) {
        return pinnedId;
      }
      return terminals.find((entry) => entry.sessionId === sessionId && !terminalState(entry).ended)?.id ?? null;
    },
    [terminalBySession, terminals],
  );

  const createTerminal = useCallback(
    (sessionId: string, cwd: string) => {
      if (!enabled || creatingRef.current) return;
      const requestLink = link;
      creatingRef.current = true;
      void requestLink
        .call("terminals.create", {
          cwd,
          ...(supportsSessionTerminals ? { sessionId } : {}),
        })
        .then(({ terminal: created }) => {
          if (linkRef.current !== requestLink) return;
          setTerminalForSession(sessionId, created.id);
          if (!threePane) onCollapseSidebar();
          onShowPanel("terminal");
        })
        .catch((error: unknown) => {
          if (linkRef.current !== requestLink) return;
          Alert.alert(
            pick({ zh: "打开终端失败", en: "Failed to open terminal", ja: "ターミナルを開けませんでした" }),
            describeActionError(error),
          );
        })
        .finally(() => {
          if (linkRef.current === requestLink) creatingRef.current = false;
        });
    },
    [enabled, threePane, link, pick, supportsSessionTerminals, onCollapseSidebar, onShowPanel, setTerminalForSession],
  );

  const openTerminal = useCallback(() => {
    if (!enabled || !selected) return;
    if (!threePane) onCollapseSidebar();
    onShowPanel("terminal");
    const liveId = findLiveForSession(selected.id);
    if (liveId) setTerminalForSession(selected.id, liveId);
    else createTerminal(selected.id, selected.cwd);
  }, [enabled, threePane, selected, findLiveForSession, setTerminalForSession, onCollapseSidebar, onShowPanel, createTerminal]);

  const selectTerminal = useCallback(
    (terminalId: string | null) => {
      if (!selected) return;
      setTerminalForSession(selected.id, terminalId);
    },
    [selected, setTerminalForSession],
  );

  const closeTerminal = useCallback(
    async (terminalId: string) => {
      const requestLink = link;
      await requestLink.call("terminals.close", { terminalId });
      if (linkRef.current !== requestLink) return;
      setTerminalBySession((prev) => {
        let changed = false;
        const next: Record<string, string> = {};
        for (const [sid, tid] of Object.entries(prev)) {
          if (tid !== terminalId) {
            next[sid] = tid;
          } else {
            changed = true;
            const fallback = terminals.find(
              (entry) => entry.id !== terminalId && entry.sessionId === sid && !terminalState(entry).ended,
            );
            if (fallback) next[sid] = fallback.id;
          }
        }
        return changed ? next : prev;
      });
    },
    [link, terminals],
  );

  const activeTerminalId = selected ? findLiveForSession(selected.id) : null;

  return {
    availableTerminals: enabled ? terminals : undefined,
    activeTerminalId,
    terminalIdFor: findLiveForSession,
    setTerminalForSession,
    selectTerminal,
    createTerminal,
    openTerminal,
    closeTerminal,
  };
}
