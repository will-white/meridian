/**
 * An esbuild plugin that gives a bundle its module-level constants back.
 *
 * When esbuild bundles, it writes every module-level `const` as `var`. V8 treats a `const` that a
 * hot function reads as a constant and folds it (a slot number such as `TI.WAGES` becomes part of
 * the machine code), but loads a `var` from memory each time. Measured on the retirement engine:
 * 4.7 µs per path-year with `var`, 3.4 with `const` (docs/phase-6-plan.md, "Condition 6").
 *
 * The bundle is changed after esbuild has written it: `var X = ` at the start of a line becomes
 * `const X=`, which has the same length, so the source map stays exact. A variable stays `var` when
 * it is assigned again (esbuild's own scope analysis says so: it reports each assignment to a
 * constant) or when its initializer reads it (a compiled TypeScript enum, `(X || {})`).
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { transform } from "esbuild";

const DECLARATION = /^var ([\w$]+) = /;
const READS_ITSELF = /\(([\w$]+) \|\| (?:\([\w$]+ = )?\{\}/g;

/** `code` (an unminified esbuild ESM bundle) with its never reassigned module-level variables as constants. */
export async function withTopLevelConst(code) {
  const keep = new Set(Array.from(code.matchAll(READS_ITSELF), (m) => m[1]));
  const lines = code.split("\n");
  const original = new Map();
  lines.forEach((line, i) => {
    const m = DECLARATION.exec(line);
    if (m === null || keep.has(m[1])) return;
    original.set(i, line);
    lines[i] = `const ${m[1]}=${line.slice(m[0].length)}`;
  });
  const { warnings } = await transform(lines.join("\n"), { format: "esm", target: "node22", logLevel: "silent", logLimit: 0 });
  for (const w of warnings) {
    if (w.id !== "assign-to-constant") continue;
    for (const note of w.notes) {
      const i = (note.location?.line ?? 0) - 1;
      if (original.has(i)) lines[i] = original.get(i);
    }
  }
  return lines.join("\n");
}

/** The plugin: esbuild keeps its output in memory, and this writes it. */
export function topLevelConst() {
  return {
    name: "top-level-const",
    setup(b) {
      b.initialOptions.write = false;
      b.onEnd(async (result) => {
        for (const file of result.outputFiles ?? []) {
          await mkdir(dirname(file.path), { recursive: true });
          await writeFile(file.path, file.path.endsWith(".map") ? file.contents : await withTopLevelConst(file.text));
        }
      });
    },
  };
}
