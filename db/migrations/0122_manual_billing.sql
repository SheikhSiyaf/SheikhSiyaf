-- 0113 Manual customer invoicing. Until now a daily job made each customer's invoice by itself; a voided invoice could not be billed again
-- because the schedule had already moved on. Now the owner makes every customer invoice by hand, with the lines and a discount (a percentage,
-- an amount, or both), and a voided invoice's period can be invoiced again. The automatic job stays able to cancel a subscription at the end
-- of its period and to mark overdue customers as past due; it does not create invoices unless the owner turns automatic invoicing on.
ALTER TABLE billing_settings ADD COLUMN auto_invoicing boolean NOT NULL DEFAULT false;
COMMENT ON COLUMN billing_settings.auto_invoicing IS 'When false (the default) billing_run never creates invoices: the owner makes them by hand with billing_create_invoice().';

-- p_firm: the one customer whose first invoice is made now because its purchase was just confirmed (money already received).
DROP FUNCTION billing_run(date);
CREATE FUNCTION billing_run(p_day date, p_firm uuid DEFAULT NULL)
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
      IF NOT st.auto_invoicing AND s.firm_id IS DISTINCT FROM p_firm THEN EXIT; END IF;   -- invoices are made by hand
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
REVOKE ALL ON FUNCTION billing_run(date, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing_run(date, uuid) TO nusuh_app;

-- One invoice, made by the owner. Lines: [{name, quantity, unitPrice}] (amount is worked out here). The discount is a percentage of the
-- subtotal, an amount, or both (percentage first); it can never be more than the subtotal. VAT is on what is left, at the seller's rate.
-- The subscription's schedule is not touched. A voided invoice's period can be invoiced again.
CREATE FUNCTION billing_create_invoice(p_firm uuid, p_start date, p_end date, p_lines jsonb, p_discount_pct numeric, p_discount_amount numeric, p_due date)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE st billing_settings; n int; l jsonb; lines jsonb := '[]'; qty numeric; price numeric; sub numeric := 0; disc numeric; vat numeric; s subscriptions;
        pname text; id uuid; today date := current_date;
BEGIN
  IF NOT app_is_owner() THEN RAISE EXCEPTION 'Only the platform owner can do this.'; END IF;
  IF NOT EXISTS (SELECT 1 FROM owner_tenants() t WHERE t.id = p_firm) THEN RAISE EXCEPTION 'This customer was not found.'; END IF;
  IF p_start IS NULL OR p_end IS NULL OR p_end < p_start THEN RAISE EXCEPTION 'Choose the period of the invoice.'; END IF;
  IF jsonb_typeof(p_lines) <> 'array' OR jsonb_array_length(p_lines) = 0 THEN RAISE EXCEPTION 'Add at least one line.'; END IF;
  FOR l IN SELECT * FROM jsonb_array_elements(p_lines) LOOP
    IF btrim(coalesce(l->>'name', '')) = '' THEN RAISE EXCEPTION 'Every line needs a description.'; END IF;
    qty := (l->>'quantity')::numeric; price := (l->>'unitPrice')::numeric;
    IF qty IS NULL OR qty <= 0 OR price IS NULL OR price < 0 THEN RAISE EXCEPTION 'Quantity must be more than 0 and the price not negative.'; END IF;
    lines := lines || jsonb_build_object('key', 'custom', 'name', btrim(l->>'name'), 'quantity', qty, 'unitPrice', price, 'amount', round(qty * price, 2));
    sub := sub + round(qty * price, 2);
  END LOOP;
  IF sub <= 0 THEN RAISE EXCEPTION 'The invoice total must be more than 0.'; END IF;
  IF coalesce(p_discount_pct, 0) < 0 OR coalesce(p_discount_pct, 0) > 100 OR coalesce(p_discount_amount, 0) < 0 THEN RAISE EXCEPTION 'The discount is not valid.'; END IF;
  disc := round(sub * coalesce(p_discount_pct, 0) / 100, 2) + coalesce(p_discount_amount, 0);
  IF disc > sub THEN RAISE EXCEPTION 'The discount cannot be more than the invoice.'; END IF;
  SELECT * INTO st FROM billing_settings;
  vat := round((sub - disc) * st.vat_rate / 100, 2);
  SELECT * INTO s FROM subscriptions WHERE firm_id = p_firm;
  SELECT p.name INTO pname FROM plans p WHERE p.id = s.plan_id;
  PERFORM pg_advisory_xact_lock(hashtext('billing_run'));
  SELECT count(*) + 1 INTO n FROM billing_invoices WHERE number LIKE 'NB-' || extract(year FROM today)::int || '-%';
  INSERT INTO billing_invoices (firm_id, number, customer_name, plan_name, cycle, period_start, period_end, issued_on, due_on, currency, lines, subtotal, discount, vat_rate, vat, total)
  VALUES (p_firm, 'NB-' || extract(year FROM today)::int || '-' || lpad(n::text, 4, '0'), (SELECT f.name FROM firms f WHERE f.id = p_firm),
          coalesce(pname, 'Invoice'), coalesce(s.cycle, 'yearly'), p_start, p_end, today, greatest(coalesce(p_due, today + st.terms_days), today), st.currency, lines,
          sub, disc, st.vat_rate, vat, sub - disc + vat)
  RETURNING billing_invoices.id INTO id;
  RETURN id;
END $$;
REVOKE ALL ON FUNCTION billing_create_invoice(uuid, date, date, jsonb, numeric, numeric, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing_create_invoice(uuid, date, date, jsonb, numeric, numeric, date) TO nusuh_app;
