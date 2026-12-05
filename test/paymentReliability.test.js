import test from "node:test";
import assert from "node:assert/strict";
import dotenv from "dotenv";
import jwt from "jsonwebtoken";
import { SCENARIOS, OPENING_MINOR, withSandbox, authorize, payment, execute } from "../dist/demo/reliability.js";
import { createAuthorization, releaseExpiredAuthorizations } from "../dist/stages/authorizationStage.js";
import { findReconciliationIssues } from "../dist/persistence/reconciliation.js";
import { dispatchOutboxBatch, pruneDeliveredEvents } from "../dist/persistence/outboxWorker.js";
import { runMigrations } from "../dist/persistence/migrate.js";
import { pruneRateLimitBuckets } from "../dist/persistence/postgresRateLimiter.js";
import { verifyAuthorization } from "../dist/crypto/authorizationSigning.js";

dotenv.config({ quiet: true });
const options = { skip: !process.env.DATABASE_URL };
const pause = ms => new Promise(done => setTimeout(done, ms));
const wallet = async (pool, id = "payer") => {
  const row = (await pool.query("SELECT balance::int,reserved::int FROM wallets WHERE wallet_id=$1", [id])).rows[0];
  return [row.balance, row.reserved];
};
const posted = async pool => (await pool.query("SELECT count(*)::int AS n FROM ledger_entries")).rows[0].n;
/** Debits equal credits per transaction and currency; stored balances equal opening plus postings. */
async function assertBooks(pool) {
  assert.equal((await pool.query(`SELECT tx_id FROM ledger_entries GROUP BY tx_id,currency
    HAVING sum(CASE entry_type WHEN 'credit' THEN amount_minor ELSE -amount_minor END)<>0`)).rowCount, 0);
  assert.equal((await pool.query(`SELECT w.wallet_id FROM wallets w WHERE w.balance+w.reserved <> w.opening_balance_minor +
    COALESCE((SELECT sum(CASE entry_type WHEN 'credit' THEN amount_minor ELSE -amount_minor END) FROM ledger_entries l WHERE l.wallet_id=w.wallet_id),0)`)).rowCount, 0);
  assert.deepEqual(await findReconciliationIssues(pool), []);
}

for (const [name, scenario] of Object.entries(SCENARIOS)) {
  test(`reliability scenario: ${name}`, options, async () => {
    const report = await scenario();
    assert.ok(report.checks.length >= 6);
    assert.deepEqual(report.checks.filter(item => !item.pass), []);
  });
}

test("controls: missing, forged and expired authorizations post nothing and release a hold once", options, async () => {
  await withSandbox(async box => {
    const token = await box.login();
    const auth = (await authorize(box, token, "ctl_life_0001", 100)).body.authorization;
    const { authorizationId, ...bare } = payment(auth);
    assert.equal((await execute(box, token, bare)).status, 401);
    assert.equal((await execute(box, token, { ...bare, authorizationId: "auth_does_not_exist" })).status, 404);
    const short = await createAuthorization({ txId: "ctl_life_0002", senderWalletId: "payer", receiverWalletId: "merchant",
      amountMinor: 200, currency: "INR", ttlMs: 1000 }, box.pool);
    await pause(1100);
    assert.equal((await execute(box, token, payment(short))).status, 409);
    await Promise.all([releaseExpiredAuthorizations(box.pool), releaseExpiredAuthorizations(box.pool)]);
    assert.deepEqual(await wallet(box.pool), [OPENING_MINOR - 100, 100]);
    assert.equal(await posted(box.pool), 0);
    await assertBooks(box.pool);
  });
});

