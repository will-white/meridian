import type { ReactNode } from "react";
import type { ClassWeights, PlanProvenance } from "@meridian/shared";
import { ASSET_CLASSES, assetClassLabel, percentToBp } from "../../lib/investments.js";
import { money } from "../../lib/format.js";
import { parseWeightsForm, seedHint, valueAt, weightsForm, type WeightsForm } from "../../lib/retirementForms.js";
import { dollarsInputValue, monthText, percentInputValue } from "../../lib/retirementFormat.js";
import { mixText, parseMoney, parseMonth, parseOptionalMonth, parsePercent, parseText, parseWhole, type Parsed } from "../../lib/retirementProfileForm.js";
import { issueFieldId } from "../../lib/retirementStates.js";
import { useForm } from "./formContext.js";

/**
 * The profile form's fields. Each is bound to a document path: it shows the document's value (or
 * what is being typed), stores what parses, and lists the path's problems and issues below it. Its
 * element id is `issueFieldId(path)`, which the issue list links to. For the viewer a field is its
 * label and value.
 */

/** What is wrong at a path: the typed value's error, then the plan's issues. */
export function FieldNotes({ path, issues = true }: { path: string; issues?: boolean }) {
  const form = useForm();
  const error = form.errorAt(path);
  const list = issues ? form.issuesAt(path) : [];
  if (!error && list.length === 0) return null;
  return (
    <div id={`${issueFieldId(path)}-notes`} className="ret-notes">
      {error && <p className="error small">{error}</p>}
      {list.map((i, k) => (
        <p key={k} className={`small ret-issue ${i.severity === "error" ? "error" : "tone-warn"}`}>
          {i.message}
        </p>
      ))}
    </div>
  );
}

/** A part of the form that issues point at: focusable from the issue list, with the path's issues inside. */
export function IssueAnchor({ path, className, children }: { path: string; className?: string; children?: ReactNode }) {
  return (
    <div id={issueFieldId(path)} tabIndex={-1} className={`ret-anchor ${className ?? ""}`}>
      {children}
      <FieldNotes path={path} />
    </div>
  );
}

/** Scenario editor: the profile's value beside a changed field, and the way back to it (§5.3). */
export function ProfileMark({ path, show }: { path: string; show: (value: unknown) => string }) {
  const form = useForm();
  if (!form.changed(path)) return null;
  const value = form.profileValue(path);
  return (
    <span className="small ret-changed">
      <span className="muted">Profile: {value === undefined ? "none" : show(value)}</span>
      {!form.readOnly && (
        <button type="button" className="link small" onClick={() => form.resetToProfile(path)}>
          Reset to profile
        </button>
      )}
    </span>
  );
}

function FieldFrame({ path, label, hint, unit, mark, readText, issues, children }: { path: string; label: ReactNode; hint?: ReactNode; unit?: string | undefined; mark: (value: unknown) => string; readText: string; issues?: boolean | undefined; children: ReactNode }) {
  const form = useForm();
  if (form.readOnly) {
    return (
      <div className="ret-field" id={issueFieldId(path)} tabIndex={-1}>
        <span className="muted small">{label}</span>
        <span>{readText}</span>
        <ProfileMark path={path} show={mark} />
        <FieldNotes path={path} issues={issues ?? true} />
      </div>
    );
  }
  return (
    <div className="ret-field">
      <label>
        {label}
        <span className="row ret-control">
          {unit === "$" && <span className="muted">$</span>}
          {children}
          {unit && unit !== "$" && <span className="muted">{unit}</span>}
        </span>
      </label>
      {hint && <span className="muted small">{hint}</span>}
      <ProfileMark path={path} show={mark} />
      <FieldNotes path={path} issues={issues ?? true} />
    </div>
  );
}

export interface InputFieldProps {
  path: string;
  label: ReactNode;
  hint?: ReactNode;
  unit?: string;
  /** Text shown for a value the document does not have. */
  absent?: string;
  /** False where the surrounding card already lists the path's issues. */
  issues?: boolean;
  parse: (raw: string) => Parsed;
  /** The stored value as the input's text. */
  format: (value: unknown) => string;
  /** The stored value in words, for the viewer and the scenario's "Profile:" mark. */
  show?: (value: unknown) => string;
  inputMode?: "decimal" | "numeric" | "text";
  type?: "text" | "month";
  className?: string;
  placeholder?: string;
}

