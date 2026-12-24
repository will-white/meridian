# Audit of Phases 1 to 3

This folder records the audit of the ledger, the spending plan and the investment tracking, and what was done about it. Each file is one batch: what was wrong, what changed and which tests cover it.

## How it was done

1. **First round of audits.** Six audits compared the code with the spec and the phase plans. Batches a1 to a3 and b1 to b4 fixed their findings. The findings' own text is not kept: the first-round sections of those seven files come from the commit messages, which name the findings by the ids `p1-`, `p2-`, `p3-`, `live-`, `sec-` and `web-`.
2. **Second audit.** A container was lost with the findings of the areas not yet fixed. Those areas were audited again: batches a4 to a10 and b5 to b9. Their files hold every finding with a severity.
3. **Independent check of the batches.** A reviewer who had not written the fixes reproduced the reported cases, looked for cases nearby and reported each item as holding, incomplete or a regression, along with new issues.
4. **Second fixing round.** Everything the check reported was judged again from the code, then fixed or rejected.
5. **Final check (2026-12-24).** On the merged branch: every suite, a run of the production bundles in a browser, and another attempt to break the last second-round fixes (b8, b9, a9). It found more defects, listed below.

A finding counts as real only when it was reproduced or shown in the code against the spec. New tests were run against the old code where possible; the records say where they were not.

## Batches

"Fixed" counts first-round findings. For the seven batches without kept findings it counts the ids their commit message names. "Reopened" and "new" are what the independent check reported. All reopened items and all new issues were fixed, apart from the one rejection (a10).

| Batch | Title | First round | Later commits | Fixed | Rejected | Deferred | Independent check |
| --- | --- | --- | --- | --- | --- | --- | --- |
| [a1](a1-serve-and-guard.md) | Serving the web app and guarding the API | aea5d84 | 4722f45 | 10 | 0 | 0 | none reopened, 2 new |
| [a2](a2-auth-users.md) | Authentication and users | 2743204 | 982707d | 9 | 0 | 0 | none reopened, 4 new |
| [a3](a3-sync-core.md) | SimpleFIN sync core | df3a315 | 9a3aef0 | 6 | 0 | 0 | 3 reopened (p1-01 and live-04, one case; live-15), 1 new |
| [a4](a4-sync-parse.md) | SimpleFIN client and response parsing | 875c190 | c23622b | 16 | 0 | 0 | 2 reopened (03, 05), 1 new |
| [a5](a5-ingest-transfers.md) | Ingest, pending replacement, transfers and duplicates | d41b7ac | d303b3f | 13 | 0 | 0 | 3 reopened (01, 02, 11), 2 new |
| [a6](a6-text-rules-accounts.md) | Accounts, payees, rules and text safety | 2f7f675 | cecb86b | 21 | 0 | 0 | 1 reopened (12), 4 new |
| [a7](a7-backup-deploy-secrets.md) | Backups, deployment and secrets | df2a82e | d11789f, 6367284 | 18 | 0 | part of 08 | 2 reopened (10, 13), 3 new; later a test that failed near midnight |
| [a8](a8-ledger-ui.md) | Ledger pages in the web app | b1aac90 | e124894, f88ed24 | 17 | 0 | 0 | 2 reopened (02, 09), 2 new |
| [a9](a9-dependencies.md) | Dependencies | 13bfbb5 | 9019f78 | 2 | 0 | 0 | none reopened, 2 new; the final check found nothing more |
| [a10](a10-conformance-ledger.md) | Phase 1 conformance | e732b7b | 1790afd | 9 | 1 new issue | 0 | 4 reopened (01, 02, 03, 05), 2 new, 1 of them rejected |
| [b1](b1-plan-math.md) | Plan math | 817fd5f | 473d1f8 | 9 | 0 | 0 | 1 reopened (p2-12), 3 new |
| [b2](b2-investment-engines.md) | Investment engines | ff65eb8 | b1cf392 | 4 | 0 | 0 | 1 reopened (p3-09), 2 new |
| [b3](b3-investment-flows.md) | Investment flows and performance | 500dffa | 53b8299 | 4 | 0 | 0 | none reopened, 1 new |
| [b4](b4-import-ui.md) | Import pages | 330bcf4 | 3ed6b39 | 2 | 0 | 0 | none reopened, 2 new |
| [b5](b5-recurring-cashflow.md) | Recurring detection, subscriptions, alerts and cash-flow projection | 23ff0e2 | fd6153f, 06590d0 | 14 | 0 | 0 | 2 reopened (04, 05), none new |
| [b6](b6-investment-views.md) | Investment views | 30a79b2 | bcbd776 | 16 | 0 | 0 | 3 reopened (01, 02, 08), 1 new |
| [b7](b7-plan-ui.md) | Spending plan, goals and dashboard in the web app | 17e4e73 | d6da58f (06) | 13 | 0 | 0 (06 waited for Phase 4) | no earlier check on record; the final check looked at 01, 02, 03, 05, 06, 10 and 13 in a browser and they hold |
| [b8](b8-web-layout.md) | Web app shell, layout and PWA | 4ceba54 | 2f3dc09, final check | 15 | 0 | 0 | 2 reopened (12, 13), 1 new; the final check found 3 more |
| [b9](b9-conformance-plan-investments.md) | Phase 2 and Phase 3 conformance | e978d25, 6712fc0 | fe5f5db, 8e1daab, e402a05, 090028c, final check | 8 | 0 | 0 | 2 reopened (03, 08), 1 new; the final check found 03 still incomplete and 1 more |

