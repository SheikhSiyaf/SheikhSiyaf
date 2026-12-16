-- 0172 Company settings move to the Administrator.
-- In a company that runs its own books, the settings (logo, stamp, address, document defaults, extra fields, menu, bank
-- details) used to sit in the books for everyone to open. They now belong to the company Administrator, in the
-- Administrator console, together with numbering, notifications and security.
--
-- The Administrator of such a company is a separate login with no memberships (see 0171), so each settings table gets
-- the same narrow door: app_company_admin(company_id) may read and write that company's own rows, nothing else.

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['company_branding', 'company_logos', 'company_logo_files', 'company_stamps', 'company_stamp_files',
                           'company_document_settings', 'company_document_fields', 'company_menu', 'company_bank_details'] LOOP
    EXECUTE format('CREATE POLICY %I ON %I FOR SELECT USING (app_company_admin(company_id))', t || '_admin_read', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR INSERT WITH CHECK (app_company_admin(company_id))', t || '_admin_insert', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR UPDATE USING (app_company_admin(company_id)) WITH CHECK (app_company_admin(company_id))', t || '_admin_update', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['company_logos', 'company_logo_files', 'company_stamps', 'company_stamp_files'] LOOP
    EXECUTE format('CREATE POLICY %I ON %I FOR DELETE USING (app_company_admin(company_id))', t || '_admin_delete', t);
  END LOOP;
END $$;

-- ------------------------------------------------------------------ numbering
-- The next number of each document type. It can only go UP: a number is never reused, so the sequence stays unique
-- (and, for e-invoices, ZATCA's own counter and hash chain are not touched).
CREATE FUNCTION company_numbering(p_company uuid) RETURNS TABLE (type text, next_no int)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT k.type, coalesce(s.next_no, 1)
  FROM unnest(ARRAY['invoice', 'quotation', 'credit_note', 'debit_note', 'purchase_order', 'bill', 'supplier_credit', 'receipt', 'payment']) WITH ORDINALITY AS k(type, o)
  LEFT JOIN document_sequences s ON s.company_id = p_company AND s.type = k.type
  WHERE app_company_admin(p_company) OR app_is_company_admin(p_company)
  ORDER BY k.o
$$;

CREATE FUNCTION company_raise_numbering(p_company uuid, p_type text, p_next int) RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE cur int;
BEGIN
  IF NOT (app_company_admin(p_company) OR app_is_company_admin(p_company)) THEN
    RAISE EXCEPTION 'Only the company Administrator can do this.' USING ERRCODE = '42501';
  END IF;
  IF p_type <> ALL (ARRAY['invoice', 'quotation', 'credit_note', 'debit_note', 'purchase_order', 'bill', 'supplier_credit', 'receipt', 'payment']) THEN
    RAISE EXCEPTION 'Unknown document type.' USING ERRCODE = '22023';
  END IF;
  SELECT coalesce(max(next_no), 1) INTO cur FROM document_sequences WHERE company_id = p_company AND type = p_type;
  IF p_next IS NULL OR p_next <= cur OR p_next > 99999999 THEN
    RAISE EXCEPTION 'The next number can only be raised.' USING ERRCODE = '22023';
  END IF;
  INSERT INTO document_sequences (company_id, type, next_no) VALUES (p_company, p_type, p_next)
  ON CONFLICT (company_id, type) DO UPDATE SET next_no = excluded.next_no;
  RETURN p_next;
END $$;

-- ------------------------------------------------------------------ notifications
-- Who is emailed when a ZATCA certificate is about to end or e-invoices are waiting. Until the Administrator saves a
-- choice, both stay on and go to the same people as before (einvoice_warning_recipients).
CREATE TABLE company_notify_prefs (
  company_id    uuid PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
  cert_expiry   boolean NOT NULL DEFAULT true,
  einvoice_wait boolean NOT NULL DEFAULT true,
  extra_emails  text[]  NOT NULL DEFAULT '{}' CHECK (cardinality(extra_emails) <= 5),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE company_notify_prefs ENABLE ROW LEVEL SECURITY;
CREATE POLICY company_notify_prefs_read ON company_notify_prefs FOR SELECT USING (app_company_admin(company_id) OR app_is_company_admin(company_id));
CREATE POLICY company_notify_prefs_ins ON company_notify_prefs FOR INSERT WITH CHECK (app_company_admin(company_id) OR app_is_company_admin(company_id));
CREATE POLICY company_notify_prefs_upd ON company_notify_prefs FOR UPDATE USING (app_company_admin(company_id) OR app_is_company_admin(company_id))
  WITH CHECK (app_company_admin(company_id) OR app_is_company_admin(company_id));
GRANT SELECT, INSERT, UPDATE ON company_notify_prefs TO nusuh_app;

-- The mail sender's list: the usual people, plus the extra addresses, unless that kind of email is switched off.
CREATE FUNCTION einvoice_notify_recipients(p_company uuid, p_event text) RETURNS TABLE (name text, email text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT r.name, r.email FROM einvoice_warning_recipients(p_company) r
  WHERE app_user_id() IS NULL
    AND coalesce((SELECT CASE p_event WHEN 'cert' THEN p.cert_expiry ELSE p.einvoice_wait END FROM company_notify_prefs p WHERE p.company_id = p_company), true)
  UNION
  SELECT x, x FROM company_notify_prefs p, unnest(p.extra_emails) AS x
  WHERE app_user_id() IS NULL AND p.company_id = p_company
    AND (CASE p_event WHEN 'cert' THEN p.cert_expiry ELSE p.einvoice_wait END)
$$;
REVOKE ALL ON FUNCTION einvoice_notify_recipients(uuid, text) FROM PUBLIC;

-- ------------------------------------------------------------------ security
-- The people of the Administrator's own customer with their two-step sign-in and last sign-in. No secrets.
CREATE FUNCTION admin_security_people() RETURNS TABLE (id uuid, name text, email text, kind text, status text, two_factor boolean, last_login timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT u.id, u.full_name, u.email::text, u.kind::text, u.status::text, u.totp_enabled_at IS NOT NULL, l.at
  FROM users u LEFT JOIN user_last_login l ON l.user_id = u.id
  WHERE app_is_admin() AND u.firm_id = app_firm_id() AND u.removed_at IS NULL
  ORDER BY u.full_name
$$;

REVOKE ALL ON FUNCTION company_numbering(uuid), company_raise_numbering(uuid, text, int), admin_security_people() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION company_numbering(uuid), company_raise_numbering(uuid, text, int), admin_security_people() TO nusuh_app;
GRANT EXECUTE ON FUNCTION einvoice_notify_recipients(uuid, text) TO nusuh_app;
