-- 0134 Trusted devices, listed.
-- "Trust this device for 30 days" now leaves a row, so Settings can show each device (browser and system, when it was added, last used) and remove one.
-- The cookie (src/auth/trust.ts) carries the row's id; a removed or expired row stops the shortcut at once. "Sign out of all devices" removes every row.
CREATE TABLE trusted_devices (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label        text NOT NULL CHECK (char_length(label) BETWEEN 1 AND 120),
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL
);
CREATE INDEX trusted_devices_user ON trusted_devices (user_id);
ALTER TABLE trusted_devices ENABLE ROW LEVEL SECURITY;   -- no policy and no grant: only the functions below touch it

/** Server, after a correct code with "trust this device": remembers the browser; keeps at most 20 per person (the oldest go first). */
CREATE FUNCTION trusted_device_add(p_user uuid, p_label text, p_days int) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v uuid;
BEGIN
  IF app_user_id() IS NOT NULL THEN RAISE EXCEPTION 'Only the server does this.'; END IF;
  DELETE FROM trusted_devices WHERE user_id = p_user AND expires_at < now();
  INSERT INTO trusted_devices (user_id, label, expires_at) VALUES (p_user, left(btrim(p_label), 120), now() + make_interval(days => p_days)) RETURNING id INTO v;
  DELETE FROM trusted_devices WHERE id IN (SELECT id FROM trusted_devices WHERE user_id = p_user ORDER BY created_at DESC OFFSET 20);
  RETURN v;
END $$;

/** Server, at sign-in: is this device still trusted? (also notes the day it was last used) */
CREATE FUNCTION trusted_device_ok(p_user uuid, p_device uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE n int;
BEGIN
  IF app_user_id() IS NOT NULL THEN RAISE EXCEPTION 'Only the server does this.'; END IF;
  UPDATE trusted_devices SET last_used_at = now() WHERE id = p_device AND user_id = p_user AND expires_at > now();
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n = 1;
END $$;

/** The signed-in person's own list. */
CREATE FUNCTION my_trusted_devices() RETURNS TABLE (id uuid, label text, created_at timestamptz, last_used_at timestamptz, expires_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT d.id, d.label, d.created_at, d.last_used_at, d.expires_at FROM trusted_devices d WHERE d.user_id = app_user_id() AND d.expires_at > now() ORDER BY d.last_used_at DESC
$$;

/** The signed-in person removes one of their own devices. */
CREATE FUNCTION remove_my_trusted_device(p_device uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE n int;
BEGIN
  DELETE FROM trusted_devices WHERE id = p_device AND user_id = app_user_id();
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n = 1;
END $$;

CREATE OR REPLACE FUNCTION sign_out_everywhere() RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  WITH gone AS (DELETE FROM trusted_devices WHERE user_id = app_user_id())
  UPDATE users SET session_version = session_version + 1, trust_epoch = trust_epoch + 1 WHERE id = app_user_id()
$$;
REVOKE ALL ON FUNCTION trusted_device_add(uuid, text, int), trusted_device_ok(uuid, uuid), my_trusted_devices(), remove_my_trusted_device(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION trusted_device_add(uuid, text, int), trusted_device_ok(uuid, uuid), my_trusted_devices(), remove_my_trusted_device(uuid) TO nusuh_app;
