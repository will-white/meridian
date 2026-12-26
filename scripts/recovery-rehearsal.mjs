/**
 * The whole stack in Docker, and the recovery on a new server, played through with throwaway
 * settings and invented data:
 *
 *   node scripts/recovery-rehearsal.mjs            everything
 *   node scripts/recovery-rehearsal.mjs --start    only: build, start, every service healthy, /api/health through Caddy
 *
 * Server A and server B are two Compose projects with their own volumes and their own copy of the
 * checkout (what git tracks). A is filled, backed up and destroyed; B gets the backup file and the
 * .env values, and runs the commands of README.md, "Moving to a new server", as they stand there.
 * Then: a wrong passphrase, a lost SECRETS_KEY, an older backup under this code, the off-site copy.
 * Any difference stops it with exit code 1. Nothing outside its temporary folder and its two
 * projects (meridian-rehearsal-a and -b) is touched, and it removes both.
 *
 * It needs Docker with Compose, openssl and `script` (util-linux), and ports 80 and 443, or the
 * ones named by REHEARSAL_HTTP_PORT and REHEARSAL_HTTPS_PORT. REHEARSAL_IMAGES=<prefix> takes
 * images that exist (<prefix>-web, -worker, -backup) instead of building them.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:https";
import { availableParallelism, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const README = readFileSync(path.join(root, "README.md"), "utf8");
const work = mkdtempSync(path.join(tmpdir(), "meridian-rehearsal-"));
const HTTP_PORT = process.env.REHEARSAL_HTTP_PORT ?? "80";
const HTTPS_PORT = process.env.REHEARSAL_HTTPS_PORT ?? "443";
const PREBUILT = process.env.REHEARSAL_IMAGES;
const IMAGES = PREBUILT ?? "meridian-rehearsal";
const SITE = "meridian.test";
const COMPOSE = "docker compose -f deploy/docker-compose.yml";
const SERVICES = ["db", "web", "worker", "proxy", "backup"];
const OWNER = { name: "owner", password: "an invented owner passphrase" };
const VIEWER = { name: "viewer", password: "an invented viewer passphrase" };
const hex = (bytes) => randomBytes(bytes).toString("hex");
const access = `${hex(6)}:${hex(12)}`;
const claims = [hex(8), hex(8)];

const started = Date.now();
const say = (text) => console.log(`[${String(Math.round((Date.now() - started) / 1000)).padStart(4)}s] ${text}`);
const section = (text) => say(`== ${text}`);
function check(ok, what, detail = "") {
  if (!ok) throw new Error(`${what}${detail ? `: ${detail}` : ""}`);
  say(`ok  ${what}`);
}
const same = (a, b, what) => check(JSON.stringify(a) === JSON.stringify(b), what, JSON.stringify(a) === JSON.stringify(b) ? "" : `\n  expected ${JSON.stringify(a)?.slice(0, 1500)}\n  got      ${JSON.stringify(b)?.slice(0, 1500)}`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(what, seconds, probe) {
  const end = Date.now() + seconds * 1000;
  let last;
  while (Date.now() < end) {
    try {
      last = await probe();
      if (last) return last;
    } catch (error) {
      last = error.message;
    }
    await sleep(1000);
  }
  throw new Error(`${what}: not within ${seconds} s (last: ${JSON.stringify(last)})`);
}

/** The commands of a shell block of the README (the first, or number `block`, after the line that starts with `place` and before the next heading), without their comments. */
function readmeCommands(place, block = 0) {
  const from = README.indexOf(`\n${place}`);
  if (from < 0) throw new Error(`README.md has no line that starts with "${place}"`);
  const rest = README.slice(from + 1 + place.length);
  const section = rest.slice(0, /\n#{2,3} /.exec(rest)?.index ?? rest.length);
  const found = [...section.matchAll(/```bash\n([\s\S]*?)```/g)][block]?.[1];
  if (!found) throw new Error(`README.md, "${place}": no shell block ${block + 1}`);
  return found.split("\n").map((line) => line.replace(/\s+#.*$/, "").trim()).filter((line) => line && !line.startsWith("#"));
}

// ---- A server: a copy of the checkout, its .env, its Compose project ----

/** Beside the repository's own files: the images, the test ports, and the fake SimpleFIN server the worker trusts. */
const overlay = path.join(work, "rehearsal.yml");
const fakeDir = path.join(work, "fake");
function writeOverlay() {
  mkdirSync(fakeDir);
  cpSync(path.join(root, "scripts/fake-simplefin.mjs"), path.join(fakeDir, "server.mjs"));
  run(`openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=simplefin.test -addext subjectAltName=DNS:simplefin.test -keyout key.pem -out cert.pem 2>/dev/null && chmod 644 *.pem`, { cwd: fakeDir });
  writeFileSync(
    overlay,
    `services:
  web: { image: ${IMAGES}-web }
  worker:
    image: ${IMAGES}-worker
    environment: { NODE_EXTRA_CA_CERTS: /fake/cert.pem, SIMPLEFIN_ALLOWED_HOSTS: simplefin.test }
    volumes: ["${fakeDir}:/fake:ro"]
  backup: { image: ${IMAGES}-backup }
  proxy:
    ports: !override ["127.0.0.1:${HTTP_PORT}:80", "127.0.0.1:${HTTPS_PORT}:443"]
  simplefin:
    image: ${IMAGES}-web
    command: ["node", "/fake/server.mjs"]
    environment: { FAKE_ACCESS: "${access}", FAKE_CLAIMS: "${claims.join(",")}" }
    volumes: ["${fakeDir}:/fake:ro"]
    networks: { egress: { aliases: [simplefin.test] } }
    depends_on: { web: { condition: service_healthy } }
`,
  );
}

function run(command, { cwd = work, env = {}, input, fails = false, quiet = true } = {}) {
  const result = spawnSync("bash", ["-c", command], { cwd, env: { ...process.env, ...env }, input, encoding: "utf8", maxBuffer: 1 << 28, stdio: ["pipe", "pipe", quiet ? "pipe" : "inherit"] });
  if (!fails && result.status !== 0) throw new Error(`"${command}" exited ${result.status}\n${(result.stdout ?? "").slice(-3000)}\n${(result.stderr ?? "").slice(-3000)}`);
  return { code: result.status, out: `${result.stdout ?? ""}${result.stderr ?? ""}`, stdout: result.stdout ?? "" };
}

/** A command on a terminal, as a person runs it: `answers` are typed when their question appears. */
function onTerminal(command, { cwd, env, answers = [] }) {
  return new Promise((resolve, reject) => {
    const child = spawn("script", ["-qec", command, "/dev/null"], { cwd, env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    const waiting = [...answers];
    const read = (chunk) => {
      out += chunk;
      if (waiting[0] && waiting[0][0].test(out)) child.stdin.write(`${waiting.shift()[1]}\n`);
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, out: out.replaceAll("\r", "") }));
  });
}

function server(name) {
  const dir = path.join(work, name);
  mkdirSync(dir);
  run(`git -C '${root}' ls-files -z | tar -C '${root}' --null --ignore-failed-read -T - -c | tar -x -C '${dir}'`);
  const env = { COMPOSE_PROJECT_NAME: `meridian-rehearsal-${name}`, COMPOSE_PROGRESS: "quiet" };
  const actual = (command) => {
    const c = command.replaceAll(COMPOSE, `${COMPOSE} -f ${overlay}`);
    return PREBUILT ? c.replace(/ --build\b/, "") : c;
  };
  const self = {
    name,
    dir,
    settings: {},
    /** A command as the README writes it, from the checkout's root. */
    sh: (command, o = {}) => run(actual(command), { cwd: dir, env, ...o }),
    terminal: (command, answers) => onTerminal(actual(command), { cwd: dir, env, answers }),
    compose: (args, o = {}) => run(actual(`${COMPOSE} ${args}`), { cwd: dir, env, ...o }),
    sql: (query, db = "meridian") => run(actual(`${COMPOSE} exec -T db psql -X -U meridian -d ${db} -Atq -v ON_ERROR_STOP=1`), { cwd: dir, env, input: query }).stdout.trim(),
    /** Sets values in .env as the owner would, in place of the file's own lines. */
    set(values) {
      let text = readFileSync(path.join(dir, ".env"), "utf8");
      for (const [key, value] of Object.entries(values)) {
        const line = new RegExp(`^${key}=.*$`, "m");
        text = line.test(text) ? text.replace(line, () => `${key}=${value}`) : `${text}\n${key}=${value}\n`;
      }
      writeFileSync(path.join(dir, ".env"), text);
      Object.assign(self.settings, values);
    },
    container: (service) => run(actual(`${COMPOSE} ps -aq ${service}`), { cwd: dir, env }).stdout.trim(),
    health: (service) => run(`docker inspect -f '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}' ${self.container(service)}`).stdout.trim(),
    healthy: (services = SERVICES, seconds = 180) =>
      until(`${name}: ${services.join(", ")} healthy`, seconds, () => {
        const states = services.map((s) => [s, self.health(s)]);
        return states.every(([, h]) => h === "running healthy") ? true : void (self.last = states);
      }).catch((error) => {
        throw new Error(`${error.message}\n${JSON.stringify(self.last)}\n${self.compose("logs --tail 25").out}`);
      }),
    async up() {
      await self.healthy();
      self.ca = self.compose("exec -T proxy cat /data/caddy/pki/authorities/local/root.crt").stdout;
      const health = await until("/api/health through Caddy", 30, () => call(self, {}, "GET", "/health"));
      same({ ok: true }, health, `${name}: every service is healthy and https://${SITE}/api/health answers through Caddy, with its certificate checked`);
    },
    destroy: () => run(actual(`${COMPOSE} down -v --remove-orphans`), { cwd: dir, env, fails: true }),
  };
  return self;
}

// ---- The app over https, as a browser would use it ----

function call(server, who, method, url, body, expected = [200, 201, 202]) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const headers = { host: HTTPS_PORT === "443" ? SITE : `${SITE}:${HTTPS_PORT}` };
    if (who.cookie) headers.cookie = who.cookie;
    if (payload !== undefined) Object.assign(headers, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
    if (method !== "GET") headers.origin = `https://${headers.host}`;
    const req = request({ host: "127.0.0.1", port: HTTPS_PORT, servername: SITE, ca: server.ca, method, path: `/api${url}`, headers, agent: false }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString();
        const cookie = (res.headers["set-cookie"] ?? []).map((c) => c.split(";")[0]).find((c) => c.startsWith("meridian_session="));
        if (cookie) who.cookie = cookie;
        if (!expected.includes(res.statusCode)) return reject(new Error(`${method} ${url} answered ${res.statusCode}: ${text.slice(0, 600)}`));
        resolve((res.headers["content-type"] ?? "").includes("json") ? JSON.parse(text) : text);
      });
    });
    req.on("error", reject);
    req.end(payload);
  });
}

