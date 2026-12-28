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

In the container: `docker stop` during a study and a detection run ended the worker after 3.4 s with exit code 0. The detection had finished, the study was queued again with no attempt counted, and it ran to its end after `docker start`.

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
- *Import.* A chosen file asks until it is imported: on leaving the page and on switching the kind of file. In an OFX file with several statements, picking another statement asks when something was chosen for the one on screen. Choosing another file does not ask: that is the replacement itself.
- *What does not.* A form in which nothing was changed, or changed and put back. Searches, report ranges and the options of a study: nothing is lost by them. A plan amount and a provider symbol: Escape puts the old value back, as in a spreadsheet, and anything else saves. A choice next to an empty name (the bucket of a new category).
- *Refusing* leaves the form, its text and the focus as they were. Pressing Escape twice in a row asks twice; the browser would close a dialog on the second.
- *Focus.* When a form closes, saved or not, the focus goes back to the button that opened it; it used to fall to the top of the page. Where that button makes way for the form, the page marks it with `data-opens`.
- *Checked* in Chromium at 1280 and 390 px, form by form: opened and closed untouched (no question), half filled and refused, half filled and accepted, by each of its closers, and a link away; the four kinds of import before and after importing. That found the rename form of the category manager wider than a phone; it wraps now.
- *Lost quietly before, now kept*: a name being typed on the Payees page when a default category was saved, and an open security form when another security was archived.

## Operations lane

### 1. Checks on GitHub

`.github/workflows/checks.yml` runs on every pull request and on pushes to `main`: types, lint and build; every package's suite against Postgres 16.16 (16.15 until 2026-12-28), in ten parallel jobs, among them the retirement reference check, the deploy scripts (with the one test that needs root) and the built app in Chromium (it installs, and its profile keeps nothing of the ledger); and the Docker stack with the recovery rehearsal (below). `long-gate.yml` runs the whole Phase 5 gate and that of the combined study (`GATE=full`) weekly, by hand, and when that file changes.

Decisions:

- *Read-only, no secrets.* `contents: read`; the stack job makes its own keys. Actions are named by full commit id, and only GitHub's own are used (checkout, setup-node, cache). `deployStack.test.ts` holds the workflows to this.
- *One place for each version.* Node comes from `.node-version`, pnpm from `packageManager`, Postgres is the release the stack runs; a test compares them with the images.
- *The deploy suites skip themselves without their tools*; their job first proves that `pg_dump`, `psql`, `openssl` and Compose are there.
- *No layer cache for the images.* A build from nothing takes about a minute and is what a new server does.
- *GitHub starts the weekly and manual runs only once the workflow is on `main`.*

### 2. Recovery on a new server

`node scripts/recovery-rehearsal.mjs` plays it with two Compose projects, separate volumes and a copy of the checkout each. It takes its commands out of `README.md`, so a README that is wrong fails the checks. Server A gets an owner and a viewer with authenticators, six accounts, CSV, OFX, trades and positions, lots, a rule, a plan, a goal, a bank feed from a fake SimpleFIN server over https, and a retirement run. It is backed up and destroyed. Server B has the backup file, the two keys and new passwords for the rest. Every table must come back row for row, the answers behind the main pages must be equal, both members sign in with their old authenticators, and the fake bank must accept the decrypted access URL.

It also checks `docker stop` and `start` of each service, the users the containers run as, a processor limit, the off-site copy to a WebDAV server over HTTP (working, gone, and back), a wrong passphrase, a changed one, a lost `SECRETS_KEY`, and a backup four migrations old.

What it and a rehearsal by hand found, now fixed:

| Found | Now |
| --- | --- |
| The README had no steps for a new server, and nothing on a lost passphrase | "Moving to a new server, or starting again after a loss" and "If a key or the passphrase is lost" |
| The steps for a lost `SECRETS_KEY` were one sentence, without the passkeys | The commands in full, and the list of what is done again |
| A wrong passphrase and a damaged file gave the same message, its parts in either order | `restore.sh` tells them apart: only the right passphrase gives gzip's first two bytes |
| A backup made by a `pg_dump` older than its 16.16 server stopped on a 16.15 server (`unrecognized parameter "pg_attver"`) | `restore.sh` leaves out that server-internal mark; no row is touched. The README says to rebuild the backup container with `POSTGRES_IMAGE` |
| The database could count as healthy during its very first start, just before Postgres restarts | The healthcheck asks over TCP |
| The README copied backup files with a plain `cp`; the container's user owns that folder, so without `sudo` it is refused | `docker compose cp`, out of the old server and into the new one, and the rehearsal takes both commands from the README |
| Under cgroup v2 Node already rounds a processor limit down, so 1.5 processors gave one simulation thread and not two | The limit is counted once (`machineParallelism`) |
| No rule kept `.env`, the backups or a checkout's own `node_modules` out of an image build (the Dockerfiles copy named folders, so no secret was in an image) | `.dockerignore`, and one for `deploy/` |

By hand (2026-12-25): a server built from the code of 14 November, 13 migrations, filled in Chromium, with a passkey. Its backup restored under the current code, which applied the four newer migrations; the same passkey signed in on the new server, and 35 pages opened without a console error.

Decisions:

- *Restore before the app starts.* An empty Meridian lets whoever opens it first create the owner, so the README starts only the database and the backup container until the restore is done.
- *Two days are never compared.* Pages say "today", so a run that comes near midnight waits for it to pass.
- *Caddy stays on `caddy:2-alpine`.* The checks now start the stack behind the newest one.

Not covered: a real phone or browser that trusts the new certificate authority, a real SimpleFIN Bridge, and a passkey in the automated run.

