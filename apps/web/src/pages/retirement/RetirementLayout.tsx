import { useState } from "react";
import { Link, Outlet, useLocation } from "react-router";
import { PLANNER_DISCLAIMER } from "@meridian/shared";
import { useRetirementProfile } from "../../components/retirement/queries.js";
import { activeNav, chargesUpdateNotice, RETIREMENT_NAV } from "../../lib/retirementStates.js";
import { useLocalToday } from "../../lib/useLocalToday.js";
import "../investments/InvestmentsLayout.css";
import "../../components/retirement/retirement.css";

const NOTICE_SEEN = "meridian:retirement:charges-notice";

function noticeSeen(): boolean {
  try {
    return localStorage.getItem(NOTICE_SEEN) === "1";
  } catch {
    return false;
  }
}

/** On the first page after the update, until it is put away or the profile is saved: saved plans now count more than federal tax. */
function UpdateNotice() {
  const profile = useRetirementProfile(useLocalToday());
  const [seen, setSeen] = useState(noticeSeen);
  const text = chargesUpdateNotice(profile.data);
  if (text === null || seen) return null;
  return (
    <div className="notice row wrap" role="status">
      <span>{text}</span>
      <button
        type="button"
        className="secondary"
        onClick={() => {
          setSeen(true);
          try {
            localStorage.setItem(NOTICE_SEEN, "1");
          } catch {
            // Without storage the notice comes back with the next visit.
          }
        }}
      >
        Got it
      </button>
    </div>
  );
}

/** The Retirement shell (strategies-outputs-web §5.1): the title, the sub-nav, the page and the planner's disclaimer. */
export function RetirementLayout() {
  const active = activeNav(useLocation().pathname);
  return (
    <>
      <div className="row space wrap inv-shell-head">
        <h1>Retirement</h1>
        <nav className="inv-subnav" aria-label="Retirement pages">
          {RETIREMENT_NAV.map((n) => (
            <Link key={n.to} to={n.to} className={n.to === active ? "active" : ""} aria-current={n.to === active ? "page" : undefined}>
              {n.label}
            </Link>
          ))}
        </nav>
      </div>
      <UpdateNotice />
      <Outlet />
      <p className="muted small ret-disclaimer">{PLANNER_DISCLAIMER}</p>
    </>
  );
}
