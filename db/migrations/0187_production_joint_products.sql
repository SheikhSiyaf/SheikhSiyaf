-- Production, step P6: joint products. One feed can make several graded products (for example sand screened into mesh sizes, or ore into several grades).
-- A formula can list the other grades next to its main item, and say how the cost of the run is shared among them (IAS 2.14): by weight, by selling value or by a fixed
-- percentage. Completing the run puts every grade into stock at its own share of the cost, and each grade gets its own lot. A formula with no other grades behaves exactly as before.
-- The grades share one unit (a run that is weighed), so the good quantity of the run is the main grade's plus the other grades'. The cost shares always add up to the cost of the run.

ALTER TABLE boms
  ADD COLUMN cost_split text NOT NULL DEFAULT 'weight' CHECK (cost_split IN ('weight', 'value', 'percent')),
  ADD COLUMN main_unit_price numeric(18,2) CHECK (main_unit_price IS NULL OR main_unit_price > 0),
  ADD COLUMN main_share_pct numeric(6,2) CHECK (main_share_pct IS NULL OR (main_share_pct > 0 AND main_share_pct <= 100));
ALTER TABLE production_orders
  ADD COLUMN cost_split text NOT NULL DEFAULT 'weight' CHECK (cost_split IN ('weight', 'value', 'percent')),
  ADD COLUMN main_unit_price numeric(18,2) CHECK (main_unit_price IS NULL OR main_unit_price > 0),
  ADD COLUMN main_share_pct numeric(6,2) CHECK (main_share_pct IS NULL OR (main_share_pct > 0 AND main_share_pct <= 100));

CREATE TABLE bom_co_products (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  bom_id     uuid NOT NULL REFERENCES boms(id),
  line_no    int NOT NULL CHECK (line_no > 0),
  item_id    uuid NOT NULL REFERENCES items(id),
  unit_price numeric(18,2) CHECK (unit_price IS NULL OR unit_price > 0),       -- the usual selling price, for sharing by value
  share_pct  numeric(6,2) CHECK (share_pct IS NULL OR (share_pct > 0 AND share_pct <= 100)),   -- the fixed share, for sharing by percentage
  UNIQUE (bom_id, line_no),
  UNIQUE (bom_id, item_id)
);

CREATE FUNCTION before_bom_co_product_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE b boms%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;   -- replaced when the formula is edited; orders keep their own copy
  SELECT * INTO b FROM boms WHERE id = NEW.bom_id;
  IF b.id IS NULL OR b.company_id <> NEW.company_id THEN RAISE EXCEPTION 'That formula belongs to a different company.'; END IF;
  IF NOT EXISTS (SELECT 1 FROM items WHERE id = NEW.item_id AND company_id = NEW.company_id) THEN RAISE EXCEPTION 'That item belongs to a different company.'; END IF;
  IF NEW.item_id = b.item_id THEN RAISE EXCEPTION 'A grade of the run cannot be the formula''s own main item.'; END IF;
  IF EXISTS (SELECT 1 FROM bom_lines WHERE bom_id = NEW.bom_id AND item_id = NEW.item_id) THEN RAISE EXCEPTION 'A grade of the run cannot also be one of its materials.'; END IF;
  IF (SELECT unit FROM items WHERE id = NEW.item_id) IS DISTINCT FROM (SELECT unit FROM items WHERE id = b.item_id) THEN
    RAISE EXCEPTION 'The grades of one run must use the same unit as the main item.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER bom_co_products_before_change BEFORE INSERT OR UPDATE OR DELETE ON bom_co_products FOR EACH ROW EXECUTE FUNCTION before_bom_co_product_change();

