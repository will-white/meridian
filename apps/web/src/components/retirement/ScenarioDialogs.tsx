import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { CreateScenarioBody, ScenarioSummary, ScenarioView, UpdateScenarioBody } from "@meridian/shared";
import { api } from "../../lib/api.js";
import { duplicateName } from "../../lib/retirementForms.js";
import { FormDialog } from "./Dialog.js";
import { invalidateRetirement } from "./queries.js";

const NAME_MAX = 80;
const NOTES_MAX = 2000;

function NameAndNotes({ name, notes, onName, onNotes }: { name: string; notes: string; onName: (v: string) => void; onNotes: (v: string) => void }) {
  return (
    <>
      <label>
        Name
        <input value={name} maxLength={NAME_MAX} required autoComplete="off" onChange={(e) => onName(e.target.value)} />
      </label>
      <label>
        Notes
        <textarea value={notes} maxLength={NOTES_MAX} rows={3} onChange={(e) => onNotes(e.target.value)} />
      </label>
    </>
  );
}

/** New, or Duplicate when `copyFrom` is given: its changes and run settings come along, its runs do not (§5.3). */
export function NewScenarioDialog({ items, copyFrom, onClose, onCreated }: { items: readonly ScenarioSummary[]; copyFrom?: ScenarioSummary | undefined; onClose: () => void; onCreated: (id: string) => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState(copyFrom ? duplicateName(copyFrom.name, items.map((s) => s.name)) : "");
  const [notes, setNotes] = useState(copyFrom?.notes ?? "");
  const [from, setFrom] = useState(copyFrom?.id ?? "");
  const create = useMutation({
    mutationFn: (body: CreateScenarioBody) => api<ScenarioView>("/retirement/scenarios", { method: "POST", body }),
    onSuccess: (s) => {
      invalidateRetirement(qc);
      onCreated(s.id);
    },
  });
  return (
    <FormDialog
      id="ret-new-scenario"
      title={copyFrom ? "Duplicate scenario" : "New scenario"}
      submit="Create"
      pending={create.isPending}
      disabled={name.trim() === ""}
      error={create.error}
      value={[name, notes, from]}
      onClose={onClose}
      onSubmit={() => create.mutate({ name: name.trim(), ...(notes.trim() === "" ? {} : { notes: notes.trim() }), ...(from === "" ? {} : { copyFromId: from }) })}
    >
      <NameAndNotes name={name} notes={notes} onName={setName} onNotes={setNotes} />
      <label>
        Start from
        <select value={from} onChange={(e) => setFrom(e.target.value)}>
          <option value="">Your profile, with nothing changed</option>
          {items.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
      </label>
    </FormDialog>
  );
}

/** Rename, with the notes. `revision` is the one the page holds, so another window's change is a conflict. */
export function RenameScenarioDialog({ scenario, revision, onClose, onSaved }: { scenario: ScenarioSummary; revision: number; onClose: () => void; onSaved?: (saved: ScenarioView) => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState(scenario.name);
  const [notes, setNotes] = useState(scenario.notes ?? "");
  const save = useMutation({
    mutationFn: (body: UpdateScenarioBody) => api<ScenarioView>(`/retirement/scenarios/${scenario.id}`, { method: "PATCH", body }),
    onSuccess: (saved) => {
      onSaved?.(saved);
      invalidateRetirement(qc);
      onClose();
    },
  });
  return (
    <FormDialog
      id="ret-rename-scenario"
      title="Name and notes"
      submit="Save"
      pending={save.isPending}
      disabled={name.trim() === ""}
      error={save.error}
      value={[name, notes]}
      onClose={onClose}
      onSubmit={() => save.mutate({ expectedRevision: revision, name: name.trim(), notes: notes.trim() === "" ? null : notes.trim() })}
    >
      <NameAndNotes name={name} notes={notes} onName={setName} onNotes={setNotes} />
    </FormDialog>
  );
}
