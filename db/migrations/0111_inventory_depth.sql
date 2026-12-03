-- 0111 Inventory depth: several warehouses, transfers between them, stock counts that post gains and losses, price lists.
--
-- Design (kept small so the books stay simple and exact):
--  * One average cost per item for the whole company (items.value_on_hand is unchanged). Warehouses split only the QUANTITY:
--    item_stock holds the quantity in each warehouse and always adds up to items.qty_on_hand (both are changed by the same trigger).
--  * Every goods note (GRN / GDN) belongs to a warehouse; sales and the counter use the company's default warehouse unless told otherwise.
--  * A transfer moves quantity between two warehouses. Value does not change, so it posts no journal entry.
--  * A stock count compares counted with system quantity per warehouse. Posting makes one GRN (gains, at the item's average cost, or a typed cost
--    when the item has no stock) and one GDN (losses, at average cost) against a Stock adjustments expense account. Both are ordinary goods notes.
--  * Posted notes, transfers and counts are never changed. Corrections are new documents.
--  * Price lists give a customer's own price per item; the contact points at one list.
-- Existing stock goes to a "Main warehouse" made for each company. Reversible only before use: drop the new tables and columns.

-- ---------------------------------------------------------------------------
-- Warehouses
CREATE TABLE warehouses (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  name       text NOT NULL CHECK (btrim(name) <> ''),
  name_ar    text,
  is_default boolean NOT NULL DEFAULT false,
  status     text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, name),
  CHECK (NOT (is_default AND status = 'archived'))
);
CREATE UNIQUE INDEX warehouses_one_default ON warehouses (company_id) WHERE is_default;

