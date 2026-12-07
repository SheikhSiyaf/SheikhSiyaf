-- 0129 A separate cost per warehouse (owner's request, 2026-12-07).
-- Before this, one average cost per item covered the whole company and warehouses split only the quantity. Now each warehouse keeps its own
-- value of each item (item_stock.value_on_hand), so each has its own average cost. Rules:
--  * A receipt (GRN) adds its value to the warehouse it lands in. A delivery (GDN) is costed at THAT warehouse's average cost (all its value
--    when all its stock goes). A transfer takes the value out of the sending warehouse at its average cost and adds it to the receiving one.
--  * items.qty_on_hand / value_on_hand stay the company totals and are changed by the same posting, so 1300 Inventory in the books still equals
--    the stock value. The warehouses always add up to the item, in quantity and in value.
-- Existing stock: each item's value is split over its warehouses in proportion to quantity (so every warehouse starts at the old average),
-- the rounding difference goes to the warehouse holding the most. Nothing in the ledger changes.
ALTER TABLE item_stock DISABLE TRIGGER USER;
ALTER TABLE item_stock ADD COLUMN value_on_hand numeric(18,2) NOT NULL DEFAULT 0;
UPDATE item_stock s SET value_on_hand = CASE WHEN i.qty_on_hand > 0 THEN round(i.value_on_hand * s.qty_on_hand / i.qty_on_hand, 2) ELSE 0 END
  FROM items i WHERE i.id = s.item_id;
UPDATE item_stock s SET value_on_hand = s.value_on_hand + d.diff
  FROM (SELECT DISTINCT ON (s2.item_id) s2.item_id, s2.warehouse_id,
               i.value_on_hand - sum(s2.value_on_hand) OVER (PARTITION BY s2.item_id) AS diff
        FROM item_stock s2 JOIN items i ON i.id = s2.item_id
        ORDER BY s2.item_id, s2.qty_on_hand DESC, s2.warehouse_id) d
  WHERE s.item_id = d.item_id AND s.warehouse_id = d.warehouse_id AND d.diff <> 0;
ALTER TABLE item_stock ADD CONSTRAINT item_stock_value_check CHECK (value_on_hand >= 0 AND (qty_on_hand > 0 OR value_on_hand = 0));
ALTER TABLE item_stock ENABLE TRIGGER USER;

CREATE OR REPLACE FUNCTION before_stock_note_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE l stock_note_lines%ROWTYPE; it items%ROWTYPE; expected numeric; total numeric := 0; n int := 0;
        inv uuid; inv_amount numeric; e journal_entries%ROWTYPE; wq numeric; wv numeric;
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
      INSERT INTO item_stock (company_id, item_id, warehouse_id, qty_on_hand, value_on_hand) VALUES (NEW.company_id, it.id, NEW.warehouse_id, l.quantity, l.value)
        ON CONFLICT (item_id, warehouse_id) DO UPDATE SET qty_on_hand = item_stock.qty_on_hand + EXCLUDED.qty_on_hand, value_on_hand = item_stock.value_on_hand + EXCLUDED.value_on_hand;
    ELSE
      IF l.quantity > it.qty_on_hand THEN
        RAISE EXCEPTION 'Not enough stock of % (%): % in stock, % to deliver.', it.name, it.sku, it.qty_on_hand, l.quantity;
      END IF;
      SELECT qty_on_hand, value_on_hand INTO wq, wv FROM item_stock WHERE item_id = it.id AND warehouse_id = NEW.warehouse_id FOR UPDATE;
      IF coalesce(wq, 0) < l.quantity THEN
        RAISE EXCEPTION 'Not enough stock of % (%) in this warehouse: % there, % to deliver.', it.name, it.sku, coalesce(wq, 0), l.quantity;
      END IF;
      expected := CASE WHEN l.quantity = wq THEN wv ELSE round(wv * l.quantity / wq, 2) END;   -- the warehouse's own average cost
      IF l.value <> expected THEN
        RAISE EXCEPTION 'The cost of % must be % (average cost in this warehouse).', it.name, expected;
      END IF;
      UPDATE items SET qty_on_hand = qty_on_hand - l.quantity, value_on_hand = value_on_hand - l.value WHERE id = it.id;
      UPDATE item_stock SET qty_on_hand = qty_on_hand - l.quantity, value_on_hand = value_on_hand - l.value WHERE item_id = it.id AND warehouse_id = NEW.warehouse_id;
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

CREATE OR REPLACE FUNCTION before_stock_transfer_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE l stock_transfer_lines%ROWTYPE; it items%ROWTYPE; wq numeric; wv numeric; moved numeric; n int := 0;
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
    SELECT qty_on_hand, value_on_hand INTO wq, wv FROM item_stock WHERE item_id = l.item_id AND warehouse_id = NEW.from_warehouse_id FOR UPDATE;
    IF coalesce(wq, 0) < l.quantity THEN
      RAISE EXCEPTION 'Not enough stock of % (%) in the sending warehouse: % there, % to move.', it.name, it.sku, coalesce(wq, 0), l.quantity;
    END IF;
    -- The goods keep the cost of the warehouse they leave: all its value when all its stock goes, otherwise the average.
    moved := CASE WHEN l.quantity = wq THEN wv ELSE round(wv * l.quantity / wq, 2) END;
    UPDATE item_stock SET qty_on_hand = qty_on_hand - l.quantity, value_on_hand = value_on_hand - moved WHERE item_id = l.item_id AND warehouse_id = NEW.from_warehouse_id;
    INSERT INTO item_stock (company_id, item_id, warehouse_id, qty_on_hand, value_on_hand) VALUES (NEW.company_id, l.item_id, NEW.to_warehouse_id, l.quantity, moved)
      ON CONFLICT (item_id, warehouse_id) DO UPDATE SET qty_on_hand = item_stock.qty_on_hand + EXCLUDED.qty_on_hand, value_on_hand = item_stock.value_on_hand + EXCLUDED.value_on_hand;
  END LOOP;
  IF n = 0 THEN RAISE EXCEPTION 'Add at least one item.'; END IF;
  NEW.posted_by := coalesce(app_user_id(), NEW.created_by);
  NEW.posted_at := now();
  RETURN NEW;
END $$;
