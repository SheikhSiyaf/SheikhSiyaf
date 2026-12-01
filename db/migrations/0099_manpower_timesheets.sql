-- 0099 Manpower rental, step M2: monthly timesheets, their approval, and the customer's no-login approval link.
-- One timesheet per assignment per month, with a row for each day worked or not worked. Status: draft, submitted, customer approved, approved,
-- locked, disputed. Days can be changed only while the timesheet is a draft or disputed. Every status change is written to an append-only trail
-- (and to the audit log). Nothing here posts to the books: the payroll and invoice outputs come in step M3.

CREATE TABLE manpower_timesheets (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      uuid NOT NULL REFERENCES companies(id),
  assignment_id   uuid NOT NULL REFERENCES manpower_assignments(id),
  month           date NOT NULL CHECK (month = date_trunc('month', month)::date),
  status          text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'submitted', 'customer_approved', 'internally_approved', 'locked', 'disputed')),
  submitted_at    timestamptz,
  approved_by     uuid REFERENCES users(id),
  approved_at     timestamptz,
  locked_at       timestamptz,
  created_by      uuid NOT NULL REFERENCES users(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (assignment_id, month),
  UNIQUE (company_id, id)
);

CREATE TABLE manpower_timesheet_days (
  timesheet_id  uuid NOT NULL REFERENCES manpower_timesheets(id),
  company_id    uuid NOT NULL REFERENCES companies(id),
  work_date     date NOT NULL,
  day_type      text NOT NULL CHECK (day_type IN ('regular', 'overtime', 'rest_day', 'holiday', 'sick', 'paid_leave', 'unpaid_leave', 'absent')),
  hours         numeric(5,2) NOT NULL CHECK (hours > 0 AND hours <= 24),
  reason        text,                       -- why a day above the legal maximum was worked
  PRIMARY KEY (timesheet_id, work_date)
);

-- Who did what and when, kept for good: append only. The customer's name is kept as the customer typed it (they have no login).
CREATE TABLE manpower_timesheet_events (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq           bigint GENERATED ALWAYS AS IDENTITY,   -- the exact order of the steps
  company_id    uuid NOT NULL REFERENCES companies(id),
  timesheet_id  uuid NOT NULL REFERENCES manpower_timesheets(id),
  at            timestamptz NOT NULL DEFAULT now(),
  actor_id      uuid REFERENCES users(id),
  actor_name    text NOT NULL CHECK (btrim(actor_name) <> ''),
  action        text NOT NULL,
  note          text
);
CREATE INDEX manpower_timesheet_events_ts ON manpower_timesheet_events (timesheet_id, seq);

