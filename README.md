# Rail

![Rail: Agent payments. Owner authority.](docs/assets/rail-banner-v3.png)

[![Rail CI](https://github.com/InsaneCoder789/Rail/actions/workflows/ci.yml/badge.svg)](https://github.com/InsaneCoder789/Rail/actions/workflows/ci.yml)

**A payment-governance backend for AI agents and people.**

Rail separates requesting a payment from having permission to execute it. People
authorize their own transfers; agents act within owner-defined permissions. Both
paths use the same accounting, replay protection and audit foundations.

## Human And Agent Payments

**For people:** an authenticated user requests an exact payment authorization,
then executes the matching transfer. Retry protection prevents the same request
from moving money twice. The offline-aware path adds pre-issued, device-bound
spending tokens and reconnect synchronization. It still requires a valid stored
payment authorization; an offline attempt is not confirmed bank or UPI settlement.

**For agents:** a scoped credential and signed proof identify the requester. Rail
checks the owner's mandate, permitted recipient, currency and shared allowance,
with exact passkey approval where required. Internal wallet transfers use the
transaction engine; provider proposals require exact owner approval and a separate
signed execution request. That provider path currently runs against a local
simulator, not a real bank or payment provider.

## Our Approach

- **Authority stays with the owner.** Scoped credentials, merchant restrictions,
  shared budgets and passkey approvals are enforced outside the AI model.
- **Approval binds the actual payment.** Frozen terms and request fingerprints prevent
  an approved amount, recipient or funding reference from being silently substituted.
- **Failures must not invent financial outcomes.** Internal transfers commit atomically;
  uncertain simulated provider submissions retain their holds and are reconciled
  against the original operation rather than blindly submitted again.

Rail builds on existing payment infrastructure; it does not claim to invent agent
payments or replace banks, UPI or card networks.

```mermaid
flowchart LR
    Owner[Owner permissions and approvals] --> Checks[Agent identity, terms and allowance checks]
    Agent[Signed agent request] --> Checks
    Human[Human or offline-token request] --> HumanChecks[Human and offline authorization checks]
    HumanChecks --> Internal[Atomic internal wallet transfer]
    Checks --> Internal[Atomic internal wallet transfer]
    Checks --> Approved[Owner-approved provider proposal]
    Approved --> Queue[Durable execution queue]
    Queue --> Simulator[Local provider simulator]
    Simulator --> Outcome[Reconcile outcome and allowance]
```

## What Works Today

| Area | Current Scope |
| --- | --- |
| Internal execution | PostgreSQL transactions coordinate wallet balances, ledger entries, replay results and protected evidence |
| Provider execution | Opt-in local simulator with durable jobs, lease-fenced outcomes, protected receipts and crash/reply-loss recovery |
| Stripe test mode | Adapter, signed callback inbox, worker and cancellation of declined payments, tested against a fake transport only |
| Still ahead | Real provider sandbox acceptance and live settlement |

**An internal ledger entry or simulated success is not bank, card or UPI settlement.**
ML remains advisory/shadow evaluation; audit commitments do not establish on-chain
settlement. Unknown simulated outcomes may remain held pending investigation.

## Local Setup

Use Node.js 22 or 24, npm, and a disposable PostgreSQL 16+ development database.
Do not point demos or tests at live funds.

```sh
npm ci
docker compose up -d postgres
export DATABASE_URL=postgresql://rail:rail_dev_password@localhost:5432/rail
export RAIL_SIGNING_SECRET="$(openssl rand -hex 32)"
npm run migrate
npm test
```

Compose credentials are development defaults. Database tests need `DATABASE_URL`;
skipped integration tests are not acceptance evidence. `npm test` builds the code.
For server secrets, key rings, origins and passkeys, follow the
[deployment guide](docs/DEPLOYMENT.md). `.env_example` contains placeholders.

## Try The Flow

Run a self-cleaning internal-wallet example in an isolated temporary schema:

```sh
RAIL_DEMO_MODE=true npm run demo
```

The [three-agent walkthrough](docs/AGENT_SIMULATORS.md) demonstrates shared-budget
contention and replay. The [provider lifecycle guide](docs/PROVIDER_PAYMENTS.md)
explains simulator queueing, crash recovery and its deliberate safety limits.
The opt-in [owner console](docs/OWNER_CONSOLE.md) uses real APIs and passkey
ceremonies at `/demo/owner` outside production.

## Failure Demos

Each command runs the real HTTP API against a temporary PostgreSQL schema with
synthetic wallets, prints balances and ledger entries, and fails if any check does.
Nothing is externally settled.

```sh
npm ci
docker compose up -d postgres
export DATABASE_URL=postgresql://rail:rail_dev_password@localhost:5432/rail
```

| Demo | Command | Expected | Observed |
| --- | --- | --- | --- |
| Normal payment | `npm run demo:reliability -- normal-payment` | INR 1,000 pays INR 250; INR 750 left, one ledger pair | Pass |
| Lost response and retry | `npm run demo:reliability -- lost-response` | Retry returns the original payment; no second debit; changed amount rejected | Pass |
| Two payments, one balance | `npm run demo:reliability -- contention` | Of two INR 750 payments one succeeds; two INR 400 payments both succeed | Pass |
| Process killed mid-payment | `npm run demo:reliability -- crash` | Before commit nothing partial remains; after commit the retry resolves it | Pass |

What the lost-response demo shows:

| State | Payer available / held | Merchant | Ledger entries |
| --- | --- | --- | --- |
| Before | INR 1,000 / 0 | 0 | none |
| Committed, reply dropped | INR 750 / 0 | INR 250 | debit 250, credit 250 |
| After retry | INR 750 / 0 | INR 250 | the same two |

### Evidence

Recorded on 5 December 2026 from a clean checkout of commit `1b65a7b`, using
Node 20.19.6 and a disposable PostgreSQL 18.3 database.

| Run | Command | Result |
| --- | --- | --- |
| Failure demos | `npm run demo:reliability` | 56 of 56 checks passed |
| Reliability and controls tests | `npm run test:reliability` | 16 of 16 passed |
| Full backend suite | `npm test` | 530 of 530 passed, none skipped |
| Browser passkey journeys | `npm run test:browser` | 5 of 5 passed |
| Dependency audit | `npm audit` | 0 known vulnerabilities |

Excerpt from the [full demo output](docs/evidence/demo-output-1b65a7b.txt):

```text
PASS  client sees no first response
      expected "response lost"
      observed "response lost"
PASS  retry after restart resolves the original
      expected [200,"accepted","leg_pay_lost_0001"]
      observed [200,"accepted","leg_pay_lost_0001"]
PASS  one balanced ledger pair
      expected ["credit:merchant:25000","debit:payer:25000"]
      observed ["credit:merchant:25000","debit:payer:25000"]
```

Amounts are in paise. See the [test summary](docs/evidence/test-summary-1b65a7b.txt)
and the [payment reliability record](docs/payment-reliability.md) for scope,
test mapping and limitations. This is internal testing, not an independent audit.
CI's Node 22/24 and PostgreSQL 16 matrix has not run on this commit.

## Verification And Documentation

Node 22/24 CI jobs publish full-suite results, duration and informational coverage.
TAP, JUnit, LCOV and JSON artifacts are retained for 14 days. Coverage describes
observed compiled modules, not production readiness or real-provider acceptance.

- [CI workflow and published runs](https://github.com/InsaneCoder789/Rail/actions/workflows/ci.yml)
- [Payment reliability and financial controls testing](docs/payment-reliability.md)
- [Detailed technical overview](docs/README.md)
- [Living project report](docs/PROJECT_STATUS_REPORT.md)
- [Agent proof-of-possession contract](docs/AGENT_PROOF_OF_POSSESSION.md)
- [Shared budget controls](docs/SHARED_BUDGETS.md)
- [Security review and remaining risks](docs/SECURITY_REVIEW.md)

Rail is a student-built engineering project, not a licensed settlement service
or a production security certification.

## License

Copyright (c) 2026 Rohan Chatterjee. **All rights reserved.** See [LICENSE](LICENSE).
The source is visible for review, but no permission to use, copy, modify or
distribute it is granted without written permission from the copyright holder.
