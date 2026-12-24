import { useEffect, useRef } from "react";

/** The places on the page that hold typed input nobody has saved, one entry per form or cell. */
const holders = new Set<symbol>();

export const LEAVE_QUESTION = "Leave this page? Your changes are not saved.";
export const SIGN_OUT_QUESTION = "Sign out? Your changes on this page are not saved.";

export function hasUnsaved(): boolean {
  return holders.size > 0;
}

/** Counts one more form with unsaved input; call the result when it is saved, given up or gone. */
export function holdUnsaved(): () => void {
  const key = Symbol("unsaved");
  holders.add(key);
  if (holders.size === 1) listen();
  return () => {
    if (holders.delete(key) && holders.size === 0) unlisten();
  };
}

/** True when nothing is unsaved, or the person says to leave it. One question however many forms are open. */
export function confirmLeave(question: string = LEAVE_QUESTION): boolean {
  return !hasUnsaved() || window.confirm(question);
}

/** Whether following a link leaves the page: a plain click on a link of the app to another path. */
function leaves(e: MouseEvent): boolean {
  if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return false;
  const link = e.target instanceof Element ? e.target.closest("a[href]") : null;
  if (!(link instanceof HTMLAnchorElement) || link.target === "_blank" || link.origin !== window.location.origin) return false;
  return link.pathname !== window.location.pathname;
}

const onUnload = (e: BeforeUnloadEvent) => e.preventDefault();
const onClick = (e: MouseEvent) => {
  if (!leaves(e) || confirmLeave()) return;
  e.preventDefault();
  e.stopPropagation();
};
// Heard before the router acts on the click.
function listen(): void {
  if (typeof window === "undefined") return;
  window.addEventListener("beforeunload", onUnload);
  document.addEventListener("click", onClick, true);
}
function unlisten(): void {
  if (typeof window === "undefined") return;
  window.removeEventListener("beforeunload", onUnload);
  document.removeEventListener("click", onClick, true);
}

/**
 * Asks before the page is left with unsaved edits: closing or reloading the tab, following a link
 * inside the app, the browser's Back and Forward (components/LeaveBlocker.tsx) and Sign out.
 */
export function useUnsavedGuard(unsaved: boolean): void {
  useEffect(() => (unsaved ? holdUnsaved() : undefined), [unsaved]);
}

/** The guard for a form that opens with `value` and goes away, or back to it, once saved: unsaved is anything else. */
export function useUnsavedForm(value: unknown): void {
  const now = JSON.stringify(value);
  const opened = useRef(now);
  useUnsavedGuard(now !== opened.current);
}