-- The company's default warehouse; made on first use when the company has none.
CREATE FUNCTION default_warehouse(p_company uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE w uuid;
BEGIN
  IF app_user_id() IS NOT NULL AND NOT (p_company = ANY (app_company_ids())) THEN RAISE EXCEPTION 'That belongs to a different company.'; END IF;
  SELECT id INTO w FROM warehouses WHERE company_id = p_company AND is_default;
  IF w IS NULL THEN
    INSERT INTO warehouses (company_id, name, name_ar, is_default) VALUES (p_company, 'Main warehouse', 'المستودع الرئيسي', true) RETURNING id INTO w;
  END IF;
  RETURN w;
END $$;

GRANT EXECUTE ON FUNCTION default_warehouse(uuid) TO nusuh_app;

INSERT INTO warehouses (company_id, name, name_ar, is_default)
SELECT id, 'Main warehouse', 'المستودع الرئيسي', true FROM companies;

-- ---------------------------------------------------------------------------
-- Quantity in each warehouse
CREATE TABLE item_stock (
  company_id   uuid NOT NULL REFERENCES companies(id),
  item_id      uuid NOT NULL REFERENCES items(id),
  warehouse_id uuid NOT NULL REFERENCES warehouses(id),
  qty_on_hand  numeric(18,3) NOT NULL DEFAULT 0 CHECK (qty_on_hand >= 0),
  PRIMARY KEY (item_id, warehouse_id)
);
CREATE INDEX item_stock_warehouse ON item_stock (warehouse_id);

INSERT INTO item_stock (company_id, item_id, warehouse_id, qty_on_hand)
SELECT i.company_id, i.id, w.id, i.qty_on_hand FROM items i JOIN warehouses w ON w.company_id = i.company_id AND w.is_default WHERE i.qty_on_hand > 0;

CREATE FUNCTION before_item_stock_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF pg_trigger_depth() < 2 THEN
    RAISE EXCEPTION 'Stock changes only through goods notes, transfers and counts.';
  END IF;
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Stock lines are never deleted.'; END IF;
  IF NOT EXISTS (SELECT 1 FROM items WHERE id = NEW.item_id AND company_id = NEW.company_id)
     OR NOT EXISTS (SELECT 1 FROM warehouses WHERE id = NEW.warehouse_id AND company_id = NEW.company_id) THEN
    RAISE EXCEPTION 'That belongs to a different company.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER item_stock_before_change BEFORE INSERT OR UPDATE OR DELETE ON item_stock FOR EACH ROW EXECUTE FUNCTION before_item_stock_change();

-- A warehouse keeps its company, and one with stock in it is not archived.
CREATE FUNCTION before_warehouse_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF app_user_id() IS NOT NULL THEN NEW.created_by := app_user_id(); END IF;
    NEW.created_at := now(); NEW.name := btrim(NEW.name);
    RETURN NEW;
  END IF;
  IF NEW.company_id <> OLD.company_id THEN RAISE EXCEPTION 'A warehouse stays with its company.'; END IF;
  NEW.name := btrim(NEW.name);
  IF NEW.status = 'archived' AND OLD.status <> 'archived' THEN
    IF NEW.is_default THEN RAISE EXCEPTION 'Make another warehouse the default before archiving this one.'; END IF;
    IF EXISTS (SELECT 1 FROM item_stock WHERE warehouse_id = NEW.id AND qty_on_hand > 0) THEN
      RAISE EXCEPTION 'This warehouse still holds stock. Move it to another warehouse first.';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER warehouses_before_change BEFORE INSERT OR UPDATE ON warehouses FOR EACH ROW EXECUTE FUNCTION before_warehouse_change();
CREATE TRIGGER warehouses_no_delete BEFORE DELETE ON warehouses FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- ---------------------------------------------------------------------------
-- Goods notes belong to a warehouse; counts and transfers (below) add to them.
CREATE TABLE stock_counts (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id            uuid NOT NULL REFERENCES companies(id),
  warehouse_id          uuid NOT NULL REFERENCES warehouses(id),
  status                text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'posted')),
  number                text,
  count_date            date NOT NULL,
  notes                 text,
  adjustment_account_id uuid NOT NULL REFERENCES accounts(id),
  gain_note_id          uuid,
  loss_note_id          uuid,
  created_by            uuid NOT NULL REFERENCES users(id),
  created_at            timestamptz NOT NULL DEFAULT now(),
  posted_by             uuid REFERENCES users(id),
  posted_at             timestamptz,
  UNIQUE (company_id, number),
  CHECK ((status = 'draft') = (number IS NULL))
);

ALTER TABLE stock_notes DISABLE TRIGGER USER;
ALTER TABLE stock_notes ADD COLUMN warehouse_id uuid REFERENCES warehouses(id),
  ADD COLUMN adjustment boolean NOT NULL DEFAULT false,
  ADD COLUMN count_id uuid REFERENCES stock_counts(id);
UPDATE stock_notes n SET warehouse_id = (SELECT id FROM warehouses w WHERE w.company_id = n.company_id AND w.is_default);
ALTER TABLE stock_notes ALTER COLUMN warehouse_id SET NOT NULL,
  ADD CONSTRAINT stock_notes_adjustment_count CHECK (adjustment = (count_id IS NOT NULL));
ALTER TABLE stock_notes ENABLE TRIGGER USER;
CREATE INDEX stock_notes_warehouse ON stock_notes (warehouse_id);
ALTER TABLE stock_counts ADD FOREIGN KEY (gain_note_id) REFERENCES stock_notes(id), ADD FOREIGN KEY (loss_note_id) REFERENCES stock_notes(id);

-- An adjustment note posts against an expense account (a gain is a credit to it); other notes keep the old rule.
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
END $$;

