import { MAX_QUERY_IDS } from "@meridian/shared";
import "./Choice.css";

/** Several of a list, as a drop-down of checkboxes: the accounts and tags of the reports and the register. */
export function Choice({ label, all, options, selected, onChange, disabledReason }: { label: string; all: string; options: ReadonlyArray<{ id: string; name: string }>; selected: string[]; onChange: (ids: string[]) => void; disabledReason?: string }) {
  if (disabledReason !== undefined) {
    return (
      <button type="button" className="secondary" disabled title={disabledReason}>
        {label}: does not apply
      </button>
    );
  }
  const names = selected.map((id) => options.find((o) => o.id === id)?.name ?? "(selected)");
  return (
    <details className="report-choice">
      <summary>
        {label}: {names.length === 0 ? all : names.length <= 2 ? names.join(", ") : `${names.length} selected`}
      </summary>
      <fieldset>
        <legend className="visually-hidden">{label}</legend>
        {options.map((o) => (
          <label key={o.id} className="inline">
            <input
              type="checkbox"
              checked={selected.includes(o.id)}
              disabled={!selected.includes(o.id) && selected.length >= MAX_QUERY_IDS}
              onChange={(e) => onChange(e.target.checked ? [...selected, o.id] : selected.filter((id) => id !== o.id))}
            />{" "}
            {o.name}
          </label>
        ))}
        {selected.length > 0 && (
          <button type="button" className="link small" onClick={() => onChange([])}>
            Clear
          </button>
        )}
      </fieldset>
    </details>
  );
}
