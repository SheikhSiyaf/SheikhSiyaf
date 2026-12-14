-- 0161: Production, step P2: conversion costs (labour, depreciation, production overhead) and abnormal waste, following IAS 2 Inventories
-- (IFRS as endorsed in Saudi Arabia; IFRS for SMEs section 13 is the same on these points).
--   * the cost of finished goods = the materials used + the conversion costs: direct labour and a systematic share of production overheads (IAS 2.12);
--   * a fixed overhead (depreciation of the plant, factory rent) is shared out on the normal capacity of the plant: a quiet period does not raise the cost of a unit,
--     a busy period lowers it, and what is not shared out stays an expense of the period (IAS 2.13);
--   * abnormal amounts of wasted materials, labour or other production costs are expensed when they happen (IAS 2.16): materials used beyond what the formula allows
--     for the units started, and scrapped units beyond the normal scrap rate. Normal waste stays in the cost of the good units;
--   * so the cost goes to the books once: the wages and depreciation stay where they are posted (payroll, depreciation run), and completing a run moves the production share
--     of them into stock (Dr 1300 Inventory, Cr the expense account). It reaches cost of sales when the goods are sold, at the weighted average cost (IAS 2.25, 2.34).
-- One function, production_figures(), does all of the arithmetic. The service calls it to know what to post and the completion trigger calls it to check what was posted,
-- so the two can never disagree, and a hand-made update cannot post other figures.

-- ---------------------------------------------------------------------------
-- Abnormal production waste is part of cost of sales, not an indirect expense (it is a production cost); the accountant can still move the account on the chart
-- ---------------------------------------------------------------------------
UPDATE accounts SET pnl_group = 'cost_of_sales' WHERE code = '5360' AND type = 'expense';

