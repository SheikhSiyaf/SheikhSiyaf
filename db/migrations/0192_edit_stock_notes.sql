-- 0192 Edit a posted goods received (GRN) or goods delivered (GDN) note in place, keeping its number.
-- The owner's call (2026-12-28): every document except an invoice, credit note or debit note can be edited without voiding or reversing it by hand.
-- begin_note_edit() stores the version being replaced in stock_note_versions (read-only history, audit-logged), sets this transaction's flag and reopens
-- the note as a draft; before_stock_note_change() then takes back the stock the note moved, exactly as it was posted. The service has reversed the note's
-- entry first, and then saves and posts the note again with the same number and an entry that replaces the reversed one. All of it is one transaction:
-- if anything is refused (a closed month, a receipt already partly delivered, not enough stock for the new delivery), nothing has changed.
-- Not covered: stock adjustments made by a count, and notes made together with a sale, a bill or a restaurant sale.

CREATE TABLE stock_note_versions (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id        uuid NOT NULL REFERENCES companies(id),
  note_id           uuid NOT NULL REFERENCES stock_notes(id),
  version_no        int  NOT NULL CHECK (version_no >= 1),
  number            text NOT NULL,
  journal_entry_id  uuid REFERENCES journal_entries(id),
  reversal_entry_id uuid REFERENCES journal_entries(id),
  snapshot          jsonb NOT NULL CHECK (jsonb_typeof(snapshot) = 'object'),
  edited_by         uuid REFERENCES users(id),
  edited_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (note_id, version_no),
  CHECK ((journal_entry_id IS NULL) = (reversal_entry_id IS NULL))
);
CREATE INDEX stock_note_versions_note ON stock_note_versions (note_id);
CREATE TRIGGER stock_note_versions_immutable BEFORE UPDATE OR DELETE ON stock_note_versions FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER stock_note_versions_audit AFTER INSERT ON stock_note_versions FOR EACH ROW EXECUTE FUNCTION audit_row();
ALTER TABLE stock_note_versions ENABLE ROW LEVEL SECURITY;
CREATE POLICY stock_note_versions_read ON stock_note_versions FOR SELECT USING (company_id = ANY (app_company_ids()));
GRANT SELECT ON stock_note_versions TO nusuh_app;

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
  -- Editing a posted goods received or goods delivered note in place (0192). begin_note_edit() sets this transaction's flag and reopens the note as a draft
  -- (its number and entry are kept in stock_note_versions); the stock it moved is taken back here, line by line, exactly as it was posted. The edit then
  -- saves and posts it again with the same number. A receipt that has been partly delivered or used cannot be taken back, and the database says so.
  IF OLD.status = 'posted' AND NEW.status = 'draft' AND current_setting('app.editing_stock_note', true) = OLD.id::text
     AND NOT OLD.adjustment AND NEW.company_id = OLD.company_id AND NEW.type = OLD.type AND NEW.created_by = OLD.created_by
     AND NEW.adjustment = OLD.adjustment AND NEW.count_id IS NOT DISTINCT FROM OLD.count_id
     AND NEW.number IS NULL AND NEW.journal_entry_id IS NULL THEN
    FOR l IN SELECT * FROM stock_note_lines WHERE note_id = OLD.id ORDER BY line_no LOOP
      SELECT * INTO it FROM items WHERE id = l.item_id FOR UPDATE;
      IF OLD.type = 'grn' THEN
        SELECT qty_on_hand, value_on_hand INTO wq, wv FROM item_stock WHERE item_id = l.item_id AND warehouse_id = OLD.warehouse_id FOR UPDATE;
        IF coalesce(wq, 0) < l.quantity OR coalesce(wv, 0) < l.value OR it.qty_on_hand < l.quantity OR it.value_on_hand < l.value
           OR (coalesce(wq, 0) = l.quantity AND coalesce(wv, 0) <> l.value) THEN
          RAISE EXCEPTION 'Part of what this note received of % (%) has already been delivered or used, so it cannot be taken back. Edit the later notes first, or record a new note.', it.name, it.sku;
        END IF;
        UPDATE items SET qty_on_hand = qty_on_hand - l.quantity, value_on_hand = value_on_hand - l.value WHERE id = it.id;
        UPDATE item_stock SET qty_on_hand = qty_on_hand - l.quantity, value_on_hand = value_on_hand - l.value WHERE item_id = it.id AND warehouse_id = OLD.warehouse_id;
      ELSE
        UPDATE items SET qty_on_hand = qty_on_hand + l.quantity, value_on_hand = value_on_hand + l.value WHERE id = it.id;
        INSERT INTO item_stock (company_id, item_id, warehouse_id, qty_on_hand, value_on_hand) VALUES (OLD.company_id, it.id, OLD.warehouse_id, l.quantity, l.value)
          ON CONFLICT (item_id, warehouse_id) DO UPDATE SET qty_on_hand = item_stock.qty_on_hand + EXCLUDED.qty_on_hand, value_on_hand = item_stock.value_on_hand + EXCLUDED.value_on_hand;
      END IF;
    END LOOP;
    NEW.warehouse_id := coalesce(NEW.warehouse_id, OLD.warehouse_id);
    NEW.total_value := 0; NEW.posted_by := NULL; NEW.posted_at := NULL;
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

