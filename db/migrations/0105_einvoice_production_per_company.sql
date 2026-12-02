-- 0105 ZATCA Production, allowed per company. Until now one host switch (ZATCA_PRODUCTION) decided for every company on the site. Now a company
-- can connect to Production only when the host switch is on AND the platform owner has allowed that company here. Off for everyone by default.
ALTER TABLE einvoice_settings ADD COLUMN production_allowed boolean NOT NULL DEFAULT false;

-- Only the platform owner (or the database owner, with no signed-in user) can change it: not a partner, staff or a client of the company.
CREATE OR REPLACE FUNCTION before_einvoice_settings_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.company_id <> OLD.company_id THEN RAISE EXCEPTION 'That belongs to a different company.'; END IF;
  IF (TG_OP = 'INSERT' AND NEW.production_allowed) OR (TG_OP = 'UPDATE' AND NEW.production_allowed IS DISTINCT FROM OLD.production_allowed) THEN
    IF app_user_id() IS NOT NULL AND NOT app_is_owner() THEN RAISE EXCEPTION 'Only the platform owner can do this.'; END IF;
  END IF;
  NEW.updated_by := coalesce(app_user_id(), NEW.updated_by); NEW.updated_at := now();
  RETURN NEW;
END $$;

-- The platform owner has no row-level access to a company's own rows (and that is not changed), so the one thing the owner may do here is a function.
CREATE FUNCTION set_einvoice_production_allowed(p_company uuid, p_allowed boolean) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF app_user_id() IS NOT NULL AND NOT app_is_owner() THEN RAISE EXCEPTION 'Only the platform owner can do this.'; END IF;
  IF NOT EXISTS (SELECT 1 FROM companies WHERE id = p_company) THEN RAISE EXCEPTION 'That company does not exist.'; END IF;
  INSERT INTO einvoice_settings (company_id, production_allowed) VALUES (p_company, p_allowed)
    ON CONFLICT (company_id) DO UPDATE SET production_allowed = p_allowed;
END $$;
REVOKE ALL ON FUNCTION set_einvoice_production_allowed(uuid, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION set_einvoice_production_allowed(uuid, boolean) TO nusuh_app;