CREATE OR REPLACE FUNCTION before_stock_note_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE l stock_note_lines%ROWTYPE; it items%ROWTYPE; expected numeric; total numeric := 0; n int := 0;
        inv uuid; inv_amount numeric; e journal_entries%ROWTYPE; wq numeric;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'draft' THEN RAISE EXCEPTION 'Posted goods notes are never changed. Record a new note to correct one.'; END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' THEN RAISE EXCEPTION 'New goods notes start as drafts.'; END IF;
    IF app_user_id() IS NOT NULL THEN NEW.created_by := app_user_id(); END IF;
    NEW.created_at := now(); NEW.number := NULL; NEW.journal_entry_id := NULL; NEW.posted_by := NULL; NEW.posted_at := NULL; NEW.total_value := 0;
    NEW.warehouse_id := coalesce(NEW.warehouse_id, default_warehouse(NEW.company_id));
    PERFORM check_stock_note_head(NEW);
    RETURN NEW;
  END IF;
  IF NEW.company_id <> OLD.company_id OR NEW.type <> OLD.type OR NEW.created_by <> OLD.created_by OR OLD.status <> 'draft'
     OR NEW.adjustment <> OLD.adjustment OR NEW.count_id IS DISTINCT FROM OLD.count_id THEN
    RAISE EXCEPTION 'Posted goods notes are never changed. Record a new note to correct one.';
  END IF;
  NEW.warehouse_id := coalesce(NEW.warehouse_id, OLD.warehouse_id);
  PERFORM check_stock_note_head(NEW);
  IF NEW.status = 'draft' THEN
    IF NEW.journal_entry_id IS NOT NULL THEN RAISE EXCEPTION 'A draft has no journal entry yet.'; END IF;
    RETURN NEW;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM warehouses WHERE id = NEW.warehouse_id AND status = 'active') THEN
    RAISE EXCEPTION 'This warehouse is archived.';
  END IF;

  -- Posting: move the stock line by line, at cost (GRN) or at the average cost (GDN), in the note's warehouse.
  FOR l IN SELECT * FROM stock_note_lines WHERE note_id = NEW.id ORDER BY line_no LOOP
    n := n + 1;
    SELECT * INTO it FROM items WHERE id = l.item_id FOR UPDATE;
    IF it.company_id <> NEW.company_id THEN RAISE EXCEPTION 'This item belongs to a different company.'; END IF;
    IF NEW.type = 'grn' THEN
      UPDATE items SET qty_on_hand = qty_on_hand + l.quantity, value_on_hand = value_on_hand + l.value WHERE id = it.id;
      INSERT INTO item_stock (company_id, item_id, warehouse_id, qty_on_hand) VALUES (NEW.company_id, it.id, NEW.warehouse_id, l.quantity)
        ON CONFLICT (item_id, warehouse_id) DO UPDATE SET qty_on_hand = item_stock.qty_on_hand + EXCLUDED.qty_on_hand;
    ELSE
      IF l.quantity > it.qty_on_hand THEN
        RAISE EXCEPTION 'Not enough stock of % (%): % in stock, % to deliver.', it.name, it.sku, it.qty_on_hand, l.quantity;
      END IF;
      SELECT qty_on_hand INTO wq FROM item_stock WHERE item_id = it.id AND warehouse_id = NEW.warehouse_id FOR UPDATE;
      IF coalesce(wq, 0) < l.quantity THEN
        RAISE EXCEPTION 'Not enough stock of % (%) in this warehouse: % there, % to deliver.', it.name, it.sku, coalesce(wq, 0), l.quantity;
      END IF;
      expected := CASE WHEN l.quantity = it.qty_on_hand THEN it.value_on_hand ELSE round(it.value_on_hand * l.quantity / it.qty_on_hand, 2) END;
      IF l.value <> expected THEN
        RAISE EXCEPTION 'The cost of % must be % (average cost).', it.name, expected;
      END IF;
      UPDATE items SET qty_on_hand = qty_on_hand - l.quantity, value_on_hand = value_on_hand - l.value WHERE id = it.id;
      UPDATE item_stock SET qty_on_hand = qty_on_hand - l.quantity WHERE item_id = it.id AND warehouse_id = NEW.warehouse_id;
    END IF;
    total := total + l.value;
  END LOOP;
  IF n = 0 THEN RAISE EXCEPTION 'Add at least one item.'; END IF;
  IF NEW.total_value <> total THEN RAISE EXCEPTION 'The note total must equal its lines (%).', total; END IF;
  IF NEW.number IS NULL THEN RAISE EXCEPTION 'A posted note needs its number.'; END IF;

  -- The journal entry moves the same value in and out of 1300 Inventory.
  IF total = 0 THEN
    IF NEW.journal_entry_id IS NOT NULL THEN RAISE EXCEPTION 'A note with no value posts no entry.'; END IF;
  ELSE
    SELECT * INTO e FROM journal_entries WHERE id = NEW.journal_entry_id;
    SELECT id INTO inv FROM accounts WHERE company_id = NEW.company_id AND code = '1300';
    SELECT coalesce(sum(CASE WHEN NEW.type = 'grn' THEN debit - credit ELSE credit - debit END), 0) INTO inv_amount
      FROM journal_lines WHERE entry_id = NEW.journal_entry_id AND account_id = inv;
    IF e.id IS NULL OR e.source_id IS DISTINCT FROM NEW.id OR e.company_id <> NEW.company_id OR e.entry_date <> NEW.note_date OR inv_amount <> total THEN
      RAISE EXCEPTION 'A posted goods note needs its own journal entry for its value on 1300 Inventory.';
    END IF;
  END IF;
  NEW.posted_by := coalesce(app_user_id(), NEW.created_by);
  NEW.posted_at := now();
  RETURN NEW;
