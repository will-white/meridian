import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { focusManager, QueryClient, QueryClientProvider, QueryObserver, type Query } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthStatus, RecurringView } from "@meridian/shared";
import { App } from "../App.js";
import { api, ApiError, shouldRetry } from "../lib/api.js";
import { AUTH_KEY, authStatusQuery, statusUnanswered } from "../lib/auth.js";
import { createQueryClient } from "../lib/queryClient.js";
import { ruleAccountOptions, ruleCategoryOptions } from "../lib/rulesForm.js";
import { DrillPanel } from "./plan/DrillPanel.js";
import { ChargesPanel } from "./recurring/ChargesPanel.js";
import type { RecurringMutations } from "./recurring/useRecurringMutations.js";
import { SecuritySettings } from "./settings/SecuritySettings.js";

/**
 * Audit batch b8-web-layout, second round: what happens to every page and panel that loads data
 * when the load fails, and once the server answers again (13 and the notice that stayed). No page
 * is listed by the queries it makes: a page is rendered, every query it asked for is failed (or
 * left waiting), and it is rendered again, so a query added later is covered too.
 */

const OWNER: AuthStatus = { setupRequired: false, authenticated: true, totpRequired: false, totpEnrolled: true, username: "owner", role: "owner" };
const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const REASON = "Can't reach Meridian (test).";

const text = (html: string): string =>
  html
    .replace(/<option[^>]*>[^<]*<\/option>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();

function client(): QueryClient {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, retryOnMount: false } } });
  qc.setQueryData(AUTH_KEY, OWNER);
  return qc;
}

function render(ui: ReactElement, qc: QueryClient, path = "/"): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[path]}>{ui}</MemoryRouter>
    </QueryClientProvider>,
  );
}

const failQuery = (q: Query, message: string) =>
  q.setState({ status: "error", fetchStatus: "idle", error: new ApiError(0, message, "network"), errorUpdateCount: 1, errorUpdatedAt: 1 });

/** Render, fail every query the render asked for that has nothing yet, and render again until nothing new is asked. */
function renderAllFailed(ui: ReactElement, path: string): string {
  const qc = client();
  for (let pass = 0; pass < 6; pass++) {
    const html = render(ui, qc, path);
    const waiting = qc.getQueryCache().getAll().filter((q) => q.state.status === "pending" && q.queryKey[1] !== "notice");
    if (waiting.length === 0) return html;
    for (const q of waiting) failQuery(q, REASON);
  }
  throw new Error("the page keeps asking for new queries");
}

const PAGES = [
  "/dashboard",
  "/plan",
  "/goals",
  "/recurring",
  "/subscriptions",
  "/alerts",
  "/cashflow",
  "/settings",
  "/transactions",
  "/accounts",
  "/connections",
  "/rules",
  "/payees",
  "/import",
  "/reports",
  "/reports/income",
  "/reports/cash-flow",
  "/reports/net-worth",
  "/reports/subscriptions",
  "/investments",
  "/investments/allocation",
  "/investments/holdings",
  "/investments/performance",
  "/investments/realized",
  "/investments/income",
  "/investments/prices",
  "/investments/reconcile",
  "/investments/securities",
  `/investments/accounts/${U(1)}`,
];

/** Sentences that claim something about data. None may be shown before the data is there. */
const CLAIMS =
  /class="muted empty"|No imports yet|No such account|Add a brokerage|Create an account|No goals|Nothing (is|was|new)|No (open |more )?(alerts|charges|transactions|payees|rules|changes|sessions|members|passkeys)\b|\(removed\)|\(deleted/;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  focusManager.setFocused(undefined);
});