The rejected item (a10, "Delete mapping" prompt) had been read on a version from before Recent bank imports existed; the prompt is accurate, and a test holds it. The dependency upgrades for known advisories (2c937a1, 277592c, 82caf86) belong to no batch; phase-1 plan decisions 117 and 118 describe them.

## What the final check found

All fixed; the details are in the "Final check" sections of b8 and b9.

- Undoing one value of a plan cell also overwrote later changes of its other values, and the undo missed a month's counted charges and a payee's default category. It was refused for a deleted group undone twice, and after the plan start had moved later.
- "Why did it change" showed a share split as a price loss and a purchase.
- A page that failed while the database was down stayed failed after it was back.
- An investment account's page was 90 px too wide on a phone.
- Settings had two main headings.

Checks on the merged tree (with the Phase 4 gate): `pnpm typecheck`, `pnpm lint` and `pnpm build` pass. Tests passed: shared 1,061, web 782, retirement 2,258 (13 skipped: the performance budgets, which run with `PERF=1`), db 551, api 456 and worker 159; the gate suites of Phases 1 to 3 are among them. The production bundles ran on a fresh database: the page and every file it refers to answered 200 without a cookie; an owner was created with an authenticator, signed out and signed in; 188 page visits, with the database empty and seeded, in both colour schemes, at 1280 and 390 px, gave no console, page or request error and no page wider than the screen.

## Open items

| Item | Reason |
| --- | --- |
| The gates of Phases 1 to 3 on the household's own data | They need the owner's bank, brokerage and a month of use (`docs/completion-plan.md`, "What only the owner can do"). They pass on synthetic data only. |
| Monthly automatic restore check (a7-08) | The spec puts it in Phase 6. `deploy/restore-check.sh` can be run by hand. |
| Caddy, and any digest, is not pinned in the repository (a7-13) | Decision 80: `.env` can pin every image. Caddy stays on its major tag so that security fixes arrive. |
| Detecting splits from the price feed | Tiingo's `splitFactor` is read and not stored (prices design, OQ6). A split must be in the account's trades. An account known only from statements has no recorded split, so its value can be wrong between the split and the next statement. |
| Undoing a change of the investment income category can be refused | When the former category has left the income bucket since, putting it back would break the setting's own rule. Nothing is changed and the message says why. |
| Undoing deletions made before e402a05 | They recorded only the item, so only the item returns, without its cells or links. |
| Undoing the deletion of a recurring item does not restore its alerts | Alerts are not part of the plan's history. |
| Contrast of text drawn inside charts | Chart labels are painted on a canvas, where the crawl cannot measure them. |
| The retirement pages | Outside this audit. The browser run, the contrast crawl and the outage test here did not open `/retirement`; Phase 4 has its own review. |
| Memory at the peak of a simulation with source maps on | Not measured (a9). The figures in decision 103 come from the bundles run directly, not from running containers. |
| Stacked phone layout for the register | A design change, not a defect: the table scrolls inside its box (b8). |
