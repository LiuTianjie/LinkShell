import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  assertByteLengthWithin,
  isPrivateBoundaryError,
  parseWithBoundary,
  PrivateBoundaryError,
  PrivateCircuitBreaker,
} from "../private-boundary.js";

// The Codex desktop app and its IDE extension keep the threads they run in
// app-servers of their own, which take no other clients. What they do share
// is a message bus between their windows, on a socket in Codex's home: a
// window that doesn't run a thread asks the one that does to act on it
// ("thread-follower-…" requests). That is the only way to stop a turn the
// desktop app is running, or to put a message into it, without stopping the
// app.
//
// The bus is the app's own, not a published interface: each method carries a
// version the receiver checks, and a request it doesn't recognise is refused.
// So everything here is one question with a yes or a no; a no is reported as
// "can't be done from here", never retried in another shape.

const INTEGRATION_NAME = "codex-desktop-ipc";

/** Hard ceiling for any single length-prefixed IPC frame before buffering. */
export const MAX_IPC_FRAME_BYTES = 4 * 1024 * 1024;

/** Where the desktop app's bus listens (the first Codex window to start serves it). */
export function desktopBusSocket(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.CODEX_HOME || join(homedir(), ".codex"), "ipc", "ipc.sock");
}

/** The versions of the requests the installed apps accept. */
const VERSIONS = {
  owner: 1,
  start: 2,
  steer: 1,
  settings: 2,
  /** With the turn it is meant for, or (older) without. */
  interrupt: { withTurn: 4, anyTurn: 3 },
};

/**
 * The window that runs a thread says so at once. A thread no window runs is
 * only reported after the bus has waited ten seconds for every client that
 * doesn't answer it, which is too long to keep a phone waiting for a no.
 */
const OWNER_TIMEOUT_MS = 3000;

type Frame = Record<string, unknown>;

const ipcIdSchema = z.union([z.string().min(1), z.number().finite()]);

const ipcBaseFrameSchema = z.looseObject({
  type: z.string().min(1),
});

const ipcResponseFrameSchema = z.looseObject({
  type: z.literal("response"),
  requestId: ipcIdSchema,
  resultType: z.enum(["success", "error"]),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
  handledByClientId: z.string().nullish(),
});

const ipcDiscoveryRequestSchema = z.looseObject({
  type: z.literal("client-discovery-request"),
  requestId: ipcIdSchema,
});

const ipcInboundRequestSchema = z.looseObject({
  type: z.literal("request"),
  requestId: ipcIdSchema,
});

const initializeResultSchema = z.looseObject({
  clientId: z.union([z.string(), z.number()]).nullish(),
});

const ownerDiscoveryResponseSchema = z.looseObject({
  handledByClientId: z.string().nullish(),
  result: z.unknown().optional(),
});

let ipcLogger: ((message: string) => void) | undefined;

/** Optional logger hook for structured degradation logs from the desktop IPC boundary. */
export function setDesktopIpcLogger(log: ((message: string) => void) | undefined): void {
  ipcLogger = log;
}

/** Circuit breaker isolating Codex desktop IPC schema/framing drift from core host loops. */
export const desktopIpcBreaker = new PrivateCircuitBreaker({
  name: INTEGRATION_NAME,
  failureThreshold: 3,
  cooldownMs: 60_000,
  onDegrade: (event) => {
    ipcLogger?.(
      `[${event.integration}] degraded for ${Math.round(event.cooldownMs / 1000)}s after ${event.failures} boundary failures (${event.code ?? "error"}): ${event.reason}`,
    );
  },
  onRecover: (name) => {
    ipcLogger?.(`[${name}] recovered`);
  },
});

export function resetDesktopIpcBreaker(): void {
  desktopIpcBreaker.reset();
}

/**
 * The window that runs the thread was asked and didn't say how it went: the
 * app gives its own windows five seconds to answer each other, and starting a
 * turn can take it longer than that. What was asked for usually still happens.
 */
export class DesktopUnconfirmed extends Error {}

function frame(message: Frame): Buffer {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  assertByteLengthWithin(body.length, MAX_IPC_FRAME_BYTES, INTEGRATION_NAME, "outgoing IPC frame");
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length, 0);
  return Buffer.concat([head, body]);
}

function isDriftFailure(error: unknown): boolean {
  return isPrivateBoundaryError(error, "payload_too_large") || isPrivateBoundaryError(error, "schema_drift");
}

/**
 * One request to the window that runs `threadId`: found first, then asked.
 * Rejects when the app isn't there, no window runs the thread, or the window
 * refuses.
 */
