-- 0171 The Administrator of a company that runs its own books can connect the company to ZATCA.
-- That Administrator is a separate login that never reaches the books (no memberships). Connecting to ZATCA is a
-- compliance job, not bookkeeping, so it gets its own narrow door here: the company's ZATCA settings (national
-- address) and devices (connect with the one-time password, renew), and the NUMBERS of e-invoices waiting, cleared,
-- reported or rejected. It does not get the e-invoices themselves, their XML, amounts or customers.

-- True for the Administrator working in a customer of kind 'company', for that customer's own company only.
CREATE FUNCTION app_company_admin(p_company uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT app_is_admin() AND EXISTS (
    SELECT 1 FROM companies c JOIN firms f ON f.id = c.firm_id
    WHERE c.id = p_company AND f.id = app_firm_id() AND f.kind = 'company' AND f.status = 'active')
$$;

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['einvoice_settings', 'einvoice_devices'] LOOP
    EXECUTE format('CREATE POLICY %I ON %I FOR SELECT USING (app_company_admin(company_id))', t || '_admin_read', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR INSERT WITH CHECK (app_company_admin(company_id))', t || '_admin_insert', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR UPDATE USING (app_company_admin(company_id)) WITH CHECK (app_company_admin(company_id))', t || '_admin_update', t);
  END LOOP;
END $$;

-- How many e-invoices are in each state: for everyone on the company and for its Administrator. Numbers only.
CREATE FUNCTION einvoice_counts(p_company uuid) RETURNS TABLE (status text, n int)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT e.status::text, count(*)::int FROM einvoices e
  WHERE e.company_id = p_company AND (p_company = ANY (app_company_ids()) OR app_company_admin(p_company))
  GROUP BY e.status
$$;

-- How many e-invoices wait on one device (a renewal must not replace the key under them).
CREATE FUNCTION einvoice_device_waiting(p_device uuid) RETURNS int
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT count(*)::int FROM einvoices e JOIN einvoice_devices d ON d.id = e.device_id
  WHERE e.device_id = p_device AND e.status = 'pending' AND (d.company_id = ANY (app_company_ids()) OR app_company_admin(d.company_id))
$$;

-- Whether the company has started its data migration (ZATCA Production is connected after that).
CREATE FUNCTION go_live_started(p_company uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM go_live g WHERE g.company_id = p_company AND (p_company = ANY (app_company_ids()) OR app_company_admin(p_company)))
$$;

-- The unsent list the Administrator already has, now also for the company's own Administrator.
REVOKE ALL ON FUNCTION app_company_admin(uuid), einvoice_counts(uuid), einvoice_device_waiting(uuid), go_live_started(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_company_admin(uuid), einvoice_counts(uuid), einvoice_device_waiting(uuid), go_live_started(uuid) TO nusuh_app;
