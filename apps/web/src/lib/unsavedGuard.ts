import { useEffect, useRef, useState } from "react";

/** The places on the page that hold typed input nobody has saved, one entry per form or cell, with the form's name if it has one. */
const holders = new Map<symbol, string | undefined>();

export const LEAVE_QUESTION = "Leave this page? Your changes are not saved.";
export const SIGN_OUT_QUESTION = "Sign out? Your changes on this page are not saved.";

export const DISCARD_QUESTION = "Discard your changes? They are not saved.";

/**
 * Whether anything on the page is unsaved, or anything in the form of that name. The parts of a
 * form's name are separated by colons, and a name stands for all below it: "goal" is every goal form, "goal:12" one.
 */
export function hasUnsaved(form?: string): boolean {
  if (form === undefined) return holders.size > 0;
  return [...holders.values()].some((name) => name === form || name?.startsWith(`${form}:`));
}

/** Counts one more form with unsaved input; call the result when it is saved, given up or gone. */
export function holdUnsaved(form?: string): () => void {
  const key = Symbol("unsaved");
  holders.set(key, form);
  if (holders.size === 1) listen();
  return () => {
    if (holders.delete(key) && holders.size === 0) unlisten();
  };
}

/** True when nothing is unsaved, or the person says to leave it. One question however many forms are open. */
export function confirmLeave(question: string = LEAVE_QUESTION): boolean {
  return !hasUnsaved() || window.confirm(question);
}

/**
 * True when the form may close or make way for another on its page: it has nothing unsaved, or the
 * person says to give it up. For whatever closes a form from outside: a toggle, another row, a filter.
 */
export function confirmDiscard(form: string): boolean {
  return !hasUnsaved(form) || window.confirm(DISCARD_QUESTION);
}

/** Whether following a link leaves the page: a plain click on a link of the app to another path. */
function leaves(e: MouseEvent): boolean {
  if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return false;
  const link = e.target instanceof Element ? e.target.closest("a[href]") : null;
  if (!(link instanceof HTMLAnchorElement) || link.target === "_blank" || link.origin !== window.location.origin) return false;
  // The kinds of import are pages of their own under one path.
  return link.pathname !== window.location.pathname || (hasUnsaved("import") && link.search !== window.location.search);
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
 * Returns the same question for the form's own Cancel: true when nothing is unsaved, or it may go.
 */
export function useUnsavedGuard(unsaved: boolean, form?: string): () => boolean {
  useEffect(() => (unsaved ? holdUnsaved(form) : undefined), [unsaved, form]);
  return () => !unsaved || window.confirm(DISCARD_QUESTION);
}

/**
 * The guard for a form that opens with `value` and goes away, or back to it, once saved: unsaved is
 * anything else. A form that opens and closes on its page has a name, by which the page can ask
 * before it closes it (`confirmDiscard`); when it closes, the focus goes back to what opened it.
 */
export function useUnsavedForm(value: unknown, form?: string): () => boolean {
  const now = JSON.stringify(value);
  const opened = useRef(now);
  useFocusReturn(form);
  return useUnsavedGuard(now !== opened.current, form);
}

/**
 * Where the focus goes when a form that had it leaves the page: to the button that opened it. When
 * that button made way for the form, to the one drawn in its place, marked `data-opens="<form>"`.
 */
export function focusAfterClose(opener: Element | null, form: string, doc: Pick<Document, "activeElement" | "body" | "querySelector">): void {
  if (doc.activeElement !== null && doc.activeElement !== doc.body) return; // the person is somewhere else already
  const target = opener !== null && opener !== doc.body && opener.isConnected ? opener : doc.querySelector(`[data-opens="${form}"]`);
  (target as HTMLElement | null)?.focus?.({ preventScroll: true });
}

/** The same for a component that stays while its form opens and closes: the button is found by `data-opens`. */
export function useReopenFocus(open: boolean, form: string): void {
  useEffect(() => (open ? () => focusAfterClose(null, form, document) : undefined), [open, form]);
}

/** Part of `useUnsavedForm`; on its own for a form whose unsaved input is told another way. */
export function useFocusReturn(form: string | undefined): void {
  // Read while the form is first drawn: a field with autoFocus has the focus by the time effects run.
  const [opener] = useState(() => (typeof document === "undefined" ? null : document.activeElement));
  useEffect(() => (form === undefined ? undefined : () => focusAfterClose(opener, form, document)), [form, opener]);
}
