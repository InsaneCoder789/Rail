/**
 * Payment reliability demonstrations. Each scenario runs the real HTTP handler against a
 * disposable PostgreSQL schema with synthetic wallets. No external settlement is involved.
 */
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import http from "node:http";
import { once } from "node:events";
import { resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { format } from "node:util";
import * as bcrypt from "bcryptjs";
import dotenv from "dotenv";
import { Pool, type PoolClient } from "pg";
import { createServerContext, handleRequest } from "../server/server.js";
import type { ServerContext } from "../server/types.js";
import type { PaymentTransaction } from "../domain/types.js";
import { ensureOutboxSchema, runMigrations } from "../persistence/migrate.js";
import { dispatchOutboxBatch } from "../persistence/outboxWorker.js";
import { findReconciliationIssues } from "../persistence/reconciliation.js";

const SELF = fileURLToPath(import.meta.url);
export const OPENING_MINOR = 100_000; // INR 1,000.00
const LINE = 25_000; // INR 250.00

export interface Check { readonly check: string; readonly expected: unknown; readonly observed: unknown; readonly pass: boolean }
export interface Snapshot {
  readonly wallets: Record<string, { balance: number; reserved: number }>;
  readonly authorizations: Record<string, number>;
  readonly ledger: readonly { txId: string; wallet: string; type: string; amount: number }[];
  readonly executions: number;
  readonly completionEvents: number;
}
export interface ScenarioReport { readonly scenario: string; readonly checks: Check[]; readonly snapshots: Record<string, Snapshot> }

function check(list: Check[], name: string, expected: unknown, observed: unknown): void {
  list.push({ check: name, expected, observed, pass: JSON.stringify(expected) === JSON.stringify(observed) });
}

export interface Sandbox {
  readonly pool: Pool;
  readonly logs: string[];
  readonly password: string;
  context(): ServerContext;
  login(user?: string): Promise<string>;
  call(method: string, path: string, body?: unknown, token?: string, headers?: Record<string, string>): Promise<{ status: number; body: any }>;
  /** The next response to this path is destroyed after the handler has finished, including its COMMIT. */
  dropNextResponse(path: string): void;
  restart(): Promise<void>;
  snapshot(): Promise<Snapshot>;
  child(mode: string, input: unknown): Promise<{ signal: NodeJS.Signals | null; code: number | null }>;
}

function keyRing(keyId: string): string {
  return JSON.stringify({ activeKeyId: keyId, keys: [{ keyId, encryptionKey: randomBytes(32).toString("base64"),
    authenticationKey: randomBytes(32).toString("base64") }] });
}

/** Sandboxes change process.env and console, so run them one at a time within a process. */
export async function withSandbox<T>(work: (sandbox: Sandbox) => Promise<T>): Promise<T> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl?.trim()) throw new Error("DATABASE_URL_REQUIRED");
  if (process.env.NODE_ENV === "production") throw new Error("DEMO_REQUIRES_EXPLICIT_NON_PRODUCTION_MODE");
  const schema = `rail_reliability_${randomUUID().replaceAll("-", "")}`;
  const scoped = new URL(databaseUrl);
  scoped.searchParams.set("options", `-c search_path=${schema}`);
  // pg reads a literal "+" as part of the option, so encode spaces as %20.
  const url = scoped.toString().replace(/\+/g, "%20");
  const savedEnv = { ...process.env };
  const savedConsole = { log: console.log, error: console.error };
  const logs: string[] = [];
  const admin = new Pool({ connectionString: databaseUrl, max: 1 });
  let created = false, context: ServerContext | undefined, server: http.Server | undefined, pool: Pool | undefined;
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    created = true;
    Object.assign(process.env, { DATABASE_URL: url, JWT_SECRET: randomBytes(32).toString("hex"),
      RAIL_SIGNING_SECRET: randomBytes(32).toString("hex"), RAIL_API_KEY: randomBytes(32).toString("hex"),
      RAIL_API_KEY_SCOPES: "offline_tokens:issue,sync:write",
      RAIL_EVIDENCE_KEY_RING: keyRing("demo_payment"), RAIL_RISK_RECORD_KEY_RING: keyRing("demo_risk"),
      RAIL_REQUIRE_TX_SIGNATURE: "false", RAIL_DEMO_MODE: "false", RAIL_PROVIDER_SIMULATOR: "false",
      RAIL_STRIPE_TEST_PAYMENTS: "false", RAIL_STRIPE_TEST_WEBHOOKS: "false",
      RAIL_RATE_LIMIT_LOGIN_MAX: "1000", RAIL_RATE_LIMIT_AUTHORIZE_MAX: "1000",
      RAIL_RATE_LIMIT_EXECUTE_MAX: "1000", RAIL_RATE_LIMIT_SYNC_MAX: "1000", RAIL_RATE_LIMIT_TOKEN_ISSUE_MAX: "1000" });
    for (const name of ["RAIL_RISK_MODEL_PATH", "RAIL_BEHAVIOUR_MODEL_PATH", "RAIL_ANOMALY_MODEL_PATH", "RAIL_AGENT_AUTHORITY_KEY_RING",
      "RAIL_WEBAUTHN_RP_ID", "RAIL_WEBAUTHN_ORIGIN", "RAIL_PROVIDER_TARGETS", "RAIL_MERCHANT_QUOTE_KEYS"]) process.env[name] = "";
    delete process.env.RAIL_AGENT_API_ORIGIN;
    console.log = console.error = (...args: unknown[]) => { logs.push(format(...args)); };
    pool = new Pool({ connectionString: url, max: 4 });
    await runMigrations(pool);
    await ensureOutboxSchema(pool);
    const password = randomBytes(18).toString("base64url");
    const hash = await bcrypt.hash(password, 4);
    await pool.query("INSERT INTO wallets(wallet_id,balance) VALUES('payer',$1),('merchant',0),('merchant_b',0),('outsider',0)", [OPENING_MINOR]);
    await pool.query("INSERT INTO users(user_id,password_hash,wallet_id) VALUES('payer',$1,'payer'),('outsider',$1,'outsider')", [hash]);

    let drop: string | undefined, origin = "";
    const start = async () => {
      context = await createServerContext({ initializeDatabase: false, startBackgroundJobs: false });
      server = http.createServer((req, res) => {
        if (drop && req.url === drop) {
          drop = undefined;
          res.writeHead = (() => res) as typeof res.writeHead;
          res.end = (() => { req.socket.destroy(); return res; }) as typeof res.end;
        }
        void handleRequest(req, res, context!);
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    };
    const stop = async () => {
      server?.closeAllConnections();
      if (server?.listening) await new Promise(done => server!.close(done));
      await context?.pool.end();
      server = undefined; context = undefined;
    };
    await start();

    const call: Sandbox["call"] = async (method, path, body, token, headers = {}) => {
      const response = await fetch(`${origin}${path}`, { method, headers: { connection: "close",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: response.status, body: await response.json() };
    };
    const sandbox: Sandbox = {
      pool, logs, password,
      context: () => context!,
      async login(user = "payer") { return (await call("POST", "/auth/login", { userId: user, password })).body.token; },
      call,
      dropNextResponse(path) { drop = path; },
      async restart() { await stop(); await start(); },
      async snapshot() { return takeSnapshot(pool!); },
      async child(mode, input) {
        const child = spawn(process.execPath, [SELF, "child", mode, JSON.stringify(input)], { env: process.env, stdio: ["ignore", "ignore", "pipe"] });
        let stderr = "";
        child.stderr.on("data", chunk => { stderr += chunk; });
        const timer = setTimeout(() => child.kill("SIGTERM"), 30_000);
        const [code, signal] = await once(child, "exit") as [number | null, NodeJS.Signals | null];
        clearTimeout(timer);
        if (signal !== "SIGKILL") logs.push(`child ${mode} ended unexpectedly: ${stderr}`);
        return { code, signal };
      },
    };
    try { return await work(sandbox); }
    finally { await stop(); }
  } finally {
    console.log = savedConsole.log; console.error = savedConsole.error;
    for (const name of Object.keys(process.env)) if (!(name in savedEnv)) delete process.env[name];
    Object.assign(process.env, savedEnv);
    await pool?.end();
    // Only drop the schema this invocation successfully created.
    if (created) await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
}

async function takeSnapshot(pool: Pool): Promise<Snapshot> {
  // One statement, so every figure comes from the same database snapshot.
  const row = (await pool.query(`SELECT
    (SELECT jsonb_object_agg(wallet_id, jsonb_build_object('balance',balance,'reserved',reserved)) FROM wallets WHERE wallet_id<>'outsider') AS wallets,
    (SELECT COALESCE(jsonb_object_agg(status,n),'{}') FROM (SELECT status,count(*) AS n FROM authorizations GROUP BY status) s) AS authorizations,
    (SELECT COALESCE(jsonb_agg(jsonb_build_object('txId',tx_id,'wallet',wallet_id,'type',entry_type,'amount',amount_minor) ORDER BY id),'[]') FROM ledger_entries) AS ledger,
    (SELECT count(*)::int FROM rail_payment_executions) AS executions,
    (SELECT count(*)::int FROM outbox WHERE type='payments.ledger_posted') AS events`)).rows[0];
  return { wallets: row.wallets, authorizations: row.authorizations, ledger: row.ledger, executions: row.executions, completionEvents: row.events };
}

export async function authorize(box: Sandbox, token: string, txId: string, amountMinor: number, receiver = "merchant") {
  return box.call("POST", "/v1/payments/authorize", { txId, senderWalletId: "payer", receiverWalletId: receiver, amountMinor, currency: "INR" }, token);
}
export function payment(auth: { txId: string; authId: string; amountMinor: number; receiverWalletId: string }, key = `key_${auth.txId}`): PaymentTransaction {
  return { txId: auth.txId, authorizationId: auth.authId, idempotencyKey: key, senderWalletId: "payer",
    receiverWalletId: auth.receiverWalletId, amountMinor: auth.amountMinor, currency: "INR", channel: "online", createdAt: new Date().toISOString() };
}
export const execute = (box: Sandbox, token: string, txn: PaymentTransaction) => box.call("POST", "/v1/payments/execute", txn, token);

const funds = (snapshot: Snapshot) => ({ payer: snapshot.wallets.payer, merchant: snapshot.wallets.merchant });
const paid = { payer: { balance: OPENING_MINOR - LINE, reserved: 0 }, merchant: { balance: LINE, reserved: 0 } };
const entries = (snapshot: Snapshot) => snapshot.ledger.map(item => `${item.type}:${item.wallet}:${item.amount}`).sort();
const onePosting = [`credit:merchant:${LINE}`, `debit:payer:${LINE}`];

async function normalPayment(): Promise<ScenarioReport> {
  return withSandbox(async box => {
    const checks: Check[] = [], token = await box.login();
    const before = await box.snapshot();
    const auth = (await authorize(box, token, "pay_normal_001", LINE)).body.authorization;
    const held = await box.snapshot();
    check(checks, "authorization moves INR 250 from available to reserved", { balance: 75_000, reserved: LINE }, held.wallets.payer);
    check(checks, "authorization posts nothing", 0, held.ledger.length);
    const response = await execute(box, token, payment(auth));
    const after = await box.snapshot();
    check(checks, "execute response", [200, "accepted"], [response.status, response.body.result?.status]);
    check(checks, "wallets", paid, funds(after));
    check(checks, "authorization status", { used: 1 }, after.authorizations);
    check(checks, "one balanced ledger pair", onePosting, entries(after));
    check(checks, "one completion event", 1, after.completionEvents);
    check(checks, "reconciliation findings", 0, (await findReconciliationIssues(box.pool)).length);
    return { scenario: "normal-payment", checks, snapshots: { before, held, after } };
  });
}

async function lostResponse(): Promise<ScenarioReport> {
  return withSandbox(async box => {
    const checks: Check[] = [], token = await box.login();
    const before = await box.snapshot();
    const auth = (await authorize(box, token, "pay_lost_0001", LINE)).body.authorization;
    const txn = payment(auth);
    box.dropNextResponse("/v1/payments/execute");
    const first = await execute(box, token, txn).then(() => "response received", () => "response lost");
    const committed = await box.snapshot();
    check(checks, "client sees no first response", "response lost", first);
    check(checks, "the payment had already committed", paid, funds(committed));
    await box.restart();
    const retry = await execute(box, token, txn);
    const retried = await box.snapshot();
    check(checks, "retry after restart resolves the original", [200, "accepted", "leg_pay_lost_0001"],
      [retry.status, retry.body.result?.status, retry.body.result?.ledgerEntryId]);
    check(checks, "retry changes no row", committed, retried);
    const concurrent = await Promise.all(Array.from({ length: 5 }, () => execute(box, token, txn)));
    check(checks, "five concurrent retries all resolve", [200, 200, 200, 200, 200], concurrent.map(item => item.status));
    check(checks, "posted balance, no leftover reservation", paid, funds(await box.snapshot()));
    check(checks, "one balanced ledger pair", onePosting, entries(await box.snapshot()));

    const altered = await execute(box, token, { ...txn, amountMinor: 30_000 });
    check(checks, "same key, same authorization, changed amount", [401, "auth_txn_mismatch"], [altered.status, altered.body.error]);
    const other = (await authorize(box, token, "pay_lost_0002", 30_000)).body.authorization;
    const reused = await execute(box, token, payment(other, txn.idempotencyKey));
    check(checks, "same key, separately authorized different amount", [409, "idempotency_key_reused"], [reused.status, reused.body.error]);
    const newKey = await execute(box, token, { ...txn, idempotencyKey: "key_pay_lost_new" });
    check(checks, "same authorization, new key", [409, "payment_already_executed"], [newKey.status, newKey.body.error]);
    const rejected = await box.snapshot();
    check(checks, "rejections post nothing further", onePosting, entries(rejected));
    check(checks, "the second authorization only holds funds until used or expired", { balance: 45_000, reserved: 30_000 }, rejected.wallets.payer);

    // Delivery is at least once. The consumer applies each delivery ID once.
    const applied = new Set<string>();
    let deliveries = 0, effects = 0;
    const deliver = async (event: { deliveryId: string; type: string }) => {
      if (event.type !== "payments.ledger_posted") return;
      deliveries++;
      if (!applied.has(event.deliveryId)) { applied.add(event.deliveryId); effects++; }
      if (deliveries === 1) throw new Error("acknowledgement_lost");
    };
    await dispatchOutboxBatch(box.pool, deliver, { batchSize: 1000, retryDelayMs: 1 });
    await new Promise(done => setTimeout(done, 25));
    await dispatchOutboxBatch(box.pool, deliver, { batchSize: 1000, retryDelayMs: 1 });
    check(checks, "completion event delivered twice", 2, deliveries);
    check(checks, "consumer effect applied once", 1, effects);
    check(checks, "redelivery changes no money", rejected.wallets, (await box.snapshot()).wallets);
    return { scenario: "lost-response", checks, snapshots: { before, committed, retried, rejected } };
  });
}

async function contention(): Promise<ScenarioReport> {
  const checks: Check[] = [], snapshots: Record<string, Snapshot> = {};
  const compete = (amount: number, label: string) => withSandbox(async box => {
    const token = await box.login();
    const attempts = await Promise.all(["merchant", "merchant_b"].map(async (receiver, index) => {
      const response = await authorize(box, token, `pay_race_${amount}_${index}`, amount, receiver);
      if (response.status !== 200) return `${response.status}:${response.body.error}`;
      const result = await execute(box, token, payment(response.body.authorization));
      return `${result.status}:${result.body.result?.status ?? result.body.error}`;
    }));
    const after = await box.snapshot();
    snapshots[label] = after;
    const accepted = amount * 2 > OPENING_MINOR ? 1 : 2;
    check(checks, `${label}: outcomes`, accepted === 1 ? ["200:accepted", "409:insufficient_funds"] : ["200:accepted", "200:accepted"], attempts.sort());
    check(checks, `${label}: payer wallet`, { balance: OPENING_MINOR - accepted * amount, reserved: 0 }, after.wallets.payer);
    check(checks, `${label}: ledger entries, executions, events`, [accepted * 2, accepted, accepted],
      [after.ledger.length, after.executions, after.completionEvents]);
    check(checks, `${label}: reconciliation findings`, 0, (await findReconciliationIssues(box.pool)).length);
  });
  await compete(75_000, "two INR 750 payments");
  await compete(40_000, "two INR 400 payments");
  return { scenario: "contention", checks, snapshots };
}

export const CRASH_POINTS = ["after-wallet-debit", "after-ledger", "after-outbox", "before-commit"] as const;

async function crash(): Promise<ScenarioReport> {
  const checks: Check[] = [], snapshots: Record<string, Snapshot> = {};
  for (const point of [...CRASH_POINTS, "after-commit"] as const) {
    await withSandbox(async box => {
      const token = await box.login();
      const auth = (await authorize(box, token, "pay_crash_001", LINE)).body.authorization;
      const txn = payment(auth);
      const held = await box.snapshot();
      const exit = await box.child(point, txn);
      const crashed = await box.snapshot();
      snapshots[point] = crashed;
      check(checks, `${point}: process was killed`, "SIGKILL", exit.signal);
      if (point === "after-commit") check(checks, `${point}: the commit survived`, paid, funds(crashed));
      else check(checks, `${point}: no partial execution effect`, held, crashed);
      const retry = await execute(box, token, txn);
      const after = await box.snapshot();
      check(checks, `${point}: retry outcome`, [200, "accepted"], [retry.status, retry.body.result?.status]);
      check(checks, `${point}: final wallets`, paid, funds(after));
      check(checks, `${point}: ledger, executions, events`, [onePosting, 1, 1], [entries(after), after.executions, after.completionEvents]);
    });
  }
  return { scenario: "crash", checks, snapshots };
}

export const SCENARIOS = { "normal-payment": normalPayment, "lost-response": lostResponse, contention, crash } as const;

const KILL_AFTER: Record<string, string> = { "after-wallet-debit": "SET reserved = reserved - $2",
  "after-ledger": "INSERT INTO ledger_entries", "after-outbox": "INSERT INTO outbox" };
const die = () => { process.kill(process.pid, "SIGKILL"); return new Promise<never>(() => {}); };

/** Child process that is really killed at a chosen point; it inherits the sandbox environment. */
async function runChild(mode: string, raw: string): Promise<void> {
  console.log = () => {};
  if (mode === "after-send") {
    const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
    await dispatchOutboxBatch(pool, async event => {
      if (event.type !== "payments.ledger_posted") return;
      await pool.query("INSERT INTO demo_consumer(delivery_id) VALUES($1) ON CONFLICT DO NOTHING", [event.deliveryId]);
      await die();
    }, { batchSize: 1000, leaseMs: 1000, deliveryTimeoutMs: 900 });
    throw new Error("crash_point_not_reached");
  }
  const context = await createServerContext({ initializeDatabase: false, startBackgroundJobs: false });
  context.pool.on("connect", (client: PoolClient) => {
    const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
    client.query = (async (...args: unknown[]) => {
      const sql = typeof args[0] === "string" ? args[0] : "";
      if (mode === "before-commit" && sql === "COMMIT") return die();
      const result = await query(...args);
      if (KILL_AFTER[mode] && sql.includes(KILL_AFTER[mode])) return die();
      return result;
    }) as typeof client.query;
  });
  await context.engine.execute(JSON.parse(raw) as PaymentTransaction);
  if (mode === "after-commit") await die();
  throw new Error("crash_point_not_reached");
}

function print(report: ScenarioReport): void {
  console.log(`\n## ${report.scenario}`);
  for (const [label, snapshot] of Object.entries(report.snapshots)) {
    console.log(`${label}: wallets ${JSON.stringify(snapshot.wallets)} ledger ${JSON.stringify(entries(snapshot))} completion events ${snapshot.completionEvents}`);
  }
  for (const item of report.checks) {
    console.log(`${item.pass ? "PASS" : "FAIL"}  ${item.check}\n      expected ${JSON.stringify(item.expected)}\n      observed ${JSON.stringify(item.observed)}`);
  }
}

if (process.argv[1] && SELF === resolve(process.argv[1])) {
  if (process.argv[2] === "child") {
    await runChild(process.argv[3], process.argv[4]).catch(error => { process.stderr.write(String(error)); process.exit(1); });
  } else {
    dotenv.config({ quiet: true });
    const requested = process.argv[2] ?? "all";
    const names = requested === "all" ? Object.keys(SCENARIOS) : [requested];
    if (!names.every(name => Object.hasOwn(SCENARIOS, name))) throw new Error(`usage: demo:reliability -- [all|${Object.keys(SCENARIOS).join("|")}]`);
    let failed = 0, total = 0;
    for (const name of names) {
      const report = await SCENARIOS[name as keyof typeof SCENARIOS]();
      print(report);
      total += report.checks.length;
      failed += report.checks.filter(item => !item.pass).length;
    }
    console.log(`\n${total - failed}/${total} checks passed. Synthetic wallets; no external settlement.`);
    if (failed) process.exitCode = 1;
  }
}
