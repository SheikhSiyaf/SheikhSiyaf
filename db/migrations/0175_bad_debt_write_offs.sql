-- 0175 Bad debts, phase 1: write off an amount against a customer's issued invoices.
--
-- A write-off posts Dr Bad debts (expense) / Cr Receivables, with the customer on the receivables line so the customer's statement and
-- balance carry it, and it lowers the amount due on each invoice it is allocated to (document_amount_due below), so the open-invoice list and the
-- ageing agree with the ledger. The tax invoice itself is never touched: no credit note, nothing sent to ZATCA. The output VAT stays declared;
-- the VAT inside each written-off amount is only RECORDED per invoice (write_off_allocations.vat_amount) for the VAT relief that a later phase
-- will handle once its conditions are confirmed. Nothing is claimed here.
--
-- A posted write-off is never edited or deleted. A mistake is reversed (reversed_at, with the reverse entry); money that arrives later is a
-- recovery (Dr bank / Cr Bad debts), recorded against the write-off. Company currency only (a foreign-currency invoice is refused for now).
-- The standard chart gets the account "Bad debts" (the first free code from 5450); companies that already have a chart get it here.

INSERT INTO accounts (company_id, code, name, name_ar, type)
SELECT c.id, pick.code, 'Bad debts', 'ديون معدومة', 'expense'
FROM companies c
CROSS JOIN LATERAL (SELECT min(n)::text AS code FROM generate_series(5450, 5499) n
                     WHERE NOT EXISTS (SELECT 1 FROM accounts a WHERE a.company_id = c.id AND a.code = n::text)) pick
WHERE pick.code IS NOT NULL
  AND EXISTS (SELECT 1 FROM accounts a WHERE a.company_id = c.id AND a.type = 'expense')
  AND NOT EXISTS (SELECT 1 FROM accounts a WHERE a.company_id = c.id AND a.name = 'Bad debts');

