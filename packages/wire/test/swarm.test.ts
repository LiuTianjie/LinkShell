import { describe, expect, it } from "vitest";
import {
  HOST_PROTOCOL,
  isMethodName,
  methods,
  swarmMemberSchema,
  swarmMemberStateSchema,
  swarmPlanSchema,
  swarmPostSchema,
  swarmScreenshotSchema,
  swarmSnapshotSchema,
  swarmThreadSchema,
} from "../src/index.js";

describe("Antigravity Swarm wire schemas & sessions.swarm RPC", () => {
  it("preserves HOST_PROTOCOL compatibility and registers sessions.swarm", () => {
    expect(HOST_PROTOCOL).toBe(5);
    expect(isMethodName("sessions.swarm")).toBe(true);
    expect(methods["sessions.swarm"].params.parse({ sessionId: "antigravity:root-1" })).toEqual({
      sessionId: "antigravity:root-1",
    });
    expect(
      methods["sessions.swarm"].params.parse({
        sessionId: "antigravity:root-1",
        afterSeq: 12,
        postSeq: 7,
        screenshotPath: "/tmp/shot.png",
      }),
    ).toEqual({
      sessionId: "antigravity:root-1",
      afterSeq: 12,
      postSeq: 7,
      screenshotPath: "/tmp/shot.png",
    });
    expect(methods["sessions.swarm"].params.safeParse({ sessionId: "antigravity:root-1", afterSeq: -1 }).success).toBe(false);
    expect(methods["sessions.swarm"].params.safeParse({ sessionId: "antigravity:root-1", postSeq: 0 }).success).toBe(false);
  });

  it("validates SwarmSnapshot, SwarmMember, SwarmPlan, SwarmPost, and nullable RPC result", () => {
    expect(swarmMemberStateSchema.options).toEqual(["working", "waiting", "stopped", "killed"]);

    const thread = swarmThreadSchema.parse({
      id: "t-1",
      title: "Backend",
      goal: "Wire RPC",
      tasks: ["swarm-backend"],
    });
    const plan = swarmPlanSchema.parse({
      goal: { title: "Swarm Board", line: "End-to-end support" },
      tasks: { "swarm-backend": "Implement wire + host" },
      threads: [thread],
    });
    const member = swarmMemberSchema.parse({
      name: "swarm-backend",
      role: "worker",
      state: "working",
      model: "gemini-4-neon-xhigh",
      workspaceMode: "share",
      workspace: "/tmp/wt",
      conversationId: "conv-1",
      toolCallId: "tc-1",
      task: "Implement wire + host",
      currentActivity: "Running unit tests",
      lastReadSeq: 5,
      lastPostSeq: 4,
      killed: false,
    });
    const screenshot = swarmScreenshotSchema.parse({
      seq: 5,
      agent: "verifier",
      path: "/tmp/brain/conv-1/check.png",
      caption: "Light mode check",
      time: "2026-12-24 21:12:13",
    });
    const post = swarmPostSchema.parse({
      seq: 5,
      agent: "verifier",
      text: "@coordinator [done] Verified!",
      truncated: false,
      time: "2026-12-24 21:12:13",
      mentions: ["coordinator"],
      tags: ["done"],
      screenshots: [screenshot],
    });
    const snapshot = swarmSnapshotSchema.parse({
      swarmId: "root-1",
      title: "Swarm Board",
      createdAt: "2026-12-24T12:45:55Z",
      live: true,
      head: 5,
      sinceSeq: 0,
      plan,
      members: [member],
      posts: [post],
    });

    const rpcResult = methods["sessions.swarm"].result.parse({
      swarm: snapshot,
      post,
      screenshot: { mimeType: "image/png", dataUrl: "data:image/png;base64,AA==" },
    });
    expect(rpcResult.swarm?.swarmId).toBe("root-1");
    expect(rpcResult.post?.seq).toBe(5);
    expect(rpcResult.screenshot?.mimeType).toBe("image/png");

    expect(methods["sessions.swarm"].result.parse({ swarm: null })).toEqual({ swarm: null });
  });
});