/** RFC 6238 with SHA-1, six digits, 30 seconds: what an authenticator app shows. */
function totp(secret, step) {
  const bits = [...secret.replace(/=+$/, "")].map((c) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(c).toString(2).padStart(5, "0")).join("");
  const key = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac("sha1", key).update(counter).digest();
  return String((mac.readUInt32BE(mac[19] & 15) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}
/** Each code works once, so a second one waits for the next half minute. */
async function code(member) {
  let step = Math.floor(Date.now() / 30_000);
  while (step <= (member.step ?? 0)) {
    await sleep(1000);
    step = Math.floor(Date.now() / 30_000);
  }
  member.step = step;
  return totp(member.secret, step);
}
async function enroll(server, member) {
  member.secret = (await call(server, member, "POST", "/auth/totp/setup")).secret;
  member.step = 0;
  await call(server, member, "POST", "/auth/totp/confirm", { code: await code(member) });
}
async function signIn(server, member) {
  delete member.cookie;
  await call(server, member, "POST", "/auth/login", { username: member.name, password: member.password });
  await call(server, member, "GET", "/accounts", undefined, [401, 403]);
  await call(server, member, "POST", "/auth/totp/verify", { code: await code(member) });
  return call(server, member, "GET", "/accounts");
}
/** The household's date (its time zone is the app's default), some days ago. */
const ZONE = "America/Denver";
const iso = (daysAgo) => new Date(Date.parse(new Intl.DateTimeFormat("en-CA", { timeZone: ZONE }).format(new Date())) - daysAgo * 86_400_000).toISOString().slice(0, 10);
/** Pages say "today": the two servers are compared within one day, here and in UTC, so a run that comes close to a midnight lets it pass first. */
async function awayFromMidnight(minutes) {
  const near = () => ["UTC", ZONE].some((timeZone) => new Intl.DateTimeFormat("en-CA", { timeZone, dateStyle: "short" }).format(new Date()) !== new Intl.DateTimeFormat("en-CA", { timeZone, dateStyle: "short" }).format(new Date(Date.now() + minutes * 60_000)));
  if (near()) say("waiting for midnight to pass");
  while (near()) await sleep(5000);
}

// ---- What is compared ----

/** Every table of the database: its rows and a digest of their text, whatever their order. */
function tables(server, db) {
  const names = server.sql(`select quote_ident(table_schema) || '.' || quote_ident(table_name) from information_schema.tables where table_schema in ('public', 'drizzle') and table_type = 'BASE TABLE' order by 1`, db).split("\n");
  const rows = server.sql(names.map((t) => `select '${t}', count(*), coalesce(md5(string_agg(md5(t::text), '' order by md5(t::text))), '-') from ${t} t;`).join("\n"), db);
  return Object.fromEntries(rows.split("\n").map((line) => [line.split("|")[0], line.split("|").slice(1).join(" ")]));
}
function sameTables(before, after, what) {
  const differ = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((t) => before[t] !== after[t]);
  check(differ.length === 0, what, differ.map((t) => `${t}: ${before[t]} -> ${after[t]}`).join("; "));
}

/** The answers behind the main pages, without the few fields that hold the moment they were asked. */
const PAGES = [
  "/dashboard", "/accounts", "/transactions?limit=200", "/categories", "/category-groups", "/payees", "/rules", "/goals", "/recurring", "/import/history", "/connections", "/users", "/settings",
  `/plan?from=${iso(0).slice(0, 7)}&to=${iso(0).slice(0, 7)}`, "/investments/portfolio", "/investments/holdings", "/investments/allocation", "/investments/lots", `/investments/realized?from=${iso(400)}&to=${iso(0)}`, "/investments/securities",
  "/investments/txns", "/valuation/summary", `/reports/spending.csv?from=${iso(90)}&to=${iso(0)}`, "/retirement/profile", "/retirement/scenarios", "/retirement/runs",
];
const MOMENT = /^(now|generatedAt|computedAt|serverTime|lastSignInAt|activeSessions|lastSeenAt|activeJob|retryAt)$/;
const still = (value) =>
  Array.isArray(value) ? value.map(still) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).filter(([k]) => !MOMENT.test(k)).map(([k, v]) => [k, still(v)])) : value;
