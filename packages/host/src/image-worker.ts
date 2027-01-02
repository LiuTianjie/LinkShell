import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";

/**
 * Image encoding off the host's main thread. Loading sharp is a synchronous dlopen of a large native library, and
 * on a first launch macOS can hold that dlopen for minutes while it registers the library's code signature; on the
 * main thread that froze the whole host (no RPC, heartbeats missed, phones disconnected). In a worker only the
 * image feature waits, and it gives up after its timeout while everything else keeps running.
 */
export type ImageJob =
  | { op: "preview"; input: Buffer; widths: readonly { width: number; quality: number }[]; maxBytes: number }
  | { op: "thumbnail"; path: string }
  | { op: "artwork"; input: Buffer };

export interface ImageResult {
  data: Buffer;
  width?: number;
  height?: number;
}

const WORKER_SOURCE = `
const { parentPort, workerData } = process.getBuiltinModule("node:worker_threads");
let sharpPromise;
const load = () => (sharpPromise ??= import(workerData.sharpUrl).then((m) => m.default));
parentPort.on("message", async ({ id, job }) => {
  try {
    const sharp = await load();
    let out;
    if (job.op === "preview") {
      const source = Buffer.from(job.input);
      for (const step of job.widths) {
        out = await sharp(source, { limitInputPixels: 16_000_000, animated: false })
          .rotate().resize({ width: step.width, height: step.width * 1.5, fit: "inside", withoutEnlargement: true })
          .webp({ quality: step.quality, effort: 2 }).toBuffer({ resolveWithObject: true });
        if (out.data.length <= job.maxBytes) break;
      }
      parentPort.postMessage({ id, data: out.data, width: out.info.width, height: out.info.height });
    } else if (job.op === "thumbnail") {
      const image = sharp(job.path, { limitInputPixels: 64_000_000, animated: false, failOn: "error" });
      const { format } = await image.metadata();
      if (!format || !["png", "jpeg", "webp", "gif", "heif"].includes(format)) throw new Error("unsupported");
      const data = await image.rotate().resize({ width: 2560, height: 2560, fit: "inside", withoutEnlargement: true })
        .webp({ quality: 88, effort: 2 }).timeout({ seconds: 10 }).toBuffer();
      parentPort.postMessage({ id, data });
    } else if (job.op === "artwork") {
      const data = await sharp(Buffer.from(job.input), { limitInputPixels: 768 * 768 })
        .trim().resize({ width: 720, height: 540, fit: "inside", withoutEnlargement: true }).webp({ quality: 90 }).toBuffer();
      parentPort.postMessage({ id, data });
    }
  } catch (error) {
    parentPort.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
  }
});
`;

const DEFAULT_TIMEOUT_MS = 30_000;
// The worker idles out so a host that rarely encodes images doesn't keep a thread (and libvips) resident.
const IDLE_EXIT_MS = 60_000;

class ImageWorkerPool {
  private worker?: Worker;
  private seq = 0;
  private readonly pending = new Map<number, { resolve: (r: ImageResult) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private idleTimer?: NodeJS.Timeout;

  run(job: ImageJob, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<ImageResult> {
    const worker = this.ensure();
    const id = ++this.seq;
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = undefined; }
    return new Promise<ImageResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("image encoding timed out"));
        // A worker stuck in dlopen can't be interrupted; replace it so the next job isn't queued behind it.
        if (this.worker === worker) this.discard();
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      // Referenced only while a job waits, so an idle worker never keeps a CLI process from exiting.
      worker.ref();
      worker.postMessage({ id, job });
    });
  }

  private ensure(): Worker {
    if (this.worker) return this.worker;
    // Resolved here: an eval'd worker would resolve "sharp" from the process's cwd, not from this package.
    const sharpUrl = pathToFileURL(createRequire(import.meta.url).resolve("sharp")).href;
    const worker = new Worker(WORKER_SOURCE, { eval: true, workerData: { sharpUrl } });
    worker.on("message", (message: { id: number; data?: Uint8Array; width?: number; height?: number; error?: string }) => {
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error !== undefined || !message.data) entry.reject(new Error(message.error ?? "image encoding failed"));
      else entry.resolve({ data: Buffer.from(message.data), width: message.width, height: message.height });
      if (this.pending.size === 0) worker.unref();
      this.scheduleIdleExit();
    });
    const fail = (error: Error) => {
      if (this.worker !== worker) return;
      this.worker = undefined;
      for (const [id, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(error);
        this.pending.delete(id);
      }
    };
    worker.on("error", fail);
    worker.on("exit", () => fail(new Error("image worker exited")));
    this.worker = worker;
    return worker;
  }

  private scheduleIdleExit(): void {
    if (this.pending.size > 0 || this.idleTimer) return;
    this.idleTimer = setTimeout(() => { this.idleTimer = undefined; if (this.pending.size === 0) this.discard(); }, IDLE_EXIT_MS);
    this.idleTimer.unref();
  }

  private discard(): void {
    const worker = this.worker;
    this.worker = undefined;
    void worker?.terminate().catch(() => {});
  }
}

const pool = new ImageWorkerPool();

export function encodeImage(job: ImageJob, timeoutMs?: number): Promise<ImageResult> {
  return pool.run(job, timeoutMs);
}
