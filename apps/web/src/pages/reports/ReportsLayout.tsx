import { NavLink, Outlet, useSearchParams } from "react-router";
import { REPORT_LINKS } from "../../lib/navigation.js";
import { sharedSearch } from "../../lib/reports.js";
import "../investments/InvestmentsLayout.css";
import "./reports.css";

/** The Reports shell (docs/design/phase-6/polish.md §1.10): the title and five tabs, which take the period, accounts and tags along. */
export function ReportsLayout() {
  const [params] = useSearchParams();
  const search = sharedSearch(params);
  return (
    <>
      <div className="row space wrap inv-shell-head">
        <h1>Reports</h1>
        <nav className="inv-subnav" aria-label="Reports">
          {REPORT_LINKS.map(([to, label, end]) => (
            <NavLink key={to} to={`${to}${search}`} end={end} className={({ isActive }) => (isActive ? "active" : "")}>
              {label}
            </NavLink>
          ))}
        </nav>
      </div>
      <Outlet />
    </>
  );
}
