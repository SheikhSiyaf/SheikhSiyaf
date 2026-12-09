-- 0145 Journal lines can name a customer, supplier or employee.
-- A manual entry may post to a person: the line goes to that person's control account (customers 1100, suppliers 2000, employees 2200)
-- and carries the person, so their ledger, balance and the receivables / payables agreement with the books include it.
-- The column is optional and posted lines are never changed: every line already in the books keeps no person.
ALTER TABLE journal_lines ADD COLUMN contact_id uuid REFERENCES contacts(id);
CREATE INDEX journal_lines_contact ON journal_lines (contact_id) WHERE contact_id IS NOT NULL;

-- The person must belong to the entry's company and the line must sit on that person's own control account.
CREATE FUNCTION journal_line_contact_check() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE c contacts%ROWTYPE; e_company uuid; a_company uuid; a_code text; want text;
BEGIN
  IF NEW.contact_id IS NULL THEN RETURN NEW; END IF;
  SELECT company_id INTO e_company FROM journal_entries WHERE id = NEW.entry_id;
  SELECT * INTO c FROM contacts WHERE id = NEW.contact_id;
  SELECT company_id, code INTO a_company, a_code FROM accounts WHERE id = NEW.account_id;
  IF NOT FOUND OR c.id IS NULL OR c.company_id IS DISTINCT FROM e_company OR a_company IS DISTINCT FROM e_company THEN
    RAISE EXCEPTION 'That customer, supplier or employee is not in this company.' USING ERRCODE = '23514';
  END IF;
  want := CASE WHEN c.is_employee THEN '2200' WHEN c.is_customer THEN '1100' ELSE '2000' END;
  IF a_code <> want THEN
    RAISE EXCEPTION 'A line for this person must be on account %.', want USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER journal_lines_contact_check BEFORE INSERT ON journal_lines FOR EACH ROW EXECUTE FUNCTION journal_line_contact_check();

-- A reversal keeps the person on each line, so the balance goes back to what it was.
CREATE OR REPLACE FUNCTION reverse_entry(p_entry_id uuid, p_date date, p_memo text DEFAULT NULL) RETURNS uuid
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE e journal_entries%ROWTYPE; new_id uuid;
BEGIN
  SELECT * INTO e FROM journal_entries WHERE id = p_entry_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Entry not found.';
  END IF;
  IF e.reverses_entry_id IS NOT NULL THEN
    RAISE EXCEPTION 'This entry is itself a reversal. Post a new entry instead.';
  END IF;
  IF EXISTS (SELECT 1 FROM journal_entries WHERE reverses_entry_id = p_entry_id) THEN
    RAISE EXCEPTION 'This entry has already been reversed.';
  END IF;

  INSERT INTO journal_entries (company_id, entry_date, memo, reverses_entry_id, source_type, source_id, created_by)
  VALUES (e.company_id, p_date, coalesce(p_memo, 'Reversal of ' || coalesce(e.memo, e.id::text)),
          e.id, e.source_type, e.source_id, coalesce(app_user_id(), e.created_by))
  RETURNING id INTO new_id;

  INSERT INTO journal_lines (entry_id, account_id, cost_centre_id, debit, credit, fx_amount, fx_rate, contact_id)
  SELECT new_id, account_id, cost_centre_id, credit, debit, fx_amount, fx_rate, contact_id FROM journal_lines WHERE entry_id = e.id;

  RETURN new_id;
END $$;