CREATE TABLE production_order_co_products (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id   uuid NOT NULL REFERENCES companies(id),
  order_id     uuid NOT NULL REFERENCES production_orders(id),
  line_no      int NOT NULL CHECK (line_no > 0),
  item_id      uuid NOT NULL REFERENCES items(id),
  warehouse_id uuid NOT NULL REFERENCES warehouses(id),
  unit_price   numeric(18,2) CHECK (unit_price IS NULL OR unit_price > 0),
  share_pct    numeric(6,2) CHECK (share_pct IS NULL OR (share_pct > 0 AND share_pct <= 100)),
  quantity     numeric(18,3) NOT NULL DEFAULT 0 CHECK (quantity >= 0),     -- the good quantity of this grade, entered when completing
  value        numeric(18,2) CHECK (value IS NULL OR value >= 0),          -- its share of the cost, set only by completing the order
  UNIQUE (order_id, line_no),
  UNIQUE (order_id, item_id)
);

CREATE FUNCTION before_production_co_product_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE o production_orders%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN
    SELECT * INTO o FROM production_orders WHERE id = OLD.order_id;
    IF o.status <> 'draft' THEN RAISE EXCEPTION 'The grades of a completed or cancelled production order never change.'; END IF;
    RETURN OLD;
  END IF;
  SELECT * INTO o FROM production_orders WHERE id = NEW.order_id;
  IF o.id IS NULL OR o.company_id <> NEW.company_id THEN RAISE EXCEPTION 'That production order belongs to a different company.'; END IF;
  IF o.status <> 'draft' THEN RAISE EXCEPTION 'The grades of a completed or cancelled production order never change.'; END IF;
  IF NEW.item_id = o.item_id THEN RAISE EXCEPTION 'A grade of the run cannot be the order''s own main item.'; END IF;
  IF EXISTS (SELECT 1 FROM production_order_lines WHERE order_id = NEW.order_id AND item_id = NEW.item_id) THEN RAISE EXCEPTION 'A grade of the run cannot also be one of its materials.'; END IF;
  IF NOT EXISTS (SELECT 1 FROM items WHERE id = NEW.item_id AND company_id = NEW.company_id)
     OR NOT EXISTS (SELECT 1 FROM warehouses WHERE id = NEW.warehouse_id AND company_id = NEW.company_id) THEN
    RAISE EXCEPTION 'The item and the warehouse must belong to this company.';
  END IF;
  IF (SELECT unit FROM items WHERE id = NEW.item_id) IS DISTINCT FROM (SELECT unit FROM items WHERE id = o.item_id) THEN
    RAISE EXCEPTION 'The grades of one run must use the same unit as the main item.';
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.value := NULL;
  ELSIF NEW.order_id <> OLD.order_id OR NEW.company_id <> OLD.company_id THEN
    RAISE EXCEPTION 'A grade stays with its order.';
  ELSIF NEW.value IS DISTINCT FROM OLD.value AND pg_trigger_depth() < 2 THEN
    RAISE EXCEPTION 'The value of a grade is set only by completing the order.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER production_co_products_before_change BEFORE INSERT OR UPDATE OR DELETE ON production_order_co_products FOR EACH ROW EXECUTE FUNCTION before_production_co_product_change();

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['bom_co_products', 'production_order_co_products'] LOOP
    EXECUTE format('CREATE TRIGGER %I AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION audit_row()', t || '_audit', t);
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR SELECT USING (company_id = ANY (app_company_ids()))', t || '_read', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR INSERT WITH CHECK (app_has_role(company_id, posting_roles()))', t || '_insert', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR UPDATE USING (app_has_role(company_id, posting_roles())) WITH CHECK (app_has_role(company_id, posting_roles()))', t || '_update', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR DELETE USING (app_has_role(company_id, posting_roles()))', t || '_delete', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO nusuh_app', t);
  END LOOP;
END $$;

