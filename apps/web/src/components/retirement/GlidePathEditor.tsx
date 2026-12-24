import { useState } from "react";
import type { ClassWeights, GlidePath, PersonId } from "@meridian/shared";
import { ASSET_CLASSES, assetClassLabel } from "../../lib/investments.js";
import { addGlidePoint, glidePathForm, glidePreview, MAX_GLIDE_POINTS, parseGlidePathForm, removeGlidePoint, valueAt, type GlidePathForm } from "../../lib/retirementForms.js";
import { percentInputValue } from "../../lib/retirementFormat.js";
import { lastPlanYear, mixText, peopleOptions } from "../../lib/retirementProfileForm.js";
import { issueFieldId } from "../../lib/retirementStates.js";
import { FieldNotes, ProfileMark, WeightsInputs } from "./fields.js";
import { useForm } from "./formContext.js";

/**
 * A glide path (seams G3): the target mix at up to twelve ages of one person, straight lines
 * between them, with the preview the engine's own `glideWeightsAt` gives. Used for the household
 * and for one account. `start` is the mix a new path begins with.
 */
export function GlidePathEditor({ path, start, add, remove }: { path: string; start: ClassWeights; add: string; remove: string }) {
  const form = useForm();
  const stored = valueAt(form.doc, path) as GlidePath | undefined;
  const draft = form.draft(path)?.value as GlidePathForm | undefined;
  const people = peopleOptions(form.doc);
  const show = (v: unknown) => `${(v as GlidePath).points.length} ages`;

  const p1 = form.doc.people.p1;
  const empty = glidePathForm(undefined, { age: Math.min(119, Math.max(18, form.startYear - p1.birthYear)), weights: start });
  const value = draft ?? (stored === undefined ? undefined : glidePathForm(stored, { age: 18, weights: start }));
  const change = (next: GlidePathForm) => {
    const parsed = parseGlidePathForm(next, form.doc.people);
    form.type(path, next, parsed.ok ? { ok: true, value: parsed.glidePath } : { ok: false, message: parsed.errors[0]!.message });
  };

  if (value === undefined) {
    return (
      <div className="ret-field" id={issueFieldId(path)} tabIndex={-1}>
        {!form.readOnly && (
          <button type="button" className="link small ret-add" onClick={() => change(empty)}>
            {add}
          </button>
        )}
        <ProfileMark path={path} show={show} />
      </div>
    );
  }

  const parsed = parseGlidePathForm(value, form.doc.people);
  const errors = parsed.ok ? [] : parsed.errors;
  const errorAt = (point: number, field: "age" | "mix") => errors.find((e) => e.point === point && (field === "age") === (e.field === "age"))?.message;
  return (
    <div className="ret-field ret-glide" id={issueFieldId(path)} tabIndex={-1}>
      {!form.readOnly && (
        <>
          {people.length > 1 && (
            <label className="ret-glide-ref">
              Whose age it follows
              <select value={value.reference} onChange={(e) => change({ ...value, reference: e.target.value as PersonId })}>
                {people.map((p) => (
                  <option key={p.value} value={p.value}>
                    {p.label}
                  </option>
                ))}
              </select>
            </label>
          )}
          <ol className="ret-items">
            {value.points.map((point, i) => (
              <li key={i} className="ret-item">
                <div className="row space wrap">
                  <label className="inline">
                    At age
                    <input
                      id={issueFieldId(`${path}.points.${i}.age`)}
                      className="ret-short"
                      inputMode="numeric"
                      autoComplete="off"
                      value={point.age}
                      aria-invalid={errorAt(i, "age") !== undefined || undefined}
                      onChange={(e) => change({ ...value, points: value.points.map((q, k) => (k === i ? { ...q, age: e.target.value } : q)) })}
                    />
                  </label>
                  {value.points.length > 1 && (
                    <button type="button" className="link danger small" onClick={() => change(removeGlidePoint(value, i))}>
                      Remove age {point.age}
                    </button>
                  )}
                </div>
                <WeightsInputs value={point.weights} idPath={`${path}.points.${i}.weights`} legend={`Mix at age ${point.age}`} onChange={(weights) => change({ ...value, points: value.points.map((q, k) => (k === i ? { ...q, weights } : q)) })} />
                {(["age", "mix"] as const).map((f) => {
                  const message = errorAt(i, f);
                  return message === undefined ? null : (
                    <p key={f} className="error small">
                      {message}
                    </p>
                  );
                })}
              </li>
            ))}
          </ol>
          <div className="row wrap">
            <button type="button" className="secondary" disabled={value.points.length >= MAX_GLIDE_POINTS} onClick={() => change(addGlidePoint(value))}>
              Add an age
            </button>
            <button type="button" className="link small" onClick={() => form.set(path, undefined)}>
              {remove}
            </button>
          </div>
        </>
      )}
      {errors.filter((e) => e.point === undefined).map((e) => (
        <p key={e.field} className="error small">
          {e.message}
        </p>
      ))}
      {parsed.ok && <GlidePreview glide={parsed.glidePath} name={form.doc.people[parsed.glidePath.reference]?.name ?? ""} birthYear={form.doc.people[parsed.glidePath.reference]?.birthYear ?? p1.birthYear} />}
      <ProfileMark path={path} show={show} />
      <div id={issueFieldId(`${path}.points`)} tabIndex={-1}>
        <FieldNotes path={`${path}.points`} />
      </div>
      <FieldNotes path={`${path}.reference`} />
    </div>
  );
}