async function askOwner(socketPath: string, threadId: string, method: string, params: Frame, version: number, timeoutMs: number): Promise<unknown> {
  if (!existsSync(socketPath)) throw new Error("the Codex desktop app isn't running");
  return desktopIpcBreaker.guard(
    async () => {
      const socket = connect(socketPath);
      try {
        await new Promise<void>((resolve, reject) => {
          socket.once("connect", resolve);
          socket.once("error", reject);
        });
        const bus = busClient(socket);
        const registered = await bus.request("initialize", { clientType: "linkshell" }, 0, OWNER_TIMEOUT_MS);
        const initResult =
          registered.result == null
            ? {}
            : parseWithBoundary(initializeResultSchema, registered.result, INTEGRATION_NAME, "initialize.result");
        bus.clientId = String(initResult.clientId ?? "");
        const found = await bus.request("thread-owner-discovery", { hostId: "local", conversationId: threadId }, VERSIONS.owner, OWNER_TIMEOUT_MS).catch((error: Error) => {
          if (isPrivateBoundaryError(error)) throw error;
          throw new Error(`no window of the Codex desktop app runs this thread (${error.message})`);
        });
        const validatedDiscovery = parseWithBoundary(
          ownerDiscoveryResponseSchema,
          found,
          INTEGRATION_NAME,
          "thread-owner-discovery",
        );
        const owner = validatedDiscovery.handledByClientId?.trim() || undefined;
        const answered = await bus.request(method, params, version, timeoutMs, owner).catch((error: Error) => {
          if (isPrivateBoundaryError(error)) throw error;
          throw /timeout$/.test(error.message) ? new DesktopUnconfirmed(error.message) : error;
        });
        return answered.result;
      } finally {
        socket.destroy();
      }
    },
    {
      // Only protocol drift / oversized framing trips the circuit; ordinary app-not-running or timeout stays transient.
      shouldTrip: isDriftFailure,
    },
  );
}

/**
 * Asks the window that runs `threadId` to stop its turn, as its own Stop
 * button does. Resolves when that window says it has.
 */
export async function interruptThroughDesktop(socketPath: string, threadId: string, turnId: string | undefined): Promise<void> {
  await askOwner(
    socketPath,
    threadId,
    "thread-follower-interrupt-turn",
    { conversationId: threadId, mode: "user-stop", ...(turnId ? { expectedTurnId: turnId } : {}) },
    turnId ? VERSIONS.interrupt.withTurn : VERSIONS.interrupt.anyTurn,
    12_000,
  );
}

export interface DesktopMessage {
  /** Codex's own input items (text, images). */
  input: unknown[];
  text: string;
  clientMessageId: string;
  cwd?: string;
  turnParams?: Record<string, unknown>;
}

/**
 * Puts a message into the turn the window that runs `threadId` is running, as
 * its own "Steer" does for a message waiting in its queue.
 */
export async function steerThroughDesktop(socketPath: string, threadId: string, message: DesktopMessage): Promise<void> {
  await askOwner(
    socketPath,
    threadId,
    "thread-follower-steer-turn",
    {
      conversationId: threadId,
      clientUserMessageId: message.clientMessageId,
      input: message.input,
      attachments: [],
      // What the window puts back in its composer if the turn ends before the
      // message is taken: the app builds one for every message it steers, and
      // reads the fields below from it without checking that it is there.
      restoreMessage: {
        id: message.clientMessageId,
        text: message.text,
        context: { prompt: message.text, addedFiles: [], fileAttachments: [], ideContext: null, imageAttachments: [], commentAttachments: [] },
        cwd: message.cwd ?? null,
        createdAt: Date.now(),
      },
    },
    VERSIONS.steer,
    20_000,
  );
}

/** Starts a turn with a message in the window that runs `threadId`, as typing it there does. */
export async function startThroughDesktop(socketPath: string, threadId: string, message: DesktopMessage): Promise<void> {
  await askOwner(
    socketPath,
    threadId,
    "thread-follower-start-turn",
    {
      conversationId: threadId,
      turnStart: { request: { threadId, input: message.input, clientUserMessageId: message.clientMessageId, ...message.turnParams }, context: {} },
    },
    VERSIONS.start,
    30_000,
  );
}

/** Updates model, reasoning effort or permission settings in the window that runs `threadId`. */
export async function updateSettingsThroughDesktop(
  socketPath: string,
  threadId: string,
  threadSettings: Record<string, unknown>,
  activeTurnId: string | null = null,
): Promise<void> {
  await askOwner(
    socketPath,
    threadId,
    "thread-follower-update-thread-settings",
    {
      conversationId: threadId,
      threadSettings,
      activeTurnId,
    },
    VERSIONS.settings,
    10_000,
  );
}

