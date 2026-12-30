import type { SessionSummary } from "@linkshell/wire";
import type { ClientActions } from "@linkshell/client-core";
import { router } from "expo-router";
import { Alert } from "react-native";
import { sessionTitle } from "@/lib/describe";
import { haptics } from "@/lib/haptics";
import { describeActionError, mt } from "@/lib/locale";
import { currentLocale, localText, pickLocaleText } from "@/lib/locale-text";
import { showToast } from "@/lib/toast";
import { branchLabel } from "@/lib/worktree";
import { agentLook } from "@/theme/agents";

// Rename, archive and delete, the same from a session's menu and a list row.

type Actions = Pick<ClientActions, "archive" | "deleteSession" | "listWorktrees">;

function failed(title: string, reason: unknown) {
  haptics.error();
  Alert.alert(title, describeActionError(reason));
}

export function renameSession(session: SessionSummary, computerKey?: string) {
  router.push({ pathname: "/rename", params: computerKey ? { id: session.id, computerKey } : { id: session.id } });
}

export async function toggleArchived(session: SessionSummary, actions: Actions): Promise<boolean> {
  const wasArchived = Boolean(session.archived);
  const nextArchived = !wasArchived;
  try {
    await actions.archive(session.id, nextArchived);
    haptics.success();
    const title = sessionTitle(session);
    const shortTitle = title.length > 22 ? `${title.slice(0, 21)}…` : title;
    showToast({
      id: `archive:${session.id}`,
      message: nextArchived
        ? localText({ zh: `已归档「${shortTitle}」`, en: `Archived "${shortTitle}"`, ja: `「${shortTitle}」をアーカイブしました` })
        : localText({ zh: `已恢复「${shortTitle}」`, en: `Restored "${shortTitle}"`, ja: `「${shortTitle}」を復元しました` }),
      tone: "neutral",
      action: {
        label: localText({ zh: "撤销", en: "Undo", ja: "元に戻す" }),
        onAction: async () => {
          try {
            await actions.archive(session.id, wasArchived);
            haptics.success();
          } catch (reason) {
            failed(
              wasArchived
                ? localText({ zh: "没能归档", en: "Couldn't archive", ja: "アーカイブできませんでした" })
                : localText({ zh: "没能恢复", en: "Couldn't restore", ja: "復元できませんでした" }),
              reason,
            );
          }
        },
      },
    });
    return true;
  } catch (reason) {
    failed(
      wasArchived
        ? localText({ zh: "没能取消归档", en: "Couldn't unarchive", ja: "アーカイブを解除できませんでした" })
        : localText({ zh: "没能归档", en: "Couldn't archive", ja: "アーカイブできませんでした" }),
      reason,
    );
    return false;
  }
}

/** Where the agent keeps its own record, deleting removes it there too; says so. */
export function confirmDelete(session: SessionSummary, actions: Actions, onDeleted?: () => void) {
  const agent = agentLook(session.agent).name;
  const native = session.agent === "codex" || session.agent === "claude";
  const name = sessionTitle(session);
  const title = localText({ zh: `删除「${name}」？`, en: `Delete “${name}”?`, ja: `「${name}」を削除しますか？` });
  const remove = (worktree?: "keep" | "remove") => {
    void actions.deleteSession(session.id, worktree).then(
      () => {
        haptics.success();
        onDeleted?.();
      },
      (reason: unknown) => failed(localText({ zh: "没能删除", en: "Couldn't delete", ja: "削除できませんでした" }), reason),
    );
  };
  const plain = () =>
    Alert.alert(title, native
      ? localText({ zh: `${agent} 里的这段对话也会一起删除，无法恢复。`, en: `The conversation in ${agent} is deleted too. This can't be undone.`, ja: `${agent} 内のこの会話も削除されます。元に戻せません。` })
      : localText({ zh: "会从 LinkShell 里移除，无法恢复。", en: "It's removed from LinkShell. This can't be undone.", ja: "LinkShell から削除されます。元に戻せません。" }), [
      { text: mt("common.cancel"), style: "cancel" },
      { text: localText({ zh: "删除", en: "Delete", ja: "削除" }), style: "destructive", onPress: () => remove() },
    ]);
  if (!session.worktree) {
    plain();
    return;
  }
  // The session has a worktree of its own: with work in it that exists nowhere
  // else, say what deleting would lose and let it be kept.
  void actions
    .listWorktrees()
    .then((worktrees) => worktrees.find((entry) => entry.sessions.includes(session.id)))
    .catch(() => undefined)
    .then((entry) => {
      if (!entry || entry.sessions.length > 1 || (!entry.dirty && entry.ahead === 0)) {
        plain();
        return;
      }
      const locale = currentLocale();
      const ahead = entry.ahead;
      const parts = [
        ahead ? pickLocaleText(locale, { zh: `${ahead} 个提交`, en: `${ahead} commit${ahead === 1 ? "" : "s"}`, ja: `${ahead} 件のコミット` }) : null,
        entry.dirty ? pickLocaleText(locale, { zh: "未提交的改动", en: "uncommitted changes", ja: "未コミットの変更" }) : null,
      ].filter(Boolean);
      const lost = parts.join(" / ");
      const lostInSentence = parts.join(pickLocaleText(locale, { zh: "和", en: " and ", ja: "と" }));
      const branch = branchLabel(entry.branch, 40);
      Alert.alert(title, pickLocaleText(locale, {
        zh: `它在 worktree「${branch}」里工作，里面还有${lostInSentence}。`,
        en: `It works in worktree “${branch}”, which still has ${lostInSentence}.`,
        ja: `worktree「${branch}」で作業しており、${lostInSentence}が残っています。`,
      }), [
        { text: mt("common.cancel"), style: "cancel" },
        { text: pickLocaleText(locale, { zh: "保留 worktree（改动还在）", en: "Keep worktree (changes stay)", ja: "worktree を残す（変更は保持）" }), onPress: () => remove("keep") },
        { text: pickLocaleText(locale, { zh: `一起删除（丢弃${ahead ? " " : ""}${lost}）`, en: `Delete both (lose ${lost})`, ja: `まとめて削除（${lost}を破棄）` }), style: "destructive", onPress: () => remove("remove") },
      ]);
    });
}