test("controls: execution racing expiry has one outcome and strands no hold", options, async () => {
  await withSandbox(async box => {
    const token = await box.login();
    let accepted = 0;
    for (let index = 0; index < 6; index++) {
      const auth = await createAuthorization({ txId: `ctl_race_000${index}`, senderWalletId: "payer", receiverWalletId: "merchant",
        amountMinor: 100, currency: "INR", ttlMs: 1000 }, box.pool);
      await pause(Date.parse(auth.expiresAt) - Date.now() - 30 + index * 12);
      const [result] = await Promise.all([execute(box, token, payment(auth)), releaseExpiredAuthorizations(box.pool)]);
      assert.ok([200, 409].includes(result.status), JSON.stringify(result));
      if (result.status === 200) accepted++;
      await pause(80);
      await releaseExpiredAuthorizations(box.pool);
    }
    assert.deepEqual(await wallet(box.pool), [OPENING_MINOR - accepted * 100, 0]);
    assert.equal(await posted(box.pool), accepted * 2);
    await assertBooks(box.pool);
  });
});

test("controls: amount, balance, currency, lifetime and receiver boundaries", options, async () => {
  await withSandbox(async box => {
    const token = await box.login();
    await box.pool.query("INSERT INTO wallets(wallet_id,balance,currency) VALUES('dollar',0,'USD')");
    const body = { txId: "ctl_amount_01", senderWalletId: "payer", receiverWalletId: "merchant", amountMinor: 100, currency: "INR" };
    const attempt = changes => box.call("POST", "/v1/payments/authorize", { ...body, ...changes }, token);
    for (const amountMinor of [0, -1, 1.5, 100.000001, "100", null, 1e12 + 1, Number.MAX_SAFE_INTEGER + 1])
      assert.equal((await attempt({ amountMinor })).status, 422, String(amountMinor));
    for (const ttlSeconds of [59, 345601, 1.5, "600"]) assert.equal((await attempt({ ttlSeconds })).status, 422, String(ttlSeconds));
    const expect = async (changes, status, error) => {
      const response = await attempt(changes);
      assert.deepEqual([response.status, response.body.error], [status, error]);
    };
    await expect({ amountMinor: OPENING_MINOR + 1 }, 409, "insufficient_funds");
    await expect({ currency: "USD" }, 422, "wallet_currency_mismatch");
    await expect({ receiverWalletId: "dollar" }, 422, "wallet_currency_mismatch");
    await expect({ receiverWalletId: "nobody_here" }, 422, "receiver_not_found");
    await expect({ txId: "rail_agent:claimed" }, 422, "reserved_identifier");
    assert.deepEqual(await wallet(box.pool), [OPENING_MINOR, 0]);
    const exact = await attempt({ amountMinor: OPENING_MINOR, ttlSeconds: 345600 });
    assert.equal(exact.status, 200);
    const auth = exact.body.authorization;
    assert.equal(Date.parse(auth.expiresAt) - Date.parse(auth.createdAt), 345600000);
    // A retry returns byte-identical terms, so the original signature still verifies.
    const retried = (await attempt({ amountMinor: OPENING_MINOR })).body.authorization;
    for (const field of ["createdAt", "expiresAt", "signature"]) assert.equal(retried[field], auth[field]);
    assert.equal(verifyAuthorization(retried, process.env.RAIL_SIGNING_SECRET), true);
    const reserved = await execute(box, token, payment(auth, "rail_agent_intent:claimed"));
    assert.equal(reserved.body.error, "reserved_identifier");
    assert.equal((await execute(box, token, payment(auth))).status, 200);
    assert.deepEqual(await wallet(box.pool), [0, 0]);
    await assertBooks(box.pool);
  });
});

