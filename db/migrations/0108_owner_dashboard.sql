-- Owner dashboard and system health (read only). Two functions that only the platform owner can call; they return counts and
-- totals, never a customer's name, email or books. The owner cannot read the other tables directly (row-level security stays as it is).

CREATE FUNCTION owner_overview() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE r jsonb;
BEGIN
  IF NOT app_is_owner() THEN RAISE EXCEPTION 'Only the platform owner can do this.'; END IF;
  SELECT jsonb_build_object(
    'customers', jsonb_build_object(
      'active',      (SELECT count(*) FROM firms WHERE kind <> 'platform' AND removed_at IS NULL AND status = 'active'),
      'suspended',   (SELECT count(*) FROM firms WHERE kind <> 'platform' AND removed_at IS NULL AND status = 'suspended'),
      'firms',       (SELECT count(*) FROM firms WHERE kind = 'firm' AND removed_at IS NULL),
      'direct',      (SELECT count(*) FROM firms WHERE kind = 'company' AND removed_at IS NULL),
      'newLast30',   (SELECT count(*) FROM firms WHERE kind <> 'platform' AND removed_at IS NULL AND created_at > now() - interval '30 days'),
      'companies',   (SELECT count(*) FROM companies WHERE status = 'active'),
      'users',       (SELECT count(*) FROM users WHERE status = 'active' AND kind <> 'owner'),
      'signedInLast7', (SELECT count(DISTINCT user_id) FROM user_last_login WHERE at > now() - interval '7 days')),
    'trials', jsonb_build_object(
      'inTrial',     (SELECT count(*) FROM subscriptions WHERE status = 'trial'),
      'endingIn7',   (SELECT count(*) FROM subscriptions WHERE status = 'trial' AND trial_ends_at <= now() + interval '7 days'),
      'ended',       (SELECT count(*) FROM subscriptions WHERE status = 'trial_ended'),
      'paying',      (SELECT count(*) FROM subscriptions WHERE status = 'active'),
      'pastDue',     (SELECT count(*) FROM subscriptions WHERE status = 'past_due'),
      'cancelled',   (SELECT count(*) FROM subscriptions WHERE status = 'cancelled'),
      'ordersWaiting', (SELECT count(*) FROM trial_orders WHERE status = 'waiting'),
      'convertedLast30', (SELECT count(*) FROM subscriptions WHERE converted_at > now() - interval '30 days'),
      'signupsLast7', (SELECT count(*) FROM signup_requests WHERE created_at > now() - interval '7 days'),
      'signupsUnverified', (SELECT count(*) FROM signup_requests WHERE status = 'pending' AND expires_at > now())),
    'money', coalesce((SELECT jsonb_agg(m ORDER BY m->>'currency') FROM (
      SELECT jsonb_build_object('currency', currency,
        'paidThisMonth', coalesce(sum(total) FILTER (WHERE status = 'paid' AND paid_on >= date_trunc('month', current_date)::date), 0)::numeric(18,2)::text,
        'paidThisYear',  coalesce(sum(total) FILTER (WHERE status = 'paid' AND paid_on >= date_trunc('year', current_date)::date), 0)::numeric(18,2)::text,
        'open',          coalesce(sum(total) FILTER (WHERE status = 'open'), 0)::numeric(18,2)::text,
        'overdue',       coalesce(sum(total) FILTER (WHERE status = 'open' AND due_on < current_date), 0)::numeric(18,2)::text,
        'overdueCount',  count(*) FILTER (WHERE status = 'open' AND due_on < current_date)) AS m
      FROM billing_invoices GROUP BY currency) x), '[]'::jsonb),
    'support', jsonb_build_object(
      'open',   (SELECT count(*) FROM support_threads WHERE status = 'open'),
      'unread', (SELECT count(*) FROM support_threads WHERE status <> 'closed' AND (owner_seen_at IS NULL OR last_message_at > owner_seen_at))),
    'einvoicing', jsonb_build_object(
      'devicesSandbox',    (SELECT count(*) FROM einvoice_devices WHERE status = 'active' AND environment = 'sandbox'),
      'devicesSimulation', (SELECT count(*) FROM einvoice_devices WHERE status = 'active' AND environment = 'simulation'),
      'devicesProduction', (SELECT count(*) FROM einvoice_devices WHERE status = 'active' AND environment = 'production'),
      'companiesProductionAllowed', (SELECT count(*) FROM einvoice_settings WHERE production_allowed),
      'sentLast7',     (SELECT count(*) FROM einvoices WHERE status IN ('cleared', 'reported') AND coalesce(submitted_at, created_at) > now() - interval '7 days'),
      'rejectedLast7', (SELECT count(*) FROM einvoices WHERE status = 'rejected' AND created_at > now() - interval '7 days')),
    'goLive', jsonb_build_object(
      'migrating', (SELECT count(*) FROM go_live WHERE status = 'migrating'),
      'waitingSignOff', (SELECT count(*) FROM go_live WHERE status = 'submitted'),
      'live',      (SELECT count(*) FROM go_live WHERE status = 'live'))
  ) INTO r;
  RETURN r;
END $$;

CREATE FUNCTION owner_health() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE r jsonb;
BEGIN
  IF NOT app_is_owner() THEN RAISE EXCEPTION 'Only the platform owner can do this.'; END IF;
  SELECT jsonb_build_object(
    'database', jsonb_build_object(
      'ok', true,
      'sizeBytes', pg_database_size(current_database()),
      'migrations', (SELECT count(*) FROM schema_migrations),
      'latestMigration', (SELECT max(name) FROM schema_migrations),
      'connections', (SELECT count(*) FROM pg_stat_activity WHERE datname = current_database()),
      'lastAuditAt', (SELECT max(at) FROM audit_log)),
    'email', jsonb_build_object(
      'queued', (SELECT count(*) FROM email_outbox WHERE status IN ('queued', 'sending')),
      'failed', (SELECT count(*) FROM email_outbox WHERE status = 'failed'),
      'oldestQueuedMinutes', (SELECT floor(extract(epoch FROM now() - min(created_at)) / 60)::int FROM email_outbox WHERE status = 'queued')),
    'einvoicing', jsonb_build_object(
      'pending', (SELECT count(*) FROM einvoices WHERE status = 'pending'),
      'rejected', (SELECT count(*) FROM einvoices WHERE status = 'rejected'),
      'oldestPendingMinutes', (SELECT floor(extract(epoch FROM now() - min(created_at)) / 60)::int FROM einvoices WHERE status = 'pending'),
      'certsExpiringSoon', (SELECT count(*) FROM einvoice_devices WHERE status = 'active' AND cert_valid_to IS NOT NULL AND cert_valid_to < now() + interval '30 days')),
    'security', jsonb_build_object(
      'lockedSignIns', (SELECT count(*) FROM auth_locks WHERE until > now())),
    'jobs', coalesce((SELECT jsonb_agg(jsonb_build_object('job', job, 'lastFinishedAt', last_finished_at, 'ok', last_ok, 'runs', runs) ORDER BY job) FROM job_runs), '[]'::jsonb)
  ) INTO r;
  RETURN r;
END $$;

GRANT EXECUTE ON FUNCTION owner_overview(), owner_health() TO nusuh_app;
