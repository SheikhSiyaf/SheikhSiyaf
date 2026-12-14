-- 0160 Production, step P1: the optional module, its wastage account, the starting access of the standard job titles, and the tables for formulas
-- (bills of materials) and production orders, with the one-step completion.
--
-- Production is an OPTIONAL MODULE that needs Inventory and nothing else (owner's decision, 2026-12-14): its materials and finished goods are stock
-- items. So its tables point at the always-on core, at items and warehouses (Inventory), at the ledger entry a loss posts, and at each other. They never
-- point at Human resources, CRM, Assets, Logistics or any other module. The database refuses a company that has Production without Inventory.
--
-- Completing an order (the database does the stock, the service posts the entry): the materials leave the order's warehouse at THAT warehouse's average
-- cost (as a goods delivery does), the finished goods enter the output warehouse at that cost shared over the good units, and the scrapped share is the
-- loss. Materials and finished goods are both on 1300 Inventory, so the ledger moves only for the loss: Dr 5360 Production wastage / Cr 1300 Inventory.
-- A run with no loss posts no entry (like a transfer). The materials of a formula are costed only; labour and overhead come in a later step.

-- ---------------------------------------------------------------------------
-- The module: the checks, and each function that spells the list of modules out (rewritten from its own current definition).
-- ---------------------------------------------------------------------------
ALTER TABLE companies DROP CONSTRAINT companies_modules_check;
ALTER TABLE companies ADD CONSTRAINT companies_modules_check
  CHECK (modules <@ ARRAY['Inventory', 'Restaurant', 'Assets', 'Projects', 'HRM', 'CRM', 'Rentals', 'Rooms', 'Manpower', 'Logistics', 'Production', 'Portal']);
ALTER TABLE companies ADD CONSTRAINT companies_production_needs_inventory
  CHECK (NOT ('Production' = ANY (modules)) OR 'Inventory' = ANY (modules));

ALTER TABLE client_roles DROP CONSTRAINT client_roles_requires_module_check;
ALTER TABLE client_roles ADD CONSTRAINT client_roles_requires_module_check
  CHECK (requires_module IS NULL OR requires_module IN ('Inventory', 'Restaurant', 'Rooms', 'Assets', 'Rentals', 'Projects', 'HRM', 'CRM', 'Manpower', 'Logistics', 'Production', 'Portal'));

DO $$
DECLARE f record; def text; fixed text; n int := 0;
BEGIN
  FOR f IN SELECT p.oid, p.proname FROM pg_proc p JOIN pg_namespace ns ON ns.oid = p.pronamespace
           WHERE ns.nspname = 'public' AND p.prokind = 'f'
             AND pg_get_functiondef(p.oid) LIKE '%''Manpower'', ''Logistics''%' AND pg_get_functiondef(p.oid) NOT LIKE '%''Logistics'', ''Production''%'
  LOOP
    def := pg_get_functiondef(f.oid);
    fixed := replace(def, '''Manpower'', ''Logistics''', '''Manpower'', ''Logistics'', ''Production''');
    IF f.proname = 'add_default_client_roles' THEN
      -- Finance looks at it; Operations works in it and, like its other modules, sees no amounts
      fixed := replace(fixed, '"Manpower":"view","Logistics":"view"}', '"Manpower":"view","Logistics":"view","Production":"view"}');
      fixed := replace(fixed, '"Assets":"view","Logistics":"edit"}', '"Assets":"view","Logistics":"edit","Production":"edit"}');
      fixed := replace(fixed, '"Assets","Logistics"]', '"Assets","Logistics","Production"]');
    END IF;
    IF fixed <> def THEN EXECUTE fixed; n := n + 1; END IF;
  END LOOP;
  IF n < 9 THEN RAISE EXCEPTION 'Production: expected to update at least 9 functions that list the modules, updated %', n; END IF;
END $$;

-- the standard job titles that already exist get a start on the new module (an Administrator can change it). A title that was edited keeps its choices.
UPDATE client_roles SET permissions = permissions || jsonb_build_object('Production', CASE WHEN name = 'Client accountant' THEN 'edit' ELSE 'view' END)
WHERE name IN ('Client accountant', 'Client management', 'Owner', 'Finance') AND NOT permissions ? 'Production';
-- Operations works in Production only where the title still hides amounts (so it cannot see a cost or a value); a title that shows amounts gets nothing here
UPDATE client_roles SET permissions = permissions || '{"Production":"edit"}'::jsonb,
                        limits = jsonb_set(limits, '{hideAmounts}', (limits -> 'hideAmounts') || '"Production"'::jsonb)
WHERE name = 'Operations' AND NOT permissions ? 'Production' AND jsonb_typeof(limits -> 'hideAmounts') = 'array' AND NOT (limits -> 'hideAmounts') ? 'Production';

-- ---------------------------------------------------------------------------
-- Account: 5360 Production wastage, added to a company's chart only while it has the module, and it stays (a posted account is never removed).
-- ---------------------------------------------------------------------------
CREATE FUNCTION add_production_accounts(p_company uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  INSERT INTO accounts (company_id, code, name, name_ar, type, cost_centre_required)
  SELECT p_company, '5360', 'Production wastage', 'هدر الإنتاج', 'expense'::account_type, false
  WHERE EXISTS (SELECT 1 FROM companies c WHERE c.id = p_company AND 'Production' = ANY (c.modules))
  ON CONFLICT (company_id, code) DO NOTHING
$$;
REVOKE ALL ON FUNCTION add_production_accounts(uuid) FROM PUBLIC;

CREATE FUNCTION companies_production_accounts() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF 'Production' = ANY (NEW.modules) THEN PERFORM add_production_accounts(NEW.id); END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER companies_production_accounts AFTER INSERT OR UPDATE OF modules ON companies
  FOR EACH ROW EXECUTE FUNCTION companies_production_accounts();

-- ---------------------------------------------------------------------------
-- Formulas: what one batch of a finished item is made of. A line may carry the wastage the plant expects (a percentage added to the quantity needed).
-- ---------------------------------------------------------------------------
CREATE TABLE boms (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  name       text NOT NULL CHECK (btrim(name) <> ''),
  item_id    uuid NOT NULL REFERENCES items(id),
  batch_qty  numeric(18,3) NOT NULL CHECK (batch_qty > 0),
  notes      text,
  status     text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, id)
);
CREATE UNIQUE INDEX boms_name ON boms (company_id, lower(name));

CREATE TABLE bom_lines (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  uuid NOT NULL REFERENCES companies(id),
  bom_id      uuid NOT NULL REFERENCES boms(id),
  line_no     int NOT NULL CHECK (line_no > 0),
  item_id     uuid NOT NULL REFERENCES items(id),
  quantity    numeric(18,3) NOT NULL CHECK (quantity > 0),
  wastage_pct numeric(6,2) NOT NULL DEFAULT 0 CHECK (wastage_pct BETWEEN 0 AND 100),
  UNIQUE (bom_id, item_id),
  UNIQUE (bom_id, line_no)
);

CREATE FUNCTION before_bom_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'A formula is never deleted. Archive it instead.'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF app_user_id() IS NOT NULL THEN NEW.created_by := app_user_id(); END IF;
    NEW.created_at := now();
  ELSIF NEW.company_id <> OLD.company_id OR NEW.created_by <> OLD.created_by THEN
    RAISE EXCEPTION 'A formula stays with its company.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM items WHERE id = NEW.item_id AND company_id = NEW.company_id) THEN RAISE EXCEPTION 'That item belongs to a different company.'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER boms_before_change BEFORE INSERT OR UPDATE OR DELETE ON boms FOR EACH ROW EXECUTE FUNCTION before_bom_change();

CREATE FUNCTION before_bom_line_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE b boms%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;   -- a formula's materials are replaced when it is edited; orders keep their own copy
  SELECT * INTO b FROM boms WHERE id = NEW.bom_id;
  IF b.id IS NULL OR b.company_id <> NEW.company_id THEN RAISE EXCEPTION 'That formula belongs to a different company.'; END IF;
  IF NOT EXISTS (SELECT 1 FROM items WHERE id = NEW.item_id AND company_id = NEW.company_id) THEN RAISE EXCEPTION 'That item belongs to a different company.'; END IF;
  IF NEW.item_id = b.item_id THEN RAISE EXCEPTION 'A formula cannot use its own finished item as a material.'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER bom_lines_before_change BEFORE INSERT OR UPDATE OR DELETE ON bom_lines FOR EACH ROW EXECUTE FUNCTION before_bom_line_change();

-- ---------------------------------------------------------------------------
-- Production orders: a quantity of a finished item to make from a formula. Draft -> completed (or cancelled). The lines are the materials worked out
-- from the formula when the order is made (planned) and the quantities really used (actual, editable until completion). A completed order is final.
-- ---------------------------------------------------------------------------
CREATE TABLE production_orders (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id          uuid NOT NULL REFERENCES companies(id),
  number              text NOT NULL CHECK (btrim(number) <> ''),
  bom_id              uuid NOT NULL REFERENCES boms(id),
  item_id             uuid NOT NULL REFERENCES items(id),
  planned_qty         numeric(18,3) NOT NULL CHECK (planned_qty > 0),
  order_date          date NOT NULL,
  warehouse_id        uuid NOT NULL REFERENCES warehouses(id),
  output_warehouse_id uuid NOT NULL REFERENCES warehouses(id),
  cost_centre_id      uuid,
  status              text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'completed', 'cancelled')),
  notes               text,
  completed_date      date,
  good_qty            numeric(18,3) CHECK (good_qty IS NULL OR good_qty >= 0),
  scrap_qty           numeric(18,3) CHECK (scrap_qty IS NULL OR scrap_qty >= 0),
  material_value      numeric(18,2),
  finished_value      numeric(18,2),
  loss_value          numeric(18,2),
  journal_entry_id    uuid REFERENCES journal_entries(id),
  completed_by        uuid REFERENCES users(id),
  completed_at        timestamptz,
  created_by          uuid NOT NULL REFERENCES users(id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, number),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, cost_centre_id) REFERENCES cost_centres (company_id, id),
  CHECK ((status = 'completed') = (completed_at IS NOT NULL))
);
CREATE INDEX production_orders_status ON production_orders (company_id, status);

