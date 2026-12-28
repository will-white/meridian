import type { ScenarioSummary } from "@meridian/shared";

/** The scenario a page is about; nothing when there is only one. */
export function ScenarioPicker({ items, selected, onSelect }: { items: readonly ScenarioSummary[]; selected: string | undefined; onSelect: (id: string) => void }) {
  const shown = items.filter((s) => !s.archived || s.id === selected);
  if (shown.length < 2) return null;
  return (
    <select aria-label="Scenario" value={selected ?? ""} onChange={(e) => onSelect(e.target.value)}>
      {shown.map((s) => (
        <option key={s.id} value={s.id}>
          {s.name}
        </option>
      ))}
    </select>
  );
}
