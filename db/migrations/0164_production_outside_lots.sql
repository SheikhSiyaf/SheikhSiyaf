-- Production, step P4: outside processors, and lots with expiry dates (traceability).
--
-- OUTSIDE PROCESSORS. A production order can name a supplier as the processor (the company that does the work outside). The processor's charge is
-- recorded the usual way, as an expense bill from that supplier, and is then moved into the cost of the finished goods as a conversion cost (IAS 2.10-12) on
-- an 'outside_processing' cost line. The cost line can point at the bill it comes from: the bill must be an issued bill of that processor, and the same bill
-- can never be moved into stock for more than its net total across all orders, so nothing is counted twice. The ledger logic is the one P2 already has.
--
-- LOTS. A formula can ask for lots: the order then gives its good output a lot number and an expiry date (shelf life in days from completion), and the
-- materials it used are matched to lots of earlier production, earliest expiry first, without using an expired lot. This is TRACEABILITY of what production made
-- and used. It is not a lot ledger for all stock: sales, transfers and adjustments do not move a lot, so the lot screen says so plainly.

-- Formulas and orders
ALTER TABLE boms
  ADD COLUMN track_lots boolean NOT NULL DEFAULT false,
  ADD COLUMN shelf_life_days int CHECK (shelf_life_days IS NULL OR shelf_life_days > 0),
  ADD CONSTRAINT boms_shelf_life_needs_lots CHECK (shelf_life_days IS NULL OR track_lots);

ALTER TABLE production_orders
  ADD COLUMN processor_id uuid REFERENCES contacts(id),
  ADD COLUMN track_lots boolean NOT NULL DEFAULT false,
  ADD COLUMN shelf_life_days int CHECK (shelf_life_days IS NULL OR shelf_life_days > 0),
  ADD CONSTRAINT production_orders_shelf_life_needs_lots CHECK (shelf_life_days IS NULL OR track_lots);

CREATE FUNCTION before_production_processor() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.processor_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM contacts WHERE id = NEW.processor_id AND company_id = NEW.company_id AND is_supplier) THEN
    RAISE EXCEPTION 'The processor must be a supplier of this company.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER production_orders_processor BEFORE INSERT OR UPDATE ON production_orders FOR EACH ROW EXECUTE FUNCTION before_production_processor();

-- A new kind of conversion cost, and the bill it comes from
ALTER TABLE production_order_costs DROP CONSTRAINT production_order_costs_kind_check;
ALTER TABLE production_order_costs ADD CONSTRAINT production_order_costs_kind_check
  CHECK (kind IN ('labour', 'variable_overhead', 'fixed_overhead', 'depreciation', 'outside_processing'));
ALTER TABLE production_order_costs ADD COLUMN bill_id uuid REFERENCES documents(id);

CREATE FUNCTION before_production_cost_bill() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE o production_orders%ROWTYPE; d documents%ROWTYPE; used numeric;
BEGIN
  IF NEW.bill_id IS NULL THEN RETURN NEW; END IF;
  SELECT * INTO o FROM production_orders WHERE id = NEW.order_id;
  SELECT * INTO d FROM documents WHERE id = NEW.bill_id;
  IF NEW.kind <> 'outside_processing' THEN RAISE EXCEPTION 'Only an outside processing cost can point at a bill.'; END IF;
  IF d.id IS NULL OR d.company_id <> NEW.company_id OR d.type <> 'bill' OR d.status <> 'issued' THEN
    RAISE EXCEPTION 'Choose an issued bill of this company.';
  END IF;
  IF o.processor_id IS NULL OR d.contact_id <> o.processor_id THEN
    RAISE EXCEPTION 'The bill must be from the processor named on the order.';
  END IF;
  SELECT coalesce(sum(k.pool_amount), 0) INTO used
    FROM production_order_costs k JOIN production_orders p ON p.id = k.order_id
   WHERE k.bill_id = NEW.bill_id AND p.status <> 'cancelled' AND k.order_id <> NEW.order_id;
  IF used + NEW.pool_amount > d.net_total THEN
    RAISE EXCEPTION 'More of this bill is being moved into stock than it is worth (bill net %, already used %).', d.net_total, used;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER production_cost_bill_check BEFORE INSERT ON production_order_costs FOR EACH ROW EXECUTE FUNCTION before_production_cost_bill();

