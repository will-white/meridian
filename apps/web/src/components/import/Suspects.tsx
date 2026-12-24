import type { ImportSuspectView } from "@meridian/shared";
import { money, shortDate } from "../../lib/format.js";

/** The rows of a file the ledger probably has under another day or bank id: left out unless the household says otherwise. */
export function Suspects({ count, of, why, checked, onChange }: { count: number; of: readonly ImportSuspectView[]; why: string; checked: boolean; onChange: (importThem: boolean) => void }) {
  if (count === 0) return null;
  const shown = of.slice(0, 20);
  return (
    <div className="imp-bar imp-bar-warn">
      {count} row{count === 1 ? " is" : "s are"} probably in the ledger already, {why}. {count === 1 ? "It is" : "They are"} left out.
      <ul>
        {shown.map((x) => (
          <li key={x.rowIndex}>
            {shortDate(x.date)} · {x.description} · {money(x.amountCents)}: the ledger has {shortDate(x.ledger.date)} · {x.ledger.description}
            {x.ledger.amountCents !== x.amountCents ? ` · ${money(x.ledger.amountCents)}` : ""}
          </li>
        ))}
        {count > shown.length && <li>and {count - shown.length} more</li>}
      </ul>
      <label className="inline">
        <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} /> import {count === 1 ? "it" : "them"} as well
      </label>
    </div>
  );
}
