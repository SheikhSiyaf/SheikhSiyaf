-- 0113 Employee self-service by private link: an employee fills in an expense claim and asks for annual leave on a page of
-- their own, with no password. The address (a long secret, only its hash is stored) is the only credential, like the
-- customer approval link of Manpower (0099). It opens one employee's page and nothing else: their own claims and leave,
-- and the company's expense categories and cost centres to choose from. HR makes the link, can make a new one (the old
-- one stops) or stop it.
--   * A claim sent by an employee is a SUBMISSION (employee_claim_submissions, lines, receipt). Staff turn it into an
--     ordinary draft claim (documents, type 'claim') or decline it. Approval then follows the usual claim rules, so the
--     person who made the draft is not the employee and the approver is somebody with the approve-claims right.
--   * A leave request from the link is an ordinary leave_requests row, status 'requested'. HR approves it as always.
-- The public side only calls the SECURITY DEFINER functions at the end of this file.

CREATE TABLE employee_links (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id   uuid NOT NULL REFERENCES companies(id),
  contact_id   uuid NOT NULL REFERENCES contacts(id),
  token_hash   text NOT NULL UNIQUE,
  expires_at   timestamptz NOT NULL,
  revoked_at   timestamptz,
  last_used_at timestamptz,
  created_by   uuid NOT NULL REFERENCES users(id),
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX employee_links_one_live ON employee_links (contact_id) WHERE revoked_at IS NULL;

CREATE TABLE employee_claim_submissions (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id     uuid NOT NULL REFERENCES companies(id),
  contact_id     uuid NOT NULL REFERENCES contacts(id),
  link_id        uuid NOT NULL REFERENCES employee_links(id),
  status         text NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'converted', 'declined')),
  note           text CHECK (note IS NULL OR length(note) <= 500),
  submitted_at   timestamptz NOT NULL DEFAULT now(),
  document_id    uuid REFERENCES documents(id),
  decided_by     uuid REFERENCES users(id),
  decided_at     timestamptz,
  decline_reason text CHECK (decline_reason IS NULL OR length(decline_reason) <= 500),
  CHECK ((status = 'converted') = (document_id IS NOT NULL)),
  CHECK ((status = 'new') = (decided_at IS NULL)),
  CHECK (status <> 'declined' OR btrim(coalesce(decline_reason, '')) <> '')
);
CREATE INDEX employee_claim_submissions_company ON employee_claim_submissions (company_id, status, submitted_at);

CREATE TABLE employee_claim_lines (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id     uuid NOT NULL REFERENCES companies(id),
  submission_id  uuid NOT NULL REFERENCES employee_claim_submissions(id),
  line_no        int NOT NULL,
  expense_date   date NOT NULL,
  reason         text NOT NULL CHECK (btrim(reason) <> '' AND length(reason) <= 200),
  account_id     uuid NOT NULL REFERENCES accounts(id),
  cost_centre_id uuid REFERENCES cost_centres(id),
  amount         numeric(18,2) NOT NULL CHECK (amount > 0),
  UNIQUE (submission_id, line_no)
);

-- The receipt, kept apart from the audited rows so the audit log never holds a picture.
CREATE TABLE employee_claim_receipts (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    uuid NOT NULL REFERENCES companies(id),
  submission_id uuid NOT NULL REFERENCES employee_claim_submissions(id),
  file_name     text NOT NULL CHECK (btrim(file_name) <> '' AND length(file_name) <= 200),
  content_type  text NOT NULL CHECK (content_type IN ('application/pdf', 'image/png', 'image/jpeg', 'image/webp')),
  size_bytes    int NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 5242880),
  data          bytea NOT NULL
);
CREATE INDEX employee_claim_receipts_submission ON employee_claim_receipts (submission_id);

