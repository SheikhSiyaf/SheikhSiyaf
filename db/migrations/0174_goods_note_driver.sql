-- Gate desks, step 2. Every goods note (received or delivered) can carry the three details of the vehicle and driver: the vehicle number, the
-- driver's name and the driver's Iqama or ID number. A Security user registers them on the gate pass and the note picks them up from there; a company
-- with no Security user types them on the note. All three or none. Nothing here posts to the ledger.

ALTER TABLE stock_notes ADD COLUMN vehicle_number text, ADD COLUMN driver_name text, ADD COLUMN driver_id_number text;
ALTER TABLE stock_notes ADD CONSTRAINT stock_notes_driver_all_or_none CHECK (
  (vehicle_number IS NULL) = (driver_name IS NULL) AND (driver_name IS NULL) = (driver_id_number IS NULL));

-- Blank is none. With a truck from the gate, the three details are the gate pass's: copied when the draft is made, when the truck is changed and when the
-- note is issued, so an issued note keeps exactly what the gate pass said at that moment (a correction at the gate before then reaches the note).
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
  IF st IS DISTINCT FROM 'inside' THEN RAISE EXCEPTION 'That truck is not inside the gate (it has left or was cancelled).' USING ERRCODE = '23514'; END IF;
  SELECT truck_number, driver_name, driver_id_number INTO NEW.vehicle_number, NEW.driver_name, NEW.driver_id_number FROM gate_visits WHERE id = NEW.gate_visit_id;
  RETURN NEW;
END $$;