CREATE FUNCTION begin_note_edit(p_id uuid, p_reversal uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE n stock_notes%ROWTYPE; v int;
BEGIN
  SELECT * INTO n FROM stock_notes WHERE id = p_id FOR UPDATE;
  IF NOT FOUND OR app_user_id() IS NULL OR NOT app_has_role(n.company_id, posting_roles()) THEN
    RAISE EXCEPTION 'Not found.';
  END IF;
  IF n.status <> 'posted' OR n.adjustment THEN
    RAISE EXCEPTION 'Only a posted goods received or goods delivered note is edited this way.';
  END IF;
  IF EXISTS (SELECT 1 FROM counter_links WHERE stock_note_id = n.id) OR EXISTS (SELECT 1 FROM restaurant_sales WHERE stock_note_id = n.id) THEN
    RAISE EXCEPTION 'This note was made together with a sale or a bill, so it is not edited on its own.';
  END IF;
  IF n.journal_entry_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM journal_entries r WHERE r.id = p_reversal AND r.company_id = n.company_id AND r.reverses_entry_id = n.journal_entry_id) THEN
    RAISE EXCEPTION 'The original entry must be reversed first.';
  END IF;
  SELECT count(*) + 1 INTO v FROM stock_note_versions WHERE note_id = n.id;
  INSERT INTO stock_note_versions (company_id, note_id, version_no, number, journal_entry_id, reversal_entry_id, snapshot, edited_by)
  VALUES (n.company_id, n.id, v, n.number, n.journal_entry_id, CASE WHEN n.journal_entry_id IS NULL THEN NULL ELSE p_reversal END,
          jsonb_build_object('note', to_jsonb(n),
                             'lines', (SELECT coalesce(jsonb_agg(to_jsonb(l) ORDER BY l.line_no), '[]'::jsonb) FROM stock_note_lines l WHERE l.note_id = n.id)),
          app_user_id());
  PERFORM set_config('app.editing_stock_note', n.id::text, true);
  UPDATE stock_notes SET status = 'draft', number = NULL, journal_entry_id = NULL WHERE id = n.id;
  RETURN n.number;
END $$;
REVOKE ALL ON FUNCTION begin_note_edit(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION begin_note_edit(uuid, uuid) TO nusuh_app;

-- A delivery note edited in place keeps its truck even after the truck has left: the gate only insists that a truck is still inside when a NEW note is posted.
-- (Same function as 0174, with one extra condition on the "truck inside" check.)
CREATE OR REPLACE FUNCTION before_stock_note_gate() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE st text;
BEGIN
  NEW.vehicle_number := nullif(btrim(NEW.vehicle_number), '');
  NEW.driver_name := nullif(btrim(NEW.driver_name), '');
  NEW.driver_id_number := nullif(btrim(NEW.driver_id_number), '');
  IF NEW.gate_visit_id IS NULL THEN RETURN NEW; END IF;
  IF NEW.adjustment THEN RAISE EXCEPTION 'A stock adjustment does not carry a truck.' USING ERRCODE = '23514'; END IF;
  IF TG_OP = 'UPDATE' AND OLD.gate_visit_id IS NOT DISTINCT FROM NEW.gate_visit_id AND NOT (OLD.status = 'draft' AND NEW.status = 'posted') THEN RETURN NEW; END IF;
  SELECT status INTO st FROM gate_visits WHERE id = NEW.gate_visit_id;
  IF st IS DISTINCT FROM 'inside'
     AND NOT (TG_OP = 'UPDATE' AND OLD.gate_visit_id IS NOT DISTINCT FROM NEW.gate_visit_id
              AND current_setting('app.editing_stock_note', true) IS NOT DISTINCT FROM NEW.id::text) THEN
    RAISE EXCEPTION 'That truck is not inside the gate (it has left or was cancelled).' USING ERRCODE = '23514';
  END IF;
  SELECT truck_number, driver_name, driver_id_number INTO NEW.vehicle_number, NEW.driver_name, NEW.driver_id_number FROM gate_visits WHERE id = NEW.gate_visit_id;
  RETURN NEW;
END $$;