CREATE TABLE production_order_lines (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  uuid NOT NULL REFERENCES companies(id),
  order_id    uuid NOT NULL REFERENCES production_orders(id),
  line_no     int NOT NULL CHECK (line_no > 0),
  item_id     uuid NOT NULL REFERENCES items(id),
  planned_qty numeric(18,3) NOT NULL CHECK (planned_qty >= 0),
  actual_qty  numeric(18,3) NOT NULL CHECK (actual_qty >= 0),
  value       numeric(18,2) NOT NULL DEFAULT 0 CHECK (value >= 0),   -- set only by completing the order: the materials at the warehouse's average cost
  UNIQUE (order_id, line_no),
  UNIQUE (order_id, item_id)
);

CREATE FUNCTION before_production_line_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE o production_orders%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN
    SELECT * INTO o FROM production_orders WHERE id = OLD.order_id;
    IF o.status <> 'draft' THEN RAISE EXCEPTION 'The materials of a completed or cancelled production order never change.'; END IF;
    RETURN OLD;
  END IF;
  SELECT * INTO o FROM production_orders WHERE id = NEW.order_id;
  IF o.id IS NULL OR o.company_id <> NEW.company_id THEN RAISE EXCEPTION 'That production order belongs to a different company.'; END IF;
  IF o.status <> 'draft' THEN RAISE EXCEPTION 'The materials of a completed or cancelled production order never change.'; END IF;
  IF NOT EXISTS (SELECT 1 FROM items WHERE id = NEW.item_id AND company_id = NEW.company_id) THEN RAISE EXCEPTION 'That item belongs to a different company.'; END IF;
  IF NEW.item_id = o.item_id THEN RAISE EXCEPTION 'An order cannot use its own finished item as a material.'; END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.value := 0;
  ELSIF NEW.order_id <> OLD.order_id OR NEW.company_id <> OLD.company_id THEN
    RAISE EXCEPTION 'A line stays with its order.';
  ELSIF NEW.value <> OLD.value AND pg_trigger_depth() < 2 THEN
    RAISE EXCEPTION 'The value of a material is set only by completing the order.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER production_lines_before_change BEFORE INSERT OR UPDATE OR DELETE ON production_order_lines FOR EACH ROW EXECUTE FUNCTION before_production_line_change();

