-- 0164 Advance receipts: money received from a customer before there is an invoice, for companies that do not issue a
-- VAT advance invoice (a VAT-registered Saudi company issues one instead: db/migrations/0046).
--
-- The receipt posts Dr bank / Cr 2160 Customer advances (not receivables), so no invoice is made and nothing is owed.
-- Later it is applied to a draft final invoice of the same customer; when that invoice is issued its own entry also carries
-- Dr 2160 / Cr Receivables for the amount applied (the same shape as advance_deductions, without VAT), and the amount due
-- on the invoice is lower by it. A posted payment is never changed: applying a receipt adds a row here, as an advance
-- deduction does, and a receipt that has been applied cannot be voided.
-- The VAT treatment of advances is to be confirmed by a qualified accountant before real use.

ALTER TABLE payments ADD COLUMN is_advance boolean NOT NULL DEFAULT false;
ALTER TABLE payments ADD CONSTRAINT payments_advance_is_a_receipt
  CHECK (NOT is_advance OR (direction = 'received' AND NOT is_refund AND currency IS NULL AND bank_charge = 0));
COMMENT ON COLUMN payments.is_advance IS 'Money received before any invoice: posted to 2160 Customer advances, applied to a later invoice (advance_receipt_applications).';

CREATE TABLE advance_receipt_applications (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id   uuid NOT NULL REFERENCES companies(id),
  payment_id   uuid NOT NULL REFERENCES payments(id),
  document_id  uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,   -- the final invoice
  amount       numeric(18,2) NOT NULL CHECK (amount > 0),
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (document_id, payment_id)
);
CREATE INDEX advance_receipt_applications_payment ON advance_receipt_applications (payment_id);

/** What is left of an advance receipt to apply, over every invoice that takes it, drafts included. */
CREATE FUNCTION advance_receipt_left(p_payment uuid) RETURNS numeric
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT p.amount - coalesce((SELECT sum(x.amount) FROM advance_receipt_applications x WHERE x.payment_id = p.id), 0)
  FROM payments p
  WHERE p.id = p_payment AND p.is_advance AND p.voided_at IS NULL AND (app_user_id() IS NULL OR p.company_id = ANY (app_company_ids()))
$$;

CREATE FUNCTION before_advance_receipt_application() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE f documents; p payments; taken numeric;
BEGIN
  IF TG_OP = 'UPDATE' THEN RAISE EXCEPTION 'An advance receipt applied to an invoice is never changed. Remove it from the draft and apply it again.'; END IF;
  IF TG_OP = 'DELETE' THEN
    SELECT * INTO f FROM documents WHERE id = OLD.document_id;
    IF f.id IS NOT NULL AND f.status <> 'draft' THEN RAISE EXCEPTION 'The advance receipt applied to an issued invoice no longer changes.'; END IF;
    RETURN OLD;
  END IF;
  SELECT * INTO f FROM documents WHERE id = NEW.document_id;
  SELECT * INTO p FROM payments WHERE id = NEW.payment_id FOR UPDATE;
  IF f.company_id IS DISTINCT FROM NEW.company_id OR p.company_id IS DISTINCT FROM NEW.company_id THEN RAISE EXCEPTION 'That belongs to a different company.'; END IF;
  IF f.type <> 'invoice' OR f.is_advance OR f.status <> 'draft' THEN RAISE EXCEPTION 'An advance receipt is applied only to a draft final invoice.'; END IF;
  IF f.currency IS NOT NULL THEN RAISE EXCEPTION 'An advance receipt is applied only to an invoice in the company''s own currency.'; END IF;
  IF NOT p.is_advance OR p.voided_at IS NOT NULL THEN RAISE EXCEPTION 'Only an advance receipt that is not voided is applied.'; END IF;
  IF p.contact_id IS DISTINCT FROM f.contact_id THEN RAISE EXCEPTION 'An advance is applied only to an invoice to the same customer.'; END IF;
  IF NEW.amount > advance_receipt_left(p.id) THEN RAISE EXCEPTION 'Only % of this advance receipt is left to apply.', advance_receipt_left(p.id); END IF;
  SELECT coalesce((SELECT sum(net_amount + vat_amount) FROM advance_deductions WHERE document_id = f.id), 0)
       + coalesce((SELECT sum(amount) FROM advance_receipt_applications WHERE document_id = f.id), 0) INTO taken;
  IF NEW.amount + taken > f.gross_total THEN RAISE EXCEPTION 'The advances applied would be more than the invoice (%).', f.gross_total; END IF;
  NEW.created_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER advance_receipt_applications_before_change BEFORE INSERT OR UPDATE OR DELETE ON advance_receipt_applications
  FOR EACH ROW EXECUTE FUNCTION before_advance_receipt_application();
CREATE TRIGGER advance_receipt_applications_audit AFTER INSERT OR UPDATE OR DELETE ON advance_receipt_applications FOR EACH ROW EXECUTE FUNCTION audit_row();