-- Lots: one lot for the good output of a completed order, and the lots its materials came from
CREATE TABLE production_lots (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    uuid NOT NULL REFERENCES companies(id),
  order_id      uuid NOT NULL REFERENCES production_orders(id),
  item_id       uuid NOT NULL REFERENCES items(id),
  warehouse_id  uuid NOT NULL REFERENCES warehouses(id),
  lot_no        text NOT NULL CHECK (btrim(lot_no) <> ''),
  produced_qty  numeric(18,3) NOT NULL CHECK (produced_qty > 0),
  used_qty      numeric(18,3) NOT NULL DEFAULT 0 CHECK (used_qty >= 0 AND used_qty <= produced_qty),
  produced_date date NOT NULL,
  expiry_date   date,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, item_id, lot_no),
  UNIQUE (order_id),
  CHECK (expiry_date IS NULL OR expiry_date >= produced_date)
);
CREATE TABLE production_lot_uses (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  order_id   uuid NOT NULL REFERENCES production_orders(id),
  lot_id     uuid NOT NULL REFERENCES production_lots(id),
  qty        numeric(18,3) NOT NULL CHECK (qty > 0),
  UNIQUE (order_id, lot_id)
);

CREATE FUNCTION before_production_lot_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE o production_orders%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'A production lot is never deleted.'; END IF;
  IF TG_OP = 'INSERT' THEN
    SELECT * INTO o FROM production_orders WHERE id = NEW.order_id;
    IF o.id IS NULL OR o.company_id <> NEW.company_id OR o.status <> 'completed' OR o.item_id <> NEW.item_id THEN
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
CREATE TRIGGER production_lots_before_change BEFORE INSERT OR UPDATE OR DELETE ON production_lots FOR EACH ROW EXECUTE FUNCTION before_production_lot_change();

CREATE FUNCTION before_production_lot_use_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE o production_orders%ROWTYPE; l production_lots%ROWTYPE;
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'A record of which lots production used is never changed or deleted.'; END IF;
  SELECT * INTO o FROM production_orders WHERE id = NEW.order_id;
  SELECT * INTO l FROM production_lots WHERE id = NEW.lot_id;
  IF o.id IS NULL OR l.id IS NULL OR o.company_id <> NEW.company_id OR l.company_id <> NEW.company_id OR o.status <> 'completed' THEN
    RAISE EXCEPTION 'Lots are recorded when a production order of the same company is completed.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER production_lot_uses_before_change BEFORE INSERT OR UPDATE OR DELETE ON production_lot_uses FOR EACH ROW EXECUTE FUNCTION before_production_lot_use_change();

-- Nothing here is ever deleted, and only a lot's used quantity is ever updated (the trigger above), so there is no delete grant or policy.
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['production_lots', 'production_lot_uses'] LOOP
    EXECUTE format('CREATE TRIGGER %I AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION audit_row()', t || '_audit', t);
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR SELECT USING (company_id = ANY (app_company_ids()))', t || '_read', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR INSERT WITH CHECK (app_has_role(company_id, posting_roles()))', t || '_insert', t);
  END LOOP;
  CREATE POLICY production_lots_update ON production_lots FOR UPDATE USING (app_has_role(company_id, posting_roles())) WITH CHECK (app_has_role(company_id, posting_roles()));
  GRANT SELECT, INSERT, UPDATE ON production_lots TO nusuh_app;
  GRANT SELECT, INSERT ON production_lot_uses TO nusuh_app;
END $$;
