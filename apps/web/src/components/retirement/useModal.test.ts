import { describe, expect, it } from "vitest";
import { openModal } from "./useModal.js";

describe("a dialog gives the focus back (RP-4)", () => {
  const log: string[] = [];
  const dialog = { open: false, showModal: () => void log.push("show"), close: () => void log.push("close") };
  const button = { isConnected: true, focus: () => void log.push("focus") };
  const body = { focus: () => void log.push("body") };
  const run = (activeElement: unknown) => {
    log.length = 0;
    openModal(dialog, { activeElement, body })();
    return [...log];
  };

  it("to what had it, after the dialog has closed", () => {
    expect(run(button)).toEqual(["show", "close", "focus"]);
  });

  it("to nothing when nothing had it, or it has left the page", () => {
    expect(run(body)).toEqual(["show", "close"]);
    expect(run(null)).toEqual(["show", "close"]);
    expect(run({ ...button, isConnected: false })).toEqual(["show", "close"]);
  });
});