CREATE FUNCTION before_employee_link_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'A link is never deleted. Stop it instead.'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NOT is_company_employee(NEW.company_id, NEW.contact_id) THEN RAISE EXCEPTION 'Choose an employee of this company.'; END IF;
    IF NOT EXISTS (SELECT 1 FROM employee_profiles WHERE contact_id = NEW.contact_id AND company_id = NEW.company_id AND leaving_date IS NULL) THEN
      RAISE EXCEPTION 'Add this employee''s HR details first (and they must still be working here).';
    END IF;
    IF app_user_id() IS NOT NULL THEN NEW.created_by := app_user_id(); END IF;
  ELSE
    IF NEW.company_id <> OLD.company_id OR NEW.contact_id <> OLD.contact_id OR NEW.token_hash <> OLD.token_hash OR NEW.expires_at <> OLD.expires_at THEN
      RAISE EXCEPTION 'A link keeps its employee and its secret. Make a new one instead.';
    END IF;
    IF OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at THEN RAISE EXCEPTION 'This link is already stopped.'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER employee_links_before_change BEFORE INSERT OR UPDATE OR DELETE ON employee_links FOR EACH ROW EXECUTE FUNCTION before_employee_link_change();

CREATE FUNCTION before_claim_submission_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'A claim sent by an employee is never deleted.'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NOT is_company_employee(NEW.company_id, NEW.contact_id) THEN RAISE EXCEPTION 'Choose an employee of this company.'; END IF;
    IF NEW.status <> 'new' THEN RAISE EXCEPTION 'A claim sent by an employee starts as new.'; END IF;
  ELSE
    IF NEW.company_id <> OLD.company_id OR NEW.contact_id <> OLD.contact_id OR NEW.link_id <> OLD.link_id OR NEW.note IS DISTINCT FROM OLD.note OR NEW.submitted_at <> OLD.submitted_at THEN
      RAISE EXCEPTION 'A claim sent by an employee is not changed. Decline it and ask for a new one.';
    END IF;
    IF OLD.status <> 'new' THEN RAISE EXCEPTION 'This claim has already been dealt with.'; END IF;
    IF NEW.status = 'converted' AND NOT EXISTS (SELECT 1 FROM documents d WHERE d.id = NEW.document_id AND d.company_id = NEW.company_id AND d.type = 'claim' AND d.contact_id = NEW.contact_id) THEN
      RAISE EXCEPTION 'The claim made from this must be a claim of the same employee and company.';
    END IF;
    IF app_user_id() IS NOT NULL THEN NEW.decided_by := app_user_id(); END IF;
    NEW.decided_at := now();
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER employee_claim_submissions_before_change BEFORE INSERT OR UPDATE OR DELETE ON employee_claim_submissions FOR EACH ROW EXECUTE FUNCTION before_claim_submission_change();

CREATE FUNCTION before_claim_line_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'The lines of a claim sent by an employee are never changed.'; END IF;
  IF NOT EXISTS (SELECT 1 FROM employee_claim_submissions s WHERE s.id = NEW.submission_id AND s.company_id = NEW.company_id) THEN RAISE EXCEPTION 'That claim belongs to a different company.'; END IF;
  IF NOT EXISTS (SELECT 1 FROM accounts a WHERE a.id = NEW.account_id AND a.company_id = NEW.company_id AND a.type = 'expense') THEN RAISE EXCEPTION 'Choose an expense category of this company.'; END IF;
  IF NEW.cost_centre_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM cost_centres c WHERE c.id = NEW.cost_centre_id AND c.company_id = NEW.company_id) THEN RAISE EXCEPTION 'That cost centre belongs to a different company.'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER employee_claim_lines_before_change BEFORE INSERT OR UPDATE OR DELETE ON employee_claim_lines FOR EACH ROW EXECUTE FUNCTION before_claim_line_change();

CREATE FUNCTION before_claim_receipt_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'A receipt is never changed.'; END IF;
  IF NOT EXISTS (SELECT 1 FROM employee_claim_submissions s WHERE s.id = NEW.submission_id AND s.company_id = NEW.company_id) THEN RAISE EXCEPTION 'That claim belongs to a different company.'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER employee_claim_receipts_before_change BEFORE INSERT OR UPDATE OR DELETE ON employee_claim_receipts FOR EACH ROW EXECUTE FUNCTION before_claim_receipt_change();

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['employee_links', 'employee_claim_submissions', 'employee_claim_lines', 'employee_claim_receipts'] LOOP
    IF t <> 'employee_claim_receipts' THEN
      EXECUTE format('CREATE TRIGGER %I AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION audit_row()', t || '_audit', t);
    END IF;
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR SELECT USING (company_id = ANY (app_company_ids()))', t || '_read', t);
  END LOOP;
