import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildTarGz,
  collectDbStats,
  collectLiveActivitiesMeta,
  runSupportBundle,
} from "../src/commands/support-bundle.js";
import {
  EXCLUDED_SUPPORT_FILES,
  isExcludedSupportFile,
  redactText,
  redactValue,
} from "../src/utils/redact.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Minimal POSIX USTAR parser to inspect every entry name and text content inside a `.tar.gz`. */
function parseTarGz(buffer: Buffer): Map<string, Buffer> {
  const raw = gunzipSync(buffer);
  const files = new Map<string, Buffer>();
  let offset = 0;
  while (offset + 512 <= raw.length) {
    const header = raw.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const rawName = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const prefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/, "");
    const fullName = prefix ? `${prefix}/${rawName}` : rawName;
    const sizeOctal = header.subarray(124, 136).toString("ascii").replace(/\0.*$/, "").trim();
    const size = Number.parseInt(sizeOctal || "0", 8);
    offset += 512;
    files.set(fullName, raw.subarray(offset, offset + size));
    offset += Math.ceil(size / 512) * 512;
  }
  return files;
}

describe("redact.ts secret scrubbing and fuzzing", () => {
  it("redacts every required secret class, email local part, and home path", () => {
    const hex64 = "deadbeef".repeat(8);
    const jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyXzQyIn0.c2lnbmF0dXJlOTk5OTk5";
    const samples = [
      `Authorization: Bearer super_secret_bearer_token_12345`,
      `jwt=${jwt}`,
      `grant=${hex64}`,
      `{"pushToStartToken":"apns_pts_token_secret_abc","grant":"${hex64}"}`,
      `http://127.0.0.1:41234/#desktop=cap_live_secret_98765`,
      `ws://127.0.0.1:41234/desktop/host?ticket=ws_ticket_secret_777`,
      `OPENAI_API_KEY=sk-proj-abc1234567890XYZ987654`,
      `GITHUB_TOKEN=ghp_1234567890ABCDEFGHIJ123456`,
      `GOOGLE_KEY=AIzaSyA1234567890abcdefGHIJKLMN`,
      `Account: alice.smith+prod@example.com`,
      `Path mac: /Users/alice/projects/linkshell/secret.ts`,
      `Path linux: /home/bob/work/app.ts`,
      `Path win: C:\\Users\\Charlie\\AppData\\Local\\LinkShell\\host.log`,
    ];

    const redacted = redactText(samples.join("\n"), { homeDir: "/Users/alice" });

    const forbidden = [
      "super_secret_bearer_token_12345",
      jwt,
      hex64,
      "apns_pts_token_secret_abc",
      "cap_live_secret_98765",
      "ws_ticket_secret_777",
      "sk-proj-abc1234567890XYZ987654",
      "ghp_1234567890ABCDEFGHIJ123456",
      "AIzaSyA1234567890abcdefGHIJKLMN",
      "alice.smith+prod@example.com",
      "/Users/alice",
      "/home/bob",
      "C:\\Users\\Charlie",
    ];
    for (const secret of forbidden) {
      expect(redacted).not.toContain(secret);
    }

    expect(redacted).toContain("[REDACTED]@example.com");
    expect(redacted).toContain("~/projects/linkshell/secret.ts");
    expect(redacted).toContain("~/work/app.ts");
    expect(redacted).toContain("~\\AppData\\Local\\LinkShell\\host.log");
  });

  it("fuzz-tests randomized tokens, grants, JWTs, API keys, and emails with zero leaks", () => {
    // Deterministic PRNG so CI is 100% reproducible.
    let seed = 0x51a7c0de;
    const nextInt = (max: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % max;
    };
    const alphaNum = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    const hexChars = "0123456789abcdef";
    const randStr = (alphabet: string, len: number) =>
      Array.from({ length: len }, () => alphabet[nextInt(alphabet.length)]).join("");

    for (let i = 0; i < 40; i += 1) {
      const bearer = `tok_${randStr(alphaNum, 28)}`;
      const grant = randStr(hexChars, 64);
      const pts = `pts_${randStr(alphaNum, 32)}`;
      const cap = `cap_${randStr(alphaNum, 24)}`;
      const ticket = `tkt_${randStr(alphaNum, 20)}`;
      const openai = `sk-${randStr(alphaNum, 24)}`;
      const github = `ghp_${randStr(alphaNum, 24)}`;
      const google = `AIza${randStr(alphaNum, 24)}`;
      const jwt = `eyJ${randStr(alphaNum, 16)}.${randStr(alphaNum, 18)}.${randStr(alphaNum, 20)}`;
      const user = `fuzzuser${i}`;
      const email = `${user}@corp${i}.example.org`;

      const line = [
        `Authorization: Bearer ${bearer}`,
        `jwt=${jwt}`,
        `grant=${grant}`,
        `pushToStartToken=${pts}`,
        `linkshell-app://workspace#desktop=${cap}`,
        `ws://127.0.0.1:9000/desktop/host?ticket=${ticket}`,
        openai,
        github,
        google,
        email,
        `/Users/${user}/.linkshell/host.log`,
      ].join(" | ");

      const cleaned = redactText(line, { homeDir: `/Users/${user}` });
      for (const secret of [bearer, grant, pts, cap, ticket, openai, github, google, jwt, `${user}@`]) {
        expect(cleaned).not.toContain(secret);
      }
      expect(cleaned).not.toContain(`/Users/${user}`);
    }
  });

  it("redacts sensitive object keys recursively and handles circular references", () => {
    const obj: Record<string, unknown> = {
      authorization: "Bearer should-hide",
      pushToStartToken: "pts-secret",
      nested: {
        signKey: "sign-secret",
        safeCount: 3,
      },
    };
    obj.self = obj;
    const redacted = redactValue(obj);
    expect(redacted.authorization).toBe("[REDACTED]");
    expect(redacted.pushToStartToken).toBe("[REDACTED]");
    expect((redacted.nested as Record<string, unknown>).signKey).toBe("[REDACTED]");
    expect((redacted.nested as Record<string, unknown>).safeCount).toBe(3);
    expect(redacted.self).toBe("[CIRCULAR]");
  });

  it("enforces hard exclusion list in both isExcludedSupportFile and buildTarGz", () => {
    const excludedCandidates = [
      "auth.json",
      "identity.json",
      "paired-devices.json",
      "desktop-client.json",
      "state.db",
      "state.db-wal",
      "relay.db",
      "live-activities.json",
      "live-activities-push-to-start.json",
      ".env",
      ".env.production",
      "subdir/auth.json",
      "subdir/state.db",
    ];
    for (const file of excludedCandidates) {
      expect(isExcludedSupportFile(file)).toBe(true);
      expect(() => buildTarGz([{ name: file, content: "secret" }])).toThrow(/Refused to include excluded/);
    }
    // Synthetic non-secret metadata file IS allowed.
    expect(isExcludedSupportFile("live-activities-meta.json")).toBe(false);
    expect(EXCLUDED_SUPPORT_FILES).toContain("auth.json");
  });
});

