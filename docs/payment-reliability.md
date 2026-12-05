# Payment Reliability And Financial Controls Testing

This is an internal test run by the project, not an independent audit or a
production certification. All money is synthetic. **External settlement is
simulated** wherever a provider appears; nothing here reached a bank, card or UPI.

## Run Record

| Item | Value |
| --- | --- |
| Date | 5 December 2026 |
| Code | Commit `1b65a7be607f385841d300a1616b65c5e3b3ed92`, clean checkout |
| Runtime | macOS (Darwin 27.2.0, arm64), Node 20.19.6 |
| Database | PostgreSQL 18.3, disposable local cluster, a separate schema per scenario |
| Full suite (`npm test`) | 530 passed, 0 failed, 0 skipped |
| Browser journeys (`npm run test:browser`) | 5 passed |
| Demos (`npm run demo:reliability`) | 56 of 56 checks passed ([output](evidence/demo-output-1b65a7b.txt)) |
| Reliability tests (`npm run test:reliability`) | 16 passed ([summary](evidence/test-summary-1b65a7b.txt)) |
| Dependency audit (`npm audit`) | 0 known vulnerabilities |
| Not run | CI's Node 22/24 and PostgreSQL 16 matrix, hosted deployment, real provider |

## Reproduce

Use a disposable PostgreSQL database whose user may create and drop schemas.

```bash
export DATABASE_URL=postgresql://rail:rail_dev_password@127.0.0.1:5432/rail
```

```bash
npm run demo:reliability
```

```bash
npm run test:reliability
```

The scenarios generate their own secrets and keys, start the real HTTP handler,
and drop only the schema they created. Source: [`reliability.ts`](../src/demo/reliability.ts)
and [`paymentReliability.test.js`](../test/paymentReliability.test.js).

How failures are produced:

- **Lost response:** the handler finishes, including `COMMIT`, then the socket is destroyed instead of writing the reply.
- **Crash:** a separate Node process sends itself `SIGKILL` after the wallet debit, after the ledger insert, after an outbox insert, immediately before `COMMIT`, or after the commit.
- **Contention:** two HTTP requests run together on separate pooled PostgreSQL connections. Competition is decided at authorization, where funds are reserved.

## Demo Results

| Scenario | Expected | Observed | Result |
| --- | --- | --- | --- |
| Normal INR 250 payment from INR 1,000 | Hold, then INR 750 posted, one ledger pair, one event | As expected | Pass |
| Response lost after commit, retried after server restart | Original `leg_pay_lost_0001`; no row changes | As expected; five concurrent retries also resolve | Pass |
| Same key, same authorization, new amount | Rejected | `401 auth_txn_mismatch` | Pass |
| Same key, separately authorized new amount | Rejected, nothing posted | `409 idempotency_key_reused`. The new authorization keeps INR 300 held until used or expired | Pass |
| Same authorization, new key | Rejected | `409 payment_already_executed` | Pass |
| Event delivered twice | One consumer effect, no money change | As expected | Pass |
| Two INR 750 payments together | One succeeds | One accepted, one `409 insufficient_funds`; INR 250 left | Pass |
| Two INR 400 payments together | Both succeed | Both accepted; INR 200 left | Pass |
| Killed before commit (four points) | No partial effect; retry posts once | As expected | Pass |
| Killed after commit | Payment survives; retry resolves it | As expected | Pass |

## Checklist Mapping

"R:" is a test in `paymentReliability.test.js`; other names are files in `test/`.