END $$;
-- Staff make and stop links and decide claims; employees and the public never write these tables directly.
CREATE POLICY employee_links_insert ON employee_links FOR INSERT WITH CHECK (app_has_role(company_id, posting_roles()));
CREATE POLICY employee_links_update ON employee_links FOR UPDATE USING (app_has_role(company_id, posting_roles())) WITH CHECK (app_has_role(company_id, posting_roles()));
CREATE POLICY employee_claim_submissions_update ON employee_claim_submissions FOR UPDATE USING (app_has_role(company_id, posting_roles())) WITH CHECK (app_has_role(company_id, posting_roles()));
GRANT SELECT, INSERT, UPDATE ON employee_links TO nusuh_app;
GRANT SELECT, UPDATE ON employee_claim_submissions TO nusuh_app;
GRANT SELECT ON employee_claim_lines, employee_claim_receipts TO nusuh_app;

-- ---------------------------------------------------------------------------------------------------------------
-- The public side. Each function takes the hash of the secret in the address. A wrong, unknown, stopped or expired
-- secret returns NULL (or false), the same for all of them.
-- ---------------------------------------------------------------------------------------------------------------
CREATE FUNCTION employee_link_live(p_hash text) RETURNS employee_links
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT l FROM employee_links l
  WHERE l.token_hash = p_hash AND l.revoked_at IS NULL AND l.expires_at > now()
    AND EXISTS (SELECT 1 FROM employee_profiles p WHERE p.contact_id = l.contact_id AND p.leaving_date IS NULL)
$$;

