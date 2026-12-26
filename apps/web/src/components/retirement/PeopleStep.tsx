import type { Longevity, PersonId } from "@meridian/shared";
import { addSecondPerson, parseWhole, removeSecondPerson } from "../../lib/retirementProfileForm.js";
import { stateHint } from "../../lib/retirementStates.js";
import { monthText } from "../../lib/retirementFormat.js";
import { Card } from "../ui.js";
import { InputField, IssueAnchor, MonthField, SelectField, TextField, WholeField } from "./fields.js";
import { useForm } from "./formContext.js";

const MONTHS = Array.from({ length: 12 }, (_, i) => ({ value: String(i + 1), label: monthText(`2000-${String(i + 1).padStart(2, "0")}`).split(" ")[0]! }));

/** The fifty states and the District of Columbia. */
export const STATES: ReadonlyArray<{ value: string; label: string }> = (
  "AL Alabama,AK Alaska,AZ Arizona,AR Arkansas,CA California,CO Colorado,CT Connecticut,DE Delaware,DC District of Columbia,FL Florida,GA Georgia,HI Hawaii,ID Idaho,IL Illinois,IN Indiana,IA Iowa,KS Kansas," +
  "KY Kentucky,LA Louisiana,ME Maine,MD Maryland,MA Massachusetts,MI Michigan,MN Minnesota,MS Mississippi,MO Missouri,MT Montana,NE Nebraska,NV Nevada,NH New Hampshire,NJ New Jersey,NM New Mexico,NY New York," +
  "NC North Carolina,ND North Dakota,OH Ohio,OK Oklahoma,OR Oregon,PA Pennsylvania,RI Rhode Island,SC South Carolina,SD South Dakota,TN Tennessee,TX Texas,UT Utah,VT Vermont,VA Virginia,WA Washington,WV West Virginia,WI Wisconsin,WY Wyoming"
)
  .split(",")
  .map((s) => ({ value: s.slice(0, 2), label: s.slice(3) }));

function PersonCard({ id }: { id: PersonId }) {
  const form = useForm();
  const person = form.doc.people[id];
  if (person === undefined) return null;
  const at = `people.${id}`;
  const life = person.longevity;
  const setMode = (mode: Longevity["mode"]) => {
    if (mode === life.mode) return;
    form.set(`${at}.longevity`, mode === "fixed" ? { mode, age: 95 } : { mode, sex: "female", adjustYears: 0, maxAge: 110 });
  };
  return (
    <Card
      title={id === "p1" ? "First person" : "Second person"}
      actions={
        id === "p2" && !form.readOnly ? (
          <button
            type="button"
            className="link danger small"
            onClick={() => {
              if (window.confirm(`Remove ${person.name} from the plan? Their income, Social Security and Roth conversions are removed too.`)) form.update(removeSecondPerson);
            }}
          >
            Remove
          </button>
        ) : undefined
      }
    >
      <IssueAnchor path={at}>
        <div className="ret-fields">
          <TextField path={`${at}.name`} label="Name" max={40} message="Enter a name" />
          <SelectField path={`${at}.birthMonth`} label="Birth month" options={MONTHS} onSelect={(m) => form.set(`${at}.birthMonth`, Number(m))} />
          <InputField path={`${at}.birthYear`} label="Birth year" className="ret-short" inputMode="numeric" parse={parseWhole(1900, form.startYear, "a year")} format={String} />
          <WholeField path={`${at}.retirementAge`} label="Retire at age" min={18} max={90} what="an age" />
          <MonthField path={`${at}.retirementMonth`} label="Or in an exact month" optional absent="By age" hint="Optional. It wins over the age." />
        </div>
      </IssueAnchor>
      <IssueAnchor path={`${at}.longevity`}>
        <div className="ret-fields">
          <SelectField<Longevity["mode"]>
            path={`${at}.longevity.mode`}
            label="Life expectancy"
            options={[
              { value: "fixed", label: "Plan to a fixed age" },
              { value: "mortality", label: "Draw from a mortality table" },
            ]}
            onSelect={setMode}
          />
          {life.mode === "fixed" ? (
            <WholeField path={`${at}.longevity.age`} label="Plan to age" min={50} max={119} what="an age" hint="The plan pays for every year up to and including this age." />
          ) : (
            <>
              <SelectField
                path={`${at}.longevity.sex`}
                label="Sex in the table"
                options={[
                  { value: "female", label: "Female" },
                  { value: "male", label: "Male" },
                ]}
              />
              <InputField
                path={`${at}.longevity.adjustYears`}
                label="Years healthier than average"
                className="ret-short"
                parse={(raw) => {
                  const s = raw.trim().replace("−", "-");
                  return /^[+-]?\d{1,2}$/.test(s) && Math.abs(Number(s)) <= 10 ? { ok: true, value: Number(s) + 0 } : { ok: false, message: "Enter a whole number from -10 to 10" };
                }}
                format={String}
                hint="Negative for less healthy."
              />
              <WholeField path={`${at}.longevity.maxAge`} label="Oldest age" min={90} max={119} what="an age" />
            </>
          )}
        </div>
        {life.mode === "mortality" && (
          <p className="muted small">The mortality table is unisex (IRS Table 2010CM), so the sex chosen here changes nothing yet. It is kept for when a table by sex is installed.</p>
        )}
      </IssueAnchor>
    </Card>
  );
}

/** Step 1 (inputs §5): who is in the plan, when they retire and how long it must last. */
export function PeopleStep() {
  const form = useForm();
  return (
    <>
      <IssueAnchor path="people" />
      <PersonCard id="p1" />
      {form.doc.people.p2 !== undefined ? (
        <PersonCard id="p2" />
      ) : form.readOnly ? null : (
        <p>
          <button type="button" className="secondary" onClick={() => form.update(addSecondPerson)}>
            Add a second person
          </button>
        </p>
      )}
      <Card title="Household">
        <div className="ret-fields">
          <SelectField path="state" label="State" options={STATES} hint={stateHint(form.doc.state, STATES.find((s) => s.value === form.doc.state)?.label ?? form.doc.state)} />
          <WholeField path="otherHouseholdMembers" label="Other people on your tax return" min={0} max={10} hint="Children or other dependents. They raise the income at which marketplace help ends." />
        </div>
        <p className="muted small">
          {form.doc.people.p2 === undefined ? "One person files a single return." : "Two people file a joint return; after a first death the survivor files a single one from the following year."}
        </p>
      </Card>
    </>
  );
}
