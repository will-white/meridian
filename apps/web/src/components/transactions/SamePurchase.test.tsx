import type { PurchaseQuestionView } from "@meridian/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SamePurchaseList } from "./SamePurchase.js";

describe("possible double purchases", () => {
  const row = (id: string, date: string, description: string, categoryName: string | null) => ({ id, date, amountCents: "-1500", description, payeeName: null, categoryName, pending: false });
  const question = (change: Partial<PurchaseQuestionView> = {}): PurchaseQuestionView => ({ accountId: "a", accountName: "Everyday", history: row("h", "2026-10-10", "Book", "Books"), bank: row("b", "2026-10-11", "PAGES AND CO", null), part: false, withOtherHalf: false, ...change });
  const markup = (questions: PurchaseQuestionView[], viewer = false) => renderToStaticMarkup(<SamePurchaseList questions={questions} viewer={viewer} busy={false} onAnswer={() => {}} />);
  const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

  it("says nothing without one, and shows both rows with the two answers", () => {
    expect(markup([])).toBe("");
    const shown = text(markup([question()]));
    expect(shown).toContain("One purchase may be here twice");
    expect(shown).toContain("History 10/10/26 · Book · -$15.00 · Books Bank 10/11/26 · PAGES AND CO · -$15.00 Everyday Same purchase Two purchases");
    expect(text(markup([question(), question({ history: row("i", "2026-10-09", "Lunch", null) })]))).toContain("2 purchases may be here twice");
  });

  it("says when the amount is a part of a split and when an answer is for two accounts", () => {
    expect(text(markup([question({ part: true })]))).toContain("one part of the history\u2019s split transaction");
    expect(text(markup([question({ withOtherHalf: true })]))).toContain("one answer is for both accounts");
  });

  it("a viewer sees the rows and no button", () => {
    const html = markup([question()], true);
    expect(html).not.toContain("<button");
    expect(text(html)).toContain("until the owner answers");
  });
});