END $$;

-- ---------------------------------------------------------------------------
-- Count lines and the rules for a count
CREATE TABLE stock_count_lines (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  uuid NOT NULL REFERENCES companies(id),
  count_id    uuid NOT NULL REFERENCES stock_counts(id),
  item_id     uuid NOT NULL REFERENCES items(id),
  counted_qty numeric(18,3) NOT NULL CHECK (counted_qty >= 0),
  system_qty  numeric(18,3) CHECK (system_qty IS NULL OR system_qty >= 0),   -- read from the books at the moment the count is posted
  gain_cost   numeric(18,2) CHECK (gain_cost IS NULL OR gain_cost >= 0),     -- cost per unit for a gain on an item with no stock value
  UNIQUE (count_id, item_id)
);

CREATE FUNCTION before_stock_count_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE a accounts%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'draft' THEN RAISE EXCEPTION 'A posted stock count is never changed. Record a new count.'; END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' THEN RAISE EXCEPTION 'New stock counts start as drafts.'; END IF;
    IF app_user_id() IS NOT NULL THEN NEW.created_by := app_user_id(); END IF;
    NEW.created_at := now(); NEW.number := NULL; NEW.posted_by := NULL; NEW.posted_at := NULL; NEW.gain_note_id := NULL; NEW.loss_note_id := NULL;
  ELSIF OLD.status <> 'draft' OR NEW.company_id <> OLD.company_id OR NEW.created_by <> OLD.created_by THEN
    RAISE EXCEPTION 'A posted stock count is never changed. Record a new count.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM warehouses WHERE id = NEW.warehouse_id AND company_id = NEW.company_id AND status = 'active') THEN
    RAISE EXCEPTION 'Choose an active warehouse of this company.';
  END IF;
  SELECT * INTO a FROM accounts WHERE id = NEW.adjustment_account_id;
  IF a.company_id IS DISTINCT FROM NEW.company_id OR a.type <> 'expense' OR a.code = '1300' THEN
    RAISE EXCEPTION 'Stock adjustments are posted to an expense account.';
  END IF;
  IF NEW.status = 'posted' THEN
    IF NEW.number IS NULL THEN RAISE EXCEPTION 'A posted count needs its number.'; END IF;
    IF NEW.gain_note_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM stock_notes WHERE id = NEW.gain_note_id AND count_id = NEW.id AND type = 'grn' AND status = 'posted')
       OR NEW.loss_note_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM stock_notes WHERE id = NEW.loss_note_id AND count_id = NEW.id AND type = 'gdn' AND status = 'posted') THEN
      RAISE EXCEPTION 'The gain and loss notes of a count must be posted for this count.';
    END IF;
    IF EXISTS (SELECT 1 FROM stock_count_lines WHERE count_id = NEW.id AND system_qty IS NULL) THEN
      RAISE EXCEPTION 'Every counted line needs the system quantity it was compared with.';
    END IF;
    NEW.posted_by := coalesce(app_user_id(), NEW.created_by);
    NEW.posted_at := now();
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER stock_counts_before_change BEFORE INSERT OR UPDATE OR DELETE ON stock_counts FOR EACH ROW EXECUTE FUNCTION before_stock_count_change();

