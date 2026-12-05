import dotenv from "dotenv";
import { createPool } from "./postgresPool.js";
import { pruneRateLimitBuckets } from "./postgresRateLimiter.js";
import { pruneDeliveredEvents } from "./outboxWorker.js";
import { releaseExpiredAuthorizations } from "../stages/authorizationStage.js";

dotenv.config();
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL_REQUIRED");
const pool = createPool(databaseUrl, 1);
try {
  const released = await releaseExpiredAuthorizations(pool, 1000);
  const retention = process.env.RAIL_EVENT_RETENTION_DAYS;
  console.log(JSON.stringify({ released, batchLimit: 1000, prunedRateLimitBuckets: await pruneRateLimitBuckets(pool),
    prunedEvents: retention ? await pruneDeliveredEvents(pool, Number(retention)) : 0 }));
} finally {
  await pool.end();
}
