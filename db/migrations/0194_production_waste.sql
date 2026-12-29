-- Production: reusable waste, and what is done with it once it cannot be used again.
-- Scrap and by-products kept by a production run sit in stock (0162) and stay there, ready to be used in a later run, for as long as they are usable.
-- When a quantity can no longer be used, someone records what became of it: disposed of, scrapped, or sold. Each of these is an ordinary goods-delivered note,
-- so the stock and the books move through the same checked path as every other delivery:
--   disposed / scrapped:  Dr 5360 Production wastage / Cr 1300 Inventory, at the warehouse's average cost
--   sold:                 Dr 5000 Cost of sales      / Cr 1300 Inventory, with the buyer on the note; the sale itself is an ordinary invoice, so VAT and e-invoicing apply as always
-- This table only remembers why, by whom and which note, so the Production summary can report it. Rows are never changed or removed.

CREATE TABLE production_waste_actions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    uuid NOT NULL REFERENCES companies(id),
  action_date   date NOT NULL,
  item_id       uuid NOT NULL REFERENCES items(id),
  warehouse_id  uuid NOT NULL REFERENCES warehouses(id),
  quantity      numeric(18,3) NOT NULL CHECK (quantity > 0),
  action        text NOT NULL CHECK (action IN ('dispose', 'scrap', 'sell')),
  reason        text,
  contact_id    uuid REFERENCES contacts(id),
  stock_note_id uuid NOT NULL UNIQUE REFERENCES stock_notes(id),
  value         numeric(18,2) NOT NULL CHECK (value >= 0),      -- the cost that left stock, as posted on the note
  created_by    uuid REFERENCES users(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK ((action = 'sell') = (contact_id IS NOT NULL))
);
CREATE INDEX production_waste_actions_company ON production_waste_actions (company_id, action_date);

CREATE FUNCTION before_production_waste_action() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE n stock_notes%ROWTYPE;
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'What was done with waste is never changed. Record a new note to correct it.'; END IF;
  SELECT * INTO n FROM stock_notes WHERE id = NEW.stock_note_id;
  IF n.id IS NULL OR n.company_id <> NEW.company_id OR n.type <> 'gdn' OR n.status <> 'posted' THEN
    RAISE EXCEPTION 'A waste action needs a posted goods-delivered note of the same company.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM items WHERE id = NEW.item_id AND company_id = NEW.company_id)
     OR NOT EXISTS (SELECT 1 FROM warehouses WHERE id = NEW.warehouse_id AND company_id = NEW.company_id) THEN
    RAISE EXCEPTION 'The item and the warehouse must belong to this company.';
  END IF;
  NEW.created_by := coalesce(app_user_id(), NEW.created_by);
  NEW.created_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER production_waste_actions_guard BEFORE INSERT OR UPDATE OR DELETE ON production_waste_actions FOR EACH ROW EXECUTE FUNCTION before_production_waste_action();
CREATE TRIGGER production_waste_actions_audit AFTER INSERT OR UPDATE OR DELETE ON production_waste_actions FOR EACH ROW EXECUTE FUNCTION audit_row();

ALTER TABLE production_waste_actions ENABLE ROW LEVEL SECURITY;
CREATE POLICY production_waste_actions_read   ON production_waste_actions FOR SELECT USING (company_id = ANY (app_company_ids()));
CREATE POLICY production_waste_actions_insert ON production_waste_actions FOR INSERT WITH CHECK (app_has_role(company_id, posting_roles()));
GRANT SELECT, INSERT ON production_waste_actions TO nusuh_app;
