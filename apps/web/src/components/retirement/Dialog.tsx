import { type FormEvent, type ReactNode } from "react";
import { ErrorText } from "../ui.js";
import { useModal } from "./useModal.js";

/** A small modal form: Escape and Cancel close it without saving. */
export function FormDialog({ id, title, submit, pending, disabled, error, onSubmit, onClose, children }: { id: string; title: string; submit: string; pending: boolean; disabled?: boolean; error: unknown; onSubmit: () => void; onClose: () => void; children: ReactNode }) {
  const ref = useModal();
  const send = (e: FormEvent) => {
    e.preventDefault();
    if (!pending && !disabled) onSubmit();
  };
  return (
    <dialog
      ref={ref}
      className="ret-dialog"
      aria-labelledby={`${id}-title`}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <form onSubmit={send}>
        <h2 id={`${id}-title`}>{title}</h2>
        <div className="ret-dialog-fields">{children}</div>
        <ErrorText error={error} />
        <div className="row ret-dialog-actions">
          <button type="button" className="secondary" onClick={onClose}>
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