CREATE OR REPLACE FUNCTION add_production_accounts(p_company uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  INSERT INTO accounts (company_id, code, name, name_ar, type, cost_centre_required, pnl_group)
  SELECT p_company, '5360', 'Production wastage', 'هدر الإنتاج', 'expense'::account_type, false, 'cost_of_sales'
  WHERE EXISTS (SELECT 1 FROM companies c WHERE c.id = p_company AND 'Production' = ANY (c.modules))
  ON CONFLICT (company_id, code) DO NOTHING
$$;

-- ---------------------------------------------------------------------------
-- What the formula and the order remember
-- ---------------------------------------------------------------------------
ALTER TABLE boms ADD COLUMN normal_scrap_pct numeric(5,2) NOT NULL DEFAULT 0 CHECK (normal_scrap_pct BETWEEN 0 AND 100);

ALTER TABLE production_orders
  ADD COLUMN batch_qty             numeric(18,3),
  ADD COLUMN normal_scrap_pct      numeric(5,2) NOT NULL DEFAULT 0 CHECK (normal_scrap_pct BETWEEN 0 AND 100),
  ADD COLUMN conversion_value      numeric(18,2),
  ADD COLUMN excess_value          numeric(18,2),
  ADD COLUMN abnormal_scrap_value  numeric(18,2);
ALTER TABLE production_order_lines
  ADD COLUMN std_qty     numeric(18,3) NOT NULL DEFAULT 0 CHECK (std_qty >= 0),
  ADD COLUMN wastage_pct numeric(6,2) NOT NULL DEFAULT 0 CHECK (wastage_pct BETWEEN 0 AND 100);

-- orders made before this step: the planned quantity already holds the formula quantity and its wastage, so the allowance scales with the units started
ALTER TABLE production_orders DISABLE TRIGGER USER;
ALTER TABLE production_order_lines DISABLE TRIGGER USER;
UPDATE production_orders SET batch_qty = planned_qty WHERE batch_qty IS NULL;
UPDATE production_order_lines SET std_qty = planned_qty WHERE std_qty = 0;
ALTER TABLE production_orders ENABLE TRIGGER USER;
ALTER TABLE production_order_lines ENABLE TRIGGER USER;
ALTER TABLE production_orders ALTER COLUMN batch_qty SET NOT NULL;
ALTER TABLE production_orders ADD CONSTRAINT production_orders_batch_positive CHECK (batch_qty > 0);

-- ---------------------------------------------------------------------------
-- Conversion costs of an order: what labour, depreciation and overhead the run takes on. Labour and variable overhead are what the run used (pool_amount).
-- A fixed overhead or depreciation line gives the pool for the period and the normal capacity (units) of the plant for that period; the share the run takes on is worked out
-- at completion and kept in `amount` (set only by completing the order).
-- ---------------------------------------------------------------------------
CREATE TABLE production_order_costs (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      uuid NOT NULL REFERENCES companies(id),
  order_id        uuid NOT NULL REFERENCES production_orders(id),
  line_no         int NOT NULL CHECK (line_no > 0),
  kind            text NOT NULL CHECK (kind IN ('labour', 'variable_overhead', 'fixed_overhead', 'depreciation')),
  description     text,
  account_id      uuid NOT NULL REFERENCES accounts(id),
  pool_amount     numeric(18,2) NOT NULL CHECK (pool_amount > 0),
  normal_capacity numeric(18,3) CHECK (normal_capacity IS NULL OR normal_capacity > 0),
  amount          numeric(18,2) CHECK (amount IS NULL OR amount >= 0),
  UNIQUE (order_id, line_no),
  CHECK ((kind IN ('fixed_overhead', 'depreciation')) = (normal_capacity IS NOT NULL))
);

CREATE FUNCTION before_production_cost_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE o production_orders%ROWTYPE; a accounts%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN
    SELECT * INTO o FROM production_orders WHERE id = OLD.order_id;
    IF o.status <> 'draft' THEN RAISE EXCEPTION 'The costs of a completed or cancelled production order never change.'; END IF;
    RETURN OLD;
  END IF;
  SELECT * INTO o FROM production_orders WHERE id = NEW.order_id;
  IF o.id IS NULL OR o.company_id <> NEW.company_id THEN RAISE EXCEPTION 'That production order belongs to a different company.'; END IF;
  IF o.status <> 'draft' THEN RAISE EXCEPTION 'The costs of a completed or cancelled production order never change.'; END IF;
  SELECT * INTO a FROM accounts WHERE id = NEW.account_id AND company_id = NEW.company_id;
  IF a.id IS NULL THEN RAISE EXCEPTION 'That account belongs to a different company.'; END IF;
  -- Only a production cost can be moved into stock (IAS 2.16): an expense account, and not selling, stock-count or wastage accounts
  IF a.type <> 'expense' OR a.code IN ('5000', '5070', '5230', '5360') THEN
    RAISE EXCEPTION 'The cost of % cannot be moved into the cost of stock: choose an account for labour, depreciation or production overhead (not selling or administration costs).', a.name;
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.amount := NULL;
  ELSIF NEW.order_id <> OLD.order_id OR NEW.company_id <> OLD.company_id THEN
    RAISE EXCEPTION 'A cost stays with its order.';
  ELSIF NEW.amount IS DISTINCT FROM OLD.amount AND pg_trigger_depth() < 2 THEN
    RAISE EXCEPTION 'The cost an order takes on is set only by completing the order.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER production_costs_before_change BEFORE INSERT OR UPDATE OR DELETE ON production_order_costs FOR EACH ROW EXECUTE FUNCTION before_production_cost_change();

-- ---------------------------------------------------------------------------
-- The one place the arithmetic lives. Takes the order as it will be stored, so the completion trigger can pass NEW and the service can pass the saved row.
-- Locks the materials (items first, in line order, as the trigger does) and refuses a warehouse that does not hold enough.
-- ---------------------------------------------------------------------------
CREATE FUNCTION production_figures(p production_orders, p_good numeric, p_scrap numeric) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE l production_order_lines%ROWTYPE; k production_order_costs%ROWTYPE; it items%ROWTYPE; wq numeric; wv numeric;
        units numeric := coalesce(p_good, 0) + coalesce(p_scrap, 0);
        v numeric; allowed numeric; ex_qty numeric; e numeric; ab numeric; allowance numeric; abn_units numeric;
        m numeric := 0; ex numeric := 0; c numeric := 0; abn_cost numeric; loss numeric;
        lines jsonb := '[]'::jsonb; costs jsonb := '[]'::jsonb;
BEGIN
  IF app_user_id() IS NOT NULL AND NOT (p.company_id = ANY (app_company_ids())) THEN RAISE EXCEPTION 'Not found.'; END IF;
  IF coalesce(p_good, 0) < 0 OR coalesce(p_scrap, 0) < 0 OR units <= 0 THEN RAISE EXCEPTION 'Enter the good quantity or the scrapped quantity.'; END IF;

  FOR l IN SELECT * FROM production_order_lines WHERE order_id = p.id ORDER BY line_no LOOP
    SELECT * INTO it FROM items WHERE id = l.item_id FOR UPDATE;
    IF it.company_id <> p.company_id THEN RAISE EXCEPTION 'This item belongs to a different company.'; END IF;
    v := 0; e := 0;
    IF l.actual_qty > 0 THEN
      SELECT qty_on_hand, value_on_hand INTO wq, wv FROM item_stock WHERE item_id = l.item_id AND warehouse_id = p.warehouse_id FOR UPDATE;
      IF coalesce(wq, 0) < l.actual_qty THEN
        RAISE EXCEPTION 'Not enough stock of % (%) in this warehouse: % there, % needed.', it.name, it.sku, coalesce(wq, 0), l.actual_qty;
      END IF;
      v := CASE WHEN l.actual_qty = wq THEN wv ELSE round(wv * l.actual_qty / wq, 2) END;
      allowed := round(l.std_qty * units * (100 + l.wastage_pct) / (100 * p.batch_qty), 3);
      ex_qty := greatest(0, l.actual_qty - allowed);
      e := CASE WHEN ex_qty = 0 THEN 0 WHEN allowed = 0 THEN v ELSE round(v * ex_qty / l.actual_qty, 2) END;
    END IF;
    m := m + v; ex := ex + e;
    lines := lines || jsonb_build_array(jsonb_build_object('id', l.id, 'item_id', l.item_id, 'qty', l.actual_qty::text, 'value', v::numeric(18,2)::text, 'excess', e::numeric(18,2)::text));
  END LOOP;
  IF jsonb_array_length(lines) = 0 THEN RAISE EXCEPTION 'A production order needs at least one material.'; END IF;

  FOR k IN SELECT * FROM production_order_costs WHERE order_id = p.id ORDER BY line_no LOOP
    ab := CASE WHEN k.kind IN ('fixed_overhead', 'depreciation') THEN round(k.pool_amount * units / greatest(k.normal_capacity, units), 2) ELSE k.pool_amount END;
    c := c + ab;
    costs := costs || jsonb_build_array(jsonb_build_object('id', k.id, 'account_id', k.account_id, 'absorbed', ab::numeric(18,2)::text));
  END LOOP;

  -- scrapped units: normal up to the normal rate of the units started, abnormal beyond it (all abnormal when nothing good was made)
  IF coalesce(p_good, 0) = 0 THEN abn_units := p_scrap;
  ELSE
    allowance := round(units * p.normal_scrap_pct / 100, 3);
    abn_units := greatest(0, p_scrap - allowance);
  END IF;
  abn_cost := round((m - ex + c) * abn_units / units, 2);
  loss := ex + abn_cost;
  RETURN jsonb_build_object('material', m::numeric(18,2)::text, 'excess', ex::numeric(18,2)::text, 'conversion', c::numeric(18,2)::text,
    'abnormal_scrap', abn_cost::numeric(18,2)::text, 'loss', loss::numeric(18,2)::text, 'finished', (m + c - loss)::numeric(18,2)::text, 'lines', lines, 'costs', costs);
END $$;
REVOKE ALL ON FUNCTION production_figures(production_orders, numeric, numeric) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION production_figures(production_orders, numeric, numeric) TO nusuh_app;

-- ---------------------------------------------------------------------------
-- The completion trigger, now driven by production_figures()
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION before_production_order_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE f jsonb; x jsonb; fin items%ROWTYPE; e journal_entries%ROWTYPE; waste uuid; inv uuid; amt_w numeric; amt_i numeric;
        m numeric; c numeric; loss numeric; fv numeric; ex numeric; ab numeric; bal numeric; acct record;
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'A production order is never deleted. Cancel a draft instead.'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' THEN RAISE EXCEPTION 'A new production order starts as a draft.'; END IF;
    IF app_user_id() IS NOT NULL THEN NEW.created_by := app_user_id(); END IF;
    NEW.created_at := now();
  ELSE
    IF OLD.status <> 'draft' THEN RAISE EXCEPTION 'A % production order is final and cannot change.', OLD.status; END IF;
    IF NEW.company_id <> OLD.company_id OR NEW.created_by <> OLD.created_by THEN RAISE EXCEPTION 'A production order stays with its company.'; END IF;
  END IF;
  -- what completing sets, and nothing else sets
  NEW.material_value := NULL; NEW.finished_value := NULL; NEW.loss_value := NULL; NEW.conversion_value := NULL; NEW.excess_value := NULL; NEW.abnormal_scrap_value := NULL;
  NEW.completed_by := NULL; NEW.completed_at := NULL;
  IF TG_OP = 'INSERT' THEN NEW.journal_entry_id := NULL; NEW.completed_date := NULL; NEW.good_qty := NULL; NEW.scrap_qty := NULL; END IF;

  IF NOT EXISTS (SELECT 1 FROM boms WHERE id = NEW.bom_id AND company_id = NEW.company_id)
     OR NOT EXISTS (SELECT 1 FROM items WHERE id = NEW.item_id AND company_id = NEW.company_id)
     OR (SELECT count(*) FROM warehouses WHERE id IN (NEW.warehouse_id, NEW.output_warehouse_id) AND company_id = NEW.company_id) <> (CASE WHEN NEW.warehouse_id = NEW.output_warehouse_id THEN 1 ELSE 2 END)
     OR (NEW.cost_centre_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM cost_centres WHERE id = NEW.cost_centre_id AND company_id = NEW.company_id)) THEN
    RAISE EXCEPTION 'The formula, the item, the warehouses and the cost centre must belong to this company.';
  END IF;
  IF NEW.status <> 'completed' THEN
    IF NEW.journal_entry_id IS NOT NULL THEN RAISE EXCEPTION 'Only a completed order has a journal entry.'; END IF;
    RETURN NEW;
  END IF;

  -- Completing: needs its date and its output; not in a locked period; the output warehouse must be in use.
  IF NEW.completed_date IS NULL THEN RAISE EXCEPTION 'Enter the date the production was completed.'; END IF;
  IF NEW.good_qty IS NULL OR NEW.scrap_qty IS NULL OR NEW.good_qty + NEW.scrap_qty <= 0 THEN RAISE EXCEPTION 'Enter the good quantity or the scrapped quantity.'; END IF;
  IF EXISTS (SELECT 1 FROM periods p WHERE p.company_id = NEW.company_id AND NEW.completed_date BETWEEN p.start_date AND p.end_date AND p.locked_at IS NOT NULL) THEN
    RAISE EXCEPTION 'This period is locked. Choose a date in an open period.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM warehouses WHERE id = NEW.output_warehouse_id AND status = 'active') THEN RAISE EXCEPTION 'The output warehouse is archived.'; END IF;

  f := production_figures(NEW, NEW.good_qty, NEW.scrap_qty);
  m := (f->>'material')::numeric; c := (f->>'conversion')::numeric; loss := (f->>'loss')::numeric; fv := (f->>'finished')::numeric;
  ex := (f->>'excess')::numeric; ab := (f->>'abnormal_scrap')::numeric;
  IF NEW.good_qty = 0 AND fv <> 0 THEN RAISE EXCEPTION 'A run that made nothing good cannot carry a cost.'; END IF;

  -- The materials leave the warehouse at its own average cost (all its value when all its stock goes), as on a goods delivery.
  FOR x IN SELECT * FROM jsonb_array_elements(f->'lines') LOOP
    IF (x->>'qty')::numeric > 0 THEN
      UPDATE items SET qty_on_hand = qty_on_hand - (x->>'qty')::numeric, value_on_hand = value_on_hand - (x->>'value')::numeric WHERE id = (x->>'item_id')::uuid;
      UPDATE item_stock SET qty_on_hand = qty_on_hand - (x->>'qty')::numeric, value_on_hand = value_on_hand - (x->>'value')::numeric
        WHERE item_id = (x->>'item_id')::uuid AND warehouse_id = NEW.warehouse_id;
    END IF;
    UPDATE production_order_lines SET value = (x->>'value')::numeric WHERE id = (x->>'id')::uuid;
  END LOOP;
  FOR x IN SELECT * FROM jsonb_array_elements(f->'costs') LOOP
    UPDATE production_order_costs SET amount = (x->>'absorbed')::numeric WHERE id = (x->>'id')::uuid;
  END LOOP;

  -- The good units carry the materials and the conversion costs, less what was written off as abnormal waste.
  IF NEW.good_qty > 0 THEN
    SELECT * INTO fin FROM items WHERE id = NEW.item_id FOR UPDATE;
    UPDATE items SET qty_on_hand = qty_on_hand + NEW.good_qty, value_on_hand = value_on_hand + fv WHERE id = fin.id;
    INSERT INTO item_stock (company_id, item_id, warehouse_id, qty_on_hand, value_on_hand) VALUES (NEW.company_id, fin.id, NEW.output_warehouse_id, NEW.good_qty, fv)
      ON CONFLICT (item_id, warehouse_id) DO UPDATE SET qty_on_hand = item_stock.qty_on_hand + EXCLUDED.qty_on_hand, value_on_hand = item_stock.value_on_hand + EXCLUDED.value_on_hand;
  END IF;

  -- The journal entry: Dr 1300 for the conversion costs taken on, Cr each cost's expense account; Dr 5360 / Cr 1300 for the abnormal waste. Nothing to move, no entry.
  IF c = 0 AND loss = 0 THEN
    IF NEW.journal_entry_id IS NOT NULL THEN RAISE EXCEPTION 'A run that moves no cost posts no entry.'; END IF;
  ELSE
    SELECT * INTO e FROM journal_entries WHERE id = NEW.journal_entry_id;
    SELECT id INTO waste FROM accounts WHERE company_id = NEW.company_id AND code = '5360';
    SELECT id INTO inv   FROM accounts WHERE company_id = NEW.company_id AND code = '1300';
    IF e.id IS NULL OR e.source_id IS DISTINCT FROM NEW.id OR e.company_id <> NEW.company_id OR e.entry_date <> NEW.completed_date THEN
      RAISE EXCEPTION 'A production run that moves cost needs its own journal entry, dated the day it was completed.';
    END IF;
    SELECT coalesce(sum(debit - credit), 0) INTO amt_w FROM journal_lines WHERE entry_id = NEW.journal_entry_id AND account_id = waste;
    SELECT coalesce(sum(debit - credit), 0) INTO amt_i FROM journal_lines WHERE entry_id = NEW.journal_entry_id AND account_id = inv;
    IF amt_w <> loss OR amt_i <> c - loss THEN
      RAISE EXCEPTION 'A production run needs its entry to move % to 5360 Production wastage and % into 1300 Inventory.', loss, c - loss;
    END IF;
    -- every other line of the entry is a credit to the expense account of one of the costs, for exactly what that account's costs took on
    IF EXISTS (SELECT 1 FROM journal_lines jl WHERE jl.entry_id = NEW.journal_entry_id AND jl.account_id NOT IN (waste, inv)
                 AND jl.account_id NOT IN (SELECT account_id FROM production_order_costs WHERE order_id = NEW.id)) THEN
      RAISE EXCEPTION 'A production entry may credit only the expense accounts of the costs it takes on.';
    END IF;
    FOR acct IN SELECT account_id, sum(amount) AS took FROM production_order_costs WHERE order_id = NEW.id GROUP BY account_id LOOP
      IF (SELECT coalesce(sum(credit - debit), 0) FROM journal_lines WHERE entry_id = NEW.journal_entry_id AND account_id = acct.account_id) <> acct.took THEN
        RAISE EXCEPTION 'The entry does not take the right amount out of an expense account.';
      END IF;
      -- the cost must really be in that account: what is moved into stock cannot be more than has been recorded as an expense (so nothing is counted twice)
      SELECT coalesce(sum(jl.debit - jl.credit), 0) INTO bal FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
        WHERE jl.account_id = acct.account_id AND je.entry_date <= NEW.completed_date;
      IF bal < 0 THEN
        RAISE EXCEPTION 'The cost of % is more than has been recorded as an expense in that account up to this date. Record the cost first, or take on less.', (SELECT name FROM accounts WHERE id = acct.account_id);
      END IF;
    END LOOP;
  END IF;

  NEW.material_value := m; NEW.finished_value := fv; NEW.loss_value := loss; NEW.conversion_value := c; NEW.excess_value := ex; NEW.abnormal_scrap_value := ab;
  NEW.completed_by := coalesce(app_user_id(), NEW.created_by);
  NEW.completed_at := now();
  RETURN NEW;
END $$;

-- ---------------------------------------------------------------------------
-- Audit and row-level security for the new table (formulas and orders are covered by 0160)
-- ---------------------------------------------------------------------------
CREATE TRIGGER production_order_costs_audit AFTER INSERT OR UPDATE OR DELETE ON production_order_costs FOR EACH ROW EXECUTE FUNCTION audit_row();
ALTER TABLE production_order_costs ENABLE ROW LEVEL SECURITY;
CREATE POLICY production_order_costs_read   ON production_order_costs FOR SELECT USING (company_id = ANY (app_company_ids()));
CREATE POLICY production_order_costs_insert ON production_order_costs FOR INSERT WITH CHECK (app_has_role(company_id, posting_roles()));
CREATE POLICY production_order_costs_update ON production_order_costs FOR UPDATE USING (app_has_role(company_id, posting_roles())) WITH CHECK (app_has_role(company_id, posting_roles()));
CREATE POLICY production_order_costs_delete ON production_order_costs FOR DELETE USING (app_has_role(company_id, posting_roles()));
GRANT SELECT, INSERT, UPDATE, DELETE ON production_order_costs TO nusuh_app;
