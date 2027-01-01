import {
  attachmentsNeedUpload,
  buildPromptContentBlocks,
  groupModelPickerEntries,
  hasHostFeature,
  isUtf8TextBytes,
  MAX_ATTACHMENT_BYTES,
  MAX_INLINE_BYTES,
  requireHostFeature,
  resolveSubmissionId,
  turnModeLabel,
  UPLOAD_TIMEOUT_MS,
  validateAttachmentSize,
  type PendingPermission,
  type PendingSubmission,
  type QueueEntry,
} from "@linkshell/client-core";
import type { AgentInfo, ContentBlock, ProjectFileEntry, QuestionAnswer, SessionConfigOption, SessionDriver, TurnMode } from "@linkshell/wire";
import { randomUUID } from "expo-crypto";
import { Image } from "expo-image";
import * as ImagePicker from "expo-image-picker";
import * as DocumentPicker from "expo-document-picker";
import { File, Paths } from "expo-file-system";
import { Buffer } from "buffer";
import {
  base64ByteLength,
  draftAttachmentToInput,
  restoreComposerDraft,
  type DraftAttachment,
} from "@/lib/composer-drafts";
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, Alert, Pressable, ScrollView, View, type LayoutChangeEvent } from "react-native";
import { Text, TextInput } from "@/components/fixed-text";
import { KeyboardAwareScrollView, useKeyboardState, type KeyboardAwareScrollViewRef } from "react-native-keyboard-controller";
import { useContentHeight } from "@/lib/content-height";
import { composerCardsHeight, composerCardsKeyboardOffset, composerViewport, shouldStackComposerMetaRow } from "@/lib/composer-layout";
import Animated, { useReducedMotion } from "react-native-reanimated";
import { subscribeComposerFocus, useComposerDraft, useComposerQuotes } from "@/lib/use-composer-draft";
import { composeTextWithQuotes } from "@/lib/composer-quotes";
import { fadeEntering, fadeExiting } from "@/lib/motion";
import { QuoteCard } from "./quote-card";
import { useIsFocused } from "expo-router/react-navigation";
import type { MenuAction } from "@react-native-menu/menu";
import { useActions, useClient, useConnection } from "@/lib/client";
import { applyAtMention, extractAtMention } from "@/lib/coding-ux";
import { commandDetail, commandQuery, matchCommands, normalizeCommandText, type Command } from "@/lib/commands";
import { haptics } from "@/lib/haptics";
import { imageMimeType } from "@/lib/image-type";
import { formatComposerConfigSummary, isRisky, isToggle, optionLabel, valueHint, valueLabel } from "@/lib/labels";
import { describeActionError, useLocale, type LocalizedTriplet } from "@/lib/locale";
import { queuedSendAction } from "@/lib/queued-send-action";
import { agentLook } from "@/theme/agents";
import { colors } from "@/theme/colors";
import { mono, radius, type } from "@/theme/type";
import { AppMenu } from "./app-menu";
import { Button } from "./button";
import { Glass } from "./glass";
import { Icon } from "./icon";
import { PermissionActions } from "./permission-actions";
import { PermissionContext, PermissionPager } from "./permission-context";
import { openAuthorization } from "@/lib/authorization";
import { mergeVoiceTranscript, useVoiceInput } from "@/lib/voice-input";
import { PlusMenu } from "./plus-menu";
import { QueuePanel } from "./queue-panel";
import { QuestionCard } from "./question-card";
import { UsageRing } from "./usage-ring";
import { StatusDot } from "./status";
import { VoiceInputBar } from "./voice-input-bar";

const MODE_SLASH_COMMANDS = new Set([
  "swarm",
  "boost",
  "plan",
  "goal",
  "teamwork",
  "teamwork-preview",
  "grill-me",
  "browser",
  "schedule",
]);

const ZERO_ARG_LOCAL_ACTIONS = new Set([
  "new",
  "clear_draft",
  "stop",
  "fork",
  "changes",
  "tasks",
  "context",
  "status",
  "commands",
]);

function parseLeadingMobileSlashTag(
  value: string,
  commands: readonly Command[],
): { command: Command; rawName: string; rest: string; isMode: boolean } | null {
  if (commands.length === 0) return null;
  const normalized = value.replace(/^／/, "/");
  const match = /^\/([a-zA-Z0-9_.:-]+) ([\s\S]*)$/.exec(normalized);
  if (!match) return null;
  const rawName = match[1]!;
  const key = rawName.toLowerCase();
  const found = commands.find(
    (cmd) =>
      cmd.name.toLowerCase() === key ||
      cmd.aliases?.some((alias) => alias.toLowerCase() === key),
  );
  if (!found || (found.action && ZERO_ARG_LOCAL_ACTIONS.has(found.action))) return null;
  return {
    command: found,
    rawName,
    rest: match[2] ?? "",
    isMode: MODE_SLASH_COMMANDS.has(found.name.toLowerCase()),
  };
}

const MAX_ATTACHMENTS = 4;
/** How far the cards' glass shadow reaches past them (pt); the composer's side padding bounds `side`. */
const CARD_SHADOW = { top: 10, side: 10, bottom: 14 };

interface ComposerProps {
  sessionId: string;
  cwd?: string;
  agent: string;
  agentInfo?: AgentInfo;
  online: boolean;
  /** Connection presentation only; sending and approval still require online. */
  connecting?: boolean;
  turnActive: boolean;
  /** The running turn's mode (client-core `liveTurnMode`), shown on the settings chip. */
  turnMode?: TurnMode;
  driver?: SessionDriver;
  permission?: PendingPermission;
  permissions?: PendingPermission[];
  permissionCount: number;
  config: SessionConfigOption[];
  /** Fallback model from session summary when an older host omits a `model` config option. */
  sessionModel?: string;
  commands: Command[];
  usage?: { usedTokens?: number; contextWindow?: number };
  bottomInset: number;
  accessoryHeight?: number;
  keyboardOffset?: number;
  autoFocusOnPoseEntry?: boolean;
  autoStartVoice?: boolean;
  onAutoStartVoiceConsumed?: () => void;
  leadingContent?: ReactNode;
  onLayout?: (event: LayoutChangeEvent) => void;
  onSend: (
    content: ContentBlock[],
    steer?: boolean,
    clientMessageId?: string,
    sendOptions?: { confirmBeforeShow?: boolean; onExternalLock?: (reason?: string) => void },
  ) => Promise<"started" | "steered" | "queued" | "duplicate" | "failed" | "handled">;
  onStop: () => Promise<void>;
  onRespond: (requestId: string, optionId: string) => Promise<void>;
  /** Answers the questions of a pending request. */
  onAnswer: (requestId: string, answers: QuestionAnswer[]) => Promise<void>;
  onTakeover: () => Promise<void>;
  /** Forks an externally locked session into a LinkShell-owned thread and opens it. */
  onFork?: () => Promise<void>;
  /** Opens the sheet with every session setting. */
  onSettings: () => void;
  /** Messages the computer holds until the current turn ends. */
  queue?: QueueEntry[];
  onUnqueue: (clientMessageId: string) => void;
  /** Takes a queued message out of the queue; what it said goes back into the input. */
  onTakeQueued: (clientMessageId: string) => Promise<ContentBlock[] | undefined>;
  onSendQueuedNow: (clientMessageId: string) => Promise<void>;
  onReorderQueue: (clientMessageIds: string[]) => void;
  /** Opens the sheet with all of the agent's commands (what it picks is written into this session's draft). */
  onCommands: () => void;
}

type Blocked = { title: string; detail?: string; allowOutbox?: boolean } | null;

function blockedReason(
  props: Pick<ComposerProps, "agent" | "online" | "connecting" | "agentInfo">,
  pick: (copy: LocalizedTriplet) => string,
): Blocked {
  const name = agentLook(props.agent).short;
  const info = props.agentInfo;
  if (info && !info.installed) {
    return {
      title: pick({ zh: `这台电脑上没有 ${name}`, en: `${name} is not installed`, ja: `${name} がインストールされていません` }),
      detail: info.problem,
    };
  }
  if (info?.auth?.state === "missing") {
    return {
      title: pick({ zh: `${name} 还没登录`, en: `${name} is not signed in`, ja: `${name} にサインインしていません` }),
      detail: info.auth.hint,
    };
  }
  if (info?.tier === "terminal") {
    return {
      title: pick({ zh: "这个 Agent 只有终端", en: "Terminal-only agent", ja: "ターミナル専用エージェント" }),
      detail: pick({ zh: "请在终端里输入", en: "Please type inside the terminal", ja: "ターミナルで入力してください" }),
    };
  }
  if (!props.online) {
    // Prompts sent while connecting or offline persist to SQLite outbox and transmit automatically on reconnect.
    if (props.connecting) return null;
    return {
      title: pick({ zh: "电脑离线，消息将暂存待重连发送", en: "Offline — messages queue until reconnected", ja: "オフライン — 再接続後に自動送信されます" }),
      detail: pick({ zh: "发出的消息会先保存在本地发件箱，电脑重连后自动发送", en: "Messages save to your local outbox and send automatically once reconnected", ja: "送信したメッセージは端末に保存され、再接続後に送信されます" }),
      allowOutbox: true,
    };
  }
  return null;
}

