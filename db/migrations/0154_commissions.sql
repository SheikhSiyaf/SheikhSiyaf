-- 0154: internal commissions on sales invoices.
-- A commission is a private agreement with a member of staff or an outside agent. It is set on a DRAFT invoice (one per invoice), is earned only when
-- the customer has paid that invoice in full, and from then is a cost (Dr 5230 Commission expense) and a debt to the person (Cr 2260 Commissions payable)
-- until the company pays it (Dr 2260 / Cr bank). It is stored in its own table and nothing that prints, signs or sends a document reads it: the PDFs,
-- the ZATCA XML and the customer's link are built from the documents tables only.
-- Posted entries are untouched: earning and paying are new entries, and taking an earned commission back (a customer payment voided before the person was
-- paid) is a reversal of that entry, never an edit.

CREATE FUNCTION add_commission_accounts(p_company uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  INSERT INTO accounts (company_id, code, name, name_ar, type, cost_centre_required)
  SELECT p_company, v.code, v.name, v.name_ar, v.type::account_type, false
  FROM (VALUES
    ('2260', 'Commissions payable', 'عمولات مستحقة الدفع', 'liability'),
    ('5230', 'Commission expense',  'مصروف العمولات',       'expense')
  ) v(code, name, name_ar, type)
  ON CONFLICT (company_id, code) DO NOTHING
$$;
REVOKE ALL ON FUNCTION add_commission_accounts(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION add_commission_accounts(uuid) TO nusuh_app;
SELECT add_commission_accounts(id) FROM companies;

CREATE TABLE document_commissions (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id       uuid NOT NULL REFERENCES companies(id),
  document_id      uuid NOT NULL UNIQUE REFERENCES documents(id) ON DELETE CASCADE,
  payee_id         uuid NOT NULL REFERENCES contacts(id),
  basis            text NOT NULL CHECK (basis IN ('percent', 'fixed')),
  rate             numeric(5,2),
  fixed_amount     numeric(18,2),
  note             text CHECK (note IS NULL OR length(note) <= 300),
  status           text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'earned', 'paid', 'cancelled')),
  -- what it came to, fixed at the moment it was earned
  amount           numeric(18,2),
  earned_entry_id  uuid REFERENCES journal_entries(id),
  earned_on        date,
  paid_entry_id    uuid REFERENCES journal_entries(id),
  paid_on          date,
  created_by       uuid REFERENCES users(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT commission_basis_fields CHECK (
    (basis = 'percent' AND rate IS NOT NULL AND rate > 0 AND rate <= 100 AND fixed_amount IS NULL) OR
    (basis = 'fixed' AND fixed_amount IS NOT NULL AND fixed_amount > 0 AND rate IS NULL)),
  CONSTRAINT commission_status_fields CHECK (
    (status = 'pending'   AND amount IS NULL AND earned_entry_id IS NULL AND paid_entry_id IS NULL) OR
    (status = 'earned'    AND amount > 0 AND earned_entry_id IS NOT NULL AND earned_on IS NOT NULL AND paid_entry_id IS NULL) OR
    (status = 'paid'      AND amount > 0 AND earned_entry_id IS NOT NULL AND paid_entry_id IS NOT NULL AND paid_on IS NOT NULL) OR
    (status = 'cancelled' AND amount IS NULL AND earned_entry_id IS NULL AND paid_entry_id IS NULL))
);
CREATE INDEX document_commissions_company ON document_commissions (company_id, status);
CREATE INDEX document_commissions_payee ON document_commissions (payee_id);

-- The person must be a member of staff or a supplier (an outside agent) of the same company, and the invoice a sales invoice of that company.
CREATE FUNCTION before_commission() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE d record; c record;
BEGIN
  SELECT company_id, type, status INTO d FROM documents WHERE id = NEW.document_id;
  IF d.company_id IS DISTINCT FROM NEW.company_id THEN RAISE EXCEPTION 'The invoice belongs to another company.'; END IF;
  IF d.type <> 'invoice' THEN RAISE EXCEPTION 'A commission can only be set on a sales invoice.'; END IF;
  SELECT company_id, is_employee, is_supplier INTO c FROM contacts WHERE id = NEW.payee_id;
  IF c.company_id IS DISTINCT FROM NEW.company_id OR NOT (c.is_employee OR c.is_supplier) THEN
    RAISE EXCEPTION 'A commission is paid to a member of staff or an outside agent (a supplier) of this company.';
  END IF;
  IF TG_OP = 'INSERT' AND d.status <> 'draft' THEN RAISE EXCEPTION 'A commission is set while the invoice is a draft.'; END IF;
  IF TG_OP = 'UPDATE' THEN
    -- the agreement (person, basis, rate, amount, note) is changed only on a draft and only while pending; after that only the status moves forward
    IF (NEW.payee_id, NEW.basis, NEW.rate, NEW.fixed_amount, NEW.note, NEW.document_id, NEW.company_id)
         IS DISTINCT FROM (OLD.payee_id, OLD.basis, OLD.rate, OLD.fixed_amount, OLD.note, OLD.document_id, OLD.company_id)
       AND (OLD.status <> 'pending' OR d.status <> 'draft') THEN
      RAISE EXCEPTION 'This commission can no longer be changed.';
    END IF;
    -- status only moves forward: pending to earned (or cancelled), earned to paid, or earned back to pending when the payment that earned it is voided
    IF NOT (OLD.status = NEW.status OR (OLD.status = 'pending' AND NEW.status IN ('earned', 'cancelled')) OR (OLD.status = 'earned' AND NEW.status IN ('paid', 'pending'))) THEN
      RAISE EXCEPTION 'This commission cannot go from % to %.', OLD.status, NEW.status;
    END IF;
    IF OLD.status = NEW.status AND OLD.status IN ('earned', 'paid') AND NEW.amount IS DISTINCT FROM OLD.amount THEN
      RAISE EXCEPTION 'The amount of an earned commission cannot be changed.';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER document_commissions_before BEFORE INSERT OR UPDATE ON document_commissions FOR EACH ROW EXECUTE FUNCTION before_commission();

-- Only a pending commission goes away (with its draft, or when the draft's commission is removed). Earned and paid ones are part of the books.
CREATE FUNCTION before_commission_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status IN ('earned', 'paid') THEN RAISE EXCEPTION 'An earned commission cannot be deleted.'; END IF;
  RETURN OLD;
END $$;
CREATE TRIGGER document_commissions_before_delete BEFORE DELETE ON document_commissions FOR EACH ROW EXECUTE FUNCTION before_commission_delete();

ALTER TABLE document_commissions ENABLE ROW LEVEL SECURITY;
CREATE POLICY document_commissions_read   ON document_commissions FOR SELECT USING (company_id = ANY (app_company_ids()));
CREATE POLICY document_commissions_insert ON document_commissions FOR INSERT WITH CHECK (app_has_role(company_id, posting_roles()));
CREATE POLICY document_commissions_update ON document_commissions FOR UPDATE USING (app_has_role(company_id, posting_roles())) WITH CHECK (app_has_role(company_id, posting_roles()));
CREATE POLICY document_commissions_delete ON document_commissions FOR DELETE USING (app_has_role(company_id, posting_roles()));
GRANT SELECT, INSERT, UPDATE, DELETE ON document_commissions TO nusuh_app;
CREATE TRIGGER document_commissions_audit AFTER INSERT OR UPDATE OR DELETE ON document_commissions FOR EACH ROW EXECUTE FUNCTION audit_row();
