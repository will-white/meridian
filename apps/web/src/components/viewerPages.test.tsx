import type { ReactElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";
import type { AuthStatus, RecurringList, RecurringView } from "@meridian/shared";
import { AUTH_KEY } from "../lib/auth.js";
import { ImportPage } from "../pages/ImportPage.js";
import { RecurringPage } from "../pages/RecurringPage.js";
import { ChargesPanel } from "./recurring/ChargesPanel.js";
import type { RecurringMutations } from "./recurring/useRecurringMutations.js";

/** Finding owner-06: a viewer changes nothing, so no page offers them a control that only answers "forbidden". */

const status = (role: "owner" | "viewer"): AuthStatus => ({ setupRequired: false, authenticated: true, totpRequired: false, totpEnrolled: true, username: role, role });

const item = (over: Partial<RecurringView>): RecurringView => ({
  id: "00000000-0000-4000-8000-000000000001",
  payeeId: "00000000-0000-4000-8000-000000000002",
  payeeName: "Netflix",
  name: "Netflix",
  categoryId: null,
  categoryName: null,
  accountId: null,
  accountName: null,
  transferAccountId: null,
  transferAccountName: null,
  cadence: "monthly",
  anchorDay: 5,
  anchorDay2: null,
  anchorMonth: null,
  anchorDate: null,
  expectedCents: "-1549",
  toleranceCents: "100",
  amountMode: "fixed",
  amountLocked: false,
  scheduleLocked: false,
  nextDueDate: "2026-11-05",
  firstChargeDate: "2026-01-05",
  lastChargeDate: "2026-10-05",
  lastChargeCents: "-1549",
  chargeCount: 10,
  consecutiveMissed: 0,
  overdue: false,
  confidence: 90,
  source: "detected",
  status: "active",
  statusReason: null,
  statusChangedAt: "2026-01-05T00:00:00.000Z",
  monthlyEquivalentCents: "-1549",
  yearlyCents: "-18588",
  notes: null,
  createdAt: "2026-01-05T00:00:00.000Z",
  updatedAt: "2026-01-05T00:00:00.000Z",
  ...over,
});
const list = (items: RecurringView[]): RecurringList => ({ items, totals: { yearlyCents: "0", monthlyEquivalentCents: "0" } });

/** The labels of the page's buttons for a role. */
function buttons(ui: ReactElement, role: "owner" | "viewer", path: string, fill?: (qc: QueryClient) => void): { html: string; labels: string[] } {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  qc.setQueryData(AUTH_KEY, status(role));
  fill?.(qc);
  const html = renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[path]}>{ui}</MemoryRouter>
    </QueryClientProvider>,
  );
  const labels = [...html.matchAll(/<button[^>]*>(.*?)<\/button>/gs)].map((m) => m[1]!.replace(/<[^>]+>/g, "").trim());
  return { html, labels };
}

describe("the pages a viewer sees offer no change (owner-06)", () => {
  const fill = (qc: QueryClient) => {
    qc.setQueryData(["recurring", "list", { status: "suggested", sort: "confidence" }], list([item({ id: "00000000-0000-4000-8000-000000000009", status: "suggested" })]));
    qc.setQueryData(["recurring", "list", { status: "active", direction: "", sort: "due" }], list([item({})]));
  };
  const CHANGES = ["Add recurring", "Scan now", "Confirm…", "Dismiss", "Pause", "Cancel", "Edit", "Delete"];

  it("Recurring: the owner has every action, a viewer the lists and the charges", () => {
    const owner = buttons(<RecurringPage />, "owner", "/recurring", fill);
    expect(owner.labels).toEqual(expect.arrayContaining(CHANGES));
    const viewer = buttons(<RecurringPage />, "viewer", "/recurring", fill);
    expect(viewer.labels.filter((l) => CHANGES.includes(l))).toEqual([]);
    expect(viewer.labels).toEqual(expect.arrayContaining(["Charges", "10 charges", "Active", "Paused"]));
    expect(viewer.html).toContain("Netflix");
  });

  it("Recurring: the add form's deep link opens nothing for a viewer", () => {
    expect(buttons(<RecurringPage />, "owner", "/recurring?new=1", fill).html).toContain("Add a recurring item");
    expect(buttons(<RecurringPage />, "viewer", "/recurring?new=1", fill).html).not.toContain("Add a recurring item");
  });

  it("the charges of an item can be linked by the owner only", () => {
    const mutations = { unlink: { error: null }, link: { error: null } } as unknown as RecurringMutations;
    const shown = (viewer: boolean) => buttons(<ChargesPanel item={item({})} mutations={mutations} viewer={viewer} />, viewer ? "viewer" : "owner", "/recurring").labels;
    expect(shown(false)).toContain("Link a charge…");
    expect(shown(true)).not.toContain("Link a charge…");
  });

  it("Import, bank CSV: a viewer reads that it is the owner's, as on the other tabs", () => {
    expect(buttons(<ImportPage />, "owner", "/import").html).toContain('type="file"');
    const viewer = buttons(<ImportPage />, "viewer", "/import").html;
    expect(viewer).not.toContain('type="file"');
    expect(viewer).toContain("Importing bank transactions is for the owner role.");
  });
});
