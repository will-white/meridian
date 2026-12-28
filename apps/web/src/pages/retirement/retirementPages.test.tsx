import { renderToStaticMarkup } from "react-dom/server";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { beforeAll, afterAll, describe, expect, it, vi } from "vitest";
import { PLANNER_DISCLAIMER, RetirementRulesView, type ProfileResponse } from "@meridian/shared";
import { App } from "../../App.js";
import { RefreshPreview } from "../../components/retirement/BaselineBanner.js";
import { metaKey, profileKey, rulesKey } from "../../components/retirement/queries.js";
import { META, noProfile, savedProfile, signedIn, text, TODAY } from "../../components/retirement/testFixtures.js";
import { NAV_LINKS, pageTitle } from "../../lib/navigation.js";

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 9, 14, 12) });
});
afterAll(() => {
  vi.useRealTimers();
});

function open(path: string, o: { role?: "owner" | "viewer"; profile?: ProfileResponse; rules?: RetirementRulesView } = {}): string {
  const qc = signedIn(o.role);
  qc.setQueryData(metaKey, META);
  if (o.profile) qc.setQueryData(profileKey(TODAY), o.profile);
  if (o.rules) qc.setQueryData(rulesKey(TODAY), o.rules);
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[path]}>
        <App />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("the Retirement shell", () => {
  it("is in the sidebar after Investments, and each page has its title", () => {
    const at = NAV_LINKS.findIndex(([to]) => to === "/retirement");
    expect(NAV_LINKS[at - 1]![0]).toBe("/investments");
    expect(["/retirement/profile", "/retirement/rules", "/retirement/scenarios/x", "/retirement"].map(pageTitle)).toEqual([
      "Profile · Retirement · Meridian",
      "Rules · Retirement · Meridian",
      "Scenario · Retirement · Meridian",
      "Results · Retirement · Meridian",
    ]);
  });

  it("shows the sub-pages, the active one and the planner's disclaimer", () => {
    const html = open("/retirement/profile", { profile: savedProfile() });
    const nav = /<nav class="inv-subnav" aria-label="Retirement pages">(.*?)<\/nav>/.exec(html)![1]!;
    expect(text(nav)).toBe("Results Decisions Profile Scenarios History Rules");
    expect(nav).toMatch(/aria-current="page"[^>]*>Profile/);
    expect(text(html)).toContain(PLANNER_DISCLAIMER);
  });
});