CREATE TABLE write_offs (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id         uuid NOT NULL REFERENCES companies(id),
  number             text NOT NULL,
  contact_id         uuid NOT NULL REFERENCES contacts(id),
  write_off_date     date NOT NULL,
  reason             text NOT NULL CHECK (reason IN ('insolvent', 'untraceable', 'disputed', 'settlement', 'uneconomic', 'legal', 'other')),
  note               text,
  amount             numeric(18,2) NOT NULL CHECK (amount > 0),
  vat_amount         numeric(18,2) NOT NULL DEFAULT 0 CHECK (vat_amount >= 0 AND vat_amount <= amount),
  expense_account_id uuid NOT NULL REFERENCES accounts(id),
  cost_centre_id     uuid REFERENCES cost_centres(id),
  journal_entry_id   uuid NOT NULL REFERENCES journal_entries(id),
  created_by         uuid REFERENCES users(id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  reversed_at        timestamptz,
  reversed_by        uuid REFERENCES users(id),
  reverse_entry_id   uuid REFERENCES journal_entries(id),
  reverse_reason     text,
  UNIQUE (company_id, number),
  CONSTRAINT write_offs_other_has_note CHECK (reason <> 'other' OR nullif(btrim(note), '') IS NOT NULL),
  CONSTRAINT write_offs_reversal_complete CHECK ((reversed_at IS NULL) = (reverse_entry_id IS NULL)
                                                 AND (reversed_at IS NULL OR nullif(btrim(reverse_reason), '') IS NOT NULL))
);
CREATE INDEX write_offs_contact ON write_offs (company_id, contact_id);

CREATE TABLE write_off_allocations (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    uuid NOT NULL REFERENCES companies(id),
  write_off_id  uuid NOT NULL REFERENCES write_offs(id),
  document_id   uuid NOT NULL REFERENCES documents(id),
  amount        numeric(18,2) NOT NULL CHECK (amount > 0),
  vat_amount    numeric(18,2) NOT NULL DEFAULT 0 CHECK (vat_amount >= 0 AND vat_amount <= amount),
  UNIQUE (write_off_id, document_id)
);
CREATE INDEX write_off_allocations_document ON write_off_allocations (document_id);

CREATE TABLE write_off_recoveries (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id       uuid NOT NULL REFERENCES companies(id),
  write_off_id     uuid NOT NULL REFERENCES write_offs(id),
  number           text NOT NULL,
  recovery_date    date NOT NULL,
  amount           numeric(18,2) NOT NULL CHECK (amount > 0),
  account_id       uuid NOT NULL REFERENCES accounts(id),
  reference        text,
  journal_entry_id uuid NOT NULL REFERENCES journal_entries(id),
  created_by       uuid REFERENCES users(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  voided_at        timestamptz,
  voided_by        uuid REFERENCES users(id),
  void_entry_id    uuid REFERENCES journal_entries(id),
  UNIQUE (company_id, number),
  CONSTRAINT write_off_recoveries_void_complete CHECK ((voided_at IS NULL) = (void_entry_id IS NULL))
);
CREATE INDEX write_off_recoveries_write_off ON write_off_recoveries (write_off_id);

-- ---------------------------------------------------------------------------
-- What is still due on an invoice or bill: the 0164 definition, less the write-offs that have not been reversed.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION document_amount_due(p_doc uuid) RETURNS numeric
LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT CASE WHEN d.type IN ('invoice', 'debit_note', 'bill', 'claim') AND d.status = 'issued' THEN
    d.gross_total
    - coalesce((SELECT sum(CASE WHEN p.is_refund THEN -a.amount ELSE a.amount END)
                FROM payment_allocations a JOIN payments p ON p.id = a.payment_id
                WHERE a.document_id = d.id AND p.voided_at IS NULL), 0)
    - coalesce((SELECT sum(c.gross_total) FROM documents c
                WHERE c.original_id = d.id AND c.type IN ('credit_note', 'supplier_credit') AND c.status = 'issued'), 0)
    - coalesce((SELECT sum(x.net_amount + x.vat_amount) FROM advance_deductions x WHERE x.document_id = d.id), 0)
    - coalesce((SELECT sum(r.amount) FROM advance_receipt_applications r WHERE r.document_id = d.id), 0)
    - coalesce((SELECT sum(w.amount) FROM write_off_allocations w JOIN write_offs o ON o.id = w.write_off_id
                WHERE w.document_id = d.id AND o.reversed_at IS NULL), 0)
  ELSE 0 END
  FROM documents d WHERE d.id = p_doc
$$;

CREATE OR REPLACE FUNCTION document_fx_due(p_doc uuid) RETURNS numeric
LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT CASE WHEN d.type IN ('invoice', 'debit_note', 'bill', 'claim') AND d.status = 'issued' THEN
    coalesce(d.fx_gross_total, d.gross_total)
    - coalesce((SELECT sum(CASE WHEN p.is_refund THEN -coalesce(a.fx_amount, a.amount) ELSE coalesce(a.fx_amount, a.amount) END)
                FROM payment_allocations a JOIN payments p ON p.id = a.payment_id
                WHERE a.document_id = d.id AND p.voided_at IS NULL), 0)
    - coalesce((SELECT sum(coalesce(c.fx_gross_total, c.gross_total)) FROM documents c
                WHERE c.original_id = d.id AND c.type IN ('credit_note', 'supplier_credit') AND c.status = 'issued'), 0)
    - coalesce((SELECT sum(x.net_amount + x.vat_amount) FROM advance_deductions x WHERE x.document_id = d.id), 0)
    - coalesce((SELECT sum(r.amount) FROM advance_receipt_applications r WHERE r.document_id = d.id), 0)
    - coalesce((SELECT sum(w.amount) FROM write_off_allocations w JOIN write_offs o ON o.id = w.write_off_id
                WHERE w.document_id = d.id AND o.reversed_at IS NULL), 0)
  ELSE 0 END
  FROM documents d WHERE d.id = p_doc
$$;

-- ---------------------------------------------------------------------------
-- Rules the database keeps
-- ---------------------------------------------------------------------------
CREATE FUNCTION before_write_off_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE c contacts; e journal_entries; x accounts; n int; dr numeric; cr numeric;
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'A write-off is never deleted. Reverse it instead.'; END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD.reversed_at IS NOT NULL THEN RAISE EXCEPTION 'A reversed write-off is never changed.'; END IF;
    IF (NEW.id, NEW.company_id, NEW.number, NEW.contact_id, NEW.write_off_date, NEW.reason, NEW.note, NEW.amount, NEW.vat_amount,
        NEW.expense_account_id, NEW.cost_centre_id, NEW.journal_entry_id, NEW.created_by, NEW.created_at)
       IS DISTINCT FROM
       (OLD.id, OLD.company_id, OLD.number, OLD.contact_id, OLD.write_off_date, OLD.reason, OLD.note, OLD.amount, OLD.vat_amount,
        OLD.expense_account_id, OLD.cost_centre_id, OLD.journal_entry_id, OLD.created_by, OLD.created_at) THEN
      RAISE EXCEPTION 'A posted write-off is never edited. Reverse it and make a new one.';
    END IF;
    IF NEW.reversed_at IS NULL THEN RETURN NEW; END IF;
    IF EXISTS (SELECT 1 FROM write_off_recoveries WHERE write_off_id = OLD.id AND voided_at IS NULL) THEN
      RAISE EXCEPTION 'Void the recoveries recorded against this write-off before reversing it.';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM journal_entries r WHERE r.id = NEW.reverse_entry_id AND r.reverses_entry_id = OLD.journal_entry_id AND r.company_id = OLD.company_id) THEN
      RAISE EXCEPTION 'The reversal must be the reversal of the write-off''s own entry.';
    END IF;
    NEW.reversed_by := coalesce(NEW.reversed_by, app_user_id());
    RETURN NEW;
  END IF;

  -- a new write-off: a customer of this company, an expense account of this company, and an entry that is exactly Dr expense / Cr receivables
  SELECT * INTO c FROM contacts WHERE id = NEW.contact_id;
  IF c.id IS NULL OR c.company_id <> NEW.company_id OR NOT c.is_customer OR c.is_employee THEN RAISE EXCEPTION 'A write-off is made against a customer of this company.'; END IF;
  SELECT * INTO x FROM accounts WHERE id = NEW.expense_account_id;
  IF x.id IS NULL OR x.company_id <> NEW.company_id OR x.type <> 'expense' THEN RAISE EXCEPTION 'Choose one of this company''s expense accounts for the bad debt.'; END IF;
  IF NEW.cost_centre_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM cost_centres WHERE id = NEW.cost_centre_id AND company_id = NEW.company_id) THEN
    RAISE EXCEPTION 'That cost centre belongs to a different company.';
  END IF;
  SELECT * INTO e FROM journal_entries WHERE id = NEW.journal_entry_id;
  IF e.id IS NULL OR e.company_id <> NEW.company_id OR e.source_type IS DISTINCT FROM 'write_off' OR e.source_id IS DISTINCT FROM NEW.id OR e.entry_date <> NEW.write_off_date THEN
    RAISE EXCEPTION 'A write-off posts its own entry, dated the same day.';
  END IF;
  SELECT count(*),
         coalesce(sum(jl.debit) FILTER (WHERE jl.account_id = NEW.expense_account_id AND jl.credit = 0), 0),
         coalesce(sum(jl.credit) FILTER (WHERE a.code = '1100' AND jl.contact_id = NEW.contact_id AND jl.debit = 0), 0)
    INTO n, dr, cr
  FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id WHERE jl.entry_id = NEW.journal_entry_id;
  IF n <> 2 OR dr <> NEW.amount OR cr <> NEW.amount THEN
    RAISE EXCEPTION 'A write-off posts its whole amount: Dr the bad debt account, Cr receivables for the customer.';
  END IF;
  NEW.created_by := coalesce(NEW.created_by, app_user_id());
  RETURN NEW;