async function pages(server, member) {
  const answers = {};
  const refused = [];
  for (const url of PAGES) await call(server, member, "GET", url).then((v) => (answers[url] = still(v)), (error) => refused.push(error.message));
  if (refused.length > 0) throw new Error(refused.join("\n"));
  const runs = answers["/retirement/runs"].items;
  for (const r of runs) for (const url of [`/retirement/runs/${r.id}`, `/retirement/runs/${r.id}/paths/50`]) answers[url] = still(await call(server, member, "GET", url));
  return answers;
}
const idle = (server) => until(`${server.name}: no job waiting or running`, 240, () => server.sql(`select count(*) from job where status = 'running' or (status = 'queued' and run_at <= now())`) === "0");

// ---- The household ----

async function fill(server, claim) {
  const post = (url, body) => call(server, OWNER, "POST", url, body);
  await post("/auth/setup", { username: OWNER.name, password: OWNER.password });
  await enroll(server, OWNER);
  await post("/users", { username: VIEWER.name, password: VIEWER.password });
  await call(server, VIEWER, "POST", "/auth/login", { username: VIEWER.name, password: VIEWER.password });
  await enroll(server, VIEWER);
  await call(server, VIEWER, "POST", "/accounts", { name: "Not allowed", type: "checking" }, [403]);
  say("ok  owner and viewer, each with an authenticator; the viewer changes nothing");

  const account = async (name, type, more = {}) => (await post("/accounts", { name, type, ...more })).id;
  const checking = await account("Checking", "checking");
  const card = await account("Card", "credit");
  const broker = await account("Brokerage", "brokerage");
  await account("Work 401(k)", "401k", { balanceCents: "42000000" });
  await account("Roth IRA", "roth", { balanceCents: "9000000" });
  await account("Health savings", "hsa", { balanceCents: "1500000" });

  const lines = ["Date,Description,Amount"];
  for (let d = 85; d > 0; d -= 14) lines.push(`${iso(d)},EXAMPLE PAYROLL,3200.00`);
  for (let d = 80; d > 0; d -= 5) lines.push(`${iso(d)},CORNER GROCERY,-${40 + d}.25`);
  for (let d = 75; d > 0; d -= 30) lines.push(`${iso(d)},STREAMING SERVICE,-15.99`);
  const csvText = lines.join("\n");
  const csv = await post("/import/csv/preview", { csvText, accountId: checking });
  const imported = await post("/import/csv/commit", { csvText, accountId: checking, mapping: csv.mapping, saveProfile: { name: "Example Bank" } });
  same(lines.length - 1, imported.created, "a bank CSV is imported");

  const ofxDay = (d) => iso(d).replaceAll("-", "");
  const ofx = `OFXHEADER:100\n\n<OFX><CREDITCARDMSGSRSV1><CCSTMTTRNRS><CCSTMTRS><CURDEF>USD<CCACCTFROM><ACCTID>5550001111</CCACCTFROM><BANKTRANLIST><DTSTART>${ofxDay(30)}<DTEND>${ofxDay(0)}<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>${ofxDay(12)}<TRNAMT>-45.67<FITID>C1<NAME>BOOKSHOP</STMTTRN></BANKTRANLIST><LEDGERBAL><BALAMT>-45.67<DTASOF>${ofxDay(1)}</LEDGERBAL></CCSTMTRS></CCSTMTTRNRS></CREDITCARDMSGSRSV1></OFX>`;
  const statement = await post("/import/ofx/commit", { fileBase64: Buffer.from(ofx).toString("base64"), statementIndex: 0, accountId: card, setBalance: true });
  same(1, statement.bank.created, "an OFX statement is imported");

  const trades = [
    "Date,Action,Symbol,Description,Quantity,Price,Amount",
    `${iso(400)},ELECTRONIC FUNDS TRANSFER RECEIVED,,,,,50000.00`,
    `${iso(399)},YOU BOUGHT,VTI,VANGUARD TOTAL STOCK MARKET ETF,100,250.00,-25000.00`,
    `${iso(200)},YOU BOUGHT,VTI,VANGUARD TOTAL STOCK MARKET ETF,50,290.00,-14500.00`,
    `${iso(100)},YOU BOUGHT,BND,VANGUARD TOTAL BOND MARKET ETF,100,73.50,-7350.00`,
    `${iso(20)},YOU SOLD,VTI,VANGUARD TOTAL STOCK MARKET ETF,-120,320.00,38400.00`,
  ].join("\n");
  const tradesSeen = await post("/import/trades/preview", { csvText: trades, accountId: broker });
  same(5, (await post("/import/trades/commit", { csvText: trades, accountId: broker, mapping: tradesSeen.mapping })).created, "a trade history is imported");
  // Cash: 50,000 - 25,000 - 14,500 - 7,350 + 38,400 = 41,550. Left: 150 - 120 = 30 VTI, 100 BND.
  const positions = `Symbol,Description,Quantity,Last Price,Current Value,Cost Basis Total\nVTI,VANGUARD TOTAL STOCK MARKET ETF,30,330.00,9900.00,8700.00\nBND,VANGUARD TOTAL BOND MARKET ETF,100,74.00,7400.00,7350.00\nCASH,CASH,,,41550.00,`;
  const positionsSeen = await post("/import/positions/preview", { csvText: positions, accountId: broker, asOfDate: iso(1) });
  await post("/import/positions/commit", { csvText: positions, accountId: broker, asOfDate: iso(1), mapping: positionsSeen.mapping, setBalance: true });
  // First in, first out: the 120 sold are the 100 bought at 250 and 20 of the 50 at 290; 30 at 290 and 100 at 73.50 are left.
  const lots = server.sql(`select s.ticker, l.quantity::float8 from lot l join security s on s.id = l.security_id where l.quantity > 0 order by 1`);
  same("BND|100\nVTI|30", lots, "the lots left are 30 VTI and 100 BND");

  const category = (await call(server, OWNER, "GET", "/categories")).find((c) => c.bucket === "spending" || !c.hidden);
  await post("/rules", { name: "Groceries", conditions: { description: { op: "contains", value: "GROCERY" } }, actions: { setCategoryId: category.id } });
  await call(server, OWNER, "PUT", "/plan/cells", { edits: [{ month: iso(0).slice(0, 7), categoryId: category.id, plannedCents: "60000" }] });
  await post("/goals", { name: "New roof", newCategory: { name: "New roof" }, targetCents: "1800000", monthlyContributionCents: "50000" });
  say("ok  a rule, a planned month and a goal");

  await connect(server, "Example Bank feed", claim);
  same("2", server.sql(`select count(*) from account where external_id like 'FEED-%'`), "the bank feed's two accounts are there");
  const stored = server.sql(`select access_url_enc from connection where type = 'simplefin'`);
  check(stored.length > 40 && !stored.includes("simplefin") && !stored.includes(access.split(":")[1]), "the access URL is stored encrypted");

  const profile = await call(server, OWNER, "GET", "/retirement/profile");
  const doc = {
    schemaVersion: 2,
    people: { p1: { name: "Alex", birthYear: 1975, birthMonth: 6, retirementAge: 62, longevity: { mode: "fixed", age: 95 } } },
    state: "CO",
    accounts: Object.fromEntries(profile.baseline.accounts.filter((a) => !a.ineligible).map((a) => [a.accountId, ["pre_tax", "roth", "hsa"].includes(a.taxTreatment) ? { owner: "p1" } : {}])),
    allocation: {},
    incomes: { salary: { kind: "salary", personId: "p1", annualGrossCents: "12000000", realRaiseBp: 100 } },
    socialSecurity: { p1: { mode: "estimate", monthlyAtFraCents: "280000", asOfYear: 2026, claimAge: { years: 67, months: 0 } } },
    spending: { base: { mode: "manual", annualCents: "5000000" }, essential: { mode: "live" }, phases: [], goals: {}, healthcare: { includedInBase: true }, longTermCare: {} },
    rothConversions: {},
  };
  await call(server, OWNER, "PUT", "/retirement/profile", { doc, expectedRevision: profile.revision });
  await simulate(server);
}

