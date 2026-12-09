-- 0141 Vacation approval steps chosen by the company, replacing the fixed finance / owner job titles of 0140.
-- Under Approvals > Rules, the people who may approve set, step by step, who approves a vacation. A request copies those steps when it is asked for
-- and moves through them in order; only the last approval approves the leave and posts the vacation pay and the ticket. Nobody approves their own request
-- or two steps of the same request. The rules are enforced here, not only by the routes.

-- 1. The steps and who may approve each one.
CREATE TABLE vacation_approval_steps (
  company_id uuid NOT NULL REFERENCES companies(id),
  position   integer NOT NULL CHECK (position BETWEEN 1 AND 5),
  label      text NOT NULL CHECK (btrim(label) <> '' AND length(label) <= 60),
  PRIMARY KEY (company_id, position)
);
CREATE TABLE vacation_step_approvers (
  company_id uuid NOT NULL,
  position   integer NOT NULL,
  user_id    uuid NOT NULL REFERENCES users(id),
  PRIMARY KEY (company_id, position, user_id),
  FOREIGN KEY (company_id, position) REFERENCES vacation_approval_steps (company_id, position) ON DELETE CASCADE
);
ALTER TABLE vacation_approval_steps ENABLE ROW LEVEL SECURITY;
ALTER TABLE vacation_step_approvers ENABLE ROW LEVEL SECURITY;
CREATE POLICY vacation_steps_read ON vacation_approval_steps FOR SELECT USING (company_id = ANY (app_company_ids()));
CREATE POLICY vacation_steps_write ON vacation_approval_steps FOR ALL USING (company_id = ANY (app_company_ids()) AND app_can_approve(company_id)) WITH CHECK (company_id = ANY (app_company_ids()) AND app_can_approve(company_id));
CREATE POLICY vacation_approvers_read ON vacation_step_approvers FOR SELECT USING (company_id = ANY (app_company_ids()));
CREATE POLICY vacation_approvers_write ON vacation_step_approvers FOR ALL USING (company_id = ANY (app_company_ids()) AND app_can_approve(company_id)) WITH CHECK (company_id = ANY (app_company_ids()) AND app_can_approve(company_id));
GRANT SELECT, INSERT, UPDATE, DELETE ON vacation_approval_steps, vacation_step_approvers TO nusuh_app;
CREATE TRIGGER vacation_approval_steps_audit AFTER INSERT OR UPDATE OR DELETE ON vacation_approval_steps FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER vacation_step_approvers_audit AFTER INSERT OR UPDATE OR DELETE ON vacation_step_approvers FOR EACH ROW EXECUTE FUNCTION audit_row();

-- An approver must be a member of the company who can post (the last approval posts the vacation).
CREATE FUNCTION before_vacation_approver() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM memberships m JOIN users u ON u.id = m.user_id
                 WHERE m.user_id = NEW.user_id AND m.company_id = NEW.company_id AND m.role = ANY (posting_roles()) AND u.status = 'active') THEN
    RAISE EXCEPTION 'An approver must be an active person of this company who can post entries.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER vacation_step_approvers_check BEFORE INSERT OR UPDATE ON vacation_step_approvers FOR EACH ROW EXECUTE FUNCTION before_vacation_approver();