-- The link the customer is sent: one per contract and month. Only a hash of the secret is stored. Valid for the number of days in the company's rules.
CREATE TABLE manpower_approval_links (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    uuid NOT NULL REFERENCES companies(id),
  contract_id   uuid NOT NULL REFERENCES manpower_contracts(id),
  month         date NOT NULL CHECK (month = date_trunc('month', month)::date),
  token_hash    text NOT NULL UNIQUE,
  expires_at    timestamptz NOT NULL,
  created_by    uuid NOT NULL REFERENCES users(id),
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- What the customer decided: approved or disputed, who they said they were, the days disputed, and (separately) an optional stamp picture.
CREATE TABLE manpower_customer_decisions (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id     uuid NOT NULL REFERENCES companies(id),
  timesheet_id   uuid NOT NULL REFERENCES manpower_timesheets(id),
  decision       text NOT NULL CHECK (decision IN ('approved', 'disputed')),
  signer_name    text NOT NULL CHECK (btrim(signer_name) <> '' AND length(signer_name) <= 80),
  decided_at     timestamptz NOT NULL DEFAULT now(),
  via_link_id    uuid REFERENCES manpower_approval_links(id),
  recorded_by    uuid REFERENCES users(id),          -- set when staff recorded a paper or phone approval for the customer
  note           text,
  disputed_days  date[] NOT NULL DEFAULT ARRAY[]::date[],
  has_stamp      boolean NOT NULL DEFAULT false,
  CHECK ((via_link_id IS NULL) <> (recorded_by IS NULL))
);
CREATE TABLE manpower_decision_stamps (       -- the picture itself, never copied into the audit log
  decision_id   uuid PRIMARY KEY REFERENCES manpower_customer_decisions(id),
  company_id    uuid NOT NULL REFERENCES companies(id),
  content_type  text NOT NULL CHECK (content_type IN ('image/png', 'image/jpeg')),
  bytes         bytea NOT NULL CHECK (octet_length(bytes) BETWEEN 1 AND 200000)
);

-- ---------------------------------------------------------------------------
-- Rules enforced by the database
-- ---------------------------------------------------------------------------
CREATE FUNCTION before_manpower_timesheet() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE a manpower_assignments; ok boolean;
BEGIN
  SELECT * INTO a FROM manpower_assignments WHERE id = NEW.assignment_id;
  IF a.company_id <> NEW.company_id THEN RAISE EXCEPTION 'The assignment belongs to another company.'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF a.start_date > (NEW.month + interval '1 month - 1 day')::date OR coalesce(a.end_date, 'infinity'::date) < NEW.month THEN
      RAISE EXCEPTION 'The assignment is not running in this month.';
    END IF;
    IF NEW.status <> 'draft' THEN RAISE EXCEPTION 'A timesheet starts as a draft.'; END IF;
    RETURN NEW;
  END IF;
  IF NEW.assignment_id <> OLD.assignment_id OR NEW.month <> OLD.month OR NEW.company_id <> OLD.company_id THEN RAISE EXCEPTION 'A timesheet keeps its worker and month.'; END IF;
  IF NEW.status <> OLD.status THEN
    ok := (OLD.status, NEW.status) IN (('draft', 'submitted'), ('submitted', 'customer_approved'), ('submitted', 'disputed'), ('submitted', 'draft'), ('submitted', 'internally_approved'),
      ('customer_approved', 'internally_approved'), ('customer_approved', 'disputed'), ('customer_approved', 'draft'), ('internally_approved', 'locked'), ('internally_approved', 'draft'),
      ('disputed', 'draft'), ('disputed', 'submitted'));
    IF NOT ok THEN RAISE EXCEPTION 'A % timesheet cannot become %.', replace(OLD.status, '_', ' '), replace(NEW.status, '_', ' '); END IF;
    IF NEW.status = 'submitted' AND NOT EXISTS (SELECT 1 FROM manpower_timesheet_days d WHERE d.timesheet_id = NEW.id) THEN RAISE EXCEPTION 'There are no hours to submit.'; END IF;
    IF NEW.status = 'submitted' THEN NEW.submitted_at := now(); END IF;
    IF NEW.status = 'locked' THEN NEW.locked_at := now(); END IF;
    IF NEW.status = 'internally_approved' THEN NEW.approved_at := now(); NEW.approved_by := coalesce(app_user_id(), NEW.approved_by); END IF;
    IF NEW.status = 'draft' THEN NEW.approved_at := NULL; NEW.approved_by := NULL; NEW.submitted_at := NULL; END IF;
  ELSIF OLD.status = 'locked' THEN RAISE EXCEPTION 'A locked timesheet does not change.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER manpower_timesheets_rules BEFORE INSERT OR UPDATE ON manpower_timesheets FOR EACH ROW EXECUTE FUNCTION before_manpower_timesheet();

CREATE FUNCTION before_manpower_day() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE t manpower_timesheets; a manpower_assignments; tid uuid; d date;
BEGIN
  tid := CASE WHEN TG_OP = 'DELETE' THEN OLD.timesheet_id ELSE NEW.timesheet_id END;
  SELECT * INTO t FROM manpower_timesheets WHERE id = tid;
  IF t.status NOT IN ('draft', 'disputed') THEN RAISE EXCEPTION 'The days of a % timesheet cannot be changed. Re-open it first.', replace(t.status, '_', ' '); END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  IF NEW.company_id <> t.company_id THEN RAISE EXCEPTION 'The timesheet belongs to another company.'; END IF;
  d := NEW.work_date;
  IF date_trunc('month', d)::date <> t.month THEN RAISE EXCEPTION 'The day is outside this timesheet''s month.'; END IF;
  SELECT * INTO a FROM manpower_assignments WHERE id = t.assignment_id;
  IF d < a.start_date OR d > coalesce(a.end_date, 'infinity'::date) THEN RAISE EXCEPTION 'The worker is not on this assignment on %.', d; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER manpower_timesheet_days_rules BEFORE INSERT OR UPDATE OR DELETE ON manpower_timesheet_days FOR EACH ROW EXECUTE FUNCTION before_manpower_day();

CREATE FUNCTION manpower_events_append_only() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN RAISE EXCEPTION 'The trail of a timesheet is never edited or deleted.'; END $$;
CREATE TRIGGER manpower_timesheet_events_append_only BEFORE UPDATE OR DELETE ON manpower_timesheet_events FOR EACH ROW EXECUTE FUNCTION manpower_events_append_only();
CREATE TRIGGER manpower_customer_decisions_append_only BEFORE UPDATE OR DELETE ON manpower_customer_decisions FOR EACH ROW EXECUTE FUNCTION manpower_events_append_only();

-- ---------------------------------------------------------------------------
-- Row-level security and audit (the stamp picture is not audited)
-- ---------------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['manpower_timesheets', 'manpower_timesheet_days', 'manpower_timesheet_events', 'manpower_approval_links', 'manpower_customer_decisions', 'manpower_decision_stamps'] LOOP
    IF t <> 'manpower_decision_stamps' THEN EXECUTE format('CREATE TRIGGER %I AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION audit_row()', t || '_audit', t); END IF;
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR SELECT USING (company_id = ANY (app_company_ids()))', t || '_read', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR INSERT WITH CHECK (app_has_role(company_id, posting_roles()))', t || '_insert', t);
    IF t NOT IN ('manpower_timesheet_events', 'manpower_customer_decisions', 'manpower_decision_stamps') THEN
      EXECUTE format('CREATE POLICY %I ON %I FOR UPDATE USING (app_has_role(company_id, posting_roles())) WITH CHECK (app_has_role(company_id, posting_roles()))', t || '_update', t);
      EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO nusuh_app', t);
    ELSE
      EXECUTE format('GRANT SELECT, INSERT ON %I TO nusuh_app', t);
    END IF;
  END LOOP;
