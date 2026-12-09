-- 0147: import history, and undo for imports that can be taken back cleanly.
-- Every import run is written down (what, from which file, how many, who, when). An import of customers, suppliers or items can be undone while none of
-- the records it created has been used anywhere (found from the database's own foreign keys, so a future table that points at them is counted too).
-- Customers and suppliers that were never used are removed; items are never deleted (a rule since 0011), so they are archived instead.
-- Opening balances are undone by a reversal entry. Everything else was posted to the books and is corrected the usual way (credit note, reversal).

CREATE TABLE import_runs (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  uuid NOT NULL REFERENCES companies(id),
  kind        text NOT NULL CHECK (length(kind) BETWEEN 1 AND 40),
  file_name   text CHECK (length(file_name) <= 200),
  imported    integer NOT NULL CHECK (imported >= 0),
  skipped     integer NOT NULL CHECK (skipped >= 0),
  entry_id    uuid REFERENCES journal_entries(id),
  created_by  uuid REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX import_runs_company ON import_runs (company_id, created_at DESC);
CREATE TABLE import_run_items (
  run_id      uuid NOT NULL REFERENCES import_runs(id),
  table_name  text NOT NULL CHECK (table_name IN ('contacts', 'items')),
  row_id      uuid NOT NULL,
  PRIMARY KEY (run_id, table_name, row_id)
);
CREATE TABLE import_run_undos (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id        uuid NOT NULL REFERENCES companies(id),
  run_id            uuid NOT NULL UNIQUE REFERENCES import_runs(id),
  reason            text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 300),
  removed           integer NOT NULL DEFAULT 0,
  reversal_entry_id uuid REFERENCES journal_entries(id),
  undone_by         uuid REFERENCES users(id),
  undone_at         timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE import_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE import_run_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE import_run_undos ENABLE ROW LEVEL SECURITY;
CREATE POLICY import_runs_read ON import_runs FOR SELECT USING (company_id = ANY (app_company_ids()));
CREATE POLICY import_run_items_read ON import_run_items FOR SELECT USING (EXISTS (SELECT 1 FROM import_runs r WHERE r.id = run_id AND r.company_id = ANY (app_company_ids())));
CREATE POLICY import_run_undos_read ON import_run_undos FOR SELECT USING (company_id = ANY (app_company_ids()));
CREATE TRIGGER import_runs_audit AFTER INSERT OR UPDATE OR DELETE ON import_runs FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER import_run_undos_audit AFTER INSERT OR UPDATE OR DELETE ON import_run_undos FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER import_runs_no_change BEFORE UPDATE OR DELETE ON import_runs FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER import_run_items_no_change BEFORE UPDATE OR DELETE ON import_run_items FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER import_run_undos_no_change BEFORE UPDATE OR DELETE ON import_run_undos FOR EACH ROW EXECUTE FUNCTION forbid_change();
GRANT SELECT ON import_runs, import_run_items, import_run_undos TO nusuh_app;

-- Whether anything in the database points at this row (any foreign key, any table).
CREATE FUNCTION row_is_referenced(p_table regclass, p_id uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE c record; hit boolean;
BEGIN
  FOR c IN SELECT k.conrelid::regclass AS tbl, a.attname AS col FROM pg_constraint k
           JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = k.conkey[1]
           WHERE k.contype = 'f' AND k.confrelid = p_table AND array_length(k.conkey, 1) = 1 LOOP
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %s WHERE %I = $1)', c.tbl, c.col) INTO hit USING p_id;
    IF hit THEN RETURN true; END IF;
  END LOOP;
  RETURN false;
END $$;

CREATE FUNCTION record_import_run(p_company uuid, p_kind text, p_file text, p_imported integer, p_skipped integer, p_entry uuid, p_table text, p_ids uuid[]) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE rid uuid;
BEGIN
  IF NOT (p_company = ANY (app_company_ids())) THEN RAISE EXCEPTION 'Company not found.'; END IF;
  INSERT INTO import_runs (company_id, kind, file_name, imported, skipped, entry_id, created_by)
    VALUES (p_company, p_kind, nullif(left(btrim(coalesce(p_file, '')), 200), ''), p_imported, p_skipped, p_entry, app_user_id()) RETURNING id INTO rid;
  IF p_table IS NOT NULL AND p_ids IS NOT NULL THEN
    INSERT INTO import_run_items (run_id, table_name, row_id) SELECT rid, p_table, x FROM unnest(p_ids) x;
  END IF;
  RETURN rid;
END $$;

CREATE FUNCTION undo_import_run(p_run uuid, p_reason text, p_date date) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE r import_runs%ROWTYPE; rev uuid; n integer := 0; used integer; tbl text; uid uuid;
BEGIN
  SELECT * INTO r FROM import_runs WHERE id = p_run;
  IF NOT FOUND OR NOT (r.company_id = ANY (app_company_ids())) THEN RAISE EXCEPTION 'Import not found.'; END IF;
  IF NOT app_has_role(r.company_id, posting_roles()) THEN RAISE EXCEPTION 'You cannot undo an import in this company.' USING ERRCODE = '42501'; END IF;
  IF btrim(coalesce(p_reason, '')) = '' THEN RAISE EXCEPTION 'Say why the import is undone.'; END IF;
  IF EXISTS (SELECT 1 FROM import_run_undos WHERE run_id = p_run) THEN RAISE EXCEPTION 'This import was already undone.'; END IF;
  IF r.kind = 'opening' AND r.entry_id IS NOT NULL THEN
    rev := reverse_entry(r.entry_id, p_date, 'Import undone: ' || btrim(p_reason));
  ELSIF r.kind IN ('customers', 'suppliers', 'items') THEN
    tbl := CASE WHEN r.kind = 'items' THEN 'items' ELSE 'contacts' END;
    SELECT count(*) INTO used FROM import_run_items i WHERE i.run_id = p_run AND row_is_referenced(tbl::regclass, i.row_id);
    IF used > 0 THEN RAISE EXCEPTION '% of the records from this import are already used in invoices, bills, payments or stock, so it cannot be undone. Archive them one by one instead.', used; END IF;
    FOR uid IN SELECT row_id FROM import_run_items WHERE run_id = p_run LOOP
      IF tbl = 'items' THEN UPDATE items SET status = 'archived' WHERE id = uid AND company_id = r.company_id; ELSE DELETE FROM contacts WHERE id = uid AND company_id = r.company_id; END IF;
      n := n + 1;
    END LOOP;
  ELSE
    RAISE EXCEPTION 'This import was posted to the books. Correct it with a credit note or a reversal entry.';
  END IF;
  INSERT INTO import_run_undos (company_id, run_id, reason, removed, reversal_entry_id, undone_by) VALUES (r.company_id, p_run, btrim(p_reason), n, rev, app_user_id()) RETURNING id INTO uid;
  RETURN uid;
END $$;
GRANT EXECUTE ON FUNCTION record_import_run(uuid, text, text, integer, integer, uuid, text, uuid[]), undo_import_run(uuid, text, date) TO nusuh_app;
REVOKE ALL ON FUNCTION row_is_referenced(regclass, uuid) FROM PUBLIC;