test("controls: other users and expired sessions cannot read or move a payer's money; logs hold no secrets", options, async () => {
  await withSandbox(async box => {
    const token = await box.login(), outsider = await box.login("outsider");
    const auth = (await authorize(box, token, "ctl_access_01", 100)).body.authorization;
    assert.equal((await authorize(box, outsider, "ctl_access_02", 100)).status, 403);
    assert.equal((await execute(box, outsider, payment(auth))).status, 403);
    const expired = jwt.sign({ userId: "payer", authVersion: 0, iat: Math.floor(Date.now() / 1000) - 600, exp: Math.floor(Date.now() / 1000) - 60 },
      process.env.JWT_SECRET, { issuer: "rail", audience: "rail-clients", algorithm: "HS256" });
    assert.equal((await execute(box, expired, payment(auth))).status, 401);
    assert.equal((await box.call("POST", "/v1/sync/transactions", { deviceId: "device_1", transactions: [] })).status, 401);
    assert.equal(await posted(box.pool), 0);
    assert.deepEqual(await wallet(box.pool), [OPENING_MINOR - 100, 100]);
    assert.equal((await execute(box, token, payment(auth))).status, 200);
    for (const read of ["evidence", "risk", "audit"])
      assert.equal((await box.call("GET", `/v1/payments/${auth.txId}/${read}`, undefined, outsider)).status, 404, read);
    assert.equal((await box.call("GET", "/v1/events", undefined, outsider)).body.events.length, 0);
    const logs = box.logs.join("\n");
    for (const secret of [box.password, token, outsider, process.env.JWT_SECRET, process.env.RAIL_SIGNING_SECRET, process.env.RAIL_API_KEY, auth.signature])
      assert.equal(logs.includes(secret), false);
    assert.ok(logs.includes(auth.txId));
  });
});

test("controls: a payment is traceable, its records resist edits and tampering is detected", options, async () => {
  await withSandbox(async box => {
    const token = await box.login();
    const auth = (await authorize(box, token, "ctl_trace_001", 100)).body.authorization;
    assert.equal((await execute(box, token, payment(auth))).status, 200);
    const trace = (await box.pool.query(`SELECT a.auth_id,a.sender_wallet_id,a.used_at,e.committed_at,e.idempotency_key,
      e.result_json->>'status' AS outcome,o.type,o.occurred_at FROM authorizations a JOIN rail_payment_executions e USING(tx_id)
      JOIN outbox o ON o.payload->>'txId'=a.tx_id AND o.type='payments.ledger_posted' WHERE a.tx_id=$1`, [auth.txId])).rows;
    assert.equal(trace.length, 1);
    assert.deepEqual([trace[0].auth_id, trace[0].sender_wallet_id, trace[0].outcome], [auth.authId, "payer", "accepted"]);
    assert.ok(trace[0].used_at && trace[0].committed_at && trace[0].occurred_at);
    const actors = (await box.pool.query(`SELECT a.actor AS authorized_by,e.actor AS executed_by
      FROM authorizations a JOIN rail_payment_executions e USING(tx_id)`)).rows[0];
    for (const actor of [actors.authorized_by, actors.executed_by])
      assert.deepEqual(actor, { method: "owner_jwt", userId: "payer", authVersion: 0 });
    await assert.rejects(box.pool.query("UPDATE authorizations SET actor='{}'"), { code: "23514" });
    await assert.rejects(box.pool.query("UPDATE rail_payment_executions SET actor='{}'"), { code: "23514" });
    const key = "rail_wallet_key_secret_0123456789";
    await box.pool.query("INSERT INTO api_keys(key_id,api_key_hash,wallet_id) VALUES('key_trace',encode(sha256(convert_to($1,'UTF8')),'hex'),'payer')", [key]);
    const headers = { "x-rail-api-key": key };
    const keyed = (await box.call("POST", "/v1/payments/authorize", { txId: "ctl_trace_002", senderWalletId: "payer",
      receiverWalletId: "merchant", amountMinor: 100, currency: "INR" }, undefined, headers)).body.authorization;
    assert.equal((await box.call("POST", "/v1/payments/execute", payment(keyed), undefined, headers)).status, 200);
    const recorded = (await box.pool.query("SELECT actor FROM rail_payment_executions WHERE tx_id='ctl_trace_002'")).rows[0].actor;
    assert.equal(recorded.method, "wallet_api_key");
    assert.equal(JSON.stringify(recorded).includes(key), false);
    for (const sql of ["UPDATE ledger_entries SET amount_minor=1", "DELETE FROM ledger_entries", "DELETE FROM rail_payment_executions",
      "UPDATE rail_transaction_evidence SET commitment=repeat('0',64)"]) await assert.rejects(box.pool.query(sql), { code: "23514" }, sql);
    const status = async () => (await box.call("GET", `/v1/payments/${auth.txId}/evidence`, undefined, token)).body.evidence.status;
    assert.equal(await status(), "verified");
    // Only a privileged operator can disable the guard; verification must still notice the change.
    await box.pool.query("ALTER TABLE rail_transaction_evidence DISABLE TRIGGER USER");
    await box.pool.query("UPDATE rail_transaction_evidence SET commitment=repeat('0',64)");
    assert.equal(await status(), "verification_unavailable");
  });
});