-- What the employee's page shows. Only this employee's own rows, and the lists to choose from.
CREATE FUNCTION employee_link_peek(p_hash text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE l employee_links; r jsonb;
BEGIN
  SELECT * INTO l FROM employee_link_live(p_hash);
  IF l.id IS NULL THEN RETURN NULL; END IF;
  IF l.last_used_at IS NULL OR l.last_used_at < now() - interval '1 hour' THEN UPDATE employee_links SET last_used_at = now() WHERE id = l.id; END IF;   -- not on every view: the audit log would fill up
  SELECT jsonb_build_object(
    'company', c.name, 'companyAr', c.name_ar, 'currency', c.currency, 'country', c.country,
    'employee', e.name, 'employeeAr', e.name_ar, 'expiresAt', l.expires_at, 'today', to_char(current_date, 'YYYY-MM-DD'),
    'profile', jsonb_build_object('joinDate', to_char(p.join_date, 'YYYY-MM-DD'), 'annualLeaveDays', p.annual_leave_days,
        'openingLeaveDays', coalesce(p.opening_leave_days, 0)::text, 'openingAsOf', to_char(p.opening_as_of, 'YYYY-MM-DD')),
    'approvedAnnual', coalesce((SELECT jsonb_agg(jsonb_build_object('start', to_char(x.start_date, 'YYYY-MM-DD'), 'end', to_char(x.end_date, 'YYYY-MM-DD')) ORDER BY x.start_date)
        FROM leave_requests x WHERE x.contact_id = l.contact_id AND x.kind = 'annual' AND x.status = 'approved'), '[]'::jsonb),
    'leave', coalesce((SELECT jsonb_agg(jsonb_build_object('id', x.id, 'kind', x.kind, 'start', to_char(x.start_date, 'YYYY-MM-DD'), 'end', to_char(x.end_date, 'YYYY-MM-DD'),
        'days', x.days, 'status', x.status, 'reason', x.reason) ORDER BY x.start_date DESC)
        FROM (SELECT * FROM leave_requests WHERE contact_id = l.contact_id ORDER BY start_date DESC LIMIT 30) x), '[]'::jsonb),
    'claims', coalesce((SELECT jsonb_agg(jsonb_build_object('id', s.id, 'date', to_char(s.submitted_at, 'YYYY-MM-DD'), 'status', s.status, 'declineReason', s.decline_reason,
        'total', (SELECT coalesce(sum(cl.amount), 0)::numeric(18,2)::text FROM employee_claim_lines cl WHERE cl.submission_id = s.id),
        'claimStatus', d.status, 'rejection', d.rejection_reason, 'number', d.number) ORDER BY s.submitted_at DESC)
        FROM (SELECT * FROM employee_claim_submissions WHERE contact_id = l.contact_id ORDER BY submitted_at DESC LIMIT 30) s LEFT JOIN documents d ON d.id = s.document_id), '[]'::jsonb),
    'categories', coalesce((SELECT jsonb_agg(jsonb_build_object('id', a.id, 'code', a.code, 'name', a.name, 'nameAr', a.name_ar) ORDER BY a.code)
        FROM accounts a WHERE a.company_id = l.company_id AND a.type = 'expense'), '[]'::jsonb),
    'costCentres', coalesce((SELECT jsonb_agg(jsonb_build_object('id', k.id, 'name', k.name, 'nameAr', k.name_ar) ORDER BY k.name)
        FROM cost_centres k WHERE k.company_id = l.company_id), '[]'::jsonb))
  INTO r
  FROM companies c JOIN contacts e ON e.id = l.contact_id JOIN employee_profiles p ON p.contact_id = e.id
  WHERE c.id = l.company_id;
  RETURN r;
END $$;

-- An employee sends a claim: one to 30 lines (date, reason, category, optional cost centre, amount) and an optional receipt.
CREATE FUNCTION employee_link_send_claim(p_hash text, p_note text, p_lines jsonb, p_file_name text, p_file_type text, p_file bytea) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE l employee_links; sid uuid; ln jsonb; n int := 0; d date; amt numeric; cc uuid;
BEGIN
  SELECT * INTO l FROM employee_link_live(p_hash);
  IF l.id IS NULL THEN RETURN NULL; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('employee-link:' || l.contact_id::text));   -- two sends at once for one employee wait for each other, so the daily limit and the overlap check see the earlier one
  IF jsonb_typeof(p_lines) IS DISTINCT FROM 'array' OR jsonb_array_length(p_lines) = 0 THEN RAISE EXCEPTION 'Add at least one expense to the claim.'; END IF;
  IF jsonb_array_length(p_lines) > 30 THEN RAISE EXCEPTION 'A claim has up to 30 expenses. Send the rest as another claim.'; END IF;
  IF (SELECT count(*) FROM employee_claim_submissions WHERE link_id = l.id AND submitted_at > now() - interval '1 day') >= 20 THEN
    RAISE EXCEPTION 'You have sent many claims today. Try again tomorrow, or ask HR.';
  END IF;
  INSERT INTO employee_claim_submissions (company_id, contact_id, link_id, note) VALUES (l.company_id, l.contact_id, l.id, nullif(btrim(left(coalesce(p_note, ''), 500)), '')) RETURNING id INTO sid;
  FOR ln IN SELECT * FROM jsonb_array_elements(p_lines) LOOP
    n := n + 1;
    BEGIN d := (ln->>'date')::date; EXCEPTION WHEN others THEN RAISE EXCEPTION 'Expense %: enter a valid date.', n; END;
    IF d > current_date + 1 THEN RAISE EXCEPTION 'Expense %: the date cannot be in the future.', n; END IF;
    IF d < current_date - 366 THEN RAISE EXCEPTION 'Expense %: it is more than a year old. Ask HR.', n; END IF;
    IF coalesce(ln->>'amount', '') !~ '^\d{1,12}(\.\d{1,2})?$' THEN RAISE EXCEPTION 'Expense %: enter the amount with at most 2 decimals.', n; END IF;
    amt := (ln->>'amount')::numeric;
    IF amt <= 0 THEN RAISE EXCEPTION 'Expense %: the amount must be above 0.', n; END IF;
    IF btrim(coalesce(ln->>'reason', '')) = '' THEN RAISE EXCEPTION 'Expense %: say what it was for.', n; END IF;
    IF coalesce(ln->>'accountId', '') !~ '^[0-9a-fA-F-]{36}$' THEN RAISE EXCEPTION 'Expense %: choose the category.', n; END IF;
    cc := CASE WHEN coalesce(ln->>'costCentreId', '') ~ '^[0-9a-fA-F-]{36}$' THEN (ln->>'costCentreId')::uuid END;
    INSERT INTO employee_claim_lines (company_id, submission_id, line_no, expense_date, reason, account_id, cost_centre_id, amount)
    VALUES (l.company_id, sid, n, d, btrim(left(ln->>'reason', 200)), (ln->>'accountId')::uuid, cc, amt);
  END LOOP;
  IF p_file IS NOT NULL AND length(p_file) > 0 THEN
    INSERT INTO employee_claim_receipts (company_id, submission_id, file_name, content_type, size_bytes, data)
    VALUES (l.company_id, sid, left(coalesce(nullif(btrim(p_file_name), ''), 'receipt'), 200), coalesce(p_file_type, ''), length(p_file), p_file);
  END IF;
  RETURN sid;
