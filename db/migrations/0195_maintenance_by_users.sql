-- 0195 Yearly maintenance by number of users.
--   The maintenance fee (SAR 1,500 a year) covers the first 3 users. More users add to it, as a step for each band of users:
--     4 to 6 users: +300     7 to 10 users: +600     11 to 20 users: +1,000     then +1,000 for each further 10 users (21 to 30, 31 to 40, ...).
--   The steps are on the plan (plans.user_tiers, extra_users_block, extra_users_block_price), so the owner can change them later without a release.
--   Users are counted as the billing engine already counts them: the active people of the customer (staff and client users), on the day the yearly invoice is made.
--   Plans that are not annual keep their own extra-user price and are not touched. Amounts are before VAT.
--   New tables: none. Changed: three columns on plans, one new function, and billing_quote (which adds one line).

ALTER TABLE plans
  ADD COLUMN user_tiers               jsonb         NOT NULL DEFAULT '[]'::jsonb,           -- [{"upTo": 3, "extra": 0}, {"upTo": 6, "extra": 300}, ...] in order, extra = on top of the yearly fee
  ADD COLUMN extra_users_block        int           NOT NULL DEFAULT 10 CHECK (extra_users_block > 0),
  ADD COLUMN extra_users_block_price  numeric(12,2) NOT NULL DEFAULT 0 CHECK (extra_users_block_price >= 0),
  ADD CONSTRAINT plans_user_tiers_array CHECK (jsonb_typeof(user_tiers) = 'array');

UPDATE plans SET user_tiers = '[{"upTo":3,"extra":0},{"upTo":6,"extra":300},{"upTo":10,"extra":600},{"upTo":20,"extra":1000}]'::jsonb,
                 extra_users_block = 10, extra_users_block_price = 1000
WHERE annual;

/** The extra yearly amount for a number of users, and the band it falls in: {"extra": 300, "from": 4, "to": 6}. After the last step, each further block adds the block price. */
CREATE FUNCTION maintenance_user_tier(p_users int, p_tiers jsonb, p_block int, p_block_price numeric) RETURNS jsonb
LANGUAGE plpgsql IMMUTABLE SET search_path = public, pg_temp AS $$
DECLARE t jsonb; prev_up int := 0; up int := 0; ex numeric := 0; n int := greatest(coalesce(p_users, 0), 0); blocks int;
BEGIN
  IF p_tiers IS NULL OR jsonb_typeof(p_tiers) <> 'array' OR jsonb_array_length(p_tiers) = 0 THEN RETURN jsonb_build_object('extra', 0, 'from', 1, 'to', n); END IF;
  FOR t IN SELECT x FROM jsonb_array_elements(p_tiers) x ORDER BY (x->>'upTo')::int LOOP
    up := (t->>'upTo')::int; ex := (t->>'extra')::numeric;
    IF n <= up THEN RETURN jsonb_build_object('extra', ex, 'from', prev_up + 1, 'to', up); END IF;
    prev_up := up;
  END LOOP;
  -- past the last step: one more block of users, one more block price
  IF coalesce(p_block, 0) <= 0 THEN RETURN jsonb_build_object('extra', ex, 'from', up + 1, 'to', n); END IF;
  blocks := ceil((n - up)::numeric / p_block)::int;
  RETURN jsonb_build_object('extra', ex + blocks * coalesce(p_block_price, 0), 'from', up + (blocks - 1) * p_block + 1, 'to', up + blocks * p_block);
END $$;
GRANT EXECUTE ON FUNCTION maintenance_user_tier(int, jsonb, int, numeric) TO nusuh_app;

CREATE OR REPLACE FUNCTION billing_quote(p_firm uuid, p_start date) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE s subscriptions; p plans; st billing_settings; u record; months int; ec int; eu int; lines jsonb := '[]';
        sub numeric; disc numeric; vat numeric; base numeric; mods int; mlist text[]; tier jsonb;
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
    -- the yearly maintenance grows with the people who use the software: the fee above covers the first users, and each step up adds its own amount
    IF s.cycle = 'yearly' AND jsonb_array_length(p.user_tiers) > 0 THEN
      tier := maintenance_user_tier(u.users, p.user_tiers, p.extra_users_block, p.extra_users_block_price);
      IF (tier->>'extra')::numeric > 0 THEN
        lines := lines || jsonb_build_object('key', 'maintenanceUsers', 'quantity', u.users, 'unitPrice', (tier->>'extra')::numeric, 'amount', (tier->>'extra')::numeric,
                                             'from', (tier->>'from')::int, 'to', (tier->>'to')::int);
      END IF;
    END IF;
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

-- ---------------------------------------------------------------------------
-- The price a customer is told when it orders has to be the price of its first yearly invoice, which now depends on how many people use the software.
-- order_quote_for() is the order quote (trial_order_quote, unchanged) plus the same users step the invoice adds, for the customer's people today.
-- ---------------------------------------------------------------------------
CREATE FUNCTION order_quote_for(p_firm uuid, p_modules text[], p_cleanup boolean) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE q jsonb := trial_order_quote(p_modules, p_cleanup); p plans; u int; tier jsonb; ex numeric;
BEGIN
  -- the order is priced from the website plan (trial_order_quote reads it), so its users step comes from that plan too
  SELECT x.* INTO p FROM plans x WHERE x.id = (SELECT w.plan_id FROM website_settings w);
  IF NOT FOUND OR NOT p.annual OR jsonb_array_length(p.user_tiers) = 0 THEN RETURN q; END IF;
  -- the same people billing_usage() counts, counted here directly: billing_usage() is for the billing views and refuses a customer's ordinary users
  SELECT count(*)::int INTO u FROM users x WHERE x.firm_id = p_firm AND x.status = 'active' AND x.kind IN ('firm_staff', 'client');
  tier := maintenance_user_tier(u, p.user_tiers, p.extra_users_block, p.extra_users_block_price);
  ex := (tier->>'extra')::numeric;
  IF ex > 0 THEN
    q := jsonb_set(q, '{lines}', (q->'lines') || jsonb_build_object('key', 'maintenanceUsers', 'quantity', u, 'amount', ex, 'from', (tier->>'from')::int, 'to', (tier->>'to')::int));
    q := jsonb_set(q, '{yearly}', to_jsonb((q->>'yearly')::numeric + ex));
  END IF;
  RETURN q;
