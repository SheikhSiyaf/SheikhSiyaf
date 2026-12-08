-- 0131 Sign-up: the account first, the company second.
-- A visitor now gives only a name, e-mail and password. Opening the e-mail link CONFIRMS the address (it creates nothing yet) and leads to the
-- "Your company" step: company name and registration number. Only then are the customer, company, books, user and the 15-day trial made, in one
-- transaction as before, so the trial clock starts when the company exists and nobody ends up with an empty account (an unfinished request is
-- simply removed by signup_cleanup after a week). The one-trial-per-registration-number rule moves to the company step.
ALTER TABLE signup_requests ALTER COLUMN company_name DROP NOT NULL;
ALTER TABLE signup_requests ALTER COLUMN country DROP NOT NULL;
ALTER TABLE signup_requests ALTER COLUMN city DROP NOT NULL;
ALTER TABLE signup_requests ADD COLUMN confirmed_at timestamptz;

/** The e-mail link was opened: the address is proven. Nothing is created; the request stays pending until the company step. Safe to repeat. */
CREATE FUNCTION signup_confirm(p_token_hash text) RETURNS TABLE (full_name text, lang text, outcome text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE r signup_requests;
BEGIN
  IF NOT (app_user_id() IS NULL OR app_is_owner()) THEN RAISE EXCEPTION 'Only the server does this.'; END IF;
  SELECT * INTO r FROM signup_requests WHERE token_hash = p_token_hash FOR UPDATE;
  IF NOT FOUND OR r.status <> 'pending' THEN
    INSERT INTO signup_events (kind) VALUES ('bad_token');
    outcome := 'bad'; RETURN NEXT; RETURN;
  END IF;
  IF r.expires_at < now() THEN
    INSERT INTO signup_events (kind, email_domain, email_key, ip_key) VALUES ('expired_token', split_part(r.email, '@', 2), r.email_key, r.ip_key);
    outcome := 'expired'; RETURN NEXT; RETURN;
  END IF;
  IF r.confirmed_at IS NULL THEN
    UPDATE signup_requests SET confirmed_at = now(), expires_at = now() + interval '24 hours' WHERE id = r.id;   -- a day to finish the company step
  END IF;
  full_name := r.full_name; lang := r.lang; outcome := 'ok';
  RETURN NEXT;
END $$;

/** The company step: records the company on a confirmed request after checking the registration number is not already a customer or an earlier trial. */
CREATE FUNCTION signup_set_company(p_token_hash text, p_company text, p_country text, p_city text, p_cr text, p_cr_key text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE r signup_requests;
BEGIN
  IF NOT (app_user_id() IS NULL OR app_is_owner()) THEN RAISE EXCEPTION 'Only the server does this.'; END IF;
  SELECT * INTO r FROM signup_requests WHERE token_hash = p_token_hash FOR UPDATE;
  IF NOT FOUND OR r.status <> 'pending' OR r.confirmed_at IS NULL THEN RETURN 'bad'; END IF;
  IF r.expires_at < now() THEN RETURN 'expired'; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('signup-cr:' || p_cr_key));
  IF EXISTS (SELECT 1 FROM trial_fingerprints WHERE cr_key = p_cr_key) OR EXISTS (SELECT 1 FROM companies WHERE cr_number = p_cr)
     OR EXISTS (SELECT 1 FROM signup_requests s WHERE s.cr_key = p_cr_key AND s.status = 'pending' AND s.id <> r.id) THEN
    INSERT INTO signup_events (kind, email_domain, email_key, company_name, country, ip_key) VALUES ('blocked_org_used', split_part(r.email, '@', 2), r.email_key, p_company, p_country, r.ip_key);
    RETURN 'org_used';
  END IF;
  UPDATE signup_requests SET company_name = btrim(p_company), country = p_country, city = btrim(p_city), cr_number = p_cr, cr_key = p_cr_key WHERE id = r.id;
  RETURN 'ok';
END $$;

REVOKE ALL ON FUNCTION signup_confirm(text), signup_set_company(text, text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION signup_confirm(text), signup_set_company(text, text, text, text, text, text) TO nusuh_app;
