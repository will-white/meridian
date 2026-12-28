CREATE TABLE "import_change" (
	"import_log_id" uuid NOT NULL,
	"table_name" text NOT NULL,
	"row_key" text NOT NULL,
	"seq" bigserial NOT NULL,
	"before" jsonb,
	"after" jsonb,
	CONSTRAINT "import_change_pk" PRIMARY KEY("import_log_id","table_name","row_key")
);
--> statement-breakpoint
ALTER TABLE "import_change" ADD CONSTRAINT "import_change_import_log_id_import_log_id_fk" FOREIGN KEY ("import_log_id") REFERENCES "public"."import_log"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "import_change_row_idx" ON "import_change" USING btree ("table_name","row_key");--> statement-breakpoint
-- Import undo (docs/improvements.md, import lane): what `import_change` is filled by. Regenerating
-- this migration: everything from here on is written by hand; append it to the generated part.
-- A row with every column as text (the money and share columns lose nothing, times are in UTC).
CREATE FUNCTION "import_image"("doc" jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  SELECT coalesce(jsonb_object_agg(e.key, e.value), '{}'::jsonb) FROM jsonb_each_text(doc) AS e
$$;--> statement-breakpoint
CREATE FUNCTION "import_journal"() RETURNS trigger LANGUAGE plpgsql SET timezone = 'UTC' AS $$
DECLARE
  was jsonb;
  now_is jsonb;
  doc jsonb;
  row_id text;
  -- Few rows, and an undo asks whether they were edited since: their first state is kept too.
  master boolean := TG_TABLE_NAME IN ('payee', 'tag', 'security', 'security_alias');
BEGIN
  IF TG_OP <> 'INSERT' THEN was := to_jsonb(OLD); END IF;
  IF TG_OP <> 'DELETE' THEN now_is := to_jsonb(NEW); END IF;
  IF TG_OP = 'UPDATE' AND was - 'updated_at' = now_is - 'updated_at' THEN RETURN NULL; END IF;
  doc := coalesce(now_is, was);
  row_id := CASE TG_TABLE_NAME
    WHEN 'transaction_tag' THEN (doc ->> 'transaction_id') || ':' || (doc ->> 'tag_id')
    WHEN 'transfer_dismissal' THEN (doc ->> 'first_id') || ':' || (doc ->> 'second_id')
    ELSE doc ->> 'id' END;
  INSERT INTO import_change AS c (import_log_id, table_name, row_key, before, after)
  VALUES (
    current_setting('meridian.import_log_id')::uuid, TG_TABLE_NAME, row_id,
    CASE WHEN was IS NOT NULL THEN import_image(was) END,
    CASE WHEN now_is IS NULL THEN NULL WHEN was IS NULL AND NOT master THEN '{}'::jsonb ELSE import_image(now_is) END
  )
  ON CONFLICT (import_log_id, table_name, row_key) DO UPDATE
    SET after = CASE WHEN c.before IS NULL AND NOT master AND excluded.after IS NOT NULL THEN '{}'::jsonb ELSE excluded.after END;
  RETURN NULL;
END
$$;--> statement-breakpoint
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['transaction', 'split', 'transaction_tag', 'transaction_alias', 'transfer_dismissal', 'payee', 'tag', 'security', 'security_alias', 'investment_txn', 'lot_pick'] LOOP
    EXECUTE format('CREATE TRIGGER import_journal AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW WHEN (coalesce(current_setting(''meridian.import_log_id'', true), '''') <> '''') EXECUTE FUNCTION import_journal()', t);
  END LOOP;
  -- Lots are rebuilt from the trades; only the ids of the ones that go matter, to the picks and the lots that name them.
  CREATE TRIGGER import_journal AFTER DELETE ON lot FOR EACH ROW WHEN (coalesce(current_setting('meridian.import_log_id', true), '') <> '') EXECUTE FUNCTION import_journal();
END
$$;
