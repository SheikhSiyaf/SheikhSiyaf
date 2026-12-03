-- 0115 ZATCA Production: the platform owner can allow (or stop) it for every Saudi company at once, as well as for one (0105).
-- Allowing a company is only the second of the gates: the host switch ZATCA_PRODUCTION must also be on, and the company's own administrator
-- must still connect a device with a code from ZATCA. Nothing here talks to ZATCA. Only the platform owner can run it; the change is audited
-- row by row (einvoice_settings keeps its audit trigger).
CREATE FUNCTION set_einvoice_production_allowed_all(p_allowed boolean) RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE n int := 0; c uuid;
BEGIN
  IF app_user_id() IS NOT NULL AND NOT app_is_owner() THEN RAISE EXCEPTION 'Only the platform owner can do this.'; END IF;
  FOR c IN SELECT id FROM companies WHERE country = 'SA' LOOP
    INSERT INTO einvoice_settings (company_id, production_allowed) VALUES (c, p_allowed)
      ON CONFLICT (company_id) DO UPDATE SET production_allowed = p_allowed WHERE einvoice_settings.production_allowed IS DISTINCT FROM p_allowed;
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;
REVOKE ALL ON FUNCTION set_einvoice_production_allowed_all(boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION set_einvoice_production_allowed_all(boolean) TO nusuh_app;

-- How many Saudi companies are allowed, for the owner's screen (counts only).
CREATE FUNCTION einvoice_production_counts() RETURNS TABLE (companies int, allowed int)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF app_user_id() IS NOT NULL AND NOT app_is_owner() THEN RAISE EXCEPTION 'Only the platform owner can do this.'; END IF;
  RETURN QUERY SELECT count(*)::int, count(*) FILTER (WHERE s.production_allowed)::int
    FROM companies c LEFT JOIN einvoice_settings s ON s.company_id = c.id WHERE c.country = 'SA';
END $$;
REVOKE ALL ON FUNCTION einvoice_production_counts() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION einvoice_production_counts() TO nusuh_app;