CREATE FUNCTION before_stock_count_line_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE c stock_counts%ROWTYPE;
BEGIN
  SELECT * INTO c FROM stock_counts WHERE id = CASE WHEN TG_OP = 'DELETE' THEN OLD.count_id ELSE NEW.count_id END;
  IF c.status <> 'draft' THEN RAISE EXCEPTION 'A posted stock count is never changed. Record a new count.'; END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  IF NEW.company_id <> c.company_id OR NOT EXISTS (SELECT 1 FROM items WHERE id = NEW.item_id AND company_id = c.company_id) THEN
    RAISE EXCEPTION 'That belongs to a different company.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER stock_count_lines_before_change BEFORE INSERT OR UPDATE OR DELETE ON stock_count_lines FOR EACH ROW EXECUTE FUNCTION before_stock_count_line_change();

-- ---------------------------------------------------------------------------
-- Transfers between warehouses (quantity only; no journal entry because the value does not change)
CREATE TABLE stock_transfers (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id        uuid NOT NULL REFERENCES companies(id),
  status            text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'posted')),
  number            text,
  transfer_date     date NOT NULL,
  from_warehouse_id uuid NOT NULL REFERENCES warehouses(id),
  to_warehouse_id   uuid NOT NULL REFERENCES warehouses(id),
  notes             text,
  created_by        uuid NOT NULL REFERENCES users(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  posted_by         uuid REFERENCES users(id),
  posted_at         timestamptz,
  UNIQUE (company_id, number),
  CHECK (from_warehouse_id <> to_warehouse_id),
  CHECK ((status = 'draft') = (number IS NULL))
);
CREATE TABLE stock_transfer_lines (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  uuid NOT NULL REFERENCES companies(id),
  transfer_id uuid NOT NULL REFERENCES stock_transfers(id),
  line_no     int NOT NULL CHECK (line_no > 0),
  item_id     uuid NOT NULL REFERENCES items(id),
  quantity    numeric(18,3) NOT NULL CHECK (quantity > 0),
  UNIQUE (transfer_id, line_no)
);