CREATE FUNCTION before_production_order_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE l production_order_lines%ROWTYPE; it items%ROWTYPE; fin items%ROWTYPE; wq numeric; wv numeric; v numeric; m numeric := 0; f numeric; loss numeric; n int := 0;
        e journal_entries%ROWTYPE; waste uuid; inv uuid; amt_w numeric; amt_i numeric;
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
  NEW.material_value := NULL; NEW.finished_value := NULL; NEW.loss_value := NULL; NEW.completed_by := NULL; NEW.completed_at := NULL;
  IF TG_OP = 'INSERT' THEN NEW.journal_entry_id := NULL; NEW.completed_date := NULL; NEW.good_qty := NULL; NEW.scrap_qty := NULL; END IF;

  IF NOT EXISTS (SELECT 1 FROM boms WHERE id = NEW.bom_id AND company_id = NEW.company_id)
     OR NOT EXISTS (SELECT 1 FROM items WHERE id = NEW.item_id AND company_id = NEW.company_id)
     OR (SELECT count(*) FROM warehouses WHERE id IN (NEW.warehouse_id, NEW.output_warehouse_id) AND company_id = NEW.company_id) <> (CASE WHEN NEW.warehouse_id = NEW.output_warehouse_id THEN 1 ELSE 2 END) THEN
    RAISE EXCEPTION 'The formula, the item and the warehouses must belong to this company.';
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

  -- The materials leave the warehouse at its own average cost (all its value when all its stock goes), as on a goods delivery.
  FOR l IN SELECT * FROM production_order_lines WHERE order_id = NEW.id ORDER BY line_no LOOP
    n := n + 1;
    SELECT * INTO it FROM items WHERE id = l.item_id FOR UPDATE;
    IF it.company_id <> NEW.company_id THEN RAISE EXCEPTION 'This item belongs to a different company.'; END IF;
    IF l.actual_qty = 0 THEN
      UPDATE production_order_lines SET value = 0 WHERE id = l.id;
      CONTINUE;
    END IF;
    SELECT qty_on_hand, value_on_hand INTO wq, wv FROM item_stock WHERE item_id = l.item_id AND warehouse_id = NEW.warehouse_id FOR UPDATE;
    IF coalesce(wq, 0) < l.actual_qty THEN
      RAISE EXCEPTION 'Not enough stock of % (%) in this warehouse: % there, % needed.', it.name, it.sku, coalesce(wq, 0), l.actual_qty;
    END IF;
    v := CASE WHEN l.actual_qty = wq THEN wv ELSE round(wv * l.actual_qty / wq, 2) END;
    UPDATE items SET qty_on_hand = qty_on_hand - l.actual_qty, value_on_hand = value_on_hand - v WHERE id = it.id;
    UPDATE item_stock SET qty_on_hand = qty_on_hand - l.actual_qty, value_on_hand = value_on_hand - v WHERE item_id = it.id AND warehouse_id = NEW.warehouse_id;
    UPDATE production_order_lines SET value = v WHERE id = l.id;
    m := m + v;
  END LOOP;
  IF n = 0 THEN RAISE EXCEPTION 'A production order needs at least one material.'; END IF;

  -- The good units carry their share of the material value; the rest is the loss.
  f := round(m * NEW.good_qty / (NEW.good_qty + NEW.scrap_qty), 2);
  loss := m - f;
  IF NEW.good_qty > 0 THEN
    SELECT * INTO fin FROM items WHERE id = NEW.item_id FOR UPDATE;
    UPDATE items SET qty_on_hand = qty_on_hand + NEW.good_qty, value_on_hand = value_on_hand + f WHERE id = fin.id;
    INSERT INTO item_stock (company_id, item_id, warehouse_id, qty_on_hand, value_on_hand) VALUES (NEW.company_id, fin.id, NEW.output_warehouse_id, NEW.good_qty, f)
      ON CONFLICT (item_id, warehouse_id) DO UPDATE SET qty_on_hand = item_stock.qty_on_hand + EXCLUDED.qty_on_hand, value_on_hand = item_stock.value_on_hand + EXCLUDED.value_on_hand;
  END IF;

  -- The journal entry moves only the loss: out of 1300 Inventory into 5360 Production wastage. No loss, no entry.
  IF loss = 0 THEN
    IF NEW.journal_entry_id IS NOT NULL THEN RAISE EXCEPTION 'A run with no loss posts no entry.'; END IF;
  ELSE
    SELECT * INTO e FROM journal_entries WHERE id = NEW.journal_entry_id;
    SELECT id INTO waste FROM accounts WHERE company_id = NEW.company_id AND code = '5360';
    SELECT id INTO inv   FROM accounts WHERE company_id = NEW.company_id AND code = '1300';
    SELECT coalesce(sum(debit - credit), 0) INTO amt_w FROM journal_lines WHERE entry_id = NEW.journal_entry_id AND account_id = waste;
    SELECT coalesce(sum(credit - debit), 0) INTO amt_i FROM journal_lines WHERE entry_id = NEW.journal_entry_id AND account_id = inv;
    IF e.id IS NULL OR e.source_id IS DISTINCT FROM NEW.id OR e.company_id <> NEW.company_id OR e.entry_date <> NEW.completed_date OR amt_w <> loss OR amt_i <> loss THEN
      RAISE EXCEPTION 'A production run with a loss needs its own journal entry: % to 5360 Production wastage from 1300 Inventory.', loss;
    END IF;
  END IF;

  NEW.material_value := m; NEW.finished_value := f; NEW.loss_value := loss;
  NEW.completed_by := coalesce(app_user_id(), NEW.created_by);
  NEW.completed_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER production_orders_before_change BEFORE INSERT OR UPDATE OR DELETE ON production_orders FOR EACH ROW EXECUTE FUNCTION before_production_order_change();

