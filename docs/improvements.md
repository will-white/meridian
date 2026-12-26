# Improvements after the hand-over

What was improved once the app was complete against its spec, and the decisions taken on the way. One section per lane.

## App lane

### 1. Bank syncs during a study

The worker now runs two jobs side by side over the one Postgres queue: a simulation or a study in one lane, any other job in the other (`JOB_LANES`, `packages/db/src/services/jobs.ts`; `startRunner`, `apps/worker/src/runner.ts`). There is no migration and nothing to set.

Decisions:

- *Two lanes, each one job at a time.* So two simulations never share the processors, and two jobs that write the ledger never overlap. A new job type is quick unless it is listed in `SIMULATION_JOB_TYPES`.
- *A price fetch and a sync still wait for each other*: both are quick jobs. A price run can take minutes when the provider's pace is slow.
- *The stale sweep leaves alone the jobs its own worker holds.* It used to run only between jobs. Now it runs while a study goes, and a study silent for two minutes on a slow machine, or half an hour old, would have been taken for a dead worker's and started a second time.
- *The heartbeat file carries the time of the lane that has been silent longest*, so the container still turns unhealthy when one lane is stuck.
- *Stopping waits for both lanes*, within the same four seconds. A study goes back to the queue without losing its attempt. A sync that needs longer is left to the stale sweep, as before.

Tests: `apps/worker/src/lanes.test.ts`, eight cases on a real Postgres: a sync and the detection it queues during a study; one simulation at a time; ledger jobs one after another, with the dedupe key; the sweep; a crash in both lanes; a stop with both lanes busy; cancelling a study during a sync; the heartbeat.

Live run (2026-12-25): the built API and worker, Postgres 16, the ten-year ledger, a sync of 3,000 new rows from a fake Bridge over HTTPS, and the Roth conversion study (98,000 paths, three threads). One run each on a shared 4-processor machine, so read small differences as noise.

| | One job at a time | Two lanes |
| --- | --- | --- |
| Wait of a sync asked 2 s into a study | 25.4 s, until the study ended | 3.2 s, the queue's 5 s poll |
| The sync itself, alone and during a study | 3.5 s, not possible | 2.7 s, 5.1 s |
| The study alone, and with the sync | 26.8 s, 27.7 s | 20.9 s, 22.3 s |
| Plan page during the study, median and p90 | 206 and 398 ms | 216 and 268 ms; with the sync 211 and 250 ms |
| Dashboard during the study, median and p90 | 576 and 935 ms | 546 and 677 ms; with the sync 539 and 640 ms |
| Worker memory, highest | 437 MB | 438 MB |
| Connections to the database, API and worker | at most 5 | at most 6 |

With nothing running the plan page took about 100 ms and the dashboard 210 to 220 ms at the median: a study slows the pages on a machine with four processors, as it did before, and a sync beside it does not add to that. Cancelling a study during a sync took 0.3 s. A stop signal with both lanes busy ended the worker in 2.3 s: the study was back in the queue with its attempt, the sync was done.

### 2. Several subscriptions of one payee

Recurring detection fitted one schedule to all charges of a payee, so 10.99 on the 5th and 12.99 on the 20th read as one item of 12.99 twice a month. It now takes a payee's outflows apart (`packages/shared/src/recurringDetect.ts`):

- *By day of month.* An item that fits "twice a month" is two monthly ones when each of its two days keeps its own account, or its own price: the prices of the two days usually differ by 25 cents or more (1% of the price, if that is more), and within a day the price stays put, but for price changes.
- *By price*, when no schedule fits (days close together, such as the 5th and the 8th): each price that recurs to the cent on a month-based cadence, three charges at least. A new price that carries a series on, on its day, belongs to it.
- *By cadence*: what the main schedule leaves over is searched by price again, so a quarterly charge beside a monthly one, or a second subscription begun lately, is found.

Decisions:

- *Money in is never taken apart.* Pay on the 1st and 15th stays one item, also when every second paycheck has a deduction.
- *Two subscriptions at one and the same price on one account stay "twice a month".* Nothing in the data tells them from one that is billed twice; the yearly cost is the same.
- *A payment twice a month at two steady prices reads as two monthly items.* The cost is the same.
- *With two charges at each price nothing is proposed yet.* The third month decides. Before, the wrong item was offered after two.
- *An item you confirmed, paused, dismissed or cancelled stays as it is*, and nothing is suggested beside it for the charges it holds. The same goes for a suggestion whose schedule you set to twice monthly yourself. To have a confirmed twice-monthly item split, delete it on the Recurring page: the next nightly run proposes the two.
- *With two confirmed items of one payee, a new charge goes to the one it fits better*: first by price, then by day (`matchOne`, `packages/db/src/services/recurring.ts`). An item could take the other's charge before, when the prices lay within a dollar.
- *A subscription in a foreign currency*, whose amount moves every month, is still taken apart by day of month, not by price.

Old and new detection compared:

| Ledgers | Result |
| --- | --- |
| Ten-year ledger, two seeds, 36 dates each: 39,582 payee checks | one differs: four purchases of different amounts in one shop, once offered as "twice a month, varying", are no longer offered (the rule on two charges each) |
| Plan, retirement, investment and bank-feed fixtures | no difference |
| Made-up payees, 400 of each kind: one monthly charge with price rises and late posts; a bill whose amount varies; weekly; every other week; pay twice a month; a bill twice a month at one price or varying; a shop at random dates; fares of a few fixed prices | no difference |
| Two monthly charges half a month apart, close prices | two items in 380 of 400, none before. The others: prices less than 25 cents apart, prices that became equal, or too few charges so far |
| Two monthly charges up to 8 days apart | two items in all 400, 83 before |
| A monthly and a quarterly charge | two items in 399 of 400, 19 before |
| A subscription among up to 12 other purchases | one differs: a purchase that had made it "twice a month" is left out |

The ten-year ledger's detection takes about 10% longer in the engine.

### 3. Unsaved edits, on the page itself

Leaving a page with unsaved edits asked already: a link, Back and Forward, closing the tab, Sign out. A form that opens and closes on its own page now asks too (`apps/web/src/lib/unsavedGuard.ts`): **"Discard your changes? They are not saved."**

- *What asks.* The form's Cancel or Close; the button that opened it, pressed again; the button of another row that would take its place; a tab, a filter, a search or a sort that takes the row away it is open under; Escape in a dialog and in the plan cell's menu. The forms: rules, goals, accounts (balance and cash flow), adding a transaction, a row's payee, notes and tags, splits, recurring items, payee names, plan categories and groups (adding and renaming), a cell's rollover, securities with their aliases and merges, positions, trades, lot picks, the asset class of a security, allocation targets, a manual price, the statement to reconcile, what-ifs, passwords, authenticator and passkey, the setup token, the scenario dialogs and the note on a run.
- *What does not.* A form in which nothing was changed, or changed and put back. Searches, report ranges and the options of a study: nothing is lost by them. A plan amount and a provider symbol: Escape puts the old value back, as in a spreadsheet, and anything else saves. A choice next to an empty name (the bucket of a new category).
- *Refusing* leaves the form, its text and the focus as they were. Pressing Escape twice in a row asks twice; the browser would close a dialog on the second.
- *Focus.* When a form closes, saved or not, the focus goes back to the button that opened it; it used to fall to the top of the page. Where that button makes way for the form, the page marks it with `data-opens`.
- *Lost quietly before, now kept*: a name being typed on the Payees page when a default category was saved, and an open security form when another security was archived.
