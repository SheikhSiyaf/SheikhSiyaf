-- Production, step P3: scrap and by-products kept in stock (IAS 2.14).
-- A run can name items that were kept (offcuts, reusable scrap, husks): the quantity, the accountant's estimate of the value per unit (default 0) and the warehouse.
-- The value first reduces the loss written off to 5360, then the cost of the good units, and can never exceed the cost of the run. Completing the run puts the items into stock.

ALTER TABLE production_orders ADD COLUMN recovered_value numeric(18,2) CHECK (recovered_value IS NULL OR recovered_value >= 0);

CREATE TABLE production_order_outputs (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id   uuid NOT NULL REFERENCES companies(id),
  order_id     uuid NOT NULL REFERENCES production_orders(id),
  line_no      int NOT NULL CHECK (line_no > 0),
  item_id      uuid NOT NULL REFERENCES items(id),
  warehouse_id uuid NOT NULL REFERENCES warehouses(id),
  quantity     numeric(18,3) NOT NULL CHECK (quantity > 0),
  unit_value   numeric(18,2) NOT NULL DEFAULT 0 CHECK (unit_value >= 0),
  value        numeric(18,2) CHECK (value IS NULL OR value >= 0),     -- set only by completing the order
  UNIQUE (order_id, line_no)
);

CREATE FUNCTION before_production_output_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE o production_orders%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN
    SELECT * INTO o FROM production_orders WHERE id = OLD.order_id;
    IF o.status <> 'draft' THEN RAISE EXCEPTION 'The kept stock of a completed or cancelled production order never changes.'; END IF;
    RETURN OLD;
  END IF;
  SELECT * INTO o FROM production_orders WHERE id = NEW.order_id;
  IF o.id IS NULL OR o.company_id <> NEW.company_id THEN RAISE EXCEPTION 'That production order belongs to a different company.'; END IF;
  IF o.status <> 'draft' THEN RAISE EXCEPTION 'The kept stock of a completed or cancelled production order never changes.'; END IF;
  IF NEW.item_id = o.item_id THEN RAISE EXCEPTION 'The item the order makes cannot also be kept as scrap or a by-product.'; END IF;
  IF NOT EXISTS (SELECT 1 FROM items WHERE id = NEW.item_id AND company_id = NEW.company_id)
     OR NOT EXISTS (SELECT 1 FROM warehouses WHERE id = NEW.warehouse_id AND company_id = NEW.company_id) THEN
    RAISE EXCEPTION 'The item and the warehouse must belong to this company.';
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.value := NULL;
  ELSIF NEW.order_id <> OLD.order_id OR NEW.company_id <> OLD.company_id THEN
    RAISE EXCEPTION 'Kept stock stays with its order.';
  ELSIF NEW.value IS DISTINCT FROM OLD.value AND pg_trigger_depth() < 2 THEN
    RAISE EXCEPTION 'The value of the kept stock is set only by completing the order.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER production_outputs_before_change BEFORE INSERT OR UPDATE OR DELETE ON production_order_outputs FOR EACH ROW EXECUTE FUNCTION before_production_output_change();
CREATE TRIGGER production_order_outputs_audit AFTER INSERT OR UPDATE OR DELETE ON production_order_outputs FOR EACH ROW EXECUTE FUNCTION audit_row();
ALTER TABLE production_order_outputs ENABLE ROW LEVEL SECURITY;
CREATE POLICY production_order_outputs_read   ON production_order_outputs FOR SELECT USING (company_id = ANY (app_company_ids()));
CREATE POLICY production_order_outputs_insert ON production_order_outputs FOR INSERT WITH CHECK (app_has_role(company_id, posting_roles()));
CREATE POLICY production_order_outputs_update ON production_order_outputs FOR UPDATE USING (app_has_role(company_id, posting_roles())) WITH CHECK (app_has_role(company_id, posting_roles()));
CREATE POLICY production_order_outputs_delete ON production_order_outputs FOR DELETE USING (app_has_role(company_id, posting_roles()));
GRANT SELECT, INSERT, UPDATE, DELETE ON production_order_outputs TO nusuh_app;

