-- 0132 Lost phone: turn two-factor off from an e-mailed link.
-- two_factor_lost_info gives the server what it needs to write the e-mail: the person's name and address and a short stamp of the authenticator now on the
-- account. The link carries that stamp; two_factor_turn_off only acts while the stamp still matches, so a link works once (the secret is gone afterwards)
-- and stops working if the authenticator was replaced meanwhile. Clearing the secret also ends every sign-in and every "trusted device"
-- (the session version moves on, db/migrations/0053).
CREATE FUNCTION two_factor_stamp(p_secret_enc text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$ SELECT left(translate(rtrim(encode(sha256(convert_to(p_secret_enc, 'UTF8')), 'base64'), '='), '+/', '-_'), 24) $$;

CREATE FUNCTION two_factor_lost_info(p_user uuid) RETURNS TABLE (full_name text, email text, stamp text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF app_user_id() IS NOT NULL THEN RAISE EXCEPTION 'Only the server does this.'; END IF;
  RETURN QUERY SELECT u.full_name, u.email, two_factor_stamp(u.totp_secret_enc) FROM users u WHERE u.id = p_user AND u.status = 'active' AND u.totp_secret_enc IS NOT NULL;
END $$;

CREATE FUNCTION two_factor_turn_off(p_user uuid, p_stamp text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE n int;
BEGIN
  IF app_user_id() IS NOT NULL THEN RAISE EXCEPTION 'Only the server does this.'; END IF;
  UPDATE users SET totp_secret_enc = NULL, totp_enabled_at = NULL WHERE id = p_user AND status = 'active' AND totp_secret_enc IS NOT NULL AND two_factor_stamp(totp_secret_enc) = p_stamp;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n = 1;
END $$;
REVOKE ALL ON FUNCTION two_factor_stamp(text), two_factor_lost_info(uuid), two_factor_turn_off(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION two_factor_stamp(text), two_factor_lost_info(uuid), two_factor_turn_off(uuid, text) TO nusuh_app;