async function connect(server, name, claim) {
  const token = Buffer.from(`https://simplefin.test:8443/simplefin/claim/${claim}`).toString("base64");
  const { id } = await call(server, OWNER, "POST", "/connections/simplefin", { name, token });
  await synced(server, id);
}
const synced = (server, id) =>
  until("the bank feed syncs", 90, async () => {
    const c = (await call(server, OWNER, "GET", "/connections")).find((x) => x.id === id);
    if (c.status === "error") throw new Error(c.lastError);
    return c.status === "ok" && c.lastSyncAt !== null && c.activeJob === null && c.lastError === null;
  });

async function simulate(server) {
  const scenario = (await call(server, OWNER, "GET", "/retirement/scenarios")).items[0];
  const { run } = await call(server, OWNER, "POST", `/retirement/scenarios/${scenario.id}/runs`, { force: true });
  const done = await until("the retirement run finishes", 240, async () => {
    const r = await call(server, OWNER, "GET", `/retirement/runs/${run.id}`);
    if (["failed", "error", "canceled", "cancelled"].includes(r.status)) throw new Error(JSON.stringify(r).slice(0, 500));
    return r.summary ? r : null;
  });
  check(done.pathsDone === done.paths && done.paths > 0, `a retirement run of ${done.paths} paths finished, ${done.successBp / 100}% succeed`);
  return done;
}

