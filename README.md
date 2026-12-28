# Meridian

Self-hosted personal finance for one household: spending plan, multi-month budget grid, cash-flow projection, investment tracking, and a retirement planner. Bank data via SimpleFIN. Runs in Docker on your own server.

Phase 1 (foundation and ledger) is built: auth, SimpleFIN sync, accounts, a transaction register, payee normalization, rules, transfer pairing, CSV import, and encrypted nightly backups. See `docs/phase-1-plan.md` for what was built and why.

Phase 3 (investments) is built: securities and daily prices behind a provider interface (Tiingo, with implied and manual prices), holdings from SimpleFIN `extra` and positions CSV, trade-history import, lots and cost basis, reconciliation to brokerage statements to the dollar, and the Portfolio, Allocation, Holdings (with each account's lots), Performance, Realized gains and Income views. See `docs/phase-3-plan.md` and `docs/design/phase-3/`.

Phase 2 (spending plan) is built: category groups, a virtualized multi-month plan grid with rollovers and plan-from-average, savings goals, recurring detection with suggestions and alerts, a subscriptions page, a cash-flow projection with what-ifs, and a dashboard. See `docs/phase-2-plan.md` for the binding decisions and `docs/design/phase-2/` for the area designs.

Phase 4 (retirement planner v1) is built: a plan prefilled from your accounts, holdings and spending, scenarios, Monte Carlo and historical runs with federal tax, Social Security and required withdrawals, a year-by-year table for any percentile, and a dashboard card. See [Retirement planner](#retirement-planner) below, `docs/phase-4-gate.md` for how it was checked and which figures you should confirm, and `docs/phase-4-plan.md` for the decisions.

Phase 5 (retirement planner v2) is built: Medicare surcharges (IRMAA), the marketplace premium credit and Colorado's income tax in every run, two more withdrawal orders, Roth conversions by a rule, seven studies that answer a question about a plan (the seventh, which combines three of them, came later: `docs/improvements.md`), and a page that compares scenarios. See [Retirement planner](#retirement-planner) below, `docs/phase-5-gate.md` for what the studies answered on the test households and which figures you should confirm, and `docs/phase-5-plan.md` for the decisions.

Phase 6 (polish) is built: five reports with filters and CSV export, one of them the cash-flow Sankey, OFX and QFX import with undo, installing the app, a monthly restore check of the backups, and faster pages on ten years of data. Two independent reviews are done and their findings fixed. Its gate is passed on synthetic data; the simulation, the last part to meet its budget, takes 1.1 to 1.5 s on the build machine against 2 s. See `docs/phase-6-gate.md` for what was checked and what was not, and `docs/phase-6-plan.md` for the decisions.

All of this was checked on synthetic data, never on a real bank, brokerage or tax return. **[What is left for you](docs/completion-plan.md#what-only-the-owner-can-do)** is one list: setting up the server, and the checks only your own data can give.

## Quick start (development)

```bash
pnpm install
cp .env.example .env            # fill in SESSION_SECRET (openssl rand -hex 32), SECRETS_KEY (openssl rand -base64 32)
docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.dev.yml up -d db   # db on 127.0.0.1:5432
pnpm db:migrate                 # applies packages/db/drizzle to DATABASE_URL
pnpm dev                        # api on :3000, worker, web on :5173 (proxies /api)
```

Open http://localhost:5173, create the owner account, enroll an authenticator app, then paste a SimpleFIN setup token on the Connections page. Create the owner right after the first start: until then, whoever opens the app first can.

The API listens on loopback (`API_HOST`, default `127.0.0.1`) and believes no `X-Forwarded-*` header unless `TRUST_PROXY` names the proxy that sent it.

## Quick start (home server)

**1. Give the server a name your devices can find.** Caddy answers only to `SITE_ADDRESS`, so the server's bare IP address does not open the app. Choose one:

- **`meridian.local`** (the default). Name the server `meridian` (`sudo hostnamectl set-hostname meridian`) and have it announce itself: on Debian or Ubuntu, `sudo apt install avahi-daemon`. Apple devices and current Windows find `.local` names by themselves; some Android phones do not.
- **A name in your router's DNS.** Add a record there that points to the server's fixed address, and set `SITE_ADDRESS` to that name. Do not end it in `.local`, which many devices never ask the router for; `meridian.home.arpa` works.
- **The server's full Tailscale name** (`<server>.<tailnet>.ts.net`), when every device has Tailscale. It also works away from home.

Check it from another device: `ping meridian.local` (or your name) should reach the server.

**2. Fill in the settings and start.**

```bash
cp .env.example .env            # set POSTGRES_PASSWORD, SESSION_SECRET, SECRETS_KEY, BACKUP_PASSPHRASE, SITE_ADDRESS
docker compose -f deploy/docker-compose.yml up -d --build
docker compose -f deploy/docker-compose.yml ps      # every service should become "healthy"
```

Generate the database password and the backup passphrase as well (`openssl rand -hex 32`; `.env.example` gives the command for each). Docker Compose expands a `$` in `.env`: `pa$word1` becomes `pa`, the backups are encrypted with that, and the passphrase you noted does not open them. Put a value of your own that holds a `$` in single quotes (`'pa$word1'`).

**3. Open `https://meridian.local`** (or your `SITE_ADDRESS`) **and create the owner account at once.** Until it exists, whoever opens the app first can create it. The browser warns about the certificate until the device trusts it ("Install the app" below).

**4. Make the first backup** once the owner exists, and prove that it restores:

```bash
docker compose -f deploy/docker-compose.yml exec backup /backup.sh
docker compose -f deploy/docker-compose.yml exec backup /restore-check.sh
```

Then copy `SECRETS_KEY` and `BACKUP_PASSPHRASE` off the server: a backup is of no use without them.

This needs Docker Compose 2.20 or later. `deploy/docker-compose.yml` includes `deploy/services.yml` and reads the repository's `.env` for it, and each container gets only the settings it reads: the database password reaches db, web, worker and backup; `SECRETS_KEY` web and worker; `SESSION_SECRET` web; the Tiingo key the worker; `BACKUP_PASSPHRASE` the backup container; Caddy only `SITE_ADDRESS`. The API and the worker refuse to start in production with the `.env.example` placeholders (`change-me`) or a `SECRETS_KEY` that is not 32 bytes of base64. To keep `SECRETS_KEY` and the Tiingo key out of every container's environment, use Docker secret files instead (`deploy/docker-compose.secrets.yml` says how).

The database and the web container sit on a network with no route out; only the worker (SimpleFIN and the price provider), the backup container (the off-site copy) and Caddy (for its published ports) can reach other hosts, and which hosts the worker calls is enforced by the worker itself. The web and worker containers run as an unprivileged user; the backup container drops to the `postgres` user once it has handed `deploy/backups` to it.

Caddy serves the app on the LAN at `https://$SITE_ADDRESS` with an internally issued certificate; trust its root CA on your devices ("Install the app" below). For access from outside, put the server on Tailscale. Do not port-forward.

After an update (`up -d --build` again), an app that is still open, on a phone as on a desktop, shows "A new version of Meridian is ready" when it next comes into view (it also checks hourly); choosing **Reload to use it** switches to the new build. Nothing reloads on its own, so nothing being typed is lost.

The `web` container serves the built UI and the API on port 3000, reachable only from the compose network. The UI's files load without a session; everything under `/api` needs one. Any other path a browser opens loads the app, except a file the build does not have (anything under `/assets/`, or a name with an extension, such as a previous build's script) and `/api` itself, which answer 404. Changes are accepted only from the app's own origin and only as JSON. If you put a different reverse proxy in front, it must pass the `Host` header through (or send `X-Forwarded-Host`), and you set `TRUST_PROXY` in `.env` to its address so the sign-in rate limits count the real client; unset or empty, the web container trusts `uniquelocal`, which is Caddy on the compose network (`deploy/services.yml`). Recreate the container after changing it (`up -d` again).

## Accounts and sign-in

There are two roles. The **owner** (one account, created on first run) changes everything. **Viewers** see everything and change nothing except their own sign-in; the owner adds them under Settings > Household members with a first password, and each viewer sets up their own authenticator app at their first sign-in.

Under Settings > Sign-in and security every member can change their password (the current one is required; other sessions are signed out), move to a new authenticator (the old one keeps working until a code from the new one is accepted), see where they are signed in and sign those sessions out, and review the sign-in activity: completed sign-ins and failed attempts (a wrong current password typed while signed in included), kept for 90 days. The owner sees every member's activity, can set a new password for a viewer who forgot theirs, clear the authenticator (and passkeys) of a viewer who lost their phone, and remove a viewer.

Under the same heading every member can add **passkeys**: after re-entering the password, the browser saves a passkey on the device (or in the platform's password manager), and **Sign in with a passkey** then signs that member in with the device's screen lock (fingerprint, face or PIN) instead of the password and the code. A passkey belongs to the address it was added at (the LAN name and the Tailscale name are two addresses), and it needs that address over https with a certificate the device trusts (trust Caddy's root CA, as above), or localhost. The password and the authenticator keep working; a passkey is never the only way in.

How sign-in behaves:

- A password alone opens nothing: it starts a ten-minute session that can only take the authenticator code. Five wrong codes end it (enter the password again), and codes are refused for up to 15 minutes after five attempts on one account.
- Each authenticator code works once.
- A signed-in session ends after `SESSION_TTL_DAYS` (30) or after `SESSION_IDLE_DAYS` (14) without use, whichever comes first.
- The database stores a hash of each session id, never the id, so a backup holds nothing that can be used to sign in.

### Locked out

If the owner has lost the authenticator or forgotten the password, recover from the server's console. These commands talk to the database directly, end the member's sessions and are recorded in the audit log:

```bash
docker compose -f deploy/docker-compose.yml exec web node apps/api/dist/admin.js users
docker compose -f deploy/docker-compose.yml exec web node apps/api/dist/admin.js reset-totp <username>
docker compose -f deploy/docker-compose.yml exec web node apps/api/dist/admin.js reset-password <username>
docker compose -f deploy/docker-compose.yml exec web node apps/api/dist/admin.js sign-out <username>
```

If the `web` container is not running (for example it refuses to start on a wrong `SECRETS_KEY`), use `run --rm` instead of `exec`: `docker compose -f deploy/docker-compose.yml run --rm web node apps/api/dist/admin.js users`.

`reset-totp` clears the authenticator and the member's passkeys (a lost phone may hold both): sign in with the password and set up a new authenticator straight away, because until then the password alone reaches that setup screen. `reset-password` prints a temporary password once; sign in with it and change it under Settings. `users` lists the accounts that exist: if the app shows "Sign in" before you ever created an account, someone else on your network got there first; check with `users`, then reset that account or start again with an empty database. In development the same commands run as `pnpm --filter @meridian/api admin <command>`, with `DATABASE_URL` set as for `pnpm dev`.

## Bank sync

The worker syncs each SimpleFIN connection every 6 hours (`SYNC_INTERVAL_HOURS`), asking the Bridge for everything from 7 days before the last complete sync. The Connections page shows that day as "complete through".

- **A bank needs re-authentication, or the Bridge could not read an account.** The Bridge still answers, with what it last knew. Syncs keep running, "complete through" stays where it was, and the first complete sync afterwards fetches everything since, so an outage of weeks loses nothing. Pending rows of the affected accounts are kept in the meantime. A sync never asks for more than 93 days (`SIMPLEFIN_INITIAL_WINDOW_DAYS`); if a bank was unreadable for longer, the connection says which days may be missing (from a week before "complete through", for items that post late). The notice stays through later syncs: import a CSV from the bank for those days, then press **Dismiss** next to it.
- **The Bridge is down or unreachable.** The sync is retried twice within minutes, then once every 6 hours until it works; **Sync now** tries at once, also while a retry is waiting. The error says why (a name that does not resolve, a refused connection, a certificate that was not accepted, a timeout).
- **The Bridge refuses the access URL (403) or asks for payment (402).** Trying again cannot help, so scheduled syncs for that connection stop. Fix it at the Bridge, then press **Sync now**; when that sync works the schedule resumes. A revoked access URL needs a new setup token (add a new connection, remove the old one).
- **Full resync** asks again for the whole first-sync window (93 days). Nothing is added twice. Use it when something looks missing after an outage.
- **A bank linked at the Bridge later** gets the same 93 days of history as the first ones, also when it first shows up in a **Balances only** refresh: the next sync asks for its history.
- **An odd value in a response.** Amounts are read to the cent whatever their form ("+5.00", "12.345", "1E+2"); one that cannot be read skips only that transaction, a balance that cannot be read keeps the last known one, and an account or transaction that cannot be read at all is skipped. A response whose list of problems cannot be read is applied but not counted as complete, and one without a list of accounts is not taken as an answer: the sync fails and "complete through" stays where it was. The connection lists each of these, and every response is kept in the import log as it arrived, except that NUL characters, and anything nested more than 1000 levels deep, which the database cannot store, are replaced.
- **A setup token that could not be claimed** (the Bridge was down for a moment) stays stored: press **Sync now** to try the claim again. A token the Bridge refused (403) is deleted; the connection says it may be compromised.
- **A CSV over days the sync already has.** A bank export almost always overlaps synced days. The Import page marks the rows the ledger already has (from the feed, by hand or from an earlier file) as already imported, and the commit adds only the others; the feed later takes over a CSV row of the same purchase instead of adding it again. The same holds when a commit and a sync run at the same moment (they take turns), when the same file is imported again with another id column or without one, and for files imported before an update. It also holds when the bank's file dates a purchase by the day it posted (a car rental made on the 1st that posted on the 20th), and when the file already shows posted, with its tip or weeks later, a charge the feed still lists as pending: the file's row is that pending row, and the feed's posted item later lands on it. A row you entered by hand for a pending charge is folded into the bank's row when the charge posts. **Undo this import** on the result line takes an import back out, and **Recent imports** at the foot of the Import page lists the latest imports, with the account each went into, so an earlier one can be undone too. An amount written with a decimal comma ("12,50") is not read: export the file with a decimal point.
- **Bank and card CSV files that differ.** The Import page finds the table below summary lines (Bank of America), reads a file without a header row (Wells Fargo) and turns the signs around for a card that writes charges as positive amounts (American Express, Discover). It says what it found and why above the mapping; every part can be changed. These layouts were built from published descriptions, not from a bank's own file, so check the first rows of the preview: a purchase must show as money out.
- **The history of another budgeting app.** Import > **Another app** reads one CSV with all accounts of the other app. It knows the export layouts of Actual Budget, Mint, Rocket Money, Copilot, Monarch, YNAB, Quicken Simplifi and Quicken; for any other app you pick the columns. Only the layouts of Actual and Mint were read from working code; the others come from third-party descriptions, so check the first rows of the preview. You choose for each account whether its rows go into one you have, into a new one, or nowhere, and for each category whether it is one you have, a new one, a transfer, or left to your rules. The preview counts what is added per account and month and lists what is probably there already. Nothing before your plan's first month is carried into the plan; the page says how many rows fall in plan months. Balances stay as they are, except one you type for a new account. A later sync, bank CSV or statement of the same days takes the rows over instead of adding them again. For a purchase of the history's last days that the bank dates after the history's end, and names differently or has at the same price most days, nothing says whether it is the same one or a second one of the same amount. A bank's file lists it in the preview as probably there and leaves it out. A sync adds it and, once it has posted, asks: **Transactions** shows both rows at the top until you choose **Same purchase** or **Two purchases**, and the dashboard says how many wait. Until then both count. One case passes without a notice: when the bank lacks a purchase of the history (one paid in cash, say) and the history lacks another of the same amount a few days away, the two count as one. After the first syncs, compare the account with a statement. 50,000 rows take about 20 seconds in the background; changes you make in the register meanwhile wait for it. Undo takes all of it back, with the accounts and categories it created, unless you use or edited them since.
- **OFX and QFX statements.** Import > **OFX / QFX** reads the "Web Connect" file a bank, card or broker offers for Quicken or Money. A row the ledger has for the same day is not added again. One that is probably there under another day or bank id is listed and left out, unless you tick **import it as well**; the same goes for a bank CSV imported after a statement. When the bank changed a row it sent before, the preview marks it "will be changed", and undoing the import puts it back. A file that was cut off on the way is refused: download it again.
- **Undoing an import.** **Undo** first shows what it will take back and what it will not; nothing changes until you press **Undo the import**. It works for every kind of file and for several imports in any order; only the positions of one day must be undone last import first. It deletes the rows the import added, and the securities, payees, tags, accounts and categories it created unless something else uses them now or you edited them. It puts back the rows the import changed: values, category, split lines, transfer pair, picked lots. What you or the bank feed changed since stays as it is. For an import made before this release, split lines and picked lots do not come back, and what it created stays.
- **Reconnecting a bank.** Removing a connection keeps its accounts and the bank responses stored for them; when the same accounts come back on a new connection they are attached to it, not created again, and the new connection takes over those responses (for **Re-read transactions**). Deleting a CSV mapping profile keeps the imports made with it, which can still be undone. If the Bridge re-issued an account under a new id (or an account's history came from CSV files before the bank was connected), choose **same as a feed account…** on that account in Accounts: the feed account is folded into it and every transaction is kept once. When the Bridge re-links a bank on the same connection, the old account is offered this once the Bridge no longer sends it (after the next sync). A Bridge that changes the transaction ids of an account is recognised too, also by a **Full resync** after a regular sync has seen the new ids.
- **Re-read transactions** (Connections page) replays every stored response for its transactions, also those older than the Bridge's 93 days and those of a sync that failed while it was applied, after an update. Posted rows the ledger has are left as they are and nothing is added twice; a pending row whose purchase a response shows posted is posted in place.
- **Corrections in the register.** **more** on a row edits its payee, notes and tags, pairs it with the other leg of a transfer the automatic pairing missed, marks it as a transfer whose other leg is not in the app (a split row loses its split: a transfer has none), or deletes it (a deleted bank or CSV row does not come back with the next sync or a re-import). A paired leg names the account and date of its other leg. **transfer · undo** lasts: the two rows are not paired again, and the row you undid is not paired automatically with anything else (pair it by hand if it has another leg). **Add transaction** enters a cash purchase or an uncleared check (dated today at the latest, an amount other than zero); the bank's row of the same purchase takes it over later. A hold the bank sends without a date keeps the day it first appeared until it posts, so a note or category set on it stays, also when it posts weeks later. When the bank changes the amount of a paired transfer leg, the pair is released and paired again only with a matching leg.
- **Closing an account.** A closed feed account still gets its balance, but none of its transactions. Reopening it reads the ones it missed from the stored sync responses of full syncs, as a sync would have read them then: a purchase that was pending when you closed it and posted while it was closed becomes the posted row, with the category and note you gave it, and a sync that runs before that reading keeps the account's pending rows. A purchase the bank corrected after it had posted, while the account was closed, keeps its first posted form unless a later sync reaches it.
- **Account types, manual accounts and payees.** The feed has no account type, so the app guesses one from the account's name ("Joint Checking" is a checking account); correct it on the Accounts page, along with the Budget box. Houses, vehicles and loans you add by hand start off budget, so they stay out of the cash-flow projection; a card or a loan takes the amount owed, and **update balance** records a new value on any date. The cash flow starts a manual account from that balance plus the rows imported after its date, and says how old each starting balance is. Changing a hand-entered account between a card or loan and any other type keeps the amount you typed (a car loan added as Checking with 15,000 owes 15,000 as a Loan); a change that would leave a loan above zero is not made, and the page says what to record first. On the Payees page, merge the names one merchant appears under and rename a payee: the old names stay aliases, so the next import and the rules written on them still find it. A rule that marks rows as **not a transfer** keeps them out of the automatic pairing, and running it undoes a pair it rules out; deleting the rule or switching it off lets those rows pair again. No rule changes what you decided by hand about a transfer: a pair you made, a row you marked as a transfer or as not one. The Rules page edits every condition and action and keeps a history that can be reverted, a deleted rule included; a rule saved before a check existed that cannot run as written (a pattern with look-ahead, which this app's pattern engine does not run) is marked **needs an edit** with the reason; **History** on the Plan page does the same for planned amounts, categories, goals, recurring items and settings (Undo puts a fill-right or an edit back).
- **Several subscriptions at one payee.** Recurring detection tells them apart by day of month, price and cadence, also at close prices. An item confirmed earlier as twice monthly stays as it is; if it is really two subscriptions, delete it on the Recurring page and the next nightly run proposes both. Two at the same price on the same account cannot be told from one charged twice a month.
- **Which servers.** The worker only calls the SimpleFIN Bridge's hosts (`SIMPLEFIN_ALLOWED_HOSTS`, default `bridge.simplefin.org` and `beta-bridge.simplefin.org`); a setup token for any other host is refused before any request. If you run your own SimpleFIN server, list its host there. Responses larger than `SIMPLEFIN_MAX_RESPONSE_MB` (50) are not read.

## Retirement planner

Results are estimates, not advice. Several Social Security rules could not be checked against SSA's own pages; `docs/phase-4-gate.md` lists them, and `docs/phase-5-gate.md` those behind the surcharges, the credit and Colorado's tax.

1. **Profile** (Retirement > Profile). Six steps: People, Accounts, Income, Social Security, Spending, Savings. Account balances, allocations, twelve months of spending and your contributions are filled in from the ledger; you type birth months and years, retirement ages, pensions and the monthly benefits on your Social Security statements. For marketplace cover before Medicare, type the monthly premium of the benchmark plan and of yours; for the surcharges of the first two years, the income on your last two returns. When balances have moved, the page offers to refresh them and shows what changes first.
2. **Scenarios**. Each scenario is the profile with changes ("retire at 62"), plus its own run settings: the return model (resampled history, a random market, or every historical start year), the number of paths, the spending rule, the withdrawal order, Roth conversions by a rule (an amount a year, or filling a tax bracket, an IRMAA tier or the room under the credit's limit), which charges count, the tax rules, the heirs' tax rate and the seed. One scenario is the default. A deleted scenario can be restored from **Deleted** on the same page; its runs and studies cannot.
3. **Run**. The worker simulates; the page shows progress and can cancel. Asking for a run with nothing changed returns the finished one.
4. **Results**. The success rate, the range of outcomes by year, and a table of every year at a percentile you choose. Open a year for its income, tax, charges and withdrawals, or download the table as CSV. Amounts are in today's dollars or in the dollars of each year.
5. **Decisions** (Retirement > Decisions) asks a question about a scenario and answers it with a study, many runs on the same simulated futures:
   - Which accounts should pay first?
   - Should I convert to Roth?
   - When should we claim?
   - How much can I spend? (for a chance you choose, 90% by default)
   - How early can I retire?
   - What works best together? (claiming ages, withdrawal order and Roth conversions at once, with what each part adds and what the answer depends on; it takes minutes, not seconds)
   - What if I'm wrong? (returns, spending and the retirement date, one at a time)

   The answer names the choice, how much it gains over the plain one and whether that held on futures the search had not seen. When the best choice did not hold up there, up to two others are checked the same way, and the answer names those that failed. When nothing is better, or none of them held up, it says so and why. If the Roth study ends that way, ask "What works best together?" too: it searches more widely. **Save as a scenario** keeps the choice; your plan itself never changes. A study is marked out of date once the plan has changed.
6. **Compare** puts two to four scenarios side by side, future by future. **Run all** first runs them on the same balances.
7. **History** lists past runs. Pin the ones to keep and add a note.
8. **Rules** shows the tax tables, limits and Social Security rules used, how well each is confirmed, and what is not modelled.

The dashboard card shows the default scenario's newest finished run, and says when the plan or a balance has changed since. Viewers can read every page and change nothing.

What to know about the charges: state tax is modelled for Colorado only (another state shows a warning, not a zero), the surcharge appeal after retiring and Medicaid are not modelled, and Colorado's rates from 2027 are being challenged in court, so a scenario can use the flat 4.4% instead. Plans saved before this version count the charges from their next run, and the planner says so once.

Worker settings, in `.env` (then `docker compose -f deploy/docker-compose.yml up -d`):

| Setting | Default | What |
| --- | --- | --- |
| `RETIREMENT_THREADS` | `auto` | Threads for one run. `auto` is one less than the processors, at most 8, and no more than a CPU limit set on the container. A number from 1 to 64 is used as given; `inline` uses the job's own thread. Results do not depend on it. |
| `RETIREMENT_RUN_MAX_MS` | `900000` | A run is stopped after this many milliseconds (15 minutes); at most 1800000. |
| `RETIREMENT_STUDY_MAX_MS` | `900000` | The same for a study: many runs that answer one question about a plan. |
| `RETIREMENT_KEEP_RUNS` | `20` | Finished runs kept per scenario, besides pinned ones; 1 to 1000. |

A bank sync, a price fetch and the other quick jobs go on while a run or a study goes; runs and studies wait for each other. The default 10,000 paths took 1.3 to 1.8 seconds on three threads in the containers on a 4-processor virtual machine. Before the engine was made faster, 100,000 paths took about 20 seconds on two threads and one study of each kind 17 to 98 seconds. A stored run is about 0.3 MB, or 1.2 MB for 100,000 paths. A study is stopped by `RETIREMENT_STUDY_MAX_MS`.

## Install the app

Meridian installs like an app on a phone or a desktop: **Settings > Install** has a button where the browser offers one; on an iPhone or iPad use Safari's Share menu, then **Add to Home Screen**. The app's own files are kept on the device, your figures never are: away from the home network and without Tailscale it opens and says it can't reach Meridian.

A browser installs an app only from a server whose certificate it trusts. There are two ways:

**Trust Caddy's own certificate** (the default, `tls internal`). Do this once on each device:

```bash
docker compose -f deploy/docker-compose.yml exec -T proxy cat /data/caddy/pki/authorities/local/root.crt > meridian-root.crt
```

Send the file to the device and install it as a certificate authority. On an iPhone, open it, install the profile under Settings, then switch it on under Settings > General > About > Certificate Trust Settings. On Android, look for "CA certificate" in the security settings. On a computer, add it to the system's (or the browser's) trusted authorities. The device then trusts whatever that authority signs, so keep the server's `caddy_data` volume private.

**Use a Tailscale certificate**, which devices trust already. Turn on HTTPS certificates in the Tailscale admin console, set `SITE_ADDRESS` in `.env` to the server's full name (`<server>.<tailnet>.ts.net`), and on the server:

```bash
sudo tailscale cert --cert-file tailscale.crt --key-file tailscale.key <server>.<tailnet>.ts.net
docker compose -f deploy/docker-compose.yml up -d
docker compose -f deploy/docker-compose.yml cp tailscale.crt proxy:/data/tailscale.crt
docker compose -f deploy/docker-compose.yml cp tailscale.key proxy:/data/tailscale.key
# in deploy/Caddyfile, replace "tls internal" with: tls /data/tailscale.crt /data/tailscale.key
docker compose -f deploy/docker-compose.yml restart proxy
```

The devices then need Tailscale at home too, because only it knows that name. The certificate expires after about three months: repeat the `cert`, `cp` and `restart` commands before then, and delete the two files from the checkout afterwards.

## Commands

| Command | What |
| --- | --- |
| `pnpm dev` | run api, worker and web with hot reload |
| `pnpm test` | unit tests; integration suites skip without `TEST_DATABASE_URL` (their throwaway databases are named `TEST_DATABASE_PREFIX`, default `meridian_test_`, plus a random suffix) |
| `pnpm test:db` | all tests against a local Postgres (creates throwaway databases) |
| `pnpm typecheck`, `pnpm lint` | type and lint checks across the workspace |
| `pnpm db:generate` | generate a migration after editing `packages/db/src/schema` |
| `pnpm db:migrate` | apply migrations to `DATABASE_URL` |
| `PERF=1 pnpm --filter @meridian/retirement exec vitest run src/node/perf.test.ts --reporter=default` | the simulation's speed against its budget; run it with nothing else going |
| `pnpm --filter @meridian/db bench` | ten generated years in a throwaway database on `TEST_DATABASE_URL`, and how long the main reads take against their budgets |
| `node scripts/recovery-rehearsal.mjs` | the Docker stack and the recovery on a new server, played through with throwaway data (about seven minutes; needs Docker, and ports 80 and 443 or `REHEARSAL_HTTP_PORT` and `REHEARSAL_HTTPS_PORT`); `--start` only starts the stack and checks it |
| `pnpm build` | production bundles (`apps/*/dist`) and the web build |

## The encryption key

`SECRETS_KEY` encrypts the SimpleFIN access URLs, setup tokens and every member's authenticator secret. It is never in the database or a backup, so keep a copy with the backup passphrase, off the server: a backup restored without it signs no one in and syncs nothing. The API and the worker check it at start-up and refuse to run, saying so in their log, when it opens none of the stored secrets.

**Changing it** (for example after it may have leaked):

```bash
openssl rand -base64 32                                         # the new key
# in .env: rename the SECRETS_KEY line to SECRETS_KEY_OLD, and add SECRETS_KEY=<the new key>
docker compose -f deploy/docker-compose.yml stop web worker
docker compose -f deploy/docker-compose.yml run --rm web node apps/api/dist/admin.js rotate-secrets-key
# remove SECRETS_KEY_OLD from .env
docker compose -f deploy/docker-compose.yml up -d
```

`rotate-secrets-key` re-encrypts every stored secret in one transaction (all or nothing); running it again changes nothing.

**When it is lost** for good, everything but the secrets it encrypted is still there. Put a new key in `.env` (`openssl rand -base64 32`), then:

```bash
docker compose -f deploy/docker-compose.yml stop web worker
docker compose -f deploy/docker-compose.yml run --rm web node apps/api/dist/admin.js reset-secrets-key             # lists what the new key cannot open
docker compose -f deploy/docker-compose.yml run --rm web node apps/api/dist/admin.js reset-secrets-key --confirm   # clears it
docker compose -f deploy/docker-compose.yml up -d
```

What you do again afterwards, and nothing else:

1. **Every member** signs in with the password and sets up an authenticator, and any passkeys. Do it straight away: until then the password alone reaches that screen.
2. **Each SimpleFIN connection:** get a new setup token from the Bridge, remove the connection and add it again with that token. Its accounts, transactions and history stay and attach to the new one.

Older backups still hold the secrets under the lost key: make a new backup now, and store the new key with the passphrase.

## Backups

The `backup` service (`deploy/backup.Dockerfile`: the Postgres image plus openssl, rclone and ssh) runs `deploy/backup.sh` nightly at `BACKUP_HOUR` UTC: a `pg_dump`, gzipped and encrypted with `BACKUP_PASSPHRASE`, into `deploy/backups/daily` (30 kept) and, for the first backup of each month, `deploy/backups/monthly` (12 kept). A backup counts only when every step worked and the new file decrypts and reads to pg_dump's closing line; a failed one leaves no file, promotes nothing and prunes nothing. The backup files and their folders are readable by their owner only (the container's `postgres` user, uid 70).

`docker compose -f deploy/docker-compose.yml ps` shows the backup container **unhealthy** when the last backup failed, when no verified backup was made for 26 hours, when the off-site copy is failing, when the last restore check failed, or when none has passed for 40 days; `docker compose -f deploy/docker-compose.yml exec backup /backup.sh --health` says which, and `docker compose -f deploy/docker-compose.yml logs backup` shows each night. `deploy/backups/status/` keeps the last success, the last failure, the off-site state, the last restore check and the last one that passed. The app shows the same under **Settings > Backups**, and on the dashboard when something is wrong; for that the web container has this one folder, read-only, and never a backup file.

**A backup now.** `docker compose -f deploy/docker-compose.yml exec backup /backup.sh` makes one straight away, with the same checks, copies and promotion as the nightly one. Until the first backup, which otherwise waits for `BACKUP_HOUR`, Settings says it is waiting for it and `/restore-check.sh` has nothing to check.

**Off the server.** Set `BACKUP_COPY_CMD` in `.env` (examples there): it runs for every backup file not copied yet, daily and monthly, with the file as `$1` and its folder as `$2`; a file whose copy failed is tried again after the next backup. Remove the setting (and `up -d` again) to stop copying: the healthcheck then no longer reports an earlier failed copy, and says no off-site copy is made. Put the tool's configuration in `deploy/backup-config/` (git-ignored, mounted at `/backup-config`): `rclone.conf` for rclone (`RCLONE_CONFIG` points there; make one with `rclone config` and copy it in), or an ssh key and `known_hosts` for scp. The folder must be readable by uid 70 (`sudo chown -R 70 deploy/backup-config`).

**By hand.** The backup files belong to the container's user, so copy them through Docker: `docker compose -f deploy/docker-compose.yml cp backup:/backups/daily/meridian-20261013T020000Z.sql.gz.enc .` (`docker compose -f deploy/docker-compose.yml exec backup ls /backups/daily` lists them).

**Proof that a backup restores.** On the first night of each month (UTC) the backup container restores the backup it has just made into a throwaway database on the same server, checks that it holds the app's tables, drops it and records the result. A check that fails is repeated every night until one passes, and a server that was off on the first catches up on its next night. It needs free disk space for a second copy of the database while it runs. The live database is not touched. Run one yourself, after a change of passphrase for example, with `docker compose -f deploy/docker-compose.yml exec backup /restore-check.sh`; it counts as this month's. The check proves that the file decrypts and restores, not that a new server can be set up from it: that also takes `.env` with the same `SECRETS_KEY` and passphrase, kept off this server.

**Restore.**

```bash
docker compose -f deploy/docker-compose.yml stop web worker
docker compose -f deploy/docker-compose.yml exec backup /restore.sh /backups/daily/meridian-20261013T020000Z.sql.gz.enc
docker compose -f deploy/docker-compose.yml start web worker
# once the app works, drop the copy the restore kept (it prints this line with the name)
docker compose -f deploy/docker-compose.yml exec backup /restore.sh --drop-kept meridian_before_20261114093000
```

Nothing is changed until the backup has been decrypted and read to its end. It is then restored into a new database in one transaction that stops at the first error, and only then swapped in; the database it replaced is kept as `<name>_before_<time>`, taking as much disk space as the data, until you drop it with `--drop-kept`, which drops such a copy and nothing else. It asks you to type the database name (or pass `--yes`). `--target-db <name>` restores into a new database of that name and leaves everything else alone. On another machine with `psql`, `openssl` and `gzip` installed (and the development file's database port), `deploy/restore.sh` reads the settings it is not given from the repository's `.env`, from any directory; a value there with a `$` outside single quotes is refused, because Compose gave the containers another one (the message says how to read it). A restored database needs the same `SECRETS_KEY` (see "The encryption key").

### Moving to a new server, or starting again after a loss

Have these at hand, all from outside the old server:

- **the newest backup file** (`meridian-<time>.sql.gz.enc`), from the off-site copy or copied by hand;
- **`BACKUP_PASSPHRASE` and `SECRETS_KEY`**, or better the whole `.env` (it also holds the off-site copy command, the Tiingo key and the site's name). With Docker secret files, `deploy/secrets/` as well;
- `deploy/backup-config/`, if the off-site copy uses it. It holds that copy's own keys, so keep it with the passphrase, not in the off-site copy;
- a checkout **at least as new** as the one the old server ran. A newer one brings an older backup up to date when it starts; an older one cannot run a newer database.

If the old server still runs, make a last backup there, copy it out (the backup container owns `deploy/backups`, so a plain `cp` is refused there), and stop it for good: two servers would both ask your bank feed.

```bash
docker compose -f deploy/docker-compose.yml exec backup /backup.sh      # prints the name of the file it wrote
docker compose -f deploy/docker-compose.yml cp backup:/backups/daily/meridian-20261013T020000Z.sql.gz.enc .
docker compose -f deploy/docker-compose.yml down
```

Take that file to the new server. Give the new server its name as in step 1 of "Quick start (home server)"; with the old name, passkeys and bookmarks keep working. Then, in the new checkout:

```bash
cp .env.example .env            # then put the old values in: BACKUP_PASSPHRASE and SECRETS_KEY exactly as they were; the passwords and SESSION_SECRET may be new
docker compose -f deploy/docker-compose.yml up -d --build db backup      # not the app yet: an empty one lets whoever opens it create the owner
docker compose -f deploy/docker-compose.yml exec backup mkdir -p /backups/daily
docker compose -f deploy/docker-compose.yml cp /path/to/meridian-20261013T020000Z.sql.gz.enc backup:/backups/daily/
docker compose -f deploy/docker-compose.yml exec backup /restore.sh /backups/daily/meridian-20261013T020000Z.sql.gz.enc
docker compose -f deploy/docker-compose.yml up -d --build                # web applies newer migrations, then the worker starts
docker compose -f deploy/docker-compose.yml ps                           # every service should become "healthy"
```

The restore asks for the database's name: type `meridian` (or your `POSTGRES_DB`). It sets the new, empty database aside as `meridian_before_<time>` and prints the command that drops it.

Sign in with your password and authenticator as before, look at your accounts, and press **Sync now** on the Connections page: when that works, the stored access URL was decrypted. Then drop the empty database with the printed command and prove that this server makes backups of its own:

```bash
docker compose -f deploy/docker-compose.yml exec backup /backup.sh
docker compose -f deploy/docker-compose.yml exec backup /restore-check.sh
```

What a backup does not hold, and so is new here: Caddy's certificate authority (trust the new one on each device, "Install the app"; a Tailscale certificate is made again), the older backup files (copy them in the same way if you want them kept), and the container logs.

`node scripts/recovery-rehearsal.mjs` plays all of this through with two throwaway servers and invented data, taking the commands from this page; the repository's checks run it.

### If a key or the passphrase is lost

**`BACKUP_PASSPHRASE`.** Nobody can open a backup without the passphrase it was made with. While the old server still runs nothing is lost: its `.env` has the passphrase. To change to a new one, set it in `.env`, then:

```bash
docker compose -f deploy/docker-compose.yml up -d
docker compose -f deploy/docker-compose.yml exec backup /backup.sh
docker compose -f deploy/docker-compose.yml exec backup /restore-check.sh
```

Files made before still need the old passphrase: keep it as long as you keep them. If both the server and the passphrase are gone, start again with an empty database, the 93 days the bank feed gives, and the files your bank and broker let you download.

**A wrong `BACKUP_PASSPHRASE`** stops the restore with "wrong BACKUP_PASSPHRASE, not the one it was made with", and nothing is changed. Correct it in `.env`, run `docker compose -f deploy/docker-compose.yml up -d db backup` again (a container keeps the settings it was started with), and repeat the restore. When the restore says instead that the file is damaged or cut short, the passphrase is right: copy the file in again with the same `cp`, or take the backup before it.

**`SECRETS_KEY`.** The backup restores in full, but the authenticators and the bank connection's access URL cannot be read. See "The encryption key" for what to do again.

## Updating

```bash
git pull
docker compose -f deploy/docker-compose.yml pull --ignore-buildable   # db and Caddy
docker compose -f deploy/docker-compose.yml build --pull              # web, worker and backup on the base images the checkout names
docker compose -f deploy/docker-compose.yml up -d
```

The base images are exact releases, `postgres:16.16-alpine` and `node:22.23.4-alpine` (the versions the test suites run on), so a rebuild of the same checkout gets the same versions, and `git pull` brings the next ones when the repository moves them. Caddy is `caddy:2-alpine`, its major tag, which `pull` keeps on Caddy's latest 2.x; the repository's checks start the stack behind the newest one. To take a newer patch release before the repository moves, or to pin Caddy, set `POSTGRES_IMAGE`, `NODE_IMAGE` or `CADDY_IMAGE` in `.env`; add a digest (`docker buildx imagetools inspect <image>` prints it) to make a rebuild byte for byte the same, and move it when you choose to update. After changing `POSTGRES_IMAGE`, start with `up -d --build`: the backup container is built from it too, and its `pg_dump` must not be older than the database. Keep Postgres on major version 16: a new major version cannot read the existing data volume without a dump and restore (a different 16.x reads it either way). pnpm is pinned by version and hash in `package.json`.

## Layout

| Path | What |
| --- | --- |
| `apps/web` | React + Vite UI (PWA) |
| `apps/api` | Fastify API; serves the built UI in production |
| `apps/worker` | SimpleFIN sync, job runner, scheduler, recurring detection, nightly month close, price fetch and valuation jobs, retirement simulations |
| `packages/db` | Drizzle schema, migrations, data services |
| `packages/shared` | Zod contracts and the pure engines (payee normalization, rules, transfers, CSV, schedules, plan math, recurring detection, cash flow, lots and cost basis, valuation, performance) |
| `packages/retirement` | The retirement engine: simulation, federal tax, required withdrawals, Social Security, its data files and reference cases |
| `deploy/` | Compose, Caddy, backup and restore scripts |
| `scripts/` | The bundler for the API and the worker, and the recovery rehearsal |
| `.github/` | The checks GitHub runs on every pull request and on `main`: types, lint, build, every suite, the Docker stack and the recovery; the long gate of the retirement studies weekly and by hand, once the workflow is on `main` |

Design spec and build phases: see `CLAUDE.md`.