/** One connection to the bus: length-prefixed JSON, requests answered by `requestId`. */
function busClient(socket: Socket) {
  const pending = new Map<string, { resolve: (response: Frame) => void; reject: (error: Error) => void }>();
  let buffered = Buffer.alloc(0);
  const failAll = (error: Error) => {
    for (const waiting of pending.values()) waiting.reject(error);
    pending.clear();
  };
  const abortBoundary = (error: Error) => {
    buffered = Buffer.alloc(0);
    failAll(error);
    socket.destroy();
  };
  socket.on("data", (chunk: Buffer) => {
    // Reject oversized frame declarations BEFORE buffering the payload into memory.
    if (buffered.length < 4 && buffered.length + chunk.length >= 4) {
      const header = Buffer.alloc(4);
      buffered.copy(header, 0, 0, buffered.length);
      chunk.copy(header, buffered.length, 0, 4 - buffered.length);
      const declared = header.readUInt32LE(0);
      if (declared > MAX_IPC_FRAME_BYTES) {
        abortBoundary(
          new PrivateBoundaryError(
            "payload_too_large",
            INTEGRATION_NAME,
            `[${INTEGRATION_NAME}] incoming IPC frame exceeded ${MAX_IPC_FRAME_BYTES} bytes (declared ${declared})`,
            `declared=${declared} maxBytes=${MAX_IPC_FRAME_BYTES}`,
          ),
        );
        return;
      }
    }
    if (buffered.length + chunk.length > MAX_IPC_FRAME_BYTES + 4) {
      // Peek the current frame length if present; reject if a single frame or backlog overflows the hard cap.
      const declared = buffered.length >= 4 ? buffered.readUInt32LE(0) : buffered.length + chunk.length;
      if (declared > MAX_IPC_FRAME_BYTES || buffered.length + chunk.length > MAX_IPC_FRAME_BYTES * 2) {
        abortBoundary(
          new PrivateBoundaryError(
            "payload_too_large",
            INTEGRATION_NAME,
            `[${INTEGRATION_NAME}] incoming IPC buffer exceeded ${MAX_IPC_FRAME_BYTES} bytes`,
            `declared=${declared} buffered=${buffered.length + chunk.length}`,
          ),
        );
        return;
      }
    }
    buffered = Buffer.concat([buffered, chunk]);
    while (buffered.length >= 4) {
      const length = buffered.readUInt32LE(0);
      if (length > MAX_IPC_FRAME_BYTES) {
        abortBoundary(
          new PrivateBoundaryError(
            "payload_too_large",
            INTEGRATION_NAME,
            `[${INTEGRATION_NAME}] incoming IPC frame exceeded ${MAX_IPC_FRAME_BYTES} bytes (declared ${length})`,
            `declared=${length} maxBytes=${MAX_IPC_FRAME_BYTES}`,
          ),
        );
        return;
      }
      if (buffered.length < 4 + length) return;
      let rawMessage: unknown;
      try {
        rawMessage = JSON.parse(buffered.subarray(4, 4 + length).toString("utf8"));
      } catch {
        abortBoundary(
          new PrivateBoundaryError(
            "schema_drift",
            INTEGRATION_NAME,
            "the Codex desktop app sent something unreadable",
            "invalid JSON frame",
          ),
        );
        return;
      }
      buffered = buffered.subarray(4 + length);
      let base: { type: string };
      try {
        base = parseWithBoundary(ipcBaseFrameSchema, rawMessage, INTEGRATION_NAME, "IPC frame");
      } catch (error) {
        abortBoundary(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      if (base.type === "response") {
        let response: z.infer<typeof ipcResponseFrameSchema>;
        try {
          response = parseWithBoundary(ipcResponseFrameSchema, rawMessage, INTEGRATION_NAME, "IPC response frame");
        } catch (error) {
          abortBoundary(error instanceof Error ? error : new Error(String(error)));
          return;
        }
        const waiting = pending.get(String(response.requestId));
        if (!waiting) continue;
        pending.delete(String(response.requestId));
        if (response.resultType === "success") waiting.resolve(response);
        else waiting.reject(new Error(String(response.error ?? "refused")));
      } else if (base.type === "client-discovery-request") {
        let discovery: z.infer<typeof ipcDiscoveryRequestSchema>;
        try {
          discovery = parseWithBoundary(ipcDiscoveryRequestSchema, rawMessage, INTEGRATION_NAME, "client-discovery-request");
        } catch (error) {
          abortBoundary(error instanceof Error ? error : new Error(String(error)));
          return;
        }
        // The bus asks every client whether it runs the thread a request is about. Left
        // unanswered, the asker waits ten seconds for this client; it never does.
        socket.write(frame({ type: "client-discovery-response", requestId: discovery.requestId, response: { canHandle: false } }));
      } else if (base.type === "request") {
        let inbound: z.infer<typeof ipcInboundRequestSchema>;
        try {
          inbound = parseWithBoundary(ipcInboundRequestSchema, rawMessage, INTEGRATION_NAME, "IPC request frame");
        } catch (error) {
          abortBoundary(error instanceof Error ? error : new Error(String(error)));
          return;
        }
        socket.write(frame({ type: "response", requestId: inbound.requestId, resultType: "error", error: "no-handler-for-request" }));
      }
    }
  });
  socket.on("close", () => failAll(new Error("the Codex desktop app closed the connection")));
  socket.on("error", () => {});
  const client = {
    clientId: "initializing-client",
    request(method: string, params: Frame, version: number, timeoutMs: number, targetClientId?: string): Promise<Frame> {
      const requestId = randomUUID();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(requestId);
          reject(new Error("timeout"));
        }, timeoutMs);
        pending.set(requestId, {
          resolve: (response) => {
            clearTimeout(timer);
            resolve(response);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        });
        socket.write(
          frame({ type: "request", requestId, sourceClientId: client.clientId, version, method, params, timeoutMs, ...(targetClientId ? { targetClientId } : {}) }),
        );
      });
    },
  };
  return client;
}
