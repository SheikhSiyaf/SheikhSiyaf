-- 0176 A customer's salesman.
--
-- Each customer can have one salesman, chosen from the company's existing staff (a contact marked as an employee). It is set when the
-- customer is made or edited, never on the invoice. Every sales invoice, debit note and credit note for that customer is recorded under the
-- salesman the customer has at that moment (document_salesmen), so receivables can be listed, aged and shared per salesman. It is internal:
-- nothing about it is printed on a document or sent to ZATCA, and it needs no other module (not CRM, not HR).
--
-- When a customer's salesman changes, the documents still unpaid (drafts, and issued ones with an amount due) move to the new salesman and
-- the paid ones stay with the salesman who had them, so past sales and commission reports do not change. Each change is kept with who made
-- it, when, and how many documents moved. The assignment lives in its own table, not on documents, because a posted document is never edited.

ALTER TABLE contacts ADD COLUMN salesman_id uuid REFERENCES contacts(id);

CREATE FUNCTION before_contact_salesman() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.salesman_id IS NULL THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' AND NEW.salesman_id IS NOT DISTINCT FROM OLD.salesman_id THEN RETURN NEW; END IF;   -- an old value is not checked again
  IF NOT NEW.is_customer THEN RAISE EXCEPTION 'Only a customer has a salesman.'; END IF;
  IF NOT EXISTS (SELECT 1 FROM contacts s WHERE s.id = NEW.salesman_id AND s.company_id = NEW.company_id AND s.is_employee AND s.status = 'active') THEN
    RAISE EXCEPTION 'Choose an active member of staff of this company as the salesman.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER contacts_salesman BEFORE INSERT OR UPDATE OF salesman_id, is_customer ON contacts FOR EACH ROW EXECUTE FUNCTION before_contact_salesman();

CREATE TABLE document_salesmen (
  document_id uuid PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,         -- a draft that is deleted takes its row with it
  company_id  uuid NOT NULL REFERENCES companies(id),
  salesman_id uuid REFERENCES contacts(id),
  set_by      uuid REFERENCES users(id),
  set_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX document_salesmen_salesman ON document_salesmen (company_id, salesman_id);

CREATE FUNCTION before_document_salesman() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM documents d WHERE d.id = NEW.document_id AND d.company_id = NEW.company_id AND d.type IN ('invoice', 'debit_note', 'credit_note')) THEN
    RAISE EXCEPTION 'A salesman is recorded on a sales invoice, debit note or credit note of this company.';
  END IF;
  IF NEW.salesman_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM contacts s WHERE s.id = NEW.salesman_id AND s.company_id = NEW.company_id AND s.is_employee) THEN
    RAISE EXCEPTION 'The salesman must be a member of staff of this company.';
  END IF;
  NEW.set_by := coalesce(NEW.set_by, app_user_id());
  NEW.set_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER document_salesmen_before BEFORE INSERT OR UPDATE ON document_salesmen FOR EACH ROW EXECUTE FUNCTION before_document_salesman();

-- Whatever makes a sales invoice, debit note or credit note (the invoice screen, an import, rooms, rentals, logistics, the till, recurring invoices, an
-- opening balance) puts it under its customer's salesman when the row is made: a credit note under the salesman of the invoice it credits.
CREATE FUNCTION after_document_salesman() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE who uuid;
BEGIN
  IF NEW.type NOT IN ('invoice', 'debit_note', 'credit_note') THEN RETURN NEW; END IF;
  IF NEW.type = 'credit_note' AND NEW.original_id IS NOT NULL AND EXISTS (SELECT 1 FROM document_salesmen s WHERE s.document_id = NEW.original_id) THEN
    SELECT s.salesman_id INTO who FROM document_salesmen s WHERE s.document_id = NEW.original_id;
  ELSE
    SELECT c.salesman_id INTO who FROM contacts c WHERE c.id = NEW.contact_id AND c.is_customer;
  END IF;
  INSERT INTO document_salesmen (document_id, company_id, salesman_id) VALUES (NEW.id, NEW.company_id, who) ON CONFLICT (document_id) DO NOTHING;
  RETURN NEW;
END $$;
CREATE TRIGGER documents_salesman AFTER INSERT ON documents FOR EACH ROW EXECUTE FUNCTION after_document_salesman();

CREATE TABLE contact_salesman_changes (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id       uuid NOT NULL REFERENCES companies(id),
  contact_id       uuid NOT NULL REFERENCES contacts(id),
  from_salesman_id uuid REFERENCES contacts(id),
  to_salesman_id   uuid REFERENCES contacts(id),
  moved_count      integer NOT NULL DEFAULT 0 CHECK (moved_count >= 0),
  changed_by       uuid REFERENCES users(id),
  changed_at       timestamptz NOT NULL DEFAULT now(),
  CHECK (from_salesman_id IS DISTINCT FROM to_salesman_id)
);
CREATE INDEX contact_salesman_changes_contact ON contact_salesman_changes (company_id, contact_id, changed_at DESC);

CREATE FUNCTION before_salesman_change_log() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'A record of a salesman change is never edited or deleted.'; END IF;
  NEW.changed_by := coalesce(NEW.changed_by, app_user_id());
  RETURN NEW;
END $$;
CREATE TRIGGER contact_salesman_changes_before BEFORE INSERT OR UPDATE OR DELETE ON contact_salesman_changes FOR EACH ROW EXECUTE FUNCTION before_salesman_change_log();

-- Customers and documents that exist already: no salesman (the Aged report shows them under "No salesman").
CREATE TRIGGER document_salesmen_audit        AFTER INSERT OR UPDATE OR DELETE ON document_salesmen        FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER contact_salesman_changes_audit AFTER INSERT OR UPDATE OR DELETE ON contact_salesman_changes FOR EACH ROW EXECUTE FUNCTION audit_row();

ALTER TABLE document_salesmen        ENABLE ROW LEVEL SECURITY;
ALTER TABLE contact_salesman_changes ENABLE ROW LEVEL SECURITY;
CREATE POLICY document_salesmen_read   ON document_salesmen FOR SELECT USING (company_id = ANY (app_company_ids()));
CREATE POLICY document_salesmen_insert ON document_salesmen FOR INSERT WITH CHECK (app_has_role(company_id, posting_roles()));
CREATE POLICY document_salesmen_update ON document_salesmen FOR UPDATE USING (app_has_role(company_id, posting_roles())) WITH CHECK (app_has_role(company_id, posting_roles()));
CREATE POLICY contact_salesman_changes_read   ON contact_salesman_changes FOR SELECT USING (company_id = ANY (app_company_ids()));
CREATE POLICY contact_salesman_changes_insert ON contact_salesman_changes FOR INSERT WITH CHECK (app_has_role(company_id, posting_roles()));
GRANT SELECT, INSERT, UPDATE ON document_salesmen TO nusuh_app;
GRANT SELECT, INSERT         ON contact_salesman_changes TO nusuh_app;