ALTER TABLE advance_receipt_applications ENABLE ROW LEVEL SECURITY;
CREATE POLICY advance_receipt_applications_read ON advance_receipt_applications FOR SELECT USING (company_id = ANY (app_company_ids()));
CREATE POLICY advance_receipt_applications_insert ON advance_receipt_applications FOR INSERT WITH CHECK (app_has_role(company_id, posting_roles()));
CREATE POLICY advance_receipt_applications_delete ON advance_receipt_applications FOR DELETE USING (app_has_role(company_id, posting_roles()));
GRANT SELECT, INSERT, DELETE ON advance_receipt_applications TO nusuh_app;
REVOKE ALL ON FUNCTION advance_receipt_left(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION advance_receipt_left(uuid) TO nusuh_app;

-- An advance receipt posts to 2160, never to receivables, and takes no allocations (what it settles is applied above).
CREATE FUNCTION before_advance_receipt_payment() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE posted numeric;
BEGIN
  IF NOT NEW.is_advance THEN RETURN NEW; END IF;
  SELECT coalesce(sum(jl.credit), 0) INTO posted FROM journal_lines jl JOIN accounts x ON x.id = jl.account_id
  WHERE jl.entry_id = NEW.journal_entry_id AND x.code = '2160' AND x.company_id = NEW.company_id;
  IF posted <> NEW.amount THEN RAISE EXCEPTION 'An advance receipt is posted to 2160 Customer advances for its whole amount.'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER payments_advance_posting BEFORE INSERT ON payments FOR EACH ROW EXECUTE FUNCTION before_advance_receipt_payment();

CREATE FUNCTION before_advance_receipt_void() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.is_advance AND NEW.voided_at IS NOT NULL AND OLD.voided_at IS NULL
     AND EXISTS (SELECT 1 FROM advance_receipt_applications WHERE payment_id = NEW.id) THEN
    RAISE EXCEPTION 'This advance receipt has been applied to an invoice: credit that invoice first, or remove it from the draft.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER payments_advance_void_guard BEFORE UPDATE ON payments FOR EACH ROW EXECUTE FUNCTION before_advance_receipt_void();

CREATE FUNCTION before_advance_receipt_allocation() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM payments WHERE id = NEW.payment_id AND is_advance) THEN
    RAISE EXCEPTION 'An advance receipt settles nothing until it is applied to an invoice.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER payment_allocations_no_advance BEFORE INSERT ON payment_allocations FOR EACH ROW EXECUTE FUNCTION before_advance_receipt_allocation();

-- The amount due is lower by what an advance receipt applied to the invoice covers (company currency; foreign-currency invoices take none).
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
  ELSE 0 END
  FROM documents d WHERE d.id = p_doc
$$;

-- On issue, the invoice's own entry must clear 2160 for the advance invoices deducted AND the advance receipts applied.
CREATE OR REPLACE FUNCTION before_document_advance() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE prepaid numeric; ded_net numeric; rec numeric; posted numeric; adv documents;
BEGIN
  IF OLD.status <> 'draft' AND NEW.is_advance IS DISTINCT FROM OLD.is_advance THEN RAISE EXCEPTION 'An issued invoice stays an advance invoice or not.'; END IF;
  IF OLD.status = 'draft' AND NEW.status = 'issued' THEN
    IF NEW.is_advance THEN
      IF EXISTS (SELECT 1 FROM document_lines l JOIN accounts x ON x.id = l.account_id WHERE l.document_id = NEW.id AND x.code <> '2160') THEN
        RAISE EXCEPTION 'An advance invoice is posted to 2160 Customer advances only.';
      END IF;
      IF (SELECT count(DISTINCT (vat_code, vat_rate)) FROM document_lines WHERE document_id = NEW.id) > 1 THEN
        RAISE EXCEPTION 'An advance invoice has one VAT category and rate.';
      END IF;
    END IF;
    -- A credit note of an advance invoice reverses 2160 (0047); anything else on 2160 is refused.
    IF NOT NEW.is_advance AND NOT (NEW.type = 'credit_note' AND EXISTS (SELECT 1 FROM documents o WHERE o.id = NEW.original_id AND o.is_advance))
       AND EXISTS (SELECT 1 FROM document_lines l JOIN accounts x ON x.id = l.account_id WHERE l.document_id = NEW.id AND x.code = '2160') THEN
      RAISE EXCEPTION 'Only an advance invoice is posted to 2160 Customer advances.';
    END IF;
    SELECT coalesce(sum(net_amount + vat_amount), 0), coalesce(sum(net_amount), 0) INTO prepaid, ded_net FROM advance_deductions WHERE document_id = NEW.id;
    SELECT coalesce(sum(amount), 0) INTO rec FROM advance_receipt_applications WHERE document_id = NEW.id;
    IF prepaid + rec > 0 THEN
      IF prepaid + rec > NEW.gross_total THEN RAISE EXCEPTION 'The advances applied (%) are more than the invoice (%).', prepaid + rec, NEW.gross_total; END IF;
      SELECT coalesce(sum(jl.debit), 0) INTO posted FROM journal_lines jl JOIN accounts x ON x.id = jl.account_id
      WHERE jl.entry_id = NEW.journal_entry_id AND x.code = '2160';
      IF posted <> ded_net + rec THEN RAISE EXCEPTION 'The invoice entry must clear the advances applied from 2160 Customer advances.'; END IF;
    END IF;
    IF NEW.type = 'credit_note' AND NEW.original_id IS NOT NULL THEN
      SELECT * INTO adv FROM documents WHERE id = NEW.original_id;
      IF adv.is_advance AND EXISTS (SELECT 1 FROM advance_deductions WHERE advance_id = adv.id) THEN
        RAISE EXCEPTION 'This advance has been deducted on an invoice: credit that invoice instead.';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END $$;
