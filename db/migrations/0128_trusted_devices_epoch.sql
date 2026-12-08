-- 0128 Trusted devices: "Sign out of all devices".
-- A trusted device is a signed cookie (src/auth/trust.ts) carrying a stamp of the password, the authenticator and this counter. Raising the counter
-- ends every trusted device at once without anyone keeping a list of browsers. Signing out of one browser does not touch it.
ALTER TABLE users ADD COLUMN trust_epoch integer NOT NULL DEFAULT 1;

CREATE FUNCTION trust_epoch_of(p_user uuid) RETURNS integer
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF app_user_id() IS NOT NULL THEN RAISE EXCEPTION 'Only the server does this.'; END IF;
  RETURN (SELECT trust_epoch FROM users WHERE id = p_user);
END $$;

/** The signed-in person ends every sign-in (all browsers) and every trusted device. */
CREATE FUNCTION sign_out_everywhere() RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  UPDATE users SET session_version = session_version + 1, trust_epoch = trust_epoch + 1 WHERE id = app_user_id()
$$;
REVOKE ALL ON FUNCTION trust_epoch_of(uuid), sign_out_everywhere() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION trust_epoch_of(uuid), sign_out_everywhere() TO nusuh_app;