## Combined retirement study

### 1. "What works best together?"

A seventh question on Retirement > Decisions. It searches claiming ages, withdrawal order and Roth conversions at once, against the plan as it is (`packages/retirement/src/studies/combined.ts`, migration `0019_combined_study`). The answer page says what to change, what each part does, and what the gain becomes under other assumptions.

How it searches. All pairs of ages, orders and conversion rules come to 1,296 to 14,580 combinations on the test households, before any refinement. The study ran 350 to 655 combinations there:

1. On 1,000 futures: one part at a time from the plan, then from three other pairs of ages (all early, all late, one of each); every pair of order and conversion rule at the best ages; the Roth study's own steps from rule to rule, at the plan's ages and order and at the best; then steps to the neighbours of the best three until nothing gains.
2. On 2,000 futures: the best 20 again, the same steps from there, then finer ones.
3. On the full count: the best eight, the best that loses no future on fewer, and the plan. While a combination that did not run there is ahead of the best that is still allowed, up to four more go, one of each other conversion rule first, at most six times. Then the simpler versions of the leader, those that change fewer parts.
4. The winner and the plan again on 10,000 futures the search has not used. Only these give the verdict and the figures.

Compared with running every combination of the first lists (after-tax wealth; the loss is on fresh futures, against the best choice that any method found):

| Method | G2, 756 combinations | G4, 756 combinations | G3, 2,100 (every second age) |
| --- | --- | --- | --- |
| Every combination of the lists | −14.9% | −31.8% | −14.2% |
| Every combination, then steps | best | −0.7% | −14.1% |
| Successive halving of all combinations | −14.7% | −7.6% | −18.7% |
| Successive halving, then steps | best | −0.7% | −1.9% |
| Several starts, then steps, then finer steps | −2.7% | best | best |
| Pairs of order and conversions at the best ages, then steps, then finer steps | best | best | best |
| **Both starts and pairs, then steps, then finer steps** | **best** | **best** | **best** |

So the lists matter less than the steps after them: the best rules lie between the lists' entries. Starts alone missed G2's best, because order and conversions draw on the same pre-tax money and hide each other's worth.

The gate found two faults in the first version, on the couples G1 and G1m, where it gained less than the Roth study alone. One limit of 700 combinations covered the whole search, and the broad part used it up before the fine steps began; each part now has its own. And many ages of one good conversion rule crowded out a better rule; hence the Roth study's steps, and one more rule in the first lists (below).

Decisions:

- *Against the lucky winner* (and 3 below): the full count decides among the finalists, choices level with the leader (99%, or within 0.1% of what the plan leaves) count as equal, and of equals the one that changes the fewest parts wins. The figures shown are those of the fresh futures.
- *Nothing is recommended that leaves distinguishably fewer futures funded*, as in the other studies; "nothing beats your plan" comes with its reasons.
- *What a part contributes* is shown three ways: alone, added to the others, and its share. The share is the Shapley value, the average of what the part adds over every order of adding it; the shares add up to the whole to the cent.
- *What the answer depends on:* the same choice against the plan with returns a point higher and lower and without IRMAA, marketplace and state tax, on the fresh futures; and at other heirs' rates, with the rate at which it turns. The search is not repeated under them, and the page says so.
- *Three goals:* most left after tax (the default), most income over a lifetime, most futures funded.
- *Claiming ages are whole years*, and a conversion rule is one rule for the whole window. A plan that changes its rule from year to year is not searched.

The gate, `apps/api/src/combinedGate.test.ts`, on the households of `docs/phase-5-gate.md`, passed on 2026-12-26 with the reserve choices of 3 below (15 of 15, 61 minutes on a shared 4-processor machine; the seconds of G1 to G5 are from the run before them, which gave the same answers), and again with the further looks and G7 (17 of 17; G7 in 14 minutes, the others in 81, on a busier machine; no other answer moved): the same document on three threads and on none, the saved scenario's own run with the study's figures, every figure of the page recomputed from plain simulations. Gains over the plan on fresh futures, ± one standard error:

| Household | Choice | Gain | Funded, plan and choice | From ages, order, conversions | Seconds, 3 threads and none |
| --- | --- | --- | --- | --- | --- |
| G1 | 69 and 69; 50% of the room under the 32% bracket, below the second IRMAA tier, to 82 | $1,344,389 ± 11,148 | 10,000 and 10,000 | $13,338, none, $1,331,051 | 132, 273 |
| G1m | 69 and 69; the room below the first IRMAA tier within the marketplace limit, to 78 | $1,055,034 ± 9,014 | 10,000 and 10,000 | $13,418, none, $1,041,616 | 141, 289 |
| G2 | 69; fill the 10% bracket from pre-tax first; the room under the 24% bracket below the first IRMAA tier, to 68 | $147,890 ± 1,199 | 9,948 and 9,970 | $14,998, −$60,319, $193,211 | 68, 144 |
| G3 | 68 and 62; fill the 10% bracket first; 50% of the room under the 12% bracket, to 66 | $222,879 ± 3,255 | 8,568 and 9,073 | $16,753, $3,792, $202,333 | 91, 190 |
| G4 | 66; 75% of the room under the 10% bracket, to 67 | $53,051 ± 865 | 6,973 and 6,991 (chance) | $3,640, none, $49,410 | 50, 102 |
| G5 | 69 and 66; 75% of the room under the 12% bracket, to 89 | $1,274,469 ± 11,385 | 9,732 and 9,738 (chance) | $21,167, none, $1,253,302 | 161, 354 |
| G6 | 69; 60% of the room under the 22% bracket, to 82 | $658,674 ± 6,846 | 9,780 and 9,779 (chance) | $27,235, none, $631,439 | 113, 242 |
| G7, seed 778 | 70 and 68; the room under the 10% bracket, to 80 | $765,809 ± 4,947 | 9,961 and 9,965 (chance) | $45,691, none, $720,119 | 234, 422 |