-- The figures: the same function as before, now with the kept stock (and "loss" is what is written off after it)
CREATE OR REPLACE FUNCTION production_figures(p production_orders, p_good numeric, p_scrap numeric) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE l production_order_lines%ROWTYPE; k production_order_costs%ROWTYPE; it items%ROWTYPE; wq numeric; wv numeric;
        units numeric := coalesce(p_good, 0) + coalesce(p_scrap, 0);
        v numeric; allowed numeric; ex_qty numeric; e numeric; ab numeric; allowance numeric; abn_units numeric;
        m numeric := 0; ex numeric := 0; c numeric := 0; abn_cost numeric; loss numeric;
        lines jsonb := '[]'::jsonb; costs jsonb := '[]'::jsonb;
        o production_order_outputs%ROWTYPE; rec numeric := 0; rv numeric; v_loss numeric; v_good numeric; lossg numeric; outs jsonb := '[]'::jsonb;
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
  lossg := ex + abn_cost;

  -- scrap and by-products kept in stock, at the estimate the accountant gave (IAS 2.14): first against the loss, then against the cost of the good units
  FOR o IN SELECT * FROM production_order_outputs WHERE order_id = p.id ORDER BY line_no LOOP
    PERFORM 1 FROM items WHERE id = o.item_id AND company_id = p.company_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'This item belongs to a different company.'; END IF;
    rv := round(o.quantity * o.unit_value, 2);
    rec := rec + rv;
    outs := outs || jsonb_build_array(jsonb_build_object('id', o.id, 'item_id', o.item_id, 'warehouse_id', o.warehouse_id, 'qty', o.quantity::text, 'value', rv::numeric(18,2)::text));
  END LOOP;
  v_loss := least(rec, lossg);
  v_good := rec - v_loss;
  loss := lossg - v_loss;
  IF (m + c - lossg - v_good) < 0 OR (coalesce(p_good, 0) = 0 AND v_good > 0) THEN
    RAISE EXCEPTION 'The value of what is kept is more than the cost of the run.';
  END IF;
  RETURN jsonb_build_object('material', m::numeric(18,2)::text, 'excess', ex::numeric(18,2)::text, 'conversion', c::numeric(18,2)::text,
    'abnormal_scrap', abn_cost::numeric(18,2)::text, 'loss_gross', lossg::numeric(18,2)::text, 'recovered', rec::numeric(18,2)::text, 'recovered_to_loss', v_loss::numeric(18,2)::text,
    'recovered_to_good', v_good::numeric(18,2)::text, 'loss', loss::numeric(18,2)::text, 'finished', (m + c - lossg - v_good)::numeric(18,2)::text, 'lines', lines, 'costs', costs, 'outputs', outs);
END $$;
REVOKE ALL ON FUNCTION production_figures(production_orders, numeric, numeric) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION production_figures(production_orders, numeric, numeric) TO nusuh_app;

-- The completion trigger: puts the kept stock into its warehouses and records the value recovered
CREATE OR REPLACE FUNCTION before_production_order_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE f jsonb; x jsonb; fin items%ROWTYPE; e journal_entries%ROWTYPE; waste uuid; inv uuid; amt_w numeric; amt_i numeric;
        m numeric; c numeric; loss numeric; rec numeric; fv numeric; ex numeric; ab numeric; bal numeric; acct record;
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
  NEW.material_value := NULL; NEW.finished_value := NULL; NEW.loss_value := NULL; NEW.conversion_value := NULL; NEW.excess_value := NULL; NEW.abnormal_scrap_value := NULL; NEW.recovered_value := NULL;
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
  ex := (f->>'excess')::numeric; ab := (f->>'abnormal_scrap')::numeric; rec := (f->>'recovered')::numeric;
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

  -- Scrap and by-products kept go into their warehouses at the value given; the stock sub-ledger and the item totals move together, as for the finished goods.
  FOR x IN SELECT * FROM jsonb_array_elements(f->'outputs') LOOP
    IF NOT EXISTS (SELECT 1 FROM warehouses WHERE id = (x->>'warehouse_id')::uuid AND company_id = NEW.company_id AND status = 'active') THEN
      RAISE EXCEPTION 'The warehouse for the kept stock is archived or belongs to a different company.';
    END IF;
    UPDATE production_order_outputs SET value = (x->>'value')::numeric WHERE id = (x->>'id')::uuid;
    UPDATE items SET qty_on_hand = qty_on_hand + (x->>'qty')::numeric, value_on_hand = value_on_hand + (x->>'value')::numeric WHERE id = (x->>'item_id')::uuid;
    INSERT INTO item_stock (company_id, item_id, warehouse_id, qty_on_hand, value_on_hand) VALUES (NEW.company_id, (x->>'item_id')::uuid, (x->>'warehouse_id')::uuid, (x->>'qty')::numeric, (x->>'value')::numeric)
      ON CONFLICT (item_id, warehouse_id) DO UPDATE SET qty_on_hand = item_stock.qty_on_hand + EXCLUDED.qty_on_hand, value_on_hand = item_stock.value_on_hand + EXCLUDED.value_on_hand;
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

  NEW.material_value := m; NEW.finished_value := fv; NEW.loss_value := loss; NEW.conversion_value := c; NEW.excess_value := ex; NEW.abnormal_scrap_value := ab; NEW.recovered_value := rec;
  NEW.completed_by := coalesce(app_user_id(), NEW.created_by);
  NEW.completed_at := now();
  RETURN NEW;
END $$;
