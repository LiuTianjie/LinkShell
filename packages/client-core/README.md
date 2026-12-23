# @linkshell/client-core

The client's logic without a user interface. The app (`apps/client`, React Native) and the desktop
and browser workspace (`apps/desktop-ui`, Vite) both build on it, so a rule about the protocol, a
session or a connection is written once.

## What belongs here

- Talking to a host: `host-link.ts` (the RPC connection), `tunnel-socket.ts` (that connection through
  a gateway), `lan-socket.ts` (the LAN and gateway race), `streams.ts` (byte streams), `pairing.ts`.
- State and what is rendered from it: `store.ts`, `timeline.ts`, and the domain modules beside them.
- Rules both clients must agree on: `lan-hosts.ts` (which computer an mDNS advertisement is),
  `terminal-replay.ts` (checking and replaying terminal history), `observability.ts` (what is
  scrubbed from an error before it is reported).

## What does not

- Anything that renders: components, hooks, styles.
- Anything that names a platform: `react-native`, `expo-*`, `window`, `document`, `localStorage`,
  Electron's bridge. `packages/cli` also compiles three of these files (`i18n.ts`,
  `pro-membership.ts`, `account-errors.ts`) under Node, without the DOM.
- Logic only one client has. It stays in that client until the other needs it too.

## How a platform is handed in

A module takes what it needs from the platform as constructor options or arguments, and nothing more.

| Module | The platform gives it |
| --- | --- |
| `HostLink` | `createSocket(url)`, `accessToken: { load, save }` |
| `HostStreams` | a `DirectConnector` (WebRTC) |
| `createClientStore` | storage for the outbox and snapshots, `newId` |
| `HybridLanGatewaySocket` | `openLan()`, `openGateway()`, the stagger delay, `reportExhausted` |
| `matchLanHost` / `bestLanHost` | each client's host and computer, mapped to ids and URLs |
| `createTerminalReplay` | how a problem is worded; the terminal as a `TerminalReplayTarget` |
| `ErrorReporter` | `connect` (starts the telemetry SDK), `attach` (hooks uncaught errors) |

Timers and `URL` are used directly: every runtime has them. Where the two clients differ (the race's
stagger and final error, an error's language), that is an option each client's adapter sets.

## The adapters

| Core module | App | Desktop / browser |
| --- | --- | --- |
| `lan-socket.ts` | `apps/client/src/lib/lan-socket.ts` | `apps/desktop-ui/src/core/lan-socket.ts` |
| `lan-hosts.ts` | `apps/client/src/lib/lan-discovery.ts` | `apps/desktop-ui/src/core/lan-socket.ts` |
| `observability.ts` | `apps/client/src/lib/observability.ts` | `apps/desktop-ui/src/core/observability.ts` |
| `terminal-replay.ts` | `apps/client/src/lib/terminal-replay.ts` | `apps/desktop-ui/src/core/terminal-replay.ts` |

Tests hand in fakes the same way; the `*.e2e.test.ts` files run against a real host (`packages/host`).
