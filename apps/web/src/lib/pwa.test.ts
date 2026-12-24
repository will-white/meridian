import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** The installable shell (docs/design/phase-6/polish.md §3), read from the files the build is made from. */
const web = (relative: string) => new URL(`../../${relative}`, import.meta.url);
const text = (relative: string) => readFileSync(web(relative), "utf8");
const config = text("vite.config.ts");

/** Width, height and colour type of a PNG (IHDR; colour type 6 has an alpha channel, 2 has none). */
function png(relative: string) {
  const bytes = readFileSync(web(relative));
  expect(bytes.subarray(0, 8).toString("hex"), relative).toBe("89504e470d0a1a0a");
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), colourType: bytes[25] };
}

describe("PWA install (Phase 6 I2)", () => {
  it("caches nothing at run time and keeps no query on the device", () => {
    expect(config).not.toMatch(/runtimeCaching\s*:/);
    expect(config).toContain("navigateFallbackDenylist: NAVIGATE_FALLBACK_DENYLIST");
    expect(text("package.json")).not.toMatch(/persist/);
  });

  it("the manifest names an id, a start page, a scope and icons that exist at the sizes it states", () => {
    for (const line of ['id: "/"', 'start_url: "/"', 'scope: "/"', 'lang: "en"', 'display: "standalone"']) expect(config).toContain(line);
    const icons = [...config.matchAll(/src: "\/([^"]+)", sizes: "([^"]+)", type: "([^"]+)", purpose: "([^"]+)"/g)].map((m) => m.slice(1, 5));
    expect(icons).toEqual([
      ["icon-192.png", "192x192", "image/png", "any"],
      ["icon-512.png", "512x512", "image/png", "any"],
      ["icon-maskable-512.png", "512x512", "image/png", "maskable"],
      ["icon.svg", "any", "image/svg+xml", "any"],
    ]);
    for (const [name, sizes] of icons) {
      if (sizes === "any") continue;
      const { width, height } = png(`public/${name!}`);
      expect(`${width}x${height}`, name).toBe(sizes);
    }
    // A launcher fills transparent corners with its own colour: these two are opaque.
    expect(png("public/icon-maskable-512.png").colourType).toBe(2);
    expect(png("public/apple-touch-icon.png")).toEqual({ width: 180, height: 180, colourType: 2 });
  });

  it("index.html links the files it names and carries the manifest's colour", () => {
    const html = text("index.html");
    for (const [, href] of html.matchAll(/<link[^>]* href="\/([^"]+)"/g)) expect(existsSync(web(`public/${href!}`)), href).toBe(true);
    expect(html).toContain('<link rel="apple-touch-icon" href="/apple-touch-icon.png" />');
    expect(html).toContain('<meta name="description"');
    expect(/theme-color" content="([^"]+)"/.exec(html)?.[1]).toBe(/theme_color: "([^"]+)"/.exec(config)?.[1]);
  });
});
