# Completion plan

What was built between 2026-12-23 and the hand-over, and what is left for the owner. The spec stays the source of truth; each phase's own plan (`docs/phase-N-plan.md`) holds its binding decisions.

## Where the project stands

| Phase | State |
| --- | --- |
| 1 Foundation and ledger | Built. Gate suite passes on synthetic data. |
| 2 Spending plan | Built. Gate suite passes. |
| 3 Investments | Built. Gate suite passes on a synthetic brokerage account. |
| 1 to 3 audit fixes | Done (2026-12-24): two rounds and a final check, `docs/audit/phases-1-3/README.md`. |
| 4 Retirement planner v1 | Done (2026-12-24). The gate suites pass on synthetic households (`docs/phase-4-gate.md`), after two independent reviews whose 13 findings are fixed (`docs/phase-4-plan.md`). The outside-calculator comparison and the Social Security figures are the owner's to check. |
| 5 Retirement planner v2 | Done (2026-12-24). The gate passes on synthetic households (`docs/phase-5-gate.md`), after two independent reviews whose 9 findings are fixed (`docs/phase-5-plan.md` §7). The figures the gate document marks as not primary are the owner's to confirm. |
| 6 Polish | Built, reviewed and fixed (2026-12-24): two independent reviews, whose 13 findings are fixed (`docs/phase-6-plan.md` §7). The gate suite passes on synthetic data. The gate is passed (`docs/phase-6-gate.md`): the simulation's speed, the last condition open, meets its budget on the build machine since the engine was made faster (`docs/phase-6-plan.md` §9). |
| Improvements after the hand-over | Done (2026-12-26): syncs during a study, subscriptions told apart, warnings before unsaved edits are lost, checks on GitHub, recovery on a new server, complete undo, more bank CSV layouts, the history of another app, the combined retirement study and a deeper Roth search. Reviewed, fixed and checked again. The two faults that check left open, a Roth study without an answer and a purchase added twice at the end of an imported history, are fixed, reviewed and verified as well: `docs/improvements.md`. |

## Work, in the order it was done

