import { accountVerifier } from "./accounts.js";
import { packageVersion, startGateway } from "./serve.js";
import { accountSubscriptions, requirePro } from "./subscription.js";
import { turnOptionsFromEnv } from "./turn.js";
import { parseObservabilityFromEnv, parseWebClientDir } from "./web.js";

// The gateway as a process (the Docker image runs this), configured by environment:
//   PORT                          listen port (8787)
//   RELAY_DATA_PATH               SQLite file with pairings and keys (./data/relay.db); keep it on a volume
//   REQUIRE_NON_EMPTY_DB=true     fail fast at startup if relay.db is missing or has 0 rows (opt-in unmounted-volume guard)
//   EXPECTED_MIN_LINKS=<n>        optional minimum paired links required in relay.db at startup
//   WEB_CLIENT_DIR                optional web client override: `off`/`false` disables `/` (404); `/abs/path` serves an external bundle
//   WEB_PREVIEW_ORIGIN            optional separate HTTP(S) origin routed to this gateway for isolated browser port previews (`/preview/*`)
//   LUMA_EYE_URL + LUMA_EYE_KEY   optional public write-only Luma Eye config emitted in `/config.js` (off unless both are valid)
//   LUMA_EYE_PROJECT              optional Luma Eye project slug for the web client (default `linkshell-desktop`)
//   ITOOL_CORE_URL                self-hosted iTool Core account backend (e.g. https://api.itool.tech)
//   ITOOL_CORE_ANON_KEY           optional public client key for iTool Core (default `itool-core`)
//   AUTH_REQUIRED=true            computers need an active Pro account (with ITOOL_CORE_BILLING_KEY)
//   MEMBERSHIP_REVALIDATION_ENABLED=true  opt in to ongoing membership checks (off by default)
//   MEMBERSHIP_FAILURE_GRACE_SECONDS     outage grace when enabled (3600; minimum 300)
//   TURN_SECRET + TURN_URLS       lend computers a TURN server for video with no direct path: coturn's static-auth-secret,
//                                 and its stun:/turn:/turns: URLs (comma separated). TURN_TTL_SECONDS (28800), TURN_MAX_KBPS (3000)
//   TRUSTED_PROXIES               comma-separated proxy addresses (or IPv4 ranges, 10.0.0.0/8) whose X-Forwarded-For is believed
//   WS_CONNECT_RATE_LIMIT_MAX / WS_CONNECT_RATE_LIMIT_WINDOW_MS   connections per address (60 per 60000 ms)
//   RELAY_MAX_BUFFERED_MB         what may wait for one slow receiver before it is closed (64)
//   RELAY_MAX_TOTAL_BUFFERED_MB   what may wait for all receivers together; keep it well under the memory limit (256)
//   RELAY_STALL_SECONDS           a backlog that hasn't moved for this long closes its receiver (30)
//   RELAY_FLOW_CONTROL            `off`: don't tell senders about backlogs, as older gateways did not
//   LOG_LEVEL                     debug | info | warn | error (info)

const LOG_LEVELS = { debug: 0, info: 1, warn: 2, error: 3 };
type LogLevel = keyof typeof LOG_LEVELS;
const logLevel = (process.env.LOG_LEVEL ?? "info") as LogLevel;

function log(level: LogLevel, message: string): void {
  if (LOG_LEVELS[level] >= LOG_LEVELS[logLevel]) process.stdout.write(`[gateway:${level}] ${message}\n`);
}

