# Phase 6 gate: polish

The spec sets no gate for this phase. The seven conditions are our proposal (`docs/phase-6-plan.md` §4). Checked on 2026-12-24 on synthetic data.

**Result: not passed.** Six of the seven conditions hold. Condition 6 does not: every speed budget is met except the simulation's. On the build machine a run of 10,000 paths on three threads took 2.07 to 2.96 s against 2 s. The features, the review and its fixes are done; what is left is to run the bench on your server, or to accept a slower budget.

Not claimed: an import of a real bank's file, an install on a real phone, or a real Tailscale certificate. See [What only you can check](#what-only-you-can-check).

## How it was met

Conditions 1 to 5 run in `apps/api/src/polishGate.test.ts`, through the HTTP API.

| # | Condition | Result | What was checked |
| --- | --- | --- | --- |
| 1 | Reports equal the plan page, each CSV equals its page | Met | Ten years, 120 months: every category and month of the spending report, every bucket of the income report and every category of the cash flow, against the plan page's own cells. Every cell of the five reports' CSV files (spending by category and by payee), over ten years and twelve months, unfiltered, by account and by tag |
| 2 | The Sankey balances | Met | To the cent, for the whole range, each year and each month, and under an account and a tag filter for the range and each year. What enters each node leaves it, and what is left over is the ledger's own difference |
| 3 | OFX after CSV adds nothing, undo restores | Met, after a fix | A bank and a brokerage account. After an undo the ledger, trades, lots, positions, prices and balance are what they were. See [below](#what-the-gate-found) |
| 4 | Scheduled restore check | Met | The nightly loop made an encrypted backup of the ten years, restored it and passed; Settings' data shows it. A wrong passphrase shows as failed; 40 days without a passed check as overdue. The clock is simulated |
| 5 | Installs in Chromium, no financial data cached | Met | Chromium lists no install error for the built app. After every page was opened, the service worker's cache, IndexedDB, local and session storage and the browser's profile on disk held no API response, account name or payee |
| 6 | Speed | **Not met** for the simulation | [Measurements](#measurements) |
| 7 | Review and fixes | Met | Two reviews by agents who built none of it, 13 findings, all fixed: `docs/phase-6-plan.md` §7. Afterwards every suite of every package and the gate suites of all phases passed on the merged branch, the long Phase 5 gate included |

The ledger is 65,049 generated transactions over ten years, plus 4,000 rows of the odd kinds: split lines without a category, hidden categories, goals with a linked account, reversals, rows without a payee.

Also done by hand, not part of the suite:

- **An install.** Chromium 159 installed the built app through its developer protocol and opened it at the dashboard, in a window of its own once that was chosen for it. The browser fired its install prompt event and the app showed its button. The browser's own dialog was not clicked.
- **The containers.** The app, worker and backup images were built from this code on local base images, and the whole stack ran with a new database: sign-up with a second factor over HTTPS, an OFX import, a report. With one CPU allowed, the worker chose one simulation thread.
- **A real night.** In that stack the backup service, on its own schedule and the real clock, wrote the encrypted backup at 15:00 UTC, promoted it to monthly, restored it into a throwaway database, passed and dropped the copy. The app showed both, and the container stayed healthy.

## What the gate found

- **A purchase dated differently by the bank's two files came in twice.** The design says an OFX row is recognised within 5 days. Against the rows of a CSV file the code asked for the same day. Now a row of the same amount and a similar text up to 5 days away is listed as "probably there" and left out, unless you ask for it. The review extended this to the feed's rows and to a CSV imported after a statement. Before the statement's first day it applies only where one row can be meant, so look at the preview there.
- **The backup container could fail its first start** and work on the second: Docker makes the status folder as root for the web container, sometimes after the backup had taken over its folder. It now makes that folder itself.

## Measurements

A 4-processor virtual machine with no other builder at work, Node 22, Postgres 16; load average 0.7 to 1.1 before the database runs and 0.7 to 3.3 before the simulation runs, which follow each other. The speed of the host varies by up to about 2×. The database and simulation figures were taken again after the fix round, at a load of 1.2 to 1.6, and are in the last paragraph below the table.

| What | Budget | Measured | |
| --- | --- | --- | --- |
| Plan page, 6 and 24 months | 400 ms | 236 and 208 ms | met |
| Dashboard | 500 ms | 380 ms | met |
| Any report, 12 months | 250 ms | 3 to 71 ms | met |
| Any report, 120 months | 500 ms | 12 to 394 ms | met |
| One cell's list | 50 ms | 5 ms | met |
| Import of 5,000 rows | 10 s | 5.0 s | met |
| Grid, first paint after the data | 500 ms | at most 146 ms | met |
| Grid, longest task while scrolling | 50 ms | 45 ms | met, narrowly |
| Grid, edit to new totals | 600 ms | at most 334 ms | met |
| Simulation, one thread, per path-year | 5 µs | 4.10 and 4.05 µs in the bench; one of six `PERF=1` rows missed, at 6.40 | not reliably |
| Simulation, three threads | 2 s | 2.09 to 2.77 s in six `PERF=1` rows; 2.07 and 2.44 s in the bench | **missed** |

A second simulation on threads that already run took 1.5 and 1.7 s. Starting the threads is therefore part of the miss. After the fix round the bench gave 6.59 and 5.66 µs, 2.96 and 2.83 s, and 2.05 and 1.94 s on running threads; in `PERF=1` 4 of 9 checks failed, all four of them times (6.63 and 5.98 µs, 2.79 and 2.38 s). The engine did not change in between. Every database budget was met again: plan page 257 and 253 ms, dashboard 428 ms, reports at most 69 ms over 12 months and 393 ms over 120, one cell 5 ms, import of 5,000 rows 6.3 s. Whether your server meets the budget is open: run the bench there.

The grid was measured in headless Chromium at 1280 and 390 px, normal and compact, 100 categories by 24 months, 24 page loads.

## Run it again

```bash
pnpm install && pnpm --filter @meridian/web build
export TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/meridian_test
pnpm --filter @meridian/api exec vitest run src/polishGate.test.ts
pnpm --filter @meridian/db bench
pnpm --filter @meridian/retirement bench
PERF=1 pnpm --filter @meridian/retirement exec vitest run src/node/perf.test.ts
```

Condition 5 needs a browser and is skipped without `PLAYWRIGHT=<folder of the playwright package>`. Condition 4 is skipped where `pg_dump`, `psql`, `openssl` or `gzip` is missing.

## What only you can check

- **A real OFX or QFX file from each institution.** All files here are written by hand from the design. The signs of a sale's units and a buy's total rest on few sources (`docs/phase-6-plan.md` §5). Look at the preview before the first import.
- **The install on your phone,** where the certificate must be trusted, and the Tailscale certificate in Caddy.
- **The simulation's speed** on your server.

## Known limits

- An undo takes back what an import created. It also puts back rows the import changed, unless they changed again since. It does not take back securities the import added, or split lines and hand-picked lots that a change dropped. Imports made before the fix round kept no former values. A positions CSV imported before this release cannot be undone.
- A bank that uses a transaction id again for the same amount and text within 5 days is read as correcting the date. The preview marks such a row "will be changed".
- The restore check restores into a throwaway database on the same server. It proves that the file decrypts and restores, not that a new server can be built from it.
- The CPU limit of a container was tried on cgroup version 1; version 2 is covered by test files only.
- The tag filter does not apply to net worth.
