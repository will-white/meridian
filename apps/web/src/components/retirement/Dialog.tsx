import { type FormEvent, type ReactNode } from "react";
import { ErrorText } from "../ui.js";
import { useModal } from "./useModal.js";
import { useUnsavedForm } from "../../lib/unsavedGuard.js";

/**
 * A small modal form: Escape and Cancel close it without saving, after a question when `value`,
 * what its fields hold, is not what it opened with.
 */
export function FormDialog({ id, title, submit, pending, disabled, error, value, onSubmit, onClose, children }: { id: string; title: string; submit: string; pending: boolean; disabled?: boolean; error: unknown; value: unknown; onSubmit: () => void; onClose: () => void; children: ReactNode }) {
  const ref = useModal();
  const mayClose = useUnsavedForm(value);
  const close = () => {
    if (mayClose()) onClose();
  };
  const send = (e: FormEvent) => {
    e.preventDefault();
    if (!pending && !disabled) onSubmit();
  };
  return (
    <dialog
      ref={ref}
      className="ret-dialog"
      aria-labelledby={`${id}-title`}
      // The key itself: a second Escape in a row makes the browser close a dialog whatever `cancel` is told.
      onKeyDown={(e) => {
        if (e.key !== "Escape" || e.nativeEvent.isComposing) return;
        e.preventDefault();
        close();
      }}
      // Any other way to close it (Back on a phone), and one the browser did not let us stop.
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      onClose={() => ref.current?.showModal()}
    >
      <form onSubmit={send}>
        <h2 id={`${id}-title`}>{title}</h2>
        <div className="ret-dialog-fields">{children}</div>
        <ErrorText error={error} />
        <div className="row ret-dialog-actions">
          <button type="button" className="secondary" onClick={close}>
            Cancel
          </button>
          <button type="submit" disabled={pending || disabled}>
            {pending ? "Saving…" : submit}
          </button>
        </div>
      </form>
    </dialog>
  );
}
