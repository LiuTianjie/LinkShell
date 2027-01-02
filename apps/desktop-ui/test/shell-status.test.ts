import { describe, expect, it } from "vitest";
import { DESKTOP_LOCAL } from "../src/bridge/desktop-bridge";
import { resolveActiveComputerConnectionStatus } from "../src/features/shell/shell-helpers";
import type { Computer } from "../src/core";

const localComp: Computer = {
  key: DESKTOP_LOCAL,
  gateway: DESKTOP_LOCAL,
  machine: {
    id: "local-1",
    name: "My Mac",
    platform: "darwin",
    signKey: "",
    boxKey: "",
    online: true,
    via: "paired",
  },
};

const remoteOnline: Computer = {
  key: "wss://gateway.itool.tech#remote-1",
  gateway: "wss://gateway.itool.tech",
  machine: {
    id: "remote-1",
    name: "Remote Mac",
    platform: "darwin",
    signKey: "s",
    boxKey: "b",
    online: true,
    via: "account",
  },
};

const remoteOffline: Computer = {
  ...remoteOnline,
  machine: { ...remoteOnline.machine, online: false },
};

describe("resolveActiveComputerConnectionStatus (P0-7 truthiness & no-infinite-spinner)", () => {
  it("never spins forever when local Host is stopped or unreachable even if HostLink is reconnecting", () => {
    expect(
      resolveActiveComputerConnectionStatus({
        activeComputer: localComp,
        linkStatus: "reconnecting",
        localHost: { status: "stopped", starting: false, busy: false },
      }),
    ).toBe("offline");

    expect(
      resolveActiveComputerConnectionStatus({
        activeComputer: localComp,
        linkStatus: "reconnecting",
        localHost: { status: "unreachable", starting: false, busy: false },
      }),
    ).toBe("error");
  });

  it("spins only while local Host is actively starting/busy or connecting to a running Host", () => {
    expect(
      resolveActiveComputerConnectionStatus({
        activeComputer: localComp,
        linkStatus: "idle",
        localHost: { status: "stopped", starting: true, busy: false },
      }),
    ).toBe("connecting");

    expect(
      resolveActiveComputerConnectionStatus({
        activeComputer: localComp,
        linkStatus: "connecting",
        localHost: { status: "running", starting: false, busy: false },
      }),
    ).toBe("connecting");

    expect(
      resolveActiveComputerConnectionStatus({
        activeComputer: localComp,
        linkStatus: "online",
        localHost: { status: "running", starting: false, busy: false },
      }),
    ).toBe("online");
  });

  it("never spins on an offline remote computer and never fakes green online before HostLink connects", () => {
    expect(
      resolveActiveComputerConnectionStatus({
        activeComputer: remoteOffline,
        linkStatus: "reconnecting",
      }),
    ).toBe("offline");

    expect(
      resolveActiveComputerConnectionStatus({
        activeComputer: remoteOnline,
        linkStatus: "idle",
      }),
    ).toBe("offline");

    expect(
      resolveActiveComputerConnectionStatus({
        activeComputer: remoteOnline,
        linkStatus: "connecting",
      }),
    ).toBe("connecting");

    expect(
      resolveActiveComputerConnectionStatus({
        activeComputer: remoteOnline,
        linkStatus: "online",
      }),
    ).toBe("online");

    expect(
      resolveActiveComputerConnectionStatus({
        activeComputer: remoteOnline,
        linkStatus: "online",
        locked: true,
      }),
    ).toBe("locked");
  });
});
