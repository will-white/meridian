/**
 * A SimpleFIN server for the recovery rehearsal (scripts/recovery-rehearsal.mjs): invented accounts
 * behind https, one-time claims, and an access URL that works only with the right credentials.
 * FAKE_ACCESS is "user:password", FAKE_CLAIMS the claim codes it accepts once each.
 */
import { readFileSync } from "node:fs";
import { createServer } from "node:https";

const HOST = "simplefin.test:8443";
const access = process.env.FAKE_ACCESS;
const claims = new Set((process.env.FAKE_CLAIMS ?? "").split(",").filter(Boolean));
const day = 86_400;
const org = { domain: "bank.example", name: "Example Bank", id: "example" };

function accountSet() {
  const today = Math.floor(Date.now() / 1000 / day) * day + day / 2;
  const row = (id, daysAgo, amount, description) => ({ id, posted: today - daysAgo * day, amount, description });
  return {
    errlist: [],
    errors: [],
    accounts: [
      {
        org, id: "FEED-CHK", name: "Feed Checking", currency: "USD", balance: "1234.56", "balance-date": today,
        transactions: [row("F1", 20, "2500.00", "EXAMPLE PAYROLL"), row("F2", 18, "-63.10", "CORNER GROCERY"), row("F3", 9, "-300.00", "ONLINE TRANSFER TO SAVINGS")],
      },
      { org, id: "FEED-SAV", name: "Feed Savings", currency: "USD", balance: "800.00", "balance-date": today, transactions: [row("S1", 9, "300.00", "ONLINE TRANSFER FROM CHECKING")] },
    ],
  };
}

createServer({ key: readFileSync("/fake/key.pem"), cert: readFileSync("/fake/cert.pem") }, (req, res) => {
  const { pathname } = new URL(req.url, `https://${HOST}`);
  const answer = (status, body) => {
    console.log(`${req.method} ${pathname.replace(/claim\/.*/, "claim/...")} ${status}`);
    res.writeHead(status, { "content-type": typeof body === "string" ? "text/plain" : "application/json" });
    res.end(typeof body === "string" ? body : JSON.stringify(body));
  };
  const claim = /^\/simplefin\/claim\/(\w+)$/.exec(pathname)?.[1];
  if (req.method === "POST" && claim) return claims.delete(claim) ? answer(200, `https://${access}@${HOST}/simplefin`) : answer(403, "Forbidden");
  if (pathname !== "/simplefin/accounts") return answer(404, "Not found");
  const given = Buffer.from((req.headers.authorization ?? "").replace(/^Basic /, ""), "base64").toString();
  return given === access ? answer(200, accountSet()) : answer(403, "Forbidden");
}).listen(8443, () => console.log("ready"));
process.on("SIGTERM", () => process.exit(0));