export function InputField({ path, label, hint, unit, absent = "—", issues, parse, format, show, inputMode = "text", type = "text", className, placeholder }: InputFieldProps) {
  const form = useForm();
  const stored = valueAt(form.doc, path);
  const draft = form.draft(path);
  const words = show ?? ((v: unknown) => `${format(v)}${unit ?? ""}`);
  const error = form.errorAt(path) ?? null;
  const described = error !== null || (issues !== false && form.issuesAt(path).length > 0);
  return (
    <FieldFrame path={path} label={label} hint={hint} unit={unit} mark={words} readText={stored === undefined ? absent : words(stored)} issues={issues}>
      <input
        id={issueFieldId(path)}
        type={type}
        inputMode={inputMode}
        className={className}
        placeholder={placeholder}
        autoComplete="off"
        value={draft !== undefined && typeof draft.value === "string" ? draft.value : stored === undefined ? "" : format(stored)}
        onChange={(e) => form.type(path, e.target.value, parse(e.target.value))}
        onBlur={() => form.settle(path)}
        aria-invalid={error !== null || undefined}
        aria-describedby={described ? `${issueFieldId(path)}-notes` : undefined}
      />
    </FieldFrame>
  );
}

type Simple = Omit<InputFieldProps, "parse" | "format" | "show" | "inputMode" | "type">;

export function TextField({ max, message, ...rest }: Simple & { max: number; message: string }) {
  return <InputField {...rest} parse={parseText(max, message)} format={String} />;
}

export function WholeField({ min, max, what, ...rest }: Simple & { min: number; max: number; what?: string }) {
  return <InputField className="ret-short" {...rest} inputMode="numeric" parse={parseWhole(min, max, what)} format={String} />;
}

/** Dollars. `blank` "0" stores zero for an empty field, "absent" removes the value. */
export function MoneyField({ blank, ...rest }: Simple & { blank?: "0" | "absent" }) {
  const cents = (v: unknown) => (typeof v === "string" ? v : "0");
  return (
    <InputField
      className="ret-money"
      {...rest}
      inputMode="decimal"
      parse={parseMoney(blank === undefined ? {} : { blank })}
      format={(v) => (blank === "0" && v === "0" ? "" : dollarsInputValue(cents(v)))}
      show={(v) => money(cents(v))}
      placeholder={rest.placeholder ?? (blank === "0" ? "0" : "")}
    />
  );
}

export function PercentField({ minBp, maxBp, ...rest }: Simple & { minBp: number; maxBp: number }) {
  return <InputField className="ret-short" unit="%" {...rest} inputMode="decimal" parse={parsePercent(minBp, maxBp)} format={(v) => percentInputValue(Number(v))} />;
}

export function MonthField({ optional = false, ...rest }: Simple & { optional?: boolean }) {
  return <InputField {...rest} type="month" parse={optional ? parseOptionalMonth : parseMonth} format={String} show={(v) => monthText(String(v))} placeholder="YYYY-MM" />;
}

export interface SelectFieldProps<T extends string> {
  path: string;
  label: ReactNode;
  hint?: ReactNode;
  options: ReadonlyArray<{ value: T; label: string }>;
  /** The choice for the stored value; by default the value itself. */
  selected?: T | undefined;
  /** By default the choice is stored as it is. */
  onSelect?: (value: T) => void;
  /** Shown while nothing is chosen. */
  unset?: string;
  issues?: boolean;
  /** The stored value in words, for the scenario's "Profile:" mark. */
  show?: (value: unknown) => string;
}

export function SelectField<T extends string>({ path, label, hint, options, selected, onSelect, unset, issues, show }: SelectFieldProps<T>) {
  const form = useForm();
  const stored = valueAt(form.doc, path);
  const missing = form.draft(path)?.error != null;
  const value = missing ? "" : (selected ?? (stored === undefined ? "" : String(stored)));
  const labelOf = (v: unknown) => options.find((o) => o.value === String(v))?.label ?? String(v);
  const mark = show ?? labelOf;
  return (
    <FieldFrame path={path} label={label} hint={hint} mark={mark} readText={value === "" ? (unset ?? "—") : labelOf(value)} issues={issues}>
      <select
        id={issueFieldId(path)}
        className={value === "" ? "unset" : undefined}
        value={value}
        onChange={(e) => {
          const next = options.find((o) => o.value === e.target.value);
          if (next === undefined) return;
          if (onSelect) onSelect(next.value);
          else form.set(path, next.value);
        }}
        aria-invalid={missing || undefined}
        aria-describedby={missing || (issues !== false && form.issuesAt(path).length > 0) ? `${issueFieldId(path)}-notes` : undefined}
      >
        {value === "" && <option value="">{unset ?? "Choose…"}</option>}
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </FieldFrame>
  );
}