G2's order costs money alone and earns it beside the conversions; its share averages the two, and the page shows all three figures.

Against the choice of each single study on a third set of futures (seed 777), it is ahead of all twenty-four by more than chance. The closest is the Roth study's:

| Household | Combined, less the Roth study's choice |
| --- | --- |
| G1 | $14,401 ± 264 |
| G1m | $14,535 ± 271 |
| G2 | $42,848 ± 779 |
| G3 | $36,046 ± 2,178 |
| G4 | $4,605 ± 325 |
| G5 | $23,019 ± 643 |
| G6 | $100,821 ± 2,638 |
| G7, seed 778 | $273,702 ± 1,915 |

G2 under seed 12345 gives the same choice. Asked again of G2's saved choice, the study says that nothing beats it.

Limits: the search is not proved to find the best combination; it was compared with full lists on three households only. "Not fewer futures funded" is judged against your plan, not against the other choices: on G4 the combined choice leaves more money but funds 6,991 futures, the Roth study's choice alone 7,064. Look for "Most futures funded" when that matters more. It took 50 to 234 seconds on three threads against the 15-minute limit; without threads 102 to 422.

### 2. The deeper Roth search

The Roth study refined the best two rules of its first look, once. It now also tries half the room of every fill in its first list, steps from the best two rules (and from a leader that fails too many futures) until nothing gains, and takes the finer steps last: the share by 10 points, the last age by a year. With marketplace cover the first list also holds the room below the first IRMAA tier within the credit's limit. Six finalists instead of four, and more when those are refused ("Fix round").

Gain over converting nothing, fresh futures of seed 1, and the two choices against each other on a third set (seed 777):

| Household | Before | Now | Now less before, third set |
| --- | --- | --- | --- |
| G1 | $1,316,198 | $1,323,624 | $8,350 ± 1,178 |
| G1m | $955,851 | $1,040,521 | $85,138 ± 1,158 |
| G3 | $154,474 | $185,174 | $29,655 ± 776 |
| G4 | $43,463 | $48,798 | $5,382 ± 131 |

(± is one standard error.) G1m had lost 8%, not the 1% the gate document supposed: a fill below an IRMAA tier *and* the marketplace limit was never tried. The studies of the old search are marked out of date (`SEARCH_VERSION`), the engine version is unchanged.

### 3. When the first choice does not hold

*The fault.* A study takes the best of many choices on the search's futures and checks it once on fresh ones. When it failed there, the answer was "not confirmed", although a good rule could stand next to it. A plan that funds nearly every future refuses a rule for about six lost ones in 10,000 against none won; a rule that loses four or five passes one count and fails the next by chance.

*How common it was.* Random households (single or a couple, ages 34 to 70, IRA $80,000 to $2.2 million, thrifty to too expensive), the old code, seed 1:

| Study | Households | "Not confirmed" before | Of these answered now |
| --- | --- | --- | --- |
| Roth conversions | 80 | 8 | 8 |
| Withdrawal order | 80 | 0 | |
| Combined | 24 | 1 | 1 |
| Claiming, futures funded | 30 | 4 | 1 |
| Claiming, lifetime income | 16 | 1 | 1 |
| Roth conversions, futures funded | 24 | 1 | 0 |

In the four that stay, 2 to 19 futures in 10,000 were won: too few to tell from chance by the stricter measure below. Another 15 studies ended "better on average, but not in a typical future"; that is an answer, and nothing is tried again for it. 21 of the studies that had an answer were run again with the new code: the same document each time.

*The repair* (`conclude` and `nextReserve` in `packages/retirement/src/studies/driver.ts`). The first check is as it was. Only when it fails, up to two more choices are checked, one after the other, each with the plan it is compared with on 10,000 futures of its own that nothing has seen.

- *Which one is next* is decided on all futures seen so far, those of the failed checks included, so what led by luck falls back. Eight choices are looked at, one of each other rule first. If none of them stands, the next eight are, up to four times, and a rule refused in three forms is left out then. A reserve must fund no fewer futures than the plain plan there, net. If none does, it may fund one fewer in 10,000. Its middle future must gain too.
- *A stricter measure.* A choice without a gain passes the first check once in 40 (95%, two-sided), a reserve once in 400. All tries together let one through at most 3 times in 100 (2.5% + 2 × 0.25%), however the choices were found. "No more futures fail" is judged at 95% for a reserve as for a first choice.
- *When none holds,* the first choice stays as "not confirmed", and the page lists the others that were tried.
- `StudyConfirm.failed` keeps every failed check with its seed, and the reason `check_failed` its numbers. A reserve with a clear average gain that the middle future has no part in is told as that, not as "not clear enough". The parts and conditions of a combined answer are measured on the futures of the check that decided.
- Stored answers of all four comparison studies are marked out of date (`SEARCH_VERSION`).

*Is trying again picking the lucky one?* The Roth study's own code ran on made-up futures, 600 studies in each world. Gains vary by $100,000 a future; futures won and lost are per 10,000:

