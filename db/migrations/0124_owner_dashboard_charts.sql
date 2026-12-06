-- Owner dashboard charts: counts and totals over time and a customer table. Read only, owner only. Revenue is what was paid, before VAT.
-- No journal entry, no invoice line and no customer book is read: only customers, subscriptions, platform invoices and e-invoice statuses.
CREATE FUNCTION owner_dashboard_charts() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE r jsonb;
BEGIN
  IF NOT app_is_owner() THEN RAISE EXCEPTION 'Only the platform owner can do this.'; END IF;
  SELECT jsonb_build_object(
    'months', (SELECT jsonb_agg(to_char(m, 'YYYY-MM') ORDER BY m) FROM generate_series(date_trunc('month', current_date) - interval '11 months', date_trunc('month', current_date), interval '1 month') m),
    'customersByMonth', (SELECT jsonb_agg(jsonb_build_object('month', to_char(m, 'YYYY-MM'),
        'customers', (SELECT count(*) FROM firms WHERE kind <> 'platform' AND removed_at IS NULL AND created_at < m + interval '1 month')) ORDER BY m)
      FROM generate_series(date_trunc('month', current_date) - interval '11 months', date_trunc('month', current_date), interval '1 month') m),
    'revenueByMonth', coalesce((SELECT jsonb_agg(jsonb_build_object('month', to_char(date_trunc('month', paid_on), 'YYYY-MM'), 'plan', plan_name, 'amount', amt) ORDER BY 1, 2)
      FROM (SELECT paid_on, plan_name, sum(total - vat)::numeric(18,2) AS amt FROM billing_invoices
            WHERE status = 'paid' AND paid_on >= date_trunc('month', current_date) - interval '11 months' GROUP BY date_trunc('month', paid_on), paid_on, plan_name) x), '[]'::jsonb),
    'einvoiceDays', (SELECT jsonb_agg(jsonb_build_object('day', to_char(d, 'YYYY-MM-DD'),
        'sent', (SELECT count(*) FROM einvoices WHERE status IN ('cleared', 'reported') AND coalesce(submitted_at, created_at)::date = d::date),
        'rejected', (SELECT count(*) FROM einvoices WHERE status = 'rejected' AND created_at::date = d::date)) ORDER BY d)
      FROM generate_series(current_date - 13, current_date, interval '1 day') d),
    'mrr', coalesce((SELECT sum(CASE WHEN s.cycle = 'yearly' THEN p.yearly_price / 12 ELSE p.monthly_price END * (1 - s.discount_pct / 100))::numeric(18,2)
      FROM subscriptions s JOIN plans p ON p.id = s.plan_id WHERE s.status IN ('active', 'past_due')), 0),
    'customers', coalesce((SELECT jsonb_agg(c ORDER BY (c->>'monthly')::numeric DESC, c->>'name') FROM (
      SELECT jsonb_build_object('id', f.id, 'name', f.name, 'kind', f.kind, 'status', f.status,
        'plan', p.name, 'subscription', s.status,
        'monthly', coalesce(CASE WHEN s.status IN ('active', 'past_due') THEN (CASE WHEN s.cycle = 'yearly' THEN p.yearly_price / 12 ELSE p.monthly_price END * (1 - s.discount_pct / 100)) END, 0)::numeric(18,2),
        'zatca', CASE
          WHEN EXISTS (SELECT 1 FROM einvoices i JOIN companies c ON c.id = i.company_id WHERE c.firm_id = f.id AND i.status = 'rejected') THEN 'error'
          WHEN EXISTS (SELECT 1 FROM einvoice_devices d JOIN companies c ON c.id = d.company_id WHERE c.firm_id = f.id AND d.status = 'active' AND d.environment = 'production') THEN 'production'
          WHEN EXISTS (SELECT 1 FROM einvoice_devices d JOIN companies c ON c.id = d.company_id WHERE c.firm_id = f.id AND d.status = 'active') THEN 'simulation'
          ELSE 'none' END) AS c
      FROM firms f LEFT JOIN subscriptions s ON s.firm_id = f.id LEFT JOIN plans p ON p.id = s.plan_id
      WHERE f.kind <> 'platform' AND f.removed_at IS NULL) q), '[]'::jsonb)
  ) INTO r;
  RETURN r;
END $$;
GRANT EXECUTE ON FUNCTION owner_dashboard_charts() TO nusuh_app;
