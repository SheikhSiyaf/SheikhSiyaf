-- 0109 Go-live checklist: the items no screen can prove (get the old reports, invite users, agree the bank, check the opening VAT, the client's
-- review) are ticked by a person. One row per company and item; unticking sets done to false (nothing is deleted, every change is in the audit log).
CREATE TABLE go_live_ticks (
  company_id uuid NOT NULL REFERENCES companies(id),
  key        text NOT NULL CHECK (key IN ('old_reports', 'users', 'bank', 'items', 'vat_opening', 'client_check')),
  done       boolean NOT NULL,
  done_by    uuid REFERENCES users(id),
  done_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, key)
);
ALTER TABLE go_live_ticks ENABLE ROW LEVEL SECURITY;
CREATE POLICY go_live_ticks_read ON go_live_ticks FOR SELECT USING (company_id = ANY (app_company_ids()));
CREATE TRIGGER go_live_ticks_audit AFTER INSERT OR UPDATE OR DELETE ON go_live_ticks FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER go_live_ticks_no_delete BEFORE DELETE ON go_live_ticks FOR EACH ROW EXECUTE FUNCTION forbid_change();
GRANT SELECT ON go_live_ticks TO nusuh_app;

-- Tick or untick one item. Whoever may post may tick; the migration must have started.
CREATE FUNCTION go_live_tick(p_company uuid, p_key text, p_done boolean) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT app_has_role(p_company, posting_roles()) THEN RAISE EXCEPTION 'You cannot change the checklist for this company.'; END IF;
  IF NOT EXISTS (SELECT 1 FROM go_live WHERE company_id = p_company) THEN RAISE EXCEPTION 'Start the migration first.'; END IF;
  IF p_key NOT IN ('old_reports', 'users', 'bank', 'items', 'vat_opening', 'client_check') THEN RAISE EXCEPTION 'This item is proved by the books and cannot be ticked.'; END IF;
  INSERT INTO go_live_ticks (company_id, key, done, done_by) VALUES (p_company, p_key, p_done, app_user_id())
    ON CONFLICT (company_id, key) DO UPDATE SET done = p_done, done_by = app_user_id(), done_at = now();
END $$;
GRANT EXECUTE ON FUNCTION go_live_tick(uuid, text, boolean) TO nusuh_app;