// ---- The steps ----

async function containers(server) {
  section("What the containers run as, and the processor limit");
  for (const [service, uid] of [["web", "1000"], ["worker", "1000"], ["backup", "70"], ["db", "70"]]) {
    // Process 1 (what `exec` runs as says nothing about it: backup and db start as root and drop).
    same(uid, server.compose(`exec -T -u 0 ${service} stat -c %u /proc/1`).stdout.trim(), `${service} runs as uid ${uid}`);
  }
  check(server.compose("exec -T web sh -c 'touch /app/probe'", { fails: true }).code !== 0, "the web container cannot change the app");
  same(["proxy"], SERVICES.filter((s) => run(`docker port ${server.container(s)}`).stdout.trim() !== ""), "only Caddy publishes ports");

  const v2 = run("docker info -f '{{.CgroupVersion}}'").stdout.trim() === "2";
  const threads = () => Number(/retirement simulations run on (\d+) thread/.exec(server.compose("logs --no-log-prefix worker").out.split("\n").filter((l) => l.includes("retirement simulations")).at(-1))?.[1]);
  const cores = availableParallelism();
  same(Math.min(8, Math.max(1, cores - 1)), threads(), `without a limit the worker uses ${Math.min(8, Math.max(1, cores - 1))} threads on ${cores} processors`);
  const id = server.container("worker");
  run(`docker update --cpus 1.5 ${id} && docker restart ${id}`);
  await server.healthy(["worker"]);
  const file = v2 ? "cpu.max" : "cpu/cpu.cfs_quota_us";
  same(v2 ? "150000 100000" : "150000", server.compose(`exec -T worker cat /sys/fs/cgroup/${file}`).stdout.trim(), `under --cpus 1.5 the container's ${file} (cgroup v${v2 ? 2 : 1}) says so`);
  same(Math.min(2, Math.max(1, cores - 1)), threads(), "and the worker, reading it, uses no more than two threads");
  server.compose("up -d --force-recreate worker");
  await server.healthy(["worker"]);
}

