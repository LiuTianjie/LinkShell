import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { methods, type SubagentInfo } from "@linkshell/wire";
import { AntigravityDriver, resetAntigravityDesktopBoundary } from "../src/drivers/acp/antigravity.js";
import {
  MAX_SWARM_POST_CHARS,
  MAX_SWARM_SCREENSHOT_BYTES,
  readAntigravitySwarm,
} from "../src/drivers/acp/antigravity/swarm.js";
import type { AgentDriver } from "../src/drivers/types.js";
import { startHost } from "../src/host.js";
import { connectHost } from "../src/rpc/client.js";

const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da6360f8cf00000105010128f78e340000000049454e44ae426082",
  "hex",
);

const roots: string[] = [];
const drivers: AntigravityDriver[] = [];

afterEach(async () => {
  while (drivers.length) await drivers.pop()!.stop();
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
  resetAntigravityDesktopBoundary();
});

function makeTempDir(prefix = "ls-ag-swarm-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function writeSwarmFixture(
  dataDir: string,
  nativeId: string,
  files: {
    swarmJson?: unknown;
    planJson?: unknown;
    membersJson?: unknown;
    boardLines?: string[];
  },
): string {
  const swarmDir = join(dataDir, "brain", nativeId, ".system_generated", "swarm");
  mkdirSync(swarmDir, { recursive: true });
  if (files.swarmJson !== undefined) {
    writeFileSync(
      join(swarmDir, "swarm.json"),
      typeof files.swarmJson === "string" ? files.swarmJson : JSON.stringify(files.swarmJson),
    );
  }
  if (files.planJson !== undefined) {
    writeFileSync(
      join(swarmDir, "plan.json"),
      typeof files.planJson === "string" ? files.planJson : JSON.stringify(files.planJson),
    );
  }
  if (files.membersJson !== undefined) {
    writeFileSync(
      join(swarmDir, "members.json"),
      typeof files.membersJson === "string" ? files.membersJson : JSON.stringify(files.membersJson),
    );
  }
  if (files.boardLines !== undefined) {
    writeFileSync(join(swarmDir, "board.jsonl"), `${files.boardLines.join("\n")}\n`);
  }
  return swarmDir;
}

