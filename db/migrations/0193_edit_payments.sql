-- 0193 Edit a posted payment received or made in place, keeping its number.
-- The owner's call (2026-12-28): every document except an invoice, credit note or debit note can be edited without voiding or reversing it by hand.
-- A payment row is never changed (its entry, its allocations and the checks on insert all rely on that), so an edit works like this: the service reverses the payment's entry,
-- begin_payment_edit() then marks the old row replaced (voided with that reversal, its number given a "~n" suffix so the number is free), and the payment is recorded again
-- through the normal path, with the same number and an entry that replaces the reversed one. The new row points at the one it replaces (replaces_payment_id); the replaced
-- rows stay as read-only history and are left out of the lists. Everything is one transaction: if anything is refused, nothing has changed.
-- Not covered: advance receipts, refunds tied to documents of other kinds, payments made together with a sale, a restaurant sale, an online payment or a booking deposit,
-- payments carried out under an approval, and payments of claims.

ALTER TABLE payments ADD COLUMN replaces_payment_id uuid UNIQUE REFERENCES payments(id);

CREATE OR REPLACE FUNCTION before_payment_update() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF OLD.voided_at IS NULL AND NEW.voided_at IS NOT NULL
     AND (to_jsonb(NEW) - 'voided_at' - 'void_entry_id') = (to_jsonb(OLD) - 'voided_at' - 'void_entry_id')
     AND EXISTS (SELECT 1 FROM journal_entries WHERE id = NEW.void_entry_id AND reverses_entry_id = OLD.journal_entry_id) THEN
    RETURN NEW;
  END IF;
  -- Replaced by an edit (begin_payment_edit): the same void, and the number moves aside ("RCT-0001" becomes "RCT-0001~1") so the corrected payment can have it.
  IF OLD.voided_at IS NULL AND NEW.voided_at IS NOT NULL AND current_setting('app.editing_payment', true) IS NOT DISTINCT FROM OLD.id::text
     AND (to_jsonb(NEW) - 'voided_at' - 'void_entry_id' - 'number') = (to_jsonb(OLD) - 'voided_at' - 'void_entry_id' - 'number')
     AND NEW.number LIKE OLD.number || '~%'
     AND EXISTS (SELECT 1 FROM journal_entries WHERE id = NEW.void_entry_id AND reverses_entry_id = OLD.journal_entry_id) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Payments are never changed. Void the payment instead.';
END $$;

-- A payment that replaces another has to be made by begin_payment_edit's transaction, for the same company and direction, under the number the old one gave up.
CREATE FUNCTION before_payment_replaces() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE o payments%ROWTYPE;
BEGIN
  IF NEW.replaces_payment_id IS NULL THEN RETURN NEW; END IF;
  IF current_setting('app.editing_payment', true) IS DISTINCT FROM NEW.replaces_payment_id::text THEN
    RAISE EXCEPTION 'A payment is edited from its own screen.';
  END IF;
  SELECT * INTO o FROM payments WHERE id = NEW.replaces_payment_id;
  IF o.id IS NULL OR o.company_id <> NEW.company_id OR o.direction <> NEW.direction OR o.voided_at IS NULL OR o.number NOT LIKE NEW.number || '~%' THEN
    RAISE EXCEPTION 'A payment is edited from its own screen.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER payments_replaces_guard BEFORE INSERT ON payments FOR EACH ROW EXECUTE FUNCTION before_payment_replaces();

-- Replaces the payment: its entry has been reversed by the service (p_reversal); the row is voided with that reversal and its number moves aside. Returns the number to reuse.
CREATE FUNCTION begin_payment_edit(p_id uuid, p_reversal uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE p payments%ROWTYPE; v int;
BEGIN
  SELECT * INTO p FROM payments WHERE id = p_id FOR UPDATE;
  IF NOT FOUND OR app_user_id() IS NULL OR NOT app_has_role(p.company_id, posting_roles()) THEN
    RAISE EXCEPTION 'Not found.';
  END IF;
  IF p.voided_at IS NOT NULL THEN RAISE EXCEPTION 'This payment has been voided or replaced, so it is not edited.'; END IF;
  IF p.is_advance THEN RAISE EXCEPTION 'An advance receipt is not edited this way.'; END IF;
  IF p.approval_request_id IS NOT NULL THEN RAISE EXCEPTION 'This payment was carried out under an approval, so it is not edited.'; END IF;
  IF EXISTS (SELECT 1 FROM restaurant_sales WHERE payment_id = p.id) OR EXISTS (SELECT 1 FROM counter_links WHERE payment_id = p.id)
     OR EXISTS (SELECT 1 FROM online_payments WHERE payment_id = p.id) OR EXISTS (SELECT 1 FROM booking_deposits WHERE payment_id = p.id) THEN
    RAISE EXCEPTION 'This payment was made together with a sale, so it is not edited on its own.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM journal_entries r WHERE r.id = p_reversal AND r.company_id = p.company_id AND r.reverses_entry_id = p.journal_entry_id) THEN
    RAISE EXCEPTION 'The original entry must be reversed first.';
  END IF;
  SELECT count(*) + 1 INTO v FROM payments WHERE company_id = p.company_id AND direction = p.direction AND number LIKE p.number || '~%';
  PERFORM set_config('app.editing_payment', p.id::text, true);
  UPDATE payments SET voided_at = now(), void_entry_id = p_reversal, number = p.number || '~' || v WHERE id = p.id;
  RETURN p.number;
END $$;
REVOKE ALL ON FUNCTION begin_payment_edit(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION begin_payment_edit(uuid, uuid) TO nusuh_app;
