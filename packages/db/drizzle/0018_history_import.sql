-- The history of another budgeting app (docs/improvements.md, import lane, 3) may create accounts,
-- categories and groups. The import journal keeps what it creates, so an undo removes it again.
-- Written by hand: regenerating this migration, put everything below back.
CREATE OR REPLACE FUNCTION "import_journal"() RETURNS trigger LANGUAGE plpgsql SET timezone = 'UTC' AS $$
DECLARE
  was jsonb;
  now_is jsonb;
  doc jsonb;
  row_id text;
  -- Few rows, and an undo asks whether they were edited since: their first state is kept too.
  master boolean := TG_TABLE_NAME IN ('payee', 'tag', 'security', 'security_alias', 'category', 'category_group', 'account');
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
  FOREACH t IN ARRAY ARRAY['category', 'category_group', 'account'] LOOP
    EXECUTE format('CREATE TRIGGER import_journal AFTER INSERT ON %I FOR EACH ROW WHEN (coalesce(current_setting(''meridian.import_log_id'', true), '''') <> '''') EXECUTE FUNCTION import_journal()', t);
  END LOOP;
END
$$;
