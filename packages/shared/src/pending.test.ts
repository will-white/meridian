import { describe, expect, it } from "vitest";
import { addDays, dayDiff } from "./dates.js";
import { descriptionSimilarity, isChangedAmountMatch, matchPendingToPosted, nearestSameAmount, STRONG_SIMILARITY, type PendingRow, type PostedIncoming } from "./pending.js";

describe("descriptionSimilarity", () => {
  it("is 1 for the same merchant with different noise", () => {
    expect(descriptionSimilarity("KING SOOPERS #0123 DENVER CO", "KING SOOPERS 0123")).toBe(1);
  });
  it("is 0 for unrelated merchants", () => {
    expect(descriptionSimilarity("STARBUCKS", "SHELL OIL")).toBe(0);
  });
  it("is partial for overlapping tokens", () => {
    const s = descriptionSimilarity("Blue Bottle Coffee", "Blue Bottle");
    expect(s).toBeGreaterThan(0);
    expect(s).toBeLessThan(1);
  });
});

describe("matchPendingToPosted", () => {
  it("matches a posted item to the pending row with the same amount, close date and similar description", () => {
    const map = matchPendingToPosted(
      [{ id: "p1", amountCents: -1250n, date: "2026-09-10", description: "PENDING STARBUCKS" }],
      [{ externalId: "TXN-9", amountCents: -1250n, date: "2026-09-12", description: "STARBUCKS #123 DENVER CO" }],
    );
    expect(map.get("TXN-9")).toBe("p1");
  });

  it("does not match a different amount (unless changed amounts are allowed, see below) or a date outside the window", () => {
    expect(
      matchPendingToPosted(
        [{ id: "p1", amountCents: -1250n, date: "2026-09-10", description: "STARBUCKS" }],
        [{ externalId: "x", amountCents: -1251n, date: "2026-09-11", description: "STARBUCKS" }],
        { changedAmounts: false },
      ).size,
    ).toBe(0);
    expect(
      matchPendingToPosted(
        [{ id: "p1", amountCents: -1250n, date: "2026-09-10", description: "STARBUCKS" }],
        [{ externalId: "x", amountCents: -1250n, date: "2026-09-16", description: "STARBUCKS" }],
      ).size,
    ).toBe(0);
  });

  it("picks the most similar description when two pending rows share an amount", () => {
    const map = matchPendingToPosted(
      [
        { id: "shell", amountCents: -4000n, date: "2026-09-10", description: "SHELL OIL 1234" },
        { id: "chevron", amountCents: -4000n, date: "2026-09-10", description: "CHEVRON 5678" },
      ],
      [{ externalId: "posted", amountCents: -4000n, date: "2026-09-11", description: "CHEVRON 5678 DENVER CO" }],
    );
    expect(map.get("posted")).toBe("chevron");
  });

  it("falls back to the closest date when descriptions tie", () => {
    const map = matchPendingToPosted(
      [
        { id: "early", amountCents: -4000n, date: "2026-09-08", description: "COFFEE" },
        { id: "late", amountCents: -4000n, date: "2026-09-11", description: "COFFEE" },
      ],
      [{ externalId: "posted", amountCents: -4000n, date: "2026-09-12", description: "COFFEE" }],
    );
    expect(map.get("posted")).toBe("late");
  });

  it("uses each pending row once", () => {
    const map = matchPendingToPosted(
      [{ id: "p1", amountCents: -4000n, date: "2026-09-10", description: "COFFEE" }],
      [
        { externalId: "a", amountCents: -4000n, date: "2026-09-11", description: "COFFEE" },
        { externalId: "b", amountCents: -4000n, date: "2026-09-12", description: "COFFEE" },
      ],
    );
    expect(map.get("a")).toBe("p1");
    expect(map.has("b")).toBe(false);
  });
});