END $$;
REVOKE ALL ON FUNCTION order_quote_for(uuid, text[], boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION order_quote_for(uuid, text[], boolean) TO nusuh_app;

CREATE OR REPLACE FUNCTION trial_order_place(p_modules text[], p_cleanup boolean) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE f uuid := app_firm_id(); q jsonb; mods text[]; s subscriptions; nid uuid;
BEGIN
  IF app_user_id() IS NULL OR app_is_owner() OR f IS NULL THEN RAISE EXCEPTION 'Not allowed.'; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('trial_order:' || f::text));
  SELECT * INTO s FROM subscriptions WHERE firm_id = f;
  IF NOT FOUND OR s.trial_ends_at IS NULL OR s.converted_at IS NOT NULL THEN RAISE EXCEPTION 'There is nothing to buy: this customer has no trial.'; END IF;
  mods := coalesce(ARRAY(SELECT DISTINCT m FROM unnest(coalesce(p_modules, ARRAY[]::text[])) m ORDER BY m), ARRAY[]::text[]);
  IF NOT (mods <@ ARRAY['Inventory', 'Restaurant', 'Rooms', 'Assets', 'Rentals', 'Projects', 'HRM', 'CRM']) THEN RAISE EXCEPTION 'Choose optional modules from the list.'; END IF;
  q := order_quote_for(f, mods, coalesce(p_cleanup, false));
  UPDATE trial_orders SET status = 'cancelled' WHERE firm_id = f AND status = 'waiting';
  INSERT INTO trial_orders (firm_id, modules, cleanup, currency, lines, one_time_total, yearly_total, placed_by)
  VALUES (f, mods, coalesce(p_cleanup, false), q->>'currency', q->'lines', (q->>'oneTime')::numeric, (q->>'yearly')::numeric, app_user_id()) RETURNING id INTO nid;
  RETURN nid;
END $$;

CREATE OR REPLACE FUNCTION owner_order_paid(p_firm uuid, p_modules text[], p_cleanup boolean, p_reference text, p_paid_on date, p_reason text, p_now timestamptz, p_term_start date)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE o trial_orders; q jsonb; mods text[]; one_company uuid; n int;
BEGIN
  IF NOT app_is_owner() THEN RAISE EXCEPTION 'Only the platform owner can do this.'; END IF;
  IF btrim(coalesce(p_reason, '')) = '' THEN RAISE EXCEPTION 'Say why the trial is changed.'; END IF;
  SELECT * INTO o FROM trial_orders WHERE firm_id = p_firm AND status = 'waiting' FOR UPDATE;
  IF NOT FOUND THEN
    mods := coalesce(ARRAY(SELECT DISTINCT m FROM unnest(coalesce(p_modules, ARRAY[]::text[])) m ORDER BY m), ARRAY[]::text[]);
    IF NOT (mods <@ ARRAY['Inventory', 'Restaurant', 'Rooms', 'Assets', 'Rentals', 'Projects', 'HRM', 'CRM']) THEN RAISE EXCEPTION 'Choose optional modules from the list.'; END IF;
    q := order_quote_for(p_firm, mods, coalesce(p_cleanup, false));
    INSERT INTO trial_orders (firm_id, modules, cleanup, currency, lines, one_time_total, yearly_total, placed_by)
    VALUES (p_firm, mods, coalesce(p_cleanup, false), q->>'currency', q->'lines', (q->>'oneTime')::numeric, (q->>'yearly')::numeric, app_user_id()) RETURNING * INTO o;
  END IF;
  PERFORM trial_convert(p_firm, p_reason, p_now, p_term_start);   -- the same customer, unlocked, all data kept (owner only, recorded)
  UPDATE subscriptions SET implementation = o.cleanup WHERE firm_id = p_firm;
  -- the optional modules: what was not bought is switched off; a company that runs alone also gets what was bought switched on
  SELECT count(*) INTO n FROM companies WHERE firm_id = p_firm AND status = 'active';
  UPDATE companies c SET modules = ARRAY(SELECT m FROM unnest(CASE WHEN n = 1 THEN c.modules || o.modules ELSE c.modules END) m
                                         WHERE m = ANY (o.modules) GROUP BY m ORDER BY m)
  WHERE c.firm_id = p_firm AND c.status = 'active';
  UPDATE trial_orders SET status = 'paid', paid_at = p_now, paid_by = app_user_id(), paid_reference = nullif(btrim(coalesce(p_reference, '')), ''),
    payment_date = coalesce(payment_date, p_paid_on) WHERE id = o.id;
  RETURN o.id;
END $$;

-- What the buy screen shows before an order is placed: the users step for the caller's own customer (null when there is none).
CREATE FUNCTION my_maintenance_users() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE f uuid := app_firm_id();
BEGIN
  IF app_user_id() IS NULL OR app_is_owner() OR f IS NULL THEN RETURN NULL; END IF;
  RETURN (SELECT l FROM jsonb_array_elements(order_quote_for(f, ARRAY[]::text[], false)->'lines') l WHERE l->>'key' = 'maintenanceUsers');
END $$;
REVOKE ALL ON FUNCTION my_maintenance_users() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION my_maintenance_users() TO nusuh_app;