END $$;
CREATE TRIGGER write_offs_before_change BEFORE INSERT OR UPDATE OR DELETE ON write_offs FOR EACH ROW EXECUTE FUNCTION before_write_off_change();

/** At the end of the transaction a write-off's allocations add up to its amount and to the VAT recorded on it. */
CREATE FUNCTION write_off_sums_check() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE a numeric; v numeric; n int;
BEGIN
  SELECT count(*), coalesce(sum(amount), 0), coalesce(sum(vat_amount), 0) INTO n, a, v FROM write_off_allocations WHERE write_off_id = NEW.id;
  IF n = 0 OR a <> NEW.amount OR v <> NEW.vat_amount THEN
    RAISE EXCEPTION 'The invoices a write-off is allocated to must add up to its amount (and to the VAT recorded on it).';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER write_offs_sums AFTER INSERT ON write_offs DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION write_off_sums_check();

CREATE FUNCTION before_write_off_allocation() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE w write_offs; d documents; open numeric; taken numeric;
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'The invoices a write-off was allocated to are never changed. Reverse the write-off.'; END IF;
  SELECT * INTO w FROM write_offs WHERE id = NEW.write_off_id;
  SELECT * INTO d FROM documents WHERE id = NEW.document_id;
  IF w.id IS NULL OR d.id IS NULL OR w.company_id <> NEW.company_id OR d.company_id <> NEW.company_id THEN RAISE EXCEPTION 'That belongs to a different company.'; END IF;
  IF d.type <> 'invoice' OR d.status <> 'issued' OR d.is_advance THEN RAISE EXCEPTION 'Only an issued invoice to a customer can be written off (not a draft, an advance invoice or another document).'; END IF;
  IF d.currency IS NOT NULL THEN RAISE EXCEPTION 'An invoice in another currency cannot be written off yet; only invoices in the company''s own currency.'; END IF;
  IF d.contact_id <> w.contact_id THEN RAISE EXCEPTION 'The invoice belongs to a different customer than the write-off.'; END IF;
  IF w.write_off_date < d.issue_date THEN RAISE EXCEPTION 'A write-off cannot be dated before the invoice was issued.'; END IF;
  open := document_amount_due(d.id);
  IF NEW.amount > open THEN RAISE EXCEPTION 'The invoice owes only %, so more than that cannot be written off.', open; END IF;
  SELECT coalesce(sum(x.vat_amount), 0) INTO taken FROM write_off_allocations x JOIN write_offs o ON o.id = x.write_off_id WHERE x.document_id = d.id AND o.reversed_at IS NULL;
  IF NEW.vat_amount + taken > d.vat_total THEN RAISE EXCEPTION 'The VAT recorded across write-offs would be more than the VAT on the invoice.'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER write_off_allocations_before_change BEFORE INSERT OR UPDATE OR DELETE ON write_off_allocations FOR EACH ROW EXECUTE FUNCTION before_write_off_allocation();