| Area | Result | Evidence (test names) | Scope and limitations |
| --- | --- | --- | --- |
| Payment lifecycle | Pass | R: `reliability scenario: normal-payment`, `controls: missing, forged and expired...`; postgres: `database commit guards reject incomplete or mismatched payments` | |
| Reservations: create, consume, expire | Pass | R: `missing, forged and expired...`, `execution racing expiry...`; postgres: `concurrent authorization reads and sweeps release expired reservations exactly once` | The race test asserts a consistent outcome for each attempt; it does not require both winners to occur in a given run |
| Reservations: user cancellation | Out of scope | | No cancel endpoint. Holds end by execution, expiry or owner recovery |
| Amounts and limits | Pass | R: `amount, balance, currency, lifetime and receiver boundaries`; validation | Integer minor units only |
| Double-entry ledger | Pass | R: `assertBooks`, `wallet totals follow the ledger...`; postgres: `wallet equations prevent unrecorded credits...`, `historical cross-currency ledger pairs...` | |
| Idempotency and replay | Pass | R: `lost-response`, `each wallet has its own idempotency keys...`; postgres: `concurrent authorization retries reserve once...`, `lost-response replay reaches the engine through HTTP after authorization expiry` | Keys are per wallet; see below |
| Concurrent spending | Pass | R: `contention` | |
| Atomicity and crash recovery | Pass | R: `crash`; postgres: `terminating the transaction connection before commit...`, `payment, token usage, ledger, events and replay result commit atomically...` | Database server crash not run |
| PostgreSQL serialization retry | Out of scope | | Rail uses explicit row and advisory locks and does not auto-retry transactions |
| Outbox recovery | Pass | R: `a worker killed after sending redelivers...`, `event retention removes only old...`; postgres: `outbox leases exclude parallel workers...`, `outbox retries end in dead letters...` | The idempotent consumer is a test consumer; real receivers must deduplicate |
| Outbox ordering | Out of scope | | Ordering is not guaranteed to consumers |
| Access and isolation | Pass | R: `other users and expired sessions...`; postgres: `online evidence status endpoint filters ownership...`; routeQuotas | |
| Audit trail: trace, edit guards, tamper detection | Pass | R: `a payment is traceable...`; auditBatches | A database administrator can disable triggers; audit roots are not anchored externally |
| Audit trail: acting credential | Pass | R: `a payment is traceable...`, `offline sync settles good items...` | Rows created before this change have no actor; event processing is recorded as delivery state only |
| Secrets in logs | Pass | R: `other users and expired sessions...logs hold no secrets` | Covers the exercised routes only; transaction IDs and idempotency keys are logged |
| Reconciliation | Pass | R: `reconciliation reports seeded wallet, reservation, ledger and event mismatches` | Does not compare agent budgets or provider state |
| Recovery under load | Pass (limited) | R: `concurrent payments reconcile while delivery times out and recovers` | 21 payments; delivery timeouts only. No database outage, throughput or latency claim |
| Offline spending | Pass (server side) | R: `offline sync settles good items...`; postgres: `PostgreSQL offline reservations reject invalid amounts...` | See offline guarantees below. Mid-batch process crash not run |
| Provider outcomes (**simulated** settlement) | Pass | ownerPasskeys: `simulator ...`, `Stripe callbacks ...`, `Stripe declined payments are cancelled...`; stripeProvider | Local simulator and fake Stripe transport |
| Real provider settlement | Not run | | No sandbox account |
| Refunds and reversals | Out of scope | | Not implemented |
| Agent mandates | Pass | agentAuthority, sharedBudgets, ownerPasskeys | Provider proposals recheck policy before submission |

## Contracts Worth Knowing

- **Idempotency keys belong to a wallet.** Two wallets may use the same key. A wallet that reuses its own key with different terms is rejected.
- **Transaction IDs are global identifiers.** Use random values such as UUIDs. A taken ID causes a rejection, never a transfer. The `rail_agent:` prefix is reserved.
- **Replay window:** committed replay records have no expiry. Retry with the original payload and key.
- **Actors:** new authorizations and executions record the method used (owner session, wallet API key fingerprint, offline sync service and device, agent credential, or trusted library). Rows created earlier have none. This is not proof that a human was present.
- **Offline guarantees:** nothing is enforced while disconnected. At sync Rail checks the token's wallet, device, currency, remaining cap, expiry and a live authorization. Holds taken at authorization prevent overspending the wallet. Authorizations last 5 minutes unless `ttlSeconds` (60 to 345600) is requested; the hold lasts as long.
- **Declined Stripe test payments** that still need an action one hour after submission are cancelled at Stripe. Allowance is released only after Stripe confirms.
- **Logout-all** deliberately cancels approved provider payments that have not been submitted and releases their allowance.
- **Retention:** `RAIL_EVENT_RETENTION_DAYS` lets the sweep delete old delivered progress notifications. Completion events, control history, dead letters and provider jobs are kept.
- **Upgrades:** the migration builds running ledger totals once while briefly blocking ledger writes. Run it as a release step.

## Defects Found And Fixed

Found by the project's own code review, fixed in commit `aaf9134`.

| Defect | Change |
| --- | --- |
| One unusable item rejected a whole sync batch | Items succeed or fail individually (HTTP 200); malformed batches are still rejected whole |
| Offline authorizations could not outlive 5 minutes | Optional `ttlSeconds` |
| Worker with no provider targets cancelled approved payments | Job stays pending |
| Declined Stripe test payments could hold allowance indefinitely | Cancelled after a waiting window |
| Human payments did not record who acted | Actor recorded and immutable |
| One wallet could claim another's idempotency key | Keys separated per wallet |
| Commit checks re-summed a wallet's whole ledger | Running totals; reconciliation still re-sums |
| Progress events accumulated forever | Opt-in retention |
| Insufficient funds and unknown receiver returned 500 | 409 and 422 |
| Holds could be created for a receiver in another currency | Refused at authorization |
| Authorization retries dropped timestamp milliseconds | Original timestamps returned |
| Agent proofs rejected any clock lead | Up to 5 seconds accepted |
| Sync returned raw internal error text | Stable error codes |
| Unknown-user login skipped password hashing | Hashes anyway |
| Offline tokens issued for missing wallets or wrong currency; expiry used application time | Validated; database time |
| Rate-limit windows could reset early; old buckets never removed | Fixed; pruned by the sweep |
| Reconciliation did not check completion events | Reports `missing_payment_event` |
| Owner console hid checkout terms and mis-scaled some currencies | Shown; scaled per currency |
| Failed serverless start was cached; noisy connection logging | Retried; removed |

## Remaining Limits

- Real provider and hosted acceptance have not run.
- No user cancellation of holds, refunds, reversals or consumer ordering guarantee.
- Completion events are retained indefinitely.
- No performance measurement was taken for the ledger-total change.
