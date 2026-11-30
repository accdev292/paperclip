import { setTimeout } from "node:timers/promises";
import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";

/** `onProbeFailure` hears of a keepalive query that fails while `work` still runs. */
export async function withWorkspaceLockKeepalive<T>(
  lock: Pick<Db, "execute">,
  idleTimeoutMs: number,
  work: () => Promise<T>,
  onProbeFailure?: (error: unknown) => void,
): Promise<T> {
  if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) return work();
  const stop = new AbortController();
  const interval = Math.max(1, Math.min(30_000, Math.floor(idleTimeoutMs / 3)));
  const keeper = (async () => {
    while (!stop.signal.aborted) {
      await setTimeout(interval, undefined, { signal: stop.signal, ref: false });
      await lock.execute(sql`select 1`);
    }
  })().catch((error: unknown) => {
    // Once the work has ended, an aborted sleep or a failed last probe is not a failure.
    if (!stop.signal.aborted) onProbeFailure?.(error);
  });
  try {
    return await work();
  } finally {
    stop.abort();
    await keeper;
  }
}
