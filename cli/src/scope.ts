/** Time limits and cancellation around single requests. */
import { CloudError, type Call } from "./types.ts";

/** The way forward was cancelled by the caller. */
export class Cancelled extends Error {
  override name = "Cancelled";
}

/**
 * Runs `work` with a signal that aborts after `ms` or with any of `parents`. It answers at once then, whether or not `work` heeds
 * the signal: the outcome of the request is `unknown`. If a parent has aborted before, `work` is never begun, and that is a clear no:
 * a request that was not sent changes nothing, now or later. Timers keep the process alive on purpose.
 */
export async function within<T>(ms: number, parents: readonly AbortSignal[], work: (call: Call) => Promise<T>): Promise<T> {
  if (parents.some((p) => p.aborted)) throw new CloudError("refused", "not-sent", "given up before it was asked");
  const own = new AbortController();
  let end!: (why: string) => void;
  const ended = new Promise<never>((_, reject) => {
    end = (why) => {
      own.abort();
      reject(new CloudError("unknown", why, why === "cancelled" ? "given up before an answer came" : "no answer in time"));
    };
  });
  ended.catch(() => {});
  const cancel = () => end("cancelled");
  const timer = setTimeout(() => end("timed-out"), Math.max(0, ms));
  for (const parent of parents) parent.addEventListener("abort", cancel, { once: true });
  try {
    const working = work({ signal: own.signal });
    working.catch(() => {});
    return await Promise.race([working, ended]);
  } finally {
    clearTimeout(timer);
    for (const parent of parents) parent.removeEventListener("abort", cancel);
  }
}

/** Sleeps, or answers early when a signal aborts. */
export async function sleep(ms: number, ...signals: readonly AbortSignal[]): Promise<void> {
  if (signals.some((s) => s.aborted)) return;
  await new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      for (const s of signals) s.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    for (const s of signals) s.addEventListener("abort", done, { once: true });
  });
}

/** The outcomes of all, in order. After the first failure the others get `grace` more, then their signal aborts. */
export async function together<A, B>(items: readonly A[], grace: number, work: (item: A, stop: AbortSignal) => Promise<B>): Promise<PromiseSettledResult<B>[]> {
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const all = await Promise.allSettled(
    items.map((item) =>
      work(item, stop.signal).catch((error: unknown) => {
        timer ??= setTimeout(() => stop.abort(), grace);
        throw error;
      }),
    ),
  );
  clearTimeout(timer);
  return all;
}

/** The values, or the first failure with the others in its `errors`. */
export function values<B>(all: readonly PromiseSettledResult<B>[]): B[] {
  const failed = all.filter((one) => one.status === "rejected").map((one) => one.reason as unknown);
  if (failed.length > 0) throw failed.length === 1 ? failed[0] : new AggregateError(failed, failed.map(text).join("; "));
  return all.map((one) => (one as PromiseFulfilledResult<B>).value);
}

export function text(error: unknown): string {
  if (error instanceof CloudError) return `${error.message} (${error.kind}, ${error.code})`;
  return error instanceof Error ? error.message : String(error);
}
