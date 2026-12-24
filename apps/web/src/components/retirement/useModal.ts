import { useEffect, useRef, type RefObject } from "react";

/** What a modal needs of the page around it, so the behaviour is testable without a browser. */
export interface FocusHost {
  activeElement: unknown;
  body: unknown;
}

const canFocus = (el: unknown): el is { focus: () => void; isConnected?: boolean } => typeof el === "object" && el !== null && "focus" in el && typeof el.focus === "function";

/**
 * Opens a dialog as a modal and returns how to close it. Closing gives the focus back to what had
 * it when the dialog opened. The browser does that itself for a dialog that closes while it is
 * shown, but React has already taken this one off the page by then, and the focus fell to the
 * start of the page (review RP-4).
 */
export function openModal(dialog: Pick<HTMLDialogElement, "open" | "showModal" | "close">, host: FocusHost): () => void {
  const opener = host.activeElement;
  if (!dialog.open) dialog.showModal();
  return () => {
    dialog.close();
    if (opener !== host.body && canFocus(opener) && opener.isConnected !== false) opener.focus();
  };
}

/** The ref of a `<dialog>` that is modal for as long as it is rendered. */
export function useModal(): RefObject<HTMLDialogElement | null> {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => (ref.current === null ? undefined : openModal(ref.current, document)), []);
  return ref;
}
