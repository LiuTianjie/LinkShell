import { DownloadSizeLimitError, downloadFile, downloadName, MAX_RECORDING_BYTES, transcriptCopy } from "@linkshell/client-core";
import { Buffer } from "buffer";
import { useEffect, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { WebView } from "react-native-webview";
import { Icon } from "@/components/icon";
import { Text } from "@/components/fixed-text";
import { useOptionalConnection, type Connection } from "@/lib/client";
import { useTimelineSession } from "./context";
import { openFile } from "@/lib/links";
import { useLocale } from "@/lib/locale";
import { colors } from "@/theme/colors";
import { radius, type } from "@/theme/type";

// Only fixed player code goes into the document. Chunk acknowledgements keep
// a slow WebView from queuing a whole base64 movie on the native bridge.
const player = { baseUrl: "about:blank", html: `<!doctype html>
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; media-src blob:; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'">
<style>body,video{display:block;margin:0;width:100%;height:100vh}</style>
<video controls playsinline preload="metadata"></video>
<script>
  const video = document.querySelector("video");
  const send = value => window.ReactNativeWebView.postMessage(value);
  const parts = [];
  window.chunk = data => {
    const raw = atob(data);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    parts.push(bytes);
    send("next");
  };
  window.finish = type => {
    video.src = URL.createObjectURL(new Blob(parts, { type }));
    parts.length = 0;
  };
  video.onerror = () => send("error");
  video.onloadedmetadata = () => send("loaded");
</script>` };

interface Props { path: string; label?: string; mime: string }

export function RecordingView(props: Props) {
  const connection = useOptionalConnection();
  const session = useTimelineSession();
  return <Recording key={JSON.stringify([connection?.key, session, props.path])} {...props} link={connection?.link} />;
}

function Recording({ path, label, mime, link }: Props & { link?: Connection["link"] }) {
  const copy = transcriptCopy(useLocale().locale);
  const [open, setOpen] = useState(false);
  const [failure, setFailure] = useState<"videoFailed" | "videoTooLarge" | "videoUnsupported">();
  const [percent, setPercent] = useState<number>();
  const frame = useRef<WebView>(null);
  const active = useRef<AbortController | null>(null);
  const next = useRef<(() => void) | undefined>(undefined);
  const stop = () => {
    active.current?.abort();
    active.current = null;
    next.current?.();
    next.current = undefined;
  };
  useEffect(() => stop, [link]);

  const fail = (reason: NonNullable<typeof failure>) => {
    stop();
    setOpen(false);
    setFailure(reason);
  };
  const unavailable = () => fail("videoFailed");
  const start = async () => {
    if (!link || !open || active.current) return;
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    try {
      await downloadFile(link, path, bytes => new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Player timeout")), 15000);
        next.current = () => { clearTimeout(timer); resolve(); };
        const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
        frame.current?.injectJavaScript(`window.chunk("${data}");true;`);
      }), {
        signal, maxBytes: MAX_RECORDING_BYTES,
        onProgress: ({ received, total }) => setPercent(Math.floor(100 * received / Math.max(1, total))),
      });
      if (!signal.aborted) frame.current?.injectJavaScript(`window.finish(${JSON.stringify(mime)});true;`);
    } catch (error) {
      if (!signal.aborted) fail(error instanceof DownloadSizeLimitError ? "videoTooLarge" : "videoFailed");
    }
  };

  const name = label || downloadName(path);
  const format = label ? path.split(".").pop()?.toUpperCase() : null;
  const action = open ? (percent == null ? copy.closePreview : copy.cancel) : failure ? copy.retry : copy.video;
  return (
    <View>
      <View style={{ flexDirection: "row", alignItems: "center" }}>
        <Pressable accessibilityRole="button" accessibilityState={{ expanded: open, disabled: !link }} disabled={!link}
          accessibilityLabel={`${action} · ${name}`}
          style={({ pressed }) => ({ flex: 1, minHeight: 44, flexDirection: "row", gap: 10, alignItems: "center", opacity: pressed || !link ? 0.55 : 1 })}
          onPress={() => { stop(); setPercent(0); setFailure(undefined); setOpen(!open); }}>
          <Icon sf={open ? "xmark.circle" : failure ? "arrow.clockwise.circle" : "play.circle"}
            md={open ? "cancel" : failure ? "refresh" : "play_circle"} size={20} color={open || failure ? colors.accent : colors.label} />
          <Text numberOfLines={2} style={[type.subhead, { flex: 1, color: colors.label, fontWeight: "500" }]}>{name}</Text>
          <Text style={[type.caption, { color: colors.secondaryLabel, fontVariant: ["tabular-nums"] }]}>
            {open ? (percent == null ? copy.closePreview : `${percent}%`) : failure ? copy.retry : format}
          </Text>
        </Pressable>
        <Pressable accessibilityRole="link" accessibilityLabel={`${copy.openFile} · ${name}`} onPress={() => openFile({ path })}
          style={({ pressed }) => ({ width: 44, height: 44, alignItems: "center", justifyContent: "center", opacity: pressed ? 0.55 : 1 })}>
          <Icon sf="arrow.up.right.square" md="open_in_new" size={17} color={colors.secondaryLabel} />
        </Pressable>
      </View>
      {failure || !link ? <Text style={[type.caption, { color: colors.secondaryLabel }]}>{copy[failure ?? "videoFailed"]}</Text> : null}
      {open && link ? (
        <View style={{ width: "100%", aspectRatio: 16 / 9, borderRadius: radius.chip, overflow: "hidden" }}>
          <WebView ref={frame} source={player} incognito originWhitelist={["*"]} allowFileAccess={false}
            allowUniversalAccessFromFileURLs={false} javaScriptCanOpenWindowsAutomatically={false}
            allowsInlineMediaPlayback allowsFullscreenVideo mediaPlaybackRequiresUserAction
            onShouldStartLoadWithRequest={({ url }) => url === "about:blank"}
            onLoad={() => void start()} onError={unavailable} onContentProcessDidTerminate={unavailable} onRenderProcessGone={unavailable}
            onMessage={({ nativeEvent: { data } }) => {
              if (data === "next") { next.current?.(); next.current = undefined; }
              if (data === "loaded") setPercent(undefined);
              if (data === "error") fail("videoUnsupported");
            }} />
        </View>
      ) : null}
    </View>
  );
}