describe("b8-web-layout-13, second round: a load that failed is an error, never an empty state", () => {
  it.each(PAGES)("%s with every load failed shows the reason and claims nothing about the data", (path) => {
    const html = renderAllFailed(<App />, path);
    expect(text(html)).toContain(REASON);
    expect(html.match(CLAIMS)?.[0]).toBeUndefined();
    expect(text(html)).not.toMatch(/Loading/);
  });

  it.each(PAGES)("%s has one <h1> (final check: Settings had two)", (path) => {
    expect(renderAllFailed(<App />, path).match(/<h1/g)).toHaveLength(1);
  });

  it.each(PAGES)("%s before anything has loaded says it is loading and claims nothing about the data", (path) => {
    const html = render(<App />, client(), path);
    expect(html.match(CLAIMS)?.[0]).toBeUndefined();
    expect(text(html)).toMatch(/Loading|Projecting/);
  });

  it.each(PAGES)("%s shows the error of every query it is drawn from, not only of the main one", (path) => {
    const first = client();
    render(<App />, first, path);
    const keys = first
      .getQueryCache()
      .getAll()
      .filter((q) => q.state.status === "pending" && q.queryKey[1] !== "notice" && (q.options as { enabled?: unknown }).enabled !== false)
      .map((q) => q.queryHash);
    expect(keys.length).toBeGreaterThan(0);
    const silent = keys.filter((hash) => {
      const qc = client();
      render(<App />, qc, path);
      failQuery(qc.getQueryCache().get(hash) as Query, "only this one failed");
      return !text(render(<App />, qc, path)).includes("only this one failed");
    });
    expect(silent).toEqual([]);
  });

  const ITEM = { id: U(5), payeeId: U(6), payeeName: "Netflix", name: "Netflix", chargeCount: 3, expectedCents: "-1649", status: "active" } as unknown as RecurringView;
  const idle = { error: null, isPending: false, mutate: () => undefined };
  const PANELS: Array<[string, ReactElement]> = [
    ["the charges of a recurring item", <ChargesPanel key="c" item={ITEM} mutations={{ link: idle, unlink: idle } as unknown as RecurringMutations} viewer={false} />],
    [
      "the transactions behind a plan cell",
      <DrillPanel key="d" target={{ kind: "uncategorized", month: "2026-10" } as never} title="Uncategorized" categories={[]} canEdit onRecategorize={() => undefined} onClose={() => undefined} />,
    ],
    ["sign-in and security", <SecuritySettings key="s" />],
  ];
  it.each(PANELS)("panel: %s", (_name, ui) => {
    const failed = renderAllFailed(ui, "/");
    expect(text(failed)).toContain(REASON);
    expect(failed.match(CLAIMS)?.[0]).toBeUndefined();
    expect(failed).not.toContain("<table");
    const waiting = render(ui, client());
    expect(waiting.match(CLAIMS)?.[0]).toBeUndefined();
    expect(text(waiting)).toMatch(/Loading/);
  });

  it("a connection's import log that failed says why, not 'No imports yet.'", async () => {
    const { ImportLogs } = await import("../pages/ConnectionsPage.js");
    const t = text(renderAllFailed(<ImportLogs connectionId={U(7)} />, "/"));
    expect(t).toBe(REASON);
  });

  it("a select keeps saying what is set when its list did not load, and calls nothing deleted", () => {
    expect(ruleCategoryOptions([], U(3))).toEqual([{ value: U(3), label: "(the rule's category; the list has not loaded)" }]);
    expect(ruleAccountOptions([], U(3))).toEqual([{ value: U(3), label: "(the rule's account; the list has not loaded)" }]);
    const html = renderAllFailed(<App />, `/transactions?accountId=${U(3)}&categoryId=${U(4)}`);
    expect(html).toContain(`<option value="${U(3)}" selected="">(selected account)</option>`);
    expect(html).toContain(`<option value="${U(4)}" selected="">(selected category)</option>`);
  });

  it("the account page keeps what is on screen when a background refetch fails", () => {
    const qc = client();
    const investment = { fidelity: "positions", lastSnapshotDate: null, lastSnapshotSource: null, lastTradeDate: null, securityCount: 0, lastReconciliation: null, positionsMatch: null };
    qc.setQueryData(["accounts"], [{ id: U(1), name: "Brokerage", type: "brokerage", taxTreatment: "taxable", closed: false, balanceCents: "100", investment }]);
    failQuery(qc.getQueryCache().find({ queryKey: ["accounts"] }) as Query, REASON);
    const t = text(render(<App />, qc, `/investments/accounts/${U(1)}`));
    expect(t).toContain("Brokerage");
    expect(t).toContain(REASON);
  });
});