**W1. Close the Phase 1 to 3 audit.** Done; what stays open and why is in `docs/audit/phases-1-3/README.md`. It covered: batch b8 (items 12, 13, and the "Can't reach Meridian" notice that stays after the API is back); batch b9 (items 03, 08, and the trade-price fallback that ignores splits); batch a9 (two low items: the memory cost of `--enable-source-maps`, and the a9-02 stack test's fixture sources left on disk); the nightly-backup test that fails near midnight UTC. Then the final verification and `docs/audit/phases-1-3/README.md`.

**W2. Finish Phase 4.** Done. Step 30: the retirement pages, including `settings.*` issues going to the run-settings form instead of the People step. Step 31: the gate (`apps/api/src/retirementGate.test.ts`, `docs/phase-4-gate.md`). Then independent reviews and a fix round.

**W3. Phase 5, retirement planner v2.** Designed while W1 and W2 run; built only after the Phase 4 gate passes. IRMAA, ACA premiums and subsidy, Colorado income tax, bracket-filling and proportional withdrawal orders, the Roth conversion optimizer, the claiming-age grid, the safe-spending and earliest-retirement solvers, sensitivity, scenario comparison with a "what changed" summary. Gate: optimizer results reproduce under a fixed seed and beat the naive strategy on the test scenarios, or the result explains why not.

**W4. Phase 6, polish.** Built after the Phase 5 gate. The six reports with filters and CSV export, the cash-flow Sankey, OFX/QFX import, PWA install, scheduled monthly restore test, performance of the grid and the simulations.

**W5. Whole-spec check.** Done (2026-12-24). Four reviews checked the ledger, plan and investments, the retirement planner, the running app as a new owner, and security; their 20 findings are fixed and a further check found each of them gone (`docs/phase-6-plan.md` §8). The one question that check left open, a brokerage's past net worth, was fixed afterwards. It covered: every sentence of the spec against the code, the containers built and run with Docker Compose, every page opened in a browser, a final fix round, README and CLAUDE.md made true.

## What only the owner can do

The phases' gates are met on synthetic data by automated suites. They are not claimed as met on real data. In this order:

1. **Set up the server:** README, "Quick start (home server)", steps 1 to 4. Give it a name the devices find, generate the secrets, create the owner account at once, make and check a first backup.
2. **Keep `SECRETS_KEY` and `BACKUP_PASSPHRASE` off the server,** and set an off-site copy of the backups (`BACKUP_COPY_CMD`). They are what a new server is set up from (README, "Moving to a new server, or starting again after a loss").
3. **Trust the certificate and install the app** on each phone and computer (README, "Install the app"). Neither this nor the Tailscale certificate was tried on a real device.
4. **Connect SimpleFIN** and check three months of real transactions for duplicates and transfer pairing (the Phase 1 gate).
5. **Try one real file of each kind you will import:** bank CSV, OFX or QFX, positions, trades, and the history of your current app. After the first syncs that follow such a history, answer what Transactions asks about its last days (README, "Bank sync"). Read the preview before importing. Schwab's positions layout was built from a constructed sample.
6. **For each brokerage, import the trade history with its deposits,** before or after connecting it. Then compare the account with its statement on a chosen date, on Investments > Reconcile (the Phase 3 gate).
7. **Prices:** decide whether to use Tiingo (`PRICE_PROVIDER`, a free key). Without it, values come from statements, trades and prices you type.
8. **Budget one full month** here beside the current app (the Phase 2 gate).
9. **Retirement figures:** confirm those that `docs/phase-4-gate.md` and `docs/phase-5-gate.md` list under "Figures you must confirm", first whether Roth conversions count toward Colorado's subtraction. Answer the questions in the Phase 5 document if a default does not suit you.
10. **Compare a plan with an outside calculator** (`docs/phase-4-gate.md`, "Compare with an outside calculator").
11. **Measure the simulation on the server** (README, "Commands"). The budget is met on the build machine only.

## Open

- What each phase leaves out on purpose is under "Known limits" in its gate document and "Deviations" in its plan; the limits of the two last fixes are in `docs/improvements.md`, "Combined retirement study", 3, and import lane, 4.
- Move to Zod 4, as a project of its own. The advisory GHSA-mrhx-c7xc-m3w5 against Zod 3 is fixed only there. The request guards bound it: only a signed-in member can send enough to matter (phase-1 plan, decision 117). Two of that decision's reasons to revisit it have come true: the scenario routes exist, and the history import accepts 30 MiB instead of 12. The move changes every contract in `packages/shared` and `fastify-type-provider-zod`. Renovate's pull request for it was closed on 2026-12-29, and Renovate will not propose that update again.

## Working rules for changes

1. Work on a branch and open a pull request: the checks run there and again on `main`. The long gate runs weekly, and by hand from the repository's Actions page.
2. Stage by explicit path. Never commit secrets or `.env`.
3. Tests first or alongside. Money, tax and matching logic needs hand-calculated cases with the derivation in a comment. An expected value is never changed to match the code without a derivation. Never skip or weaken a test to get green.
4. Before each push: `pnpm typecheck`, `pnpm lint`, the suites you touched, and `pnpm --filter <app> build` when an app changed. Web changes are also checked in headless Chromium, at desktop width and at 390 px.
5. Database suites need a local Postgres 16 and `TEST_DATABASE_URL` (README, "Commands"); each makes its own throwaway database. Long suites can be split (`npx vitest run --shard=1/2`).
6. Generate a migration only on a tree that has just merged `main`.
7. No figure from memory. (www.irs.gov, www.cms.gov, www.medicare.gov, aspe.hhs.gov and tax.colorado.gov are reachable since 2026-12-24; www.ecfr.gov refuses automated requests.) Every external figure names its source and carries a `verification` mark (`primary`, `secondary` with two named sources, or `unverified`). Automated requests never pretend to be a browser.
8. Record what was built, and anything built differently from the design, in the phase's plan document.
9. Keep `zod` on 3.x; the `deepmerge` advisory is accepted (phase-1 plan, decisions 117 and 118).
10. Dependency updates come as pull requests from Renovate (`renovate.json`); it merges nothing itself. It proposes a release once it is seven days old, and a fix for a known vulnerability at once. Small ones are grouped. Big jumps wait on its Dependency Dashboard issue until they are ticked there. Postgres stays on 16 and Zod on 3.
