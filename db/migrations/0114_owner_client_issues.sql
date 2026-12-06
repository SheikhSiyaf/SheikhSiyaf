-- System health: which customers are facing a problem. Owner only; counts per customer, never anyone's books.
-- A customer appears only when at least one count is above zero.
CREATE FUNCTION owner_client_issues() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE r jsonb;
BEGIN
  IF NOT app_is_owner() THEN RAISE EXCEPTION 'Only the platform owner can do this.'; END IF;
  SELECT coalesce(jsonb_agg(x ORDER BY (x->>'total')::int DESC, x->>'name'), '[]'::jsonb) INTO r FROM (
    SELECT jsonb_build_object('id', id, 'name', name, 'failedEmails', fe, 'rejectedInvoices', ri, 'certsExpiring', ce, 'overdueBilling', ob,
      'total', fe + ri + ce + ob) AS x
    FROM (
      SELECT f.id, f.name,
        (SELECT count(*) FROM email_outbox e WHERE e.firm_id = f.id AND e.status = 'failed')::int AS fe,
        (SELECT count(*) FROM einvoices i JOIN companies c ON c.id = i.company_id WHERE c.firm_id = f.id AND i.status = 'rejected')::int AS ri,
        (SELECT count(*) FROM einvoice_devices d JOIN companies c ON c.id = d.company_id WHERE c.firm_id = f.id AND d.status = 'active'
           AND d.cert_valid_to IS NOT NULL AND d.cert_valid_to < now() + interval '30 days')::int AS ce,
        (SELECT count(*) FROM billing_invoices b WHERE b.firm_id = f.id AND b.status = 'open' AND b.due_on < current_date)::int AS ob
      FROM firms f WHERE f.kind <> 'platform' AND f.removed_at IS NULL) q
    WHERE fe + ri + ce + ob > 0) s;
  RETURN r;
END $$;
GRANT EXECUTE ON FUNCTION owner_client_issues() TO nusuh_app;
