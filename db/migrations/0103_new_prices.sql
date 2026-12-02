-- 0103 New prices: a basic package of SAR 6,000 (once), each additional module SAR 2,000 (once), and a maintenance fee of SAR 1,500 a year.
--   - The optional SAR 5,000 implementation (accounts fixation) stays, billed once on the first invoice.
--   - An additional module used to be charged every year; it is now charged ONCE, on the first invoice after the module is in use. The yearly
--     invoice is the maintenance fee (membership) only. subscriptions.modules_billed remembers which modules are already paid for.
--   - Customers who already have modules switched on are marked as paid for them: nobody is charged for a module they already had.
--   - The prices below go on the plan the website and the order use (Owner > Payment settings changes them later). Amounts are before VAT.

ALTER TABLE subscriptions ADD COLUMN modules_billed text[] NOT NULL DEFAULT '{}';

/** The optional modules a customer's active companies have switched on (each once), for any caller inside the billing functions. */
CREATE FUNCTION billing_modules_raw(p_firm uuid) RETURNS text[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT coalesce(array_agg(DISTINCT m ORDER BY m), ARRAY[]::text[]) FROM companies c, unnest(c.modules) m
  WHERE c.firm_id = p_firm AND c.status = 'active' AND m IN ('Inventory', 'Restaurant', 'Rooms', 'Assets', 'Rentals', 'Projects', 'HRM', 'CRM', 'Manpower')
$$;
REVOKE ALL ON FUNCTION billing_modules_raw(uuid) FROM PUBLIC;

-- nobody is charged for a module they already had
UPDATE subscriptions s SET modules_billed = billing_modules_raw(s.firm_id);

-- the prices (plans that are sold yearly: the one the website shows and the one a trial converts to)
UPDATE plans SET setup_price = 6000, implementation_price = 5000, yearly_price = 1500, extra_module_price = 2000 WHERE annual AND active;

CREATE OR REPLACE FUNCTION billing_quote(p_firm uuid, p_start date) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE s subscriptions; p plans; st billing_settings; u record; months int; ec int; eu int; lines jsonb := '[]';
        sub numeric; disc numeric; vat numeric; base numeric; mods int; mlist text[];
BEGIN
  IF NOT billing_can_see(p_firm) THEN RAISE EXCEPTION 'Not allowed.'; END IF;
  SELECT * INTO s FROM subscriptions WHERE firm_id = p_firm;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO p FROM plans WHERE id = s.plan_id;
  SELECT * INTO st FROM billing_settings;
  SELECT * INTO u FROM billing_usage(p_firm);
  months := CASE s.cycle WHEN 'yearly' THEN 12 ELSE 1 END;
  base := CASE s.cycle WHEN 'yearly' THEN p.yearly_price ELSE p.monthly_price END;
  IF p.annual THEN
    IF NOT s.setup_billed AND p.setup_price > 0 THEN
      lines := lines || jsonb_build_object('key', 'software', 'quantity', 1, 'unitPrice', p.setup_price, 'amount', p.setup_price);
    END IF;
    IF NOT s.setup_billed AND s.implementation AND p.implementation_price > 0 THEN
      lines := lines || jsonb_build_object('key', 'implementation', 'quantity', 1, 'unitPrice', p.implementation_price, 'amount', p.implementation_price);
    END IF;
    lines := lines || jsonb_build_object('key', 'membership', 'name', p.name, 'quantity', 1, 'unitPrice', base, 'amount', base);
    -- an additional module is bought once (the maintenance above is what repeats each year): each module in use that is not on an earlier invoice
    mlist := ARRAY(SELECT x FROM unnest(billing_modules_raw(p_firm)) x WHERE NOT (x = ANY (s.modules_billed)) ORDER BY x);
    mods := coalesce(cardinality(mlist), 0);
    IF mods > 0 AND p.extra_module_price > 0 THEN
      lines := lines || jsonb_build_object('key', 'extraModules', 'quantity', mods, 'unitPrice', p.extra_module_price, 'amount', mods * p.extra_module_price,
                                           'once', true, 'modules', to_jsonb(mlist));
    END IF;
  ELSE
    lines := lines || jsonb_build_object('key', 'plan', 'name', p.name, 'quantity', 1, 'unitPrice', base, 'amount', base);
    ec := greatest(0, u.companies - p.included_companies);
    eu := greatest(0, u.users - p.included_users);
    IF ec > 0 AND p.extra_company_price > 0 THEN
      lines := lines || jsonb_build_object('key', 'extraCompanies', 'quantity', ec, 'months', months, 'unitPrice', p.extra_company_price,
                                           'amount', ec * months * p.extra_company_price);
    END IF;
    IF eu > 0 AND p.extra_user_price > 0 THEN
      lines := lines || jsonb_build_object('key', 'extraUsers', 'quantity', eu, 'months', months, 'unitPrice', p.extra_user_price,
                                           'amount', eu * months * p.extra_user_price);
    END IF;
  END IF;
  sub := (SELECT coalesce(sum((l->>'amount')::numeric), 0) FROM jsonb_array_elements(lines) l);
  disc := round(sub * s.discount_pct / 100, 2);
  vat := round((sub - disc) * st.vat_rate / 100, 2);
  RETURN jsonb_build_object(
    'planName', p.name, 'cycle', s.cycle, 'periodStart', p_start,
    'periodEnd', ((p_start + make_interval(months => months)) - interval '1 day')::date,
    'currency', st.currency, 'lines', lines, 'subtotal', sub, 'discount', disc, 'vatRate', st.vat_rate, 'vat', vat, 'total', sub - disc + vat,
    'companies', u.companies, 'users', u.users, 'modules', u.modules, 'includedCompanies', p.included_companies, 'includedUsers', p.included_users);
END $$;

CREATE OR REPLACE FUNCTION billing_run(p_day date)
RETURNS TABLE (invoice_id uuid, firm_id uuid, number text, customer_name text, total numeric, currency char(3), due_on date, period_start date, period_end date)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
#variable_conflict use_column
DECLARE s subscriptions; q jsonb; st billing_settings; n int; b billing_invoices; guard int;
BEGIN
  IF app_user_id() IS NOT NULL AND NOT app_is_owner() THEN RAISE EXCEPTION 'Only the platform owner can do this.'; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('billing_run'));
  SELECT * INTO st FROM billing_settings;
  FOR s IN SELECT * FROM subscriptions WHERE status NOT IN ('cancelled', 'trial', 'trial_ended') AND next_bill_on <= p_day ORDER BY next_bill_on FOR UPDATE LOOP
    guard := 0;
    WHILE s.next_bill_on <= p_day AND guard < 24 LOOP
      guard := guard + 1;
      IF s.cancel_at_period_end THEN
        UPDATE subscriptions SET status = 'cancelled', cancelled_at = coalesce(cancelled_at, now()) WHERE id = s.id;
        EXIT;
      END IF;
      q := billing_quote(s.firm_id, s.next_bill_on);
      SELECT count(*) + 1 INTO n FROM billing_invoices WHERE number LIKE 'NB-' || extract(year FROM p_day)::int || '-%';
      INSERT INTO billing_invoices (firm_id, number, customer_name, plan_name, cycle, period_start, period_end, issued_on, due_on, currency, lines,
                                    subtotal, discount, vat_rate, vat, total)
      VALUES (s.firm_id, 'NB-' || extract(year FROM p_day)::int || '-' || lpad(n::text, 4, '0'),
              (SELECT f.name FROM firms f WHERE f.id = s.firm_id), q->>'planName', s.cycle, s.next_bill_on,
              (q->>'periodEnd')::date, p_day, p_day + st.terms_days, q->>'currency', q->'lines',
              (q->>'subtotal')::numeric, (q->>'discount')::numeric, (q->>'vatRate')::numeric, (q->>'vat')::numeric, (q->>'total')::numeric)
      RETURNING * INTO b;
      invoice_id := b.id; firm_id := b.firm_id; number := b.number; customer_name := b.customer_name; total := b.total; currency := b.currency;
      due_on := b.due_on; period_start := b.period_start; period_end := b.period_end;
      RETURN NEXT;
      s.next_bill_on := (q->>'periodEnd')::date + 1;
      UPDATE subscriptions SET next_bill_on = s.next_bill_on,
                               setup_billed = setup_billed OR EXISTS (SELECT 1 FROM jsonb_array_elements(q->'lines') l WHERE l->>'key' IN ('software', 'implementation')),
                               modules_billed = ARRAY(SELECT DISTINCT x FROM unnest(modules_billed || coalesce((SELECT ARRAY(SELECT jsonb_array_elements_text(l->'modules'))
                                                                                                                 FROM jsonb_array_elements(q->'lines') l WHERE l->>'key' = 'extraModules'), ARRAY[]::text[])) x ORDER BY x)
      WHERE id = s.id;
    END LOOP;
  END LOOP;
  UPDATE subscriptions x SET status = 'past_due'
  WHERE x.status = 'active' AND EXISTS (SELECT 1 FROM billing_invoices b WHERE b.firm_id = x.firm_id AND b.status = 'open' AND b.due_on < p_day);
