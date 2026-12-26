import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { topLevelConst, withTopLevelConst } from "../../../../scripts/topLevelConst.mjs";

// The step of scripts/bundle.mjs (and of bench/run.ts) that turns a bundle's module-level `var`s back
// into constants: only those that never change, at the same columns.

describe("withTopLevelConst", () => {
  it("a variable that never changes becomes a constant of the same length; one assigned again, in any way, stays", async () => {
    const code = [
      "var SLOT = { A: 0 };",
      "var counter = 0;",
      "var total = 0;",
      "var cached;",
      "var picked = 1;",
      "var Level = /* @__PURE__ */ ((Level2) => {",
      "  Level2[Level2[\"Low\"] = 0] = \"Low\";",
      "  return Level2;",
      "})(Level || {});",
      "function f(SLOT2) {",
      "  var inner = SLOT.A;",
      "  counter++;",
      "  total += inner;",
      "  cached ??= SLOT2;",
      "  [picked] = [2];",
      "  return cached;",
      "}",
      "export { f };",
    ].join("\n");
    const out = (await withTopLevelConst(code)).split("\n");
    const expected = code.split("\n");
    expected[0] = "const SLOT={ A: 0 };";
    expect(out).toEqual(expected);
    expect(out[0]).toHaveLength("var SLOT = { A: 0 };".length);
  });

  it("a parameter or a local of the same name does not count as an assignment", async () => {
    const out = await withTopLevelConst("var x = 1;\nfunction f(x) {\n  x = 2;\n  return x;\n}\nexport { f, x };");
    expect(out.startsWith("const x=1;")).toBe(true);
  });
});

describe("the plugin in a build", () => {
  let dir = "";
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "meridian-const-"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("writes the bundle and its source map, and the bundle runs", async () => {
    writeFileSync(join(dir, "slots.ts"), "export const SLOT = { A: 3 } as const;\nlet calls = 0;\nexport function bump(): number {\n  calls += 1;\n  return calls;\n}\n");
    writeFileSync(join(dir, "entry.ts"), 'import { SLOT, bump } from "./slots.js";\nbump();\nexport const value = SLOT.A * 10 + bump();\n');
    const outfile = join(dir, "out", "bundle.mjs");
    await build({ entryPoints: [join(dir, "entry.ts")], outfile, bundle: true, format: "esm", target: "node22", sourcemap: true, logLevel: "silent", plugins: [topLevelConst()] });
    const code = readFileSync(outfile, "utf8");
    expect(code).toMatch(/^const SLOT=\{ A: 3 \};$/m);
    expect(code).toMatch(/^var calls = 0;$/m);
    expect(JSON.parse(readFileSync(`${outfile}.map`, "utf8"))).toMatchObject({ version: 3 });
    expect(((await import(pathToFileURL(outfile).href)) as { value: number }).value).toBe(32);
  });
});