export const Composer = memo(function Composer(props: ComposerProps) {
  const { agent, turnActive, driver, permission: firstPermission, permissions: permissionList, permissionCount, config, bottomInset } = props;
  const { locale, t, pick, speechLocale } = useLocale();
  const { link } = useConnection();
  const { setConfig, agentModels } = useActions();
  const machine = useClient((state) => state.machine);
  const uploadCacheRef = useRef<Map<string, string>>(new Map());
  const pendingSubmissionRef = useRef<PendingSubmission | undefined>(undefined);
  const sendingRef = useRef(false);
  const [sending, setSending] = useState(false);
  const allPermissions = useMemo(
    () => (permissionList?.length ? permissionList : firstPermission ? [firstPermission] : []),
    [permissionList, firstPermission],
  );
  const [permIndex, setPermIndex] = useState(0);
  useEffect(() => {
    setPermIndex(0);
    uploadCacheRef.current.clear();
    pendingSubmissionRef.current = undefined;
  }, [props.sessionId]);
  useEffect(() => {
    setPermIndex((current) => (allPermissions.length ? Math.min(current, allPermissions.length - 1) : 0));
  }, [allPermissions.length]);
  const safePermIndex = allPermissions.length ? Math.min(permIndex, allPermissions.length - 1) : 0;
  const permission = allPermissions[safePermIndex];
  const totalPermissions = Math.max(permissionCount, allPermissions.length);
  const height = useContentHeight();
  const keyboardHeight = useKeyboardState((state) => state.height);
  const viewport = composerViewport(height, keyboardHeight, bottomInset, props.accessoryHeight ?? 0, props.keyboardOffset ?? bottomInset);
  const { compact, textMaxHeight } = viewport;
  const [inputHeight, setInputHeight] = useState<number | null>(null);
  const [inputWidth, setInputWidth] = useState<number>(0);
  const measuredInputHeight = inputHeight ?? (compact ? 56 : 100);
  const cardsHeight = composerCardsHeight(viewport.available, measuredInputHeight, bottomInset, keyboardHeight);
  const cardsScroll = useRef<KeyboardAwareScrollViewRef>(null);
  const { text, setText, attachments, setAttachments } = useComposerDraft(props.sessionId);
  const { quotes, removeQuote, setQuotes, clearQuotes } = useComposerQuotes(props.sessionId);
  const reduced = useReducedMotion();
  const [selectionEnd, setSelectionEnd] = useState<number | undefined>(undefined);
  const focused = useIsFocused();
  const [flash, setFlash] = useState<string | null>(null);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(flashTimer.current), []);
  const [stopping, setStopping] = useState(false);
  const name = agentLook(agent).short;
  const blocked = blockedReason(props, pick);
  const hardBlocked = Boolean(blocked && !blocked.allowOutbox);
  const tier = props.agentInfo?.tier;
  const handoffDriving = (tier === "handoff" && driver === "desktop") || (!tier && agent === "claude" && driver === "desktop");
  const multiClientDesktop = (tier === "multi_client" || (!tier && agent === "codex")) && driver === "desktop";
  const externalLocked = multiClientDesktop && (turnActive || hasHostFeature(machine, "externalLockObservation"));
  const [externalLockFallback, setExternalLockFallback] = useState<{ sessionId: string; reason?: string } | null>(null);
  const showExternalLockBanner = multiClientDesktop && externalLockFallback?.sessionId === props.sessionId;
  useEffect(() => {
    if (!multiClientDesktop && externalLockFallback) setExternalLockFallback(null);
  }, [multiClientDesktop, externalLockFallback]);
  const desktopDriving = handoffDriving || showExternalLockBanner;
  const trimmed = text.trim();
  const canUploadFiles = Boolean(props.cwd && hasHostFeature(machine, "fileManage"));
  const canAttachImages = (props.agentInfo?.capabilities.images ?? false) || canUploadFiles;
  const canAttachAudio = (props.agentInfo?.capabilities.audio ?? false) || canUploadFiles;
  const canAttachFiles = (props.agentInfo?.capabilities.embeddedContext ?? false) || canUploadFiles;
  const hasContent = trimmed.length > 0 || attachments.length > 0 || quotes.length > 0;
  const input = useRef<TextInput>(null);
  const poseFocused = useRef(false);
  useEffect(
    () =>
      subscribeComposerFocus(props.sessionId, () => {
        requestAnimationFrame(() => input.current?.focus());
      }),
    [props.sessionId],
  );
  const activeSlashTag = useMemo(
    () => parseLeadingMobileSlashTag(text, props.commands),
    [props.commands, text],
  );
  const displayText = activeSlashTag ? activeSlashTag.rest : text;
  const slashQuery = activeSlashTag ? undefined : commandQuery(text);
  const suggestions = useMemo(
    () => (slashQuery === undefined ? [] : matchCommands(props.commands, slashQuery, locale)),
    [props.commands, slashQuery, locale],
  );
  const hasCommands = tier !== "terminal";

  // `@file` fuzzy project autocomplete
  const atMention = useMemo(() => (slashQuery === undefined ? extractAtMention(displayText, selectionEnd) : undefined), [slashQuery, displayText, selectionEnd]);
  const hasAtMention = Boolean(atMention);
  const atMentionQuery = atMention?.query;
  const cwd = props.cwd;
  const online = props.online;
  const [fileMatches, setFileMatches] = useState<ProjectFileEntry[]>([]);
  const [filesLoading, setFilesLoading] = useState(false);

  useEffect(() => {
    if (!hasAtMention || !cwd || !online) {
      setFileMatches([]);
      setFilesLoading(false);
      return;
    }
    let cancelled = false;
    setFilesLoading(true);
    const timer = setTimeout(async () => {
      try {
        const res = await link.call("fs.projectFiles", {
          cwd,
          query: atMentionQuery || undefined,
          limit: 30,
        });
        if (!cancelled) setFileMatches(res.files ?? []);
      } catch {
        if (!cancelled) setFileMatches([]);
      } finally {
        if (!cancelled) setFilesLoading(false);
      }
    }, 120);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [atMentionQuery, cwd, hasAtMention, link, online]);

  const commandPicked = /^\s*\/[\S]+ $/.test(text);
  useEffect(() => {
    if (!focused || !commandPicked) return;
    const timer = setTimeout(() => input.current?.focus(), 350);
    return () => clearTimeout(timer);
  }, [focused, commandPicked]);

  const addImage = async (camera: boolean) => {
    const options: ImagePicker.ImagePickerOptions = { mediaTypes: ["images"], base64: true, quality: canUploadFiles ? 1 : 0.75, allowsMultipleSelection: !camera, selectionLimit: 4 };
    const maxBytes = canUploadFiles ? MAX_ATTACHMENT_BYTES : MAX_INLINE_BYTES;
    const limitMb = Math.round(maxBytes / (1024 * 1024));
    try {
      if (camera) {
        const permissionRes = await ImagePicker.requestCameraPermissionsAsync();
        if (!permissionRes.granted) {
          Alert.alert(
            pick({ zh: "没有相机权限", en: "Camera permission required", ja: "カメラの権限が必要です" }),
            pick({ zh: "可以在系统设置里允许 LinkShell 使用相机。", en: "Allow camera access in Settings.", ja: "システム設定でカメラを許可してください。" }),
          );
          return;
        }
      }
      const result = camera ? await ImagePicker.launchCameraAsync(options) : await ImagePicker.launchImageLibraryAsync(options);
      if (result.canceled) return;
      const readable = result.assets.filter((asset) => !!asset.base64);
      const picked = readable
        .map((asset, index): DraftAttachment | null => {
          const base64 = asset.base64!;
          const size = base64ByteLength(base64);
          if (size > maxBytes) return null;
          const mimeType = imageMimeType(base64, asset.mimeType);
          const ext = mimeType.split("/")[1]?.replace("jpeg", "jpg") ?? "jpg";
          return {
            id: randomUUID(),
            kind: "image",
            name: asset.fileName?.trim() || `image-${index + 1}.${ext}`,
            size,
            isText: false,
            uri: asset.uri,
            mimeType,
            data: base64,
          };
        })
        .filter((entry): entry is DraftAttachment => entry !== null);
      if (readable.length < result.assets.length) {
        // Not a size problem: the system handed over no data (a photo still in iCloud, say).
        Alert.alert(
          pick({ zh: "有图片没能读取", en: "Some images couldn't be read", ja: "読み込めない画像がありました" }),
          pick({ zh: "系统没有给出图片内容，可以等它下载到本机后再选一次。", en: "The system returned no data for them. Wait until they are downloaded to this device and pick again.", ja: "画像データを取得できませんでした。端末にダウンロードされてからもう一度選択してください。" }),
        );
      }
      if (picked.length < readable.length) {
        Alert.alert(
          pick({ zh: `图片超过 ${limitMb} MB 上限`, en: `Image exceeds ${limitMb} MB limit`, ja: `画像が ${limitMb} MB の上限を超えています` }),
          pick({
            zh: `单张图片不能超过 ${limitMb} MB，已跳过过大的图片，请压缩或换一张更小的图片。`,
            en: `Each image must be ${limitMb} MB or smaller. Oversized images were skipped.`,
            ja: `1枚あたり ${limitMb} MB 以下にしてください。`,
          }),
        );
      }
      if (picked.length) {
        if (!canUploadFiles && attachmentsNeedUpload(picked.map(draftAttachmentToInput), props.agentInfo?.capabilities)) {
          if (!hasHostFeature(machine, "fileManage")) {
            requireHostFeature(machine, "fileManage");
          }
          throw new Error(
            pick({
              zh: "缺少会话目录，无法上传该图片",
              en: "Missing session directory; cannot upload this image",
              ja: "セッションディレクトリが不明なため画像をアップロードできません",
            }),
          );
        }
        const room = Math.max(0, MAX_ATTACHMENTS - attachments.length);
        if (picked.length > room) showFlash(pick({ zh: `最多 ${MAX_ATTACHMENTS} 个附件，多出的没有添加`, en: `Up to ${MAX_ATTACHMENTS} attachments; the rest were not added`, ja: `添付は最大 ${MAX_ATTACHMENTS} 件です。残りは追加されませんでした` }));
        setAttachments((current) => [...current, ...picked].slice(0, MAX_ATTACHMENTS));
        haptics.selection();
      }
    } catch (error) {
      Alert.alert(pick({ zh: "没能添加图片", en: "Could not add image", ja: "画像を追加できませんでした" }), describeActionError(error));
    }
  };
  const inputDisabled = hardBlocked || desktopDriving;
  const addDocument = async (audio: boolean) => {
    const maxBytes = canUploadFiles ? MAX_ATTACHMENT_BYTES : MAX_INLINE_BYTES;
    try {
      const result = await DocumentPicker.getDocumentAsync({ type: audio ? "audio/*" : "*/*", copyToCacheDirectory: true, multiple: false });
      if (result.canceled) return;
      const asset = result.assets[0]!;
      const file = new File(asset.uri);
      try {
        validateAttachmentSize({ name: asset.name, size: asset.size ?? file.size }, locale, maxBytes);
        const rawBytes = new Uint8Array(await file.arrayBuffer());
        validateAttachmentSize({ name: asset.name, size: rawBytes.byteLength }, locale, maxBytes);
        const mimeType = asset.mimeType ?? "application/octet-stream";
        const isText = !audio && isUtf8TextBytes(rawBytes);
        const docText = isText ? Buffer.from(rawBytes).toString("utf8") : undefined;
        const picked: DraftAttachment = {
          id: randomUUID(),
          kind: audio ? "audio" : "resource",
          name: asset.name,
          size: rawBytes.byteLength,
          isText,
          uri: `attachment:${encodeURIComponent(asset.name)}`,
          mimeType,
          data: Buffer.from(rawBytes).toString("base64"),
          ...(docText !== undefined ? { text: docText } : {}),
        };
        if (!canUploadFiles && attachmentsNeedUpload([draftAttachmentToInput(picked)], props.agentInfo?.capabilities)) {
          if (!hasHostFeature(machine, "fileManage")) {
            requireHostFeature(machine, "fileManage");
          }
          throw new Error(
            pick({
              zh: "缺少会话目录，无法上传该文件",
              en: "Missing session directory; cannot upload this file",
              ja: "セッションディレクトリが不明なためファイルをアップロードできません",
            }),
          );
        }
        if (attachments.length >= MAX_ATTACHMENTS) showFlash(pick({ zh: `最多 ${MAX_ATTACHMENTS} 个附件，多出的没有添加`, en: `Up to ${MAX_ATTACHMENTS} attachments; the rest were not added`, ja: `添付は最大 ${MAX_ATTACHMENTS} 件です。残りは追加されませんでした` }));
        setAttachments((current) => [...current, picked].slice(0, MAX_ATTACHMENTS));
      } finally {
        if (file.uri.startsWith(Paths.cache.uri)) {
          try { file.delete(); } catch { /* Cache eviction is best effort. */ }
        }
      }
    } catch (error) {
      Alert.alert(pick({ zh: "没能添加附件", en: "Could not add attachment", ja: "添付ファイルを追加できませんでした" }), describeActionError(error));
    }
  };
  useEffect(() => {
    if (!props.autoFocusOnPoseEntry) { poseFocused.current = false; return; }
    if (!focused || inputDisabled || poseFocused.current) return;
    const frame = requestAnimationFrame(() => {
      if (!input.current) return;
      poseFocused.current = true;
      input.current.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [props.autoFocusOnPoseEntry, focused, inputDisabled]);

  const showFlash = (message: string) => {
    setFlash(message);
    // One timer: a newer message restarts it, and leaving the screen cancels it.
    clearTimeout(flashTimer.current);
    flashTimer.current = setTimeout(() => setFlash((current) => (current === message ? null : current)), 2600);
  };

  const sendWithText = async (overrideText?: string) => {
    if (sendingRef.current) return;
    const rawText = overrideText ?? text;
    const remember = overrideText === undefined ? voice.prepareEdit(rawText) : undefined;
    const body = rawText.trim();
    const currentAttachments = attachments;
    const currentQuotes = quotes;
    const canSend = body.length > 0 || currentAttachments.length > 0 || currentQuotes.length > 0;
    if (!canSend || inputDisabled) return;
    haptics.light();
    sendingRef.current = true;
    setSending(true);
    let clearedInput = false;
    try {
      const inputs = currentAttachments.map((item, idx) => draftAttachmentToInput(item, idx));
      if (attachmentsNeedUpload(inputs, props.agentInfo?.capabilities)) {
        if (!hasHostFeature(machine, "fileManage")) {
          requireHostFeature(machine, "fileManage");
        }
        if (!props.online) {
          throw new Error(
            pick({
              zh: "电脑离线，连上后再上传附件",
              en: "Computer is offline; reconnect to upload attachments",
              ja: "PC がオフラインのため添付ファイルをアップロードできません",
            }),
          );
        }
      }
      const composedBody = composeTextWithQuotes(currentQuotes, body);
      const content = await buildPromptContentBlocks({
        text: composedBody ? normalizeCommandText(composedBody) : "",
        attachments: inputs,
        capabilities: props.agentInfo?.capabilities,
        uploadDir: props.cwd,
        uploadCache: uploadCacheRef.current,
        callUpload: canUploadFiles
          ? (params, timeoutMs) => link.call("fs.upload", params, timeoutMs ?? UPLOAD_TIMEOUT_MS)
          : undefined,
        locale,
      });
      if (content.length === 0) return;
      const { submission } = resolveSubmissionId(pendingSubmissionRef.current, content, randomUUID);
      pendingSubmissionRef.current = submission;
      const deferClear = multiClientDesktop;
      if (!deferClear) {
        // Also for a message sent by voice: its words are already in the input, and left there a
        // second tap on send would say them again.
        setText("");
        setAttachments([]);
        clearQuotes();
        clearedInput = true;
      }
      if (!props.online) {
        showFlash(pick({ zh: "已暂存到离线发件箱，重连后自动发送", en: "Saved to outbox; will send when reconnected", ja: "オフライン送信トレイに保存しました。再接続後に送信されます" }));
      }
      let externalLockHit: { reason?: string } | undefined;
      const delivery = await props.onSend(content, false, submission.clientMessageId, {
        ...(deferClear ? { confirmBeforeShow: true } : {}),
        onExternalLock: (reason) => {
          externalLockHit = { reason };
        },
      });
      if (externalLockHit) {
        if (clearedInput) {
          setText((current) => current || rawText);
          setAttachments((current) => (current.length ? current : currentAttachments));
          setQuotes((current) => (current.length ? current : currentQuotes));
        }
        pendingSubmissionRef.current = undefined;
        setExternalLockFallback({ sessionId: props.sessionId, reason: externalLockHit.reason });
        haptics.error();
        return;
      }
      if (delivery !== "failed") {
        remember?.();
        if (deferClear) {
          setText("");
          setAttachments([]);
          clearQuotes();
        }
        setExternalLockFallback(null);
        pendingSubmissionRef.current = undefined;
        uploadCacheRef.current.clear();
      }
      if (delivery === "steered") showFlash(pick({ zh: "已插话，正在调整方向", en: "Steered into current turn", ja: "現在のターンに指示を反映しました" }));
      else if (delivery === "queued" && multiClientDesktop) {
        showFlash(
          turnActive
            ? pick({ zh: "已排入桌面端队列，本轮结束后自动开始", en: "Queued in desktop app; starts after current turn", ja: "デスクトップのキューに追加済み（ターン終了後に開始）" })
            : pick({ zh: "已交给桌面端队列，约 10 秒内自动开始", en: "Sent to desktop queue; starts within ~10s", ja: "デスクトップのキューへ送信済み（約10秒以内に開始）" }),
        );
      } else if (delivery === "failed") haptics.error();
    } catch (error) {
      if (clearedInput) {
        setText((current) => current || rawText);
        setAttachments((current) => (current.length ? current : currentAttachments));
        setQuotes((current) => (current.length ? current : currentQuotes));
      }
      Alert.alert(pick({ zh: "命令未执行", en: "Command failed", ja: "送信できませんでした" }), describeActionError(error));
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };

  const send = () => sendWithText();
  const [holdingVoice, setHoldingVoice] = useState(false);
  const holdModeRef = useRef(false);
  const holdStartYRef = useRef<number | null>(null);
  const holdCancelingRef = useRef(false);
  const voice = useVoiceInput({
    currentText: text,
    localeId: speechLocale,
    context: [props.cwd ?? "", agentLook(props.agent).short, props.sessionModel ?? ""],
    draftId: props.sessionId,
    onChangeText: setText,
    onSendAfterStop: (finalText) => void sendWithText(finalText),
    onError: (message) => {
      holdModeRef.current = false;
      holdStartYRef.current = null;
      holdCancelingRef.current = false;
      setHoldingVoice(false);
      showFlash(message);
    },
  });
  const cancelVoice = voice.cancel;
  const startVoice = voice.start;
  useEffect(() => {
    if (!focused) {
      holdModeRef.current = false;
      holdStartYRef.current = null;
      holdCancelingRef.current = false;
      setHoldingVoice(false);
      void cancelVoice();
    }
  }, [cancelVoice, focused]);
  useEffect(() => {
    if (!voice.recording && holdingVoice) {
      holdModeRef.current = false;
      holdStartYRef.current = null;
      holdCancelingRef.current = false;
      setHoldingVoice(false);
    }
  }, [voice.recording, holdingVoice]);

  // Siri / Action Button `linkshell:///quick-voice` trigger
  const { autoStartVoice, onAutoStartVoiceConsumed } = props;
  useEffect(() => {
    if (!autoStartVoice || !focused || inputDisabled) return;
    onAutoStartVoiceConsumed?.();
    const timer = setTimeout(() => {
      void startVoice();
    }, 180);
    return () => clearTimeout(timer);
  }, [autoStartVoice, focused, inputDisabled, onAutoStartVoiceConsumed, startVoice]);

  const editQueued = async (clientMessageId: string) => {
    let content: ContentBlock[] | undefined;
    try {
      content = await props.onTakeQueued(clientMessageId);
    } catch (error) {
      Alert.alert(pick({ zh: "没能取回这条消息", en: "Couldn't take the message back", ja: "メッセージを取り消せませんでした" }), describeActionError(error));
      return;
    }
    if (!content) {
      // It left the queue between the tap and the computer's answer.
      showFlash(pick({ zh: "这条消息已经发出，无法再编辑", en: "Already sent; it can no longer be edited", ja: "すでに送信されたため編集できません" }));
      return;
    }
    const queued = props.queue?.find((entry) => entry.clientMessageId === clientMessageId);
    const restored = restoreComposerDraft(content, randomUUID);
    const expectedAttachments = queued ? (queued.attachments ?? queued.images) : 0;
    // Queued from another device on an older host: the queue summary only counted attachments without returning blocks.
    if (expectedAttachments > restored.attachments.length) {
      showFlash(pick({ zh: "部分附件不在这台手机上，只取回了文字", en: "Some attachments aren't on this phone; only the text came back", ja: "一部の添付ファイルはこの端末にないため、テキストのみ戻しました" }));
    }
    if (restored.text) setText((current) => [restored.text, current.trim()].filter(Boolean).join("\n\n"));
    if (restored.attachments.length) setAttachments((current) => [...restored.attachments, ...current].slice(0, MAX_ATTACHMENTS));
  };

  const stop = async () => {
    haptics.medium();
    setStopping(true);
    try {
      await props.onStop();
    } finally {
      setStopping(false);
    }
  };

  // A question takes typed words as its answer. An approval doesn't: the turn is held on it, and
  // what is typed now waits in the queue behind it.
  const placeholder = permission
    ? permission.questions?.length
      ? pick({ zh: "或者直接告诉它该怎么做…", en: "Or type instructions directly…", ja: "または直接指示を入力…" })
      : pick({ zh: "先处理上面的请求，消息会排在它后面", en: "Answer the request above first; messages queue behind it", ja: "先に上のリクエストに応答してください。メッセージはその後に送信されます" })
    : turnActive
      ? pick({ zh: `排队一条消息，${name} 忙完这一轮就发`, en: `Queue a message for ${name}…`, ja: `${name} の次のターンに予約送信…` })
      : t("composer.placeholder");

  const order = { model: 0, model_config: 1, effort: 2, mode: 3, other: 4 } as const;
  const configShown = config
    .filter((option) => option.values.length > 1 || option.category === "model")
    .sort((a, b) => order[a.category] - order[b.category])
    .slice(0, 4);

  const showAtAutocomplete = Boolean(atMention && props.cwd && props.online);
  const hasInputExtras = !!(flash || attachments.length || blocked?.detail || (compact && configShown.length));
  const hasCards = !!(slashQuery !== undefined || showAtAutocomplete || props.leadingContent || permission || props.queue?.length || hasInputExtras);

  return (
    <View onLayout={props.onLayout} style={{ paddingHorizontal: 10, paddingBottom: bottomInset + 8, paddingTop: 6, gap: hasCards && cardsHeight > 0 ? 8 : 0 }}>
      {hasCards ? (
        <KeyboardAwareScrollView
          ref={cardsScroll}
          style={{ maxHeight: cardsHeight + CARD_SHADOW.top + CARD_SHADOW.bottom, flexGrow: 0, marginHorizontal: -CARD_SHADOW.side, marginTop: -CARD_SHADOW.top, marginBottom: -CARD_SHADOW.bottom }}
          contentContainerStyle={{ gap: 8, paddingHorizontal: CARD_SHADOW.side, paddingTop: CARD_SHADOW.top, paddingBottom: 12 + CARD_SHADOW.bottom }}
          bottomOffset={composerCardsKeyboardOffset(measuredInputHeight)}
          extraKeyboardSpace={-keyboardHeight}
          onLayout={() => { if (keyboardHeight > 0) cardsScroll.current?.assureFocusedInputVisible(); }}
          contentInsetAdjustmentBehavior="never"
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          automaticallyAdjustKeyboardInsets={false}
          nestedScrollEnabled
          bounces={false}
        >
          {slashQuery !== undefined ? (
            <Glass style={{ borderRadius: radius.panel, padding: 8 }}>
              {suggestions.length ? (
                <ScrollView
                  style={{ maxHeight: 220, marginTop: 6 }}
                  contentContainerStyle={{ paddingHorizontal: 4 }}
                  keyboardShouldPersistTaps="handled"
                  nestedScrollEnabled
                  showsVerticalScrollIndicator={suggestions.length > 5}
                >
                  {suggestions.map((command) => (
                    <Pressable
                      key={command.name}
                      accessibilityRole="button"
                      accessibilityLabel={`/${command.name}`}
                      onPress={() => {
                        haptics.selection();
                        setText(`/${command.name} `);
                      }}
                      style={({ pressed }) => ({
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 8,
                        minHeight: 44,
                        paddingVertical: 8,
                        paddingHorizontal: 8,
                        borderRadius: radius.control,
                        borderCurve: "continuous",
                        backgroundColor: pressed ? colors.fill : "transparent",
                      })}
                    >
                      <Text numberOfLines={1} style={{ flexShrink: 1, maxWidth: "55%", fontFamily: mono, fontSize: 14, color: colors.accent, fontWeight: "600" }}>/{command.name}</Text>
                      <Text numberOfLines={1} style={[type.footnote, { flex: 1, color: colors.secondaryLabel }]}>
                        {commandDetail(command, locale)}
                      </Text>
                    </Pressable>
                  ))}
                </ScrollView>
              ) : (
                <Text style={[type.footnote, { padding: 12, color: colors.secondaryLabel }]}>
                  {props.commands.length
                    ? pick({ zh: "没有匹配的命令 · 可以打开命令面板查看全部", en: "No matching command · Open Command Palette for all", ja: "一致するコマンドがありません" })
                    : pick({ zh: "Agent 尚未报告命令 · 连接或接管后会自动更新", en: "Agent has not reported slash commands yet", ja: "スラッシュコマンドがまだ読み込まれていません" })}
                </Text>
              )}
            </Glass>
          ) : null}

          {showAtAutocomplete ? (
            <Glass style={{ borderRadius: radius.panel, padding: 8 }}>
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 8, paddingTop: 2, paddingBottom: 4 }}>
                <Text style={[type.caption, { color: colors.secondaryLabel, fontWeight: "600" }]}>{t("composer.mentionFiles")}</Text>
                {filesLoading ? <ActivityIndicator size="small" color={colors.secondaryLabel} /> : null}
              </View>
              {fileMatches.length > 0 ? (
                <ScrollView
                  style={{ maxHeight: 200 }}
                  contentContainerStyle={{ paddingHorizontal: 4 }}
                  keyboardShouldPersistTaps="handled"
                  nestedScrollEnabled
                  showsVerticalScrollIndicator={fileMatches.length > 5}
                >
                  {fileMatches.map((entry) => (
                    <Pressable
                      key={entry.relativePath}
                      accessibilityRole="button"
                      accessibilityLabel={`@${entry.relativePath}`}
                      onPress={() => {
                        haptics.selection();
                        const nextBody = applyAtMention(displayText, entry.relativePath, selectionEnd);
                        setText(activeSlashTag ? `/${activeSlashTag.rawName} ${nextBody}` : nextBody);
                      }}
                      style={({ pressed }) => ({
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 8,
                        minHeight: 40,
                        paddingVertical: 6,
                        paddingHorizontal: 8,
                        borderRadius: radius.control,
                        borderCurve: "continuous",
                        backgroundColor: pressed ? colors.fill : "transparent",
                      })}
                    >
                      <Icon sf={entry.isDir ? "folder" : "doc.text"} md={entry.isDir ? "folder" : "description"} size={15} color={colors.accent} />
                      <Text numberOfLines={1} style={{ flex: 1, fontFamily: mono, fontSize: 13, color: colors.label }}>
                        {entry.relativePath}
                      </Text>
                    </Pressable>
                  ))}
                </ScrollView>
              ) : (
                <Text style={[type.footnote, { padding: 10, color: colors.secondaryLabel }]}>
                  {filesLoading ? t("composer.mentionSearching") : t("composer.mentionEmpty")}
                </Text>
              )}
            </Glass>
          ) : null}

          {props.leadingContent}
          {permission ? (
            <View collapsable={false} style={{ flexShrink: 0, gap: 6 }}>
              {permission.questions?.length ? (
                <>
                  {totalPermissions > 1 ? (
                    <View style={{ flexDirection: "row", justifyContent: "flex-end", paddingHorizontal: 4 }}>
                      <PermissionPager
                        index={safePermIndex}
                        total={totalPermissions}
                        onPrev={() => setPermIndex((i) => Math.max(0, i - 1))}
                        onNext={() => setPermIndex((i) => Math.min(allPermissions.length - 1, i + 1))}
                      />
                    </View>
                  ) : null}
                  <QuestionCard
                    sessionId={props.sessionId}
                    contained
                    key={permission.requestId}
                    request={permission}
                    // The pager above already says which of them this is.
                    count={1}
                    agentName={name}
                    disabled={!props.online}
                    onAnswer={props.onAnswer}
                    onChoose={props.onRespond}
                  />
                </>
              ) : (
                <Glass style={{ borderRadius: radius.panel, padding: 14, gap: 10 }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                    <Icon sf="hand.raised.fill" md="front_hand" size={15} color={colors.waiting} />
                    <Text numberOfLines={2} style={[type.subhead, { flex: 1, color: colors.label, fontWeight: "600" }]}>
                      {permission.title}
                    </Text>
                    <PermissionPager
                      index={safePermIndex}
                      total={totalPermissions}
                      onPrev={() => setPermIndex((i) => Math.max(0, i - 1))}
                      onNext={() => setPermIndex((i) => Math.min(allPermissions.length - 1, i + 1))}
                    />
                  </View>
                  <PermissionContext request={permission} />
                  <PermissionActions
                    key={permission.requestId}
                    options={permission.options}
                    disabled={!props.online}
                    size="large"
                    onChoose={(optionId) => {
                      openAuthorization(permission, optionId);
                      return props.onRespond(permission.requestId, optionId);
                    }}
                  />
                  {tier === "multi_client" || tier === "handoff" ? (
                    <Text style={[type.caption, { color: colors.tertiaryLabel, textAlign: "center" }]}>
                      {pick({ zh: "在哪边回答都行，另一边会同步收起", en: "Answer on either device; the other syncs immediately", ja: "どちらの端末で応答しても同期されます" })}
                    </Text>
                  ) : null}
                </Glass>
              )}
            </View>
          ) : null}

          {props.queue?.length ? (
            <View collapsable={false} style={{ flexShrink: 0 }}>
              <QueuePanel
                contained
                queue={props.queue}
                disabled={!props.online || inputDisabled}
                sendAction={queuedSendAction(props.agentInfo, turnActive, driver)}
                status={
                  blocked?.title ??
                  (externalLocked
                    ? turnActive
                      ? pick({ zh: "已排入桌面端队列，本轮结束后自动开始", en: "Queued in desktop app — starts after current turn", ja: "デスクトップのキューに追加済み（ターン終了後に開始）" })
                      : pick({ zh: "已交给桌面端队列，约 10 秒内自动开始", en: "Sent to desktop queue — starts within ~10s", ja: "デスクトップのキューへ送信済み（約10秒以内に開始）" })
                    : handoffDriving
                      ? pick({ zh: "接管后可调整队列", en: "Take over to manage queue", ja: "引き継ぐとキューを編集できます" })
                      : turnActive
                        ? pick({ zh: "完成当前回合后依次发送", en: "Sends after current turn", ja: "現在のターン終了後に順次送信" })
                        : pick({ zh: "等待电脑接收", en: "Waiting for computer", ja: "PC の受信待ち" }))
                }
                onSendNow={externalLocked ? undefined : props.onSendQueuedNow}
                onEdit={(clientMessageId) => void editQueued(clientMessageId)}
                onRemove={props.onUnqueue}
                onReorder={props.onReorderQueue}
              />
            </View>
          ) : null}

          {hasInputExtras ? (
            <Glass style={{ borderRadius: radius.panel, paddingHorizontal: 8, paddingVertical: 8 }}>
              {flash ? (
                <Animated.Text
                  allowFontScaling={false}
                  maxFontSizeMultiplier={1}
                  entering={fadeEntering(reduced)}
                  exiting={fadeExiting(reduced)}
                  style={[type.caption, { color: colors.accent, paddingHorizontal: 8, paddingTop: 6, fontWeight: "600" }]}
                >
                  {flash}
                </Animated.Text>
              ) : null}
              {attachments.length ? (
                <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8, paddingHorizontal: 6, paddingTop: 8 }}>
                  {attachments.map((image, index) => (
                    <View key={`${image.id ?? image.uri}-${index}`}>
                      {image.kind === "audio" || image.kind === "resource" || image.kind === "resource_link" ? (
                        <View style={{ width: 108, height: 64, borderRadius: radius.control, borderCurve: "continuous", backgroundColor: colors.fill, padding: 8, justifyContent: "center", gap: 4 }}>
                          <Icon
                            sf={image.kind === "audio" ? "waveform" : image.kind === "resource_link" ? "link" : "doc"}
                            md={image.kind === "audio" ? "graphic_eq" : image.kind === "resource_link" ? "link" : "description"}
                            size={18}
                            color={colors.accent}
                          />
                          <Text numberOfLines={1} style={[type.caption, { color: colors.label }]}>{image.name ?? "File"}</Text>
                        </View>
                      ) : (
                        <Image source={{ uri: image.uri }} style={{ width: 64, height: 64, borderRadius: radius.control }} contentFit="cover" />
                      )}
                      <Pressable
                        onPress={() => setAttachments((current) => current.filter((_, i) => i !== index))}
                        accessibilityRole="button"
                        style={{
                          position: "absolute",
                          top: 0,
                          right: 0,
                          width: 44,
                          height: 44,
                          alignItems: "flex-end",
                          justifyContent: "flex-start",
                        }}
                      >
                        <View style={{ width: 20, height: 20, borderRadius: 10, backgroundColor: "rgba(0,0,0,0.65)", alignItems: "center", justifyContent: "center" }}>
                          <Icon sf="xmark" md="close" size={9} color="#ffffff" weight="bold" />
                        </View>
                      </Pressable>
                    </View>
                  ))}
                </ScrollView>
              ) : null}
              {blocked?.detail ? (
                <Text numberOfLines={2} style={[type.caption, { color: colors.secondaryLabel, paddingHorizontal: 8, paddingBottom: 4 }]}>
                  {blocked.detail}
                </Text>
              ) : null}
              {compact && configShown.length ? (
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 4 }}>
                  <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", overflow: "hidden" }}>
                    <ConfigPillMenu
                      options={configShown}
                      allOptions={config}
                      sessionModel={props.sessionModel}
                      turnMode={props.turnMode}
                      disabled={!props.online || !!blocked}
                      onSelectConfig={(optionId, value) =>
                        void setConfig(props.sessionId, optionId, value).catch((error: unknown) =>
                          Alert.alert(pick({ zh: "切换失败", en: "Couldn't switch", ja: "切り替えに失敗しました" }), describeActionError(error)),
                        )
                      }
                      onOpenMenu={() => {
                        if (props.online) void agentModels(props.agent, props.cwd).catch(() => {});
                      }}
                      onMoreSettings={props.onSettings}
                    />
                  </View>
                  <UsageRing used={props.usage?.usedTokens} window={props.usage?.contextWindow} />
                </View>
              ) : null}
            </Glass>
          ) : null}
        </KeyboardAwareScrollView>
      ) : null}

      <View
        onLayout={(event) => {
          setInputHeight(event.nativeEvent.layout.height);
          setInputWidth(event.nativeEvent.layout.width);
        }}
      >
        {desktopDriving && !blocked ? (
          <View>
            <ScrollView
              style={{ maxHeight: Math.max(0, viewport.available - bottomInset - 14) + CARD_SHADOW.top + CARD_SHADOW.bottom, marginHorizontal: -CARD_SHADOW.side, marginTop: -CARD_SHADOW.top, marginBottom: -CARD_SHADOW.bottom }}
              contentContainerStyle={{ paddingHorizontal: CARD_SHADOW.side, paddingTop: CARD_SHADOW.top, paddingBottom: CARD_SHADOW.bottom }}
              keyboardShouldPersistTaps="handled"
              bounces={false}
            >
              {showExternalLockBanner ? (
                <ExternalLockedPanel
                  running={turnActive}
                  reason={externalLockFallback?.reason}
                  onRecheck={async () => {
                    await props.onTakeover();
                    setExternalLockFallback(null);
                  }}
                  onFork={props.onFork ? async () => {
                    await props.onFork!();
                    setExternalLockFallback(null);
                  } : undefined}
                />
              ) : (
                <TakeoverPanel onTakeover={props.onTakeover} onStop={turnActive ? stop : undefined} stopping={stopping} />
              )}
            </ScrollView>
          </View>
        ) : (
          <Glass style={{ borderRadius: radius.panel, paddingTop: quotes.length > 0 ? 8 : 4, paddingBottom: 8, paddingHorizontal: 8 }}>
            {quotes.length > 0 ? (
              <View style={{ gap: 6, paddingHorizontal: 4, paddingBottom: 4 }}>
                {quotes.map((entry) => (
                  <QuoteCard
                    key={entry.id}
                    text={entry.text}
                    source={entry.source}
                    variant="composer"
                    onRemove={() => removeQuote(entry.id)}
                  />
                ))}
              </View>
            ) : null}
            <View style={{ flexDirection: compact && !voice.recording ? "row" : "column", alignItems: compact && !voice.recording ? "center" : "stretch", gap: compact && !voice.recording ? 4 : 0 }}>
              <View
                style={{
                  flexDirection: activeSlashTag ? "row" : "column",
                  flexWrap: activeSlashTag ? "wrap" : "nowrap",
                  alignItems: activeSlashTag ? "center" : "stretch",
                  gap: activeSlashTag ? 6 : 0,
                  flex: compact && !voice.recording ? 1 : undefined,
                  minWidth: 0,
                  paddingHorizontal: activeSlashTag ? 8 : 0,
                  paddingTop: activeSlashTag ? 6 : 0,
                }}
              >
                {activeSlashTag ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={pick({
                      zh: `移除 /${activeSlashTag.command.name}`,
                      en: `Remove /${activeSlashTag.command.name}`,
                      ja: `/${activeSlashTag.command.name} を削除`,
                    })}
                    hitSlop={6}
                    onPress={() => {
                      haptics.selection();
                      setText(activeSlashTag.rest);
                    }}
                    style={({ pressed }) => ({
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 4,
                      paddingHorizontal: 3,
                      paddingVertical: 2,
                      borderRadius: 6,
                      backgroundColor: pressed ? colors.fill : "transparent",
                    })}
                  >
                    <Icon
                      sf={
                        activeSlashTag.command.name.toLowerCase() === "swarm" ||
                        activeSlashTag.command.name.toLowerCase() === "teamwork"
                          ? "hexagon"
                          : activeSlashTag.command.name.toLowerCase() === "boost"
                            ? "sparkles"
                            : "command"
                      }
                      md={
                        activeSlashTag.command.name.toLowerCase() === "swarm" ||
                        activeSlashTag.command.name.toLowerCase() === "teamwork"
                          ? "hub"
                          : activeSlashTag.command.name.toLowerCase() === "boost"
                            ? "auto_awesome"
                            : "terminal"
                      }
                      size={15}
                      color={activeSlashTag.isMode ? colors.accent : colors.secondaryLabel}
                    />
                    <Text
                      style={[
                        type.callout,
                        {
                          fontWeight: "500",
                          color: activeSlashTag.isMode ? colors.accent : colors.label,
                        },
                      ]}
                    >
                      {activeSlashTag.isMode
                        ? activeSlashTag.command.name
                        : `/${activeSlashTag.command.name}`}
                    </Text>
                  </Pressable>
                ) : null}
                <TextInput
                  ref={input}
                  value={displayText}
                  selection={voice.recording ? { start: displayText.length, end: displayText.length } : undefined}
                  onChangeText={(nextBody) => {
                    const next = activeSlashTag ? `/${activeSlashTag.rawName} ${nextBody}` : nextBody;
                    voice.editDraft(next);
                    setText(next);
                  }}
                  onKeyPress={(e) => {
                    if (
                      e.nativeEvent.key === "Backspace" &&
                      activeSlashTag &&
                      (displayText.length === 0 || selectionEnd === 0)
                    ) {
                      haptics.selection();
                      setText(activeSlashTag.rest);
                    }
                  }}
                  onSelectionChange={(e) => setSelectionEnd(e.nativeEvent.selection.end)}
                  // Typing goes on through a reconnect or offline outbox; hard blocks disable input.
                  editable={!desktopDriving && !hardBlocked && !voice.recording}
                  multiline
                  placeholder={
                    blocked
                      ? blocked.title
                      : voice.recording
                        ? pick({ zh: "正在聆听…（说话会自动转为文字）", en: "Listening… (speech converts to text)", ja: "聞き取り中…（音声がテキストに変換されます）" })
                        : activeSlashTag?.command.hint
                          ? activeSlashTag.command.hint.replace(/^[<[]|[>\]]$/g, "").trim() || placeholder
                          : placeholder
                  }
                  placeholderTextColor={colors.placeholder as string}
                  selectionColor={colors.accent}
                  style={[
                    type.callout,
                    {
                      color: colors.label,
                      maxHeight: textMaxHeight,
                      minHeight: activeSlashTag ? 34 : 44,
                      flex: activeSlashTag || (compact && !voice.recording) ? 1 : undefined,
                      minWidth: activeSlashTag ? 100 : 0,
                      paddingHorizontal: activeSlashTag ? 2 : 8,
                      paddingTop: activeSlashTag ? 6 : 10,
                      paddingBottom: 6,
                    },
                  ]}
                  accessibilityLabel={t("composer.send")}
                  submitBehavior="newline"
                />
              </View>
              {/* On narrow viewports (e.g. Duo side-toolbar or crowded Stop+Queue), lift the model chip and usage ring onto their own breathable row so text never squeezes or overlaps. */}
              {(() => {
                const hasUsage = Boolean(props.usage?.usedTokens && props.usage?.contextWindow);
                const stackMetaRow =
                  !compact &&
                  !voice.recording &&
                  shouldStackComposerMetaRow(inputWidth, {
                    hasConfig: configShown.length > 0,
                    hasUsage,
                    turnActive,
                    hasContent,
                  });
                const configPill = configShown.length ? (
                  <ConfigPillMenu
                    options={configShown}
                    allOptions={config}
                    sessionModel={props.sessionModel}
                    turnMode={props.turnMode}
                    disabled={!props.online || !!blocked}
                    onSelectConfig={(optionId, value) =>
                      void setConfig(props.sessionId, optionId, value).catch((error: unknown) =>
                        Alert.alert(pick({ zh: "切换失败", en: "Couldn't switch", ja: "切り替えに失敗しました" }), describeActionError(error)),
                      )
                    }
                    onOpenMenu={() => {
                      if (props.online) void agentModels(props.agent, props.cwd).catch(() => {});
                    }}
                    onMoreSettings={props.onSettings}
                  />
                ) : null;
                return (
                  <View style={{ position: "relative" }}>
                    {stackMetaRow ? (
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, minHeight: 36, paddingHorizontal: 2 }}>
                        <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", overflow: "hidden" }}>
                          {configPill}
                        </View>
                        <UsageRing used={props.usage?.usedTokens} window={props.usage?.contextWindow} />
                      </View>
                    ) : null}
                    <View
                      pointerEvents={voice.recording && !holdingVoice ? "none" : "auto"}
                      accessibilityElementsHidden={voice.recording}
                      importantForAccessibility={voice.recording ? "no-hide-descendants" : "auto"}
                      style={
                        voice.recording
                          ? { position: "absolute", left: 0, right: 0, bottom: 0, opacity: 0, flexDirection: "row", alignItems: "center", gap: compact ? 4 : 6, minHeight: 44, paddingLeft: 2 }
                          : { flexDirection: "row", alignItems: "center", gap: compact ? 4 : 6, minHeight: 44, paddingLeft: 2 }
                      }
                    >
                      <PlusMenu
                        canAttachImages={canAttachImages}
                        canAttachAudio={canAttachAudio}
                        canAttachFiles={canAttachFiles}
                        hasCommands={hasCommands}
                        disabled={inputDisabled || (!canAttachImages && !canAttachAudio && !canAttachFiles && !hasCommands)}
                        onPickPhoto={() => void addImage(false)}
                        onTakePhoto={() => void addImage(true)}
                        onPickAudio={() => void addDocument(true)}
                        onPickFile={() => void addDocument(false)}
                        onCommands={props.onCommands}
                      />
                      {!compact ? (
                        <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", overflow: "hidden" }}>
                          {!stackMetaRow ? configPill : null}
                        </View>
                      ) : null}
                      {!compact && !stackMetaRow ? <UsageRing used={props.usage?.usedTokens} window={props.usage?.contextWindow} /> : null}
                  <Pressable
                    disabled={inputDisabled}
                    accessibilityRole="button"
                    accessibilityLabel={pick({ zh: "语音输入", en: "Voice input", ja: "音声入力" })}
                    hitSlop={6}
                    onPressIn={(event) => {
                      holdStartYRef.current = event.nativeEvent.pageY;
                    }}
                    onPress={() => {
                      holdModeRef.current = false;
                      holdCancelingRef.current = false;
                      setHoldingVoice(false);
                      void voice.start();
                    }}
                    onLongPress={() => {
                      holdModeRef.current = true;
                      holdCancelingRef.current = false;
                      setHoldingVoice(true);
                      void voice.start().then((started) => {
                        if (!started) {
                          holdModeRef.current = false;
                          holdStartYRef.current = null;
                          holdCancelingRef.current = false;
                          setHoldingVoice(false);
                        }
                      });
                    }}
                    onTouchMove={(event) => {
                      if (!holdModeRef.current) return;
                      const startY = holdStartYRef.current;
                      const deltaY = startY !== null ? event.nativeEvent.pageY - startY : event.nativeEvent.locationY;
                      const shouldCancel = deltaY < -30;
                      if (shouldCancel !== holdCancelingRef.current) {
                        holdCancelingRef.current = shouldCancel;
                        voice.setCanceling(shouldCancel);
                      }
                    }}
                    onPressOut={() => {
                      if (!holdModeRef.current) return;
                      holdModeRef.current = false;
                      holdStartYRef.current = null;
                      const canceled = holdCancelingRef.current;
                      holdCancelingRef.current = false;
                      setHoldingVoice(false);
                      if (canceled) void voice.cancel();
                      else void voice.stop(false);
                    }}
                    style={({ pressed }) => ({
                      width: 44,
                      height: 44,
                      borderRadius: 22,
                      backgroundColor: colors.fill,
                      alignItems: "center",
                      justifyContent: "center",
                      opacity: inputDisabled ? 0.45 : pressed ? 0.6 : 1,
                    })}
                  >
                    <Icon sf="mic.fill" md="mic" size={22} color={colors.label} />
                  </Pressable>
                  {turnActive ? <RoundButton label={t("session.stop")} onPress={() => void stop()} busy={stopping} tone="stop" /> : null}
                  {turnActive && !hasContent ? null : (
                    <RoundButton
                      label={turnActive ? pick({ zh: "排队", en: "Queue", ja: "予約" }) : t("composer.send")}
                      wide={turnActive && !compact}
                      onPress={() => void send()}
                      disabled={!hasContent || inputDisabled}
                      busy={sending}
                      tone="send"
                    />
                  )}
                </View>
                {voice.recording ? (
                  <View pointerEvents={holdingVoice ? "none" : "auto"}>
                    <VoiceInputBar
                      elapsedSeconds={voice.elapsedSeconds}
                      levels={voice.levels}
                      canceling={voice.canceling}
                      processing={voice.processing}
                      finishing={voice.finishing}
                      hasText={!!voice.partialText.trim()}
                      onCancel={() => void voice.cancel()}
                      onFinish={() => void voice.stop(false)}
                      onSendNow={() => void voice.stop(true)}
                      onInjectPhrase={(phrase) => {
                        haptics.selection();
                        setText((current) => mergeVoiceTranscript(current, phrase, speechLocale));
                      }}
                    />
                  </View>
                ) : null}
                  </View>
                );
              })()}
            </View>
          </Glass>
        )}
      </View>
    </View>
  );
});