describe("readAntigravitySwarm", () => {
  it("returns { swarm: null } cleanly when swarm directory or both core files are absent or nativeId is unsafe", () => {
    const dataDir = makeTempDir();
    expect(readAntigravitySwarm(dataDir, "missing-session")).toEqual({ swarm: null });

    // Empty swarm directory without members.json or board.jsonl
    mkdirSync(join(dataDir, "brain", "empty-swarm", ".system_generated", "swarm"), { recursive: true });
    writeFileSync(
      join(dataDir, "brain", "empty-swarm", ".system_generated", "swarm", "swarm.json"),
      JSON.stringify({ swarm_id: "empty-swarm" }),
    );
    expect(readAntigravitySwarm(dataDir, "empty-swarm")).toEqual({ swarm: null });

    // Traversal in nativeId is rejected
    expect(readAntigravitySwarm(dataDir, "../escape")).toEqual({ swarm: null });
    expect(readAntigravitySwarm(dataDir, "nested/id")).toEqual({ swarm: null });
  });

  it("parses authentic swarm.json, plan.json, members.json, board.jsonl with resilience, truncation, delta, and enrichment", () => {
    const dataDir = makeTempDir();
    const rootId = "1ce6200b-086b-463c-9c54-b243c9479d9d";
    const backendConvId = "a2ca4e29-c233-40ee-bb04-a3f7aed5edf0";
    const verifierConvId = "45b1e7c8-9eb8-49ab-a516-c1b432bcf688";
    const monitorConvId = "942eec6b-2700-45bc-b466-c3c540d8cc1e";
    const stoppedConvId = "11111111-2222-3333-4444-555555555555";
    const idleWorkerConvId = "66666666-7777-8888-9999-aaaaaaaaaaaa";

    const verifierBrain = join(dataDir, "brain", verifierConvId);
    mkdirSync(verifierBrain, { recursive: true });
    const shotPath = join(verifierBrain, "verify-light.png");
    writeFileSync(shotPath, TINY_PNG);

    const longBody = "A".repeat(MAX_SWARM_POST_CHARS + 300);
    const post3Text = [
      "@coordinator [done] Verified light mode and @all should review.",
      "Contact dev@example.com or first.last+tag@foo.bar.com and `@linkshell/wire` / `@starting-style`.",
      longBody,
      `Screenshot: ${shotPath} | Light mode session verification`,
    ].join("\n");

    writeSwarmFixture(dataDir, rootId, {
      swarmJson: {
        version: 1,
        backend: "local",
        swarm_id: rootId,
        created_at: "2026-12-24T12:45:55Z",
        unexpected_upstream_flag: { nested: true },
      },
      planJson: {
        goal: {
          title: "Add Antigravity Swarm Board to LinkShell",
          line: "Wire host Swarm RPC, 4-view Desktop UI board, and verify E2E.",
        },
        tasks: {
          "swarm-backend": "Wire sessions.swarm RPC, Antigravity swarm reader, client-core & tests",
          monitor: "Watch board for stalls",
        },
        threads: [
          {
            id: "t-backend",
            title: "Backend & Protocol",
            goal: "Incremental RPC + safe screenshot reader.",
            tasks: ["swarm-backend"],
          },
        ],
      },
      membersJson: {
        title: "Antigravity Swarm Board for LinkShell Desktop",
        members: {
          coordinator: {
            conversation_id: rootId,
            role: "coordinator",
            desired_state: "RUNNING",
            phase: "RUNNING",
            workspace_mode: "inherit",
            wake_mode: "working",
            last_read_seq: 4,
            killed: false,
            model: "gemini-4-neon-xhigh",
          },
          "swarm-backend": {
            conversation_id: backendConvId,
            role: "worker",
            desired_state: "RUNNING",
            applied_model: "gemini-4-neon-xhigh",
            workspace_mode: "share",
            workspace: "/tmp/wt-backend",
            phase: "RUNNING",
            wake_mode: "mentions",
            last_read_seq: 4,
            killed: false,
          },
          "idle-worker": {
            conversation_id: idleWorkerConvId,
            role: "worker",
            desired_state: "RUNNING",
            phase: "RUNNING",
            workspace_mode: "unexpected-future-mode",
            wake_mode: "working",
            last_read_seq: 2,
            killed: false,
            desired_model: "gemini-4-neon-high",
          },
          monitor: {
            conversation_id: monitorConvId,
            role: "worker",
            desired_state: "RUNNING",
            phase: "RUNNING",
            workspace_mode: "inherit",
            wake_mode: "anything",
            last_read_seq: 4,
            killed: false,
            model: "gemini-4-neon-high",
          },
          "stopped-worker": {
            conversation_id: stoppedConvId,
            role: "worker",
            desired_state: "STOPPED",
            phase: "STOPPED",
            workspace_mode: "branch",
            wake_mode: "working",
            last_read_seq: 1,
            killed: false,
          },
          verifier: {
            conversation_id: verifierConvId,
            role: "worker",
            desired_state: "KILLED",
            phase: "KILLED",
            workspace_mode: "inherit",
            wake_mode: "working",
            last_read_seq: 3,
            killed: true,
            model: "gemini-4-neon-high",
          },
        },
      },
      boardLines: [
        JSON.stringify({
          seq: 1,
          agent: "coordinator",
          text: "@swarm-backend Own packages/wire and host. Report back to @coordinator when done with `@coordinator [done]`.",
          time: "2026-12-24 20:45:55",
          kind: "brief",
        }),
        "{broken json line should be skipped gracefully",
        JSON.stringify({ seq: "bad-seq", agent: "monitor", text: "ignored" }),
        JSON.stringify({
          seq: 2,
          agent: "monitor",
          text: "@swarm-backend [stall] #1 has been idle; also [BLOCKED] on build",
          time: "2026-12-24 20:50:00",
        }),
        JSON.stringify({
          seq: 3,
          agent: "verifier",
          text: post3Text,
          time: "2026-12-24 21:12:13",
        }),
        JSON.stringify({
          seq: 4,
          agent: "coordinator",
          text: "@coordinator Self reminder with [quota] warning",
          time: "2026-12-24 21:15:00",
        }),
      ],
    });

    const subagents: SubagentInfo[] = [
      {
        toolCallId: "tc-backend",
        nativeSessionId: backendConvId,
        name: "swarm-backend",
        task: "Backend task",
        running: true, // overrides wake_mode: "mentions" -> "working"
        startedAt: 1000,
      },
      {
        toolCallId: "tc-idle",
        nativeSessionId: idleWorkerConvId,
        name: "idle-worker",
        task: "Idle task",
        running: false, // downgrades wake_mode: "working" worker -> "waiting"
        startedAt: 1000,
      },
      {
        toolCallId: "tc-monitor",
        name: "monitor", // name fallback matching
        task: "Monitor board",
        running: false,
        startedAt: 1000,
      },
      {
        toolCallId: "tc-verifier",
        nativeSessionId: verifierConvId,
        name: "verifier",
        task: "Verify",
        running: true, // killed member MUST remain "killed"
        startedAt: 1000,
      },
    ];

    const activeToolByNativeId = new Map<string, string>([
      [backendConvId, "Running host vitest suite"],
      [idleWorkerConvId, "Stale tool should not appear on waiting worker"],
    ]);

    const full = readAntigravitySwarm(dataDir, rootId, { subagents, activeToolByNativeId });
    // Validate whole RPC payload against wire Zod schema
    const validated = methods["sessions.swarm"].result.parse(full);
    expect(validated.swarm).not.toBeNull();
    const swarm = validated.swarm!;

    expect(swarm.swarmId).toBe(rootId);
    expect(swarm.title).toBe("Antigravity Swarm Board for LinkShell Desktop");
    expect(swarm.createdAt).toBe("2026-12-24T12:45:55Z");
    expect(swarm.live).toBe(true);
    expect(swarm.head).toBe(4);
    expect(swarm.sinceSeq).toBe(0);
    expect(swarm.plan?.goal?.title).toBe("Add Antigravity Swarm Board to LinkShell");
    expect(swarm.plan?.threads).toHaveLength(1);

    // Members: coordinator first, then working -> waiting -> stopped -> killed
    expect(swarm.members.map((m) => [m.name, m.state])).toEqual([
      ["coordinator", "working"],
      ["swarm-backend", "working"],
      ["idle-worker", "waiting"],
      ["monitor", "waiting"],
      ["stopped-worker", "stopped"],
      ["verifier", "killed"],
    ]);

    const backend = swarm.members.find((m) => m.name === "swarm-backend")!;
    expect(backend.toolCallId).toBe("tc-backend");
    expect(backend.currentActivity).toBe("Running host vitest suite");
    expect(backend.model).toBe("gemini-4-neon-xhigh");
    expect(backend.workspaceMode).toBe("share");
    expect(backend.workspace).toBe("/tmp/wt-backend");
    expect(backend.task).toBe("Wire sessions.swarm RPC, Antigravity swarm reader, client-core & tests");

    const idle = swarm.members.find((m) => m.name === "idle-worker")!;
    expect(idle.toolCallId).toBe("tc-idle");
    expect(idle.currentActivity).toBeUndefined();
    expect(idle.workspaceMode).toBeUndefined(); // unexpected upstream mode ignored cleanly
    expect(idle.model).toBe("gemini-4-neon-high");

    const monitor = swarm.members.find((m) => m.name === "monitor")!;
    expect(monitor.toolCallId).toBe("tc-monitor");
    expect(monitor.lastPostSeq).toBe(2);

    const verifier = swarm.members.find((m) => m.name === "verifier")!;
    expect(verifier.killed).toBe(true);
    expect(verifier.lastPostSeq).toBe(3);

    // Posts: 4 valid lines (malformed & invalid-seq lines skipped)
    expect(swarm.posts.map((p) => p.seq)).toEqual([1, 2, 3, 4]);

    // Post #1: excludes @coordinator in body/backticks and ignores `[done]` in backticks
    expect(swarm.posts[0]!.mentions).toEqual(["swarm-backend"]);
    expect(swarm.posts[0]!.tags).toBeUndefined();
    expect(swarm.posts[0]!.kind).toBe("brief");

    // Post #2: tags stall + blocked
    expect(swarm.posts[1]!.mentions).toEqual(["swarm-backend"]);
    expect(swarm.posts[1]!.tags).toEqual(["stall", "blocked"]);

    // Post #3: truncated to 2400 chars, yet mentions/tags/screenshots extracted from FULL text, emails & code ignored
    const truncatedPost3 = swarm.posts[2]!;
    expect(truncatedPost3.truncated).toBe(true);
    expect(truncatedPost3.text).toHaveLength(MAX_SWARM_POST_CHARS);
    expect(truncatedPost3.mentions).toEqual(["coordinator", "all"]);
    expect(truncatedPost3.tags).toEqual(["done"]);
    expect(truncatedPost3.screenshots).toEqual([
      {
        seq: 3,
        agent: "verifier",
        path: shotPath,
        caption: "Light mode session verification",
        time: "2026-12-24 21:12:13",
      },
    ]);

    // Post #4: leading @coordinator explicitly addresses self; detects [quota]
    expect(swarm.posts[3]!.mentions).toEqual(["coordinator"]);
    expect(swarm.posts[3]!.tags).toEqual(["quota"]);

    // Incremental afterSeq + full postSeq lookup + screenshot lookup from an earlier post (seq 3 <= afterSeq 4)
    const delta = readAntigravitySwarm(dataDir, rootId, {
      afterSeq: 4,
      postSeq: 3,
      screenshotPath: shotPath,
      subagents,
    });
    expect(delta.swarm?.sinceSeq).toBe(4);
    expect(delta.swarm?.head).toBe(4);
    expect(delta.swarm?.posts).toEqual([]);
    expect(delta.swarm?.members).toHaveLength(6);
    expect(delta.post?.seq).toBe(3);
    expect(delta.post?.truncated).toBeUndefined();
    expect(delta.post?.text).toBe(post3Text);
    expect(delta.screenshot).toEqual({
      mimeType: "image/png",
      dataUrl: `data:image/png;base64,${TINY_PNG.toString("base64")}`,
    });
  });

  it("sets live: false after a closing coordinator [done] post when no worker is working, and resumes live: true on a new round", () => {
    const dataDir = makeTempDir();
    const rootId = "swarm-live-test";
    const membersJson = {
      title: "Lifecycle Test",
      members: {
        coordinator: {
          conversation_id: rootId,
          role: "coordinator",
          phase: "RUNNING",
          wake_mode: "working",
          killed: false,
        },
        monitor: {
          conversation_id: "mon-1",
          role: "worker",
          phase: "RUNNING",
          wake_mode: "anything",
          killed: false,
        },
        worker: {
          conversation_id: "wrk-1",
          role: "worker",
          phase: "KILLED",
          wake_mode: "working",
          killed: true,
        },
      },
    };

    // Closing [done] from coordinator without @ mentions -> live: false even though monitor is waiting and coordinator has wake_mode: "working"
    writeSwarmFixture(dataDir, rootId, {
      membersJson,
      boardLines: [
        JSON.stringify({ seq: 1, agent: "coordinator", text: "@worker build feature" }),
        JSON.stringify({ seq: 2, agent: "worker", text: "@coordinator [done] finished" }),
        JSON.stringify({ seq: 3, agent: "coordinator", text: "[done] All tasks complete and verified." }),
      ],
    });
    expect(readAntigravitySwarm(dataDir, rootId).swarm?.live).toBe(false);

    // If a worker is STILL actively working after coordinator [done], live stays true
    const activeWorkerMembers = {
      ...membersJson,
      members: {
        ...membersJson.members,
        worker: {
          conversation_id: "wrk-1",
          role: "worker",
          phase: "RUNNING",
          wake_mode: "working",
          killed: false,
        },
      },
    };
    writeSwarmFixture(dataDir, rootId, { membersJson: activeWorkerMembers });
    expect(readAntigravitySwarm(dataDir, rootId).swarm?.live).toBe(true);

    // Next round started by coordinator after previous [done] -> live: true even while worker is waiting
    const waitingWorkerMembers = {
      ...membersJson,
      members: {
        ...membersJson.members,
        worker: {
          conversation_id: "wrk-1",
          role: "worker",
          phase: "RUNNING",
          wake_mode: "mentions",
          killed: false,
        },
      },
    };
    writeSwarmFixture(dataDir, rootId, {
      membersJson: waitingWorkerMembers,
      boardLines: [
        JSON.stringify({ seq: 1, agent: "coordinator", text: "[done] Round 1 complete." }),
        JSON.stringify({ seq: 2, agent: "coordinator", text: "@worker Start Round 2." }),
      ],
    });
    expect(readAntigravitySwarm(dataDir, rootId).swarm?.live).toBe(true);
  });

  it("enforces strict screenshotPath security confinement", () => {
    const dataDir = makeTempDir();
    const rootId = "coord-sec";
    const memberId = "member-sec";
    const strangerId = "stranger-session";

    const coordBrain = join(dataDir, "brain", rootId);
    const memberBrain = join(dataDir, "brain", memberId);
    const strangerBrain = join(dataDir, "brain", strangerId);
    const outsideDir = makeTempDir("ls-outside-");
    mkdirSync(coordBrain, { recursive: true });
    mkdirSync(memberBrain, { recursive: true });
    mkdirSync(strangerBrain, { recursive: true });

    const validMemberPng = join(memberBrain, "valid.png");
    const validCoordWebp = join(coordBrain, "nested", "shot.webp");
    const unlistedPng = join(memberBrain, "unlisted.png");
    const badExtTxt = join(memberBrain, "secret.txt");
    const badExtSvg = join(memberBrain, "vector.svg");
    const strangerPng = join(strangerBrain, "private.png");
    const outsidePng = join(outsideDir, "outside.png");
    const symlinkEscapePng = join(memberBrain, "escape-link.png");
    const traversalPath = join(memberBrain, "..", strangerId, "private.png");
    const hugePng = join(memberBrain, "huge.png");

    mkdirSync(join(coordBrain, "nested"), { recursive: true });
    writeFileSync(validMemberPng, TINY_PNG);
    writeFileSync(validCoordWebp, Buffer.from("RIFF....WEBP"));
    writeFileSync(unlistedPng, TINY_PNG);
    writeFileSync(badExtTxt, "not an image");
    writeFileSync(badExtSvg, "<svg></svg>");
    writeFileSync(strangerPng, TINY_PNG);
    writeFileSync(outsidePng, TINY_PNG);
    symlinkSync(outsidePng, symlinkEscapePng);
    writeFileSync(hugePng, Buffer.alloc(MAX_SWARM_SCREENSHOT_BYTES + 1, 0x41));

    writeSwarmFixture(dataDir, rootId, {
      membersJson: {
        title: "Security Test",
        members: {
          coordinator: { conversation_id: rootId, role: "coordinator", phase: "RUNNING", wake_mode: "working", killed: false },
          verifier: { conversation_id: memberId, role: "worker", phase: "RUNNING", wake_mode: "mentions", killed: false },
        },
      },
      boardLines: [
        JSON.stringify({
          seq: 1,
          agent: "verifier",
          text: [
            `Screenshot: ${validMemberPng} | Valid member PNG`,
            `Screenshot: ${validCoordWebp} | Valid coordinator WebP`,
            `Screenshot: ${badExtTxt} | Disallowed txt`,
            `Screenshot: ${badExtSvg} | Disallowed svg`,
            `Screenshot: ${strangerPng} | Stranger session PNG`,
            `Screenshot: ${outsidePng} | Outside brain dir`,
            `Screenshot: ${symlinkEscapePng} | Symlink escaping brain`,
            `Screenshot: ${traversalPath} | Relative traversal`,
            `Screenshot: ${hugePng} | Over 4MB limit`,
          ].join("\n"),
        }),
      ],
    });

    // Valid member PNG and coordinator WebP succeed
    const okPng = readAntigravitySwarm(dataDir, rootId, { screenshotPath: validMemberPng });
    expect(okPng.screenshot?.mimeType).toBe("image/png");
    expect(okPng.screenshot?.dataUrl).toBe(`data:image/png;base64,${TINY_PNG.toString("base64")}`);

    const okWebp = readAntigravitySwarm(dataDir, rootId, { screenshotPath: validCoordWebp });
    expect(okWebp.screenshot?.mimeType).toBe("image/webp");
    expect(okWebp.screenshot?.dataUrl.startsWith("data:image/webp;base64,")).toBe(true);

    // Every disallowed / escaping / unlisted / oversized path is rejected safely
    for (const blocked of [
      unlistedPng,
      badExtTxt,
      badExtSvg,
      strangerPng,
      outsidePng,
      symlinkEscapePng,
      traversalPath,
      hugePng,
      `${validMemberPng}\0.png`,
      "",
    ]) {
      expect(readAntigravitySwarm(dataDir, rootId, { screenshotPath: blocked }).screenshot).toBeUndefined();
    }
  });
});

