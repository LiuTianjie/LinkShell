import https from "node:https";
import { describe, expect, it } from "vitest";
import {
  HttpsConnectAgent,
  parseProxyUrl,
  parseScutilProxy,
  shouldBypassProxy,
} from "../src/live/adapters/ws-connect.js";

describe("ws-connect proxy helpers", () => {
  it("parses HTTP/HTTPS/SOCKS5 proxy URLs and NO_PROXY rules", () => {
    expect(parseProxyUrl("http://127.0.0.1:7890")).toEqual({
      protocol: "http",
      host: "127.0.0.1",
      port: 7890,
      noProxy: [],
    });
    expect(parseProxyUrl("socks5://user:pass@127.0.0.1:7891")).toEqual({
      protocol: "socks5",
      host: "127.0.0.1",
      port: 7891,
      username: "user",
      password: "pass",
      noProxy: [],
    });
    expect(shouldBypassProxy("localhost", [])).toBe(true);
    expect(shouldBypassProxy("api.internal.local", ["*.local"])).toBe(true);
    expect(shouldBypassProxy("generativelanguage.googleapis.com", ["*.local"])).toBe(false);
  });

  it("parses macOS scutil --proxy output preferring HTTPS over HTTP/SOCKS", () => {
    const sample = `
<dictionary> {
  ExceptionsList : <array> {
    0 : *.local
    1 : 192.168.0.0/16
  }
  HTTPEnable : 1
  HTTPPort : 7890
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7890
  HTTPSProxy : 127.0.0.1
  SOCKSEnable : 1
  SOCKSPort : 7891
  SOCKSProxy : 127.0.0.1
}`;
    expect(parseScutilProxy(sample)).toEqual({
      protocol: "http",
      host: "127.0.0.1",
      port: 7890,
      noProxy: ["*.local", "192.168.0.0/16"],
    });
  });

  it("subclasses https.Agent for wss:// upgrade compatibility", () => {
    const agent = new HttpsConnectAgent({ protocol: "http", host: "127.0.0.1", port: 7890, noProxy: [] });
    expect(agent).toBeInstanceOf(https.Agent);
  });
});
