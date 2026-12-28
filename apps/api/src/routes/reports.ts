import type { FastifyInstance, FastifyReply } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { cashFlowReport, incomeSpendingReport, netWorthReport, spendingReport, subscriptionsReport } from "@meridian/db";
import {
  CashFlowReport,
  cashFlowCsv,
  IncomeSpendingReport,
  incomeSpendingCsv,
  NetWorthReport,
  netWorthCsv,
  reportFileName,
  ReportQuery,
  SpendingReport,
  spendingCsv,
  SpendingReportQuery,
  SubscriptionsReport,
  subscriptionsCsv,
  SubscriptionsReportQuery,
  type IsoDate,
  type ReportMeta,
  type ReportName,
} from "@meridian/shared";
import { resolveToday, usePlanErrors } from "./plan.js";

/**
 * The reports, as JSON and as CSV (docs/design/phase-6/polish.md §1.8 and §1.9). Each pair of
 * routes takes the same query and makes the same service call, so the file equals the page.
 * Read-only, so viewers may use them. Never stored by a browser.
 */
export async function reportsRoutes(app: FastifyInstance): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();
  usePlanErrors(app);

  const report = <Q extends ReportQuery, V extends { meta: ReportMeta }>(name: ReportName, querystring: z.ZodType<Q, z.ZodTypeDef, unknown>, response: z.ZodType<V, z.ZodTypeDef, unknown>, load: (q: Q, today: IsoDate) => Promise<V>, toCsv: (view: V) => string): void => {
    const run = async (query: Q, reply: FastifyReply): Promise<V> => {
      const today = await resolveToday(app, query.today);
      reply.header("cache-control", "no-store");
      return load(query, today);
    };
    r.get(`/${name}`, { schema: { querystring, response: { 200: response } } }, async (request, reply) => run(request.query as Q, reply));
    r.get(`/${name}.csv`, { schema: { querystring, response: { 200: z.string() } } }, async (request, reply) => {
      const view = await run(request.query as Q, reply);
      return reply
        .header("content-disposition", `attachment; filename="${reportFileName(name, view.meta.from, view.meta.to)}"`)
        .type("text/csv; charset=utf-8")
        .serializer((body: string) => body)
        .send(toCsv(view));
    });
  };

  report("spending", SpendingReportQuery, SpendingReport, (q, today) => spendingReport(app.db, { ...q, today }), spendingCsv);
  report("income-spending", ReportQuery, IncomeSpendingReport, (q, today) => incomeSpendingReport(app.db, { ...q, today }), incomeSpendingCsv);
  report("cash-flow", ReportQuery, CashFlowReport, (q, today) => cashFlowReport(app.db, { ...q, today }), cashFlowCsv);
  report("net-worth", ReportQuery, NetWorthReport, (q, today) => netWorthReport(app.db, { ...q, today }), netWorthCsv);
  report("subscriptions", SubscriptionsReportQuery, SubscriptionsReport, (q, today) => subscriptionsReport(app.db, { ...q, today }), subscriptionsCsv);
}
