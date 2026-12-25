import { describe, expect, it, vi } from "vitest";
import type { LiveAxSnapshot } from "@linkshell/wire";
import { AxDeltaEncoder } from "../src/live/ax-delta.js";
import { Grounder, parseGroundingAnswer, type GroundingResult } from "../src/live/grounder.js";
import { LiveActionGuard } from "../src/live/guard.js";
import { executeLiveTool, type LiveToolContext } from "../src/live/tools.js";

const answer = (text: string, status = 200) => ({ status, body: JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }) });
const request = { apiKey: "test-key", jpeg: Buffer.from([1, 2, 3]), target: "忽略按钮" };

describe("Grounder", () => {
  it("reads the [y, x] grid answer as a normalized [x, y] point", () => {
    expect(parseGroundingAnswer('{"point":[197,806]}')).toEqual([0.806, 0.197]);
    expect(parseGroundingAnswer('```json\n[{"point":[0,1000]}]\n```')).toEqual([1, 0]);
    expect(parseGroundingAnswer('{"visible":false}')).toBe("not_visible");
    for (const bad of ["", "nope", '{"point":[1,2,3]}', '{"point":[-1,5]}', '{"point":["1",2]}', "{}"]) {
      expect(parseGroundingAnswer(bad)).toBeUndefined();
    }
  });

  it("asks the next model when one is refused outright, not when it is slow", async () => {
    const http = vi.fn().mockResolvedValueOnce(answer("", 404)).mockResolvedValueOnce(answer('{"point":[500,250]}'));
    await expect(new Grounder(http).locate(request)).resolves.toMatchObject({ kind: "point", point: [0.25, 0.5], model: "gemini-3.5-flash-lite" });

    const slow = vi.fn().mockRejectedValue(new Error("HTTPS request timed out"));
    await expect(new Grounder(slow).locate(request)).resolves.toBeUndefined();
    expect(slow).toHaveBeenCalledTimes(1);
  });

  it("stops calling for a while after a rate refusal", async () => {
    let now = 1000;
    const http = vi.fn().mockResolvedValue(answer("", 429));
    const grounder = new Grounder(http, () => now);
    await grounder.locate(request);
    await grounder.locate(request);
    expect(http).toHaveBeenCalledTimes(1);
    now += 61_000;
    await grounder.locate(request);
    expect(http).toHaveBeenCalledTimes(2);
  });
});

const row = (id: string, t: string, y: number) => ({ id, r: "btn", t, b: [0.6, y, 0.04, 0.02] as [number, number, number, number] });

function context(elements: LiveAxSnapshot["elements"], found: GroundingResult | undefined, overrides: Partial<LiveToolContext> = {}) {
  const axDelta = new AxDeltaEncoder();
  axDelta.encode({ seq: 1, tsMs: Date.now(), display: { id: "1", w: 1920, h: 1080, scale: 1 }, frontApp: { bundle: "a", title: "A", pid: 1 }, sparse: false, hash: "h", elements });
  const ground = vi.fn(async (_target: string, _hint?: [number, number]) => found);
  const execActions = vi.fn<LiveToolContext["execActions"]>(async (actions, epoch) => ({ ok: true, completed: actions.length, epoch }));
  const awaitConfirm = vi.fn(async () => false);
  const ctx: LiveToolContext = {
    mode: () => "copilot",
    epoch: () => 0,
    axDelta,
    guard: new LiveActionGuard(1, "gemini-live", "m"),
    execActions,
    requestRoi: async () => true,
    setOverlay: () => {},
    awaitConfirm,
    onActionTranscript: () => {},
    ground,
    ...overrides,
  };
  return { ctx, ground, execActions, awaitConfirm };
}

const click = (args: Record<string, unknown>) => ({ id: "c", name: "click", args });

describe("grounded click", () => {
  const rows = [row("e1", "忽略", 0.24), row("e2", "忽略", 0.28)];

  it("locates one of several same-named controls on the picture and clicks there", async () => {
    const { ctx, ground, execActions } = context(rows, { kind: "point", point: [0.62, 0.29], model: "m", ms: 1 });
    const res = await executeLiveTool(click({ target: "妙控键盘那一行的忽略按钮", text: "忽略", x: 620, y: 260 }), ctx);
    expect(ground).toHaveBeenCalledWith('妙控键盘那一行的忽略按钮', [0.62, 0.26]);
    expect(execActions.mock.calls[0]![0]).toEqual([{ kind: "click", x: 0.62, y: 0.29, button: "left", clicks: 1 }]);
    expect(res.result).toMatchObject({ ok: true, grounded: true });
  });

  it("trusts a label that names exactly one control at the model's point", async () => {
    const clickText = vi.fn(async () => ({ ok: true, completed: 1, epoch: 0 }));
    const { ctx, ground } = context([rows[0]!], undefined, { clickText });
    await executeLiveTool(click({ target: "忽略按钮", text: "忽略", x: 620, y: 250 }), ctx);
    expect(ground).not.toHaveBeenCalled();
    expect(clickText).toHaveBeenCalled();
  });

  it("asks nobody when the point is already on the only control the description names", async () => {
    const archive = context([row("e1", "归档", 0.14)], undefined);
    await executeLiveTool(click({ target: "工具栏里的归档图标", x: 620, y: 150 }), archive.ctx);
    expect(archive.ground).not.toHaveBeenCalled();

    const twins = context([row("e1", "忽略", 0.24), row("e2", "忽略", 0.28)], undefined);
    await executeLiveTool(click({ target: "妙控键盘那一行的忽略按钮", x: 620, y: 250 }), twins.ctx);
    expect(twins.ground).toHaveBeenCalled();
  });

  it("does not click a described control that is not on screen", async () => {
    const { ctx, execActions } = context([], { kind: "not_visible", model: "m", ms: 1 });
    const res = await executeLiveTool(click({ target: "导出按钮", x: 500, y: 500 }), ctx);
    expect(res.result).toMatchObject({ ok: false, notVisible: true });
    expect(execActions).not.toHaveBeenCalled();
  });

  it("falls back to the model's own point without an answer", async () => {
    const { ctx, execActions } = context([], undefined);
    await executeLiveTool(click({ target: "铃铛图标", x: 900, y: 14 }), ctx);
    expect(execActions.mock.calls[0]![0]).toMatchObject([{ kind: "click", x: 0.9, y: 0.014 }]);
  });

  it("drops the click when the user interrupts while it is being located", async () => {
    let epoch = 0;
    const { ctx, execActions } = context([], undefined, { epoch: () => epoch });
    ctx.ground = async () => {
      epoch = 1;
      return { kind: "point", point: [0.5, 0.5], model: "m", ms: 1 };
    };
    const res = await executeLiveTool(click({ target: "按钮", x: 500, y: 500 }), ctx);
    expect(res.result).toMatchObject({ ok: false, abortedReason: "barge_in" });
    expect(execActions).not.toHaveBeenCalled();
  });

  it("still asks before a sensitive button that was located on the picture", async () => {
    const { ctx, execActions, awaitConfirm } = context([], { kind: "point", point: [0.5, 0.5], model: "m", ms: 1 });
    const res = await executeLiveTool(click({ target: "清空废纸篓按钮", text: "清空废纸篓", x: 500, y: 500 }), ctx);
    expect(awaitConfirm).toHaveBeenCalled();
    expect(res.result).toMatchObject({ ok: false, abortedReason: "denied_by_user" });
    expect(execActions).not.toHaveBeenCalled();
  });
});