describe("AntigravityDriver.readSwarm & Host RPC sessions.swarm integration", () => {
  it("falls back to ~/.gemini/antigravity-cli when desktop dataDir has no swarm for nativeId", () => {
    const home = makeTempDir("ls-ag-fallback-");
    const desktopDir = join(home, ".gemini", "antigravity");
    const agyDir = join(home, ".gemini", "antigravity-cli");
    mkdirSync(join(desktopDir, "brain"), { recursive: true });
    writeSwarmFixture(agyDir, "cli-swarm-1", {
      membersJson: {
        title: "AGY CLI Swarm",
        members: {
          coordinator: { conversation_id: "cli-swarm-1", role: "coordinator", phase: "RUNNING", wake_mode: "working", killed: false },
        },
      },
      boardLines: [JSON.stringify({ seq: 1, agent: "coordinator", text: "Started via agy" })],
    });

    const driver = new AntigravityDriver({
      hostVersion: "test",
      env: { PATH: "", HOME: home, ANTIGRAVITY_APP_DATA_DIR: desktopDir },
    });
    drivers.push(driver);

    const result = driver.readSwarm("cli-swarm-1", {});
    expect(result.swarm?.title).toBe("AGY CLI Swarm");
    expect(result.swarm?.head).toBe(1);
  });

  it("extracts live currentActivity from running desktopWatchers openCalls", () => {
    const home = makeTempDir("ls-ag-watcher-");
    const desktopDir = join(home, ".gemini", "antigravity");
    const rootId = "coord-live-1";
    const childId = "worker-live-1";
    writeSwarmFixture(desktopDir, rootId, {
      membersJson: {
        title: "Live Watcher Swarm",
        members: {
          coordinator: { conversation_id: rootId, role: "coordinator", phase: "RUNNING", wake_mode: "working", killed: false },
          builder: { conversation_id: childId, role: "worker", phase: "RUNNING", wake_mode: "working", killed: false },
        },
      },
      boardLines: [JSON.stringify({ seq: 1, agent: "coordinator", text: "@builder go" })],
    });

    const driver = new AntigravityDriver({
      hostVersion: "test",
      env: { PATH: "", HOME: home, ANTIGRAVITY_APP_DATA_DIR: desktopDir },
    });
    drivers.push(driver);

    const watchers = (driver as unknown as { desktopWatchers: Map<string, unknown> }).desktopWatchers;
    watchers.set(rootId, {
      running: true,
      tail: {
        state: {
          goal: null,
          openCalls: {
            stepIndex: 3,
            consumed: 0,
            calls: [{ name: "update_focus", args: { focus: "Coordinating backend rollout" } }],
          },
        },
      },
      children: new Map([
        [
          childId,
          {
            id: childId,
            running: true,
            tail: {
              state: {
                goal: null,
                openCalls: {
                  stepIndex: 5,
                  consumed: 0,
                  calls: [{ name: "run_command", args: { toolSummary: "Unit test execution", CommandLine: "pnpm test" } }],
                },
              },
            },
          },
        ],
      ]),
    });

    const res = driver.readSwarm(rootId, {});
    expect(res.swarm?.members.find((m) => m.name === "coordinator")?.currentActivity).toBe("Coordinating backend rollout");
    expect(res.swarm?.members.find((m) => m.name === "builder")?.currentActivity).toBe("Unit test execution");
    watchers.clear();
  });

  it("serves sessions.swarm over HostRpcServer with hub subagent enrichment and returns null for non-swarm drivers", async () => {
    const root = makeTempDir("ls-swarm-rpc-");
    const dataDir = join(root, ".gemini", "antigravity");
    const rootId = "11111111-1111-4111-8111-111111111111";
    const workerId = "22222222-2222-4222-8222-222222222222";
    const logsDir = join(dataDir, "brain", rootId, ".system_generated", "logs");
    const workerBrain = join(dataDir, "brain", workerId);
    mkdirSync(logsDir, { recursive: true });
    mkdirSync(workerBrain, { recursive: true });
    mkdirSync(join(dataDir, "daemon"), { recursive: true });

    const shotPath = join(workerBrain, "rpc-check.png");
    writeFileSync(shotPath, TINY_PNG);

    // Minimal conversation_summaries.db so AntigravityDriver discovers the desktop session cleanly
    const db = new DatabaseSync(join(dataDir, "conversation_summaries.db"));
    db.exec(
      `CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, last_modified_time TEXT, workspace_uris TEXT, status TEXT, parent_conversation_id TEXT, killed INTEGER, agent_name TEXT, nesting_depth INTEGER, source TEXT, app_data_dir TEXT)`,
    );
    db.prepare(
      `INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      rootId,
      "Swarm Coordinator",
      "2026-12-24 21:00:00+00:00",
      JSON.stringify([`file://${root}`]),
      "CASCADE_RUN_STATUS_IDLE",
      "",
      0,
      "",
      0,
      "",
      "antigravity",
    );
    db.close();

    writeFileSync(
      join(logsDir, "transcript.jsonl"),
      `${JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>\nRun swarm\n</USER_REQUEST>" })}\n`,
    );

    const longPost = `@coordinator [done] Completed RPC check.\n${"x".repeat(MAX_SWARM_POST_CHARS + 50)}\nScreenshot: ${shotPath} | RPC check screenshot`;
    writeSwarmFixture(dataDir, rootId, {
      swarmJson: { version: 1, backend: "local", swarm_id: rootId, created_at: "2026-12-24T20:00:00Z" },
      planJson: {
        goal: { title: "Swarm RPC E2E" },
        tasks: { backend: "Implement RPC" },
      },
      membersJson: {
        title: "RPC Swarm",
        members: {
          coordinator: { conversation_id: rootId, role: "coordinator", phase: "RUNNING", wake_mode: "working", killed: false },
          backend: { conversation_id: workerId, role: "worker", phase: "RUNNING", wake_mode: "mentions", killed: false, model: "gemini-4-neon-xhigh" },
        },
      },
      boardLines: [
        JSON.stringify({ seq: 1, agent: "coordinator", text: "@backend Please implement RPC", kind: "brief" }),
        JSON.stringify({ seq: 2, agent: "backend", text: longPost, time: "2026-12-24 20:10:00" }),
      ],
    });

    const agDriver = new AntigravityDriver({
      hostVersion: "test",
      env: { PATH: "", HOME: root, ANTIGRAVITY_APP_DATA_DIR: dataDir },
    });

    // A second driver without readSwarm (e.g. mock codex) to verify graceful { swarm: null }
    const plainDriver: AgentDriver = {
      id: "plain",
      label: "Plain",
      tier: "remote",
      behavior: { desktop: "remote", history: "none", turnCompletion: "rpc", busyInput: "none", fork: "none", detach: "local-only" },
      capabilities: { interrupt: false, steer: false, permissions: false, images: false, fork: false, models: false, modes: false },
      start: async () => ({ installed: true, version: "1.0" }),
      stop: async () => {},
      status: () => ({ installed: true, version: "1.0" }),
      listSessions: async () => [{ nativeId: "plain-1", cwd: root, title: "Plain", createdAt: 1, updatedAt: 1 }],
      createSession: async () => ({ nativeId: "plain-1", cwd: root, createdAt: 1, updatedAt: 1 }),
      attach: async () => [],
      detach: async () => {},
      prompt: async () => "started",
      cancel: async () => {},
      respondPermission: async () => {},
    };

    const host = await startHost({
      home: join(root, "host"),
      version: "test",
      env: { PATH: "", HOME: root, ANTIGRAVITY_APP_DATA_DIR: dataDir },
      drivers: () => [agDriver, plainDriver],
      discoveryIntervalMs: 0,
      log: () => {},
    });
    const client = await connectHost(host.paths.hostSocket);
    try {
      const agSessionId = `antigravity:${rootId}`;
      // Simulate a live spawned subagent + in-progress tool under it in the host hub
      host.hub.driverHost.update("antigravity", rootId, {
        sessionUpdate: "tool_call",
        toolCallId: "spawn-backend-tc",
        title: "backend",
        name: "swarm",
        kind: "other",
        status: "in_progress",
        detail: { type: "subagent", action: "spawn", name: "backend", agentType: "swarm", nativeSessionId: workerId },
      });
      host.hub.driverHost.update("antigravity", rootId, {
        sessionUpdate: "tool_call",
        toolCallId: "backend/tool-1",
        parentToolCallId: "spawn-backend-tc",
        title: "Editing server.ts",
        name: "edit_file",
        kind: "edit",
        status: "in_progress",
      });

      const full = await client.call("sessions.swarm", { sessionId: agSessionId });
      expect(full.swarm?.title).toBe("RPC Swarm");
      expect(full.swarm?.head).toBe(2);
      expect(full.swarm?.live).toBe(true);
      expect(full.swarm?.posts).toHaveLength(2);
      expect(full.swarm?.posts[1]!.truncated).toBe(true);
      expect(full.swarm?.posts[1]!.screenshots).toHaveLength(1);

      const backendMember = full.swarm?.members.find((m) => m.name === "backend");
      expect(backendMember?.state).toBe("working");
      expect(backendMember?.toolCallId).toBe("spawn-backend-tc");
      expect(backendMember?.currentActivity).toBe("Editing server.ts");

      // Incremental + full post + valid screenshot over RPC
      const detail = await client.call("sessions.swarm", {
        sessionId: agSessionId,
        afterSeq: 2,
        postSeq: 2,
        screenshotPath: shotPath,
      });
      expect(detail.swarm?.posts).toEqual([]);
      expect(detail.swarm?.sinceSeq).toBe(2);
      expect(detail.post?.seq).toBe(2);
      expect(detail.post?.truncated).toBeUndefined();
      expect(detail.post?.text).toBe(longPost);
      expect(detail.screenshot?.mimeType).toBe("image/png");
      expect(detail.screenshot?.dataUrl).toBe(`data:image/png;base64,${TINY_PNG.toString("base64")}`);

      // Disallowed screenshot over RPC returns screenshot: undefined without error
      const rejected = await client.call("sessions.swarm", {
        sessionId: agSessionId,
        screenshotPath: "/etc/passwd",
      });
      expect(rejected.screenshot).toBeUndefined();

      // Driver without readSwarm returns { swarm: null }
      const plainRes = await client.call("sessions.swarm", { sessionId: "plain:plain-1" });
      expect(plainRes).toEqual({ swarm: null });
    } finally {
      client.close();
      await host.stop();
    }
  });
});