test("controls: reconciliation reports seeded wallet, reservation, ledger and event mismatches", options, async () => {
  await withSandbox(async box => {
    const token = await box.login();
    const auth = (await authorize(box, token, "ctl_recon_001", 100)).body.authorization;
    assert.equal((await execute(box, token, payment(auth))).status, 200);
    await assertBooks(box.pool);
    for (const table of ["wallets", "ledger_entries"]) await box.pool.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
    await box.pool.query("UPDATE wallets SET balance=balance+7,reserved=reserved+3 WHERE wallet_id='payer'");
    await box.pool.query("DELETE FROM ledger_entries WHERE entry_type='credit'");
    await box.pool.query("DELETE FROM outbox WHERE type='payments.ledger_posted'");
    const found = new Set((await findReconciliationIssues(box.pool)).map(item => item.type));
    for (const type of ["wallet_balance_mismatch", "invalid_wallet_reservation", "unbalanced_ledger", "incomplete_payment", "missing_payment_event"])
      assert.ok(found.has(type), type);
    assert.deepEqual(await wallet(box.pool), [OPENING_MINOR - 93, 3], "reconciliation never repairs");
  });
});

test("controls: a worker killed after sending redelivers and an idempotent consumer applies once", options, async () => {
  await withSandbox(async box => {
    const token = await box.login();
    const auth = (await authorize(box, token, "ctl_worker_01", 100)).body.authorization;
    await box.pool.query("CREATE TABLE demo_consumer(delivery_id text PRIMARY KEY)");
    // The payment commits while no worker is running.
    assert.equal((await execute(box, token, payment(auth))).status, 200);
    assert.equal((await box.child("after-send", {})).signal, "SIGKILL");
    const pending = "SELECT delivery_status FROM outbox WHERE type='payments.ledger_posted'";
    assert.equal((await box.pool.query(pending)).rows[0].delivery_status, "processing");
    await pause(1100);
    let redelivered = 0;
    await dispatchOutboxBatch(box.pool, async event => {
      if (event.type !== "payments.ledger_posted") return;
      redelivered++;
      await box.pool.query("INSERT INTO demo_consumer(delivery_id) VALUES($1) ON CONFLICT DO NOTHING", [event.deliveryId]);
    }, { batchSize: 1000 });
    assert.equal(redelivered, 1);
    assert.equal((await box.pool.query("SELECT * FROM demo_consumer")).rowCount, 1);
    assert.equal((await box.pool.query(pending)).rows[0].delivery_status, "delivered");
    await assertBooks(box.pool);
  });
});

