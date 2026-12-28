import {
  computeSubmissionFingerprint,
  resolveSlashExecution,
  resolveSubmissionId,
  type PendingSubmission,
} from "@linkshell/client-core";
import type { ContentBlock, SessionConfigOption } from "@linkshell/wire";
import { randomUUID } from "expo-crypto";
import { router } from "expo-router";
import { useEffect, useMemo, useRef } from "react";
import { Alert } from "react-native";
import { useActions, useClient } from "./client";
import { sessionCommands } from "./commands";
import { modelChipLabel } from "./labels";
import { useLocale } from "./locale";

const NO_COMMANDS: { name: string; description: string }[] = [];
const NO_CONFIG: SessionConfigOption[] = [];

/** Both typed commands and the picker resolve against the same live catalog from `@linkshell/client-core`. */
export function useSessionCommands(id: string, openSide?: (sideId?: string) => void) {
  const { locale, pick } = useLocale();
  const session = useClient((state) => state.sessions[id]);
  const native = useClient((state) => state.views[id]?.commands) ?? NO_COMMANDS;
  const config = useClient((state) => state.views[id]?.config) ?? NO_CONFIG;
  const usage = useClient((state) => state.views[id]?.usage);
  const actions = useActions();
  const side = useClient((state) => !!state.machine?.agents.find((agent) => agent.id === session?.agent)?.capabilities.side);
  const commands = useMemo(
    () => sessionCommands(session?.agent ?? "", native, config, side, locale),
    [session?.agent, native, config, side, locale],
  );
  const pendingSubmissionRef = useRef<PendingSubmission | undefined>(undefined);
  useEffect(() => {
    pendingSubmissionRef.current = undefined;
  }, [id]);

  const sendPrompt = async (
    blocks: ContentBlock[],
    options?: {
      now?: boolean;
      steer?: boolean;
      clientMessageId?: string;
      confirmBeforeShow?: boolean;
      onExternalLock?: (reason?: string) => void;
    },
  ) => {
    const resolved = options?.clientMessageId
      ? {
          submission: {
            clientMessageId: options.clientMessageId,
            fingerprint: computeSubmissionFingerprint(blocks),
            createdAt: Date.now(),
          },
          reused: false,
        }
      : resolveSubmissionId(pendingSubmissionRef.current, blocks, randomUUID);
    pendingSubmissionRef.current = resolved.submission;
    const delivery = await actions.send(id, blocks, {
      ...(options?.now ? { now: true } : {}),
      ...(options?.steer ? { steer: true } : {}),
      ...(options?.confirmBeforeShow ? { confirmBeforeShow: true } : {}),
      ...(options?.onExternalLock ? { onExternalLock: options.onExternalLock } : {}),
      clientMessageId: resolved.submission.clientMessageId,
    });
    if (delivery !== "failed") {
      pendingSubmissionRef.current = undefined;
    }
    return delivery;
  };

  const send = async (
    content: ContentBlock[],
    steer = false,
    clientMessageId?: string,
    sendOptions?: { confirmBeforeShow?: boolean; onExternalLock?: (reason?: string) => void },
  ) => {
    const text = content.length === 1 && content[0]?.type === "text" ? content[0].text : undefined;
    if (!text || !session) {
      return sendPrompt(content, {
        steer: steer || undefined,
        clientMessageId,
        ...sendOptions,
      });
    }

    const resolution = resolveSlashExecution({
      text,
      commands,
      config,
      agent: session.agent,
      locale,
      codexNativeStatus: true,
    });

    if (resolution.kind === "error") {
      throw new Error(resolution.message);
    }

    if (resolution.kind === "passthrough") {
      const effectiveContent: ContentBlock[] =
        resolution.text === text ? content : [{ type: "text", text: resolution.text }];
      return sendPrompt(effectiveContent, {
        steer: steer || undefined,
        now: !steer && resolution.immediate ? true : undefined,
        clientMessageId,
        ...sendOptions,
      });
    }

    const args = resolution.args;
    switch (resolution.action) {
      case "commands":
        router.push({ pathname: "/session/[id]/commands", params: { id } });
        break;
      case "tasks":
        router.push({ pathname: "/session/[id]/agents", params: { id } });
        break;
      case "goal":
        router.push({ pathname: "/session/[id]/goal", params: { id } });
        break;
      case "settings":
        router.push({ pathname: "/session/[id]/settings", params: { id, option: resolution.optionId } });
        break;
      case "set_config": {
        if (resolution.optionId && resolution.resolvedValue) {
          await actions.setConfig(id, resolution.optionId, resolution.resolvedValue);
        }
        if (resolution.followUpPrompt) {
          return sendPrompt([{ type: "text", text: resolution.followUpPrompt }], { clientMessageId });
        }
        break;
      }
      case "changes":
        router.push({ pathname: "/session/[id]/changes", params: { id } });
        break;
      case "side": {
        // Asked at once, in a new side conversation; it opens to show the answer coming.
        const opened = args ? await actions.askSide(id, args) : undefined;
        if (openSide) openSide(opened?.sideId);
        else router.push({ pathname: "/session/[id]/side", params: opened ? { id, side: opened.sideId } : { id } });
        break;
      }
      case "rename":
        if (args) await actions.rename(id, args);
        else router.push({ pathname: "/rename", params: { id } });
        break;
      case "new": {
        const created = await actions.createSession({ agent: session.agent, cwd: session.cwd });
        router.push({ pathname: "/session/[id]", params: { id: created.id } });
        break;
      }
      case "fork": {
        const created = await actions.forkSession(id);
        router.push({ pathname: "/session/[id]", params: { id: created.id } });
        break;
      }
      case "stop":
        await actions.cancel(id);
        break;
      case "context": {
        Alert.alert(
          pick({ zh: "上下文占用", en: "Context Usage", ja: "コンテキスト使用量" }),
          usage?.contextWindow
            ? `${usage.usedTokens ?? 0} / ${usage.contextWindow} tokens`
            : pick({
                zh: "Agent 尚未报告上下文用量",
                en: "The agent has not reported context usage yet.",
                ja: "エージェントからコンテキスト使用量がまだ報告されていません。",
              }),
        );
        break;
      }
      case "status": {
        const modelOption = config.find((entry) => entry.category === "model");
        const lines = [
          `${pick({ zh: "目录", en: "Folder", ja: "フォルダ" })}：${session.cwd}`,
          ...(modelOption
            ? [`${pick({ zh: "模型", en: "Model", ja: "モデル" })}：${modelChipLabel(modelOption, locale)}`]
            : []),
          ...(usage?.contextWindow
            ? [
                `${pick({ zh: "上下文", en: "Context", ja: "コンテキスト" })}：${usage.usedTokens ?? 0} / ${usage.contextWindow} tokens`,
              ]
            : []),
        ];
        Alert.alert(
          pick({ zh: "会话状态", en: "Session Status", ja: "セッション状態" }),
          lines.join("\n"),
        );
        break;
      }
      case "clear_draft":
        break;
    }
    return "handled" as const;
  };
  return { commands, send };
}
