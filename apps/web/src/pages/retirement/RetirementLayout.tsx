import { Link, Outlet, useLocation } from "react-router";
import { PLANNER_DISCLAIMER } from "@meridian/shared";
import { activeNav, RETIREMENT_NAV } from "../../lib/retirementStates.js";
import "../investments/InvestmentsLayout.css";
import "../../components/retirement/retirement.css";

/** The sub-pages that exist; Results, Scenarios and History join when they are built. */
export const RETIREMENT_PAGES: readonly string[] = ["/retirement/profile", "/retirement/rules"];

/** The Retirement shell (strategies-outputs-web §5.1): the title, the sub-nav, the page and the planner's disclaimer. */
export function RetirementLayout() {
  const active = activeNav(useLocation().pathname);
  return (
    <>
      <div className="row space wrap inv-shell-head">
        <h1>Retirement</h1>
        <nav className="inv-subnav" aria-label="Retirement pages">
          {RETIREMENT_NAV.filter((n) => RETIREMENT_PAGES.includes(n.to)).map((n) => (
            <Link key={n.to} to={n.to} className={n.to === active ? "active" : ""} aria-current={n.to === active ? "page" : undefined}>
              {n.label}
            </Link>
          ))}
        </nav>
      </div>
      <Outlet />
      <p className="muted small ret-disclaimer">{PLANNER_DISCLAIMER}</p>
    </>
  );
}
