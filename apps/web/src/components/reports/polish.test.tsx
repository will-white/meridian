import { readFileSync } from "node:fs";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";
import { NET_WORTH_BANDS } from "@meridian/shared";
import { IncomeReportPage } from "../../pages/reports/IncomeReportPage.js";
import { NetWorthReportPage } from "../../pages/reports/NetWorthReportPage.js";
import { TransactionsPage } from "../../pages/TransactionsPage.js";
import { MonthTable } from "./MonthTable.js";

const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

describe("the table of a chart by month", () => {
  it("has every month and their sum", () => {
    // 1,234.56 − 0.56 + 0 = 1,234.00
    const t = text(renderToStaticMarkup(<MonthTable label="Dining" months={["2026-09", "2026-10", "2026-11"]} cents={["123456", "-56", "0"]} />));
    expect(t).toContain("Sep 2026 $1,234.56 Oct 2026 -$0.56 Nov 2026 $0.00 Total $1,234.00");
  });
});

describe("a report in which every figure is zero (Phase 6 review, REP-1)", () => {
  const meta = { from: "2019-01-01", to: "2019-01-31", today: "2026-10-13", accounts: [], tags: [], offBudgetSelected: false, tagsIgnored: false };
  const zero = { incomeCents: "0", billsCents: "0", spendingCents: "0", spentCents: "0", keptCents: "0", goalsCents: "0", rateBp: null };
  const show = (page: React.ReactElement, name: string, data: unknown) => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, retryOnMount: false } } });
    const html = () =>
      renderToStaticMarkup(
        <QueryClientProvider client={qc}>
          <MemoryRouter initialEntries={["/reports/x?from=2019-01-01&to=2019-01-31"]}>{page}</MemoryRouter>
        </QueryClientProvider>,
      );
    html();
    // The query the page asks for, answered.
    const q = qc.getQueryCache().getAll().find((x) => x.queryKey.includes(name))!;
    qc.setQueryData(q.queryKey, data);
    return text(html());
  };
  it("says so in place of an empty chart", () => {
    const month = { month: "2019-01", partial: false, uncategorized: { count: 0, cents: "0" }, ...zero };
    expect(show(<IncomeReportPage />, "income-spending", { meta, months: [month], total: zero })).toContain("No income or spending in this period.");
    const spent = { ...zero, billsCents: "100", spentCents: "100" };
    expect(show(<IncomeReportPage />, "income-spending", { meta, months: [{ ...month, ...spent }], total: spent })).toContain("Jan 2019");
    const point = { date: "2019-01-31", isToday: false, bands: NET_WORTH_BANDS.map((band) => ({ band, cents: "0" })), netWorthCents: "0", startedAccounts: [], endedAccounts: [] };
    expect(show(<NetWorthReportPage />, "net-worth", { meta, points: [point], changeCents: null })).toContain("No account has a balance in this period.");
  });
});

describe("the register's more filters", () => {
  const page = (search: string) => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, retryOnMount: false } } });
    qc.setQueryData(["accounts"], [1, 2, 3].map((n) => ({ id: U(n), name: `Account ${n}`, closed: n === 3 })));
    qc.setQueryData(["tags"], [{ id: U(9), name: "trip" }]);
    return renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={[`/transactions${search}`]}>
          <TransactionsPage />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  };
  const checked = (html: string) => [...html.matchAll(/<input type="checkbox"([^>]*)\/>([^<]*)/g)].filter((m) => m[1]!.includes("checked")).map((m) => m[2]!.trim());

  it("show what a report's link set, each with a control to change it", () => {
    const html = page(`?accountIds=${U(1)},${U(3)}&tagIds=${U(9)}&buckets=bills,spending&planScope=true&payeeId=none`);
    expect(checked(html)).toEqual(["Account 1", "Account 3 (closed)", "#trip", "Bills", "Spending", "as the plan counts it", "without a payee"]);
    expect(text(html)).toContain("Several accounts");
    expect(checked(page("?goalTransfers=true"))).toEqual(["transfers to goals"]);
    expect(checked(page(""))).toEqual([]);
  });
});

describe("the plan grid's sticky name column", () => {
  const css = readFileSync(new URL("../../pages/PlanPage.css", import.meta.url), "utf8");
  const rule = (selector: string) => css.slice(css.indexOf(`\n${selector} {`)).split("}")[0]!;
  it("lies over the cells, whatever a cell holds, and a focused cell scrolls clear of it", () => {
    // Measured in the built app in headless Chromium; this holds the three declarations it rests on.
    expect(rule(".plan-scroll")).toContain("scroll-padding-left: var(--plan-name-w)");
    expect(rule(".plan-cell")).toContain("z-index: 0");
    expect(rule(".plan-name")).toContain("z-index: 2");
  });
});
