-- 0166 The owner's ZATCA board, and connecting a device on a customer's behalf with the customer's consent.
--
-- THE BOARD: owner_einvoicing_board() lists every Saudi company with where its ZATCA connection stands: the device and its environment,
-- when its certificate runs out, how many invoices were accepted or rejected in the last 30 days, how many wait and for how long, and ZATCA's last
-- technical error. Statuses, counts and times only: no invoice numbers, customers or amounts. Only the platform owner may call it.
--
-- CONSENT: connecting needs the one-time code from the customer's own Fatoora account, and the owner then works inside that customer's e-invoicing
-- set-up. That is allowed only while the customer has switched it on (einvoice_support_grants: up to 7 days, switched off by the customer at any
-- time). The work runs as the built-in automatic sender in a new job, 'einvoice_assist', for that one company: the database lets that job write
-- the company's e-invoice device and e-invoice settings and nothing else, and only while a grant is in force. Every step is written to
-- einvoice_assist_log, which the customer can read.

CREATE TABLE einvoice_support_grants (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  uuid NOT NULL REFERENCES companies(id),
  granted_by  uuid NOT NULL REFERENCES users(id),
  granted_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  revoked_at  timestamptz,
  revoked_by  uuid REFERENCES users(id),
  CHECK (expires_at > granted_at AND expires_at <= granted_at + interval '7 days'),
  CHECK ((revoked_at IS NULL) = (revoked_by IS NULL))
);
CREATE INDEX einvoice_support_grants_company ON einvoice_support_grants (company_id, expires_at DESC);

CREATE FUNCTION before_support_grant_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'A support grant is never deleted. Switch it off instead.'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF app_user_id() IS NOT NULL THEN NEW.granted_by := app_user_id(); END IF;
    NEW.granted_at := now(); NEW.revoked_at := NULL; NEW.revoked_by := NULL;
    RETURN NEW;
  END IF;
  -- the only change is switching it off, once
  IF OLD.revoked_at IS NOT NULL THEN RAISE EXCEPTION 'This support grant is already switched off.'; END IF;
  IF NEW.company_id <> OLD.company_id OR NEW.granted_by <> OLD.granted_by OR NEW.granted_at <> OLD.granted_at OR NEW.expires_at <> OLD.expires_at THEN
    RAISE EXCEPTION 'A support grant can only be switched off.';
  END IF;
  IF NEW.revoked_at IS NULL OR NEW.revoked_by IS NULL THEN RAISE EXCEPTION 'A support grant can only be switched off.'; END IF;
  NEW.revoked_at := now();
  IF app_user_id() IS NOT NULL THEN NEW.revoked_by := app_user_id(); END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER einvoice_support_grants_change BEFORE INSERT OR UPDATE OR DELETE ON einvoice_support_grants FOR EACH ROW EXECUTE FUNCTION before_support_grant_change();
CREATE TRIGGER einvoice_support_grants_audit AFTER INSERT OR UPDATE OR DELETE ON einvoice_support_grants FOR EACH ROW EXECUTE FUNCTION audit_row();
ALTER TABLE einvoice_support_grants ENABLE ROW LEVEL SECURITY;
CREATE POLICY einvoice_support_grants_read   ON einvoice_support_grants FOR SELECT USING (company_id = ANY (app_company_ids()));
CREATE POLICY einvoice_support_grants_insert ON einvoice_support_grants FOR INSERT WITH CHECK (app_has_role(company_id, posting_roles()));
CREATE POLICY einvoice_support_grants_update ON einvoice_support_grants FOR UPDATE USING (app_has_role(company_id, posting_roles())) WITH CHECK (app_has_role(company_id, posting_roles()));
GRANT SELECT, INSERT, UPDATE ON einvoice_support_grants TO nusuh_app;

/** Is a customer's support grant in force for this company right now? */
CREATE FUNCTION einvoice_support_active(p_company uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM einvoice_support_grants g WHERE g.company_id = p_company AND g.revoked_at IS NULL AND g.expires_at > now())
$$;
GRANT EXECUTE ON FUNCTION einvoice_support_active(uuid) TO nusuh_app;

