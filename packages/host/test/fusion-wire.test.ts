import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { fusionMessageSchema } from "@linkshell/wire";
import { FusionFramer, connectFusion, fusionFrame, listenFusion, type FusionMessage } from "../src/fusion/wire.js";

// The messages the schema, the desktop's copy of this connection and the Swift tests are held to as well.
const fixtures = JSON.parse(readFileSync(new URL("../../wire/test/fixtures/fusion/messages.json", import.meta.url), "utf8")) as FusionMessage[];

describe("fusion control connection against the shared fixtures", () => {
  it("frames and unframes every message, however the bytes are cut", () => {
    const bytes = Buffer.concat(fixtures.map((message) => fusionFrame(message)));
    for (const step of [1, 7, 4096, bytes.length]) {
      const framer = new FusionFramer();
      const seen: FusionMessage[] = [];
      for (let i = 0; i < bytes.length; i += step) expect(framer.push(bytes.subarray(i, i + step), (m) => seen.push(m))).toBeUndefined();
      expect(seen).toEqual(fixtures);
    }
  });

  it("carries every message both ways over TLS-PSK, still valid under the schema", async () => {
    const heard: FusionMessage[] = [];
    const { server, port } = await listenFusion("tok-fixtures", 0, (remote) => {
      remote.onMessage = (message) => { heard.push(message); remote.send(message); };
    });
    try {
      const echoed = await new Promise<FusionMessage[]>((resolve, reject) => {
        const back: FusionMessage[] = [];
        const local = connectFusion("127.0.0.1", port, "tok-fixtures");
        local.onReady = () => { for (const message of fixtures) local.send(message); };
        local.onMessage = (message) => { if (back.push(message) === fixtures.length) { local.close(); resolve(back); } };
        local.onClose = (reason) => { if (reason !== "closed") reject(new Error(reason)); };
      });
      expect(heard).toEqual(fixtures);
      expect(echoed).toEqual(fixtures);
      for (const message of echoed) expect(fusionMessageSchema.safeParse(message).success, JSON.stringify(message)).toBe(true);
    } finally {
      server.close();
    }
  });

  it("refuses a frame at the size limit as a protocol error", () => {
    const huge = Buffer.alloc(4);
    huge.writeUInt32BE(16 << 20, 0);
    expect(new FusionFramer().push(huge, () => undefined)).toBe("protocol");
  });
});