CREATE FUNCTION before_write_off_recovery() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE w write_offs; a accounts; recovered numeric; n int; dr numeric; cr numeric;
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'A recovery is never deleted. Void it instead.'; END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD.voided_at IS NOT NULL THEN RAISE EXCEPTION 'A voided recovery is never changed.'; END IF;
    IF (NEW.id, NEW.company_id, NEW.write_off_id, NEW.number, NEW.recovery_date, NEW.amount, NEW.account_id, NEW.reference, NEW.journal_entry_id, NEW.created_by, NEW.created_at)
       IS DISTINCT FROM (OLD.id, OLD.company_id, OLD.write_off_id, OLD.number, OLD.recovery_date, OLD.amount, OLD.account_id, OLD.reference, OLD.journal_entry_id, OLD.created_by, OLD.created_at) THEN
      RAISE EXCEPTION 'A recovery is never edited. Void it and record it again.';
    END IF;
    IF NEW.voided_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM journal_entries r WHERE r.id = NEW.void_entry_id AND r.reverses_entry_id = OLD.journal_entry_id AND r.company_id = OLD.company_id) THEN
      RAISE EXCEPTION 'The void must be the reversal of the recovery''s own entry.';
    END IF;
    NEW.voided_by := coalesce(NEW.voided_by, app_user_id());
    RETURN NEW;
  END IF;

  SELECT * INTO w FROM write_offs WHERE id = NEW.write_off_id FOR UPDATE;
  IF w.id IS NULL OR w.company_id <> NEW.company_id THEN RAISE EXCEPTION 'That belongs to a different company.'; END IF;
  IF w.reversed_at IS NOT NULL THEN RAISE EXCEPTION 'This write-off has been reversed, so nothing is recovered against it.'; END IF;
  SELECT * INTO a FROM accounts WHERE id = NEW.account_id;
  IF a.id IS NULL OR a.company_id <> NEW.company_id OR a.type <> 'asset' THEN RAISE EXCEPTION 'Choose the bank or cash account the money went into.'; END IF;
  SELECT coalesce(sum(amount), 0) INTO recovered FROM write_off_recoveries WHERE write_off_id = w.id AND voided_at IS NULL;
  IF NEW.amount > w.amount - recovered THEN RAISE EXCEPTION 'Only % of this write-off is left to recover.', w.amount - recovered; END IF;
  IF NEW.recovery_date < w.write_off_date THEN RAISE EXCEPTION 'A recovery cannot be dated before the write-off.'; END IF;
  SELECT count(*),
         coalesce(sum(jl.debit) FILTER (WHERE jl.account_id = NEW.account_id AND jl.credit = 0), 0),
         coalesce(sum(jl.credit) FILTER (WHERE jl.account_id = w.expense_account_id AND jl.debit = 0), 0)
    INTO n, dr, cr FROM journal_lines jl WHERE jl.entry_id = NEW.journal_entry_id;
  IF n <> 2 OR dr <> NEW.amount OR cr <> NEW.amount THEN RAISE EXCEPTION 'A recovery posts Dr the bank or cash account, Cr the bad debt account, for its whole amount.'; END IF;
  IF NOT EXISTS (SELECT 1 FROM journal_entries e WHERE e.id = NEW.journal_entry_id AND e.company_id = NEW.company_id AND e.source_type = 'write_off_recovery' AND e.source_id = NEW.id) THEN
    RAISE EXCEPTION 'A recovery posts its own entry.';
  END IF;
  NEW.created_by := coalesce(NEW.created_by, app_user_id());
  RETURN NEW;
