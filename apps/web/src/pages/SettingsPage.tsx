import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import { formatCents, localDateInTimeZone } from "@meridian/shared";
import type { AccountView, CategoryView, HouseholdSettingView, SecurityView } from "@meridian/shared";
import { api } from "../lib/api.js";
import { parseThreshold } from "../lib/accountForms.js";
import { accountTypeLabel, money } from "../lib/format.js";
import { bpToPpInput, dollarsToCents, ppToBp } from "../lib/investments.js";
import { securityLabel } from "../lib/investmentForms.js";
import { Card, CurrentOption, ErrorText, LoadErrors } from "../components/ui.js";
import { useIsViewer } from "../components/investments/queries.js";
import { BackupsCard } from "../components/settings/BackupsCard.js";
import { InstallCard } from "../components/settings/InstallCard.js";
import { SecuritySettings } from "../components/settings/SecuritySettings.js";
import { useUnsavedGuard } from "../lib/unsavedGuard.js";
import "./SettingsPage.css";

export interface Form {
  planStartMonth: string;
  zeroBased: boolean;
  threshold: string;
  primaryAccountId: string;
  projectionDefaultDays: string;
  timezone: string;
  /** Phase 3: the investments card. */
  benchmarkSecurityId: string;
  investmentIncomeCategoryId: string;
  /** Percentage points with one decimal ("5.0"). */
  rebalanceBand: string;
  /** Dollars. */
  rebalanceMinTrade: string;
}

/** Wire shape of PATCH /settings (UpdateHouseholdSettingBody); only changed fields are sent. */
interface Patch {
  planStartMonth?: string;
  zeroBased?: boolean;
  lowBalanceThresholdCents?: string;
  primaryAccountId?: string | null;
  projectionDefaultDays?: number;
  timezone?: string;
  benchmarkSecurityId?: string | null;
  investmentIncomeCategoryId?: string | null;
  rebalanceBandBp?: number;
  rebalanceMinTradeCents?: string;
}

const HORIZON_PRESETS = [30, 60, 90, 180, 365] as const;
/** Keys that depend on the settings: plan start month moves carried-in, threshold and horizon move the projection; the benchmark, band and feed category move the investments views. */
const DEPENDENT_KEYS = [["settings"], ["plan"], ["dashboard"], ["cashflow"], ["investments"], ["valuation"]] as const;

export function fromView(v: HouseholdSettingView): Form {
  return {
    planStartMonth: v.planStartMonth,
    zeroBased: v.zeroBased,
    threshold: formatCents(BigInt(v.lowBalanceThresholdCents)),
    primaryAccountId: v.primaryAccountId ?? "",
    projectionDefaultDays: String(v.projectionDefaultDays),
    timezone: v.timezone,
    benchmarkSecurityId: v.benchmarkSecurityId ?? "",
    investmentIncomeCategoryId: v.investmentIncomeCategoryId ?? "",
    rebalanceBand: bpToPpInput(v.rebalanceBandBp),
    rebalanceMinTrade: formatCents(BigInt(v.rebalanceMinTradeCents)),
  };
}