-- ---------------------------------------------------------------------------
-- Audit and row-level security: members read their company's rows; the posting roles write. Orders and formulas are never deleted (archive, cancel);
-- the lines of a formula and of a draft order can be replaced, so those two tables also allow a delete (the triggers above refuse it on a final order).
-- ---------------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['boms', 'bom_lines', 'production_orders', 'production_order_lines'] LOOP
    EXECUTE format('CREATE TRIGGER %I AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION audit_row()', t || '_audit', t);
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR SELECT USING (company_id = ANY (app_company_ids()))', t || '_read', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR INSERT WITH CHECK (app_has_role(company_id, posting_roles()))', t || '_insert', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR UPDATE USING (app_has_role(company_id, posting_roles())) WITH CHECK (app_has_role(company_id, posting_roles()))', t || '_update', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO nusuh_app', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['bom_lines', 'production_order_lines'] LOOP
    EXECUTE format('CREATE POLICY %I ON %I FOR DELETE USING (app_has_role(company_id, posting_roles()))', t || '_delete', t);
    EXECUTE format('GRANT DELETE ON %I TO nusuh_app', t);
  END LOOP;
END $$;

-- companies that already have the module (none today) get the account too
SELECT add_production_accounts(id) FROM companies WHERE 'Production' = ANY (modules);