async function stopAndStart(server) {
  section("docker stop and start of each service");
  await idle(server);
  const kept = ["account", "balance_snapshot", "transaction", "lot", "holding_snapshot", "sim_run", "sim_run_path", "connection", "user", "month_plan"];
  const count = () => kept.map((t) => server.sql(`select '${t} ' || count(*) from "${t}"`)).join(", ");
  const before = count();
  for (const service of SERVICES) {
    const id = server.container(service);
    run(`docker stop ${id}`);
    run(`docker start ${id}`);
    await server.healthy();
    await until("the app answers", 30, () => call(server, OWNER, "GET", "/accounts"));
    say(`ok  ${service} stopped and started; every service is healthy again and the session still holds`);
  }
  same(before, count(), "nothing was lost");
}

/** The off-site copy over HTTP: rclone to a WebDAV server, then that server gone, then back. */
async function offsite(server) {
  section("The off-site copy, over HTTP");
  const dav = "meridian-rehearsal-webdav";
  const network = `meridian-rehearsal-${server.name}_egress`;
  const serve = () => run(`docker run -d --name ${dav} --network ${network} --entrypoint rclone ${IMAGES}-backup serve webdav /srv --addr :8080 --user household --pass rehearsal`);
  const health = () => server.compose("exec -T backup /bin/sh /backup.sh --health", { fails: true });
  try {
    serve();
    server.set({ BACKUP_COPY_CMD: `'rclone copy "$1" ":webdav,url=\\"http://${dav}:8080\\",user=household,pass=$(rclone obscure rehearsal):$2"'` });
    server.sh(`${COMPOSE} up -d`);
    await server.healthy();
    server.compose("exec -T backup /backup.sh");
    const here = readdirIn(server, "/backups/daily");
    same(here, run(`docker exec ${dav} ls /srv/daily`).stdout.trim().split("\n").sort(), "every daily backup reached the other server");
    check(health().code === 0, "the backup container is healthy");
    run(`docker rm -f -v ${dav}`);
    const failed = server.compose("exec -T backup /backup.sh", { fails: true });
    same(3, failed.code, "with the other server gone the backup is made and the copy reported as failed");
    check(health().code !== 0 && health().out.includes("the off-site copy is failing"), "its healthcheck says the off-site copy is failing");
    const view = await call(server, OWNER, "GET", "/system/backups");
    check(/fail/.test(JSON.stringify(view.offsite ?? view)), "Settings > Backups says it too", JSON.stringify(view));
    serve();
    server.compose("exec -T backup /backup.sh");
    same(readdirIn(server, "/backups/daily").slice(-2), run(`docker exec ${dav} ls /srv/daily`).stdout.trim().split("\n").sort().slice(-2), "with it back, the next backup also copies the one that was missed");
    check(health().code === 0, "and the healthcheck passes again");
    server.set({ BACKUP_COPY_CMD: "" });
    server.sh(`${COMPOSE} up -d`);
    await server.healthy();
    check(health().out.includes("no off-site copy is made"), "with the setting removed it says that no copy is made");
  } finally {
    run(`docker rm -f -v ${dav}`, { fails: true });
  }
}
const readdirIn = (server, dir) => server.compose(`exec -T backup ls ${dir}`).stdout.trim().split("\n").filter((f) => f.endsWith(".enc")).sort();

const HEADING = "### Moving to a new server, or starting again after a loss";
const EXAMPLE = "meridian-20261013T020000Z.sql.gz.enc";

async function newServer(server, backup, settings) {
  const commands = readmeCommands(HEADING, 1).map((c) => c.replaceAll(`/path/to/${EXAMPLE}`, backup).replaceAll(EXAMPLE, path.basename(backup)));
  let restored = "";
  for (const command of commands) {
    if (command.includes("/restore.sh")) {
      server.set({ BACKUP_PASSPHRASE: "not-the-passphrase" });
      server.sh(`${COMPOSE} up -d db backup`);
      const wrong = await server.terminal(command, [[/Type the database name to go on: /, "meridian"]]);
      check(wrong.code !== 0 && /wrong BACKUP_PASSPHRASE, not the one it was made with.*nothing was changed/s.test(wrong.out), "a wrong BACKUP_PASSPHRASE is refused, and nothing is changed", wrong.out);
      same("0", server.sql(`select count(*) from information_schema.tables where table_schema = 'public'`), "the new database is still empty");
      server.set({ BACKUP_PASSPHRASE: settings.BACKUP_PASSPHRASE });
      server.sh(`${COMPOSE} up -d db backup`);
    }
    say(`$   ${command}`);
    const result = await server.terminal(command, [[/Type the database name to go on: /, "meridian"]]);
    check(result.code === 0, `README: ${command.slice(0, 90)}`, result.out.slice(-3000));
    if (command === "cp .env.example .env") server.set(settings);
    if (command.includes("/restore.sh")) {
      restored = result.out;
      server.afterRestore = tables(server);
    }
  }
  return restored;
}

