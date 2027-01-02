import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { describe, it } from "node:test";
import { LocalHostWsBridge } from "../dist/main/local-ws-bridge.js";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function encodeServerFrame(opcode, payload, fin = true) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, "utf8");
  let headerLen = 2;
  if (buf.length >= 126 && buf.length < 65_536) headerLen += 2;
  else if (buf.length >= 65_536) headerLen += 8;
  const out = Buffer.allocUnsafe(headerLen + buf.length);
  out[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  if (buf.length < 126) {
    out[1] = buf.length;
  } else if (buf.length < 65_536) {
    out[1] = 126;
    out.writeUInt16BE(buf.length, 2);
  } else {
    out[1] = 127;
    out.writeBigUInt64BE(BigInt(buf.length), 2);
  }
  buf.copy(out, headerLen);
  return out;
}

function decodeOneClientFrame(buf) {
  if (buf.length < 2) return null;
  const opcode = buf[0] & 0x0f;
  const masked = (buf[1] & 0x80) !== 0;
  let len = buf[1] & 0x7f;
  let off = 2;
  if (len === 126) {
    if (buf.length < off + 2) return null;
    len = buf.readUInt16BE(off);
    off += 2;
  } else if (len === 127) {
    if (buf.length < off + 8) return null;
    len = Number(buf.readBigUInt64BE(off));
    off += 8;
  }
  const maskLen = masked ? 4 : 0;
  if (buf.length < off + maskLen + len) return null;
  let payload;
  if (masked) {
    const mask = buf.subarray(off, off + 4);
    off += 4;
    payload = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i++) payload[i] = buf[off + i] ^ mask[i & 3];
  } else {
    payload = buf.subarray(off, off + len);
  }
  return { opcode, masked, payload, rest: buf.subarray(off + len) };
}

describe("LocalHostWsBridge (proxy-immune loopback WebSocket relay)", () => {
  it("handshakes directly with 127.0.0.1, sends masked frames, reassembles fragmented replies, answers ping, and closes cleanly", async () => {
    const token = "secret-cap-token";
    let receivedPong = false;
    let receivedUrl = "";
    const server = createServer();
    server.on("upgrade", (req, socket) => {
      socket.on("error", () => {});
      receivedUrl = req.url ?? "";
      const key = req.headers["sec-websocket-key"];
      const accept = createHash("sha1").update(String(key) + WS_GUID).digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      // Send a ping immediately so we verify automatic masked pong reply.
      socket.write(encodeServerFrame(0x09, Buffer.from("hb")));
      let buf = Buffer.alloc(0);
      socket.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (true) {
          const frame = decodeOneClientFrame(buf);
          if (!frame) break;
          buf = frame.rest;
          assert.equal(frame.masked, true);
          if (frame.opcode === 0x0a) {
            if (frame.payload.toString("utf8") === "hb") receivedPong = true;
          } else if (frame.opcode === 0x01) {
            const text = frame.payload.toString("utf8");
            // Reply as two fragmented frames to exercise continuation assembly.
            const mid = Math.ceil(text.length / 2);
            socket.write(encodeServerFrame(0x01, Buffer.from(`echo:${text.slice(0, mid)}`), false));
            socket.write(encodeServerFrame(0x00, Buffer.from(text.slice(mid)), true));
          } else if (frame.opcode === 0x08) {
            socket.end(encodeServerFrame(0x08, frame.payload));
          }
        }
      });
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const events = [];
    const bridge = new LocalHostWsBridge({
      getEndpoint: () => ({
        hostname: "127.0.0.1",
        port,
        origin: `http://127.0.0.1:${port}`,
        token,
      }),
      sendEvent: (ev) => events.push(ev),
    });

    try {
      bridge.open("ws-1");
      // Queue a frame before the 101 upgrade finishes to verify pre-open buffering.
      bridge.send("ws-1", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "machine.info", params: {} }));
      const largePayload = "x".repeat(80_000);
      bridge.send("ws-1", largePayload);

      const deadline = Date.now() + 3_000;
      while (events.filter((e) => e.type === "message").length < 2 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }

      assert.equal(receivedUrl, `/desktop/host?token=${token}`);
      assert.equal(events[0]?.type, "open");
      const messages = events.filter((e) => e.type === "message").map((e) => e.data);
      assert.equal(messages[0], `echo:${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "machine.info", params: {} })}`);
      assert.equal(messages[1], `echo:${largePayload}`);
      assert.equal(receivedPong, true);

      bridge.closeAll();
      assert.ok(events.some((e) => e.type === "close"));
    } finally {
      bridge.closeAll();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("emits error + close when the workspace sidecar endpoint is unavailable", () => {
    const events = [];
    const bridge = new LocalHostWsBridge({
      getEndpoint: () => undefined,
      sendEvent: (ev) => events.push(ev),
    });
    bridge.open("ws-missing");
    assert.deepEqual(
      events.map((e) => e.type),
      ["error", "close"],
    );
  });
});
