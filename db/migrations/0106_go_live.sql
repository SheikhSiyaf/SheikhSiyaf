-- 0106 Migration and go-live. A company moves from its old books in steps (the import tools already exist), proves the opening figures with
-- a Migration Report, and goes live when a second person signs off. Going live locks every period before the go-live date.
--   go_live: one row per company that has started. status: migrating -> submitted -> live. A submitted migration can be sent back.
--   go_live_date is the first day of a month: everything before it is the old books (locked), that day and later is posted in Nusuh Books.
--   report: the Migration Report as it stood when submitted and when signed off (what the reviewer saw).
-- Rows change only through the functions below, which check the role and the order of the steps.
CREATE TABLE go_live (
  company_id    uuid PRIMARY KEY REFERENCES companies(id),
  status        text NOT NULL DEFAULT 'migrating' CHECK (status IN ('migrating', 'submitted', 'live')),
  go_live_date  date NOT NULL CHECK (go_live_date = date_trunc('month', go_live_date)::date),
  target_date   date,
  started_by    uuid REFERENCES users(id),
  started_at    timestamptz NOT NULL DEFAULT now(),
  submitted_by  uuid REFERENCES users(id),
  submitted_at  timestamptz,
  report        jsonb,
  returned_note text,
  signed_by     uuid REFERENCES users(id),
  signed_at     timestamptz
);

ALTER TABLE go_live ENABLE ROW LEVEL SECURITY;
CREATE POLICY go_live_read ON go_live FOR SELECT USING (company_id = ANY (app_company_ids()));
CREATE TRIGGER go_live_audit AFTER INSERT OR UPDATE OR DELETE ON go_live FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER go_live_no_delete BEFORE DELETE ON go_live FOR EACH ROW EXECUTE FUNCTION forbid_change();
GRANT SELECT ON go_live TO nusuh_app;

-- Start (or change the dates of) a migration. Staff who can post may do it; not once the company is live.
CREATE FUNCTION go_live_start(p_company uuid, p_date date, p_target date) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE r go_live;
BEGIN
  IF NOT app_has_role(p_company, posting_roles()) THEN RAISE EXCEPTION 'You cannot start the migration for this company.'; END IF;
  SELECT * INTO r FROM go_live WHERE company_id = p_company FOR UPDATE;
  IF r.status = 'live' THEN RAISE EXCEPTION 'This company is already live.'; END IF;
  IF r.status = 'submitted' THEN RAISE EXCEPTION 'The migration is waiting for sign-off. Send it back first.'; END IF;
  INSERT INTO go_live (company_id, go_live_date, target_date, started_by) VALUES (p_company, p_date, p_target, app_user_id())
    ON CONFLICT (company_id) DO UPDATE SET go_live_date = p_date, target_date = p_target;
END $$;

-- Send the migration for sign-off with the Migration Report as it stands.
CREATE FUNCTION go_live_submit(p_company uuid, p_report jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE r go_live;
BEGIN
  IF NOT app_has_role(p_company, posting_roles()) THEN RAISE EXCEPTION 'You cannot submit the migration for this company.'; END IF;
  SELECT * INTO r FROM go_live WHERE company_id = p_company FOR UPDATE;
  IF r.company_id IS NULL OR r.status <> 'migrating' THEN RAISE EXCEPTION 'The migration is not in progress.'; END IF;
  UPDATE go_live SET status = 'submitted', submitted_by = app_user_id(), submitted_at = now(), report = p_report, returned_note = NULL WHERE company_id = p_company;
END $$;

-- The reviewer sends it back with a reason.
CREATE FUNCTION go_live_return(p_company uuid, p_note text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE r go_live;
BEGIN
  IF NOT app_has_role(p_company, signoff_roles()) THEN RAISE EXCEPTION 'Only a partner or reviewer can send the migration back.'; END IF;
  SELECT * INTO r FROM go_live WHERE company_id = p_company FOR UPDATE;
  IF r.status <> 'submitted' THEN RAISE EXCEPTION 'The migration is not waiting for sign-off.'; END IF;
  IF nullif(trim(p_note), '') IS NULL THEN RAISE EXCEPTION 'Say what needs to be fixed.'; END IF;
  UPDATE go_live SET status = 'migrating', returned_note = trim(p_note) WHERE company_id = p_company;
END $$;

-- Sign off: someone other than the person who submitted. The company goes live and every period before the go-live date is locked
-- (existing periods are locked, the gaps get a locked period). The go-live day itself stays open.
CREATE FUNCTION go_live_approve(p_company uuid, p_report jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE r go_live; cursor_date date; p record; first_entry date;
BEGIN
  IF NOT app_has_role(p_company, signoff_roles()) THEN RAISE EXCEPTION 'Only a partner or reviewer can sign off the migration.'; END IF;
  SELECT * INTO r FROM go_live WHERE company_id = p_company FOR UPDATE;
  IF r.status <> 'submitted' THEN RAISE EXCEPTION 'The migration is not waiting for sign-off.'; END IF;
  IF r.submitted_by = app_user_id() THEN RAISE EXCEPTION 'Someone else must sign off: not the person who submitted it.'; END IF;
  SELECT least(min(entry_date), date '2000-01-01') INTO first_entry FROM journal_entries WHERE company_id = p_company;
  cursor_date := first_entry;
  UPDATE periods SET locked_at = now() WHERE company_id = p_company AND locked_at IS NULL AND start_date < r.go_live_date AND end_date < r.go_live_date;
  IF EXISTS (SELECT 1 FROM periods WHERE company_id = p_company AND start_date < r.go_live_date AND end_date >= r.go_live_date) THEN
    RAISE EXCEPTION 'A period crosses the go-live date. Choose a go-live date at the start of a period.';
  END IF;
  FOR p IN SELECT start_date, end_date FROM periods WHERE company_id = p_company AND start_date < r.go_live_date ORDER BY start_date LOOP
    IF p.start_date > cursor_date THEN
      INSERT INTO periods (company_id, start_date, end_date, locked_at) VALUES (p_company, cursor_date, p.start_date - 1, now());
    END IF;
    cursor_date := p.end_date + 1;
  END LOOP;
  IF cursor_date < r.go_live_date THEN
    INSERT INTO periods (company_id, start_date, end_date, locked_at) VALUES (p_company, cursor_date, r.go_live_date - 1, now());
  END IF;
  UPDATE go_live SET status = 'live', signed_by = app_user_id(), signed_at = now(), report = p_report WHERE company_id = p_company;
END $$;

REVOKE ALL ON FUNCTION go_live_start(uuid, date, date), go_live_submit(uuid, jsonb), go_live_return(uuid, text), go_live_approve(uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION go_live_start(uuid, date, date), go_live_submit(uuid, jsonb), go_live_return(uuid, text), go_live_approve(uuid, jsonb) TO nusuh_app;