async function succeeds(server, command) {
  const result = await server.terminal(command, []);
  check(result.code === 0, `README: ${command.slice(COMPOSE.length + 1)}`, result.out.slice(-2000));
}

async function main() {
  const only = process.argv.includes("--start");
  writeOverlay();
  const a = server("a");
  const b = server("b");
  servers.push(a, b);
  for (const s of servers) s.destroy();

  section("Server A: README, \"Quick start (home server)\"");
  const secrets = { POSTGRES_PASSWORD: hex(32), SESSION_SECRET: hex(32), SECRETS_KEY: randomBytes(32).toString("base64"), BACKUP_PASSPHRASE: hex(32), SITE_ADDRESS: SITE };
  const [copy, up, ps] = readmeCommands("**2. Fill in the settings and start.**");
  a.sh(copy);
  a.set(secrets);
  a.sh(up);
  await a.up();
  same(SERVICES.length + 1, a.sh(`${ps} -q`).stdout.trim().split("\n").length, "the five services run (and the rehearsal's bank feed)");
  await containers(a);
  if (only) return;

  section("Server A: a household");
  await fill(a, claims[0]);
  await stopAndStart(a);
  await offsite(a);

  section("The last backup, and the loss of server A");
  await awayFromMidnight(8);
  await idle(a);
  const seen = await pages(a, OWNER);
  a.compose("stop web worker");
  const before = tables(a);
  const [, checkNow] = readmeCommands("**4. Make the first backup** once the owner exists, and prove that it restores:");
  // The old server's part of "Moving to a new server", with the check of the first backup before it goes.
  const [backupNow, copyOut, down] = readmeCommands(HEADING);
  for (const command of [backupNow, checkNow]) await succeeds(a, command);
  sameTables(before, tables(a), "the backup and its check changed nothing");
  const newest = readdirIn(a, "/backups/daily").at(-1);
  const kept = path.join(work, "off-site");
  mkdirSync(kept);
  const backup = path.join(kept, newest);
  await succeeds(a, copyOut.replace(EXAMPLE, newest));
  renameSync(path.join(a.dir, newest), backup);
  const bytes = readFileSync(backup);
  check(!Object.values(secrets).some((s) => bytes.includes(s)) && bytes.subarray(0, 8).toString() === "Salted__", `the backup file (${statSync(backup).size} bytes) is encrypted and holds none of the keys`);
  await succeeds(a, down);
  a.destroy();
  same("", run("docker volume ls -q --filter name=meridian-rehearsal-a_").stdout, "server A and its volumes are gone");

  section("Server B: README, \"Moving to a new server\"");
  // Only what the README asks for: the two keys, and new passwords for the rest.
  const moved = { ...secrets, POSTGRES_PASSWORD: hex(32), SESSION_SECRET: hex(32) };
  const restored = await newServer(b, backup, moved);
  const empty = Object.keys(before).filter((t) => before[t].startsWith("0 "));
  say(`    (empty on server A, so compared as empty: ${empty.join(", ")})`);
  sameTables(before, b.afterRestore, `every table came back row for row (${Object.keys(before).length} tables, ${Object.values(before).reduce((n, t) => n + Number(t.split(" ")[0]), 0)} rows)`);
  await b.up();
  await signIn(b, OWNER);
  await signIn(b, VIEWER);
  say("ok  owner and viewer signed in with their passwords and the authenticators of server A");
  await idle(b);
  const now = await pages(b, OWNER);
  for (const url of Object.keys(seen)) same(seen[url], now[url], `${url} answers as on server A`);
  const feed = now["/connections"].find((c) => c.type === "simplefin");
  const syncedAt = feed.lastSyncAt;
  await call(b, OWNER, "POST", `/connections/${feed.id}/sync`, {});
  await until("a sync on server B", 90, async () => (await call(b, OWNER, "GET", "/connections")).find((c) => c.id === feed.id).lastSyncAt !== syncedAt);
  await synced(b, feed.id);
  check(/GET \/simplefin\/accounts 200/.test(b.compose("logs simplefin").out), "the stored access URL was decrypted: the bank feed accepted its credentials");
  await simulate(b);
  const drop = /^\[restore\] {3}(docker compose .*--drop-kept \S+)$/m.exec(restored)?.[1];
  check(drop && (await b.terminal(drop, [])).code === 0, "the printed command drops the empty database");
  for (const command of readmeCommands(HEADING, 2)) await succeeds(b, command);
  await b.healthy();

  section("A new BACKUP_PASSPHRASE: README, \"If a key or the passphrase is lost\"");
  const [old] = readdirIn(b, "/backups/daily");
  b.set({ BACKUP_PASSPHRASE: hex(32) });
  for (const command of readmeCommands("**`BACKUP_PASSPHRASE`.**")) await succeeds(b, command);
  const stale = b.compose(`exec -T backup /restore.sh --check /backups/daily/${old}`, { fails: true });
  check(stale.code !== 0 && stale.out.includes("wrong BACKUP_PASSPHRASE"), "a file made before does not open with the new one", stale.out);
  await b.healthy();

  section("A lost SECRETS_KEY: README, \"The encryption key\"");
  const rowsBefore = b.sql(`select count(*) from "transaction"`);
  b.set({ SECRETS_KEY: randomBytes(32).toString("base64") });
  b.sh(`${COMPOSE} up -d`, { fails: true });
  await until("web refuses the other key, and says why", 60, () => /SECRETS_KEY is not the key these secrets were encrypted with/.test(b.compose("logs --tail 60 web").out));
  const reset = readmeCommands("**When it is lost**");
  for (const command of reset) {
    say(`$   ${command}`);
    const result = await b.terminal(command, []);
    if (command.endsWith("reset-secrets-key")) check(result.code === 1 && /SECRETS_KEY opens 0 of the 3 stored secret\(s\)/.test(result.out), "it lists the three secrets that cannot be read", result.out);
    else check(result.code === 0, `README: ${command.slice(COMPOSE.length + 1, 110)}`, result.out);
    if (command.endsWith("--confirm")) check(result.out.includes(OWNER.name) && result.out.includes(VIEWER.name) && result.out.includes("Example Bank feed"), "it names the two members and the connection", result.out);
  }
  await b.up();
  for (const member of [OWNER, VIEWER]) {
    delete member.cookie;
    await call(b, member, "POST", "/auth/login", { username: member.name, password: member.password });
    await enroll(b, member);
  }
  say("ok  both members signed in with the password and set up a new authenticator");
  const lost = (await call(b, OWNER, "GET", "/connections")).find((c) => c.type === "simplefin");
  same("error", lost.status, "the connection says what to do", lost.lastError);
  await call(b, OWNER, "DELETE", `/connections/${lost.id}`);
  await connect(b, "Example Bank feed", claims[1]);
  same("2", b.sql(`select count(*) from account where external_id like 'FEED-%' and connection_id is not null`), "added again with a new setup token, the connection has its two accounts back");
  same(rowsBefore, b.sql(`select count(*) from "transaction"`), "and no transaction was lost or doubled");

  section("An older backup under this code");
  await olderBackup(b);
  section("Done");
}

