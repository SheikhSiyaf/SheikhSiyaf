-- 0110 ZATCA Production is open for every company by default (the host switch ZATCA_PRODUCTION stays the one real gate), and the owner's
-- per-company switch (0105) becomes a way to STOP one company. Changing it is still the platform owner's alone.
ALTER TABLE einvoice_settings ALTER COLUMN production_allowed SET DEFAULT true;
UPDATE einvoice_settings SET production_allowed = true WHERE NOT production_allowed;

CREATE OR REPLACE FUNCTION before_einvoice_settings_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.company_id <> OLD.company_id THEN RAISE EXCEPTION 'That belongs to a different company.'; END IF;
  -- A company's own people can never stop or start it: a new row must carry the default (open), and an existing row's value cannot change.
  IF (TG_OP = 'INSERT' AND NOT NEW.production_allowed) OR (TG_OP = 'UPDATE' AND NEW.production_allowed IS DISTINCT FROM OLD.production_allowed) THEN
    IF app_user_id() IS NOT NULL AND NOT app_is_owner() THEN RAISE EXCEPTION 'Only the platform owner can do this.'; END IF;
  END IF;
  NEW.updated_by := coalesce(app_user_id(), NEW.updated_by); NEW.updated_at := now();
  RETURN NEW;
END $$;

-- The owner's list: a company with no settings row yet is open, like the default.
CREATE OR REPLACE FUNCTION owner_einvoice_companies() RETURNS TABLE (
  company_id uuid, company_name text, firm_name text, enabled boolean, production_allowed boolean,
  devices_simulation integer, devices_production integer)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT app_is_owner() THEN RAISE EXCEPTION 'Only the platform owner can do this.'; END IF;
  RETURN QUERY
  SELECT c.id, c.name, f.name,
         COALESCE(s.enabled, false), COALESCE(s.production_allowed, true),
         (SELECT count(*)::int FROM einvoice_devices d WHERE d.company_id = c.id AND d.environment = 'simulation' AND d.status = 'active'),
         (SELECT count(*)::int FROM einvoice_devices d WHERE d.company_id = c.id AND d.environment = 'production' AND d.status = 'active')
  FROM companies c
  JOIN firms f ON f.id = c.firm_id
  LEFT JOIN einvoice_settings s ON s.company_id = c.id
  WHERE c.country = 'SA' AND c.status = 'active' AND f.removed_at IS NULL
  ORDER BY COALESCE(s.production_allowed, true), c.name;
END $$;