describe("matchPendingToPosted (audit a5-ingest-transfers)", () => {
  it("a5-ingest-transfers-07: never replaces a pending row whose description shares nothing with the posted item", () => {
    expect(descriptionSimilarity("SHELL OIL 57442", "COSTCO WHSE #1234 AURORA CO")).toBe(0);
    const map = matchPendingToPosted(
      [{ id: "shell", amountCents: -4000n, date: "2026-10-10", description: "SHELL OIL 57442" }],
      [{ externalId: "costco", amountCents: -4000n, date: "2026-10-12", description: "COSTCO WHSE #1234 AURORA CO" }],
    );
    expect(map.size).toBe(0);
  });

  it("a5-ingest-transfers-06: a tip or a settled hold posts with another amount and still replaces its pending row", () => {
    const tip = matchPendingToPosted(
      [{ id: "p", amountCents: -5000n, date: "2026-10-10", description: "TST* TAPHOUSE DENVER" }],
      [{ externalId: "t", amountCents: -6000n, date: "2026-10-11", description: "TAPHOUSE DENVER CO" }],
    );
    expect(tip.get("t")).toBe("p");
    const hotel = matchPendingToPosted(
      [{ id: "p", amountCents: -12000n, date: "2026-10-02", description: "MARRIOTT DENVER TECH" }],
      [{ externalId: "t", amountCents: -13540n, date: "2026-10-05", description: "MARRIOTT DENVER TECH CTR" }],
    );
    expect(hotel.get("t")).toBe("p");
    // A gas hold that settles lower, within half of the hold.
    const gas = matchPendingToPosted(
      [{ id: "p", amountCents: -7500n, date: "2026-10-02", description: "SHELL OIL 57442" }],
      [{ externalId: "t", amountCents: -4310n, date: "2026-10-03", description: "SHELL OIL 57442 DENVER CO" }],
    );
    expect(gas.get("t")).toBe("p");
  });

  it("a5-ingest-transfers-06: a changed amount needs the same merchant, the same direction and at most half again", () => {
    const pending = [{ id: "p", amountCents: -5000n, date: "2026-10-10", description: "TAPHOUSE" }];
    expect(matchPendingToPosted(pending, [{ externalId: "x", amountCents: -7600n, date: "2026-10-10", description: "TAPHOUSE" }]).size).toBe(0);
    expect(matchPendingToPosted(pending, [{ externalId: "x", amountCents: -2400n, date: "2026-10-10", description: "TAPHOUSE" }]).size).toBe(0);
    expect(matchPendingToPosted(pending, [{ externalId: "x", amountCents: 6000n, date: "2026-10-10", description: "TAPHOUSE" }]).size).toBe(0);
    // Weak similarity (one shared token of four) is enough for an equal amount, not for a changed one.
    expect(descriptionSimilarity("BLUE BOTTLE COFFEE", "BLUE MOON BREWING")).toBeLessThan(0.5);
    const blue = [{ id: "p", amountCents: -5000n, date: "2026-10-10", description: "BLUE BOTTLE COFFEE" }];
    expect(matchPendingToPosted(blue, [{ externalId: "x", amountCents: -5500n, date: "2026-10-10", description: "BLUE MOON BREWING" }]).size).toBe(0);
    expect(matchPendingToPosted(blue, [{ externalId: "x", amountCents: -5000n, date: "2026-10-10", description: "BLUE MOON BREWING" }]).get("x")).toBe("p");
  });

  it("a5-ingest-transfers-06: an equal amount is matched before a changed one", () => {
    const map = matchPendingToPosted(
      [
        { id: "fifty", amountCents: -5000n, date: "2026-10-10", description: "TAPHOUSE" },
        { id: "sixty", amountCents: -6000n, date: "2026-10-10", description: "TAPHOUSE" },
      ],
      [
        { externalId: "a", amountCents: -6000n, date: "2026-10-10", description: "TAPHOUSE" },
        { externalId: "b", amountCents: -5900n, date: "2026-10-11", description: "TAPHOUSE" },
      ],
    );
    expect(map.get("a")).toBe("sixty");
    expect(map.get("b")).toBe("fifty");
  });
});

describe("matchPendingToPosted (audit a5-ingest-transfers, second round)", () => {
  it("a5-ingest-transfers-01: the caller's day distance decides the window, so a bank file that dates a hold by its posting day finds it", () => {
    // The feed dates the rental by the day it was made (10-01); it posted on 10-20, the day the bank's file gives it.
    const rows = [{ id: "feed", amountCents: -41200n, date: "2026-10-01", postedDate: "2026-10-20", description: "HERTZ RENT-A-CAR DENVER" }];
    const items = [{ externalId: "csv", amountCents: -41200n, date: "2026-10-20", description: "HERTZ RENT-A-CAR DENVER" }];
    expect(matchPendingToPosted(rows, items, { changedAmounts: false }).size).toBe(0);
    const byPosting = (r: (typeof rows)[number], i: (typeof items)[number]) => Math.min(Math.abs(dayDiff(r.date, i.date)), Math.abs(dayDiff(r.postedDate, i.date)));
    expect(matchPendingToPosted(rows, items, { changedAmounts: false, dayDistance: byPosting }).get("csv")).toBe("feed");
    // The changed-amount pass uses it too: a tip settled 19 days after the day the row is dated (hand-checked: 2 * 6000 within 5000..7500 * 2).
    const tipped = [{ externalId: "csv", amountCents: -6000n, date: "2026-10-20", description: "TAPHOUSE DENVER" }];
    const tipRows = [{ id: "feed", amountCents: -5000n, date: "2026-10-01", postedDate: "2026-10-20", description: "TST* TAPHOUSE DENVER" }];
    expect(matchPendingToPosted(tipRows, tipped).size).toBe(0);
    expect(matchPendingToPosted(tipRows, tipped, { dayDistance: byPosting }).get("csv")).toBe("feed");
    // A distance beyond maxDays still keeps the pair apart.
    expect(matchPendingToPosted(rows, items, { changedAmounts: false, dayDistance: () => 6 }).size).toBe(0);
  });
});