describe("b8-web-layout-13, second round: every way a request can fail has a readable reason", () => {
  const failure = async (response: () => Promise<Response>, options?: Parameters<typeof api>[1]): Promise<ApiError> => {
    vi.stubGlobal("fetch", response);
    const error = await api("/x", options).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ApiError);
    return error as ApiError;
  };

  it("a connection lost halfway through an answer is a network error; an answer that is not JSON is unreadable, and both are retried", async () => {
    const cut = await failure(async () => new Response(new ReadableStream({ start: (c) => c.error(new TypeError("terminated")) }), { status: 200 }));
    expect([cut.status, cut.code]).toEqual([0, "network"]);
    const page = await failure(async () => new Response("<!doctype html>", { status: 200 }));
    expect(page.message).toBe("The answer from Meridian could not be read.");
    expect(shouldRetry(0, cut)).toBe(true);
    expect(shouldRetry(0, page)).toBe(true);
  });

  it.each([502, 503, 504])("a %d without the API's JSON is the proxy's; with it, the API's own message and code stand", async (status) => {
    const gateway = await failure(async () => new Response("<html></html>", { status }));
    expect([gateway.status, gateway.code]).toEqual([status, "gateway"]);
    expect(gateway.message).toMatch(/not answering/);
    const own = await failure(async () => Response.json({ error: "No price source is set.", code: "not_configured" }, { status }));
    expect([own.message, own.code]).toEqual(["No price source is set.", "not_configured"]);
  });

  it("a change that failed does not promise to be sent again; a preview's POST, which only reads, does", async () => {
    const down = () => Promise.reject(new TypeError("Failed to fetch"));
    const bad = async () => new Response("", { status: 502 });
    for (const response of [down, bad]) {
      const change = await failure(response, { method: "POST", body: {} });
      expect(change.message).toMatch(/may not have been saved/);
      expect(change.message).not.toMatch(/on its own/);
      expect((await failure(response, { method: "POST", body: {}, read: true })).message).toMatch(/tries again on its own/);
      expect((await failure(response)).message).toMatch(/tries again on its own/);
    }
  });

  describe("a server that does not answer at all, as on a foreign network (Phase 6 review, deploy-01)", () => {
    /** A connection that is never refused and never answered: it ends only when the request is given up. */
    const silent = (_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)));
    beforeEach(() => {
      vi.useFakeTimers();
      vi.stubGlobal("fetch", silent);
    });
    const settled = async (p: Promise<unknown>, ms: number) => {
      let out: unknown = "waiting";
      p.then((v) => (out = v), (e: unknown) => (out = e));
      await vi.advanceTimersByTimeAsync(ms);
      return out;
    };

    it("a read is given up as a network failure after its limit; a change is left to the browser", async () => {
      expect(await settled(api("/x", { timeoutMs: 8_000 }), 7_900)).toBe("waiting");
      expect(await settled(api("/x", { timeoutMs: 8_000 }), 8_000)).toMatchObject({ status: 0, code: "timeout", message: expect.stringContaining("Can't reach Meridian") });
      expect(await settled(api("/x"), 30_000)).toMatchObject({ status: 0, code: "timeout" });
      expect(await settled(api("/x", { method: "POST", body: {} }), 300_000)).toBe("waiting");
      expect(await settled(api("/x", { method: "POST", body: {}, read: true }), 300_000)).toBe("waiting");
    });

    it("the limit covers the body too, and an answer in time leaves no timer behind", async () => {
      vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => new Response(new ReadableStream({ start: (c) => init!.signal!.addEventListener("abort", () => c.error(init!.signal!.reason)) })));
      expect(await settled(api("/x", { timeoutMs: 100 }), 100)).toMatchObject({ code: "timeout" });
      vi.stubGlobal("fetch", async () => Response.json(1));
      expect(await settled(api("/x"), 0)).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("a cancelled request is still a cancellation", async () => {
      const c = new AbortController();
      const p = settled(api("/x", { signal: c.signal }), 10);
      c.abort();
      expect(await p).toMatchObject({ name: "AbortError" });
    });

    it("the app says so after the first attempt, 8 seconds in, and not after three", async () => {
      const qc = createQueryClient();
      const o = new QueryObserver(qc, authStatusQuery());
      const stop = o.subscribe(() => undefined);
      await vi.advanceTimersByTimeAsync(7_900);
      // What App asks before it shows the message (a page rendered without a browser has no attempt of its own to look at).
      expect(statusUnanswered(o.getCurrentResult())).toBe(false);
      await vi.advanceTimersByTimeAsync(200);
      expect(o.getCurrentResult().fetchStatus).toBe("fetching"); // the retries go on
      expect(statusUnanswered(o.getCurrentResult())).toBe(true);
      stop();
      qc.clear();
    });
  });

  it("requests are sent, and fail visibly, when the browser says it is offline", () => {
    const d = createQueryClient().getDefaultOptions();
    expect(d.queries?.networkMode).toBe("always");
    expect(d.mutations?.networkMode).toBe("always");
    expect(d.queries?.refetchOnReconnect).toBe(true);
  });
});