END $$;
CREATE POLICY manpower_timesheet_days_delete ON manpower_timesheet_days FOR DELETE USING (app_has_role(company_id, posting_roles()));
GRANT DELETE ON manpower_timesheet_days TO nusuh_app;

-- ---------------------------------------------------------------------------
-- The customer's page, with no login. Both functions work only from the hash of a link that exists and has not expired, and show or change only
-- that contract's timesheets for that month. No pay, no rates, no other company's data.
-- ---------------------------------------------------------------------------
CREATE FUNCTION manpower_link_peek(p_hash text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE l manpower_approval_links; r jsonb;
BEGIN
  SELECT * INTO l FROM manpower_approval_links WHERE token_hash = p_hash AND expires_at > now();
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT jsonb_build_object(
    'company', (SELECT c.name FROM companies c WHERE c.id = l.company_id), 'companyAr', (SELECT c.name_ar FROM companies c WHERE c.id = l.company_id),
    'customer', (SELECT x.name FROM manpower_contracts k JOIN contacts x ON x.id = k.customer_id WHERE k.id = l.contract_id),
    'contract', (SELECT k.number FROM manpower_contracts k WHERE k.id = l.contract_id), 'month', to_char(l.month, 'YYYY-MM'), 'expiresAt', l.expires_at,
    'timesheets', coalesce((SELECT jsonb_agg(jsonb_build_object('id', t.id, 'worker', w.name, 'role', a.role, 'status', t.status,
        'days', coalesce((SELECT jsonb_agg(jsonb_build_object('date', to_char(d.work_date, 'YYYY-MM-DD'), 'type', d.day_type, 'hours', d.hours) ORDER BY d.work_date)
                          FROM manpower_timesheet_days d WHERE d.timesheet_id = t.id), '[]'::jsonb)) ORDER BY w.name)
      FROM manpower_timesheets t JOIN manpower_assignments a ON a.id = t.assignment_id JOIN contacts w ON w.id = a.worker_id
      WHERE a.contract_id = l.contract_id AND t.month = l.month AND t.status IN ('submitted', 'customer_approved', 'internally_approved', 'locked', 'disputed')), '[]'::jsonb))
  INTO r;
  RETURN r;
END $$;

CREATE FUNCTION manpower_link_decide(p_hash text, p_ids uuid[], p_decision text, p_name text, p_note text, p_days date[], p_stamp_type text, p_stamp bytea) RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE l manpower_approval_links; t record; n int := 0; did uuid; nm text := btrim(coalesce(p_name, ''));
BEGIN
  SELECT * INTO l FROM manpower_approval_links WHERE token_hash = p_hash AND expires_at > now();
  IF NOT FOUND THEN RAISE EXCEPTION 'This link is not valid any more.'; END IF;
  IF p_decision NOT IN ('approved', 'disputed') THEN RAISE EXCEPTION 'Choose approve or dispute.'; END IF;
  IF nm = '' OR length(nm) > 80 THEN RAISE EXCEPTION 'Enter your name.'; END IF;
  IF p_stamp IS NOT NULL AND (octet_length(p_stamp) > 200000 OR p_stamp_type NOT IN ('image/png', 'image/jpeg')) THEN RAISE EXCEPTION 'The stamp must be a PNG or JPEG picture under 200 KB.'; END IF;
  IF p_decision = 'disputed' AND btrim(coalesce(p_note, '')) = '' AND coalesce(array_length(p_days, 1), 0) = 0 THEN RAISE EXCEPTION 'Say which days or why you dispute the hours.'; END IF;
  FOR t IN SELECT ts.id FROM manpower_timesheets ts JOIN manpower_assignments a ON a.id = ts.assignment_id
           WHERE a.contract_id = l.contract_id AND ts.month = l.month AND ts.status = 'submitted' AND ts.id = ANY (p_ids) FOR UPDATE OF ts LOOP
    UPDATE manpower_timesheets SET status = CASE WHEN p_decision = 'approved' THEN 'customer_approved' ELSE 'disputed' END WHERE id = t.id;
    INSERT INTO manpower_customer_decisions (company_id, timesheet_id, decision, signer_name, via_link_id, note, disputed_days, has_stamp)
      VALUES (l.company_id, t.id, p_decision, nm, l.id, left(p_note, 500), coalesce(p_days, ARRAY[]::date[]), p_stamp IS NOT NULL) RETURNING id INTO did;
    IF p_stamp IS NOT NULL THEN INSERT INTO manpower_decision_stamps (decision_id, company_id, content_type, bytes) VALUES (did, l.company_id, p_stamp_type, p_stamp); END IF;
    INSERT INTO manpower_timesheet_events (company_id, timesheet_id, actor_name, action, note)
      VALUES (l.company_id, t.id, nm || ' (customer, by link)', CASE WHEN p_decision = 'approved' THEN 'customer_approved' ELSE 'customer_disputed' END, left(p_note, 500));
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;
REVOKE ALL ON FUNCTION manpower_link_peek(text), manpower_link_decide(text, uuid[], text, text, text, date[], text, bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION manpower_link_peek(text), manpower_link_decide(text, uuid[], text, text, text, date[], text, bytea) TO nusuh_app;