export function RoundButton({
  label,
  onPress,
  disabled = false,
  busy = false,
  wide = false,
  tone,
}: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  busy?: boolean;
  wide?: boolean;
  tone: "send" | "stop";
}) {
  const background = tone === "stop" ? colors.label : disabled ? colors.fillStrong : colors.accentFill;
  const foreground = tone === "stop" ? colors.plain : disabled ? colors.tertiaryLabel : colors.onAccent;
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled || busy}
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={8}
      style={({ pressed }) => ({
        minHeight: 44,
        minWidth: 44,
        paddingVertical: 6,
        paddingHorizontal: wide ? 12 : 0,
        borderRadius: 22,
        backgroundColor: background,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 4,
        opacity: pressed ? 0.6 : 1,
      })}
    >
      {busy ? (
        <ActivityIndicator size="small" color={foreground} />
      ) : tone === "stop" ? (
        <View style={{ width: 18, height: 18, borderRadius: 4, backgroundColor: foreground }} />
      ) : (
        <Icon sf="arrow.up" md="arrow_upward" size={22} color={foreground} weight="bold" />
      )}
      {wide ? <Text style={[type.footnote, { color: foreground, fontWeight: "600" }]}>{label}</Text> : null}
    </Pressable>
  );
}

function TakeoverPanel({ onTakeover, onStop, stopping = false }: { onTakeover: () => Promise<void>; onStop?: () => Promise<void>; stopping?: boolean }) {
  const { t, pick } = useLocale();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const takeover = async () => {
    haptics.medium();
    setBusy(true);
    setError(null);
    try {
      await onTakeover();
      haptics.success();
    } catch (reason) {
      haptics.error();
      setError(describeActionError(reason));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Glass style={{ borderRadius: radius.panel, padding: 14, gap: 12 }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 12 }}>
        <View
          style={{
            width: 40,
            height: 40,
            borderRadius: radius.control,
            borderCurve: "continuous",
            backgroundColor: colors.fill,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Icon sf="laptopcomputer" md="laptop_mac" size={20} color={colors.label} />
        </View>
        <View style={{ flex: 1, minWidth: 120, gap: 2 }}>
          <Text style={[type.subhead, { color: colors.label, fontWeight: "600" }]}>
            {pick({ zh: "电脑正在操作这个会话", en: "Computer is driving this session", ja: "PC がこのセッションを操作中" })}
          </Text>
          <Text style={[type.footnote, { color: colors.secondaryLabel }]}>
            {pick({ zh: "在手机上继续，电脑随时能收回", en: "Take over on mobile; desktop can reclaim anytime", ja: "スマホで引き継いでも PC からいつでも戻せます" })}
          </Text>
        </View>
        {onStop ? <RoundButton label={t("session.stop")} onPress={() => void onStop()} busy={stopping} tone="stop" /> : null}
        <Button title={pick({ zh: "接管", en: "Take over", ja: "引き継ぐ" })} variant="primary" busy={busy} onPress={() => void takeover()} icon={{ sf: "iphone", md: "smartphone" }} />
      </View>
      {error ? (
        <Text selectable style={[type.footnote, { color: colors.danger }]}>
          {error}
        </Text>
      ) : null}
    </Glass>
  );
}

function ExternalLockedPanel({
  running,
  reason,
  onRecheck,
  onFork,
}: {
  running: boolean;
  reason?: string;
  onRecheck?: () => Promise<void>;
  onFork?: () => Promise<void>;
}) {
  const { pick } = useLocale();
  const [busyAction, setBusyAction] = useState<"recheck" | "fork" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const recheckNow = async () => {
    if (!onRecheck || busyAction) return;
    haptics.light();
    setBusyAction("recheck");
    setError(null);
    try {
      await onRecheck();
      haptics.success();
    } catch (reason) {
      haptics.error();
      setError(describeActionError(reason));
    } finally {
      setBusyAction(null);
    }
  };
  const forkNow = async () => {
    if (!onFork || busyAction) return;
    haptics.medium();
    setBusyAction("fork");
    setError(null);
    try {
      await onFork();
      haptics.success();
    } catch (reason) {
      haptics.error();
      setError(describeActionError(reason));
    } finally {
      setBusyAction(null);
    }
  };
  return (
    <Glass style={{ borderRadius: radius.panel, padding: 14, gap: 12 }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 12 }}>
        <View
          style={{
            width: 40,
            height: 40,
            borderRadius: radius.control,
            borderCurve: "continuous",
            backgroundColor: colors.fill,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Icon sf="laptopcomputer" md="laptop_mac" size={20} color={colors.label} />
        </View>
        <View style={{ flex: 1, minWidth: 120, gap: 2 }}>
          <Text style={[type.subhead, { color: colors.label, fontWeight: "600" }]}>
            {running
              ? pick({
                  zh: "ChatGPT / Codex 桌面端正在运行此回合",
                  en: "Running in ChatGPT / Codex desktop app",
                  ja: "ChatGPT / Codex デスクトップで実行中",
                })
              : pick({
                  zh: "ChatGPT / Codex 桌面端仍占用写锁",
                  en: "Still locked by ChatGPT / Codex desktop app",
                  ja: "ChatGPT / Codex デスクトップがロック中",
                })}
          </Text>
          <Text style={[type.footnote, { color: colors.secondaryLabel }]}>
            {reason ||
              (running
                ? pick({
                    zh: "发送未通过，草稿已保留；请在电脑端停止并关闭/退出后点「重新检测」，或点「分叉并继续」带入草稿",
                    en: "Send blocked (draft kept). Stop & close/quit there then tap Recheck, or tap Fork & Continue.",
                    ja: "送信できませんでした（下書きは保持）。あちらを停止・終了後に再確認するか、フォークして続行してください。",
                  })
                : pick({
                    zh: "发送未通过，草稿已保留（桌面端后台可能持续占锁）；关闭/退出那边后点「重新检测」，或点「分叉并继续」",
                    en: "Send blocked (draft kept; desktop app may cache threads while open). Close/quit it and tap Recheck, or Fork & Continue.",
                    ja: "送信できませんでした（下書きは保持）。あちらを閉じた後に再確認するか、フォークして続行してください。",
                  }))}
          </Text>
        </View>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          {onRecheck ? (
            <Button
              title={pick({ zh: "重新检测", en: "Recheck", ja: "再確認" })}
              variant="tonal"
              busy={busyAction === "recheck"}
              disabled={busyAction !== null && busyAction !== "recheck"}
              onPress={() => void recheckNow()}
              icon={{ sf: "arrow.clockwise", md: "refresh" }}
            />
          ) : null}
          {onFork ? (
            <Button
              title={pick({ zh: "分叉并继续", en: "Fork & Continue", ja: "フォークして続行" })}
              variant="primary"
              busy={busyAction === "fork"}
              disabled={busyAction !== null && busyAction !== "fork"}
              onPress={() => void forkNow()}
              icon={{ sf: "arrow.triangle.branch", md: "call_split" }}
            />
          ) : null}
        </View>
      </View>
      {error ? (
        <Text selectable style={[type.footnote, { color: colors.danger }]}>
          {error}
        </Text>
      ) : null}
    </Glass>
  );
}

const MENU_CATEGORY_ORDER = { model: 0, mode: 1, effort: 2, model_config: 3, other: 4 } as const;

function ConfigPillMenu({
  options,
  allOptions,
  sessionModel,
  turnMode,
  disabled = false,
  onOpenMenu,
  onSelectConfig,
  onMoreSettings,
}: {
  options: SessionConfigOption[];
  allOptions: SessionConfigOption[];
  sessionModel?: string;
  turnMode?: TurnMode;
  disabled?: boolean;
  onOpenMenu?: () => void;
  onSelectConfig: (optionId: string, value: string) => void;
  onMoreSettings: () => void;
}) {
  const { locale, pick } = useLocale();
  const effectiveOptions = allOptions.length > 0 ? allOptions : options;
  const mode = effectiveOptions.find((option) => option.category === "mode" && !isToggle(option));
  const risky = !!mode && isRisky(mode.current);
  const on = options.filter((option) => isToggle(option) && option.current === "on");
  const words = formatComposerConfigSummary(effectiveOptions, locale, sessionModel);
  // The chip holds about 86 pt at 320 pt: a mode is a leading mark here, and its words go on the
  // turn's activity line. Plan mode set in the settings (a mode value or a toggle) or by the turn
  // shows the plan mark once; Boost, Swarm, Teamwork and Goal show a running dot while the turn runs.
  const planToggleOn = on.some((option) => option.id === "plan");
  const planMark = !planToggleOn && (mode?.current === "plan" || turnMode === "plan");
  const liveMode = turnMode && turnMode !== "plan" ? turnMode : undefined;
  const modeWords = [liveMode ? turnModeLabel(liveMode, locale) : null, planToggleOn || planMark ? turnModeLabel("plan", locale) : null].filter(Boolean);
  const label = options.map((option) => pick({ zh: `${optionLabel(option, locale)}：${valueLabel(option, option.current, locale)}`, en: `${optionLabel(option, locale)}: ${valueLabel(option, option.current, locale)}`, ja: `${optionLabel(option, locale)}：${valueLabel(option, option.current, locale)}` })).join(pick({ zh: "，", en: ", ", ja: "、" }));

  const { menuActions, handlers } = useMemo(() => {
    const map = new Map<string, () => void>();
    const configurable = allOptions
      .filter((option) => option.values.length > 1)
      .sort((a, b) => MENU_CATEGORY_ORDER[a.category] - MENU_CATEGORY_ORDER[b.category]);
    const actions: MenuAction[] = configurable.map((option) => ({
      id: `opt:${option.id}`,
      title: optionLabel(option, locale),
      subtitle: valueLabel(option, option.current, locale),
      image:
        option.category === "model"
          ? "cpu"
          : option.category === "mode"
            ? isRisky(option.current)
              ? "exclamationmark.shield"
              : "lock.shield"
            : option.category === "effort"
              ? "gauge.medium"
              : undefined,
      subactions: option.category === "model"
        ? groupModelPickerEntries(
            option.values.map((entry) => ({
              value: entry.value,
              label: valueLabel(option, entry.value, locale),
              description: valueHint(option, entry.value, locale) ?? entry.description,
              badge: entry.badge,
              group: entry.group,
              isDefault: entry.value === "default",
            })),
            option.current,
            locale,
          ).map((family, fIdx): MenuAction => {
            if (!family.hasSubmenu) {
              const single = family.activeVariant;
              const actionId = `set:${option.id}:${fIdx}`;
              map.set(actionId, () => {
                if (single.value !== option.current) onSelectConfig(option.id, single.value);
              });
              return {
                id: actionId,
                title: family.inlineVariantLabel ? `${family.familyName} ${family.inlineVariantLabel}` : family.familyName,
                subtitle: [family.badge, family.info].filter(Boolean).join(" · ") || undefined,
                state: single.isCurrent ? ("on" as const) : ("off" as const),
                attributes: { disabled },
              };
            }
            return {
              id: `fam:${option.id}:${fIdx}`,
              title: family.familyName,
              subtitle: [family.inlineVariantLabel, family.badge].filter(Boolean).join(" · ") || undefined,
              state: family.isCurrent ? ("on" as const) : ("off" as const),
              subactions: family.variants.map((variant, vIdx) => {
                const actionId = `set:${option.id}:${fIdx}:${vIdx}`;
                map.set(actionId, () => {
                  if (variant.value !== option.current) onSelectConfig(option.id, variant.value);
                });
                return {
                  id: actionId,
                  title: variant.variantLabel,
                  subtitle: variant.badge,
                  state: variant.isCurrent ? ("on" as const) : ("off" as const),
                  attributes: { disabled },
                };
              }),
            };
          })
        : option.values.map((entry, idx) => {
            const actionId = `set:${option.id}:${idx}`;
            map.set(actionId, () => {
              if (entry.value !== option.current) onSelectConfig(option.id, entry.value);
            });
            const formatted = valueLabel(option, entry.value, locale);
            return {
              id: actionId,
              title: entry.group && option.category !== "model" ? `${entry.group} · ${formatted}` : formatted,
              subtitle: valueHint(option, entry.value, locale) ?? entry.description,
              state: entry.value === option.current ? ("on" as const) : ("off" as const),
              attributes: { disabled },
            };
          }),
    }));
    map.set("__more_settings__", onMoreSettings);
    actions.push({
      id: "__more_settings__",
      title: pick({ zh: "更多设置…", en: "More settings…", ja: "詳細設定…" }),
      image: "slider.horizontal.3",
    });
    return { menuActions: actions, handlers: map };
  }, [allOptions, disabled, locale, onMoreSettings, onSelectConfig, pick]);

  const chip = (
    <View
      accessible
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      accessibilityLabel={pick({ zh: `会话设置，${[...modeWords, label].filter(Boolean).join("，")}`, en: `Session settings, ${[...modeWords, label].filter(Boolean).join(", ")}`, ja: `セッション設定、${[...modeWords, label].filter(Boolean).join("、")}` })}
      style={{ minHeight: 36, minWidth: 0, maxWidth: "100%", flexShrink: 1, paddingHorizontal: 6, flexDirection: "row", alignItems: "center", gap: 5, opacity: disabled ? 0.5 : 1 }}
    >
      {/* One mode mark at most, so the model's words keep room; the label names every mode. */}
      {liveMode && !planToggleOn && !planMark ? <StatusDot /> : null}
      {planMark ? <Icon sf="list.bullet.clipboard" md="checklist" size={13} color={colors.accent} /> : null}
      {risky ? <Icon sf="exclamationmark.shield.fill" md="gpp_maybe" size={14} color={colors.waiting} /> : null}
      {on.map((option) => (
        <Icon key={option.id} sf={option.id === "plan" ? "list.bullet.clipboard" : "bolt.fill"} md={option.id === "plan" ? "checklist" : "bolt"} size={13} color={colors.accent} />
      ))}
      <Text numberOfLines={1} ellipsizeMode="tail" style={[type.footnote, { flexShrink: 1, minWidth: 0, color: colors.label, fontWeight: "600" }]}>{words || pick({ zh: "会话设置", en: "Settings", ja: "設定" })}</Text>
      <Icon sf="chevron.down" md="expand_more" size={8} color={colors.tertiaryLabel} weight="bold" />
    </View>
  );

  if (disabled) return chip;

  return (
    <AppMenu
      title={pick({ zh: "会话设置", en: "Session settings", ja: "セッション設定" })}
      actions={menuActions}
      shouldOpenOnLongPress={false}
      style={{ flexShrink: 1, minWidth: 0, maxWidth: "100%" }}
      onOpenMenu={() => {
        haptics.selection();
        onOpenMenu?.();
      }}
      onPressAction={({ nativeEvent }) => {
        haptics.selection();
        handlers.get(nativeEvent.event)?.();
      }}
    >
      {chip}
    </AppMenu>
  );
}
