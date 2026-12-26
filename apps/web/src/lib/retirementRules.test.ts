import { describe, expect, it } from "vitest";
import { dollarsText, indexingRows, rateText } from "./retirementRules.js";

describe("the Rules page's figures", () => {
  it("shows a rate as the table prints it, without binary noise", () => {
    // 0.07 × 100 is 7.000000000000001 in binary; 0.0145 × 100 is 1.4500000000000002.
    expect([0.07, 0.0145, 0.062, 0.12, 0.009, 0].map(rateText)).toEqual(["7%", "1.45%", "6.2%", "12%", "0.9%", "0%"]);
    expect(dollarsText(176100)).toBe("$176,100");
  });

  it("names what grows and what it follows; an unknown figure keeps its path", () => {
    expect(
      indexingRows({
        indexing: [
          { path: "standardDeduction", index: "cpi", round: "floor_increase" },
          { path: "payroll.oasdiWageBase", index: "wage", round: "nearest" },
          { path: "x.y", index: "cpi", round: "nearest" },
        ],
      }),
    ).toEqual([
      { label: "Standard deduction", follows: "Prices", rounding: "The increase is rounded down" },
      { label: "Social Security wage base", follows: "Wages", rounding: "Rounded to the nearest step" },
      { label: "x.y", follows: "Prices", rounding: "Rounded to the nearest step" },
    ]);
  });
});