-- What the owner did while connecting, readable by the customer. Written only by the assist job, never edited or deleted.
CREATE TABLE einvoice_assist_log (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    uuid NOT NULL REFERENCES companies(id),
  grant_id      uuid REFERENCES einvoice_support_grants(id),
  performed_by  uuid NOT NULL REFERENCES users(id),
  action        text NOT NULL CHECK (action IN ('connect', 'finish')),
  environment   text,
  outcome       text NOT NULL CHECK (outcome IN ('ok', 'failed')),
  detail        text,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX einvoice_assist_log_company ON einvoice_assist_log (company_id, created_at DESC);
CREATE FUNCTION before_assist_log_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'The support log is never changed or deleted.'; END IF;
  IF NEW.company_id IS DISTINCT FROM app_system_company() OR current_setting('app.system_job', true) IS DISTINCT FROM 'einvoice_assist' THEN
    RAISE EXCEPTION 'Only the owner''s connecting session writes the support log.';
  END IF;
  NEW.created_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER einvoice_assist_log_change BEFORE INSERT OR UPDATE OR DELETE ON einvoice_assist_log FOR EACH ROW EXECUTE FUNCTION before_assist_log_change();
ALTER TABLE einvoice_assist_log ENABLE ROW LEVEL SECURITY;
CREATE POLICY einvoice_assist_log_read   ON einvoice_assist_log FOR SELECT USING (company_id = ANY (app_company_ids()));
CREATE POLICY einvoice_assist_log_insert ON einvoice_assist_log FOR INSERT WITH CHECK (company_id = app_system_company());
GRANT SELECT, INSERT ON einvoice_assist_log TO nusuh_app;

-- The new job: allowed only while a grant is in force; may write only the e-invoice device and its settings.
CREATE OR REPLACE FUNCTION app_system_company() RETURNS uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v text := nullif(current_setting('app.system_company', true), ''); job text := current_setting('app.system_job', true); cid uuid;
BEGIN
  IF v IS NULL OR v !~ '^[0-9a-fA-F-]{36}$' OR app_user_id() IS NULL THEN RETURN NULL; END IF;
  IF NOT EXISTS (SELECT 1 FROM users WHERE id = app_user_id() AND kind = 'system' AND status = 'active') THEN RETURN NULL; END IF;
  SELECT c.id INTO cid FROM companies c WHERE c.id = v::uuid AND c.status = 'active' AND (
       (job = 'einvoice' AND EXISTS (SELECT 1 FROM einvoice_devices d WHERE d.company_id = c.id AND d.status IN ('active', 'retired')))
    OR (job = 'einvoice_assist' AND einvoice_support_active(c.id))
    OR (job = 'online_payment' AND EXISTS (SELECT 1 FROM payment_settings s WHERE s.company_id = c.id AND s.enabled))
    OR (job = 'recurring' AND EXISTS (SELECT 1 FROM recurring_invoices r WHERE r.company_id = c.id AND r.active))
    OR (job = 'reminders' AND EXISTS (SELECT 1 FROM reminder_settings s WHERE s.company_id = c.id AND s.auto))
    OR (job = 'fx' AND EXISTS (SELECT 1 FROM fx_settings s WHERE s.company_id = c.id AND s.auto_revalue))
    OR (job = 'bank_feed' AND EXISTS (SELECT 1 FROM bank_feeds f WHERE f.company_id = c.id AND f.status IN ('active', 'error'))));
  RETURN cid;
END $$;

CREATE OR REPLACE FUNCTION before_system_write() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE job text := current_setting('app.system_job', true); src text;
BEGIN
  IF app_user_id() IS NULL OR app_user_id() IS DISTINCT FROM system_user_id() THEN RETURN coalesce(NEW, OLD); END IF;
  IF TG_TABLE_NAME = 'journal_entries' AND TG_OP = 'INSERT' THEN src := NEW.source_type; END IF;
  IF job = 'einvoice' AND TG_TABLE_NAME = 'einvoices' AND TG_OP = 'UPDATE' THEN RETURN NEW; END IF;
  IF job = 'einvoice_assist' AND TG_OP IN ('INSERT', 'UPDATE') AND TG_TABLE_NAME IN ('einvoice_devices', 'einvoice_settings') THEN RETURN NEW; END IF;
  IF job = 'online_payment' AND TG_OP = 'INSERT' AND (TG_TABLE_NAME IN ('payments', 'payment_allocations') OR src = 'payment_received') THEN RETURN NEW; END IF;
  IF job = 'recurring' AND (TG_TABLE_NAME IN ('documents', 'document_lines') AND TG_OP IN ('INSERT', 'UPDATE')
       OR TG_TABLE_NAME = 'einvoices' AND TG_OP = 'INSERT' OR TG_TABLE_NAME = 'einvoice_devices' AND TG_OP = 'UPDATE' OR src = 'invoice') THEN RETURN NEW; END IF;
  IF job = 'fx' AND (src = 'fx_revaluation' OR TG_TABLE_NAME = 'accounts' AND TG_OP = 'INSERT') THEN RETURN NEW; END IF;
  IF job = 'bank_feed' AND src = 'bank' THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'The automatic sender only records ZATCA''s answers and online payments.';
END $$;

-- The owner's board. Statuses, counts and times only.
CREATE FUNCTION owner_einvoicing_board() RETURNS TABLE (
  company_id uuid, company text, firm text, enabled boolean, environment text, device_status text, cert_valid_to timestamptz, cert_days_left int,
  accepted_30d int, rejected_30d int, pending int, oldest_pending_hours int, last_error text, last_submitted_at timestamptz,
  support_until timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT app_is_owner() THEN RAISE EXCEPTION 'Only the platform owner can do this.'; END IF;
  RETURN QUERY
  SELECT c.id, c.name, f.name, coalesce(s.enabled, false), d.environment, d.status, d.cert_valid_to,
         CASE WHEN d.status = 'active' AND d.cert_valid_to IS NOT NULL THEN floor(extract(epoch FROM d.cert_valid_to - now()) / 86400)::int END,
         coalesce(x.accepted, 0), coalesce(x.rejected, 0), coalesce(x.pending, 0), x.oldest, x.last_error, x.last_sent,
         (SELECT max(g.expires_at) FROM einvoice_support_grants g WHERE g.company_id = c.id AND g.revoked_at IS NULL AND g.expires_at > now())
  FROM companies c
  JOIN firms f ON f.id = c.firm_id
  LEFT JOIN einvoice_settings s ON s.company_id = c.id
  LEFT JOIN LATERAL (SELECT d1.environment, d1.status, d1.cert_valid_to FROM einvoice_devices d1
                      WHERE d1.company_id = c.id AND d1.status <> 'retired'
                      ORDER BY (d1.status = 'active') DESC, d1.created_at DESC LIMIT 1) d ON true
  LEFT JOIN LATERAL (SELECT count(*) FILTER (WHERE e.status IN ('cleared', 'reported') AND e.created_at > now() - interval '30 days')::int AS accepted,
                            count(*) FILTER (WHERE e.status = 'rejected' AND e.created_at > now() - interval '30 days')::int AS rejected,
                            count(*) FILTER (WHERE e.status = 'pending')::int AS pending,
                            floor(extract(epoch FROM now() - min(e.created_at) FILTER (WHERE e.status = 'pending')) / 3600)::int AS oldest,
                            (SELECT left((SELECT string_agg(m, ' | ') FROM jsonb_array_elements_text(e2.errors) m), 300) FROM einvoices e2
                              WHERE e2.company_id = c.id AND e2.scheme = 'zatca' AND e2.status IN ('pending', 'rejected') AND jsonb_array_length(e2.errors) > 0
                              ORDER BY e2.created_at DESC LIMIT 1) AS last_error,
                            max(e.submitted_at) AS last_sent
                       FROM einvoices e WHERE e.company_id = c.id AND e.scheme = 'zatca') x ON true
  WHERE c.status = 'active' AND c.country = 'SA'
  ORDER BY (coalesce(x.rejected, 0) > 0 OR coalesce(x.pending, 0) > 0) DESC, c.name;
END $$;
GRANT EXECUTE ON FUNCTION owner_einvoicing_board() TO nusuh_app;
