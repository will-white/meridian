import type { ReactNode } from "react";

export function ErrorText({ error }: { error: unknown }) {
  if (!error) return null;
  const message = error instanceof Error ? error.message : String(error);
  return <p className="error">{message}</p>;
}

export function Badge({ children, tone = "neutral" }: { children: ReactNode; tone?: "neutral" | "ok" | "warn" | "bad" | "info" }) {
  return <span className={`badge badge-${tone}`}>{children}</span>;
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="muted empty">{children}</p>;
}

export function Card({ title, children, actions }: { title?: string; children: ReactNode; actions?: ReactNode }) {
  return (
    <section className="card">
      {(title || actions) && (
        <header className="card-head">
          {title && <h2>{title}</h2>}
          {actions && <div className="card-actions">{actions}</div>}
        </header>
      )}
      {children}
    </section>
  );
}

/**
 * The errors of the queries a page or panel is drawn from, each message once: when the server is
 * down they all fail the same way (audit b8-web-layout-13). List every query here whose data the
 * page shows, also the ones that only fill a select or name a row: a list that did not load must
 * not look like an empty one.
 */
export function LoadErrors({ of }: { of: ReadonlyArray<{ error: unknown }> }) {
  const messages = new Set(of.filter((q) => q.error).map((q) => (q.error instanceof Error ? q.error.message : String(q.error))));
  return (
    <>
      {[...messages].map((message) => (
        <p key={message} className="error">
          {message}
        </p>
      ))}
    </>
  );
}

/**
 * The option of a select's current value when the list of options lacks it: the list has not
 * loaded (or could not be), or no longer has it. Without it the browser shows the first option,
 * which says something else ("All accounts", "none").
 */
export function CurrentOption({ value, options, label }: { value: string; options: ReadonlyArray<{ id: string }>; label: string }) {
  if (value === "" || options.some((o) => o.id === value)) return null;
  return <option value={value}>{label}</option>;
}