describe("matching many rows (Phase 6 review, OFX-8)", () => {
  /** The rule as it is written down, looking at every pair: what the indexed one must equal. */
  const plain = (pending: readonly PendingRow[], posted: readonly PostedIncoming[], o: { maxDays: number; minSimilarity: number; changedAmounts: boolean }) => {
    const used = new Set<string>();
    const out = new Map<string, string>();
    const ordered = [...posted].sort((a, b) => a.date.localeCompare(b.date) || a.externalId.localeCompare(b.externalId));
    for (const equal of o.changedAmounts ? [true, false] : [true]) {
      for (const item of ordered) {
        if (out.has(item.externalId)) continue;
        const fits = pending
          .map((row, order) => ({ row, order, score: descriptionSimilarity(row.description, item.description), gap: Math.abs(Number(row.amountCents - item.amountCents)), days: Math.abs(dayDiff(row.date, item.date)) }))
          .filter((c) => !used.has(c.row.id) && c.days <= o.maxDays && (equal ? c.gap === 0 && c.score > 0 && c.score >= o.minSimilarity : isChangedAmountMatch(c.row.amountCents, item.amountCents) && c.score >= STRONG_SIMILARITY))
          .sort((a, b) => b.score - a.score || a.gap - b.gap || a.days - b.days || a.order - b.order);
        if (!fits[0]) continue;
        used.add(fits[0].row.id);
        out.set(item.externalId, fits[0].row.id);
      }
    }
    return out;
  };
  /** A small deterministic generator (mulberry32), so that a failure can be repeated. */
  const random = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  it("finds exactly the pairs of the plain rule, over 300 random ledgers", () => {
    const names = ["CORNER CAFE", "CORNER CAFE DENVER", "METRO FARE", "METRO TRANSIT FARE", "UNRELATED", ""];
    let matched = 0;
    for (let seed = 1; seed <= 300; seed++) {
      const r = random(seed);
      const one = () => ({ amountCents: [-275n, -300n, -500n, 275n][Math.floor(r() * 4)]!, date: addDays("2026-10-01", Math.floor(r() * 14)), description: names[Math.floor(r() * names.length)]! });
      const rows = Array.from({ length: 25 }, (_, i) => ({ id: `r${i}`, ...one() }));
      const items = Array.from({ length: 25 }, (_, i) => ({ externalId: `i${i}`, ...one() }));
      const o = { maxDays: [0, 2, 5, 31][seed % 4]!, minSimilarity: seed % 3 === 0 ? STRONG_SIMILARITY : 0, changedAmounts: seed % 2 === 0 };
      const want = plain(rows, items, o);
      matched += want.size;
      expect([...matchPendingToPosted(rows, items, o)].sort(), `seed ${seed}`).toEqual([...want].sort());
      // The caller's own distance, with and without the dates it looks at.
      const dayDistance = (a: PendingRow, b: PostedIncoming) => Math.abs(dayDiff(a.date, b.date));
      expect([...matchPendingToPosted(rows, items, { ...o, dayDistance })].sort()).toEqual([...want].sort());
      expect([...matchPendingToPosted(rows, items, { ...o, dayDistance, near: { row: (x) => [x.date], item: (x) => [x.date] } })].sort()).toEqual([...want].sort());
    }
    expect(matched).toBeGreaterThan(1000);
    // Every pair of 300 ledgers, three times: over the default 5 s when other suites share the machine.
  }, 30_000);

  it("20,000 fares of one price against 20,000 do not take minutes", () => {
    // Every pair would be 400 million comparisons: over 100 s before. The limit is generous for a loaded machine.
    const fare = (i: number) => ({ amountCents: -275n, date: addDays("2024-01-01", i % 1000), description: `METRO TRANSIT FARE ZONE${i % 7}` });
    const rows = Array.from({ length: 20_000 }, (_, i) => ({ id: `r${i}`, ...fare(i) }));
    const items = Array.from({ length: 20_000 }, (_, i) => ({ externalId: `i${i}`, ...fare(i) }));
    const start = performance.now();
    expect(matchPendingToPosted(rows, items, { changedAmounts: false }).size).toBe(20_000);
    expect(performance.now() - start).toBeLessThan(10_000);
  }, 30_000);

  it("the bank row of an investment row: nearest, then earlier, then the smaller id, each once", () => {
    const row = (id: string, date: string, amountCents = 100n) => ({ id, date, amountCents });
    const items = [row("a", "2026-10-05"), row("b", "2026-10-05"), row("c", "2026-10-05"), row("d", "2026-10-05"), row("e", "2026-10-05", 200n)];
    const rows = [row("late", "2026-10-07"), row("z", "2026-10-04"), row("y", "2026-10-04"), row("early", "2026-10-03"), row("far", "2026-10-09"), row("other", "2026-10-05", 300n)];
    const got = nearestSameAmount(items, rows, 3);
    expect(items.map((i) => got.get(i)?.id)).toEqual(["y", "z", "early", "late", undefined]);
  });
});