| World | First check recommends | A reserve adds |
| --- | --- | --- |
| Nothing helps: every gain is 0 | 0.33% | 0.00% |
| Half the choices lose $2,000, the rest gain nothing | 0.17% | 0.00% |
| Every choice loses $500 | 0.00% | 0.00% |
| All gain $50,000; all win 2 and lose 6 | 81.5% | 10.3% |
| the same, lose 8 | 64.7% | 4.7% |
| the same, lose 10 | 46.8% | 1.3% |
| the same, lose 12 or 16 | 29.7%, 8.0% | 0.0% |
| A third gains $100,000 and loses 10, the rest gains $60,000 and loses 1 (all win 1) | 26.8% | 72.8%, none of the losing third |

The first check cannot see a loss of a few futures in 10,000 reliably, and could not before; the reserves add little to that where the loss is 8 or more. The combined study's code, 400 studies in each of the first three worlds: 0.5%, 1.0% and 0.25% by the first check, none by a reserve. A smaller version of the null, the harmful and the last world runs with the unit tests.

*On futures no study saw* (seeds 777, 778 and 779, plain runs), each of the 11 reserves the survey recommended had its gain again, by far more than chance (the claiming one by futures funded, its goal). Futures won and lost over the 30,000: 31 and 0, 0 and 0, 43 and 20, 45 and 34, 1 and 0, 0 and 3, 35 and 17, 4 and 4, 27 and 1, 14 and 1, 35 and 16.

*The first eight can all be the wrong ones.* The review found a couple of 42 and 39 (G7 in the gates, seed 778) that got "not confirmed" although good choices stood further down: their plan funds 9,961 of 10,000 futures, 281 combinations in 19 rules were waiting, and the eight that gained most were all large conversions that lose the same few futures. Hence the further looks. The second eight held one that stands: the 10% bracket to 80 with claims at 70 and 68, $765,809 ± 4,947, 11 won and 7 lost on its check. On three seeds no study saw it gained $758,000 to $765,000, 32 won and 18 lost together. It ran 1,144,000 futures in place of 931,000. The made-up worlds were run again with the further looks: a reserve was let through in none of 1,200 studies where nothing gains, in 1 of 400 by futures funded with 20 won and 20 lost at random, and in 1 of 400 where every choice loses 12.

*The known household* (single, born 1982; G6 in the gates). The whole 12% bracket to 80 fails its check (0 won, 10 lost). The answer is now 75% of that bracket to 77: $566,532 ± 5,163, 6 futures won and 3 lost. In the built app it took 94 s on three threads of a busy machine.

*Known limits.*

- A reserve is chosen for safety before money: it can gain clearly less than the choice that failed, once $1.9 million against $3.1 million.
- *Four times eight can still be too few.* In 40 made-up combined studies with a loss spread at random over the combinations, 30 first checks failed and no reserve was found. The answer is then "not confirmed", as before.
- *A loss of a few futures in 10,000 can pass every count.* A single person born in 1990 (IRA $369,000, retiring at 61) is told, by the Roth study, to convert a quarter of the room under the 24% bracket to 77. The check won and lost too few to tell. Over 120,000 other futures it won 10 and lost 51, about 3 in 10,000, for a gain of $513,915 on average. Only far more futures would show that before the answer. "No more futures fail" means: none that 10,000 futures can show.
- A study whose first choice fails takes longer: G6 81 s on three threads and 153 s without, against the 15-minute limit.

## Import lane

### 1. Undo restores exactly what was there

While a file is imported, every row the import changes or drops is kept in a journal (`import_change`, migration 0017). Undo puts those rows back, removes what the import created and nothing else uses, and shows both lists before it runs.

Decisions:

- *Triggers write the journal, not the import code* (`packages/db/drizzle/0017_import_journal.sql`). They write only while a transaction names an import (`journaled`, `importJournal.ts`), so syncs and edits by hand cost one setting check. Pairing, categorizing and rebuilding lots reach many tables; a list kept by hand in each of them had missed split lines and picks. The journal is dropped with the undo and with its import log.
- *Columns that belong together go back together*: the bank's values; category, transfer mark, pair and split lines; payee; notes; a trade's values; its share-transfer pair. A trade's register row goes back with the trade, also when the income feed linked the changed trade to another row since. A set goes back only where it still is as the import left it. So a category you pick after an import stays while the amount goes back.
- *An amount wins over split lines entered since.* When the former amount returns, new lines that do not add up to it are dropped. The preview counts them.
- *Several imports, any order.* A row a later import changed again keeps the later value. The older value moves into that import's journal, and undoing that one puts it back. Two halves of a pair wait for the same import. Only the positions of one day keep the old rule: last import first (`superseded`).
- *What the import created goes unless something needs it.* A security goes with its fetched and implied prices when no trade, position, price entered by hand, other name, look-through allocation, benchmark setting or reconciliation refers to it. A payee goes when no row and no recurring item does; an item that is only a suggestion does not count. Rules name payees by text and work without the payee. A tag goes when no row carries it. What was edited since stays. The preview names each thing that stays, with the reason (`importUndoMasters.ts`).
- *A later import that also uses such a thing takes it over*, so it goes with the last of them.
- *The preview is the undo itself, rolled back* (`previewImportUndo`, `POST /api/import/:id/undo/preview`), so the two cannot disagree. It is a POST, so a viewer is refused.
- *A row the undo deletes does not come back because a later file listed it too.* That file added nothing for it. The preview says how many later imports there are; import that file again.
- *Imports from before this release* are undone as before, from what their log kept, and the preview says that this is less.
- *Not put back:* the time a row was last changed; the ids of lots that a rebuild makes again (nothing outside the lots refers to them); the income feed's own rows, which the worker writes again.

