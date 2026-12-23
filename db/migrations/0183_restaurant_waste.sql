-- 0183 Waste at the restaurant counter (owner's request, 2026-12-23): materials that go to waste are a goods-out note with a reason, charged to their own expense account
-- (5370 Food waste) instead of cost of sales, so the profit and loss shows what is thrown away apart from the cost of the dishes sold.
--   * stock_notes.waste_reason: spoiled, spilled, remade, staff_meal or other. Only on goods out (not a stock-count adjustment). A note without it is an ordinary delivery and
--     still goes to cost of sales. Like every field of a goods note it is frozen once the note is posted (before_stock_note_change).
--   * 5370 Food waste is added to a company's chart while it has the Restaurant module: when its books are set up, when the module is turned on, and now for restaurants that exist (it stays: a posted
--     account is never removed). It is a cost of sales line, like 5360.
--   * The database refuses a waste note that is charged to any other account, or that names a customer, so a hand-made update cannot move waste into cost of sales.

ALTER TABLE stock_notes
  ADD COLUMN waste_reason text CHECK (waste_reason IN ('spoiled', 'spilled', 'remade', 'staff_meal', 'other')),
  ADD CONSTRAINT stock_notes_waste_goods_out CHECK (waste_reason IS NULL OR (type = 'gdn' AND NOT adjustment));

CREATE OR REPLACE FUNCTION check_stock_note_head(n stock_notes) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE a accounts%ROWTYPE; w warehouses%ROWTYPE;
BEGIN
  SELECT * INTO w FROM warehouses WHERE id = n.warehouse_id;
  IF w.company_id IS DISTINCT FROM n.company_id THEN RAISE EXCEPTION 'Choose a warehouse of this company.'; END IF;
  IF n.adjustment THEN
    IF n.contact_id IS NOT NULL THEN RAISE EXCEPTION 'A stock adjustment has no supplier or customer.'; END IF;
    IF NOT EXISTS (SELECT 1 FROM stock_counts c WHERE c.id = n.count_id AND c.company_id = n.company_id AND c.warehouse_id = n.warehouse_id) THEN
      RAISE EXCEPTION 'A stock adjustment belongs to a count of the same warehouse.';
    END IF;
    SELECT * INTO a FROM accounts WHERE id = n.other_account_id;
    IF a.company_id IS DISTINCT FROM n.company_id OR a.code = '1300' OR a.type <> 'expense' THEN
      RAISE EXCEPTION 'Stock adjustments are posted to an expense account.';
    END IF;
    RETURN;
  END IF;
  IF n.contact_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM contacts WHERE id = n.contact_id AND company_id = n.company_id
         AND ((n.type = 'grn' AND is_supplier) OR (n.type = 'gdn' AND is_customer))) THEN
    RAISE EXCEPTION 'Choose a supplier (goods received) or a customer (goods delivered) of this company.';
  END IF;
  SELECT * INTO a FROM accounts WHERE id = n.other_account_id;
  IF a.company_id IS DISTINCT FROM n.company_id OR a.code = '1300'
     OR (n.type = 'grn' AND a.type NOT IN ('liability', 'equity'))
     OR (n.type = 'gdn' AND a.type <> 'expense') THEN
    RAISE EXCEPTION 'Goods received are credited to a liability or equity account; goods delivered are charged to an expense account.';
  END IF;
  IF n.waste_reason IS NOT NULL THEN
    IF n.type <> 'gdn' THEN RAISE EXCEPTION 'Only goods out can be recorded as waste.'; END IF;
    IF a.code <> '5370' THEN RAISE EXCEPTION 'Waste is charged to 5370 Food waste.'; END IF;
    IF n.contact_id IS NOT NULL THEN RAISE EXCEPTION 'Waste has no customer.'; END IF;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 5370 Food waste, added to a restaurant's chart
-- ---------------------------------------------------------------------------
CREATE FUNCTION add_restaurant_accounts(p_company uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  INSERT INTO accounts (company_id, code, name, name_ar, type, cost_centre_required, pnl_group)
  SELECT p_company, '5370', 'Food waste', 'هدر الطعام', 'expense'::account_type, false, 'cost_of_sales'
  WHERE EXISTS (SELECT 1 FROM companies c WHERE c.id = p_company AND 'Restaurant' = ANY (c.modules))
  ON CONFLICT (company_id, code) DO NOTHING
$$;
REVOKE ALL ON FUNCTION add_restaurant_accounts(uuid) FROM PUBLIC;

CREATE FUNCTION companies_restaurant_accounts() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF 'Restaurant' = ANY (NEW.modules) THEN PERFORM add_restaurant_accounts(NEW.id); END IF;
  RETURN NEW;
END $$;
-- Not on insert: a new client is created with its modules and only then gets its chart in setup_company_books, which refuses a client that already has an account.
-- So the chart setup adds 5370 itself (below), and this trigger adds it when the module is turned on later.
CREATE TRIGGER companies_restaurant_accounts AFTER UPDATE OF modules ON companies
  FOR EACH ROW EXECUTE FUNCTION companies_restaurant_accounts();

-- The chart setup (db/migrations/0005) with three changes: it adds the restaurant's 5370 at the end, its "already set up" check looks for the months, not any account, and a chart account may replace a module's account of the same code
-- (a logistics, manufacturing or manpower client could not be registered at all: their module accounts exist from the moment the company row is made).
CREATE OR REPLACE FUNCTION setup_company_books(p_company uuid, p_accounts jsonb, p_year int) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE m int;
BEGIN
  IF NOT app_is_admin() OR NOT EXISTS (SELECT 1 FROM companies WHERE id = p_company AND firm_id = app_firm_id()) THEN
    RAISE EXCEPTION 'Only the Administrator can set up a client''s books.';
  END IF;
  -- Set up already means the months are there. A client created with a module (logistics, manufacturing, manpower, restaurant) already has that module's own accounts from the
  -- moment the company row is made, so having accounts no longer means set up. Only this function makes the periods.
  IF EXISTS (SELECT 1 FROM periods WHERE company_id = p_company) THEN
    RAISE EXCEPTION 'This client''s books are already set up.';
  END IF;
  -- Where a module account has the same code as a chart account the chart's definition wins, as it did when the chart was set up first and the module's accounts added after.
  INSERT INTO accounts (company_id, code, name, name_ar, type, cost_centre_required, is_bank)
  SELECT p_company, a->>'code', a->>'name', a->>'nameAr', (a->>'type')::account_type,
         coalesce((a->>'costCentreRequired')::boolean, false), coalesce((a->>'bank')::boolean, false)
  FROM jsonb_array_elements(p_accounts) a
  ON CONFLICT (company_id, code) DO UPDATE SET name = EXCLUDED.name, name_ar = EXCLUDED.name_ar, type = EXCLUDED.type,
    cost_centre_required = EXCLUDED.cost_centre_required, is_bank = EXCLUDED.is_bank;
  INSERT INTO cost_centres (company_id, kind, name, name_ar) VALUES (p_company, 'branch', 'Head office', 'المكتب الرئيسي');
  FOR m IN 1..12 LOOP
    INSERT INTO periods (company_id, start_date, end_date)
    VALUES (p_company, make_date(p_year, m, 1), (make_date(p_year, m, 1) + interval '1 month - 1 day')::date);
  END LOOP;
  PERFORM add_restaurant_accounts(p_company);
END $$;

-- The restaurants that already exist get the account now.
SELECT add_restaurant_accounts(id) FROM companies WHERE 'Restaurant' = ANY (modules);
