import { terminalOrigin, rememberTerminalOrigin, useTerminalFontSize, setTerminalFontSize, TERMINAL_FONT_MIN, TERMINAL_FONT_MAX, TERMINAL_FONT_DEFAULT } from "@/lib/terminal-preferences";
import { describeActionError, useLocale } from "@/lib/locale";
import { localText } from "@/lib/locale-text";
import * as Clipboard from "expo-clipboard";
import { File } from "expo-file-system";
import { readTerminalWindow, restoreTerminalRecording, restoreTerminalState } from "@/lib/terminal-replay";
import { router, Stack, useLocalSearchParams } from "expo-router";
import { useIsFocused } from "expo-router/react-navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Alert, Keyboard, Platform, Pressable, StyleSheet, useColorScheme, View } from "react-native";
import { Text } from "@/components/fixed-text";
import { useKeyboardState, useReanimatedKeyboardAnimation } from "react-native-keyboard-controller";
import Animated, { useAnimatedStyle } from "react-native-reanimated";
import { usePageInsets } from "@/components/adaptive-page";
import { Button } from "@/components/button";
import { BranchTag } from "@/components/branch-tag";
import { ConnectionBanner } from "@/components/connection-banner";
import { Glass } from "@/components/glass";
import { HeaderActions, type HeaderAction } from "@/components/header-actions";
import { Icon } from "@/components/icon";
import { TerminalHistory } from "@/components/terminal/terminal-history";
import { TerminalControls } from "@/components/terminal/terminal-controls";
import { darkTerminal, lightTerminal } from "@/components/terminal/themes";
import { NativeTerminal, type NativeTerminalHandle, type TerminalKeyModifiers } from "../../modules/link-terminal/src";
import { useIPadKeyboard } from "@/lib/use-ipad-keyboard";
import { useContentWidth } from "@/lib/content-width";
import { useActions, useClient, useConnection, useOptionalConnection } from "@/lib/client";
import { listComputers, useComputers } from "@/lib/computers";
import { LoadingState } from "@/components/state-views";
import { sessionTitle } from "@/lib/describe";
import { shortPath } from "@/lib/format";
import { haptics } from "@/lib/haptics";
import {
  chunkRawTerminalData,
  cleanTerminalOutputForAgent,
  encodeTerminalKeySequence,
  sanitizeTerminalPasteText,
  terminalKeyNameFromInput,
} from "@/lib/terminal-paste";
import { branchOf, useGitInfo } from "@/lib/worktree";
import { holdTerminal } from "@/lib/terminal-attach";
import { createTrailingResize, RecentOutput } from "@/lib/terminal-stream";
import { terminalState, useTerminals } from "@/lib/terminals";
import { pickFile, pickPhoto, shellQuote, upload, type Picked } from "@/lib/upload";
import { colors } from "@/theme/colors";
import { type, radius } from "@/theme/type";

const MAX_RECENT_OUTPUT_CHARS = 65_536;

/**
 * One host terminal, full screen. Output streams in by seq; after a reconnect
 * the host sends only what was missed, or a full redraw if it no longer can.
 */
export function TerminalScreen() {
  const { id, computerKey } = useLocalSearchParams<{ id: string; computerKey?: string }>();
  const focused = useIsFocused();
  const { t } = useLocale();
  const { computer } = useConnection();
  const saved = useComputers((state) => state.saved);
  const live = useComputers((state) => state.live);
  const lanHosts = useComputers((state) => state.lanHosts);
  const hasTarget = !computerKey || listComputers({ saved, live, lanHosts }).some((entry) => entry.key === computerKey);
  const matchingComputer = !computerKey || computerKey === computer.key;
  useEffect(() => {
    if (focused && computerKey && hasTarget && !matchingComputer) {
      useComputers.getState().select(computerKey);
    }
  }, [focused, computerKey, hasTarget, matchingComputer]);
  if (!id) return null;
  if (computerKey && hasTarget && !matchingComputer) {
    return (
      <View style={{ flex: 1, backgroundColor: colors.background }}>
        <LoadingState label={t("common.loading")} />
      </View>
    );
  }
  return <TerminalContent key={`${computer.key}:${id}`} terminalId={id} />;
}

/**
 * One host terminal, standalone or embedded inside iPad's right tool pane. Output
 * streams in by seq; after a reconnect the host sends only what was missed, or a
 * full redraw if it no longer can.
 */