-- Lots: every grade of a run gets its own lot (same lot number, one lot per item), so the order no longer has just one.
ALTER TABLE production_lots DROP CONSTRAINT production_lots_order_id_key;
ALTER TABLE production_lots ADD CONSTRAINT production_lots_order_item_key UNIQUE (order_id, item_id);
CREATE OR REPLACE FUNCTION before_production_lot_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE o production_orders%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'A production lot is never deleted.'; END IF;
  IF TG_OP = 'INSERT' THEN
    SELECT * INTO o FROM production_orders WHERE id = NEW.order_id;
    IF o.id IS NULL OR o.company_id <> NEW.company_id OR o.status <> 'completed'
       OR (o.item_id <> NEW.item_id AND NOT EXISTS (SELECT 1 FROM production_order_co_products c WHERE c.order_id = o.id AND c.item_id = NEW.item_id AND c.quantity > 0)) THEN
      RAISE EXCEPTION 'A lot is made by completing a production order of its own item.';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM warehouses WHERE id = NEW.warehouse_id AND company_id = NEW.company_id) THEN
      RAISE EXCEPTION 'The warehouse must belong to this company.';
    END IF;
    NEW.used_qty := 0;
    RETURN NEW;
  END IF;
  -- Only the quantity used later in production can change, and only upwards.
  IF (to_jsonb(NEW) - 'used_qty') <> (to_jsonb(OLD) - 'used_qty') THEN RAISE EXCEPTION 'A production lot is never changed, except for what production later uses of it.'; END IF;
  IF NEW.used_qty < OLD.used_qty THEN RAISE EXCEPTION 'The quantity of a lot that production used cannot go down.'; END IF;
  RETURN NEW;
END $$;

