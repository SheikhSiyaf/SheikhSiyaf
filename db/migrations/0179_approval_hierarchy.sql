-- 0179 Approval hierarchy: who approves a request is the person ABOVE the requester.
--
-- The company Administrator (and nobody else) sets, for each person of a company, who they report to.
--   - a request that needs approval goes to the requester's direct superior; that person, or anyone higher in the line, decides it;
--   - a person with nobody above them (the top of the line) has their own requests approved automatically: they cannot ask someone below them;
--   - nobody lower in the line, and nobody outside it, decides a request (the firm's partner or reviewer keeps deciding as before);
--   - a company that has not set a hierarchy works exactly as before (named approvers, or anyone whose title may approve);
--   - once a hierarchy is set, a person of the company who is not in it cannot send anything for approval until the Administrator places them.
-- Setting and reading the hierarchy is for the Administrator only (the table has no policy for anyone else).

ALTER TABLE approval_requests ADD COLUMN auto_approved boolean NOT NULL DEFAULT false;

CREATE TABLE approval_hierarchy (
  company_id uuid NOT NULL REFERENCES companies(id),
  user_id    uuid NOT NULL REFERENCES users(id),
  reports_to uuid REFERENCES users(id),               -- NULL = top of the line
  updated_by uuid REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, user_id),
  CHECK (reports_to IS DISTINCT FROM user_id)
);
CREATE INDEX approval_hierarchy_up ON approval_hierarchy (company_id, reports_to);
ALTER TABLE approval_hierarchy ENABLE ROW LEVEL SECURITY;
CREATE POLICY approval_hierarchy_admin_read ON approval_hierarchy FOR SELECT
  USING (app_is_admin() AND EXISTS (SELECT 1 FROM companies c WHERE c.id = company_id AND c.firm_id = app_firm_id()));
GRANT SELECT ON approval_hierarchy TO nusuh_app;       -- writes only through admin_save_approval_hierarchy
CREATE TRIGGER approval_hierarchy_audit AFTER INSERT OR UPDATE OR DELETE ON approval_hierarchy FOR EACH ROW EXECUTE FUNCTION audit_row();