CREATE FUNCTION before_stock_transfer_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE l stock_transfer_lines%ROWTYPE; it items%ROWTYPE; wq numeric; n int := 0;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'draft' THEN RAISE EXCEPTION 'A posted transfer is never changed. Record a new transfer to correct it.'; END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' THEN RAISE EXCEPTION 'New transfers start as drafts.'; END IF;
    IF app_user_id() IS NOT NULL THEN NEW.created_by := app_user_id(); END IF;
    NEW.created_at := now(); NEW.number := NULL; NEW.posted_by := NULL; NEW.posted_at := NULL;
  ELSIF OLD.status <> 'draft' OR NEW.company_id <> OLD.company_id OR NEW.created_by <> OLD.created_by THEN
    RAISE EXCEPTION 'A posted transfer is never changed. Record a new transfer to correct it.';
  END IF;
  IF (SELECT count(*) FROM warehouses WHERE id IN (NEW.from_warehouse_id, NEW.to_warehouse_id) AND company_id = NEW.company_id) <> 2 THEN
    RAISE EXCEPTION 'Choose two warehouses of this company.';
  END IF;
  IF NEW.status = 'draft' THEN RETURN NEW; END IF;
  IF NEW.number IS NULL THEN RAISE EXCEPTION 'A posted transfer needs its number.'; END IF;
  IF NOT EXISTS (SELECT 1 FROM warehouses WHERE id = NEW.to_warehouse_id AND status = 'active') THEN RAISE EXCEPTION 'The receiving warehouse is archived.'; END IF;
  FOR l IN SELECT * FROM stock_transfer_lines WHERE transfer_id = NEW.id ORDER BY line_no LOOP
    n := n + 1;
    SELECT * INTO it FROM items WHERE id = l.item_id FOR UPDATE;
    SELECT qty_on_hand INTO wq FROM item_stock WHERE item_id = l.item_id AND warehouse_id = NEW.from_warehouse_id FOR UPDATE;
    IF coalesce(wq, 0) < l.quantity THEN
      RAISE EXCEPTION 'Not enough stock of % (%) in the sending warehouse: % there, % to move.', it.name, it.sku, coalesce(wq, 0), l.quantity;
    END IF;
    UPDATE item_stock SET qty_on_hand = qty_on_hand - l.quantity WHERE item_id = l.item_id AND warehouse_id = NEW.from_warehouse_id;
    INSERT INTO item_stock (company_id, item_id, warehouse_id, qty_on_hand) VALUES (NEW.company_id, l.item_id, NEW.to_warehouse_id, l.quantity)
      ON CONFLICT (item_id, warehouse_id) DO UPDATE SET qty_on_hand = item_stock.qty_on_hand + EXCLUDED.qty_on_hand;
  END LOOP;
  IF n = 0 THEN RAISE EXCEPTION 'Add at least one item.'; END IF;
  NEW.posted_by := coalesce(app_user_id(), NEW.created_by);
  NEW.posted_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER stock_transfers_before_change BEFORE INSERT OR UPDATE OR DELETE ON stock_transfers FOR EACH ROW EXECUTE FUNCTION before_stock_transfer_change();

CREATE FUNCTION before_stock_transfer_line_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE t stock_transfers%ROWTYPE;
BEGIN
  SELECT * INTO t FROM stock_transfers WHERE id = CASE WHEN TG_OP = 'DELETE' THEN OLD.transfer_id ELSE NEW.transfer_id END;
  IF t.status <> 'draft' THEN RAISE EXCEPTION 'A posted transfer is never changed. Record a new transfer to correct it.'; END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  IF NEW.company_id <> t.company_id OR NOT EXISTS (SELECT 1 FROM items WHERE id = NEW.item_id AND company_id = t.company_id) THEN
    RAISE EXCEPTION 'That belongs to a different company.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER stock_transfer_lines_before_change BEFORE INSERT OR UPDATE OR DELETE ON stock_transfer_lines FOR EACH ROW EXECUTE FUNCTION before_stock_transfer_line_change();

-- ---------------------------------------------------------------------------
-- Price lists
CREATE TABLE price_lists (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  name       text NOT NULL CHECK (btrim(name) <> ''),
  name_ar    text,
  status     text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, name)
);
CREATE TABLE price_list_items (
  company_id    uuid NOT NULL REFERENCES companies(id),
  price_list_id uuid NOT NULL REFERENCES price_lists(id),
  item_id       uuid NOT NULL REFERENCES items(id),
  price         numeric(18,2) NOT NULL CHECK (price >= 0),
  PRIMARY KEY (price_list_id, item_id)
);
ALTER TABLE contacts ADD COLUMN price_list_id uuid REFERENCES price_lists(id);

CREATE FUNCTION before_price_list_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF app_user_id() IS NOT NULL THEN NEW.created_by := app_user_id(); END IF;
    NEW.created_at := now();
  ELSIF NEW.company_id <> OLD.company_id THEN RAISE EXCEPTION 'A price list stays with its company.';
  END IF;
  NEW.name := btrim(NEW.name);
  RETURN NEW;
