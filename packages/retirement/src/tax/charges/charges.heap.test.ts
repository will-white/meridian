import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// charges.md §3.1, in the manner of federalTax.heap.test.ts: a process of its own, because
// --expose-gc is a process flag. One boxed double a call would be 1.6 MB.

const PACKAGE_DIR = fileURLToPath(new URL("../../../", import.meta.url));

describe("the charges allocate nothing (charges.md §3.1)", () => {
  it("100,000 calls below, at and above each cliff, and 1,000 table fills, leave the heap unchanged and run no garbage collection", () => {
    const out = execFileSync(process.execPath, ["--expose-gc", "--import", "tsx", "bench/chargesHeap.ts"], { cwd: PACKAGE_DIR, encoding: "utf8", timeout: 120_000 });
    const r = JSON.parse(out.trim().split("\n").at(-1)!) as { calls: number; heapDelta: number; gcCount: number; total: number };
    expect(r.calls).toBe(100_000);
    expect(Number.isFinite(r.total)).toBe(true);
    expect(r.gcCount).toBe(0);
    expect(r.heapDelta).toBeLessThan(64 * 1024);
  }, 130_000);
});