Tests: `importUndo.property.test.ts` builds random ledgers and random files of every kind and compares a dump of every table an import can touch. One test undoes the last import first and compares after each undo; one undoes several in a random order and compares at the end; one edits rows by hand in between, and checks that the edits stay and every other row is what it was (a row whose other half was split by hand is free, and the pairing rules may join it to a third one). `UNDO_WORLDS` sets how many worlds (60 in the checks), `UNDO_FROM` skips seeds, `UNDO_SEED` repeats one. On 2026-12-26 the first two passed on 700 worlds each and the third on 700. The cases worked out by hand are in `importRestore.test.ts`.

### 2. Bank and card CSV files read from their content

The bank CSV preview looks at the file itself and proposes the mapping, with its reasons (`guessBankCsv`, `packages/shared/src/bankLayouts.ts`). The owner can change every part, and go back to the proposal.

| Layout | What is recognised | Built from |
| --- | --- | --- |
| Bank of America, checking and savings | A summary above the table (up to 15 lines are looked through), a "Running Bal." column, an opening balance line without an amount, which is left out | Constructed sample, after the README of an open-source reader (`muly/bank-tx`). Not checked against a file of the bank |
| Wells Fargo | No header row: date, amount, an asterisk, check number, description. The columns are told apart by what they hold | Constructed sample, after third-party descriptions. Not checked against a file of the bank |
| Discover | `Trans. Date, Post Date, Description, Amount, Category`, charges positive | Constructed sample, after the open-source importer `redstreet/beancount_reds_importers`, which turns the amounts around |
| American Express | `Date, Description, Amount`, charges positive | Constructed sample, after a user's report and a converter vendor's page. Not checked against a file of the issuer |

Decisions:

- *Payments decide the sign.* A file that has the card's own payments as negative amounts has its charges as positive ones. Without payments, the majority of the rows decides, and only when the chosen account is a card or the columns are Discover's. A file going into any other kind of account is not turned around; with no account chosen only an issuer's own words ("thank you", "payment received") count. A loan is left alone, because its payments are positive.
- *Choosing another account reads the file again*, unless the mapping was changed by hand or a saved one is in use.
- *The date format is taken from up to 2,000 rows*, not five, so a day after the 12th further down settles day first or month first.
- *Discover's post date is used*, as for other files that have both dates: it is nearer to the date the bank feed gives.

Tried in Chromium at 1280 and 390 px with the four samples: proposal, change, back to the proposal, import, the same file again.

### 3. The history of another budgeting app

Import > **Another app** (`/import?kind=app`) takes one CSV with every account. The owner has named no app and given no file, so the layouts below are built from what could be read, and every part of the mapping can be changed. The vendors' help sites could not be opened from the build environment (its network does not allow them); no file from a real app was tried. All sample rows in the tests are invented.

| App | What the file is known from | State |
| --- | --- | --- |
| Actual Budget | The app's own code, `export-to-csv.ts` in `actualbudget/actual`: both the whole export and the export of selected rows | read from source |
| Mint | Two open-source readers: `source/mint.py` in `jbms/beancount-import`, `mint.py` in `jbms/finance-dl` | read from working code |
| Rocket Money | The column list in `dskarbrevik/bmoney`; which sign a purchase has is not stated there | unconfirmed |
| Copilot | The README files of `mohitagrawal/copilotx` and `KushalBKusram/CashFlow` (spending positive); the "internal transfer" type is assumed | unconfirmed |
| Monarch | Third-party descriptions of the columns | unconfirmed |
| YNAB | Excerpts of its help and third-party tools: "Split (1/2)" memos, "Transfer : Account" payees | unconfirmed |
| Quicken Simplifi | Users' posts, for an older and a newer set of columns | unconfirmed |
| Quicken | Third-party descriptions; the columns follow the register's own; transfers as "[Account]" assumed | unconfirmed |
| Any other | Column names in common use, else the columns picked by hand | the mapper |

**How a file is read** (`packages/shared/src/historyCsv.ts`). The header is looked for in the first lines, with commas, semicolons or tabs. Amounts are one signed column, an outflow and an inflow column, or unsigned with debit or credit beside them. Whether spending is positive is read from the income rows, else from most rows, and said on the page. A category is known as "Group: Name", from two columns or one. Splits that the file marks (Actual, YNAB) are put together by their marks. Apps that export a split as plain rows give no mark: rows of one account, day, payee and bank text whose categories all differ are joined, which can be switched off. Two purchases at one shop on one day look the same; what tells them apart is the bank (below). Opening balances and balance corrections are kept as transfers, so they are never income. Pending rows and days to come are left out.

**What is there already** (`packages/db/src/services/historyImport.ts`). Each ledger row answers for one row of the file: the same id from an earlier import; an earlier history row of the same day and amount, whatever its names are now; a row of the feed, a bank's file, a statement or the household with the same amount within 5 days and a text in common; the feed's pending row. An equal amount within 5 days under another text is "probably there": listed, left out unless ticked, also when an earlier export named that row. Joined rows are compared part by part too, both ways: the file's with the ledger's single rows, and single rows of the file with the lines of a row joined before, so a category changed in the other app doubles nothing. Where the ledger has only some of the parts, the row is taken apart and the others are added. Existing rows are not changed; the file's category is not written on them.

**What comes later** (`ingest.ts`, `linkFeedAccount`). The other app's words are often not the bank's, so a history row also matches a later bank row by amount alone, within 5 days, for days up to the last one that history covers in the account. The import records those days in its log (`stats.covers`); a later export that goes on from there extends them. The trade: a second purchase of the same amount in those days that the other app did not have would be taken for the first. After the last day a text in common is needed; without one the household is asked (4. The end of a history). A pending bank row gives the history row the bank's text, so its posted form is found by it.

