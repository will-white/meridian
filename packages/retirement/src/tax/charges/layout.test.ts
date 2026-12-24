import { describe, expect, it } from "vitest";
import { CARRY, PP, PP_HOUSEHOLD, PP_REC } from "../../assess.js";
import * as layout from "./layout.js";

const { ACA_BANDS, CARRY_MAGI_2, CARRY_STATUS_2, CH, CH_REC, CI, CI_REC, CPP, CT, CT_REC, LP, LP_REC } = layout;

describe("charge layouts (charges.md §3.2 to §3.4)", () => {
  it("the loop's slots repeated here are the loop's", () => {
    expect([CPP.PENSION, CPP.TRAD_DIST, CPP.SS_GROSS, CPP.ROTH_CONV]).toEqual([PP.PENSION, PP.TRAD_DIST, PP.SS_GROSS, PP.ROTH_CONV]);
    expect([CPP.REC, CPP.HOUSEHOLD_COLUMN]).toEqual([PP_REC, PP_HOUSEHOLD]);
    expect(CARRY_MAGI_2).toBe(CARRY.MAGI_2);
    // Until the loop carries them (step A3) TRAD_PENALTY is PP's reserved slot and STATUS_2 lies past CARRY's end.
    const pp: Record<string, number> = PP;
    const carry: Record<string, number> = CARRY;
    expect(pp["TRAD_PENALTY"] ?? pp["RESERVED0"]).toBe(CPP.TRAD_PENALTY);
    expect(carry["STATUS_2"] ?? 5).toBe(CARRY_STATUS_2);
  });

  it("slots are distinct and inside their records; the pairs and runs the functions index are contiguous", () => {
    for (const [slots, size] of [[CT, CT_REC], [CI, CI_REC], [CH, CH_REC], [LP, LP_REC]] as const) {
      const v = Object.values(slots);
      expect(new Set(v).size).toBe(v.length);
      expect(Math.max(...v)).toBeLessThan(size);
    }
    expect([CT.IRMAA_D, CT.THR_SINGLE, CT.THR_JOINT, CT.FPL_ONE]).toEqual([5, 10, 15, 20]);
    expect([CI.IRMAA_B_1, CI.IRMAA_D_0, CI.IRMAA_D_1]).toEqual([1, 2, 3].map((k) => CI.IRMAA_B_0 + k));
    expect([CH.IRMAA_B_1, CH.IRMAA_D_0, CH.IRMAA_D_1]).toEqual([1, 2, 3].map((k) => CH.IRMAA_B_0 + k));
    expect([CI.BENCH_1, CI.ENROLLED_0, CI.ENROLLED_1]).toEqual([1, 2, 3].map((k) => CI.BENCH_0 + k));
    expect(ACA_BANDS).toBe(6);
  });
});