export function TerminalContent({
  terminalId: id,
  embedded = false,
  active = true,
  onReplaceTerminal,
  onClosed,
}: {
  terminalId: string;
  embedded?: boolean;
  active?: boolean;
  onReplaceTerminal?: (terminalId: string) => void;
  onClosed?: () => void;
}) {
  const { link, computer } = useConnection();
  const { pick, t } = useLocale();
  const connection = useOptionalConnection();
  const { send: sendSessionPrompt } = useActions();
  // Sessions are read when output is sent, not subscribed: any session's update anywhere
  // would otherwise re-render the whole terminal screen.
  const online = useClient((state) => state.status === "online");
  const hostPlatform = useClient((state) => state.machine?.platform);
  const { terminals, loaded } = useTerminals();
  const info = terminals.find((terminal) => terminal.id === id);
  // Where the terminal started: its branch, when that's a git repository.
  const branch = branchOf(useGitInfo(info?.cwd));
  const insets = usePageInsets();
  const contentWidth = useContentWidth();
  const terminalSize = useRef<{ id: string; cols: number; rows: number } | null>(null);
  const resizer = useMemo(
    () =>
      createTrailingResize((size) => {
        if (attaching.current || terminalSize.current?.id !== id || link.status !== "online") return;
        void link.call("terminals.resize", { terminalId: id, cols: size.cols, rows: size.rows }).catch(() => {
          terminalSize.current = null;
        });
      }),
    [id, link],
  );
  useEffect(() => () => resizer.cancel(), [resizer]);
  const [shortViewport, setShortViewport] = useState(false);
  const keyboardOpen = useKeyboardState((state) => state.isVisible);
  const [embeddedFocused, setEmbeddedFocused] = useState(false);
  useEffect(() => {
    if (!embedded) return;
    if (!active) setEmbeddedFocused(false);
  }, [embedded, active]);
  useEffect(() => {
    if (!embedded) return;
    const sub = Keyboard.addListener("keyboardDidHide", () => setEmbeddedFocused(false));
    return () => sub.remove();
  }, [embedded]);
  const ipadKeyboard = useIPadKeyboard(embedded && active && embeddedFocused, embedded);
  // Resize Ghostty once to the keyboard's target grid. Only the transform
  // follows the frame-by-frame animation, so Metal/Canvas doesn't reflow the
  // entire scrollback for every intermediate row count.
  const keyboardInset = useKeyboardState((state) => state.isVisible ? state.height : 0);
  const { height: keyboardHeight } = useReanimatedKeyboardAnimation();
  const lift = useAnimatedStyle(() => ({
    transform: [{ translateY: keyboardInset + keyboardHeight.value }],
  }), [keyboardInset]);
  const theme = useColorScheme() === "dark" ? darkTerminal : lightTerminal;
  const view = useRef<NativeTerminalHandle>(null);
  const fontSize = useTerminalFontSize();
  const fontDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [ctrl, setCtrl] = useState(false);
  const [alt, setAlt] = useState(false);
  const [cmd, setCmd] = useState(false);
  const altRef = useRef(false);
  const cmdRef = useRef(false);
  const setAltArmed = useCallback((next: boolean) => {
    altRef.current = next;
    setAlt(next);
  }, []);
  const setCmdArmed = useCallback((next: boolean) => {
    cmdRef.current = next;
    setCmd(next);
  }, []);
  const [restoring, setRestoring] = useState(true);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const attaching = useRef(true);
  const inputGeneration = useRef(0);
  const pasteBarrier = useRef<Promise<void> | null>(null);
  const [recentOutput] = useState(() => new RecentOutput(MAX_RECENT_OUTPUT_CHARS));
  const lastFrameRef = useRef<number | undefined>(undefined);

  const linkedSession = info?.sessionId ?? terminalOrigin(computer.key, id);
  const [history, setHistory] = useState<{ throughFrame: number; recent: string } | null>(null);
  const closeHistory = useCallback(() => setHistory(null), []);
  const openHistory = useCallback(() => {
    Keyboard.dismiss();
    void view.current?.blur().catch(() => {});
    setHistory({ throughFrame: lastFrameRef.current ?? 0, recent: recentOutput.text() });
  }, [recentOutput]);

  const appendRecentOutput = useCallback((chunk: string) => recentOutput.append(chunk), [recentOutput]);

  const handleDebouncedFontSize = useCallback((nextSize: number) => {
    if (fontDebounceRef.current) clearTimeout(fontDebounceRef.current);
    fontDebounceRef.current = setTimeout(() => {
      setTerminalFontSize(nextSize);
    }, 180);
  }, []);

  useEffect(() => {
    return () => {
      if (fontDebounceRef.current) clearTimeout(fontDebounceRef.current);
    };
  }, []);

  useEffect(() => {
    let active = true;
    let generation = 0;
    let seq: number | undefined;
    let frame: number | undefined;
    let held: { seq: number; data: string; frame?: number }[] = [];
    let heldBytes = 0;
    let overflowed = false;
    let chain = Promise.resolve();
    attaching.current = true;
    recentOutput.clear();
    lastFrameRef.current = undefined;
    // The watch may follow this terminal too: leaving the screen must not end its stream.
    const releaseTerminal = holdTerminal(link, id);
    setRestoring(true);
    setRestoreError(null);

    // The host flushes as often as every 8 ms. While the native surface is
    // busy, combine pending output into bounded writes. An idle terminal still
    // echoes immediately, and reconnect resumes from the last completed write.
    let draining = false;
    const drain = async (attempt: number) => {
      // Take a finite cut. A busy process may never give us an empty
      // queue, but the reader should be able to scroll after replay.
      if (!active || attempt !== generation || overflowed) return;
      const pending = held;
      held = [];
      heldBytes = 0;
      for (let i = 0; i < pending.length;) {
        if (!active || attempt !== generation) return;
        const native = view.current;
        if (!native) throw new Error(localText({ zh: "终端尚未就绪", en: "The terminal isn't ready yet", ja: "ターミナルの準備ができていません" }));
        let last = pending[i++]!;
        if (seq !== undefined && last.seq <= seq) continue;
        if (seq !== undefined && last.seq !== seq + 1 && !last.data.startsWith("\x1bc")) {
          overflowed = true;
          return;
        }
        let data = last.data;
        while (i < pending.length && data.length + pending[i]!.data.length <= 65_536) {
          const next = pending[i]!;
          if (next.seq > last.seq + 1 || next.data.startsWith("\x1bc")) break;
          i++;
          if (next.seq <= last.seq) continue;
          data += next.data;
          last = next;
        }
        await native.write(data);
        if (!active) return;
        if (data.startsWith("\x1bc")) recentOutput.clear();
        appendRecentOutput(data);
        seq = last.seq;
        frame = last.frame;
        if (frame !== undefined) lastFrameRef.current = frame;
      }
    };
    const attach = (): void => {
      const attempt = ++generation;
      held = [];
      heldBytes = 0;
      overflowed = false;
      draining = false;
      inputGeneration.current += 1;
      pasteBarrier.current = null;
      attaching.current = true;
      setRestoring(true);
      setRestoreError(null);
      chain = chain.catch(() => {}).then(async () => {
        if (!active || attempt !== generation) return;
        try {
          const native = view.current;
          if (!native) throw new Error(localText({ zh: "终端尚未就绪", en: "The terminal isn't ready yet", ja: "ターミナルの準備ができていません" }));
          // Overlap the network attach RPC with native Metal/Canvas surface mount so cold opens don't pay serial mount + RTT latency.
          const attachPromise = link.call("terminals.attach", {
            terminalId: id,
            fromSeq: seq,
            replayFormat: "frames-v1",
            fromFrame: frame,
            snapshot: true,
          });
          const [attached] = await Promise.all([attachPromise, native.endReplay()]);
          if (!active || attempt !== generation) return;
          const canReplayFrames = native.supportsReplay();
          const result = !canReplayFrames && (attached.state || attached.recording)
            ? await link.call("terminals.attach", { terminalId: id, fromSeq: seq })
            : attached;
          if (!active || attempt !== generation) return;
          // A reconnect may interrupt replay between two pages. Until the
          // last page commits, a partially rebuilt grid is not a resume point.
          seq = undefined;
          frame = undefined;
          if (result.reset) {
            lastFrameRef.current = undefined;
            recentOutput.clear();
          }
          if (canReplayFrames && result.state) {
            const state = result.state;
            await restoreTerminalState(
              native,
              state,
              (offset) => link.call("terminals.state", { terminalId: id, snapshotId: state.snapshotId, offset }),
              () => active && attempt === generation,
            );
            frame = state.frame;
            lastFrameRef.current = state.frame;
          } else if (canReplayFrames && result.recording) {
            if (result.recording.afterFrame !== result.recording.throughFrame || result.reset) {
              await restoreTerminalRecording(
                native,
                result.recording,
                async (afterFrame, throughFrame) => {
                  const page = await link.call("terminals.replay", { terminalId: id, afterFrame, throughFrame });
                  if (active && attempt === generation) {
                    for (const f of page.frames) appendRecentOutput(f.data);
                  }
                  return page;
                },
                () => active && attempt === generation,
              );
            }
            frame = result.recording.throughFrame;
            lastFrameRef.current = result.recording.throughFrame;
          } else {
            appendRecentOutput(result.replay);
            await native.beginReplay(result.reset);
            try {
              await native.replay(result.replay, result.terminal.cols, result.terminal.rows);
            } finally {
              await native.endReplay();
            }
            frame = undefined;
          }
          if (!active || attempt !== generation) return;
          seq = result.seq;
          await drain(attempt);
          if (!active || attempt !== generation) return;
          if (overflowed) {
            attach();
            return;
          }
          attaching.current = false;
          if (held.length) scheduleDrain();
          setRestoring(false);
          const size = terminalSize.current;
          resizer.cancel();
          if (size?.id === id) void link.call("terminals.resize", { terminalId: id, cols: size.cols, rows: size.rows }).catch(() => {});
        } catch (error) {
          if (active && attempt === generation) {
            seq = undefined;
            frame = undefined;
            held = [];
            setRestoring(false);
            setRestoreError(error instanceof Error ? error.message : localText({ zh: "终端恢复失败", en: "Couldn't restore the terminal", ja: "ターミナルを復元できませんでした" }));
          }
        }
      });
    };
    const scheduleDrain = (): void => {
      if (attaching.current || draining || !active) return;
      const attempt = generation;
      draining = true;
      chain = chain.then(() => drain(attempt)).then(() => {
        if (!active || attempt !== generation) return;
        draining = false;
        if (overflowed) attach();
        else if (held.length) scheduleDrain();
      }).catch(() => {
        if (active && attempt === generation) attach();
      });
    };
    const offOutput = link.on("terminal.output", (chunk) => {
      if (chunk.terminalId !== id || overflowed) return;
      heldBytes += chunk.data.length;
      if (heldBytes > 4 * 1024 * 1024) {
        held = [];
        overflowed = true;
      } else held.push(chunk);
      scheduleDrain();
    });
    attach();
    const offOnline = link.onOnline(attach);
    return () => {
      active = false;
      inputGeneration.current += 1;
      pasteBarrier.current = null;
      attaching.current = true;
      generation++;
      offOutput();
      offOnline();
      releaseTerminal();
    };
  }, [appendRecentOutput, id, link, recentOutput, resizer, retry]);

  // One large paste can span multiple RPCs. Keep later keystrokes behind
  // its closing bracket without making ordinary typing wait for an RTT.
  const writeRawToPty = useCallback(
    async (data: string) => {
      const generation = inputGeneration.current;
      const chunks = chunkRawTerminalData(data);
      const previous = pasteBarrier.current;
      const write = async () => {
        if (previous) await previous;
        for (const chunk of chunks) {
          if (attaching.current || generation !== inputGeneration.current || link.status !== "online") {
            throw new Error(localText({ zh: "终端连接已中断", en: "Terminal disconnected", ja: "ターミナルが切断されました" }));
          }
          await link.call("terminals.input", { terminalId: id, data: chunk });
        }
      };
      const pending = write();
      if (chunks.length > 1) pasteBarrier.current = pending;
      try {
        await pending;
      } finally {
        if (pasteBarrier.current === pending) pasteBarrier.current = null;
      }
    },
    [id, link],
  );

  const send = useCallback(
    (data: string) => {
      if (attaching.current || link.status !== "online") return;
      const armedAlt = altRef.current;
      const armedCmd = cmdRef.current;
      if (armedAlt || armedCmd) {
        const mappedKey = terminalKeyNameFromInput(data);
        if (mappedKey || data.length === 1) {
          setAltArmed(false);
          setCmdArmed(false);
          // Delegate Alt-modified keys to Ghostty so Kitty/DECCKM/modifyOtherKeys modes stay truthful.
          if (armedAlt && !armedCmd && mappedKey && view.current) {
            void view.current.key(mappedKey, { ctrl, alt: true }).catch(() => {});
            return;
          }
          const encoded = encodeTerminalKeySequence(mappedKey ?? data, { ctrl, alt: armedAlt, cmd: armedCmd });
          if (encoded) {
            void writeRawToPty(encoded).catch(() => {});
            return;
          }
        }
      }
      void writeRawToPty(data).catch(() => {});
    },
    [ctrl, link, setAltArmed, setCmdArmed, writeRawToPty],
  );

  // Ghostty alone knows whether bracketed paste is currently enabled.
  const pasteTerminalText = useCallback(async (rawText: string) => {
    if (attaching.current || link.status !== "online" || !view.current) {
      throw new Error(localText({ zh: "终端尚未连接", en: "Terminal not connected", ja: "ターミナルが未接続です" }));
    }
    const text = sanitizeTerminalPasteText(rawText);
    if (text) await view.current.paste(text);
  }, [link]);

  const handlePasteClipboard = useCallback(async () => {
    if (attaching.current || link.status !== "online") return;
    // Prefer native Ghostty clipboard paste so bracketed paste mode, multiline safety dialogs,
    // and image clipboard imports all work natively without bypassing Ghostty.
    if (view.current) {
      try {
        await view.current.pasteClipboard();
        return;
      } catch {
        // Fall through to JS clipboard fallback only if native paste fails.
      }
    }
    try {
      const clip = await Clipboard.getStringAsync();
      if (!clip) return;
      await pasteTerminalText(clip);
    } catch (reason) {
      // Part of it may already be in the terminal: pasting it all again would type that part twice.
      haptics.error();
      Alert.alert(localText({ zh: "粘贴没有完成", en: "Paste didn't finish", ja: "貼り付けが完了しませんでした" }), describeActionError(reason));
    }
  }, [link, pasteTerminalText]);

  const handleKey = useCallback(
    (name: string, modifiers?: TerminalKeyModifiers) => {
      if (attaching.current || link.status !== "online") return;
      const armedAlt = altRef.current;
      const armedCmd = cmdRef.current;
      if (armedCmd) {
        setAltArmed(false);
        setCmdArmed(false);
        const seq = encodeTerminalKeySequence(name, {
          ...modifiers,
          ctrl: modifiers?.ctrl || ctrl,
          alt: modifiers?.alt || armedAlt,
          cmd: true,
        });
        if (seq) {
          void writeRawToPty(seq).catch(() => {});
          return;
        }
      }
      if (armedAlt) {
        setAltArmed(false);
        // Delegate Alt-armed keys to native Ghostty so arrows, backspace, and symbols respect active terminal modes.
        void view.current?.key(name, { ...modifiers, ctrl: modifiers?.ctrl || ctrl, alt: true }).catch(() => {});
        return;
      }
      void view.current?.key(name, modifiers).catch(() => {});
    },
    [ctrl, link, setAltArmed, setCmdArmed, writeRawToPty],
  );

  const captureOutputToAgent = useCallback(async () => {
    let raw = recentOutput.text();
    if (!raw.trim() && lastFrameRef.current && lastFrameRef.current > 0) {
      try {
        const throughFrame = lastFrameRef.current;
        const generation = inputGeneration.current;
        const page = await readTerminalWindow(link, id, throughFrame, () => generation === inputGeneration.current);
        if (generation !== inputGeneration.current) return;
        raw = page.data;
      } catch (reason) {
        if (!attaching.current) Alert.alert(t("common.retry"), describeActionError(reason));
        return;
      }
    }
    const cleaned = cleanTerminalOutputForAgent(raw, 60);
    if (!cleaned.trim()) {
      Alert.alert(localText({ zh: "抓取终端输出", en: "Capture terminal output", ja: "ターミナル出力を取得" }), localText({ zh: "当前终端暂无可发送的输出内容。", en: "This terminal has no output to send yet.", ja: "このターミナルには送信できる出力がまだありません。" }));
      return;
    }
    const headerLabel = [info?.title ?? localText({ zh: "终端", en: "Terminal", ja: "ターミナル" }), info?.cwd ? shortPath(info.cwd) : undefined].filter(Boolean).join(" · ");
    const formatted = `${localText({ zh: `终端输出（${headerLabel}）：`, en: `Terminal output (${headerLabel}):`, ja: `ターミナル出力（${headerLabel}）：` })}\n\`\`\`text\n${cleaned}\n\`\`\``;

    const liveSessions = Object.values(connection?.store.getState().sessions ?? {})
      .filter((s) => !s.archived)
      .sort((a, b) => {
        if (a.id === linkedSession || b.id === linkedSession) return Number(b.id === linkedSession) - Number(a.id === linkedSession);
        const sameCwdA = info?.cwd && a.cwd === info.cwd ? 1 : 0;
        const sameCwdB = info?.cwd && b.cwd === info.cwd ? 1 : 0;
        return sameCwdB - sameCwdA || b.updatedAt - a.updatedAt;
      })
      .slice(0, Platform.OS === "android" ? 1 : 3);

    Alert.alert(
      localText({ zh: "发送终端输出给 AI", en: "Send terminal output to AI", ja: "ターミナル出力を AI に送信" }),
      localText({ zh: `已抓取最近 ${cleaned.split("\n").length} 行终端输出`, en: `Captured the last ${cleaned.split("\n").length} lines of output`, ja: `直近 ${cleaned.split("\n").length} 行の出力を取得しました` }),
      [
        ...liveSessions.map((target) => ({
          text: localText({ zh: `发送到：${sessionTitle(target).slice(0, 22)}`, en: `Send to: ${sessionTitle(target).slice(0, 22)}`, ja: `送信先：${sessionTitle(target).slice(0, 22)}` }),
          onPress: () => {
            haptics.success();
            void sendSessionPrompt(target.id, [{ type: "text", text: formatted }]);
            router.push({ pathname: "/session/[id]", params: { id: target.id } });
          },
        })),
        {
          text: localText({ zh: "仅复制干净输出", en: "Copy clean output only", ja: "整形した出力のみコピー" }),
          onPress: () => {
            void Clipboard.setStringAsync(cleaned);
            haptics.success();
          },
        },
        { text: localText({ zh: "取消", en: "Cancel", ja: "キャンセル" }), style: "cancel" as const },
      ],
    );
  }, [connection, id, info?.cwd, info?.title, link, linkedSession, recentOutput, sendSessionPrompt, t]);

  const state = info ? terminalState(info) : undefined;
  const ended = state?.ended ?? false;

  const close = () => {
    Alert.alert(ended ? pick({ zh: "删除这条记录？", en: "Delete this record?", ja: "この記録を削除しますか？" }) : pick({ zh: "关闭这个终端？", en: "Close this terminal?", ja: "このターミナルを閉じますか？" }), ended ? pick({ zh: "它的输出也会一起删除。", en: "Its output will be deleted too.", ja: "出力もあわせて削除されます。" }) : pick({ zh: "里面正在运行的程序会被结束，记录会一起删除。", en: "Programs running in it will be ended, and its record deleted.", ja: "実行中のプログラムは終了し、記録も削除されます。" }), [
      { text: t("common.cancel"), style: "cancel" },
      {
        text: ended ? pick({ zh: "删除", en: "Delete", ja: "削除" }) : t("common.close"),
        style: "destructive",
        onPress: async () => {
          try {
            await link.call("terminals.close", { terminalId: id });
            rememberTerminalOrigin(computer.key, id, undefined);
            if (embedded && onClosed) onClosed();
            else router.dismissTo("/");
          } catch (reason) {
            Alert.alert(ended ? pick({ zh: "删除失败", en: "Delete failed", ja: "削除に失敗しました" }) : pick({ zh: "关闭失败", en: "Failed to close", ja: "閉じられませんでした" }), reason instanceof Error ? reason.message : String(reason));
          }
        },
      },
    ]);
  };

  // A file from the phone lands in the terminal's directory, and its path is
  // typed at the prompt, the way dropping a file on a desktop terminal does.
  const [uploading, setUploading] = useState<string | null>(null);
  const uploadQueue = useRef(Promise.resolve());
  const uploadContext = useRef<string | null>(id);
  useEffect(() => {
    uploadContext.current = id;
    return () => {
      uploadContext.current = null;
    };
  }, [id]);
  const sendPickedFile = (file: Picked, temporary = false) => {
    const cleanup = () => {
      if (temporary) {
        try {
          new File(file.uri).delete();
        } catch {
          /* OS cache cleanup can race us. */
        }
      }
    };
    if (!info || ended || !view.current) {
      cleanup();
      return;
    }
    const destination = view.current;
    const cwd = info.cwd;
    uploadQueue.current = uploadQueue.current.catch(() => {}).then(async () => {
      if (uploadContext.current === id) setUploading(file.name);
      try {
        const path = await upload(link, file, cwd);
        if (uploadContext.current !== id || view.current !== destination) return;
        if (attaching.current) throw new Error(pick({ zh: "终端正在恢复，请恢复后再粘贴文件路径", en: "The terminal is still restoring. Paste the file path once it's done.", ja: "ターミナルを復元中です。完了してからファイルパスを貼り付けてください" }));
        await pasteTerminalText(`${shellQuote(path)} `);
        haptics.success();
      } catch (reason) {
        if (uploadContext.current === id) {
          haptics.error();
          Alert.alert(pick({ zh: "上传失败", en: "Upload failed", ja: "アップロードに失敗しました" }), reason instanceof Error ? reason.message : String(reason));
        }
      } finally {
        cleanup();
        if (uploadContext.current === id) setUploading(null);
      }
    });
  };
  const sendFile = async (pick: () => Promise<Picked | null>) => {
    const file = await pick().catch(() => null);
    if (file) sendPickedFile(file);
  };

  const gone = loaded && !info;
  const rerun = () => {
    if (!info) return;
    haptics.medium();
    void link
      .call("terminals.create", {
        cwd: info.cwd,
        ...(info.sessionId ? { sessionId: info.sessionId } : {}),
        command: info.command,
        cols: info.cols,
        rows: info.rows,
      })
      .then(({ terminal }) => {
        if (linkedSession && !terminal.sessionId) rememberTerminalOrigin(computer.key, terminal.id, linkedSession);
        if (embedded && onReplaceTerminal) onReplaceTerminal(terminal.id);
        else router.replace({ pathname: "/terminal/[id]", params: { id: terminal.id, computerKey: computer.key } });
    }).catch((reason: unknown) => {
      // The computer's limit on terminals, a folder that is gone: say it, or the tap did nothing.
      haptics.error();
      Alert.alert(pick({ zh: "没能重新运行", en: "Couldn't run it again", ja: "再実行できませんでした" }), describeActionError(reason));
    });
  };

  const showCmd = !hostPlatform || hostPlatform === "darwin";

  // The header is set from these, so they change only when what it shows does: the screen also
  // re-renders on transcript and output changes, and a fresh header each time resets it.
  const headerHandlers = useRef({ captureOutputToAgent, sendFile, close, rerun });
  headerHandlers.current = { captureOutputToAgent, sendFile, close, rerun };
  const headerTitle = state?.title ?? pick({ zh: "终端", en: "Terminal", ja: "ターミナル" });
  const headerDetail = !branch && (ended || state?.busy) ? ` · ${state?.detail}` : "";
  const hasInfo = !!info;
  const cwd = info?.cwd;
  const gridCols = info?.cols;
  const gridRows = info?.rows;
  const screenOptions = useMemo(
    () => ({
      title: headerTitle,
      headerTitle: Platform.OS === "ios" ? undefined : () => (
        <View style={{ alignItems: Platform.OS === "ios" ? "center" : "flex-start", maxWidth: Math.max(100, Math.min(360, contentWidth - 144)) }}>
          <Text numberOfLines={1} style={[type.headline, { color: colors.label }]}>
            {headerTitle}
          </Text>
          {cwd !== undefined ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, maxWidth: 240 }}>
              <Text numberOfLines={1} style={[type.caption, { flexShrink: 1, color: colors.secondaryLabel }]}>
                {shortPath(cwd)}
                {headerDetail}
              </Text>
              {branch ? (
                <View style={{ flexShrink: 0 }}>
                  <BranchTag branch={branch} max={16} />
                </View>
              ) : null}
            </View>
          ) : null}
        </View>
      ),
      headerStyle: { backgroundColor: theme.background as string },
      headerShadowVisible: false,
      headerTransparent: false,
    }),
    [headerTitle, headerDetail, cwd, branch, contentWidth, theme.background],
  );
  const headerActions = useMemo((): HeaderAction[] => {
    const grid = gridCols !== undefined && gridRows !== undefined ? { cols: gridCols, rows: gridRows } : undefined;
    return [
      {
        kind: "button",
        key: "history",
        icon: { sf: "clock.arrow.circlepath", md: "history" },
        label: pick({ zh: "查看历史", en: "History", ja: "履歴" }),
        onPress: history ? closeHistory : openHistory,
      },
      {
        kind: "menu",
        key: "more",
        icon: { sf: "ellipsis", md: "more_vert" },
        label: pick({ zh: "更多", en: "More", ja: "その他" }),
        items: [
          {
            title: pick({ zh: "抓取输出发给 AI", en: "Send output to AI", ja: "出力を AI に送信" }),
            icon: { sf: "sparkles", md: "auto_awesome" },
            section: "send",
            onPress: () => void headerHandlers.current.captureOutputToAgent(),
          },
          ...(hasInfo && !ended
            ? [
                { title: pick({ zh: "上传照片", en: "Upload photo", ja: "写真をアップロード" }), icon: { sf: "photo", md: "image" } as const, section: "send", onPress: () => void headerHandlers.current.sendFile(pickPhoto) },
                { title: pick({ zh: "上传文件", en: "Upload file", ja: "ファイルをアップロード" }), icon: { sf: "doc.badge.arrow.up", md: "upload_file" } as const, section: "send", onPress: () => void headerHandlers.current.sendFile(pickFile) },
              ]
            : []),
          {
            // One row that opens: three size rows made the menu taller than the screen allows.
            title: pick({ zh: `字号（${fontSize}）`, en: `Font size (${fontSize})`, ja: `文字サイズ（${fontSize}）` }),
            icon: { sf: "textformat.size", md: "format_size" },
            section: "open",
            children: [
              {
                title: fontSize >= TERMINAL_FONT_MAX ? pick({ zh: "已是最大", en: "At maximum", ja: "最大です" }) : pick({ zh: "放大", en: "Larger", ja: "拡大" }),
                flatTitle: fontSize >= TERMINAL_FONT_MAX ? pick({ zh: `已是最大字号（${TERMINAL_FONT_MAX}）`, en: `Largest size (${TERMINAL_FONT_MAX})`, ja: `最大サイズです（${TERMINAL_FONT_MAX}）` }) : pick({ zh: `放大字号（${fontSize}）`, en: `Larger text (${fontSize})`, ja: `文字を拡大（${fontSize}）` }),
                icon: { sf: "textformat.size.larger", md: "text_increase" },
                onPress: () => setTerminalFontSize(Math.min(fontSize + 1, TERMINAL_FONT_MAX)),
              },
              {
                title: fontSize <= TERMINAL_FONT_MIN ? pick({ zh: "已是最小", en: "At minimum", ja: "最小です" }) : pick({ zh: "缩小", en: "Smaller", ja: "縮小" }),
                flatTitle: fontSize <= TERMINAL_FONT_MIN ? pick({ zh: `已是最小字号（${TERMINAL_FONT_MIN}）`, en: `Smallest size (${TERMINAL_FONT_MIN})`, ja: `最小サイズです（${TERMINAL_FONT_MIN}）` }) : pick({ zh: `缩小字号（${fontSize}）`, en: `Smaller text (${fontSize})`, ja: `文字を縮小（${fontSize}）` }),
                icon: { sf: "textformat.size.smaller", md: "text_decrease" },
                onPress: () => setTerminalFontSize(Math.max(fontSize - 1, TERMINAL_FONT_MIN)),
              },
              {
                title: fontSize === TERMINAL_FONT_DEFAULT ? pick({ zh: `已是默认（${TERMINAL_FONT_DEFAULT}）`, en: `Default (${TERMINAL_FONT_DEFAULT})`, ja: `標準です（${TERMINAL_FONT_DEFAULT}）` }) : pick({ zh: `恢复默认（${TERMINAL_FONT_DEFAULT}）`, en: `Reset (${TERMINAL_FONT_DEFAULT})`, ja: `標準に戻す（${TERMINAL_FONT_DEFAULT}）` }),
                flatTitle: pick({ zh: `恢复默认字号（${TERMINAL_FONT_DEFAULT}）`, en: `Reset font size (${TERMINAL_FONT_DEFAULT})`, ja: `標準サイズに戻す（${TERMINAL_FONT_DEFAULT}）` }),
                icon: { sf: "arrow.counterclockwise", md: "restart_alt" },
                // The grid follows the font; this is where its size is worth knowing.
                subtitle: grid ? pick({ zh: `现在 ${grid.cols} 列 × ${grid.rows} 行`, en: `Now ${grid.cols} columns × ${grid.rows} rows`, ja: `現在 ${grid.cols} 列 × ${grid.rows} 行` }) : undefined,
                onPress: () => setTerminalFontSize(TERMINAL_FONT_DEFAULT),
              },
            ],
          },
          ...(cwd !== undefined ? [{ title: pick({ zh: "预览网页", en: "Preview web page", ja: "Web ページをプレビュー" }), icon: { sf: "globe", md: "language" } as const, section: "open", onPress: () => router.push({ pathname: "/ports", params: { cwd } }) }] : []),
          {
            title: pick({ zh: "项目文件", en: "Project files", ja: "プロジェクトのファイル" }),
            icon: { sf: "folder", md: "folder_open" },
            section: "open",
            onPress: () => router.push({ pathname: "/files", params: cwd !== undefined ? { path: cwd } : {} }),
          },
          ...(hasInfo && !ended ? [{ title: pick({ zh: "重新运行", en: "Rerun", ja: "再実行" }), icon: { sf: "arrow.clockwise", md: "refresh" } as const, section: "end", onPress: () => headerHandlers.current.rerun() }] : []),
          { title: ended ? pick({ zh: "删除记录", en: "Delete record", ja: "記録を削除" }) : pick({ zh: "关闭终端", en: "Close terminal", ja: "ターミナルを閉じる" }), icon: { sf: ended ? "trash" : "xmark.circle", md: ended ? "delete" : "close" }, destructive: true, section: "end", onPress: () => headerHandlers.current.close() },
        ],
      },
    ];
  }, [pick, fontSize, hasInfo, ended, cwd, gridCols, gridRows, openHistory, history, closeHistory]);

  const controlsDisabled = !!history || gone || (!ended && (!online || restoring || !!restoreError));
  const bodyContent = (
    <>
        <View style={{ flex: 1 }} pointerEvents={history ? "none" : "auto"} accessibilityElementsHidden={!!history} importantForAccessibility={history ? "no-hide-descendants" : "auto"}>
          <NativeTerminal
            ref={view}
            theme={theme}
            fontSize={fontSize}
            onInput={(data) => {
              if (embedded) setEmbeddedFocused(true);
              send(data);
            }}
            onFile={(file) => sendPickedFile(file, true)}
            onError={(message) => Alert.alert(pick({ zh: "终端", en: "Terminal", ja: "ターミナル" }), message)}
            onFontSize={handleDebouncedFontSize}
            onModifiers={({ ctrl: activeMod }) => setCtrl(activeMod)}
            onResize={(cols, rows) => {
              if (cols < 2 || rows < 1 || (terminalSize.current?.id === id && terminalSize.current?.cols === cols && terminalSize.current?.rows === rows)) return;
              terminalSize.current = { id, cols: Math.max(10, cols), rows: Math.max(4, rows) };
              if (attaching.current || link.status !== "online") return;
              resizer.request({ cols: Math.max(10, cols), rows: Math.max(4, rows) });
            }}
            style={{ flex: 1, backgroundColor: theme.background }}
          />
          {restoring || restoreError ? (
            <View style={{ position: "absolute", inset: 0, alignItems: "center", justifyContent: "center", gap: 12, backgroundColor: theme.background }}>
              {restoring ? <ActivityIndicator color={colors.secondaryLabel} /> : null}
              <Text style={[type.subhead, { color: colors.secondaryLabel }]}>{restoreError || pick({ zh: "正在恢复终端…", en: "Restoring terminal…", ja: "ターミナルを復元中…" })}</Text>
              {restoreError ? <Button title={t("common.retry")} onPress={() => setRetry((value) => value + 1)} /> : null}
            </View>
          ) : null}
          {uploading ? (
            <View pointerEvents="none" style={{ position: "absolute", top: 10, left: 0, right: 0, alignItems: "center" }}>
              <Glass style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 14, paddingVertical: 8, borderRadius: 18 }}>
                <ActivityIndicator size="small" color={colors.secondaryLabel} />
                <Text numberOfLines={1} style={[type.footnote, { color: colors.label, maxWidth: 220 }]}>
                  {pick({ zh: `正在上传 ${uploading}`, en: `Uploading ${uploading}`, ja: `${uploading} をアップロード中` })}
                </Text>
              </Glass>
            </View>
          ) : null}
          {gone ? (
            <View style={{ position: "absolute", inset: 0, alignItems: "center", justifyContent: "center", backgroundColor: theme.background }}>
              <Text style={[type.subhead, { color: colors.secondaryLabel }]}>{pick({ zh: "这个终端已经删除", en: "This terminal was deleted", ja: "このターミナルは削除されました" })}</Text>
            </View>
          ) : null}
        </View>
        <View
          pointerEvents={controlsDisabled ? "none" : "auto"}
          importantForAccessibility={history ? "no-hide-descendants" : "auto"} accessibilityElementsHidden={!!history}
          style={{ opacity: controlsDisabled ? 0.45 : 1, paddingHorizontal: 6, paddingTop: 4, paddingBottom: embedded ? (ipadKeyboard.overlap > 0 ? 6 : 8) : keyboardOpen ? 6 : insets.bottom + 8, width: "100%", maxWidth: 820, alignSelf: "center" }}>
          <Glass style={{ borderRadius: radius.panel, overflow: "hidden" }}>
            {ended ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 14, paddingVertical: 10 }}>
                <Icon
                  sf={state?.failed ? "exclamationmark.triangle.fill" : info?.interrupted ? "bolt.horizontal.circle.fill" : "checkmark.circle.fill"}
                  md={state?.failed ? "warning" : info?.interrupted ? "power_off" : "check_circle"}
                  size={16}
                  color={state?.failed ? colors.danger : colors.secondaryLabel}
                />
                <Text numberOfLines={1} style={[type.subhead, { flex: 1, color: colors.secondaryLabel }]}>
                  {state?.detail}
                </Text>
                <Button title={pick({ zh: "发给 AI", en: "Send to AI", ja: "AI に送信" })} variant="tonal" size="small" onPress={() => void captureOutputToAgent()} />
                <Button title={pick({ zh: "重新运行", en: "Rerun", ja: "再実行" })} variant="primary" size="small" onPress={rerun} />
              </View>
            ) : (
              <TerminalControls
                terminalId={id}
                cwd={cwd}
                ctrl={ctrl}
                alt={alt}
                cmd={cmd}
                showCmd={showCmd}
                keyboardOpen={keyboardOpen}
                compact={shortViewport && keyboardOpen}
                onToggleCtrl={() => {
                  if (!attaching.current) void view.current?.toggleCtrl().catch(() => {});
                }}
                onToggleAlt={() => setAltArmed(!altRef.current)}
                onToggleCmd={() => setCmdArmed(!cmdRef.current)}
                onKey={handleKey}
                onImage={() => void sendFile(pickPhoto)}
                onFile={() => void sendFile(pickFile)}
                onPaste={() => void handlePasteClipboard()}
                onInsert={pasteTerminalText}
                onSendVoice={async (text) => {
                  await writeRawToPty(sanitizeTerminalPasteText(text) + "\r");
                }}
                onCaptureOutput={() => void captureOutputToAgent()}
                onHistory={openHistory}
                onResume={() => void view.current?.focus().catch(() => {})}
                onKeyboard={() => {
                  if (embedded) setEmbeddedFocused(!keyboardOpen);
                  if (keyboardOpen) void view.current?.blur().catch(() => {});
                  else void view.current?.focus().catch(() => {});
                }}
              />
            )}
          </Glass>
        </View>
        {history && active && (
          <View style={[StyleSheet.absoluteFill, { backgroundColor: colors.background, paddingBottom: embedded ? 0 : insets.bottom }]}>
            <View style={{ flex: 1 }}>
              <TerminalHistory {...history} terminalId={id} sessionId={linkedSession} onClose={closeHistory} />
            </View>
          </View>
        )}
    </>
  );

  return (
    <View
      ref={embedded ? ipadKeyboard.ref : undefined}
      onLayout={embedded ? ipadKeyboard.measure : undefined}
      onTouchStart={embedded ? () => setEmbeddedFocused(true) : undefined}
      style={{
        flex: 1,
        backgroundColor: theme.background,
        paddingTop: embedded || Platform.OS === "android" ? 0 : insets.top,
        paddingBottom: embedded ? ipadKeyboard.overlap : 0,
      }}
    >
      {embedded ? null : (
        <>
          <Stack.Screen options={screenOptions} />
      <HeaderActions actions={headerActions} />
      {Platform.OS === "ios" && info ? (
        <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: 14, paddingBottom: 6 }}>
          <Pressable
            onPress={() => {
              haptics.selection();
              router.push({ pathname: "/files", params: { path: info.cwd } });
            }}
            accessibilityRole="button"
            accessibilityLabel={branch ? pick({ zh: `打开目录 ${shortPath(info.cwd)}，分支 ${branch}`, en: `Open folder ${shortPath(info.cwd)}, branch ${branch}`, ja: `フォルダ ${shortPath(info.cwd)} を開く、ブランチ ${branch}` }) : pick({ zh: `打开目录 ${shortPath(info.cwd)}`, en: `Open folder ${shortPath(info.cwd)}`, ja: `フォルダ ${shortPath(info.cwd)} を開く` })}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              paddingHorizontal: 10,
              height: 26,
              borderRadius: 13,
              borderCurve: "continuous",
              backgroundColor: pressed ? colors.fillStrong : colors.fill,
              flexShrink: 1,
            })}
          >
            <Icon sf="folder" md="folder_open" size={12} color={colors.secondaryLabel} />
            <Text numberOfLines={1} style={[type.caption, { color: colors.secondaryLabel, fontWeight: "500", flexShrink: 1 }]}>
              {shortPath(info.cwd)}
            </Text>
            {/* One capsule says where the shell is: the directory and its branch. */}
            {branch ? (
              <>
                <View style={{ width: StyleSheet.hairlineWidth * 2, height: 12, backgroundColor: colors.separator }} />
                <BranchTag branch={branch} max={18} />
              </>
            ) : null}
          </Pressable>
        </View>
      ) : null}
      <View style={{ paddingHorizontal: 14 }}>
        <ConnectionBanner />
      </View>
        </>
      )}
      {embedded ? (
        <View style={{ flex: 1 }} onLayout={({ nativeEvent }) => setShortViewport(nativeEvent.layout.height < 250)}>{bodyContent}</View>
      ) : (
        <View style={{ flex: 1, overflow: "hidden", paddingBottom: keyboardInset }}>
          <Animated.View
            style={[{ flex: 1 }, lift]}
            onLayout={({ nativeEvent }) => setShortViewport(nativeEvent.layout.height < 250)}
          >
            {bodyContent}
          </Animated.View>
        </View>
      )}
    </View>
  );
}