**Joined rows the bank has one by one** (`joinedRows.ts`). When bank rows of a sync, a CSV or OFX file or a linked feed account are the parts of a history's split row and no row is its total, the split row is replaced by one row for each part, with its category, note and tags, and the bank's rows match those. One part is enough for a row that was joined by its looks (its id says so), since purchases of one day can post in different syncs; a split the other app marks, or one made by hand, needs all of its parts. The new rows are the history's: its undo takes them. Undoing the bank's file joins them again, unless the feed or another file names a part by then. The trade: a purchase of exactly the amount of one part, in the same shop within 5 days, would be taken for that part. If you turned the split into one category by hand, it is one purchase for Meridian.

**Transfers inside a split.** A split line has no transfer mark, and the bank has one row for the whole, so such a part stays a line without a category; the preview counts these parts and says that they count as spending or income until they get a category.

**The plan.** An empty ledger's plan start used to be the month of the oldest row. The import fixes the start before it writes, so ten years of history do not become ten years of plan. Months before the start are never carried over. Rows in plan months count there, and change what a category with rollover carries: the page says how many and which, and "Only up to" leaves them out.

**The import.** The API keeps the file in the import log and queues `import.history`; the worker does it in one transaction under the ledger lock, so a crash leaves nothing. A worker that is stopped puts the import back in the queue at once, without counting the attempt; one that died is noticed after a minute, because the import's row in the database is no longer held (`requeueStalledImports`). A choice that is no longer possible is the import's answer; other failures are tried once more. Edits in the register wait while it runs. A new account may not have the name of an existing one: the same request sent twice would otherwise add everything again. Investment accounts are not offered. A category from the file is treated as chosen by hand; a row without one goes by the rules, then the payee's usual category. The next import starts from the last one's choices.

**Undo.** Migration 0018 lets the import journal keep created categories, category groups and accounts. They go with the undo unless used elsewhere or edited; a recurring payment that was only suggested is no use. For a history, "worked on by hand" counts only rows changed after the import, as the file itself brings categories and notes.

**Measured** on the build machine (4 shared cores), a constructed file of 50,000 rows, 6 new accounts, 1,502 payees and 61 categories, one run:

| Step | Time | Other requests meanwhile (median / slowest) |
| --- | --- | --- |
| Preview | 2.3 s | 61 ms / 252 ms |
| Import, with up to 5 s until the worker looks | 15.7 s | 6 ms / 59 ms |
| Preview of the same file again | 2.9 s | 119 ms / 387 ms |
| Undo | 4.7 s | 39 ms / 89 ms |

The undo took 20 s at first (with 40,827 rows): each created payee asked the whole journal whether another import needs it. It is asked once now.

**Tests.** `historyCsv.test.ts` (layouts, splits, ids), `historyImport.test.ts` in `packages/db` (matching both ways with the feed, a bank CSV and OFX, linking a feed account, undo compared table by table, plan start, and hand-worked figures of the reports, recurring detection, subscriptions and the retirement baseline), one suite each in the API, the worker and the web app. In Chromium at 1280 and 390 px: preview, changed choices, import, the same file again, the mapper by hand, undo; no sideways scroll, no console errors.

### 4. The end of a history

*The fault.* A purchase of the history's last days that the bank dates after its end, under another text, was added a second time without a notice. Reproduced through a sync, a bank CSV, an OFX statement, a linked feed account and a newer export: two rows for one purchase each time. The amount alone may decide up to the history's last day, because the history has every purchase until then. After it the same amount can as well be a new purchase, and nothing in the data says which.

*Sequences instead of the nearest day* (`packages/shared/src/alignPurchases.ts`). A coffee at one price every morning that posts a day later was paired with the wrong day all along the history, and the last one was left over. The rows of one amount are now paired as two sequences in date order, by how long this bank takes to post, which the amounts met only once show. This applies wherever a feed or a bank's file meets a history.

- *The likeliest reading wins, and doubt is said.* Each reading is weighed under four kinds of bank: one that dates a purchase on its day, one that does so a day later, one that takes up to three days, and an unknown one. A history row the bank does not have (cash, another card) counts as one in a hundred. A bank row after the history's end is joined only when the reading that makes it new is twenty times less likely; else it is a question, or listed for a file.
- *The bank's list covers the days from its first row to its last,* not the days it was asked for. Many banks give fewer.
- *Texts first.* Rows whose texts are each other's closest are paired first, then those that share something, then the rest by the amount. Two shops of one price that share a word keep their own categories.
- *A row entered by hand* or by another file is the bank's row only with a text in common, so it no longer takes the bank's row away from the history's.
- *What the bank is known to have* is not taken for missing: a row that one of its files named, or that it listed as pending and lists no more.
- *A file is imported as its preview said.* The duplicates in the history are fixed together with the rows listed as probably there.

*A file* (CSV, OFX, a newer export). A row left over with the amount of a free history row within 5 days, or of one part of a joined row, is listed in the preview as probably there and left out. Ticking "import as well" records it as another purchase, so the feed does not ask about it later. Undo of the file takes both back.