const port = Number(process.env.PORT ?? 8787);
const databasePath = process.env.RELAY_DATA_PATH ?? "./data/relay.db";
const accountUrl = (process.env.ITOOL_CORE_URL ?? "").trim().replace(/\/+$/, "");
const account = {
  url: accountUrl,
  anonKey: accountUrl ? (process.env.ITOOL_CORE_ANON_KEY?.trim() || "itool-core") : "",
  billingKey: process.env.ITOOL_CORE_BILLING_KEY ?? "",
};
const version = packageVersion();
const turn = turnOptionsFromEnv(process.env);
const revalidateMembership = process.env.MEMBERSHIP_REVALIDATION_ENABLED === "true";
const configuredGrace = Number(process.env.MEMBERSHIP_FAILURE_GRACE_SECONDS ?? 3600);
const membershipGraceMs = (Number.isFinite(configuredGrace) && configuredGrace >= 300 ? configuredGrace : 3600) * 1000;
const requireNonEmptyDb = process.env.REQUIRE_NON_EMPTY_DB === "true" || process.env.REQUIRE_NON_EMPTY_DB === "1";
const rawExpectedMinLinks = process.env.EXPECTED_MIN_LINKS?.trim();
let expectedMinLinks: number | undefined;
if (rawExpectedMinLinks) {
  const parsed = Number(rawExpectedMinLinks);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`Invalid EXPECTED_MIN_LINKS "${rawExpectedMinLinks}": expected a non-negative integer.`);
  }
  expectedMinLinks = parsed;
}
const webDirectory = parseWebClientDir(process.env.WEB_CLIENT_DIR);

/** A positive number from the environment, or undefined: the relay's default then applies. */
function positive(name: string): number | undefined {
  const raw = process.env[name]?.trim();
  if (!raw) return undefined;
  const value = Number(raw);
  if (Number.isFinite(value) && value > 0) return value;
  log("warn", `${name}=${raw} is not a positive number; using the default`);
  return undefined;
}
const megabytes = (name: string) => {
  const value = positive(name);
  return value === undefined ? undefined : Math.round(value * 1024 * 1024);
};
const stallSeconds = positive("RELAY_STALL_SECONDS");
const webObservability = parseObservabilityFromEnv(process.env);

const admit =
  process.env.AUTH_REQUIRED === "true"
    ? requirePro(accountSubscriptions(account), (message) => log("warn", `[relay] ${message}`), { enforceGrace: revalidateMembership, graceMs: membershipGraceMs })
    : undefined;

const gateway = await startGateway({
  port,
  databasePath,
  version,
  requireNonEmptyDb,
  expectedMinLinks,
  web: {
    directory: webDirectory,
    account: account.url && account.anonKey ? { url: account.url, anonKey: account.anonKey } : undefined,
    previewOrigin: process.env.WEB_PREVIEW_ORIGIN,
    observability: webObservability,
  },
  log: (message) => log("info", `[relay] ${message}`),
  verifyToken: account.url && account.anonKey ? accountVerifier(account.url, account.anonKey) : undefined,
  admit,
  checkMembership: admit ? async (userId) => (await admit({ role: "machine", userId })) === undefined : undefined,
  admissionCheckMs: revalidateMembership ? 5 * 60_000 : undefined,
  turn,
  trustedProxies: (process.env.TRUSTED_PROXIES ?? "").split(","),
  wsConnectLimit: {
    max: Number(process.env.WS_CONNECT_RATE_LIMIT_MAX ?? 60),
    windowMs: Number(process.env.WS_CONNECT_RATE_LIMIT_WINDOW_MS ?? 60_000),
  },
  backlog: {
    maxBufferedBytes: megabytes("RELAY_MAX_BUFFERED_MB"),
    maxTotalBufferedBytes: megabytes("RELAY_MAX_TOTAL_BUFFERED_MB"),
    stallMs: stallSeconds === undefined ? undefined : stallSeconds * 1000,
    flowControl: process.env.RELAY_FLOW_CONTROL === "off" ? false : undefined,
  },
});

log("info", `LinkShell Gateway v${version}`);
log("info", `listening on http://0.0.0.0:${gateway.port}`);
// Said at every start: coming up on an empty file is how every phone gets unpaired.
log("info", `pairings and keys in ${databasePath}`);
log("info", `log level: ${logLevel}`);
log("info", revalidateMembership ? `membership revalidation enabled; outage grace ${membershipGraceMs / 1000}s` : "membership revalidation disabled; admission-only policy");
log("info", turn ? `TURN for video: ${turn.urls.join(", ")}` : "no TURN server: video uses a direct path or the gateway's byte relay");

function shutdown(): void {
  process.stdout.write("[gateway] shutting down...\n");
  void gateway.close().then(() => {
    process.stdout.write("[gateway] stopped\n");
    process.exit(0);
  });
  // Connections that won't close don't get to hold the process.
  setTimeout(() => process.exit(1), 5000).unref();
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
