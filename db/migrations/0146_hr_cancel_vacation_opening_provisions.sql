-- 0146 HR: cancel a recorded vacation, and opening provisions for staff who worked before the books.
--
-- 1. A recorded vacation is never changed or removed (0138). Cancelling one writes a separate cancellation record and reverses the
--    vacation pay and air ticket entry on the date given, so the books show both. The leave goes back to cancelled, the salary for those
--    days is paid again by payroll, and the provision balances follow because they are worked out from the vacations still standing.
-- 2. A person who joined before the company started using the books already has leave and ticket provisions in the old books (they come
--    in with the opening balances). Two figures on the profile say how much, so the vacation pay and the ticket can be taken from them.

ALTER TABLE employee_profiles
  ADD COLUMN opening_leave_provision  numeric(18,2) NOT NULL DEFAULT 0 CHECK (opening_leave_provision >= 0),
  ADD COLUMN opening_ticket_provision numeric(18,2) NOT NULL DEFAULT 0 CHECK (opening_ticket_provision >= 0);

CREATE TABLE vacation_cancellations (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id        uuid NOT NULL REFERENCES companies(id),
  vacation_id       uuid NOT NULL UNIQUE REFERENCES employee_vacations(id),
  reason            text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 300),
  reversal_entry_id uuid REFERENCES journal_entries(id),
  cancelled_by      uuid REFERENCES users(id),
  cancelled_at      timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE vacation_cancellations ENABLE ROW LEVEL SECURITY;
CREATE POLICY vacation_cancellations_read ON vacation_cancellations FOR SELECT USING (company_id = ANY (app_company_ids()));
CREATE TRIGGER vacation_cancellations_audit AFTER INSERT OR UPDATE OR DELETE ON vacation_cancellations FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER vacation_cancellations_no_change BEFORE UPDATE OR DELETE ON vacation_cancellations FOR EACH ROW EXECUTE FUNCTION forbid_change();
GRANT SELECT ON vacation_cancellations TO nusuh_app;

-- The vacations still standing: what payroll, the provisions and the leave balance read.
CREATE VIEW live_vacations WITH (security_invoker = true) AS
  SELECT v.* FROM employee_vacations v WHERE NOT EXISTS (SELECT 1 FROM vacation_cancellations c WHERE c.vacation_id = v.id);
GRANT SELECT ON live_vacations TO nusuh_app;

-- The cancellation turns the vacation's leave to cancelled. Approved leave is otherwise overturned only through a correction request (0028); a
-- vacation has its own approval and its own cancellation record with a reason, so this runs inside a trigger, as the correction path does.
CREATE FUNCTION after_vacation_cancellation() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  UPDATE leave_requests SET status = 'cancelled' WHERE id = (SELECT leave_id FROM employee_vacations WHERE id = NEW.vacation_id);
  RETURN NULL;
END $$;
CREATE TRIGGER vacation_cancellations_leave AFTER INSERT ON vacation_cancellations FOR EACH ROW EXECUTE FUNCTION after_vacation_cancellation();

CREATE FUNCTION cancel_vacation(p_vacation uuid, p_reason text, p_date date) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v employee_vacations%ROWTYPE; rev uuid; cid uuid;
BEGIN
  SELECT * INTO v FROM employee_vacations WHERE id = p_vacation;
  IF NOT FOUND OR NOT (v.company_id = ANY (app_company_ids())) THEN RAISE EXCEPTION 'Vacation not found.'; END IF;
  IF NOT app_has_role(v.company_id, posting_roles()) THEN RAISE EXCEPTION 'You cannot cancel a vacation in this company.' USING ERRCODE = '42501'; END IF;
  IF btrim(coalesce(p_reason, '')) = '' THEN RAISE EXCEPTION 'Say why the vacation is cancelled.'; END IF;
  IF EXISTS (SELECT 1 FROM vacation_cancellations WHERE vacation_id = p_vacation) THEN RAISE EXCEPTION 'This vacation is already cancelled.'; END IF;
  IF v.entry_id IS NOT NULL THEN
    rev := reverse_entry(v.entry_id, p_date, 'Cancelled vacation: ' || btrim(p_reason));
  END IF;
  INSERT INTO vacation_cancellations (company_id, vacation_id, reason, reversal_entry_id, cancelled_by)
    VALUES (v.company_id, p_vacation, btrim(p_reason), rev, app_user_id()) RETURNING id INTO cid;
  RETURN cid;
END $$;
GRANT EXECUTE ON FUNCTION cancel_vacation(uuid, text, date) TO nusuh_app;
