-- The platform owner's list for switching ZATCA Production on or off per company (0105 made the switch; this lets the owner see where it stands).
-- Read only, owner only. It shows the company name, its registered firm and how many e-invoice devices it has in each place; never an invoice, a key or the books.

CREATE FUNCTION owner_einvoice_companies() RETURNS TABLE (
  company_id uuid, company_name text, firm_name text, enabled boolean, production_allowed boolean,
  devices_simulation integer, devices_production integer)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT app_is_owner() THEN RAISE EXCEPTION 'Only the platform owner can do this.'; END IF;
  RETURN QUERY
  SELECT c.id, c.name, f.name,
         COALESCE(s.enabled, false), COALESCE(s.production_allowed, false),
         (SELECT count(*)::int FROM einvoice_devices d WHERE d.company_id = c.id AND d.environment = 'simulation' AND d.status = 'active'),
         (SELECT count(*)::int FROM einvoice_devices d WHERE d.company_id = c.id AND d.environment = 'production' AND d.status = 'active')
  FROM companies c
  JOIN firms f ON f.id = c.firm_id
  LEFT JOIN einvoice_settings s ON s.company_id = c.id
  WHERE c.country = 'SA' AND c.status = 'active' AND f.removed_at IS NULL
  ORDER BY COALESCE(s.production_allowed, false) DESC, c.name;
END $$;
REVOKE ALL ON FUNCTION owner_einvoice_companies() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION owner_einvoice_companies() TO nusuh_app;