/** A backup made four migrations ago: its database is built with the migrations of that time, backed up, restored, and brought up to date by the start of web. */
async function olderBackup(server) {
  const drizzle = path.join(root, "packages/db/drizzle");
  const journal = JSON.parse(readFileSync(path.join(drizzle, "meta/_journal.json"), "utf8"));
  const past = journal.entries.slice(0, -4);
  server.compose("stop web worker");
  server.sql(`create database older`, "postgres");
  // What Drizzle's migrator does: each file's statements, and a row with its digest and date.
  server.sql(
    [
      `create schema drizzle; create table drizzle.__drizzle_migrations (id serial primary key, hash text not null, created_at bigint);`,
      ...past.map((entry) => {
        const text = readFileSync(path.join(drizzle, `${entry.tag}.sql`), "utf8");
        return `begin;\n${text.replaceAll("--> statement-breakpoint", "\n")}\n;insert into drizzle.__drizzle_migrations (hash, created_at) values ('${createHash("sha256").update(text).digest("hex")}', ${entry.when}); commit;`;
      }),
      `insert into "user" (username, password_hash, role) select 'before', 'x', 'owner';`,
      `insert into account (name, type, tax_treatment, balance_cents, balance_date) values ('Old account', 'savings', 'none', 123456, '2026-01-31');`,
    ].join("\n"),
    "older",
  );
  const made = server.compose("exec -T -e POSTGRES_DB=older backup /backup.sh");
  const file = /wrote and verified (\S+)/.exec(made.out)[1];
  const { code: restoreCode, out } = await server.terminal(`${COMPOSE} exec backup /restore.sh ${file}`, [[/Type the database name to go on: /, "meridian"]]);
  check(restoreCode === 0 && out.includes(`(${past.length} migrations,`), `a backup with ${past.length} of the ${journal.entries.length} migrations is restored`, out);
  server.sh(`${COMPOSE} start web worker`);
  await server.up();
  same(String(journal.entries.length), server.sql("select count(*) from drizzle.__drizzle_migrations"), "web applied the newer migrations when it started");
  same("Old account|123456", server.sql("select name, balance_cents from account"), "its data is there");
  await call(server, {}, "GET", "/auth/status");
}

const servers = [];
let failed = false;
try {
  await main();
} catch (error) {
  failed = true;
  console.error(`\nFAILED: ${error.message}`);
  for (const s of servers) if (existsSync(path.join(s.dir, ".env"))) console.error(s.compose("ps -a", { fails: true }).out);
} finally {
  if (process.env.REHEARSAL_KEEP !== "1") {
    for (const s of servers) {
      // The backup container owns this folder: it is emptied from inside a container.
      if (existsSync(path.join(s.dir, "deploy/backups"))) run(`docker run --rm --entrypoint sh -v '${s.dir}/deploy:/d' ${IMAGES}-backup -c 'rm -rf /d/backups /d/backup-config'`, { fails: true });
      s.destroy();
    }
    rmSync(work, { recursive: true, force: true });
  } else console.error(`kept: ${work} (${readdirSync(work).join(", ")})`);
}
process.exitCode = failed ? 1 : 0;
