import type { DirectConnector } from "@linkshell/client-core";
import { DIRECT_LABEL } from "@linkshell/wire";

export const browserDirect: DirectConnector = (iceServers) => {
  const peer = new RTCPeerConnection({
    iceServers: iceServers.map((urls) => ({ urls })),
    iceCandidatePoolSize: 2,
  });
  const channel = peer.createDataChannel(DIRECT_LABEL, { ordered: true });
  channel.binaryType = "arraybuffer";

  return {
    async offer() {
      await peer.setLocalDescription(await peer.createOffer());
      if (peer.iceGatheringState !== "complete") {
        await new Promise<void>((resolve) => {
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
          const hostOnlyGraceMs = iceServers.length > 0 ? 650 : 50;
          const onCandidate = (event: RTCPeerConnectionIceEvent) => {
            const line = event.candidate?.candidate;
            if (!line) {
              finish();
              return;
            }
            if (line.includes(" typ host")) hasHost = true;
            if (line.includes(" typ srflx")) hasSrflx = true;
            if (hasHost && hasSrflx) {
              armSettle(50);
            } else if (hasHost && !settleTimer) {
              armSettle(hostOnlyGraceMs);
            }
          };
          const hardTimer = setTimeout(finish, 1500);
          peer.addEventListener("icegatheringstatechange", checkState);
          peer.addEventListener("icecandidate", onCandidate);
        });
      }
      if (!peer.localDescription?.sdp) throw new Error("无法建立直连通道");
      return peer.localDescription.sdp;
    },
    accept: (sdp) => peer.setRemoteDescription({ type: "answer", sdp }),
    send(bytes) {
      channel.send(bytes as Uint8Array<ArrayBuffer>);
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