export function CheckField({ path, label, checked, onChange, hint, disabled, show }: { show?: (value: unknown) => string; path: string; label: ReactNode; checked?: boolean; onChange?: (checked: boolean) => void; hint?: ReactNode; disabled?: boolean }) {
  const form = useForm();
  const on = checked ?? valueAt(form.doc, path) === true;
  const words = show ?? ((v: unknown) => (v === true ? "yes" : "no"));
  if (form.readOnly) {
    return (
      <FieldFrame path={path} label={label} hint={hint} mark={words} readText={on ? "Yes" : "No"}>
        {null}
      </FieldFrame>
    );
  }
  return (
    <div className="ret-field">
      <label className="inline ret-check">
        <input
          id={issueFieldId(path)}
          type="checkbox"
          checked={on}
          disabled={disabled}
          onChange={(e) => (onChange ? onChange(e.target.checked) : form.set(path, e.target.checked))}
        />{" "}
        {label}
      </label>
      {hint && <span className="muted small">{hint}</span>}
      <ProfileMark path={path} show={words} />
      <FieldNotes path={path} />
    </div>
  );
}

/** Where a value comes from and, for a typed one, the live value with the way back to it (§5.2). */
export function SeedHintText({ provenance, valueCents, liveCents, onUseLive }: { provenance: PlanProvenance; valueCents: string; liveCents?: string | undefined; onUseLive?: () => void }) {
  const { readOnly } = useForm();
  const hint = seedHint({ provenance, valueCents, liveCents });
  return (
    <span className={`small ret-seed ${hint.prominent ? "prominent" : ""}`}>
      <span className="muted">{hint.label}</span>
      {hint.liveText && <span className={hint.prominent ? "tone-warn" : "muted"}>{hint.liveText}</span>}
      {hint.liveText && !readOnly && onUseLive && (
        <button type="button" className="link small" onClick={onUseLive}>
          Use live value
        </button>
      )}
    </span>
  );
}

/** A mix as one stacked bar, with its classes in words below (the bar alone would rest on colour). */
export function MixBar({ weights }: { weights: ClassWeights }) {
  const text = mixText(weights, assetClassLabel);
  return (
    <div className="ret-mix">
      <div className="ret-mix-bar" aria-hidden="true">
        {ASSET_CLASSES.filter((c) => weights[c] > 0).map((c) => (
          <span key={c} className={`ret-slot-${c}`} style={{ flexGrow: weights[c] }} />
        ))}
      </div>
      <span className="small">{text}</span>
    </div>
  );
}

/** Six percent inputs with their sum. `idPath` is the path whose id each input extends. */
export function WeightsInputs({ value, onChange, onBlur, idPath, legend }: { value: WeightsForm; onChange: (next: WeightsForm) => void; onBlur?: () => void; idPath: string; legend: string }) {
  const sum = ASSET_CLASSES.reduce<number | null>((total, c) => {
    const bp = value[c].trim() === "" ? 0 : percentToBp(value[c]);
    return total === null || bp === null ? null : total + bp;
  }, 0);
  return (
    <fieldset className="ret-weights">
      <legend className="small muted">{legend}</legend>
      {ASSET_CLASSES.map((c) => (
        <label key={c}>
          <span className="small">{assetClassLabel(c)}</span>
          <span className="row ret-control">
            <input id={issueFieldId(`${idPath}.${c}`)} inputMode="decimal" className="ret-short" value={value[c]} placeholder="0" autoComplete="off" onChange={(e) => onChange({ ...value, [c]: e.target.value })} onBlur={onBlur} />
            <span className="muted">%</span>
          </span>
        </label>
      ))}
      <span className={`small ret-weights-sum ${sum === 10000 ? "muted" : "tone-warn"}`}>{sum === null ? "not a percentage" : `Sum ${percentInputValue(sum)}%`}</span>
    </fieldset>
  );
}

/** A typed mix at a path, or the way to start one from `start`. */
export function WeightsField({ path, legend, start, add, remove, issues }: { path: string; legend: string; start: ClassWeights; add: string; remove: string; issues?: boolean }) {
  const form = useForm();
  const stored = valueAt(form.doc, path) as ClassWeights | undefined;
  const draft = form.draft(path);
  const show = (v: unknown) => mixText(v as ClassWeights, assetClassLabel);
  return (
    <div className="ret-field" id={issueFieldId(path)} tabIndex={-1}>
      {form.readOnly ? (
        stored && (
          <>
            <span className="muted small">{legend}</span>
            <MixBar weights={stored} />
          </>
        )
      ) : stored === undefined && draft === undefined ? (
        <button type="button" className="link small ret-add" onClick={() => form.set(path, start)}>
          {add}
        </button>
      ) : (
        <>
          <WeightsInputs
            value={(draft?.value as WeightsForm | undefined) ?? weightsForm(stored ?? start)}
            idPath={path}
            legend={legend}
            onChange={(next) => {
              const parsed = parseWeightsForm(next);
              form.type(path, next, parsed.ok ? { ok: true, value: parsed.weights } : { ok: false, message: parsed.message });
            }}
            onBlur={() => form.settle(path)}
          />
          <button type="button" className="link small ret-add" onClick={() => form.set(path, undefined)}>
            {remove}
          </button>
        </>
      )}
      <ProfileMark path={path} show={show} />
      <FieldNotes path={path} issues={issues ?? true} />
    </div>
  );
}