test("controls: concurrent payments reconcile while delivery times out and recovers", options, async () => {
  await withSandbox(async box => {
    const token = await box.login();
    let down = true;
    const seen = new Set();
    const deliver = async event => {
      if (down) await pause(60);
      else if (event.type === "payments.ledger_posted") seen.add(event.deliveryId);
    };
    const policy = { batchSize: 5, deliveryTimeoutMs: 20, retryDelayMs: 1, maxAttempts: 50 };
    const first = (await authorize(box, token, "ctl_load_first", 100)).body.authorization;
    assert.equal((await execute(box, token, payment(first))).status, 200);
    const payments = Promise.all(Array.from({ length: 20 }, async (_, index) => {
      const response = await authorize(box, token, `ctl_load_00${String(index).padStart(2, "0")}`, 100);
      return (await execute(box, token, payment(response.body.authorization))).status;
    }));
    const failing = await dispatchOutboxBatch(box.pool, deliver, policy);
    assert.deepEqual(await payments, Array(20).fill(200));
    down = false;
    for (let round = 0; round < 20; round++) {
      await pause(120);
      const result = await dispatchOutboxBatch(box.pool, deliver, { ...policy, batchSize: 1000, deliveryTimeoutMs: 5000 });
      if (!result.delivered && !result.failed) break;
    }
    assert.ok(failing.failed > 0, "delivery must have timed out");
    assert.equal((await box.pool.query("SELECT * FROM outbox WHERE delivery_status<>'delivered'")).rowCount, 0);
    assert.equal(seen.size, 21);
    assert.deepEqual(await wallet(box.pool), [OPENING_MINOR - 2100, 0]);
    await assertBooks(box.pool);
  });
});

test("controls: offline sync settles good items, rejects bad ones individually and never double-posts", options, async () => {
  await withSandbox(async box => {
    const token = await box.login();
    const service = { "x-rail-api-key": process.env.RAIL_API_KEY };
    const issue = body => box.call("POST", "/v1/offline/tokens/issue", { walletId: "payer", deviceId: "device_1", amountCapMinor: 250, ...body }, undefined, service);
    assert.equal((await issue({ walletId: "nobody_here" })).status, 404);
    assert.equal((await issue({ currency: "USD" })).status, 409);
    const offline = (await issue({})).body.token;
    const queued = [];
    for (const [index, ttlMs] of [[1, 60000], [2, 1000], [3, 60000], [4, 60000]]) {
      const auth = await createAuthorization({ txId: `ctl_sync_000${index}`, senderWalletId: "payer", receiverWalletId: "merchant", amountMinor: 100, currency: "INR", ttlMs }, box.pool);
      queued.push({ ...payment(auth), channel: "nfc", offlineTokenId: offline.tokenId, deviceId: "device_1" });
    }
    await pause(1100);
    const sync = () => box.call("POST", "/v1/sync/transactions", { deviceId: "device_1", transactions: queued }, undefined, service);
    for (let run = 0; run < 2; run++) {
      const response = await sync();
      assert.equal(response.status, 200);
      assert.deepEqual(response.body.results.map(item => item.result?.status ?? item.error),
        ["accepted", "authorization_expired", "accepted", "insufficient_token_headroom"]);
      assert.equal(await posted(box.pool), 4);
    }
    assert.deepEqual((await box.pool.query("SELECT actor FROM rail_payment_executions LIMIT 1")).rows[0].actor,
      { method: "offline_sync_service", deviceId: "device_1" });
    assert.equal((await box.pool.query("SELECT remaining_minor::int AS n FROM rail_offline_tokens")).rows[0].n, 50);
    const other = await box.call("POST", "/v1/sync/transactions", { deviceId: "device_2",
      transactions: [{ ...queued[3], deviceId: "device_2" }] }, undefined, service);
    assert.equal(other.body.results[0].error, "device_mismatch");
    assert.deepEqual(await wallet(box.pool), [OPENING_MINOR - 300, 100]);
    await box.pool.query("INSERT INTO rail_rate_limit_buckets VALUES('stale',clock_timestamp()-interval '40 days',1)");
    assert.equal(await pruneRateLimitBuckets(box.pool), 1);
    await assertBooks(box.pool);
  });
});

