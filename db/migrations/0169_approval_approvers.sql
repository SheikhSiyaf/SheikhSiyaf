-- 0169 Approvals, step R4: the administrator names WHO decides each kind of approval (bills, supplier payments, customer credit notes).
-- Until now anyone whose title carries "may approve" (and the firm's partner or reviewer) could decide any request. Now a kind can have a list of named people:
--   - no one named for a kind  = exactly as before (anyone who may approve);
--   - people named             = only they decide that kind (the person who sent a request still never decides their own);
--   - if none of the named people can approve any more (title changed, person made inactive) the kind falls back to "anyone who may approve",
--     so a request is never stuck with nobody able to decide it.
-- The list only NARROWS who decides: a named person must already be able to approve, and the existing policies still apply to everyone.

-- 1. Whether a given person can approve in a company now (a firm partner or reviewer of it, or a client title with "may approve").
CREATE FUNCTION user_can_approve(p_company uuid, p_user uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM memberships m JOIN users u ON u.id = m.user_id
    LEFT JOIN client_roles r ON r.id = m.client_role_id
    WHERE m.user_id = p_user AND m.company_id = p_company AND u.status = 'active'
      AND (m.role IN ('partner', 'reviewer') OR (r.can_approve AND r.status = 'active')))
$$;
REVOKE ALL ON FUNCTION user_can_approve(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION user_can_approve(uuid, uuid) TO nusuh_app;

-- 2. The named approvers.
CREATE TABLE approval_rule_approvers (
  company_id uuid NOT NULL REFERENCES companies(id),
  kind       text NOT NULL CHECK (kind IN ('bill', 'payment', 'credit_note')),
  user_id    uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, kind, user_id)
);
ALTER TABLE approval_rule_approvers ENABLE ROW LEVEL SECURITY;
CREATE POLICY approval_approvers_read ON approval_rule_approvers FOR SELECT USING (company_id = ANY (app_company_ids()));
CREATE POLICY approval_approvers_write ON approval_rule_approvers FOR ALL USING (company_id = ANY (app_company_ids()) AND app_can_approve(company_id))
  WITH CHECK (company_id = ANY (app_company_ids()) AND app_can_approve(company_id));
GRANT SELECT, INSERT, UPDATE, DELETE ON approval_rule_approvers TO nusuh_app;
CREATE TRIGGER approval_rule_approvers_audit AFTER INSERT OR UPDATE OR DELETE ON approval_rule_approvers FOR EACH ROW EXECUTE FUNCTION audit_row();

-- A named approver must be someone who can approve in this company.
CREATE FUNCTION before_approval_approver() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT user_can_approve(NEW.company_id, NEW.user_id) THEN
    RAISE EXCEPTION 'An approver must be an active person of this company whose title may approve.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER approval_rule_approvers_check BEFORE INSERT OR UPDATE ON approval_rule_approvers FOR EACH ROW EXECUTE FUNCTION before_approval_approver();

-- 3. Who may decide a kind right now: someone who may approve, and (when people are named and at least one of them can still approve) one of the named people.
CREATE FUNCTION app_may_decide(p_company uuid, p_kind text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT app_can_approve(p_company) AND (
    NOT EXISTS (SELECT 1 FROM approval_rule_approvers a WHERE a.company_id = p_company AND a.kind = p_kind AND user_can_approve(p_company, a.user_id))
    OR EXISTS (SELECT 1 FROM approval_rule_approvers a WHERE a.company_id = p_company AND a.kind = p_kind AND a.user_id = app_user_id()))
$$;
GRANT EXECUTE ON FUNCTION app_may_decide(uuid, text) TO nusuh_app;

-- 4. Who can be chosen: the people of the company who can approve (a person's row in users is not visible to every member, so this reads it with definer rights).
CREATE FUNCTION approval_candidates(p_company uuid) RETURNS TABLE (user_id uuid, name text, title text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT u.id, u.full_name, coalesce(r.name, m.role::text)
  FROM memberships m JOIN users u ON u.id = m.user_id LEFT JOIN client_roles r ON r.id = m.client_role_id
  WHERE m.company_id = p_company AND p_company = ANY (app_company_ids()) AND user_can_approve(p_company, u.id)
$$;
REVOKE ALL ON FUNCTION approval_candidates(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION approval_candidates(uuid) TO nusuh_app;

-- 5. The people named for each kind, with their names (a person's row in users is not visible to every member, so this reads it with definer rights).
CREATE FUNCTION approval_named(p_company uuid) RETURNS TABLE (kind text, user_id uuid, name text, can_now boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT a.kind, a.user_id, u.full_name, user_can_approve(p_company, a.user_id)
  FROM approval_rule_approvers a JOIN users u ON u.id = a.user_id
  WHERE a.company_id = p_company AND p_company = ANY (app_company_ids())
$$;
REVOKE ALL ON FUNCTION approval_named(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION approval_named(uuid) TO nusuh_app;

-- 6. The decision itself now asks app_may_decide (same function as 0026 otherwise).
CREATE OR REPLACE FUNCTION before_approval_request_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE d documents%ROWTYPE; who uuid := app_user_id();
BEGIN
  IF TG_OP = 'DELETE' THEN
    -- Only when its draft is deleted (the audit log keeps the history), and never while it is open.
    IF pg_trigger_depth() > 1 AND OLD.status IN ('withdrawn', 'rejected') THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'An approval request is never deleted. Withdraw it instead.';
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.requested_by := coalesce(who, NEW.requested_by); NEW.requested_at := now();
    NEW.status := 'pending'; NEW.decided_by := NULL; NEW.decided_at := NULL; NEW.reason := NULL; NEW.payment_id := NULL; NEW.done_at := NULL;
    IF NEW.document_id IS NOT NULL THEN
      SELECT * INTO d FROM documents WHERE id = NEW.document_id;
      IF d.id IS NULL OR d.company_id <> NEW.company_id THEN RAISE EXCEPTION 'That belongs to a different company.'; END IF;
      IF d.status <> 'draft' OR d.type::text <> NEW.kind THEN RAISE EXCEPTION 'Only drafts are sent for approval.'; END IF;
      NEW.amount := d.gross_total; NEW.contact_id := d.contact_id;
    ELSIF NOT EXISTS (SELECT 1 FROM contacts WHERE id = NEW.contact_id AND company_id = NEW.company_id) THEN
      RAISE EXCEPTION 'That belongs to a different company.';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW.company_id, NEW.kind, NEW.document_id, NEW.payment, NEW.contact_id, NEW.amount, NEW.requested_by, NEW.requested_at)
     IS DISTINCT FROM (OLD.company_id, OLD.kind, OLD.document_id, OLD.payment, OLD.contact_id, OLD.amount, OLD.requested_by, OLD.requested_at) THEN
    RAISE EXCEPTION 'An approval request is not changed. Withdraw it and send a new one.';
  END IF;
  IF NEW.status = OLD.status THEN RETURN NEW; END IF;
  IF OLD.status = 'pending' AND NEW.status IN ('approved', 'rejected') THEN
    IF who IS NOT NULL AND who = OLD.requested_by THEN RAISE EXCEPTION 'You sent this for approval, so someone else must approve or reject it.'; END IF;
    IF who IS NOT NULL AND NOT app_may_decide(NEW.company_id, NEW.kind) THEN RAISE EXCEPTION 'You are not one of the people chosen to decide this kind of approval.'; END IF;
    IF NEW.status = 'rejected' AND btrim(coalesce(NEW.reason, '')) = '' THEN RAISE EXCEPTION 'Give a reason for rejecting.'; END IF;
    NEW.decided_by := who; NEW.decided_at := now();
  ELSIF OLD.status IN ('pending', 'approved') AND NEW.status = 'withdrawn' THEN
    IF who IS NOT NULL AND who <> OLD.requested_by AND NOT app_can_approve(NEW.company_id) THEN RAISE EXCEPTION 'Only the person who sent it, or an approver, withdraws it.'; END IF;
  ELSIF OLD.status = 'approved' AND NEW.status = 'done' AND pg_trigger_depth() > 1 THEN
    NEW.done_at := now();   -- set when the document is issued or the payment recorded (below)
  ELSE
    RAISE EXCEPTION 'An approval request cannot move from % to %.', OLD.status, NEW.status;
  END IF;
  RETURN NEW;
END $$;
