import type { DirectConnector } from "@linkshell/client-core";
import { DIRECT_LABEL } from "@linkshell/wire";

const GATHER_BOTH_GRACE_MS = 50;
const GATHER_WAN_HOST_ONLY_GRACE_MS = 650;
const GATHER_LAN_MAX_MS = 600;
const GATHER_WAN_MAX_MS = 1500;

function normalizeIceServers(iceServers: readonly string[]): string[] {
  return iceServers
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s.toLowerCase() !== "off");
}

function waitIceGathering(peer: RTCPeerConnection, hasIceServers: boolean): Promise<void> {
  if (peer.iceGatheringState === "complete") return Promise.resolve();
  return new Promise<void>((resolve) => {
    let settled = false;
    let hasHost = false;
    let hasSrflx = false;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      if (settleTimer) clearTimeout(settleTimer);
      peer.removeEventListener("icegatheringstatechange", checkState);
      peer.removeEventListener("icecandidate", onCandidate);
      resolve();
    };
    const armSettle = (delayMs: number) => {
      if (settleTimer) clearTimeout(settleTimer);
      settleTimer = setTimeout(finish, delayMs);
    };
    const checkState = () => {
      if (peer.iceGatheringState === "complete") finish();
    };
    // Resolve early once host + srflx candidates arrive instead of waiting the full 1.5-2 s
    // for unreachable IPv6 / secondary STUN timeouts before opening HostStreams on LAN/WAN.
    // When STUN servers are configured, allow 650 ms for WAN srflx replies before falling back
    // to host-only; when no ICE servers are configured, settle in 50 ms after host arrives.
    const hostOnlyGraceMs = hasIceServers ? GATHER_WAN_HOST_ONLY_GRACE_MS : GATHER_BOTH_GRACE_MS;
    const observeLine = (line: string | undefined) => {
      if (!line) return;
      if (line.includes(" typ host")) hasHost = true;
      if (line.includes(" typ srflx") || line.includes(" typ relay")) hasSrflx = true;
      if (hasHost && hasSrflx) {
        armSettle(GATHER_BOTH_GRACE_MS);
      } else if (hasHost && !settleTimer) {
        armSettle(hostOnlyGraceMs);
      }
    };
    const onCandidate = (event: RTCPeerConnectionIceEvent) => {
      const line = event.candidate?.candidate;
      if (!line) {
        finish();
        return;
      }
      observeLine(line);
    };
    const hardTimer = setTimeout(finish, hasIceServers ? GATHER_WAN_MAX_MS : GATHER_LAN_MAX_MS);
    peer.addEventListener("icegatheringstatechange", checkState);
    peer.addEventListener("icecandidate", onCandidate);

    // Also inspect pooled ICE candidates (`iceCandidatePoolSize: 2`) already embedded in
    // `localDescription.sdp` during `setLocalDescription` so pre-gathered peers settle in 50 ms
    // instead of hitting the 1500 ms hard timeout!
    const existing = peer.localDescription?.sdp;
    if (existing) {
      for (const line of existing.split(/\r?\n/)) {
        if (line.startsWith("a=candidate:")) observeLine(line);
      }
    }
    if ((peer.iceGatheringState as string) === "complete") finish();
  });
}

export const browserDirect: DirectConnector = (iceServers) => {
  const activeIceServers = normalizeIceServers(iceServers);
  const peer = new RTCPeerConnection({
    iceServers: activeIceServers.map((urls) => ({ urls })),
    iceCandidatePoolSize: 2,
  });
  const channel = peer.createDataChannel(DIRECT_LABEL, { ordered: true });
  channel.binaryType = "arraybuffer";

  return {
    async offer() {
      await peer.setLocalDescription(await peer.createOffer());
      await waitIceGathering(peer, activeIceServers.length > 0);
      if (!peer.localDescription?.sdp) throw new Error("无法建立直连通道");
      return peer.localDescription.sdp;
    },
    accept: (sdp) => peer.setRemoteDescription({ type: "answer", sdp }),
    send(bytes) {
      const view =
        bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
          ? bytes
          : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      channel.send(view as Uint8Array<ArrayBuffer>);
    },
    onState(listener) {
      channel.addEventListener("open", () => listener("open"));
      channel.addEventListener("close", () => listener("closed"));
      peer.addEventListener("connectionstatechange", () => {
        if (peer.connectionState === "failed" || peer.connectionState === "closed") {
          listener("closed");
        }
      });
    },
    onMessage(listener) {
      channel.addEventListener("message", (event) => {
        if (event.data instanceof ArrayBuffer) {
          listener(new Uint8Array(event.data));
        }
      });
    },
    close() {
      peer.close();
    },
  };
};
