-- 0135 Owner Settings: Profile (display name), Password, Notifications (what reaches the owner by email) and one Change history.
--
-- Everything here is a function that works for the signed-in person only (or, for history and alerts, the platform owner
-- only). Passwords are hashed by the server before they get here; this file never sees one.

/** Which alert emails each owner wants. A missing row means the default (see owner_notify_defaults). */
CREATE TABLE owner_notify_prefs (
  user_id      uuid NOT NULL REFERENCES users(id),
  key          text NOT NULL CHECK (key IN ('payment_waiting', 'support_waiting', 'trial_ending', 'zatca_error', 'health_bad')),
  enabled      boolean NOT NULL,
  last_sent_at timestamptz,
  PRIMARY KEY (user_id, key)
);
ALTER TABLE owner_notify_prefs ENABLE ROW LEVEL SECURITY;   -- no policy, no grant: only the functions below

CREATE FUNCTION owner_notify_default(p_key text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT p_key <> 'trial_ending'
$$;

CREATE FUNCTION own_notify_get() RETURNS TABLE (key text, enabled boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT app_is_owner() THEN RAISE EXCEPTION 'Only the platform owner can do this.'; END IF;
  RETURN QUERY SELECT k.k, coalesce(p.enabled, owner_notify_default(k.k))
    FROM unnest(ARRAY['payment_waiting', 'support_waiting', 'trial_ending', 'zatca_error', 'health_bad']) WITH ORDINALITY AS k(k, o)
    LEFT JOIN owner_notify_prefs p ON p.user_id = app_user_id() AND p.key = k.k ORDER BY k.o;
END $$;

CREATE FUNCTION own_notify_set(p_key text, p_enabled boolean) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT app_is_owner() THEN RAISE EXCEPTION 'Only the platform owner can do this.'; END IF;
  IF p_key NOT IN ('payment_waiting', 'support_waiting', 'trial_ending', 'zatca_error', 'health_bad') THEN RAISE EXCEPTION 'Unknown notification.'; END IF;
  INSERT INTO owner_notify_prefs (user_id, key, enabled) VALUES (app_user_id(), p_key, coalesce(p_enabled, false))
    ON CONFLICT (user_id, key) DO UPDATE SET enabled = EXCLUDED.enabled;
END $$;

/** The active platform owners (for the hourly alert job, which has no signed-in person). */
CREATE FUNCTION owner_alert_targets() RETURNS TABLE (id uuid) LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT u.id FROM users u WHERE u.kind = 'owner' AND u.status = 'active'
$$;

/** Of the alerts that are true right now, the ones this owner asked for and has not had in the last 24 hours; marks them sent. */
CREATE FUNCTION owner_alert_claim(p_keys text[]) RETURNS text[]
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE k text; out text[] := '{}'; uid uuid := app_user_id();
BEGIN
  IF NOT app_is_owner() THEN RAISE EXCEPTION 'Only the platform owner can do this.'; END IF;
  FOREACH k IN ARRAY coalesce(p_keys, '{}') LOOP
    CONTINUE WHEN NOT coalesce((SELECT p.enabled FROM owner_notify_prefs p WHERE p.user_id = uid AND p.key = k), owner_notify_default(k));
    CONTINUE WHEN EXISTS (SELECT 1 FROM owner_notify_prefs p WHERE p.user_id = uid AND p.key = k AND p.last_sent_at > now() - interval '24 hours');
    INSERT INTO owner_notify_prefs (user_id, key, enabled, last_sent_at) VALUES (uid, k, owner_notify_default(k), now())
      ON CONFLICT (user_id, key) DO UPDATE SET last_sent_at = now();
    out := out || k;
  END LOOP;
  RETURN out;
END $$;

/** One alert email to the owner's own addresses (sign-in email, and the backup email once verified). */
CREATE FUNCTION owner_queue_alert(p_subject text, p_text text, p_html text) RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE u users%ROWTYPE; a text; n int := 0;
BEGIN
  SELECT * INTO u FROM users WHERE id = app_user_id() AND kind = 'owner' AND status = 'active';
  IF NOT FOUND THEN RAISE EXCEPTION 'Only the platform owner can do this.'; END IF;
  FOR a IN SELECT x FROM unnest(ARRAY[u.email, CASE WHEN u.backup_email_verified_at IS NOT NULL THEN u.backup_email END]) AS x WHERE x IS NOT NULL LOOP
    INSERT INTO email_outbox (firm_id, kind, to_email, to_name, subject, body_text, body_html, created_by)
    VALUES (u.firm_id, 'notice', lower(a), u.full_name, p_subject, p_text, p_html, u.id);
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;

/** Profile: the name other people at Nusuh Books see. The role is set by another owner, never here. */
CREATE FUNCTION own_profile_set(p_name text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE n text := btrim(coalesce(p_name, ''));
BEGIN
  IF app_user_id() IS NULL THEN RAISE EXCEPTION 'Please sign in.'; END IF;
  IF char_length(n) < 2 OR char_length(n) > 120 THEN RAISE EXCEPTION 'Enter your name (2 to 120 characters).'; END IF;
  UPDATE users SET full_name = n WHERE id = app_user_id() AND status = 'active';
END $$;

/** Password: stores the new hash and ends every other sign-in of this person (the server signs this browser in again). */
CREATE FUNCTION own_password_set(p_hash text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF app_user_id() IS NULL THEN RAISE EXCEPTION 'Please sign in.'; END IF;
  IF p_hash IS NULL OR p_hash = '' THEN RAISE EXCEPTION 'Enter a new password.'; END IF;
  WITH gone AS (DELETE FROM trusted_devices WHERE user_id = app_user_id())
  UPDATE users SET password_hash = p_hash, session_version = session_version + 1, trust_epoch = trust_epoch + 1
   WHERE id = app_user_id() AND status = 'active';
END $$;

/** Change history: every change to platform settings in one list (prices, bank details, ZATCA Production), newest first. */
CREATE FUNCTION owner_change_history() RETURNS TABLE (at timestamptz, by_name text, setting text, detail jsonb, reason text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT app_is_owner() THEN RAISE EXCEPTION 'Only the platform owner can do this.'; END IF;
  RETURN QUERY
  SELECT * FROM (
    SELECT c.at, (SELECT full_name FROM users WHERE id = c.changed_by), 'prices'::text,
           jsonb_build_object('before', c.before, 'after', c.after), c.reason
      FROM plan_price_changes c
    UNION ALL
    SELECT b.requested_at, (SELECT full_name FROM users WHERE id = b.requested_by), 'bank'::text,
           jsonb_build_object('state', b.state, 'bank', b.bank), NULL::text
      FROM subpay.bank_changes b
    UNION ALL
    SELECT a.at, (SELECT full_name FROM users WHERE id = a.user_id), 'zatca'::text,
           jsonb_build_object('company', (SELECT name FROM companies WHERE id = a.company_id),
                              'before', (a.detail->'before'->>'production_allowed')::boolean, 'after', (a.detail->'after'->>'production_allowed')::boolean), NULL::text
      FROM audit_log a
     WHERE a.table_name = 'einvoice_settings' AND a.action = 'update'
       AND (a.detail->'before'->>'production_allowed') IS DISTINCT FROM (a.detail->'after'->>'production_allowed')
  ) h ORDER BY 1 DESC LIMIT 100;
END $$;

REVOKE ALL ON FUNCTION owner_notify_default(text), own_notify_get(), own_notify_set(text, boolean), owner_alert_targets(), owner_alert_claim(text[]),
  owner_queue_alert(text, text, text), own_profile_set(text), own_password_set(text), owner_change_history() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION owner_notify_default(text), own_notify_get(), own_notify_set(text, boolean), owner_alert_targets(), owner_alert_claim(text[]),
  owner_queue_alert(text, text, text), own_profile_set(text), own_password_set(text), owner_change_history() TO nusuh_app;