-- Who can be chosen: active members of the company who can post (a person's row in users is not visible to every member, so this reads it with definer rights).
CREATE FUNCTION vacation_candidates(p_company uuid) RETURNS TABLE (user_id uuid, name text, role text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT u.id, u.full_name, m.role::text FROM memberships m JOIN users u ON u.id = m.user_id
  WHERE m.company_id = p_company AND p_company = ANY (app_company_ids()) AND m.role = ANY (posting_roles()) AND u.status = 'active'
$$;
REVOKE ALL ON FUNCTION vacation_candidates(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vacation_candidates(uuid) TO nusuh_app;

-- 2. Each request keeps its own copy of the steps, so changing the setup never changes a request already on its way.
CREATE TABLE vacation_request_steps (
  request_id   uuid NOT NULL REFERENCES vacation_requests(id),
  position     integer NOT NULL,
  label        text NOT NULL,
  approver_ids uuid[] NOT NULL,
  approved_by  uuid REFERENCES users(id),
  approved_at  timestamptz,
  PRIMARY KEY (request_id, position)
);
ALTER TABLE vacation_request_steps ENABLE ROW LEVEL SECURITY;
CREATE POLICY vacation_request_steps_read ON vacation_request_steps FOR SELECT USING (EXISTS (SELECT 1 FROM vacation_requests r WHERE r.id = request_id AND r.company_id = ANY (app_company_ids())));
GRANT SELECT ON vacation_request_steps TO nusuh_app;   -- written only by the trigger below

ALTER TABLE vacation_requests ADD COLUMN current_step integer NOT NULL DEFAULT 1;

-- 3. Requests made under 0140 (finance, then owner) become two-step requests with the same people and history.
INSERT INTO vacation_request_steps (request_id, position, label, approver_ids, approved_by, approved_at)
SELECT r.id, 1, 'Finance',
       CASE WHEN r.finance_by IS NOT NULL THEN ARRAY[r.finance_by] ELSE coalesce((SELECT array_agg(m.user_id) FROM memberships m JOIN client_roles cr ON cr.id = m.client_role_id
              WHERE m.company_id = r.company_id AND cr.limits ->> 'vacationApproval' = 'finance'), '{}') END, r.finance_by, r.finance_at
FROM vacation_requests r;
INSERT INTO vacation_request_steps (request_id, position, label, approver_ids, approved_by, approved_at)
SELECT r.id, 2, 'Owner',
       CASE WHEN r.owner_by IS NOT NULL THEN ARRAY[r.owner_by] ELSE coalesce((SELECT array_agg(m.user_id) FROM memberships m JOIN client_roles cr ON cr.id = m.client_role_id
              WHERE m.company_id = r.company_id AND cr.limits ->> 'vacationApproval' = 'owner'), '{}') END, r.owner_by, r.owner_at
FROM vacation_requests r;
UPDATE vacation_requests SET current_step = 2 WHERE status IN ('finance_approved', 'approved');
ALTER TABLE vacation_requests DISABLE TRIGGER vacation_requests_before;
ALTER TABLE vacation_requests DISABLE TRIGGER vacation_requests_audit;
UPDATE vacation_requests SET status = 'requested' WHERE status = 'finance_approved';
ALTER TABLE vacation_requests ENABLE TRIGGER vacation_requests_before;
ALTER TABLE vacation_requests ENABLE TRIGGER vacation_requests_audit;
ALTER TABLE vacation_requests DROP COLUMN finance_by, DROP COLUMN finance_at, DROP COLUMN owner_by, DROP COLUMN owner_at;
DO $$ DECLARE c text; BEGIN
  FOR c IN SELECT conname FROM pg_constraint WHERE conrelid = 'vacation_requests'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%finance_approved%' LOOP
    EXECUTE format('ALTER TABLE vacation_requests DROP CONSTRAINT %I', c);
  END LOOP;
END $$;
ALTER TABLE vacation_requests ADD CONSTRAINT vacation_requests_status_check CHECK (status IN ('requested', 'approved', 'rejected', 'cancelled'));

-- 4. The rules, in the database.
DROP TRIGGER vacation_requests_before ON vacation_requests;
DROP FUNCTION before_vacation_request();
CREATE FUNCTION before_vacation_request() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE me uuid := app_user_id(); total integer; s vacation_request_steps%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'A vacation request is never deleted.'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NOT is_company_employee(NEW.company_id, NEW.contact_id) THEN RAISE EXCEPTION 'Choose an employee of this company.'; END IF;
    IF NOT EXISTS (SELECT 1 FROM accounts a WHERE a.id = NEW.paid_from AND a.company_id = NEW.company_id AND a.is_bank) THEN RAISE EXCEPTION 'Choose the bank or cash account the money is paid from.'; END IF;
    IF EXISTS (SELECT 1 FROM vacation_requests x WHERE x.contact_id = NEW.contact_id AND x.status = 'requested' AND x.start_date <= NEW.end_date AND x.end_date >= NEW.start_date) THEN
      RAISE EXCEPTION 'This person already has a vacation waiting for approval on those days.';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM vacation_approval_steps WHERE company_id = NEW.company_id) THEN
      RAISE EXCEPTION 'Choose who approves vacations first (Approvals > Rules).';
    END IF;
    NEW.status := 'requested'; NEW.current_step := 1; NEW.rejected_by := NULL; NEW.rejected_at := NULL; NEW.reason := NULL; NEW.vacation_id := NULL; NEW.requested_at := now();
    IF me IS NOT NULL THEN NEW.requested_by := me; END IF;
    RETURN NEW;
  END IF;
  IF (NEW.company_id, NEW.contact_id, NEW.start_date, NEW.end_date, NEW.days, NEW.ticket_cost, NEW.paid_from, NEW.pay_date, NEW.requested_by, NEW.requested_at)
     IS DISTINCT FROM (OLD.company_id, OLD.contact_id, OLD.start_date, OLD.end_date, OLD.days, OLD.ticket_cost, OLD.paid_from, OLD.pay_date, OLD.requested_by, OLD.requested_at) THEN
    RAISE EXCEPTION 'A vacation request is not edited. Cancel it and ask again.';
  END IF;
  IF OLD.status <> 'requested' THEN RAISE EXCEPTION 'This vacation request is closed.'; END IF;
  IF NEW.status = 'cancelled' THEN
    IF me IS DISTINCT FROM OLD.requested_by THEN RAISE EXCEPTION 'Only the person who asked can cancel a request.'; END IF;
    RETURN NEW;
  END IF;
  -- approving or rejecting: the person must be on the step the request is waiting at
  SELECT * INTO s FROM vacation_request_steps WHERE request_id = OLD.id AND position = OLD.current_step;
  IF me IS NULL OR NOT (me = ANY (s.approver_ids)) THEN RAISE EXCEPTION 'You are not one of the people who approve this step.'; END IF;
  IF NOT EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = me AND m.company_id = OLD.company_id) THEN RAISE EXCEPTION 'You are not one of the people who approve this step.'; END IF;
  IF NEW.status = 'rejected' THEN
    NEW.current_step := OLD.current_step; NEW.rejected_by := me; NEW.rejected_at := now();
    RETURN NEW;
  END IF;
  IF me = OLD.requested_by THEN RAISE EXCEPTION 'You cannot approve your own request.'; END IF;
  IF EXISTS (SELECT 1 FROM vacation_request_steps WHERE request_id = OLD.id AND approved_by = me) THEN RAISE EXCEPTION 'You already approved an earlier step of this request; another person approves this step.'; END IF;
  SELECT count(*) INTO total FROM vacation_request_steps WHERE request_id = OLD.id;
  UPDATE vacation_request_steps SET approved_by = me, approved_at = now() WHERE request_id = OLD.id AND position = OLD.current_step;
  IF OLD.current_step < total THEN
    IF NEW.status <> 'requested' OR NEW.current_step <> OLD.current_step + 1 THEN RAISE EXCEPTION 'An approval moves the request to the next step.'; END IF;
  ELSE
    IF NEW.status <> 'approved' THEN RAISE EXCEPTION 'The last approval approves the vacation.'; END IF;
    NEW.current_step := OLD.current_step;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER vacation_requests_before BEFORE INSERT OR UPDATE OR DELETE ON vacation_requests FOR EACH ROW EXECUTE FUNCTION before_vacation_request();

CREATE FUNCTION after_vacation_request_insert() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  INSERT INTO vacation_request_steps (request_id, position, label, approver_ids)
  SELECT NEW.id, s.position, s.label, coalesce((SELECT array_agg(a.user_id) FROM vacation_step_approvers a WHERE a.company_id = s.company_id AND a.position = s.position), '{}')
  FROM vacation_approval_steps s WHERE s.company_id = NEW.company_id;
  -- every step needs someone other than the person asking
  IF EXISTS (SELECT 1 FROM vacation_request_steps t WHERE t.request_id = NEW.id AND NOT EXISTS (SELECT 1 FROM unnest(t.approver_ids) x WHERE x <> NEW.requested_by)) THEN
    RAISE EXCEPTION 'A step has nobody other than you to approve it. Ask the people who set up approvals to add another person.';
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER vacation_requests_steps AFTER INSERT ON vacation_requests FOR EACH ROW EXECUTE FUNCTION after_vacation_request_insert();

-- Any member may write to a request: the trigger decides who may do what.
DROP POLICY vacation_requests_update ON vacation_requests;
CREATE POLICY vacation_requests_update ON vacation_requests FOR UPDATE USING (company_id = ANY (app_company_ids())) WITH CHECK (company_id = ANY (app_company_ids()));

-- Who is asked about a request now: the people of its current step (for the email).
CREATE FUNCTION vacation_step_people(p_request uuid) RETURNS TABLE (name text, email text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT u.full_name, u.email FROM vacation_requests r JOIN vacation_request_steps s ON s.request_id = r.id AND s.position = r.current_step
  JOIN users u ON u.id = ANY (s.approver_ids)
  WHERE r.id = p_request AND r.status = 'requested' AND r.company_id = ANY (app_company_ids()) AND u.status = 'active' AND u.id <> app_user_id()
$$;
REVOKE ALL ON FUNCTION vacation_step_people(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vacation_step_people(uuid) TO nusuh_app;

-- 5. The fixed finance / owner titles of 0140 go.
DROP FUNCTION app_vacation_step(uuid);
UPDATE client_roles SET limits = limits - 'vacationApproval' WHERE limits ? 'vacationApproval';
DO $$
DECLARE def text; fixed text;
BEGIN
  SELECT pg_get_functiondef(p.oid) INTO def FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname = 'add_default_client_roles';
  fixed := replace(replace(def, '''{"vacationApproval":"owner"}''::jsonb', '''{}''::jsonb'), '''{"vacationApproval":"finance"}''::jsonb', '''{}''::jsonb');
  IF fixed = def OR position('vacationApproval' IN fixed) > 0 THEN RAISE EXCEPTION 'add_default_client_roles was not changed'; END IF;
  EXECUTE fixed;
END $$;