/** The fields that differ from the saved settings, parsed; or what is wrong. */
export function buildPatch(form: Form, current: HouseholdSettingView): { ok: true; patch: Patch } | { ok: false; error: string } {
  const patch: Patch = {};
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(form.planStartMonth)) return { ok: false, error: "Plan start month must be a month (YYYY-MM)" };
  if (form.planStartMonth !== current.planStartMonth) patch.planStartMonth = form.planStartMonth;
  if (form.zeroBased !== current.zeroBased) patch.zeroBased = form.zeroBased;
  // String math, bounded like every amount, "Too large" in dollars (audit a8-ledger-ui-14); blank is 0.
  const parsedThreshold = parseThreshold(form.threshold);
  if (!parsedThreshold.ok) return { ok: false, error: parsedThreshold.error };
  const threshold = parsedThreshold.cents ?? 0n;
  if (threshold.toString() !== current.lowBalanceThresholdCents) patch.lowBalanceThresholdCents = threshold.toString();
  const primary = form.primaryAccountId === "" ? null : form.primaryAccountId;
  if (primary !== current.primaryAccountId) patch.primaryAccountId = primary;
  const days = Number(form.projectionDefaultDays);
  if (!Number.isInteger(days) || days < 1 || days > 366) return { ok: false, error: "Projection default must be a whole number of days from 1 to 366" };
  if (days !== current.projectionDefaultDays) patch.projectionDefaultDays = days;
  const tz = form.timezone.trim();
  if (tz === "") return { ok: false, error: "Time zone is required" };
  if (tz !== current.timezone) patch.timezone = tz;
  const benchmark = form.benchmarkSecurityId === "" ? null : form.benchmarkSecurityId;
  if (benchmark !== current.benchmarkSecurityId) patch.benchmarkSecurityId = benchmark;
  const category = form.investmentIncomeCategoryId === "" ? null : form.investmentIncomeCategoryId;
  if (category !== current.investmentIncomeCategoryId) patch.investmentIncomeCategoryId = category;
  const bandBp = ppToBp(form.rebalanceBand);
  if (bandBp === null) return { ok: false, error: "The rebalance band is a number of percentage points from 0 to 50 with at most one decimal" };
  if (bandBp !== current.rebalanceBandBp) patch.rebalanceBandBp = bandBp;
  const minTrade = dollarsToCents(form.rebalanceMinTrade);
  if (minTrade === null) return { ok: false, error: "The minimum trade is a dollar amount" };
  if (minTrade !== current.rebalanceMinTradeCents) patch.rebalanceMinTradeCents = minTrade;
  return { ok: true, patch };
}

