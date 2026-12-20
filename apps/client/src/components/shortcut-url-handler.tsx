import * as Linking from "expo-linking";
import { router, useGlobalSearchParams, useRootNavigationState } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { Alert } from "react-native";
import { useActions, useOptionalConnection } from "@/lib/client";
import {
  parseShortcutUrl,
  SHORTCUT_DEDUP_WINDOW_MS,
  shouldHandleShortcutAction,
  type ShortcutActionKind,
  type ShortcutDedupState,
} from "@/lib/coding-ux";

export { SHORTCUT_DEDUP_WINDOW_MS, shouldHandleShortcutAction, type ShortcutDedupState };
import { haptics } from "@/lib/haptics";
import { useLocale } from "@/lib/locale";
import { mergeLiveViewsIntoSessions } from "@/lib/session-attention";

/**
 * Handles iOS Siri Shortcuts / Action Button / URL scheme deep links:
 * - `linkshell:///quick-voice`
 * - `linkshell:///approve-latest`
 */
export function ShortcutUrlHandler() {
  const navigation = useRootNavigationState();
  const params = useGlobalSearchParams<{ shortcut?: string }>();
  const connection = useOptionalConnection();
  const actions = useActions();
  const { pick } = useLocale();

  const [pendingAction, setPendingAction] = useState<ShortcutActionKind | null>(null);
  const lastHandledRef = useRef<ShortcutDedupState | null>(null);

  const enqueueAction = (action: ShortcutActionKind | null) => {
    if (!action) return;
    const now = Date.now();
    if (!shouldHandleShortcutAction(lastHandledRef.current, action, now)) return;
    lastHandledRef.current = { action, at: now };
    setPendingAction(action);
  };

  useEffect(() => {
    const fromParam = parseShortcutUrl(params.shortcut ? `/?shortcut=${params.shortcut}` : null);
    enqueueAction(fromParam);
  }, [params.shortcut]);

  useEffect(() => {
    void Linking.getInitialURL()
      .then((initial) => {
        enqueueAction(parseShortcutUrl(initial));
      })
      .catch(() => {});

    const sub = Linking.addEventListener("url", ({ url }) => {
      enqueueAction(parseShortcutUrl(url));
    });
    return () => sub.remove();
  }, []);

  // "Approve the latest" means the one waiting now. If the computer can't be reached soon, the
  // request is dropped for the list of what waits: never an approval handed out minutes later
  // to whatever happens to be newest then.
  useEffect(() => {
    if (pendingAction !== "approve-latest") return;
    const timer = setTimeout(() => {
      setPendingAction(null);
      router.push({ pathname: "/activity", params: { filter: "attention" } });
    }, 20_000);
    return () => clearTimeout(timer);
  }, [pendingAction]);

  useEffect(() => {
    if (!pendingAction || !navigation?.key || !connection) return;
    let handled = false;
    let unsubscribe: (() => void) | undefined;

    const tryExecute = () => {
      if (handled) return;
      const { sessions, views, sessionsLoaded, sessionsSynced, status } = connection.store.getState();
      const online = status === "online";
      const allSessions = mergeLiveViewsIntoSessions(Object.values(sessions), views).filter((s) => !s.archived);

      if (pendingAction === "quick-voice") {
        if (!sessionsLoaded && allSessions.length === 0) return;
        handled = true;
        unsubscribe?.();
        unsubscribe = undefined;
        setPendingAction(null);
        const sorted = [...allSessions].sort((a, b) => b.updatedAt - a.updatedAt);
        const target = sorted[0];
        if (target) {
          router.push({ pathname: "/session/[id]", params: { id: target.id, quickVoice: "1" } });
        } else {
          router.push("/new");
        }
        return;
      }

      if (pendingAction === "approve-latest") {
        if (!online || !sessionsSynced) return;
        handled = true;
        unsubscribe?.();
        unsubscribe = undefined;
        setPendingAction(null);
        const waiting = [...allSessions]
          .filter((s) => Boolean(s.permission))
          .sort((a, b) => b.updatedAt - a.updatedAt);
        const target = waiting[0];
        if (!target?.permission) {
          router.push({ pathname: "/activity", params: { filter: "attention" } });
          return;
        }
        const perm = target.permission;
        // A question needs its answer and an authorization link its page: neither is a one-tap approval.
        if ((perm.questions && perm.questions.length > 0) || perm.url) {
          router.push({ pathname: "/session/[id]", params: { id: target.id } });
          return;
        }
        // Never auto-approve via URL scheme without explicit user confirmation, and never silently
        // fall back to `allow_always`.
        const allowOnce = perm.options.find((opt) => opt.kind === "allow_once");
        if (!allowOnce) {
          router.push({ pathname: "/session/[id]", params: { id: target.id } });
          return;
        }
        const detail = [target.title?.trim(), perm.title?.trim()].filter(Boolean).join(" · ");
        Alert.alert(
          pick({ zh: "确认审批权限请求？", en: "Approve permission request?", ja: "権限リクエストを承認しますか？" }),
          detail || pick({ zh: "将对最近一条待处理权限请求执行“允许本次”。", en: "Allow once for the latest pending permission request.", ja: "最新の保留中リクエストを「今回のみ許可」します。" }),
          [
            {
              text: pick({ zh: "取消", en: "Cancel", ja: "キャンセル" }),
              style: "cancel",
            },
            {
              text: pick({ zh: "查看详情", en: "Review", ja: "詳細を見る" }),
              onPress: () => {
                router.push({ pathname: "/session/[id]", params: { id: target.id } });
              },
            },
            {
              text: pick({ zh: "允许本次", en: "Allow once", ja: "今回のみ許可" }),
              onPress: () => {
                void actions
                  .respond(target.id, perm.requestId, allowOnce.optionId)
                  .then(() => {
                    haptics.success();
                    router.push({ pathname: "/session/[id]", params: { id: target.id } });
                  })
                  .catch((reason: unknown) => {
                    haptics.error();
                    Alert.alert(
                      pick({ zh: "审批失败", en: "Approval failed", ja: "承認に失敗しました" }),
                      reason instanceof Error ? reason.message : String(reason),
                    );
                    router.push({ pathname: "/session/[id]", params: { id: target.id } });
                  });
              },
            },
          ],
        );
      }
    };

    tryExecute();
    if (!handled) {
      unsubscribe = connection.store.subscribe(tryExecute);
    }
    return () => {
      handled = true;
      unsubscribe?.();
      unsubscribe = undefined;
    };
  }, [pendingAction, navigation?.key, connection, actions, pick]);

  return null;
}
