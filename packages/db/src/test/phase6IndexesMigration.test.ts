import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb, TEST_DATABASE_URL, type TestDb } from "./db.js";

/** Migration 0016_phase6_indexes: the foreign keys a deletion follows have an index (docs/design/phase-6/polish.md §5.2). */
describe.skipIf(!TEST_DATABASE_URL)("migration 0016_phase6_indexes", () => {
  let t: TestDb;
  beforeAll(async () => {
    t = await createTestDb();
  });
  afterAll(async () => {
    await t?.cleanup();
  });

  it("indexes the splits by transaction and by category, and the tag links by tag", async () => {
    const rows = await t.db.execute<{ indexname: string; indexdef: string }>(
      sql`select indexname, indexdef from pg_indexes where indexname in ('split_transaction_idx', 'split_category_idx', 'transaction_tag_tag_idx')`,
    );
    const columns = Object.fromEntries([...rows].map((r) => [r.indexname, r.indexdef.replace(/^.* ON public\./, "")]));
    expect(columns).toEqual({
      split_transaction_idx: "split USING btree (transaction_id)",
      split_category_idx: "split USING btree (category_id)",
      transaction_tag_tag_idx: "transaction_tag USING btree (tag_id)",
    });
  });
});