describe("linkshell support-bundle end-to-end exporter", () => {
  it("exports a 0600 .tar.gz with redacted diagnostics, 2000-line log tails, db stats, and zero leaked secrets or excluded files", async () => {
    const home = makeTempDir("lsh-support-home-");
    const outDir = makeTempDir("lsh-support-out-");
    mkdirSync(join(home, "run"), { recursive: true });

    // Canary secrets planted across excluded files, DB content, live-activities files, and logs.
    const canaries = {
      authToken: "CANARY_AUTH_ACCESS_TOKEN_99887766",
      identityPrivateKey: "CANARY_IDENTITY_PRIVKEY_55443322",
      pairedDeviceKey: "CANARY_PAIRED_DEVICE_KEY_11223344",
      desktopClientSecret: "CANARY_DESKTOP_CLIENT_STATE_776655",
      relayDbSecret: "CANARY_RELAY_DB_ROW_334455",
      envSecret: "CANARY_DOTENV_SECRET_445566",
      sessionPromptContent: "CANARY_PRIVATE_USER_PROMPT_NEVER_EXPORT",
      liveActivityToken: "a1b2c3d4".repeat(8),
      liveActivityGrant: "f0e1d2c3".repeat(8),
      pushToStartToken: "99887766".repeat(8),
      pushToStartGrant: "11223344".repeat(8),
      logBearer: "CANARY_LOG_BEARER_TOKEN_XYZ123",
      logDesktopCap: "CANARY_DESKTOP_CAP_ABC987",
      logWsTicket: "CANARY_WS_TICKET_DEF654",
      logApiKey: "sk-proj-CANARYAPIKEY1234567890",
      logGithub: "ghp_CANARYGHTOKEN1234567890ABC",
      logGoogle: "AIzaSyCANARYGOOGLEKEY1234567890",
      logJwt: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJjYW5hcnkifQ.Q0FOQVJZX1NJR05BVFVSRQ",
      logEmailLocal: "secret.canary.user",
    };

    // 1. Write ALL hard-excluded files to `home` so we prove none are ever bundled.
    writeFileSync(join(home, "auth.json"), JSON.stringify({ accessToken: canaries.authToken }));
    writeFileSync(join(home, "identity.json"), JSON.stringify({ secretKey: canaries.identityPrivateKey }));
    writeFileSync(join(home, "paired-devices.json"), JSON.stringify([{ boxKey: canaries.pairedDeviceKey }]));
    writeFileSync(join(home, "desktop-client.json"), JSON.stringify({ note: canaries.desktopClientSecret }));
    writeFileSync(join(home, "relay.db"), canaries.relayDbSecret);
    writeFileSync(join(home, ".env"), `API_SECRET=${canaries.envSecret}\n`);
    writeFileSync(join(home, "config.json"), JSON.stringify({ hostMode: "service" }));

    // 2. Real SQLite `state.db` containing private session prompts/events.
    const stateDb = new DatabaseSync(join(home, "state.db"));
    stateDb.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT);
      CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT);
      CREATE TABLE queued_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, payload TEXT);
    `);
    stateDb.prepare("INSERT INTO sessions (id, title) VALUES (?, ?)").run("s1", canaries.sessionPromptContent);
    stateDb.prepare("INSERT INTO sessions (id, title) VALUES (?, ?)").run("s2", "second session");
    stateDb.prepare("INSERT INTO events (body) VALUES (?)").run(canaries.sessionPromptContent);
    stateDb.prepare("INSERT INTO queued_messages (payload) VALUES (?)").run(canaries.sessionPromptContent);
    stateDb.close();

    // 3. Raw live-activities files containing sensitive APNs tokens & grants.
    const now = 1_800_000_000_000;
    writeFileSync(
      join(home, "live-activities.json"),
      JSON.stringify([
        {
          activityId: "act-1",
          token: canaries.liveActivityToken,
          grant: canaries.liveActivityGrant,
          state: "active",
          expiresAt: now + 3600_000,
          sequence: 7,
          failures: 1,
          notices: [{ id: "n1" }],
        },
        {
          activityId: "act-2",
          token: canaries.liveActivityToken,
          grant: canaries.liveActivityGrant,
          state: "ending",
          expiresAt: now - 1000,
          sequence: 9,
          failures: 0,
        },
      ]),
    );
    writeFileSync(
      join(home, "live-activities-push-to-start.json"),
      JSON.stringify([
        {
          deviceId: "dev-1",
          platform: "ios",
          pushToStartToken: canaries.pushToStartToken,
          grant: canaries.pushToStartGrant,
          ptsState: "orphan_backoff",
          expiresAt: now + 7200_000,
          orphanStrikes: 2,
          lastAttemptAt: now - 5000,
          backoffUntil: now + 120_000,
          failures: 1,
        },
      ]),
    );

    // 4. Takeover & crash & log files (host.log has 2500 lines to test 2000-line tail limit).
    writeFileSync(
      join(home, "last-takeover.json"),
      JSON.stringify({
        schema: 1,
        ok: true,
        reason: "upgrade",
        expectedVersion: "0.10.136",
        authorization: `Bearer ${canaries.logBearer}`,
        retiredUnpackedBundle: "/Users/alice/.linkshell/LinkShell.app",
      }),
    );
    writeFileSync(
      join(home, "host-crash.json"),
      JSON.stringify({
        ts: "2026-12-04T00:00:00.000Z",
        message: `Uncaught error for ${canaries.logEmailLocal}@example.com with ${canaries.logApiKey}`,
        stack: "Error\n    at /Users/alice/host.js:12:3",
      }),
    );
    const hostLogLines: string[] = [];
    for (let i = 1; i <= 2500; i += 1) {
      hostLogLines.push(`line-${i} ok`);
    }
    hostLogLines.push(
      `line-secret Authorization: Bearer ${canaries.logBearer} #desktop=${canaries.logDesktopCap} ?ticket=${canaries.logWsTicket} ${canaries.logApiKey} ${canaries.logGithub} ${canaries.logGoogle} ${canaries.logJwt} ${canaries.logEmailLocal}@example.com /Users/alice/.linkshell`,
    );
    writeFileSync(join(home, "host.log"), `${hostLogLines.join("\n")}\n`);
    writeFileSync(join(home, "gateway.log"), `gateway started for ${canaries.logEmailLocal}@example.com\n`);
    writeFileSync(join(home, "desktop-crash.log"), `{"reason":"crashed","url":"linkshell-app://workspace#desktop=${canaries.logDesktopCap}"}\n`);
    writeFileSync(join(home, "upgrade.log"), `upgraded at /Users/alice/app\n`);

    const outputPath = join(outDir, "bundle.tar.gz");
    const stderrChunks: string[] = [];
    const result = await runSupportBundle({
      home,
      homeDir: "/Users/alice",
      output: outputPath,
      cliVersion: "0.10.136",
      now: () => now,
      stderr: (chunk) => stderrChunks.push(chunk),
      queryHost: async () => ({
        hostVersion: "0.10.136",
        hostname: "test-mac",
        agentsCount: 2,
        sessionsTotal: 2,
        sessionsActive: 1,
        terminalsCount: 1,
        gatewayStatus: "online",
        gatewayUrl: "wss://gateway.itool.tech",
        pairedDevicesCount: 1,
      }),
      getService: async () => ({
        platform: "darwin",
        serviceName: "com.bd.linkshell.cli-host",
        filePath: "/Users/alice/Library/LaunchAgents/com.bd.linkshell.cli-host.plist",
        installed: true,
        loaded: true,
        running: true,
        state: "running",
      }),
      inspectInventory: async () => ({
        home,
        platform: process.platform,
        currentPid: process.pid,
        ancestorPids: [process.pid],
        processes: [
          {
            pid: 99999,
            ppid: 1,
            kind: "host",
            commandLine: `/Users/alice/node /Users/alice/cli.js host --_foreground-host token=${canaries.logBearer}`,
            home,
            explicitHome: true,
            isUnpackedBundle: false,
            protectedSelfOrAncestor: false,
          },
        ],
        legacyArtifacts: [],
      }),
    });

    expect(result.outputPath).toBe(outputPath);
    expect(stderrChunks.join("")).toContain(outputPath);

    // File permissions are 0600 on POSIX.
    if (process.platform !== "win32") {
      expect(statSync(outputPath).mode & 0o777).toBe(0o600);
    }

    // Verify archive can also be listed by real system `tar -tzf` when available.
    if (process.platform !== "win32") {
      const tarList = execFileSync("tar", ["-tzf", outputPath], { encoding: "utf8" })
        .trim()
        .split(/\r?\n/);
      expect(tarList).toContain("manifest.json");
      expect(tarList).toContain("logs/host.log");
    }

    const archiveBuf = readFileSync(outputPath);
    const entries = parseTarGz(archiveBuf);

    // Every expected diagnostic file is included.
    const expectedFiles = [
      "manifest.json",
      "doctor.json",
      "host-status.json",
      "service-status.json",
      "process-inventory.json",
      "last-takeover.json",
      "live-activities-meta.json",
      "db-stats.json",
      "logs/host.log",
      "logs/gateway.log",
      "logs/desktop-crash.log",
      "logs/host-crash.json",
      "logs/upgrade.log",
    ];
    for (const file of expectedFiles) {
      expect(entries.has(file), `missing expected entry ${file}`).toBe(true);
    }

    // ZERO hard-excluded files exist anywhere in the archive.
    for (const entryName of entries.keys()) {
      expect(isExcludedSupportFile(entryName), `excluded file leaked: ${entryName}`).toBe(false);
    }

    // Scan EVERY SINGLE ENTRY's raw text against ALL planted canaries -> ZERO leaks!
    const allArchiveText = [...entries.values()].map((buf) => buf.toString("utf8")).join("\n");
    for (const [label, secret] of Object.entries(canaries)) {
      expect(allArchiveText, `canary secret "${label}" leaked into support bundle!`).not.toContain(secret);
    }
    expect(allArchiveText).not.toContain("/Users/alice");

    // Verify structured contents: manifest, db-stats, live-activities-meta, and 2000-line log cap.
    const manifest = JSON.parse(entries.get("manifest.json")!.toString("utf8")) as Record<string, unknown>;
    expect(manifest).toMatchObject({
      schema: 1,
      cliVersion: "0.10.136",
      hostVersion: "0.10.136",
      hostMode: "service",
    });

    const dbStats = JSON.parse(entries.get("db-stats.json")!.toString("utf8")) as Record<string, unknown>;
    expect(dbStats).toMatchObject({
      exists: true,
      sessionCount: 2,
      eventCount: 1,
      queuedMessageCount: 1,
      quickCheck: "ok",
    });

    const laMeta = JSON.parse(entries.get("live-activities-meta.json")!.toString("utf8")) as {
      registrations: { count: number; activeCount: number; endingCount: number; expiredCount: number };
      pushToStart: { count: number; stateCounts: Record<string, number> };
    };
    expect(laMeta.registrations).toMatchObject({
      count: 2,
      activeCount: 1,
      endingCount: 1,
      expiredCount: 1,
    });
    expect(laMeta.pushToStart).toMatchObject({
      count: 1,
      stateCounts: { orphan_backoff: 1 },
    });

    // `host.log` was capped to the last 2000 lines (line-1 dropped, line-secret retained & redacted).
    const hostLogTail = entries.get("logs/host.log")!.toString("utf8").trim().split("\n");
    expect(hostLogTail.length).toBe(2000);
    expect(hostLogTail[0]).toBe("line-502 ok");
    expect(hostLogTail[hostLogTail.length - 1]).toContain("line-secret");

    // Verify `--json` mode emits valid redacted JSON with zero archive written.
    const jsonChunks: string[] = [];
    const jsonResult = await runSupportBundle({
      home,
      homeDir: "/Users/alice",
      json: true,
      cliVersion: "0.10.136",
      now: () => now,
      stdout: (chunk) => jsonChunks.push(chunk),
      queryHost: async () => undefined,
      getService: async () => ({
        platform: "darwin",
        serviceName: "com.bd.linkshell.cli-host",
        filePath: "/Users/alice/test.plist",
        installed: false,
        loaded: false,
        running: false,
        state: "not-installed",
      }),
      inspectInventory: async () => ({
        home,
        platform: process.platform,
        currentPid: process.pid,
        ancestorPids: [process.pid],
        processes: [],
        legacyArtifacts: [],
      }),
    });
    expect(jsonResult.outputPath).toBeUndefined();
    const jsonText = jsonChunks.join("");
    const parsedJson = JSON.parse(jsonText) as Record<string, unknown>;
    expect(parsedJson.manifest).toBeDefined();
    expect(parsedJson.dbStats).toBeDefined();
    for (const [label, secret] of Object.entries(canaries)) {
      expect(jsonText, `canary "${label}" leaked in --json mode`).not.toContain(secret);
    }
  });

  it("handles missing state.db and live-activities files gracefully", () => {
    const emptyHome = makeTempDir("lsh-support-empty-");
    expect(collectDbStats(emptyHome)).toEqual({ exists: false });
    expect(collectLiveActivitiesMeta(emptyHome)).toEqual({
      registrations: {
        present: false,
        count: 0,
        activeCount: 0,
        endingCount: 0,
        expiredCount: 0,
        items: [],
      },
      pushToStart: {
        present: false,
        count: 0,
        expiredCount: 0,
        stateCounts: {},
        items: [],
      },
    });
  });

  it("excludes terminals.db and state-meta.backup.json and prefers live host RPC dbStats over direct SQLite opens", async () => {
    expect(isExcludedSupportFile("terminals.db")).toBe(true);
    expect(isExcludedSupportFile("terminals.db-wal")).toBe(true);
    expect(isExcludedSupportFile("terminals.db-shm")).toBe(true);
    expect(isExcludedSupportFile("state-meta.backup.json")).toBe(true);

    const home = makeTempDir("lsh-support-rpc-");
    // Corrupt state.db on disk to prove RPC dbStats path never opens state.db directly.
    writeFileSync(join(home, "state.db"), "corrupt-bytes-should-not-be-opened");
    writeFileSync(join(home, "terminals.db"), "corrupt-terminals-bytes");

    const statOnly = collectDbStats(home, { skipSqliteOpen: true });
    expect(statOnly.exists).toBe(true);
    expect(statOnly.source).toBe("stat-only");
    expect(statOnly.error).toBeUndefined();
    expect(statOnly.terminals?.exists).toBe(true);

    const chunks: string[] = [];
    await runSupportBundle({
      home,
      homeDir: "/Users/alice",
      json: true,
      cliVersion: "0.10.190",
      stdout: (chunk) => chunks.push(chunk),
      queryHost: async () => ({
        hostVersion: "0.10.190",
        hostname: "dev-mac",
        dbStats: {
          exists: true,
          sizeBytes: 4096,
          walBytes: 0,
          shmBytes: 0,
          sessionCount: 7,
          eventCount: 42,
          queuedMessageCount: 0,
          quickCheck: "ok",
          source: "host-rpc",
          terminals: { exists: true, sizeBytes: 2048, terminalCount: 2 },
        },
      }),
      getService: async () => ({
        platform: process.platform === "win32" ? "win32" : process.platform === "linux" ? "linux" : "darwin",
        serviceName: "com.bd.linkshell.cli-host",
        filePath: "/Users/alice/test.plist",
        installed: false,
        loaded: false,
        running: false,
        state: "not-installed",
      }),
      inspectInventory: async () => ({
        home,
        platform: process.platform,
        currentPid: process.pid,
        ancestorPids: [process.pid],
        processes: [],
        legacyArtifacts: [],
      }),
    });
    const parsed = JSON.parse(chunks.join("")) as { dbStats: Record<string, unknown> };
    expect(parsed.dbStats).toMatchObject({
      exists: true,
      source: "host-rpc",
      sessionCount: 7,
      eventCount: 42,
      quickCheck: "ok",
      terminals: { exists: true, sizeBytes: 2048, terminalCount: 2 },
    });
  });
});
