import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { confirmDiscard, confirmLeave, DISCARD_QUESTION, focusAfterClose, hasUnsaved, holdUnsaved, LEAVE_QUESTION } from "./unsavedGuard.js";

const listeners = new Map<string, unknown>();
let confirm = vi.fn((_question: string) => false);
beforeEach(() => {
  listeners.clear();
  confirm = vi.fn((_question: string) => false);
  const target = { addEventListener: (t: string, f: unknown) => void listeners.set(t, f), removeEventListener: (t: string) => void listeners.delete(t) };
  vi.stubGlobal("window", { ...target, confirm });
  vi.stubGlobal("document", target);
});
afterEach(() => vi.unstubAllGlobals());

describe("the unsaved-edits guard (owner-04)", () => {
  it("asks once however many forms hold typed input, and not at all when none does", () => {
    expect(confirmLeave()).toBe(true);
    expect(confirm).not.toHaveBeenCalled();

    const first = holdUnsaved();
    const second = holdUnsaved();
    expect([...listeners.keys()].sort()).toEqual(["beforeunload", "click"]);
    expect(confirmLeave()).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledWith(LEAVE_QUESTION);

    first();
    first(); // releasing twice does not release the other form
    expect(hasUnsaved()).toBe(true);
    second();
    expect(hasUnsaved()).toBe(false);
    expect(listeners.size).toBe(0);
    expect(confirmLeave()).toBe(true);
  });

  it("asks before one form closes only about that form, or those below its name", () => {
    const release = [holdUnsaved("goal:1"), holdUnsaved("account:balance"), holdUnsaved()];
    expect(confirmDiscard("goal:2")).toBe(true);
    expect(confirmDiscard("goa")).toBe(true); // a part of a name is not a name
    expect(confirmDiscard("account:cash-flow")).toBe(true);
    expect(confirm).not.toHaveBeenCalled();

    expect(confirmDiscard("goal")).toBe(false);
    expect(confirmDiscard("goal:1")).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(confirm).toHaveBeenLastCalledWith(DISCARD_QUESTION);
    confirm.mockReturnValue(true);
    expect(confirmDiscard("account")).toBe(true);
    expect(hasUnsaved("account")).toBe(true); // the form itself lets go when it closes
    for (const f of release) f();
    expect(hasUnsaved()).toBe(false);
  });
});

describe("the focus after a form closes", () => {
  const button = (isConnected = true) => ({ isConnected, focus: vi.fn() });
  const page = (o: { active: unknown; body: unknown; found?: unknown }) => ({ activeElement: o.active, body: o.body, querySelector: vi.fn(() => o.found ?? null) }) as unknown as Document & { querySelector: ReturnType<typeof vi.fn> };
  const as = (b: unknown) => b as Element;
  const body = {};

  it("goes back to the button that opened it", () => {
    const opener = button();
    focusAfterClose(as(opener), "goal:1", page({ active: body, body }));
    expect(opener.focus).toHaveBeenCalledTimes(1);
  });
  it("goes to the button drawn in the opener's place when that one made way for the form", () => {
    const [gone, redrawn] = [button(false), button()];
    const doc = page({ active: body, body, found: redrawn });
    focusAfterClose(as(gone), "goal:1", doc);
    expect(doc.querySelector).toHaveBeenCalledWith('[data-opens="goal:1"]');
    expect(redrawn.focus).toHaveBeenCalledTimes(1);
    expect(gone.focus).not.toHaveBeenCalled();
  });
  it("stays where the person has put it, and nothing breaks when there is nowhere to go", () => {
    const [opener, other] = [button(), button()];
    focusAfterClose(as(opener), "goal:1", page({ active: other, body }));
    expect(opener.focus).not.toHaveBeenCalled();
    focusAfterClose(null, "goal:1", page({ active: body, body }));
  });
});
