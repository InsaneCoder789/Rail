import type { PaymentTransaction, PipelineResult } from "../domain/types.js";
import type { PaymentPipelineEngine } from "../pipeline/engine.js";
import { PipelineError } from "../pipeline/errors.js";
import { RequestError } from "../server/http.js";

export interface SyncItemResult {
  readonly txId: string;
  readonly result?: PipelineResult;
  readonly error?: string;
}

/**
 * Processes queued offline transactions in order (FIFO). Each item is expected
 * to have already been validated against a stored authorization reference by the
 * HTTP layer and then uses the same idempotency + pipeline rules as execute.
 */
export async function processSyncBatch(
  engine: PaymentPipelineEngine,
  transactions: PaymentTransaction[],
  prepare?: (txn: PaymentTransaction) => Promise<void>,
): Promise<SyncItemResult[]> {
  const out: SyncItemResult[] = [];
  for (const txn of transactions) {
    try {
      await prepare?.(txn);
      const result = await engine.execute(txn, undefined, prepare ? { method: "offline_sync_service", deviceId: txn.deviceId! } : undefined);
      out.push({ txId: txn.txId, result });
    } catch (err) {
      // Stable codes only: raw database messages must not reach the caller.
      const error = err instanceof PipelineError || err instanceof RequestError ? err.code : "internal_error";
      out.push({ txId: txn.txId, error });
    }
  }
  return out;
}
