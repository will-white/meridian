import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BackupStatusView } from "@meridian/shared";
import { SyncCard } from "../components/dashboard/SyncCard.js";
import { BackupsCard } from "../components/settings/BackupsCard.js";
import { backupLine, type ConfiguredBackups } from "./backups.js";

const NOW = Date.UTC(2026, 9, 9, 12);
const ago = (hours: number) => new Date(NOW - hours * 3_600_000).toISOString();
const GOOD: ConfiguredBackups = {
  configured: true,
  state: "ok",
  lastBackup: { at: ago(10), text: "meridian-20261009T020000Z.sql.gz.enc" },
  lastFailure: null,
  offsite: "off",
  restoreCheck: { at: ago(120), ok: true, text: "meridian-x (17 migrations)." },
  lastRestoreOk: ago(120),
  problems: [],
};
const FAILED: ConfiguredBackups = {
  ...GOOD,
  state: "failed",
  restoreCheck: { at: ago(24), ok: false, text: "it does not read back" },
  lastRestoreOk: ago(35 * 24),
  problems: ["The last restore check failed: it does not read back"],
};

beforeEach(() => void vi.useFakeTimers({ now: NOW }));
afterEach(() => void vi.useRealTimers());

const render = (ui: React.ReactElement, view: BackupStatusView) => {
  const qc = new QueryClient();
  qc.setQueryData(["system", "backups"], view);
  const html = renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <MemoryRouter>{ui}</MemoryRouter>
    </QueryClientProvider>,
  );
  return html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").replaceAll("&#x27;", "'");
};

describe("the backups in the app (Phase 6 I3)", () => {
  it("Settings: a healthy server, and the note that no copy leaves it", () => {
    const t = render(<BackupsCard />, GOOD);
    expect(t).toContain("Working");
    expect(t).toContain("Last backup 10 h ago");
    expect(t).toContain("no copy leaves this server");
    expect(t).toContain("Restore check passed 5 d ago");
  });

  it("Settings: a failed check says when one last worked", () => {
    const t = render(<BackupsCard />, FAILED);
    expect(t).toContain("The last restore check failed: it does not read back");
    expect(t).toContain("failed 24 h ago; last passed 35 d ago");
  });

  it("Settings: without a backup container it says so", () => {
    expect(render(<BackupsCard />, { configured: false })).toContain("runs without its backup container");
  });

  it("the dashboard's sync card has a line only when the state is not ok", () => {
    const card = <SyncCard sync={{ lastSyncAt: null, attention: [] }} />;
    expect(render(card, GOOD)).not.toContain("Backups");
    expect(render(card, { configured: false })).not.toContain("Backups");
    expect(render(card, FAILED)).toContain("Backups failed");
    expect(render(card, { ...GOOD, state: "overdue" })).toContain("Backups overdue");
    expect(render(card, { ...GOOD, state: "waiting" })).toContain("Backups waiting for the first");
    // The answer did not come: said, not taken for good news; while it loads, nothing.
    expect(backupLine(undefined, true)).toEqual({ text: "state not loaded", tone: "warn" });
    expect(backupLine(undefined, false)).toBeNull();
  });
});
