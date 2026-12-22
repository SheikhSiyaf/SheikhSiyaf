-- 0181 A hand-made journal entry can carry VAT, the way a voucher does in Tally.
-- A line posted to Output VAT (2100) or Input VAT (1200) may say the taxable amount (net) it is the VAT of. The VAT return
-- then counts that line under the standard-rated sales or purchases, so a manual VAT entry (a correction, an adjustment,
-- VAT on a cost booked by hand) is in the return and the return still agrees with the books.
-- The column is optional: a line on a VAT account without it is accepted as before (the return then shows that the books
-- hold VAT the return does not explain). Posted lines are never changed, and every line already in the books keeps no amount.
ALTER TABLE journal_lines ADD COLUMN vat_net numeric(18,2) CHECK (vat_net IS NULL OR vat_net > 0);

CREATE FUNCTION journal_line_vat_check() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE e_company uuid; e_source text; a_company uuid; a_code text;
BEGIN
  IF NEW.vat_net IS NULL THEN RETURN NEW; END IF;
  SELECT company_id, source_type INTO e_company, e_source FROM journal_entries WHERE id = NEW.entry_id;
  SELECT company_id, code INTO a_company, a_code FROM accounts WHERE id = NEW.account_id;
  IF a_company IS DISTINCT FROM e_company OR a_code NOT IN ('2100', '1200') THEN
    RAISE EXCEPTION 'A taxable amount can only be given on a line posted to Output VAT or Input VAT.' USING ERRCODE = '23514';
  END IF;
  IF e_source IS DISTINCT FROM 'manual' THEN
    RAISE EXCEPTION 'Only an entry made by hand carries its own taxable amount: invoices and bills report their VAT themselves.' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER journal_lines_vat_check BEFORE INSERT ON journal_lines FOR EACH ROW EXECUTE FUNCTION journal_line_vat_check();

-- A reversal keeps the taxable amount on each line, so the return goes back to what it was (debit and credit swap, so the sign flips).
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

  INSERT INTO journal_lines (entry_id, account_id, cost_centre_id, debit, credit, fx_amount, fx_rate, contact_id, vat_net)
  SELECT new_id, account_id, cost_centre_id, credit, debit, fx_amount, fx_rate, contact_id, vat_net FROM journal_lines WHERE entry_id = e.id;

  RETURN new_id;
END $$;
