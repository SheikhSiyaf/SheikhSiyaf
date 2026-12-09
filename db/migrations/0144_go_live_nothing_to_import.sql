-- 0144 Go-live: "nothing to import". A company with no customers, no opening balances or no unpaid invoices and bills must be able to say so
-- and move ahead instead of waiting for an import that has nothing to bring in. The person records "no data" on the import step (a tick, kept and
-- audited like the others); the books still prove everything they can, and the Migration Report still checks that the figures agree.
ALTER TABLE go_live_ticks DROP CONSTRAINT go_live_ticks_key_check;
ALTER TABLE go_live_ticks ADD CONSTRAINT go_live_ticks_key_check
  CHECK (key IN ('old_reports', 'users', 'bank', 'items', 'vat_opening', 'client_check', 'no_contacts', 'no_opening', 'no_open_documents'));

CREATE OR REPLACE FUNCTION go_live_tick(p_company uuid, p_key text, p_done boolean) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT app_has_role(p_company, posting_roles()) THEN RAISE EXCEPTION 'You cannot change the checklist for this company.'; END IF;
  IF NOT EXISTS (SELECT 1 FROM go_live WHERE company_id = p_company) THEN RAISE EXCEPTION 'Start the migration first.'; END IF;
  IF p_key NOT IN ('old_reports', 'users', 'bank', 'items', 'vat_opening', 'client_check', 'no_contacts', 'no_opening', 'no_open_documents') THEN
    RAISE EXCEPTION 'This item is proved by the books and cannot be ticked.';
  END IF;
  INSERT INTO go_live_ticks (company_id, key, done, done_by) VALUES (p_company, p_key, p_done, app_user_id())
    ON CONFLICT (company_id, key) DO UPDATE SET done = p_done, done_by = app_user_id(), done_at = now();
END $$;
GRANT EXECUTE ON FUNCTION go_live_tick(uuid, text, boolean) TO nusuh_app;
