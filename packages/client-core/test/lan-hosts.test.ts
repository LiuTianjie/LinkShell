import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  bestLanHost,
  lanHostFingerprint,
  lanHostMachineFallbackFingerprint,
  lanWsUrl,
  matchLanHost,
  type LanMatchReason,
} from "../src/lan-hosts.js";

const nodeFingerprint = (input: string) => createHash("sha256").update(input).digest("hex").slice(0, 24);

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("LAN host fingerprints", () => {
  const ids = [
    "",
    "machine-identity-123",
    // 55 and 56 bytes sit either side of where the padding spills into a second block.
    "a".repeat(55),
    "a".repeat(56),
    "a".repeat(64),
    "x".repeat(1000),
    "工作室的 Mac",
    "スタジオ 💻 studio",
    // A lone surrogate is encoded as U+FFFD.
    "broken \ud83d tail",
  ];

  it("are the first 24 hex characters of SHA-256, as the host advertises them", () => {
    for (const id of ids) {
      expect(lanHostFingerprint(id)).toBe(nodeFingerprint(id));
      expect(lanHostMachineFallbackFingerprint(id)).toBe(nodeFingerprint(`linkshell-machine:${id}`));
    }
  });

  it("come out the same on a runtime without TextEncoder", () => {
    vi.stubGlobal("TextEncoder", undefined);
    for (const id of ids) {
      expect(lanHostFingerprint(id)).toBe(nodeFingerprint(id));
    }
  });
});

describe("lanWsUrl", () => {
  it("formats IPv4, names and IPv6 addresses", () => {
    expect(lanWsUrl("192.168.1.42", 7878)).toBe("ws://192.168.1.42:7878");
    expect(lanWsUrl("  studio.local ", 8080)).toBe("ws://studio.local:8080");
    expect(lanWsUrl("fe80::1", 7878)).toBe("ws://[fe80::1]:7878");
    expect(lanWsUrl("[fd00::2]", 7878)).toBe("ws://[fd00::2]:7878");
    // The URL parser drops the scheme's default port.
    expect(lanWsUrl("10.0.0.5", 80)).toBe("ws://10.0.0.5");
  });

  it("gives nothing for an address or a port that cannot be dialled", () => {
    expect(lanWsUrl(undefined, 7878)).toBeUndefined();
    expect(lanWsUrl("   ", 7878)).toBeUndefined();
    expect(lanWsUrl("192.168.1.42", undefined)).toBeUndefined();
    expect(lanWsUrl("192.168.1.42", 0)).toBeUndefined();
    expect(lanWsUrl("192.168.1.42", 70000)).toBeUndefined();
    expect(lanWsUrl("192.168.1.42", 78.5)).toBeUndefined();
    expect(lanWsUrl("not a host", 7878)).toBeUndefined();
  });
});

describe("matchLanHost", () => {
  const computer = { ids: ["id-alpha", "relay-alpha"], urls: ["ws://10.0.0.5:7878"] };

  it("matches an announced id against any id of the computer, ignoring padding", () => {
    expect(matchLanHost({ machineId: "id-alpha" }, computer)).toBe("machineId");
    expect(matchLanHost({ machineId: " relay-alpha " }, computer)).toBe("machineId");
    expect(matchLanHost({ machineId: "id-alpha" }, { ids: [" id-alpha "], urls: [] })).toBe("machineId");
    expect(matchLanHost({ machineId: "id-beta" }, computer)).toBeUndefined();
  });

  it("matches the fingerprint of any id, primary or fallback, in either case", () => {
    expect(matchLanHost({ fingerprint: lanHostFingerprint("relay-alpha") }, computer)).toBe("fingerprint");
    expect(matchLanHost({ fingerprint: lanHostFingerprint("id-alpha").toUpperCase() }, computer)).toBe("fingerprint");
    expect(matchLanHost({ fingerprint: ` ${lanHostMachineFallbackFingerprint("id-alpha")} ` }, computer)).toBe(
      "fingerprint",
    );
    expect(matchLanHost({ fingerprint: lanHostFingerprint("id-beta") }, computer)).toBeUndefined();
  });

  it("matches an address the computer is already reached at", () => {
    expect(matchLanHost({ url: "ws://10.0.0.5:7878" }, computer)).toBe("url");
    expect(matchLanHost({ url: "ws://10.0.0.6:7878" }, computer)).toBeUndefined();
    expect(matchLanHost({ url: "ws://10.0.0.5:7878" }, { ids: [], urls: [undefined] })).toBeUndefined();
  });

  it("prefers the firmest evidence: id, then fingerprint, then address", () => {
    const host = { machineId: "id-alpha", fingerprint: lanHostFingerprint("id-alpha"), url: "ws://10.0.0.5:7878" };
    expect(matchLanHost(host, computer)).toBe("machineId");
    expect(matchLanHost({ ...host, machineId: "local-uuid" }, computer)).toBe("fingerprint");
    expect(matchLanHost({ ...host, machineId: "local-uuid", fingerprint: "0".repeat(24) }, computer)).toBe("url");
  });

  it("matches nothing when neither side says who it is", () => {
    expect(matchLanHost({}, computer)).toBeUndefined();
    expect(matchLanHost({ machineId: "", fingerprint: " " }, { ids: [undefined, ""], urls: [] })).toBeUndefined();
  });
});

describe("bestLanHost", () => {
  interface Host {
    name: string;
    by?: LanMatchReason;
    url?: string;
  }
  const pick = (hosts: Host[]) =>
    bestLanHost(
      hosts,
      (host) => host.by,
      (host) => host.url,
    );

  it("takes the firmest match, and the first of equals", () => {
    const hosts: Host[] = [
      { name: "by-url", by: "url", url: "ws://a:1" },
      { name: "by-fingerprint", by: "fingerprint", url: "ws://b:1" },
      { name: "by-id", by: "machineId", url: "ws://c:1" },
      { name: "by-id-again", by: "machineId", url: "ws://d:1" },
    ];
    expect(pick(hosts)).toEqual({ host: hosts[2], url: "ws://c:1", matchedBy: "machineId" });
    expect(pick(hosts.slice(0, 2))).toEqual({ host: hosts[1], url: "ws://b:1", matchedBy: "fingerprint" });
  });

  it("passes over hosts that do not match or cannot be dialled", () => {
    expect(
      pick([
        { name: "stranger", url: "ws://a:1" },
        { name: "no-address", by: "machineId" },
        { name: "usable", by: "url", url: "ws://b:1" },
      ]),
    ).toMatchObject({ url: "ws://b:1", matchedBy: "url" });
    expect(pick([{ name: "stranger", url: "ws://a:1" }])).toBeUndefined();
    expect(pick([])).toBeUndefined();
  });
});