describe("the profile page", () => {
  it("without a profile the owner gets the wizard with where its values come from", () => {
    const t = text(open("/retirement/profile", { profile: noProfile() }));
    expect(t).toContain("Set up your retirement plan");
    expect(t).toContain("Seeded from your accounts and the last 12 months of your plan. Review and save.");
    expect(t).toContain("Save the plan");
    expect(t).toContain("4 fields need a value before this can be saved");
    expect(t).not.toContain("Refresh"); // the balances are live already
  });

  it("without a profile the viewer reads that there is none", () => {
    const html = open("/retirement/profile", { role: "viewer", profile: noProfile() });
    expect(text(html)).toContain("No retirement plan has been set up yet");
    expect(html).not.toMatch(/<input\b/);
  });

  it("a saved profile: the as-of date with Refresh, and Save once something changed; the viewer has neither", () => {
    const stale = savedProfile({ baselineStale: true, baselineAgeDays: 9 });
    const html = open("/retirement/profile", { profile: stale });
    expect(text(html)).toContain("Balances as of 10/13/26. These balances are 9 days old. Refresh");
    expect(html).toMatch(/<button type="button" disabled="">Save<\/button>/);
    const viewer = text(open("/retirement/profile", { role: "viewer", profile: stale }));
    expect(viewer).toContain("Balances as of 10/13/26.");
    expect(viewer).not.toMatch(/\bRefresh\b|\bSave\b|Discard/);
  });

  it("notices for a ledger too short and for no account the planner can use", () => {
    const base = noProfile();
    const profile = noProfile({ baseline: { ...base.baseline, accounts: [], window: { ...base.baseline.window, monthsWithData: 2 } } });
    const html = open("/retirement/profile", { profile });
    expect(text(html)).toContain("Fewer than three full months of spending are recorded: enter your yearly spending");
    expect(html).toMatch(/Connect or add an investment account \(<a href="\/accounts"/);
  });

  it("lists the scenarios with something to check", () => {
    const profile = savedProfile({ scenarioIssues: [{ scenarioId: "b0000000-0000-4000-8000-000000000002", name: "Retire early", issues: [{ code: "override_invalid", severity: "error", path: "", message: "It no longer applies." }] }] });
    expect(text(open("/retirement/profile", { profile }))).toContain("Retire early : It no longer applies.");
  });
});

describe("the refresh dialog's preview", () => {
  it("lists the changes, material ones first, and the plan's figures before and after", () => {
    const { baseline, effective } = savedProfile();
    const t = text(
      renderToStaticMarkup(
        <RefreshPreview
          preview={{
            current: baseline,
            proposed: baseline,
            proposedHash: "0".repeat(64),
            changes: [
              { kind: "account_value", path: "accounts.x", label: "Savings", beforeCents: "100", afterCents: "200", deltaCents: "100", material: false },
              { kind: "account_value", path: "accounts.k", label: "401(k)", beforeCents: "0", afterCents: "1230000", deltaCents: "1230000", material: true },
            ],
            effectiveBefore: effective,
            effectiveAfter: { ...effective!, baseSpendingCents: "4100000" },
          }}
        />,
      ),
    );
    expect(t).toContain("401(k) +$12,300 Savings +$1");
    expect(t).toContain("Base spending $40,000 → $41,000");
  });
});

describe("the rules page", () => {
  // Synthetic figures: the page formats what the data files hold.
  const per = (single: number, mfj: number) => ({ single, mfj });
  const rules: RetirementRulesView = {
    dataVersion: "2026.11.1",
    firstTaxYear: 2026,
    lastPublishedYear: 2026,
    stale: true,
    pendingLimits: [{ year: 2026, fields: ["ira"] }],
    years: [
      {
        schemaVersion: 1,
        taxYear: 2026,
        ordinary: { rates: [0.1, 0.12, 0.22, 0.24, 0.32, 0.35, 0.37], thresholds: { single: [0, 10, 20, 30, 40, 50, 60], mfj: [0, 20, 40, 60, 80, 100, 1200] } },
        standardDeduction: per(1000, 2000),
        additionalAged: per(100, 90),
        seniorDeduction: { amountPerPerson: 60, minAge: 65, phaseoutRate: 0.06, phaseoutStart: per(75, 150) },
        capitalGains: { rates: [0, 0.15, 0.2], zeroRateMax: per(1, 2), fifteenRateMax: per(3, 4), netLossLimit: 30 },
        niit: { rate: 0.038, threshold: per(5, 6) },
        socialSecurityTaxation: { base1: per(7, 8), base2: per(9, 10), rate1: 0.5, rate2: 0.85, maxShare: 0.85 },
        additionalTaxes: { earlyDistributionRate: 0.1, hsaNonQualifiedRate: 0.2 },
        contributionLimits: { employeeDeferral: 11, catchUp50: 12, catchUp60to63: 13, annualAdditions: 14, ira: 15, iraCatchUp50: 16, hsaSelf: 17, hsaFamily: 18, hsaCatchUp55: 19, pending: ["ira"] },
        payroll: { oasdiRate: 0.062, oasdiWageBase: 21, medicareRate: 0.0145, additionalMedicareRate: 0.009, additionalMedicareThreshold: per(22, 23) },
        socialSecurity: { cola: 0.028, earningsTestUnderFra: 24, earningsTestFraYear: 25 },
        sources: [{ title: "Example", url: "https://example.com/", retrieved: "2026-10-01", sha256: null }],
      },
    ],
    ruleSets: [
      { id: "current_law", label: "Current law", illustrative: false, lawChanges: [] },
      { id: "x", label: "Benefit cut", illustrative: true, lawChanges: [{ id: "c", label: "Benefits fall", description: "By a tenth.", illustrative: true }] },
    ],
    indexing: [{ path: "standardDeduction", index: "cpi", round: "floor_increase" }],
    taxDrag: { bonds: { dividendYieldBp: 0, qualifiedShareBp: 0, interestSpreadBp: 125, taxExemptShareBp: 0, gainDistributionRateBp: 0 } },
    notModelled: [{ id: "state", label: "State income tax", effect: "Taxes are understated." }],
    socialSecurityRules: [{ id: "fra", label: "Full retirement age", status: "secondary" }],
    sources: [
      { file: "tax/federal-2026.json", title: "Example", url: "https://example.com/", retrieved: "2026-10-01", sha256: null },
      { file: "x.json", title: "Odd link", url: "javascript:alert(1)", retrieved: "2026-10-01", sha256: null },
    ],
    disclaimer: PLANNER_DISCLAIMER,
  };

  it("shows the notes, tables, rule sets, what is left out and each rule's verification; the viewer too", () => {
    expect(RetirementRulesView.safeParse(rules).success).toBe(true);
    const html = open("/retirement/rules", { role: "viewer", rules });
    const t = text(html);
    expect(t).toContain("The tax tables end with 2026;");
    expect(t).toContain("Not yet published, carried at the previous year's amounts: 2026 (ira).");
    expect(t).toContain("37% $60 $1,200");
    expect(t).toContain("IRA $15 (last year's)");
    expect(t).toContain("Medicare payroll tax 1.45%");
    expect(t).toContain("Benefit cut illustrative Benefits fall. By a tenth.");
    expect(t).toContain("Bonds 0% 0% 1.25% 0% 0%");
    expect(t).toContain("State income tax Taxes are understated.");
    expect(t).toContain("Full retirement age Checked in a second source");
    expect(html).not.toContain("javascript:"); // only https sources are links
    expect(t).not.toContain("IRMAA"); // an engine without the charges' data shows no empty tables
  });

  it("IRMAA, the marketplace credit and the state's rates, each with its mark", () => {
    // CMS's 2027 surcharges and thresholds, the 2027 poverty line and Colorado's schedule, as packages/retirement/data/tax/ has them.
    const charges: RetirementRulesView["charges"] = {
      year: 2027,
      irmaa: { standardPartB: 209.4, thresholds: { single: [112000, 141000, 177000, 212000, 500000], mfj: [224000, 282000, 354000, 424000, 750000] }, partB: [83.7, 209.4, 335, 460.6, 502.4], partD: [15.4, 39.7, 64, 88.3, 96.4] },
      aca: {
        povertyGuideline: { one: 15960, each: 5680 },
        ruleSets: [
          { id: "current_law", label: "Current law", illustrative: false, cliffRatioBp: 40000, bands: [{ fromBp: 0, toBp: 13300, startBp: 215, endBp: 215 }, { fromBp: 30000, toBp: 40000, startBp: 1022, endBp: 1022 }] },
          { id: "enhanced_restored", label: "Enhanced credit", illustrative: true, cliffRatioBp: null, bands: [{ fromBp: 15000, toBp: 20000, startBp: 0, endBp: 200 }, { fromBp: 40000, toBp: null, startBp: 850, endBp: 850 }] },
        ],
      },
      states: [{ code: "CO", name: "Colorado", ruleSets: [{ id: "current_law", label: "Graduated rates", disputed: true, brackets: [{ from: 0, rateBp: 370 }, { from: 25000, rateBp: 420 }] }] }],
      figures: [{ id: "x", label: "Thresholds after 2027", status: "secondary", source: "Social Security Act" }],
    };
    expect(RetirementRulesView.safeParse({ ...rules, charges }).success).toBe(true);
    const t = text(open("/retirement/rules", { rules: { ...rules, charges } }));
    expect(t).toContain("The standard Part B premium is $209.40 a month");
    expect(t).toContain("1 above $112,000 above $224,000 $83.70 $15.40");
    expect(t).toContain("5 from $500,000 from $750,000 $502.40 $96.40");
    expect(t).toContain("$15,960 for one person and $5,680 for each further one");
    expect(t).toContain("No credit above 400% of the poverty line. Share of income paid before the credit Income over the poverty line Share 0% to 133% 2.15% 300% to 400% 10.22%");
    expect(t).toContain("Enhanced credit illustrative No income limit.");
    expect(t).toContain("150% to 200% 0% to 2% 400% and above 8.5%");
    expect(t).toContain("Colorado: Graduated rates challenged in court Rate on state taxable income above Rate Income 3.7% $0 4.2% $25,000");
    expect(t).toContain("Thresholds after 2027 Social Security Act Checked in a second source");
  });
});