test("controls: each wallet has its own idempotency keys while replay stays stable", options, async () => {
  await withSandbox(async box => {
    await box.pool.query("UPDATE wallets SET balance=balance WHERE wallet_id='outsider'");
    await box.pool.query("INSERT INTO wallets(wallet_id,balance) VALUES('second',500)");
    await box.pool.query("INSERT INTO users(user_id,password_hash,wallet_id) SELECT 'second',password_hash,'second' FROM users WHERE user_id='payer'");
    const token = await box.login(), second = await box.login("second"), shared = "invoice_000042";
    const theirs = (await box.call("POST", "/v1/payments/authorize", { txId: "ctl_keys_second", senderWalletId: "second",
      receiverWalletId: "merchant", amountMinor: 100, currency: "INR" }, second)).body.authorization;
    const claimed = { ...payment(theirs, shared), senderWalletId: "second" };
    assert.equal((await execute(box, second, claimed)).status, 200);
    const mine = (await authorize(box, token, "ctl_keys_payer", 100)).body.authorization;
    const txn = payment(mine, shared);
    for (let run = 0; run < 3; run++) {
      assert.equal((await execute(box, token, txn)).body.result.ledgerEntryId, "leg_ctl_keys_payer");
      assert.equal((await execute(box, second, claimed)).body.result.ledgerEntryId, "leg_ctl_keys_second");
    }
    // Within one wallet the key still binds a single payment.
    const other = (await authorize(box, token, "ctl_keys_other", 200)).body.authorization;
    assert.equal((await execute(box, token, payment(other, shared))).body.error, "idempotency_key_reused");
    assert.equal(await posted(box.pool), 4);
    assert.equal((await execute(box, token, payment(other, "rail_wallet:forged"))).body.error, "reserved_identifier");
  });
});

test("controls: wallet totals follow the ledger, backfill on upgrade and resist direct edits", options, async () => {
  await withSandbox(async box => {
    const token = await box.login();
    const pay = async txId => execute(box, token, payment((await authorize(box, token, txId, 100)).body.authorization));
    assert.equal((await pay("ctl_total_001")).status, 200);
    const totals = async () => (await box.pool.query("SELECT wallet_id,movement::int AS movement FROM rail_wallet_totals ORDER BY wallet_id")).rows;
    const expected = await totals();
    assert.deepEqual(expected, [{ wallet_id: "merchant", movement: 100 }, { wallet_id: "payer", movement: -100 }]);
    for (const sql of ["UPDATE rail_wallet_totals SET movement=0", "DELETE FROM rail_wallet_totals",
      "INSERT INTO rail_wallet_totals VALUES('outsider','INR',5)"]) await assert.rejects(box.pool.query(sql), { code: "23514" }, sql);
    // An installation that predates the totals table.
    await box.pool.query("DROP TRIGGER rail_ledger_total ON ledger_entries; DROP TABLE rail_wallet_totals");
    await runMigrations(box.pool); await runMigrations(box.pool);
    assert.deepEqual(await totals(), expected);
    assert.equal((await pay("ctl_total_002")).status, 200);
    await assertBooks(box.pool);
  });
});

test("controls: event retention removes only old delivered progress notifications", options, async () => {
  await withSandbox(async box => {
    const token = await box.login();
    const auth = (await authorize(box, token, "ctl_prune_001", 100)).body.authorization;
    assert.equal((await execute(box, token, payment(auth))).status, 200);
    assert.equal(await pruneDeliveredEvents(box.pool, 7), 0, "pending events are retained");
    await dispatchOutboxBatch(box.pool, async () => {}, { batchSize: 1000 });
    assert.equal(await pruneDeliveredEvents(box.pool, 7), 0, "recent events are retained");
    await box.pool.query("UPDATE outbox SET delivered_at=clock_timestamp()-interval '8 days'");
    assert.ok(await pruneDeliveredEvents(box.pool, 7) > 0);
    assert.deepEqual((await box.pool.query("SELECT type FROM outbox")).rows, [{ type: "payments.ledger_posted" }]);
    await assert.rejects(pruneDeliveredEvents(box.pool, 1), /INVALID_EVENT_RETENTION_DAYS/);
    await assertBooks(box.pool);
  });
});