function zoneKnownHere(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function zoneList(): string[] {
  try {
    return typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [];
  } catch {
    return [];
  }
}

/**
 * Household settings (one row): plan start month, zero-based presentation,
 * the cash-flow threshold and primary account, the default projection horizon
 * and the IANA time zone that defines "today" for the worker. The server
 * validates the time zone and the primary account; its message is shown as is.
 * Below it: the state of the backups, how to install the app, and sign-in and security (password, authenticator, sessions, household
 * members, sign-in activity), which is not part of the household form.
 */
export function SettingsPage() {
  const qc = useQueryClient();
  const viewer = useIsViewer();
  const settings = useQuery({ queryKey: ["settings"], queryFn: () => api<HouseholdSettingView>("/settings") });
  const accounts = useQuery({ queryKey: ["accounts"], queryFn: () => api<AccountView[]>("/accounts") });
  const securities = useQuery({ queryKey: ["securities", "all"], queryFn: () => api<SecurityView[]>("/investments/securities") });
  const categories = useQuery({ queryKey: ["categories"], queryFn: () => api<CategoryView[]>("/categories") });
  const [form, setForm] = useState<Form | null>(null);
  const [dirty, setDirty] = useState(false);
  const [clientError, setClientError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const zones = useMemo(zoneList, []);
  // Typed and put back is not a change.
  useUnsavedGuard(dirty && settings.data !== undefined && JSON.stringify(form) !== JSON.stringify(fromView(settings.data)));

  useEffect(() => {
    if (settings.data && !dirty) setForm(fromView(settings.data));
  }, [settings.data, dirty]);

  const save = useMutation({
    mutationFn: (patch: Patch) => api<HouseholdSettingView>("/settings", { method: "PATCH", body: patch }),
    onSuccess: (view) => {
      qc.setQueryData(["settings"], view);
      setForm(fromView(view));
      setDirty(false);
      setSaved(true);
      for (const queryKey of DEPENDENT_KEYS) void qc.invalidateQueries({ queryKey });
    },
  });

  const edit = (patch: Partial<Form>) => {
    setForm((f) => (f ? { ...f, ...patch } : f));
    setDirty(true);
    setSaved(false);
    setClientError(null);
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!form || !settings.data) return;
    const r = buildPatch(form, settings.data);
    if (!r.ok) return setClientError(r.error);
    if (Object.keys(r.patch).length === 0) {
      setDirty(false);
      return;
    }
    setClientError(null);
    save.mutate(r.patch);
  };

  const candidates = (accounts.data ?? []).filter((a) => a.onBudget && !a.closed);
  const current = settings.data;
  const primaryMissing = form !== null && form.primaryAccountId !== "" && accounts.data !== undefined && !candidates.some((a) => a.id === form.primaryAccountId);
  const tzKnown = form === null || form.timezone.trim() === "" || zoneKnownHere(form.timezone.trim());
  const tzToday = form && tzKnown && form.timezone.trim() !== "" ? localDateInTimeZone(new Date(), form.timezone.trim()) : null;
  const benchmarks = (securities.data ?? []).filter((s) => s.type !== "cash" && !s.archived);
  const benchmarkMissing = form !== null && form.benchmarkSecurityId !== "" && securities.data !== undefined && !benchmarks.some((s) => s.id === form.benchmarkSecurityId);
  const incomeCategories = (categories.data ?? []).filter((c) => c.bucket === "income" && !c.hidden);

  return (
    <>
      <h1>Settings</h1>
      <LoadErrors of={[settings, accounts, securities, categories]} />
      {settings.isPending && <p className="muted">Loading…</p>}
      {form && current && (
        <form className="settings-form" onSubmit={submit}>
          {/* The viewer role reads the settings and changes none (plan decision 19): every field is disabled and the save row is not shown. */}
          <fieldset className="settings-fieldset" disabled={viewer}>
            <Card title="Spending plan">
              <div className="settings-fields">
                <label>
                  Plan start month
                  <input type="month" value={form.planStartMonth} onChange={(e) => edit({ planStartMonth: e.target.value })} required />
                  <span className="muted small">Rollovers are computed from this month forward; nothing earlier is carried in.</span>
                </label>
                <label className="inline settings-check">
                  <input type="checkbox" checked={form.zeroBased} onChange={(e) => edit({ zeroBased: e.target.checked })} /> Zero-based: show "to assign" (income minus everything planned) instead of "left to spend"
                </label>
              </div>
            </Card>
            <Card title="Cash flow">
              <div className="settings-fields">
                <label>
                  Low-balance threshold
                  <input inputMode="decimal" value={form.threshold} onChange={(e) => edit({ threshold: e.target.value })} placeholder="500.00" />
                  <span className="muted small">
                    Checking and savings accounts without their own threshold warn below this line (currently {money(current.lowBalanceThresholdCents)}). Per-account thresholds are set on the Accounts
                    page.
                  </span>
                </label>
                <label>
                  Primary account
                  <select value={form.primaryAccountId} onChange={(e) => edit({ primaryAccountId: e.target.value })}>
                    <option value="">— none (first checking account) —</option>
                    {candidates.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name} ({accountTypeLabel(a.type)})
                      </option>
                    ))}
                    {accounts.data === undefined && <CurrentOption value={form.primaryAccountId} options={[]} label="(current account; the list has not loaded)" />}
                    {primaryMissing && <option value={form.primaryAccountId}>(current: not an on-budget open account)</option>}
                  </select>
                  <span className="muted small">Planned spending that cannot be attributed to an account is drawn from here.</span>
                </label>
                <label>
                  Default projection horizon (days)
                  <span className="row wrap">
                    <input type="number" min={1} max={366} step={1} value={form.projectionDefaultDays} onChange={(e) => edit({ projectionDefaultDays: e.target.value })} required />
                    {HORIZON_PRESETS.map((d) => (
                      <button key={d} type="button" className="link small" onClick={() => edit({ projectionDefaultDays: String(d) })}>
                        {d}
                      </button>
                    ))}
                  </span>
                </label>
              </div>
            </Card>
            <Card title="Household">
              <div className="settings-fields">
                <label>
                  Time zone
                  <input list="settings-zones" value={form.timezone} onChange={(e) => edit({ timezone: e.target.value })} placeholder="America/Denver" required autoComplete="off" spellCheck={false} />
                  <datalist id="settings-zones">
                    {zones.map((z) => (
                      <option key={z} value={z} />
                    ))}
                  </datalist>
                  <span className="muted small">
                    An IANA name such as America/Denver. Nightly jobs and "today" use it.
                    {tzToday ? ` Today there is ${tzToday}.` : ""}
                    {!tzKnown ? " This browser does not recognise that zone; the server will say whether it is valid." : ""}
                  </span>
                </label>
              </div>
            </Card>
            <Card title="Investments">
              <div className="settings-fields">
                <label>
                  Benchmark
                  <select value={form.benchmarkSecurityId} onChange={(e) => edit({ benchmarkSecurityId: e.target.value })}>
                    <option value="">— none —</option>
                    {benchmarks.map((s) => (
                      <option key={s.id} value={s.id}>
                        {securityLabel(s)}
                      </option>
                    ))}
                    {securities.data === undefined && <CurrentOption value={form.benchmarkSecurityId} options={[]} label="(current benchmark; the list has not loaded)" />}
                    {benchmarkMissing && <option value={form.benchmarkSecurityId}>(current: not an active security)</option>}
                  </select>
                  <span className="muted small">
                    The Performance page compares every account with the same deposits made into this fund (a shadow portfolio). It is priced nightly even when nothing holds it; add one on the{" "}
                    <Link to="/investments/securities">Securities page</Link> if it is missing.
                  </span>
                </label>
                <label>
                  Investment income category
                  <select value={form.investmentIncomeCategoryId} onChange={(e) => edit({ investmentIncomeCategoryId: e.target.value })}>
                    <option value="">— none (income feeds stay off) —</option>
                    {incomeCategories.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                    <CurrentOption
                      value={form.investmentIncomeCategoryId}
                      options={incomeCategories}
                      label={categories.data === undefined ? "(current category; the list has not loaded)" : "(current: not a visible income category)"}
                    />
                  </select>
                  <span className="muted small">
                    An income-bucket category that dividends and interest fed into the plan land in; each account chooses its feed mode on its{" "}
                    <Link to="/investments/income">Income page</Link>. {incomeCategories.length === 0 && categories.data !== undefined ? <Link to="/plan">Create one on the Plan page.</Link> : null}
                  </span>
                </label>
                <label>
                  Rebalance when a class drifts more than
                  <span className="row wrap">
                    <input inputMode="decimal" value={form.rebalanceBand} onChange={(e) => edit({ rebalanceBand: e.target.value })} className="settings-short" aria-label="Rebalance band in percentage points" />
                    <span className="muted">percentage points</span>
                  </span>
                  <span className="muted small">The Allocation page flags a class outside this band around its target and suggests trades (never executed).</span>
                </label>
                <label>
                  Ignore rebalance trades under
                  <span className="row wrap">
                    <span className="muted">$</span>
                    <input inputMode="decimal" value={form.rebalanceMinTrade} onChange={(e) => edit({ rebalanceMinTrade: e.target.value })} className="settings-short" aria-label="Minimum rebalance trade in dollars" />
                  </span>
                </label>
                <p className="muted small settings-note">
                  Prices: the provider, its schedule and each security's pricing mode are on the <Link to="/investments/prices">Prices page</Link> (PRICE_PROVIDER and TIINGO_API_KEY come from the environment, never from here).
                </p>
              </div>
            </Card>
          </fieldset>
          {viewer ? (
            <p className="muted small settings-actions">Settings are read-only for the viewer role. Last changed {new Date(current.updatedAt).toLocaleString()}</p>
          ) : (
            <div className="row wrap settings-actions">
              <button type="submit" disabled={!dirty || save.isPending}>
                {save.isPending ? "Saving…" : "Save settings"}
              </button>
              <button
                type="button"
                className="secondary"
                disabled={!dirty || save.isPending}
                onClick={() => {
                  setForm(fromView(current));
                  setDirty(false);
                  setClientError(null);
                }}
              >
                Discard changes
              </button>
              {saved && !dirty && <span className="notice">Saved.</span>}
              <span className="muted small">Last changed {new Date(current.updatedAt).toLocaleString()}</span>
            </div>
          )}
          {clientError && <ErrorText error={new Error(clientError)} />}
          <ErrorText error={save.error} />
        </form>
      )}
      {/* The installation itself: nothing here is a setting of the household. */}
      <div className="settings-form">
        <BackupsCard />
        <InstallCard />
      </div>
      {/* Outside the household form: every member manages their own sign-in, the owner also the household's members. */}
      <SecuritySettings />
    </>
  );
}