*A sync or a linked account* has no preview. The row is added, both count, and Transactions shows both at the top with two buttons (`purchaseQuestions.ts`, migration `0020_purchase_question`); the dashboard's review list links to it. "Same purchase" keeps the bank's row with the history's category, notes, tags, split and transfer; edits made on the bank's row win. "Two purchases" keeps both. Neither is asked again, by later syncs or another import. A question goes by itself when its reason does: the bank's own row of that purchase arrives, the bank corrects the amount, or the history is undone. *A pending row is asked about only once it has posted.* Until then it is added and counted. A hold can vanish or post under another id, and an answer about it would then have taken the history's row along, or been asked for again. If the bank's row is half of a transfer, it stays one: the history's category or split lines are not put on it. If both halves of a transfer are in question, one answer covers both accounts. A viewer sees the rows without the buttons. Doubles of this kind that are in the ledger already are asked about at the next sync of the account.

*Why these defaults.* 600 random households (20 days of purchases, a history of the first 14, posting after 0 to 3 days, a coffee and a bus fare at one price, round prices at several shops; a third each by daily syncs, a CSV followed by a sync, and a linked account):

| At the end, every question answered rightly | Adding without asking | First version | Now |
| --- | --- | --- | --- |
| Purchases there twice, one in a household | 1,895 | 3 | 7 |
| Purchases missing | 0 | 0 | 0 |
| Questions after a sync or a link (the same purchase) | none | 361 (349) | 419 (410) |
| File rows listed as probably there (really there) | none | 400 (400) | 445 (445) |

Joining without asking would lose real purchases silently; adding without asking would leave hundreds twice. A preview shows what is left out before anything is written, so there leaving out is the default; a sync cannot, so it keeps both.

The first version was right only while the bank had every row of the history. Its review found real purchases dropped without a notice: a coffee paid in cash shifted all later ones, and the coffee after the history's end was taken for the last one in it. The same 600 households made harder:

| Purchases missing / there twice at the end | First version | Now |
| --- | --- | --- |
| The bank lacks 3% of the history's purchases | 95 / 0 | 37 / 5 |
| The bank's list begins 6 days later than asked for | 129 / 66 | 13 / 9 |
| The history begins 12 days before the bank's list | 0 / 87 | 2 / 14 |

Here the file rows listed are not all doubles any more: where the bank lacks 3%, 45 of 487 were purchases of their own. The simulation imports those; a household that does not look at the list loses them.

On the review's own random households (1,200, with 143,880 purchases; a question or a listed row is not counted as a mistake), the first version lost 281 purchases without a notice and had 114 twice without one; now 9 and 9. In 20 more cases a file's row that was a new purchase was listed as probably there, and so is missing unless it is ticked. Before any question was asked, the same households ended with 2,960 purchases there twice and 18 missing. So the doubles are all but gone, and the price is 11 more missing (29), all where the bank lacks rows of the history or gives fewer days than asked for.

The simulation is invented, so the shares are not a forecast for a real bank.

*Known limits.*

- What is left over in these tables is the coffee or the fare, at one price nearly every day. On a day the history covers, an equal amount is its row. So if the bank lacks one coffee and the history another a few days off, the two count as one, and nothing says so. Compare the account with a statement after the first syncs.
- A coffee every day and nothing met once leaves open whether this bank posts on the day or the next. Then the last one is asked about even when its text is the same.
- More than 5 days between the two dates is not asked about.
- The listed rows of a file are imported all or none. If one of several is another purchase, import them and delete the doubles, or add that one by hand.
- "Same purchase" has no undo; add the other by hand if it was wrong.

*Tests.* `alignPurchases.test.ts`, `purchaseQuestions.test.ts` (each way in, both answers, pending rows, a vanished hold, a tip, a daily coffee, one paid in cash, a short list, two shops of one price, a row entered by hand, splits, transfers, undo before and after an answer) and `purchaseQuestions.property.test.ts` (12 households, and the same 12 made harder; `HISTORY_WORLDS=600` prints the counts above, and fails on the 7 households of the first table; with `HISTORY_CASH=0.03`, `HISTORY_SHORT=6` or `HISTORY_EARLIER=12` those of the second table), one case in the API and one suite in the web app. In Chromium at 1280 and 390 px, as owner and viewer: the dashboard's link, both rows, both answers, gone after a reload; no sideways scroll, no console errors.

## Fix round

What the review of the four lanes found, and what became of it. Each finding was reproduced first; each fix has a test that fails without it.

### 1. History import

- *Two purchases joined as one split* are told apart by the bank's rows and by later exports, part by part; the covered days are kept with the import; an earlier-named row at the edge of an export is listed as probable; the import of a stopped or dead worker is taken up again; the preview counts transfers inside a split; income tax is no income when a file's sign is guessed. The rules are under "The history of another budgeting app".
- *How it was tried:* 600 random households, with look-alike purchases, exports in two parts, a bank feed and undo in between, gave no doubled or lost row. An earlier version, which kept a joined row whole when one part was only probably there, doubled rows in 2 of 300.
- *Not covered:* a joined row left out as a transfer has no lines, so nothing of it is told apart; nor is a true split whose parts another app exports as unrelated rows.

### 2. A corrected cash transfer

A brokerage file that corrects the amount of a cash transfer also corrects the transfer's own register row. That row kept its pair although the amounts no longer matched. The pair is now released, as when a bank corrects an amount, and pairing looks for the leg that fits. Editing the amount by hand does the same.

### 3. Conversions that all lose the same few futures

A couple at work (G5: born 1985 and 1987, retiring at 58 and 60, IRA $800,000) was told that no conversion beats doing nothing, while one leaves $1.25 million more. Their plan funds 97% of futures. Every rule near the best one loses the same 21 of 10,000, too many to be allowed; the search's 1,000 or 2,000 futures cannot show it, and all finalists were such rules.

