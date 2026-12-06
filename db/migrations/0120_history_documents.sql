-- 0111 History documents. A company moving from its old books brings in the invoices, credit notes, bills and expenses of the past
-- two years with their own numbers and dates, so customer and supplier ledgers, ageing, VAT by period and the trading figures are complete from day one.
--   They are real, posted documents, but they belong to the old books: they are NEVER sent to e-invoicing (ZATCA or any other scheme),
--   keep the number and date they had, are in the company's own currency, and never turn into ordinary documents or the other way round.
--   Their VAT is the figure the old system declared. The category-rounding check of 0059 is not applied to them (a line must still be
--   within one halala of its own share); it applies to everything issued in Nusuh Books.
ALTER TABLE documents ADD COLUMN is_history boolean NOT NULL DEFAULT false;
COMMENT ON COLUMN documents.is_history IS
  'Brought in from the previous system as a past invoice, credit note, bill or expense: keeps its own number and date, never e-invoiced.';
ALTER TABLE documents ADD CONSTRAINT doc_history_not_opening CHECK (NOT (is_history AND is_opening));
ALTER TABLE documents ADD CONSTRAINT doc_history_own_currency CHECK (NOT is_history OR currency IS NULL);

CREATE FUNCTION before_document_history() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.is_history IS DISTINCT FROM OLD.is_history THEN
    RAISE EXCEPTION 'A history document stays one; an ordinary document never becomes one.';
  END IF;
  IF NEW.is_history THEN
    IF NEW.type NOT IN ('invoice', 'credit_note', 'bill', 'supplier_credit', 'expense') THEN
      RAISE EXCEPTION 'Only invoices, credit notes, bills, supplier credits and expenses are brought in as history.';
    END IF;
    IF TG_OP = 'UPDATE' AND OLD.status = 'draft' AND NEW.status = 'issued' AND btrim(coalesce(NEW.number, '')) = '' THEN
      RAISE EXCEPTION 'A history document keeps its number from the previous system.';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER documents_history_guard BEFORE INSERT OR UPDATE ON documents
  FOR EACH ROW EXECUTE FUNCTION before_document_history();

CREATE FUNCTION before_einvoice_history() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM documents WHERE id = NEW.document_id AND is_history) THEN
    RAISE EXCEPTION 'A history document is never sent to e-invoicing: it belongs to the previous system.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER einvoices_assert_not_history BEFORE INSERT ON einvoices
  FOR EACH ROW EXECUTE FUNCTION before_einvoice_history();

-- Same as 0059, except that a history document's VAT is what the old system declared.
CREATE OR REPLACE FUNCTION check_document_complete(d documents) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE n int; s_net numeric; s_vat numeric; bad_cat record;
BEGIN
  SELECT count(*), coalesce(sum(net_amount), 0), coalesce(sum(vat_amount), 0) INTO n, s_net, s_vat
  FROM document_lines WHERE document_id = d.id;
  IF n = 0 THEN RAISE EXCEPTION 'Add at least one line.'; END IF;
  IF d.net_total <> s_net OR d.vat_total <> s_vat THEN
    RAISE EXCEPTION 'The document totals do not match its lines.';
  END IF;
  IF d.number IS NULL THEN RAISE EXCEPTION 'The document needs a number.'; END IF;
  IF EXISTS (SELECT 1 FROM document_lines l JOIN accounts a ON a.id = l.account_id
             WHERE l.document_id = d.id AND a.cost_centre_required AND l.cost_centre_id IS NULL) THEN
    RAISE EXCEPTION 'A cost centre is required for one of the accounts used.';
  END IF;
  IF d.is_history THEN RETURN; END IF;
  SELECT l.vat_code, l.vat_rate, sum(l.net_amount) AS net, sum(l.vat_amount) AS vat
    INTO bad_cat
  FROM document_lines l WHERE l.document_id = d.id
  GROUP BY l.vat_code, l.vat_rate
  HAVING sum(l.vat_amount) <> round(sum(l.net_amount) * l.vat_rate / 100, 2)
  LIMIT 1;
  IF bad_cat.vat_code IS NOT NULL THEN
    RAISE EXCEPTION 'The VAT on the % lines comes to % but % of % at %%% is %: VAT is rounded once on the whole category, not line by line.',
      bad_cat.vat_code, bad_cat.vat, bad_cat.net, bad_cat.vat_code, bad_cat.vat_rate,
      round(bad_cat.net * bad_cat.vat_rate / 100, 2);
  END IF;
  SELECT l.vat_code, l.vat_rate, sum(l.fx_net_amount) AS net, sum(l.fx_vat_amount) AS vat
    INTO bad_cat
  FROM document_lines l WHERE l.document_id = d.id AND l.fx_net_amount IS NOT NULL
  GROUP BY l.vat_code, l.vat_rate
  HAVING sum(l.fx_vat_amount) <> round(sum(l.fx_net_amount) * l.vat_rate / 100, 2)
  LIMIT 1;
  IF bad_cat.vat_code IS NOT NULL THEN
    RAISE EXCEPTION 'The VAT written on the % lines comes to % but % at %%% is %: VAT is rounded once on the whole category.',
      bad_cat.vat_code, bad_cat.vat, bad_cat.net, bad_cat.vat_rate, round(bad_cat.net * bad_cat.vat_rate / 100, 2);
  END IF;
END $$;