END $$;

CREATE OR REPLACE FUNCTION trial_order_quote(p_modules text[], p_cleanup boolean) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE d jsonb := public_site_data(); n int := coalesce(cardinality(p_modules), 0); lines jsonb := '[]'; impl numeric; clean numeric; yr numeric; perm numeric;
BEGIN
  SELECT (l->>'amount')::numeric INTO impl FROM jsonb_array_elements(d->'lines') l WHERE l->>'key' = 'implementation';
  SELECT (l->>'amount')::numeric INTO clean FROM jsonb_array_elements(d->'lines') l WHERE l->>'key' = 'cleanup';
  SELECT (l->>'amount')::numeric INTO yr FROM jsonb_array_elements(d->'lines') l WHERE l->>'key' = 'annualCore';
  SELECT (l->>'amount')::numeric INTO perm FROM jsonb_array_elements(d->'lines') l WHERE l->>'key' = 'perModule';
  lines := jsonb_build_array(
    jsonb_build_object('key', 'implementation', 'quantity', 1, 'amount', impl),
    jsonb_build_object('key', 'annualCore', 'quantity', 1, 'amount', yr));
  IF p_cleanup THEN lines := lines || jsonb_build_object('key', 'cleanup', 'quantity', 1, 'amount', clean); END IF;
  IF n > 0 THEN lines := lines || jsonb_build_object('key', 'perModule', 'quantity', n, 'amount', perm * n); END IF;
  RETURN jsonb_build_object('currency', d->>'currency', 'lines', lines,
    'oneTime', impl + CASE WHEN p_cleanup THEN clean ELSE 0 END + perm * n, 'yearly', yr);
END $$;
