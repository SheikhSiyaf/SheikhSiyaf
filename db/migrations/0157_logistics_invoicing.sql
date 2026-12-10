-- Logistics, steps L3 and L4: a delivered job is billed to its customer as an ordinary DRAFT sales invoice (the accountant clicks "Create draft invoice" on the
-- Ready to invoice list; issuing stays with the accountant), the job then shows as invoiced, and the trip profit report sets what a job was billed against what it cost:
-- the vehicle costs entered on it (L2) and the outside suppliers' bills (a subcontracted truck, a crane) the company links to it. Nothing new posts to the ledger here:
-- the invoice, the vehicle costs and the supplier bills are the existing documents, so VAT, ZATCA, locked months and the audit log work as they always do.
-- Driver pay is not part of this: payroll is built elsewhere and is not repeated here.

-- what the job was billed for, before VAT, fixed when the draft invoice was made. It is empty until then, and empty again if the draft is deleted.
ALTER TABLE logistics_jobs ADD COLUMN invoiced_amount numeric(18,2) CHECK (invoiced_amount IS NULL OR invoiced_amount >= 0);
ALTER TABLE logistics_jobs ADD CONSTRAINT logistics_jobs_invoiced_amount CHECK ((document_id IS NULL) = (invoiced_amount IS NULL));

-- the steps: as before, plus ONE way back from invoiced: when the draft invoice is deleted the job is released to delivered, with no invoice and no amount.
-- An invoice that was issued is never released: a mistake there is corrected with a credit note, as for any invoice.
CREATE OR REPLACE FUNCTION before_logistics_job_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.status <> OLD.status THEN
    IF OLD.status = 'invoiced' AND NEW.status = 'delivered' AND NEW.document_id IS NULL THEN
      IF EXISTS (SELECT 1 FROM documents d WHERE d.id = OLD.document_id AND d.status <> 'draft') THEN
        RAISE EXCEPTION 'The invoice was issued, so the job stays invoiced. Correct it with a credit note.' USING ERRCODE = '23514';
      END IF;
      RETURN NEW;
    END IF;
    IF OLD.status IN ('invoiced', 'cancelled') THEN
      RAISE EXCEPTION 'A % job cannot change any more.', OLD.status USING ERRCODE = '23514';
    END IF;
    IF NOT ((OLD.status = 'draft'      AND NEW.status IN ('assigned', 'cancelled'))
         OR (OLD.status = 'assigned'   AND NEW.status IN ('draft', 'in_transit', 'cancelled'))
         OR (OLD.status = 'in_transit' AND NEW.status IN ('assigned', 'delivered', 'cancelled'))
         OR (OLD.status = 'delivered'  AND NEW.status IN ('in_transit', 'invoiced'))) THEN
      RAISE EXCEPTION 'A job cannot go from % to %.', OLD.status, NEW.status USING ERRCODE = '23514';
    END IF;
    IF NEW.status = 'delivered' THEN
      NEW.completed_at := coalesce(NEW.completed_at, now());
      NEW.completed_by := coalesce(NEW.completed_by, app_user_id());
    ELSIF NEW.status <> 'invoiced' THEN
      NEW.completed_at := NULL; NEW.completed_by := NULL;
    END IF;
  ELSIF TG_OP = 'INSERT' AND NEW.status <> 'draft' THEN
    RAISE EXCEPTION 'A new job starts as a draft.' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

-- a delivered job may be invoiced only once, and only to its own customer's company: the invoice must be a sales invoice of the same company and customer
CREATE FUNCTION logistics_job_invoice_check() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'invoiced' AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'invoiced') THEN
    IF NOT EXISTS (SELECT 1 FROM documents d WHERE d.id = NEW.document_id AND d.company_id = NEW.company_id AND d.type = 'invoice' AND d.contact_id = NEW.customer_id) THEN
      RAISE EXCEPTION 'A job is invoiced on a sales invoice of its own company and customer.' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER logistics_jobs_invoice BEFORE INSERT OR UPDATE ON logistics_jobs FOR EACH ROW EXECUTE FUNCTION logistics_job_invoice_check();

-- ---------------------------------------------------------------------------
-- Supplier bills linked to a job: an outside carrier, a crane, a customs broker. The bill is the ordinary purchase bill (entered in Purchases as always); this
-- only says which job it belongs to, so the trip profit can count it. A bill is linked to one job at most. Linking is a tag, not an entry: it can be undone.
-- ---------------------------------------------------------------------------
CREATE TABLE logistics_job_bills (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  uuid NOT NULL REFERENCES companies(id),
  job_id      uuid NOT NULL,
  document_id uuid NOT NULL UNIQUE REFERENCES documents (id),
  created_by  uuid NOT NULL REFERENCES users (id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (company_id, job_id) REFERENCES logistics_jobs (company_id, id)
);
CREATE INDEX logistics_job_bills_job ON logistics_job_bills (company_id, job_id);

-- documents has no (company_id, id) key, so the same company and the type are checked here: an issued purchase bill of the same company
CREATE FUNCTION logistics_job_bill_check() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM documents d WHERE d.id = NEW.document_id AND d.company_id = NEW.company_id AND d.type = 'bill' AND d.status = 'issued') THEN
    RAISE EXCEPTION 'Only an issued purchase bill of this company can be linked to a job.' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER logistics_job_bills_check BEFORE INSERT ON logistics_job_bills FOR EACH ROW EXECUTE FUNCTION logistics_job_bill_check();

CREATE TRIGGER logistics_job_bills_audit AFTER INSERT OR UPDATE OR DELETE ON logistics_job_bills FOR EACH ROW EXECUTE FUNCTION audit_row();
ALTER TABLE logistics_job_bills ENABLE ROW LEVEL SECURITY;
CREATE POLICY logistics_job_bills_read   ON logistics_job_bills FOR SELECT USING (company_id = ANY (app_company_ids()));
CREATE POLICY logistics_job_bills_insert ON logistics_job_bills FOR INSERT WITH CHECK (app_has_role(company_id, posting_roles()));
CREATE POLICY logistics_job_bills_delete ON logistics_job_bills FOR DELETE USING (app_has_role(company_id, posting_roles()));
GRANT SELECT, INSERT, DELETE ON logistics_job_bills TO nusuh_app;