END $$;
CREATE TRIGGER price_lists_before_change BEFORE INSERT OR UPDATE ON price_lists FOR EACH ROW EXECUTE FUNCTION before_price_list_change();
CREATE TRIGGER price_lists_no_delete BEFORE DELETE ON price_lists FOR EACH ROW EXECUTE FUNCTION forbid_change();

CREATE FUNCTION before_price_list_item_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  IF NOT EXISTS (SELECT 1 FROM price_lists WHERE id = NEW.price_list_id AND company_id = NEW.company_id)
     OR NOT EXISTS (SELECT 1 FROM items WHERE id = NEW.item_id AND company_id = NEW.company_id) THEN
    RAISE EXCEPTION 'That belongs to a different company.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER price_list_items_before_change BEFORE INSERT OR UPDATE OR DELETE ON price_list_items FOR EACH ROW EXECUTE FUNCTION before_price_list_item_change();

CREATE FUNCTION before_contact_price_list() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.price_list_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM price_lists WHERE id = NEW.price_list_id AND company_id = NEW.company_id) THEN
    RAISE EXCEPTION 'Choose a price list of this company.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER contacts_price_list BEFORE INSERT OR UPDATE OF price_list_id ON contacts FOR EACH ROW EXECUTE FUNCTION before_contact_price_list();

-- ---------------------------------------------------------------------------
-- Stock adjustments account for companies that already have a chart (new companies get it from the template).
INSERT INTO accounts (company_id, code, name, name_ar, type)
SELECT c.id, '5070', 'Stock adjustments', 'تسويات المخزون', 'expense'
FROM companies c
WHERE NOT EXISTS (SELECT 1 FROM accounts a WHERE a.company_id = c.id AND a.code = '5070')
  AND EXISTS (SELECT 1 FROM accounts a WHERE a.company_id = c.id AND a.type = 'expense');

-- ---------------------------------------------------------------------------
-- Audit and row-level security
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['warehouses', 'item_stock', 'stock_counts', 'stock_count_lines', 'stock_transfers', 'stock_transfer_lines', 'price_lists', 'price_list_items'] LOOP
    IF t <> 'item_stock' THEN
      EXECUTE format('CREATE TRIGGER %I AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION audit_row()', t || '_audit', t);
    END IF;
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR SELECT USING (company_id = ANY (app_company_ids()))', t || '_read', t);
    IF t <> 'item_stock' THEN
      EXECUTE format('CREATE POLICY %I ON %I FOR INSERT WITH CHECK (app_has_role(company_id, posting_roles()))', t || '_insert', t);
      EXECUTE format('CREATE POLICY %I ON %I FOR UPDATE USING (app_has_role(company_id, posting_roles())) WITH CHECK (app_has_role(company_id, posting_roles()))', t || '_update', t);
      EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO nusuh_app', t);
    ELSE
      EXECUTE format('GRANT SELECT ON %I TO nusuh_app', t);
    END IF;
  END LOOP;
END $$;
-- Only drafts are deleted; the triggers above refuse the rest. Lines of price lists can be removed freely.
CREATE POLICY stock_counts_delete ON stock_counts FOR DELETE USING (app_has_role(company_id, posting_roles()));
CREATE POLICY stock_count_lines_delete ON stock_count_lines FOR DELETE USING (app_has_role(company_id, posting_roles()));
CREATE POLICY stock_transfers_delete ON stock_transfers FOR DELETE USING (app_has_role(company_id, posting_roles()));
CREATE POLICY stock_transfer_lines_delete ON stock_transfer_lines FOR DELETE USING (app_has_role(company_id, posting_roles()));
CREATE POLICY price_list_items_delete ON price_list_items FOR DELETE USING (app_has_role(company_id, posting_roles()));
GRANT DELETE ON stock_counts, stock_count_lines, stock_transfers, stock_transfer_lines, price_list_items TO nusuh_app;