END $$;
CREATE TRIGGER write_off_recoveries_before_change BEFORE INSERT OR UPDATE OR DELETE ON write_off_recoveries FOR EACH ROW EXECUTE FUNCTION before_write_off_recovery();

CREATE TRIGGER write_offs_audit            AFTER INSERT OR UPDATE OR DELETE ON write_offs            FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER write_off_allocations_audit AFTER INSERT OR UPDATE OR DELETE ON write_off_allocations FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER write_off_recoveries_audit  AFTER INSERT OR UPDATE OR DELETE ON write_off_recoveries  FOR EACH ROW EXECUTE FUNCTION audit_row();

-- ---------------------------------------------------------------------------
-- Row-level security: members read; the posting titles write (the finer right "writeoff.make" is checked by the API)
-- ---------------------------------------------------------------------------
ALTER TABLE write_offs            ENABLE ROW LEVEL SECURITY;
ALTER TABLE write_off_allocations ENABLE ROW LEVEL SECURITY;
ALTER TABLE write_off_recoveries  ENABLE ROW LEVEL SECURITY;
CREATE POLICY write_offs_read    ON write_offs FOR SELECT USING (company_id = ANY (app_company_ids()));
CREATE POLICY write_offs_insert  ON write_offs FOR INSERT WITH CHECK (app_has_role(company_id, posting_roles()));
CREATE POLICY write_offs_update  ON write_offs FOR UPDATE USING (app_has_role(company_id, posting_roles())) WITH CHECK (app_has_role(company_id, posting_roles()));
CREATE POLICY write_off_allocations_read   ON write_off_allocations FOR SELECT USING (company_id = ANY (app_company_ids()));
CREATE POLICY write_off_allocations_insert ON write_off_allocations FOR INSERT WITH CHECK (app_has_role(company_id, posting_roles()));
CREATE POLICY write_off_recoveries_read   ON write_off_recoveries FOR SELECT USING (company_id = ANY (app_company_ids()));
CREATE POLICY write_off_recoveries_insert ON write_off_recoveries FOR INSERT WITH CHECK (app_has_role(company_id, posting_roles()));
CREATE POLICY write_off_recoveries_update ON write_off_recoveries FOR UPDATE USING (app_has_role(company_id, posting_roles())) WITH CHECK (app_has_role(company_id, posting_roles()));
GRANT SELECT, INSERT, UPDATE ON write_offs, write_off_recoveries TO nusuh_app;
GRANT SELECT, INSERT ON write_off_allocations TO nusuh_app;