-- ---------------------------------------------------------------- reading the line (definer: the table itself is the Administrator's)
CREATE FUNCTION approval_hierarchy_on(p_company uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM approval_hierarchy WHERE company_id = p_company)
$$;
/** Is this person placed in the company's line (so their requests follow it)? */
CREATE FUNCTION approval_governed(p_company uuid, p_requester uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM approval_hierarchy WHERE company_id = p_company AND user_id = p_requester)
$$;
/** Is p_user above p_requester in the line (the direct superior, or anyone higher)? Safe against loops. */
CREATE FUNCTION approval_above(p_company uuid, p_requester uuid, p_user uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  WITH RECURSIVE up(uid, depth) AS (
    SELECT h.reports_to, 1 FROM approval_hierarchy h WHERE h.company_id = p_company AND h.user_id = p_requester AND h.reports_to IS NOT NULL
    UNION ALL
    SELECT h.reports_to, up.depth + 1 FROM up JOIN approval_hierarchy h ON h.company_id = p_company AND h.user_id = up.uid
    WHERE h.reports_to IS NOT NULL AND up.depth < 30)
  SELECT p_user IS NOT NULL AND EXISTS (SELECT 1 FROM up WHERE uid = p_user)
$$;
/** Has the requester nobody above them (so their own request is approved automatically)? */
CREATE FUNCTION approval_is_top(p_company uuid, p_requester uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM approval_hierarchy WHERE company_id = p_company AND user_id = p_requester AND reports_to IS NULL)
$$;
/** Is this person a user of the company with a client title (the people the line is about)? */
CREATE FUNCTION approval_is_client_member(p_company uuid, p_user uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM memberships m JOIN users u ON u.id = m.user_id
                 WHERE m.company_id = p_company AND m.user_id = p_user AND m.client_role_id IS NOT NULL AND u.kind = 'client')
$$;

/** May the signed-in person decide a request of this kind from this requester?
 *  Placed requester: only people above them (or the firm's partner or reviewer). Otherwise: as before (0169). */
CREATE FUNCTION app_may_decide_for(p_company uuid, p_kind text, p_requester uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT CASE WHEN approval_governed(p_company, p_requester)
              THEN p_requester IS DISTINCT FROM app_user_id()
                   AND (approval_above(p_company, p_requester, app_user_id()) OR app_has_role(p_company, ARRAY['partner', 'reviewer']::user_role[]))
              ELSE app_may_decide(p_company, p_kind) END
$$;
GRANT EXECUTE ON FUNCTION app_may_decide_for(uuid, text, uuid) TO nusuh_app;

/** Who a person's requests go to (their direct superior), for showing "sent to ..." and for the e-mail. Members of the company only. */
CREATE FUNCTION approval_manager(p_company uuid, p_requester uuid) RETURNS TABLE (user_id uuid, name text, email text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT u.id, u.full_name, u.email FROM approval_hierarchy h JOIN users u ON u.id = h.reports_to
  WHERE h.company_id = p_company AND h.user_id = p_requester AND p_company = ANY (app_company_ids()) AND u.status = 'active'
$$;
REVOKE ALL ON FUNCTION approval_manager(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION approval_manager(uuid, uuid) TO nusuh_app;
GRANT EXECUTE ON FUNCTION approval_is_top(uuid, uuid) TO nusuh_app;
GRANT EXECUTE ON FUNCTION approval_governed(uuid, uuid) TO nusuh_app;

-- ---------------------------------------------------------------- the Administrator's side
CREATE FUNCTION admin_approval_hierarchy(p_company uuid) RETURNS TABLE (user_id uuid, name text, email text, title text, can_approve boolean, placed boolean, reports_to uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT app_is_admin() OR NOT EXISTS (SELECT 1 FROM companies c WHERE c.id = p_company AND c.firm_id = app_firm_id()) THEN RAISE EXCEPTION 'Not found.'; END IF;
  RETURN QUERY
    SELECT u.id, u.full_name, u.email, coalesce(r.name, m.role::text), coalesce(r.can_approve, false),
           h.user_id IS NOT NULL, h.reports_to
    FROM memberships m JOIN users u ON u.id = m.user_id AND u.kind = 'client' AND u.status = 'active' AND u.removed_at IS NULL
    LEFT JOIN client_roles r ON r.id = m.client_role_id
    LEFT JOIN approval_hierarchy h ON h.company_id = m.company_id AND h.user_id = m.user_id
    WHERE m.company_id = p_company AND m.client_role_id IS NOT NULL
    ORDER BY u.full_name;
END $$;
REVOKE ALL ON FUNCTION admin_approval_hierarchy(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_approval_hierarchy(uuid) TO nusuh_app;

/** Replaces the company's line. p_rows = [{"userId": ..., "reportsTo": ... or null}], every person of the line listed once.
 *  An empty list switches the hierarchy off (back to the named approvers). Only the Administrator; people and their superiors must be
 *  users of the company with a client title, and the line must not loop. */
CREATE FUNCTION admin_save_approval_hierarchy(p_company uuid, p_rows jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE r jsonb; uid uuid; boss uuid; seen uuid[] := '{}'; cur uuid; hops int; top int := 0;
BEGIN
  IF NOT app_is_admin() OR NOT EXISTS (SELECT 1 FROM companies c WHERE c.id = p_company AND c.firm_id = app_firm_id()) THEN RAISE EXCEPTION 'Not found.'; END IF;
  IF jsonb_typeof(p_rows) <> 'array' THEN RAISE EXCEPTION 'Choose who reports to whom.'; END IF;
  FOR r IN SELECT * FROM jsonb_array_elements(p_rows) LOOP
    uid := (r->>'userId')::uuid; boss := nullif(r->>'reportsTo', '')::uuid;
    IF uid = ANY (seen) THEN RAISE EXCEPTION 'Each person is placed once.'; END IF;
    seen := seen || uid;
    IF NOT approval_is_client_member(p_company, uid) THEN RAISE EXCEPTION 'Only users of this company can be placed in the line.'; END IF;
    IF boss IS NOT NULL AND boss = uid THEN RAISE EXCEPTION 'Nobody reports to themselves.'; END IF;
  END LOOP;
  FOR r IN SELECT * FROM jsonb_array_elements(p_rows) LOOP
    boss := nullif(r->>'reportsTo', '')::uuid;
    IF boss IS NULL THEN top := top + 1; ELSIF NOT (boss = ANY (seen)) THEN RAISE EXCEPTION 'Whoever someone reports to must be in the line too.'; END IF;
  END LOOP;
  IF jsonb_array_length(p_rows) > 0 AND top = 0 THEN RAISE EXCEPTION 'Somebody must be at the top of the line.'; END IF;
  -- no loops: from everyone, going up must end at the top
  FOR r IN SELECT * FROM jsonb_array_elements(p_rows) LOOP
    cur := (r->>'userId')::uuid; hops := 0;
    LOOP
      SELECT nullif(x->>'reportsTo', '')::uuid INTO cur FROM jsonb_array_elements(p_rows) x WHERE (x->>'userId')::uuid = cur;
      EXIT WHEN cur IS NULL;
      hops := hops + 1;
      IF hops > jsonb_array_length(p_rows) THEN RAISE EXCEPTION 'The line loops: someone would be above themselves.'; END IF;
    END LOOP;
  END LOOP;
  DELETE FROM approval_hierarchy WHERE company_id = p_company;
  FOR r IN SELECT * FROM jsonb_array_elements(p_rows) LOOP
    INSERT INTO approval_hierarchy (company_id, user_id, reports_to, updated_by) VALUES (p_company, (r->>'userId')::uuid, nullif(r->>'reportsTo', '')::uuid, app_user_id());
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION admin_save_approval_hierarchy(uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_save_approval_hierarchy(uuid, jsonb) TO nusuh_app;

-- ---------------------------------------------------------------- a request: routed up, or approved at the top
CREATE OR REPLACE FUNCTION before_approval_request_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE d documents%ROWTYPE; who uuid := app_user_id();
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF pg_trigger_depth() > 1 AND OLD.status IN ('withdrawn', 'rejected') THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'An approval request is never deleted. Withdraw it instead.';
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.requested_by := coalesce(who, NEW.requested_by); NEW.requested_at := now();
    NEW.status := 'pending'; NEW.decided_by := NULL; NEW.decided_at := NULL; NEW.reason := NULL; NEW.payment_id := NULL; NEW.done_at := NULL; NEW.auto_approved := false;
    IF NEW.document_id IS NOT NULL THEN
      SELECT * INTO d FROM documents WHERE id = NEW.document_id;
      IF d.id IS NULL OR d.company_id <> NEW.company_id THEN RAISE EXCEPTION 'That belongs to a different company.'; END IF;
      IF d.status <> 'draft' OR d.type::text <> NEW.kind THEN RAISE EXCEPTION 'Only drafts are sent for approval.'; END IF;
      NEW.amount := d.gross_total; NEW.contact_id := d.contact_id;
    ELSIF NOT EXISTS (SELECT 1 FROM contacts WHERE id = NEW.contact_id AND company_id = NEW.company_id) THEN
      RAISE EXCEPTION 'That belongs to a different company.';
    END IF;
    -- The hierarchy: a person of the company must be in the line; the top of the line approves their own request automatically.
    IF who IS NOT NULL AND approval_hierarchy_on(NEW.company_id) AND approval_is_client_member(NEW.company_id, who) THEN
      IF NOT approval_governed(NEW.company_id, who) THEN
        RAISE EXCEPTION 'You are not in the approval line yet. Ask your Administrator to place you.';
      END IF;
      IF approval_is_top(NEW.company_id, who) THEN
        NEW.status := 'approved'; NEW.decided_by := who; NEW.decided_at := now(); NEW.auto_approved := true;
      END IF;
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
    IF who IS NOT NULL THEN
      IF approval_governed(NEW.company_id, OLD.requested_by) THEN
        IF NOT (approval_above(NEW.company_id, OLD.requested_by, who) OR app_has_role(NEW.company_id, ARRAY['partner', 'reviewer']::user_role[])) THEN
          RAISE EXCEPTION 'Only the person above the one who sent this decides it.';
        END IF;
      ELSE
        IF NOT app_can_approve(NEW.company_id) THEN RAISE EXCEPTION 'Your role does not allow approving.'; END IF;
        IF NOT app_may_decide(NEW.company_id, NEW.kind) THEN RAISE EXCEPTION 'You are not one of the people chosen to decide this kind of approval.'; END IF;
      END IF;
    END IF;
    IF NEW.status = 'rejected' AND btrim(coalesce(NEW.reason, '')) = '' THEN RAISE EXCEPTION 'Give a reason for rejecting.'; END IF;
    NEW.decided_by := who; NEW.decided_at := now();
  ELSIF OLD.status IN ('pending', 'approved') AND NEW.status = 'withdrawn' THEN
    IF who IS NOT NULL AND who <> OLD.requested_by AND NOT app_can_approve(NEW.company_id) AND NOT approval_above(NEW.company_id, OLD.requested_by, who) THEN
      RAISE EXCEPTION 'Only the person who sent it, or an approver, withdraws it.';
    END IF;
  ELSIF OLD.status = 'approved' AND NEW.status = 'done' AND pg_trigger_depth() > 1 THEN
    NEW.done_at := now();
  ELSE
    RAISE EXCEPTION 'An approval request cannot move from % to %.', OLD.status, NEW.status;
  END IF;
  RETURN NEW;
END $$;

-- The people above the requester may update (decide or withdraw) even when their own title does not carry "may approve".
DROP POLICY approval_requests_update ON approval_requests;
CREATE POLICY approval_requests_update ON approval_requests FOR UPDATE
  USING (app_has_role(company_id, posting_roles()) OR app_can_approve(company_id) OR approval_above(company_id, requested_by, app_user_id()))
  WITH CHECK (company_id = ANY (app_company_ids()));
