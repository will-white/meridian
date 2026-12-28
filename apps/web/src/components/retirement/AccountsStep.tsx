import { Link } from "react-router";
import { ASSUMED_ALLOCATION, type BaselineAccount, type ClassWeights, type OwnerId } from "@meridian/shared";
import { accountTypeLabel, money, shortDate } from "../../lib/format.js";
import { provenanceLabel } from "../../lib/retirementForms.js";
import { bucketLabel, BUCKETS } from "../../lib/retirementFormat.js";
import { allocationProvenance, basisProvenance, effectiveAccount, expenseRatioInput, ownerLabel, parseExpenseRatio, peopleOptions } from "../../lib/retirementProfileForm.js";
import { accountGroups, issueFieldId } from "../../lib/retirementStates.js";
import { formatPpm } from "../../lib/investments.js";
import { Card } from "../ui.js";
import { CheckField, InputField, IssueAnchor, MixBar, MoneyField, SeedHintText, SelectField, WeightsField } from "./fields.js";
import { GlidePathEditor } from "./GlidePathEditor.js";
import { useForm } from "./formContext.js";

function AccountCard({ account, basisText, allocationText }: { account: BaselineAccount; basisText: string | undefined; allocationText: string | undefined }) {
  const form = useForm();
  const id = account.accountId;
  const at = `accounts.${id}`;
  const setting = form.doc.accounts[id];
  const effective = effectiveAccount(form.effective, id);
  const couple = form.doc.people.p2 !== undefined;
  const bucket = account.bucket!;
  const personal = bucket === "pre_tax" || bucket === "roth" || bucket === "hsa";
  const owners: Array<{ value: OwnerId; label: string }> = [...peopleOptions(form.doc), ...(personal ? [] : [{ value: "joint" as const, label: "Joint" }])];
  const included = setting?.include !== false && account.valueCents !== undefined;
  // Everything the plan says about this account, in one place: some of it is about fields inside the closed details.
  const issues = form.issues.filter((i) => i.path === at || i.path.startsWith(`${at}.`));
  const start: ClassWeights = effective?.allocation ?? ASSUMED_ALLOCATION;
  const basis = setting?.basisCents;
  return (
    <li className="ret-item ret-account" id={issueFieldId(at)} tabIndex={-1}>
      <div className="row space wrap">
        <div>
          <strong>{account.name}</strong> <span className="muted small">{accountTypeLabel(account.type)}</span>
        </div>
        <div className="num">
          <strong>{account.valueCents === undefined ? "—" : money(account.valueCents)}</strong> <span className="muted small">{account.valuationDate ? `as of ${shortDate(account.valuationDate)}` : "no value"}</span>
        </div>
      </div>
      <div className="row wrap ret-account-main">
        <CheckField path={`${at}.include`} label="In the plan" checked={included} disabled={account.valueCents === undefined} onChange={(on) => form.set(`${at}.include`, on ? undefined : false)} show={(v) => (v === false ? "no" : "yes")} />
        {included && couple && (
          <SelectField<OwnerId>
            path={`${at}.owner`}
            label="Owner"
            options={owners}
            selected={setting?.owner ?? effective?.owner}
            unset="Choose the owner…"
            issues={false}
            show={(v) => ownerLabel(form.doc, v as OwnerId)}
          />
        )}
      </div>
      {included && effective?.allocation && effective.allocationSource && bucket !== "cash" && (
        <div className="ret-field">
          <MixBar weights={effective.allocation} />
          <span className="muted small">
            {mixSource(allocationText, provenanceLabel(allocationProvenance(effective.allocationSource, form.changed(`${at}.allocation`))))}
          </span>
        </div>
      )}
      {included && bucket === "taxable" && effective?.basisCents !== undefined && (
        <div className="small">
          Cost basis {money(effective.basisCents)}
          {basisText ? ` (${basisText})` : ""}{" "}
          <SeedHintText
            provenance={basisProvenance(account, basis !== undefined, form.changed(`${at}.basisCents`))}
            valueCents={effective.basisCents}
            liveCents={account.basis?.knownCents}
            onUseLive={() => form.set(`${at}.basisCents`, undefined)}
          />
        </div>
      )}
      {issues.length > 0 && (
        <div className="ret-notes">
          {issues.map((i, k) => (
            <p key={k} className={`small ret-issue ${i.severity === "error" ? "error" : "tone-warn"}`}>
              {i.message}
            </p>
          ))}
        </div>
      )}
      {setting === undefined && !form.readOnly && (
        <p className="small">
          <button type="button" className="link small" onClick={() => form.set(at, {})}>
            The defaults are right for this account
          </button>
        </p>
      )}
      {included && bucket !== "cash" && (
        <details className="ret-details">
          <summary>{form.readOnly ? "Details" : "Correct the mix, cost basis or fund costs"}</summary>
          <div className="ret-stack">
            <WeightsField path={`${at}.allocation`} legend="What this account is invested in" start={start} add="Type what this account is invested in" remove={account.weights ? "Use the holdings instead" : "Remove the typed mix"} issues={false} />
            <div className="ret-fields">
              {bucket === "taxable" && <MoneyField path={`${at}.basisCents`} label="Cost basis" unit="$" blank="absent" absent="From live data" issues={false} hint="What was paid for what it holds now. Blank uses the live figure." />}
              {bucket === "roth" && <MoneyField path={`${at}.rothContributionBasisCents`} label="Roth contributions to date" unit="$" blank="absent" absent="Unknown" issues={false} hint="Optional. Contributions can be withdrawn before 59½ without tax or penalty." />}
              <InputField
                path={`${at}.expenseRatioPpm`}
                label="Fund costs a year"
                unit="%"
                className="ret-short"
                inputMode="decimal"
                parse={parseExpenseRatio}
                format={(v) => expenseRatioInput(Number(v))}
                absent={account.expenseRatio === undefined ? "Unknown" : `${formatPpm(account.expenseRatio.ppm)} from the holdings`}
                issues={false}
                placeholder={account.expenseRatio === undefined ? "" : expenseRatioInput(account.expenseRatio.ppm)}
                hint={account.expenseRatio === undefined ? "The holdings' weighted expense ratio, for example 0.04." : `Blank uses ${formatPpm(account.expenseRatio.ppm)}, measured from the holdings.`}
              />
            </div>
            <GlidePathEditor path={`${at}.glidePath`} start={start} add="Give this account its own glide path" remove="Follow the household instead" />
          </div>
        </details>
      )}
    </li>
  );
}