/** The mix year by year over the plan: a stacked strip, or the same as a table. */
function GlidePreview({ glide, name, birthYear }: { glide: GlidePath; name: string; birthYear: number }) {
  const form = useForm();
  const [table, setTable] = useState(false);
  const rows = glidePreview(glide, birthYear, form.startYear, Math.min(lastPlanYear(form.doc), form.startYear + 119));
  const first = rows[0];
  const last = rows[rows.length - 1];
  if (first === undefined || last === undefined) return null;
  const summary = `At ${first.age}: ${mixText(first.weights, assetClassLabel)}. At ${last.age}: ${mixText(last.weights, assetClassLabel)}.`;
  return (
    <figure className="ret-glide-preview">
      <figcaption className="row space wrap small">
        <span className="muted">
          Target mix by {name}'s age, {first.year} to {last.year}
        </span>
        <button type="button" className="link small" onClick={() => setTable((t) => !t)}>
          {table ? "Show as chart" : "Show as table"}
        </button>
      </figcaption>
      {table ? (
        <div className="scroll ret-glide-table">
          <table className="table small ret-table">
            <thead>
              <tr>
                <th>Year</th>
                <th className="num">Age</th>
                {ASSET_CLASSES.map((c) => (
                  <th key={c} className="num">
                    {assetClassLabel(c)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.year}>
                  <td>{r.year}</td>
                  <td className="num">{r.age}</td>
                  {ASSET_CLASSES.map((c) => (
                    <td key={c} className="num">
                      {percentInputValue(r.weights[c])}%
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <>
          <div className="ret-glide-strip" role="img" aria-label={summary}>
            {rows.map((r) => (
              <div key={r.year} title={`Age ${r.age} (${r.year}): ${mixText(r.weights, assetClassLabel)}`}>
                {ASSET_CLASSES.filter((c) => r.weights[c] > 0).map((c) => (
                  <span key={c} className={`ret-slot-${c}`} style={{ flexGrow: r.weights[c] }} />
                ))}
              </div>
            ))}
          </div>
          <div className="row space small muted" aria-hidden="true">
            <span>{first.age}</span>
            <span>{last.age}</span>
          </div>
          <ul className="ret-legend small">
            {ASSET_CLASSES.filter((c) => rows.some((r) => r.weights[c] > 0)).map((c) => (
              <li key={c}>
                <span className={`ret-swatch ret-slot-${c}`} aria-hidden="true" /> {assetClassLabel(c)}
              </li>
            ))}
          </ul>
        </>
      )}
    </figure>
  );
}