-- Completing a run: production_figures() is given the good quantity of ALL the grades; the share of each goes into stock.
CREATE OR REPLACE FUNCTION before_production_order_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE f jsonb; x jsonb; fin items%ROWTYPE; e journal_entries%ROWTYPE; waste uuid; inv uuid; amt_w numeric; amt_i numeric;
        m numeric; c numeric; loss numeric; rec numeric; fv numeric; ex numeric; ab numeric; bal numeric; acct record;
        cp production_order_co_products%ROWTYPE; cp_total numeric; tot_good numeric; w_main numeric; w numeric; wsum numeric; v_main numeric; v_cp numeric; assigned numeric := 0;
        top_id uuid; top_w numeric := -1; residual numeric;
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
  IF NEW.good_qty IS NULL OR NEW.scrap_qty IS NULL THEN RAISE EXCEPTION 'Enter the good quantity or the scrapped quantity.'; END IF;
  -- the other grades of the run (0187): their quantities count as good output with the main grade's
  SELECT coalesce(sum(quantity), 0) INTO cp_total FROM production_order_co_products WHERE order_id = NEW.id;
  tot_good := NEW.good_qty + cp_total;
  IF tot_good + NEW.scrap_qty <= 0 THEN RAISE EXCEPTION 'Enter the good quantity or the scrapped quantity.'; END IF;
  IF EXISTS (SELECT 1 FROM periods p WHERE p.company_id = NEW.company_id AND NEW.completed_date BETWEEN p.start_date AND p.end_date AND p.locked_at IS NOT NULL) THEN
    RAISE EXCEPTION 'This period is locked. Choose a date in an open period.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM warehouses WHERE id = NEW.output_warehouse_id AND status = 'active') THEN RAISE EXCEPTION 'The output warehouse is archived.'; END IF;

  f := production_figures(NEW, tot_good, NEW.scrap_qty);
  m := (f->>'material')::numeric; c := (f->>'conversion')::numeric; loss := (f->>'loss')::numeric; fv := (f->>'finished')::numeric;
  ex := (f->>'excess')::numeric; ab := (f->>'abnormal_scrap')::numeric; rec := (f->>'recovered')::numeric;
  IF tot_good = 0 AND fv <> 0 THEN RAISE EXCEPTION 'A run that made nothing good cannot carry a cost.'; END IF;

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

  -- The good units carry the materials and the conversion costs, less what was written off as abnormal waste. When the run made several grades, that cost is shared among
  -- them (IAS 2.14, joint products): by weight, by selling value or by a fixed percentage, as the formula says. Each grade goes into stock at its own share.
  IF tot_good > 0 THEN
    w_main := CASE WHEN NEW.good_qty = 0 THEN 0 WHEN NEW.cost_split = 'weight' THEN NEW.good_qty
                   WHEN NEW.cost_split = 'value' THEN NEW.good_qty * coalesce(NEW.main_unit_price, 0) ELSE coalesce(NEW.main_share_pct, 0) END;
    wsum := w_main;
    FOR cp IN SELECT * FROM production_order_co_products WHERE order_id = NEW.id AND quantity > 0 ORDER BY line_no LOOP
      w := CASE WHEN NEW.cost_split = 'weight' THEN cp.quantity WHEN NEW.cost_split = 'value' THEN cp.quantity * coalesce(cp.unit_price, 0) ELSE coalesce(cp.share_pct, 0) END;
      wsum := wsum + w;
    END LOOP;
    IF wsum <= 0 THEN RAISE EXCEPTION 'The cost of the run cannot be shared: give every grade its selling price or its share.'; END IF;
    top_w := w_main; top_id := NULL;
    FOR cp IN SELECT * FROM production_order_co_products WHERE order_id = NEW.id AND quantity > 0 ORDER BY line_no LOOP
      w := CASE WHEN NEW.cost_split = 'weight' THEN cp.quantity WHEN NEW.cost_split = 'value' THEN cp.quantity * coalesce(cp.unit_price, 0) ELSE coalesce(cp.share_pct, 0) END;
      v_cp := round(fv * w / wsum, 2);
      assigned := assigned + v_cp;
      UPDATE production_order_co_products SET value = v_cp WHERE id = cp.id;
      IF w > top_w THEN top_w := w; top_id := cp.id; END IF;
    END LOOP;
    -- the rounding left over goes to the main grade, or to the largest grade when the main grade made none, so the shares add up to the cost exactly
    residual := fv - assigned;
    IF NEW.good_qty > 0 THEN v_main := residual;
    ELSE
      v_main := 0;
      IF residual <> 0 THEN UPDATE production_order_co_products SET value = value + residual WHERE id = top_id; END IF;
    END IF;
    IF NEW.good_qty > 0 THEN
      SELECT * INTO fin FROM items WHERE id = NEW.item_id FOR UPDATE;
      UPDATE items SET qty_on_hand = qty_on_hand + NEW.good_qty, value_on_hand = value_on_hand + v_main WHERE id = fin.id;
      INSERT INTO item_stock (company_id, item_id, warehouse_id, qty_on_hand, value_on_hand) VALUES (NEW.company_id, fin.id, NEW.output_warehouse_id, NEW.good_qty, v_main)
        ON CONFLICT (item_id, warehouse_id) DO UPDATE SET qty_on_hand = item_stock.qty_on_hand + EXCLUDED.qty_on_hand, value_on_hand = item_stock.value_on_hand + EXCLUDED.value_on_hand;
    END IF;
    FOR cp IN SELECT * FROM production_order_co_products WHERE order_id = NEW.id AND quantity > 0 ORDER BY line_no LOOP
      IF NOT EXISTS (SELECT 1 FROM warehouses WHERE id = cp.warehouse_id AND company_id = NEW.company_id AND status = 'active') THEN
        RAISE EXCEPTION 'The warehouse for a grade is archived or belongs to a different company.';
      END IF;
      PERFORM 1 FROM items WHERE id = cp.item_id FOR UPDATE;
      UPDATE items SET qty_on_hand = qty_on_hand + cp.quantity, value_on_hand = value_on_hand + (SELECT value FROM production_order_co_products WHERE id = cp.id) WHERE id = cp.item_id;
      INSERT INTO item_stock (company_id, item_id, warehouse_id, qty_on_hand, value_on_hand)
        VALUES (NEW.company_id, cp.item_id, cp.warehouse_id, cp.quantity, (SELECT value FROM production_order_co_products WHERE id = cp.id))
        ON CONFLICT (item_id, warehouse_id) DO UPDATE SET qty_on_hand = item_stock.qty_on_hand + EXCLUDED.qty_on_hand, value_on_hand = item_stock.value_on_hand + EXCLUDED.value_on_hand;
    END LOOP;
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