describe("b8-web-layout, second round: the app recovers on its own once the API answers", () => {
  /** What each path answers; a path not listed is refused like a dead server. */
  let answers: Record<string, () => Response>;
  let calls: string[];
  const count = (path: string) => calls.filter((c) => c === path).length;
  let stops: Array<() => void>;

  beforeEach(() => {
    vi.useFakeTimers();
    focusManager.setFocused(true);
    answers = {};
    calls = [];
    stops = [];
    vi.stubGlobal("fetch", async (url: string) => {
      const path = url.replace("/api", "");
      calls.push(path);
      const answer = answers[path];
      if (!answer) throw new TypeError("Failed to fetch");
      return answer();
    });
  });
  afterEach(() => stops.forEach((s) => s()));

  const show = (qc: QueryClient, path: string) => {
    const o = new QueryObserver(qc, { queryKey: [path], queryFn: () => api(path) });
    stops.push(o.subscribe(() => undefined));
    return o;
  };
  const shell = (qc: QueryClient) => {
    const o = new QueryObserver(qc, authStatusQuery());
    stops.push(o.subscribe(() => undefined));
    return o;
  };

  it("the auth status and the page that failed are loaded again without a focus, a click or a reload", async () => {
    const qc = createQueryClient();
    qc.setQueryData(AUTH_KEY, OWNER);
    const status = shell(qc);
    const page = show(qc, "/goals");
    void qc.refetchQueries({ queryKey: AUTH_KEY });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(status.getCurrentResult().isError).toBe(true); // the notice is up
    expect(page.getCurrentResult().isError).toBe(true);

    answers = { "/auth/status": () => Response.json(OWNER), "/goals": () => Response.json([]) };
    await vi.advanceTimersByTimeAsync(20_000);
    expect(status.getCurrentResult().isError).toBe(false);
    expect(page.getCurrentResult().data).toEqual([]);

    // Nothing failed any more: no polling is left behind.
    calls = [];
    await vi.advanceTimersByTimeAsync(300_000);
    expect(calls).toEqual([]);
  });

  it("a change that failed is not sent again", async () => {
    const qc = createQueryClient();
    shell(qc);
    const change = qc.getMutationCache().build(qc, { mutationFn: () => api("/goals", { method: "POST", body: {} }) });
    await change.execute(undefined).catch(() => undefined);
    answers = { "/auth/status": () => Response.json(OWNER), "/goals": () => Response.json([]) };
    await vi.advanceTimersByTimeAsync(60_000);
    expect(count("/goals")).toBe(1);
  });

  it("one request that keeps failing at the proxy is asked again ever more slowly, never in a tight loop", async () => {
    answers = { "/auth/status": () => Response.json(OWNER), "/slow": () => new Response("", { status: 504 }) };
    const qc = createQueryClient();
    shell(qc);
    show(qc, "/slow");
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    // Each round is one request and its two retries (1 s + 2 s) after a wait of up to 15 s: at most 10 min / 18 s = 34 rounds, and a few quicker first ones.
    expect(count("/slow")).toBeGreaterThan(30);
    expect(count("/slow")).toBeLessThanOrEqual(36 * 3);
  });

  it("the API's own answers (a 4xx, a 500 of one page) are not repeated while it is up", async () => {
    answers = {
      "/auth/status": () => Response.json(OWNER),
      "/missing": () => Response.json({ error: "Not found" }, { status: 404 }),
      "/broken": () => Response.json({ error: "Something went wrong" }, { status: 500 }),
    };
    const qc = createQueryClient();
    qc.setQueryData(AUTH_KEY, OWNER);
    shell(qc);
    show(qc, "/missing");
    show(qc, "/broken");
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(count("/missing")).toBe(1);
    expect(count("/broken")).toBe(3);
  });

  it("a page that failed because the API's database was away loads once it is back (final check)", async () => {
    const away = () => Response.json({ error: "Meridian's database is not answering right now (it may be restarting).", code: "database_unavailable" }, { status: 503 });
    answers = { "/auth/status": away, "/goals": away };
    const qc = createQueryClient();
    qc.setQueryData(AUTH_KEY, OWNER);
    shell(qc);
    const page = show(qc, "/goals");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(page.getCurrentResult().error?.message).toBe("Meridian's database is not answering right now (it may be restarting). The app tries again on its own.");
    const change = await api("/goals", { method: "POST", body: {} }).catch((e: unknown) => e as ApiError);
    expect((change as ApiError).message).toMatch(/may not have been saved\.$/);
    answers = { "/auth/status": () => Response.json(OWNER), "/goals": () => Response.json([]) };
    await vi.advanceTimersByTimeAsync(20_000);
    expect(page.getCurrentResult().data).toEqual([]);
  });

  it("nothing is asked while the window is hidden; coming back asks at once", async () => {
    const qc = createQueryClient();
    stops.push(() => qc.unmount());
    qc.mount();
    shell(qc);
    await vi.advanceTimersByTimeAsync(10_000);
    focusManager.setFocused(false);
    await vi.advanceTimersByTimeAsync(20_000);
    calls = [];
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(calls).toEqual([]);
    answers = { "/auth/status": () => Response.json(OWNER) };
    focusManager.setFocused(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(qc.getQueryData(AUTH_KEY)).toEqual(OWNER);
  });

  it("the full-screen message does not flicker to 'Loading…' while the app tries again", () => {
    const qc = client();
    qc.removeQueries({ queryKey: AUTH_KEY });
    qc.getQueryCache().build(qc, { queryKey: AUTH_KEY });
    const q = qc.getQueryCache().find({ queryKey: AUTH_KEY }) as Query;
    failQuery(q, REASON);
    q.setState({ status: "pending", error: null, fetchStatus: "fetching" });
    expect(text(render(<App />, qc))).toContain("Can't reach Meridian");
  });
});

describe("b8-web-layout-12, second round: every text colour is AA on every surface, in both schemes", () => {
  const SRC = fileURLToPath(new URL("..", import.meta.url));
  const sheets = readdirSync(SRC, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".css"))
    .map((f) => ({ file: f, css: readFileSync(join(SRC, f), "utf8").replace(/\/\*[\s\S]*?\*\//g, "") }));
  const styles = sheets.find((s) => s.file === "styles.css")!.css;
  const roots = [...styles.matchAll(/:root\s*\{([^}]*)\}/g)].map((m) => Object.fromEntries([...m[1]!.matchAll(/--([\w-]+)\s*:\s*(#[0-9a-f]{6})/g)].map((d) => [d[1]!, d[2]!])));
  const SCHEMES = { light: roots[0]!, dark: { ...roots[0]!, ...roots[1]! } };

  type Rgb = number[];
  const rgb = (hex: string): Rgb => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const mix = (top: Rgb, below: Rgb, p: number): Rgb => top.map((v, i) => v * p + below[i]! * (1 - p));
  const luminance = (c: Rgb): number => {
    const [r, g, b] = c.map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const contrast = (a: Rgb, b: Rgb): number => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi! + 0.05) / (lo! + 0.05);
  };
  // WCAG's own ends: black on white is 21:1, a colour on itself 1:1.
  it("the formula", () => {
    expect(contrast(rgb("#000000"), rgb("#ffffff"))).toBeCloseTo(21, 9);
    expect(contrast(rgb("#777777"), rgb("#777777"))).toBe(1);
  });

  /** Not a surface under text: bars and swatches (no text inside), and the flash an opened recurring row starts from. */
  const NO_TEXT = /\.(subs-bar|goal-bar|inv-bar-track|inv-bar\.target|inc-swatch|inc-seg)|^(from|to)\b/;

  /** Every tint used as a background in any stylesheet, as [token, share]. Read from the CSS, so a new one is covered. */
  const tints = new Map<string, [string, number]>();
  for (const { css } of sheets) {
    for (const rule of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (NO_TEXT.test(rule[1]!.trim())) continue;
      for (const d of rule[2]!.matchAll(/(?:background(?:-color)?|--plan-[\w-]+)\s*:\s*color-mix\(in srgb, var\(--([\w-]+)\) (\d+)%, (?:transparent|var\(--panel\))\)/g)) tints.set(`${d[1]} ${d[2]}%`, [d[1]!, Number(d[2]) / 100]);
    }
  }

  it.each(["light", "dark"] as const)("%s: ink, muted, accent, ok, warn, bad and info on the page, on cards and on every tint of them", (scheme) => {
    const t = SCHEMES[scheme];
    const surfaces: Array<[string, Rgb]> = [];
    expect(tints.size).toBeGreaterThan(10);
    for (const base of ["bg", "panel"] as const) {
      surfaces.push([base, rgb(t[base]!)]);
      for (const [name, [token, p]] of tints) surfaces.push([`${name} on ${base}`, mix(rgb(t[token]!), rgb(t[base]!), p)]);
    }
    // A plan cell's tint lies on its row's: bucket rows are 10% accent, group rows 4% ink.
    for (const [row, [token, p]] of [["bucket row", ["accent", 0.1]], ["group row", ["ink", 0.04]]] as const) {
      const under = mix(rgb(t[token]!), rgb(t["panel"]!), p);
      surfaces.push([`current cell, ${row}`, mix(rgb(t["accent"]!), under, 0.07)], [`overspent cell, ${row}`, mix(rgb(t["bad"]!), under, 0.12)]);
    }
    const below = ["ink", "muted", "accent", "ok", "warn", "bad", "info"].flatMap((text) =>
      surfaces.map(([where, surface]) => ({ text, where, ratio: Number(contrast(rgb(t[text]!), surface).toFixed(2)) })).filter((r) => r.ratio < 4.5),
    );
    expect(below).toEqual([]);
    expect(contrast(rgb(t["accent-ink"]!), rgb(t["accent"]!))).toBeGreaterThanOrEqual(4.5);
  });

  it("no text is faded with opacity: only disabled controls and inputs that are hidden on purpose", () => {
    const faded = sheets.flatMap(({ file, css }) =>
      [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((m) => /(^|[;\s])opacity:\s*(0?\.\d+|0)\s*(;|$)/.test(m[2]!)).map((m) => `${file}: ${m[1]!.trim()}`),
    );
    expect(faded.sort()).toEqual(["pages/PlanPage.css: .plan-planned input.plan-compact-input", "styles.css: button:disabled", "styles.css: label.file input"]);
  });

  it("placeholders use the muted colour, not the browser's grey", () => {
    expect(styles).toMatch(/::placeholder\s*\{\s*color:\s*var\(--muted\);\s*opacity:\s*1;/);
  });

  it("the charts' fallback colours are the stylesheet's", () => {
    const chart = readFileSync(join(SRC, "components/charts/EChart.tsx"), "utf8");
    for (const [name, t] of [["LIGHT", SCHEMES.light], ["DARK", SCHEMES.dark]] as const) {
      const line = chart.split("\n").find((l) => l.startsWith(`const FALLBACK_${name}`))!;
      for (const k of ["ink", "muted", "line", "accent", "bad", "warn", "panel"]) expect(line).toContain(`${k}: "${t[k]}"`);
    }
  });
});