- Both searches now go on after the full count, as described above. A rule refused in three forms and allowed in none is not tried in another.
- `naive_leads` is given only when the closest choice is really behind. The refused best is named with the futures it fails.
- A plan that runs out of money in every future says so, and says what to ask instead: there is nothing left to rank by.
- The steps may reach the top of the 32% bracket; they stopped at the 24% one, which was written nowhere. Above it nothing is tried.
- Stored Roth and combined answers are marked out of date (`SEARCH_VERSION`).

The Roth study's answers that moved, on fresh futures of seed 1, and the two choices against each other on a third set (seed 777):

| Household | Before | Now | Now less before, third set |
| --- | --- | --- | --- |
| G1 | 24% bracket, $1,323,624 | 32% bracket, else the same, $1,330,014 | $6,377 ± 551 |
| G5 | nothing | 75% of the room under the 12% bracket, to 89: $1,253,405; 9,732 futures funded before, 9,727 after (chance) | $1,248,476 ± 11,795 |

A household whose best allowed rule passes the full count by luck was solved later: "Combined retirement study", 3.

G1m, G3 and G4 keep their choices. Of the combined answers G1's moved as well ($1,336,649 before), and G5 gets one.

*What it costs:* nothing where a finalist stands and leads. For G5 the Roth study took about twice as long.

### 4. Operations

Backups are copied through Docker (Operations lane, 2). `.env.example` says that a run goes beside a sync. The one test that needs root and the one that needs a browser now run on GitHub, where both used to be skipped; the job fails if they are.

### 5. Rejected

*The focus after renaming a payee whose row moves.* In Chromium, with 40 payees, a payee renamed so that it moved to the end or the start of the list kept the focus on its own "rename" button. It is lost only when the row sorts past the payees loaded so far, where no button is left to take it.

## Final check

2026-12-26, by an agent who wrote none of the fixes, on the merged code.

**The review's 14 findings.** Thirteen are gone. Their own reproductions were run again, with 1,000 new random households for the import (doubled rows, undo in order, undo in random order): no failure. An import of 50,000 rows was cut off by a stop and then by a kill of the worker. It left nothing, went on by itself 78 s after the next start, and added each row once. One finding, PLAN-1, is closed for the couple it is about (G5) and in part for the second household it names:

- *The Roth study of a single person born in 1982* who retires at 60 (IRA $400,000, Roth $50,000, brokerage $150,000, savings $30,000, salary $110,000, spending $50,000). It chose the whole 12% bracket to 80, which passes the full count narrowly (2 futures won, 4 lost), fails on fresh futures (0 won, 10 lost), and so answered "not confirmed" without naming another rule. By plain runs, 75% of that bracket to 85 gains about $561,000 to $570,000 on three seeds and funds more futures on each (5 won and 0 lost, 7 and 3, 10 and 0). The combined study does answer, with a gain of $658,674. Fixed since, with reserve choices: "Combined retirement study", 3.

**The end of a history.** Also seen, and a consequence of the rule in the import lane, 3: a purchase of the history's last day that the bank dates a day later, under another text, was added a second time without a notice. Fixed since: import lane, 4.

**The stack.** Built and started once, with a new database: owner and viewer, trades, positions, the history of another app through the page, a bank CSV that took a joined row apart, a run of 10,000 paths in 1.8 s, a combined study in 82 s, a backup and its restore check. Then 43 pages, each as owner and viewer at 1280 and 390 px: no console error, no failed request, no sideways scroll.

**Speed.** `PERF=1` ran eight times with nothing else going, 9 of 9 each time; the figures are in `docs/phase-6-gate.md`.

## Review of the two last fixes

2026-12-26, by an agent who built neither: eight findings, each reproduced before it was fixed. The rules are in the sections named.

| Found | Now |
| --- | --- |
| The combined study gave up when the first eight others all failed, on a household like many | Up to four times eight ("Combined retirement study", 3); the couple is G7 in the gates |
| A recommended reserve lost 51 futures and won 10 of 120,000 | Not changed: 10,000 futures cannot show 3 in 10,000. Under "Known limits" there |
| A reserve refused because its middle future gains nothing was told as "not clear enough" | Its own text |
| A sync or a file dropped real purchases without a notice when the bank lacked a row of the history, or listed fewer days than asked for | Import lane, 4 |
| Two shops of one price that share a word swapped categories | Texts first |
| "Same purchase" on a hold that vanished lost the purchase, or its category and notes; "two purchases" on one was asked again | Only posted rows are asked about |
| A row entered by hand took the bank's row, and the history's was left over | It needs a text in common |
| "Same purchase" could put a category or split lines on a transfer | It does not |

**The final verification.** 2026-12-26, by an agent who wrote none of it, on commit `e3114ed`:

- *The two faults.* Before the fixes, G6's Roth study ended "not confirmed", and a sync, a bank CSV, an OFX statement and a linked account each left two rows for one purchase without a word. Now the study recommends $566,532; the two files list the row and leave it out, the sync and the link ask.
- *The eight findings.* Their reproductions were run again: seven are gone, and the recommended reserve that loses 3 futures in 10,000 is as described under the known limits. The counts of the random households came out the same: the 1,200 of the review, the 600 ordinary ones, and the 600 whose bank lacks 3%.
- *The suites.* All packages, types, lint and build passed; `plannerV2Gate` 15 of 15 in 21 minutes and `combinedGate` 17 of 17 in 69, both with every household and the same answers as before; the Phase 6 gate with its check in Chromium; `PERF=1` four times. The checks on GitHub were green, the stack and its recovery among them.
- *In Chromium* at 1280 and 390 px: the file preview, and the questions as owner and viewer, with a stale tab and a reload: no sideways scroll, no console error but the 404 the stale tab is meant to get.
