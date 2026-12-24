import { afterEach, describe, expect, it, vi } from "vitest";
import { confirmLeave, hasUnsaved, holdUnsaved } from "./unsavedGuard.js";

afterEach(() => vi.unstubAllGlobals());

describe("the unsaved-edits guard (owner-04)", () => {
  it("asks once however many forms hold typed input, and not at all when none does", () => {
    const listeners = new Map<string, unknown>();
    const target = { addEventListener: (t: string, f: unknown) => void listeners.set(t, f), removeEventListener: (t: string) => void listeners.delete(t) };
    const confirm = vi.fn(() => false);
    vi.stubGlobal("window", { ...target, confirm });
    vi.stubGlobal("document", target);

    expect(confirmLeave()).toBe(true);
    expect(confirm).not.toHaveBeenCalled();

    const first = holdUnsaved();
    const second = holdUnsaved();
    expect([...listeners.keys()].sort()).toEqual(["beforeunload", "click"]);
    expect(confirmLeave()).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(1);

    first();
    first(); // releasing twice does not release the other form
    expect(hasUnsaved()).toBe(true);
    second();
    expect(hasUnsaved()).toBe(false);
    expect(listeners.size).toBe(0);
    expect(confirmLeave()).toBe(true);
  });
});
