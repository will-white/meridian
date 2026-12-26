import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { UndoPreviewResponse } from "@meridian/shared";
import { ImportUndoPanel } from "../components/import/ImportHistory.js";
import { ApiError } from "./api.js";
import { shortDate } from "./format.js";
import { nameList, undoPreviewLines } from "./importUndoText.js";

const none: UndoPreviewResponse = {
  removed: 0,
  forgotten: 0,
  rowsRestored: 0,
  positionsRestored: false,
  balanceRestored: false,
  ledgerRemoved: 0,
  tradesRemoved: 0,
  workedOn: 0,
  editedTrades: 0,
  rowsChangedSince: 0,
  rowsLeftToLater: 0,
  categoriesRestored: 0,
  splitsRestored: 0,
  splitsLost: 0,
  picksRestored: 0,
  picksLost: 0,
  day: null,
  balanceKept: false,
  created: { securities: [], payees: [], tags: [], categories: [], groups: [], accounts: [], identifiers: 0, kept: [] },
  laterImports: 0,
  old: false,
};

describe("what an import undo will and will not take back (improvements, import lane)", () => {
  it("names up to five and counts the rest", () => {
    expect(nameList(["A"])).toBe("A");
    expect(nameList(["A", "B", "C"])).toBe("A, B and C");
    expect(nameList(["A", "B", "C", "D", "E", "F", "G"])).toBe("A, B, C, D, E and 2 more");
  });

  it("one sentence for each thing that goes back", () => {
    const p: UndoPreviewResponse = {
      ...none,
      ledgerRemoved: 2,
      tradesRemoved: 1,
      workedOn: 1,
      rowsRestored: 1,
      categoriesRestored: 2,
      splitsRestored: 1,
      picksRestored: 1,
      positionsRestored: true,
      balanceRestored: true,
      day: "2026-10-13",
      forgotten: 3,
      created: { securities: ["VTI", "BND"], payees: ["Corner Cafe"], tags: ["trip"], categories: ["Food"], groups: ["Home", "Fun"], accounts: ["Old card"], identifiers: 1, kept: [] },
    };
    expect(undoPreviewLines(p)).toEqual({
      takesBack: [
        "Deletes the 2 register rows and 1 investment transaction this import added. You worked on 1 of them by hand; that work goes with it.",
        "Puts 1 row it changed back as it was.",
        "Gives 2 rows the category or transfer mark they had.",
        "Brings back the split lines of 1 row.",
        "Brings back the lots you picked for 1 sale.",
        `Puts the positions and balance of ${shortDate("2026-10-13")} back as before.`,
        "Deletes the securities it created, with the prices: VTI and BND.",
        "Deletes the payee it created: Corner Cafe.",
        "Deletes the tag it created: trip.",
        "Deletes the category it created: Food.",
        "Deletes the category groups it created: Home and Fun.",
        "Deletes the account it created: Old card.",
        "Forgets 1 other name or number it learned for securities.",
        "Forgets the bank ids of 3 rows it found already in the register.",
      ],
      stays: [],
    });
    expect(undoPreviewLines(none)).toEqual({ takesBack: ["Nothing this import did is left to take back."], stays: [] });
  });

  it("and one for each that does not, with the reason", () => {
    const { stays } = undoPreviewLines({
      ...none,
      ledgerRemoved: 1,
      rowsChangedSince: 2,
      rowsLeftToLater: 1,
      splitsLost: 1,
      picksLost: 2,
      day: "2026-10-13",
      balanceKept: true,
      laterImports: 2,
      old: true,
      created: { ...none.created, kept: [{ kind: "security", name: "VTI", reason: "in_use" }, { kind: "payee", name: "Corner Cafe", reason: "edited" }] },
    });
    expect(stays).toEqual([
      "2 rows it changed were changed again since, by you or the bank feed, and stay as now.",
      "1 row it changed was changed again by a later import. Undo that one too to get the older values back.",
      "1 row ends up without split lines, because it was changed since the import.",
      "The lots you picked for 2 sales do not hold any more; those sales use the account's own lot method.",
      `The balance of ${shortDate("2026-10-13")} was changed since and stays.`,
      "Created by this import and used elsewhere now, so kept: VTI (security).",
      "Created by this import and edited by you since, so kept: Corner Cafe (payee).",
      "A deleted row does not come back because a later file listed it too. If one of the 2 later imports into this account did, import that file again.",
      "This import is from before Meridian kept what an import changes: securities and payees it created stay, and split lines and picked lots it dropped do not come back.",
    ]);
  });

  it("the panel shows both lists before the button that undoes; a refusal has no such button", () => {
    const base = { askedId: "a", error: null, isPending: false, isAsking: false, confirm: () => {}, cancel: () => {} };
    const html = renderToStaticMarkup(<ImportUndoPanel undo={{ ...base, preview: { ...none, ledgerRemoved: 1, picksLost: 1 } }} />);
    expect(html.indexOf("Undoing takes back")).toBeGreaterThan(-1);
    expect(html.indexOf("It does not take back")).toBeGreaterThan(html.indexOf("Undoing takes back"));
    expect(html.indexOf(">Undo the import<")).toBeGreaterThan(html.indexOf("It does not take back"));
    const refused = renderToStaticMarkup(<ImportUndoPanel undo={{ ...base, preview: undefined, error: new ApiError(409, "The positions of 2026-10-13 were changed after this import; undo the later change first", "superseded") }} />);
    expect(refused).toContain("undo the later change first");
    expect(refused).not.toContain("Undo the import");
    expect(renderToStaticMarkup(<ImportUndoPanel undo={{ ...base, askedId: null, preview: undefined }} />)).toBe("");
  });
});