/** "Mix: from the holdings (from live data)"; "Mix: typed" once; an assumed mix says so itself. */
function mixSource(source: string | undefined, provenance: string): string {
  if (source?.endsWith("(assumed)")) return `Mix: ${source}`;
  return source === undefined || source === provenance ? `Mix: ${provenance}` : `Mix: ${source} (${provenance})`;
}

/** Step 2 (§5.2 "Accounts step"): the live accounts by tax bucket, what the plan makes of each, the mix of unclassified accounts and the household glide path. */
export function AccountsStep() {
  const form = useForm();
  const { groups, outside } = accountGroups(form.baseline, form.effective ?? null, []);
  const ids = new Set(form.baseline.accounts.map((a) => a.accountId));
  const dangling = form.issues.filter((i) => i.code === "dangling_account_setting" && i.path.startsWith("accounts."));
  const unclassified = form.baseline.accounts.some((a) => a.bucket !== undefined && a.bucket !== "cash" && a.weights === undefined);
  const targets = form.baseline.allocationTargets;
  const total = form.effective?.includedTotalCents;
  return (
    <>
      <IssueAnchor path="accounts">
        {total !== undefined && (
          <p>
            <strong>{money(total)}</strong> <span className="muted">in the plan{bucketTotals(form.effective!.byBucketCents)}</span>
          </p>
        )}
      </IssueAnchor>
      {groups.length === 0 && (
        <p>
          No account the planner can use yet. <Link to="/accounts">Add an investment account</Link> or <Link to="/connections">connect one</Link>.
        </p>
      )}
      {groups.map((g) => (
        <Card key={g.bucket} title={g.label} actions={<Link to={g.link.to}>{g.link.label}</Link>}>
          <ul className="ret-items">
            {g.accounts.map((row) => (
              <AccountCard key={row.accountId} account={form.baseline.accounts.find((a) => a.accountId === row.accountId)!} basisText={row.basis} allocationText={row.allocation} />
            ))}
          </ul>
        </Card>
      ))}
      {outside.length > 0 && (
        <Card title="Not in the plan">
          <ul className="ret-plain">
            {outside.map((o, i) => (
              <li key={i}>
                {o.name} <span className="muted small">{o.reason}</span>
              </li>
            ))}
          </ul>
        </Card>
      )}
      {dangling.length > 0 && (
        <Card title="Accounts that are gone">
          <p className="small">The profile still has settings for accounts that are no longer in the live data. They are ignored.</p>
          {!form.readOnly && (
            <button type="button" className="secondary" onClick={() => form.set("accounts", Object.fromEntries(Object.entries(form.doc.accounts).filter(([id]) => ids.has(id))))}>
              Remove these settings
            </button>
          )}
        </Card>
      )}
      <Card title="Mix over time">
        <IssueAnchor path="allocation" className="ret-stack">
          {(unclassified || form.doc.allocation.unclassified !== undefined) && (
            <div>
              <h3>Accounts whose holdings are unknown</h3>
              <p className="muted small">
                {form.doc.allocation.unclassified !== undefined
                  ? "This mix stands in for every account without holdings or a mix of its own."
                  : targets
                    ? "Until you say what they hold, the plan uses the household's allocation targets."
                    : "Until you say what they hold, the plan uses the household's overall mix, or 60% US stock and 40% bonds."}
              </p>
              <WeightsField path="allocation.unclassified" legend="Mix for accounts whose holdings are unknown" start={targets ?? ASSUMED_ALLOCATION} add="Type one mix for these accounts" remove="Remove this mix" />
            </div>
          )}
          <div>
            <h3>Glide path</h3>
            <p className="muted small">
              {form.doc.allocation.glidePath === undefined
                ? "Without a glide path every account keeps its mix for the whole plan."
                : "Every account except cash moves along this path, whatever it holds today. Between two ages the mix changes in a straight line."}
            </p>
            <GlidePathEditor path="allocation.glidePath" start={targets ?? ASSUMED_ALLOCATION} add="Add a glide path for the household" remove="Remove the glide path" />
          </div>
        </IssueAnchor>
      </Card>
    </>
  );
}

function bucketTotals(byBucket: Partial<Record<(typeof BUCKETS)[number], string>>): string {
  const parts = BUCKETS.filter((b) => (byBucket[b] ?? "0") !== "0").map((b) => `${bucketLabel(b)} ${money(byBucket[b])}`);
  return parts.length === 0 ? "" : `: ${parts.join(", ")}`;
}