END $$;

-- An employee asks for annual leave. HR approves it on the Leave page like any other request.
CREATE FUNCTION employee_link_request_leave(p_hash text, p_start date, p_end date, p_reason text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE l employee_links; p employee_profiles; nid uuid;
BEGIN
  SELECT * INTO l FROM employee_link_live(p_hash);
  IF l.id IS NULL THEN RETURN NULL; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('employee-link:' || l.contact_id::text));   -- two sends at once for one employee wait for each other, so the daily limit and the overlap check see the earlier one
  SELECT * INTO p FROM employee_profiles WHERE contact_id = l.contact_id;
  IF p_start IS NULL OR p_end IS NULL THEN RAISE EXCEPTION 'Choose the first and the last day.'; END IF;
  IF p_end < p_start THEN RAISE EXCEPTION 'The last day is before the first day.'; END IF;
  IF p_end - p_start + 1 > 60 THEN RAISE EXCEPTION 'Ask for up to 60 days at a time.'; END IF;
  IF p_start < p.join_date THEN RAISE EXCEPTION 'The leave starts before you joined.'; END IF;
  IF p_start < current_date - 31 THEN RAISE EXCEPTION 'That is more than a month ago. Ask HR to record it.'; END IF;
  IF p_start > current_date + 731 THEN RAISE EXCEPTION 'That is too far ahead.'; END IF;
  IF (SELECT count(*) FROM leave_requests WHERE contact_id = l.contact_id AND created_at > now() - interval '1 day' AND created_by = l.created_by AND status = 'requested') >= 10 THEN
    RAISE EXCEPTION 'You have sent many requests today. Try again tomorrow, or ask HR.';
  END IF;
  INSERT INTO leave_requests (company_id, contact_id, kind, start_date, end_date, days, reason, status, created_by)
  VALUES (l.company_id, l.contact_id, 'annual', p_start, p_end, p_end - p_start + 1, nullif(btrim(left(coalesce(p_reason, ''), 300)), ''), 'requested', l.created_by) RETURNING id INTO nid;
  RETURN nid;
END $$;

-- An employee takes back a leave request that nobody has decided yet.
CREATE FUNCTION employee_link_cancel_leave(p_hash text, p_id uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE l employee_links; n int;
BEGIN
  SELECT * INTO l FROM employee_link_live(p_hash);
  IF l.id IS NULL THEN RETURN NULL; END IF;
  UPDATE leave_requests SET status = 'cancelled' WHERE id = p_id AND contact_id = l.contact_id AND status = 'requested';
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n = 1;
END $$;

REVOKE ALL ON FUNCTION employee_link_live(text), employee_link_peek(text), employee_link_send_claim(text, text, jsonb, text, text, bytea),
  employee_link_request_leave(text, date, date, text), employee_link_cancel_leave(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION employee_link_peek(text), employee_link_send_claim(text, text, jsonb, text, text, bytea),
  employee_link_request_leave(text, date, date, text), employee_link_cancel_leave(text, uuid) TO nusuh_app;
-- employee_link_live is used inside the others only.
