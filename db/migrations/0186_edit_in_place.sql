-- 0186 Edit a recorded expense or supplier bill in place, keeping its number.
-- The owner's call (2026-12-25): editing 0025 leaves 0025, and the old version no longer shows as a separate voided record. Until now (0184) an
-- edit voided the document and made a new one with a new number. For expenses and supplier bills only, the document row is now updated, inside one
-- transaction, by begin_document_edit(): it stores the version being replaced in document_versions (read-only history, audit-logged), and reopens
-- the document as a draft; the ordinary save and record steps then run again with the same number. The ledger is untouched: the original entry has
-- been reversed first and the corrected entry replaces it (journal_entries.replaces_entry_id), so entries and their lines are never edited.
-- Invoices, credit notes and debit notes are not covered: they keep the rule that an issued document is never changed.

CREATE TABLE document_versions (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id       uuid NOT NULL REFERENCES companies(id),
  document_id      uuid NOT NULL REFERENCES documents(id),
  version_no       int  NOT NULL CHECK (version_no >= 1),
  number           text NOT NULL,
  journal_entry_id uuid NOT NULL REFERENCES journal_entries(id),
  reversal_entry_id uuid NOT NULL REFERENCES journal_entries(id),
  snapshot         jsonb NOT NULL CHECK (jsonb_typeof(snapshot) = 'object'),
  edited_by        uuid REFERENCES users(id),
  edited_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (document_id, version_no)
);
CREATE INDEX document_versions_document ON document_versions (document_id);
CREATE TRIGGER document_versions_immutable BEFORE UPDATE OR DELETE ON document_versions FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER document_versions_audit AFTER INSERT ON document_versions FOR EACH ROW EXECUTE FUNCTION audit_row();
ALTER TABLE document_versions ENABLE ROW LEVEL SECURITY;
CREATE POLICY document_versions_read ON document_versions FOR SELECT USING (company_id = ANY (app_company_ids()));
GRANT SELECT ON document_versions TO nusuh_app;

CREATE OR REPLACE FUNCTION before_document_update() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE credited numeric; orig documents%ROWTYPE; e journal_entries%ROWTYPE; who uuid := app_user_id();
BEGIN
  IF NEW.company_id <> OLD.company_id OR NEW.type <> OLD.type OR NEW.created_by <> OLD.created_by THEN
    RAISE EXCEPTION 'Posted records cannot be changed or deleted. Post a reversal instead.';
  END IF;

  -- Editing a recorded expense or bill in place (0186). begin_document_edit() sets this transaction's flag and reopens the document as a
  -- draft (its number and its entry are kept in document_versions); the edit then saves and records it again, with the same number, in the
  -- same transaction. Nothing else may move an issued document back to a draft.
  IF OLD.status = 'issued' AND NEW.status = 'draft' THEN
    IF NEW.type IN ('expense', 'bill') AND current_setting('app.editing_document', true) = OLD.id::text
       AND NEW.number IS NULL AND NEW.journal_entry_id IS NULL
       AND (to_jsonb(NEW) - ARRAY['status', 'number', 'journal_entry_id', 'issued_at', 'issued_by'])
         = (to_jsonb(OLD) - ARRAY['status', 'number', 'journal_entry_id', 'issued_at', 'issued_by']) THEN
      RETURN NEW;
    END IF;
  END IF;

  -- Editing a draft
  IF OLD.status = 'draft' AND NEW.status = 'draft' THEN
    IF NEW.number IS DISTINCT FROM OLD.number OR NEW.journal_entry_id IS NOT NULL OR NEW.voided_at IS NOT NULL THEN
      RAISE EXCEPTION 'A draft has no journal entry yet.';
    END IF;
    IF NEW.type <> 'claim' AND NEW.number IS NOT NULL THEN
      RAISE EXCEPTION 'A draft has no number or journal entry yet.';
    END IF;
    IF NEW.contact_id IS DISTINCT FROM OLD.contact_id AND NOT (NEW.type = 'expense' AND NEW.contact_id IS NULL) AND NOT EXISTS (
         SELECT 1 FROM contacts c WHERE c.id = NEW.contact_id AND c.company_id = NEW.company_id AND contact_fits(NEW.type, c)) THEN
      RAISE EXCEPTION 'Choose a customer or supplier of this company.';
    END IF;
    IF NEW.paid_from_account_id IS DISTINCT FROM OLD.paid_from_account_id AND NEW.paid_from_account_id IS NOT NULL AND NOT EXISTS (
         SELECT 1 FROM accounts WHERE id = NEW.paid_from_account_id AND company_id = NEW.company_id AND is_bank) THEN
      RAISE EXCEPTION 'Choose one of this company''s bank or cash accounts.';
    END IF;
    NEW.submitted_by := OLD.submitted_by; NEW.submitted_at := OLD.submitted_at;
    NEW.decided_by := OLD.decided_by; NEW.decided_at := OLD.decided_at; NEW.rejection_reason := OLD.rejection_reason;
    RETURN NEW;
  END IF;

  -- Claims: draft -> submitted -> approved (issued, posted) or rejected; submitted -> draft (withdrawn); rejected -> draft.
  IF NEW.type = 'claim' THEN
    IF (to_jsonb(NEW) - ARRAY['status','number','journal_entry_id','issued_by','issued_at','submitted_by','submitted_at',
                              'decided_by','decided_at','rejection_reason'])
       <> (to_jsonb(OLD) - ARRAY['status','number','journal_entry_id','issued_by','issued_at','submitted_by','submitted_at',
                                 'decided_by','decided_at','rejection_reason']) THEN
      RAISE EXCEPTION 'A submitted claim cannot be changed. Withdraw it to a draft first.';
    END IF;
    IF OLD.status = 'draft' AND NEW.status = 'submitted' THEN
      PERFORM check_document_complete(NEW);
      NEW.submitted_by := coalesce(who, NEW.created_by); NEW.submitted_at := now();
      NEW.decided_by := NULL; NEW.decided_at := NULL; NEW.rejection_reason := NULL;
      RETURN NEW;
    ELSIF OLD.status IN ('submitted', 'rejected') AND NEW.status = 'draft' THEN
      NEW.submitted_by := NULL; NEW.submitted_at := NULL; NEW.decided_by := NULL; NEW.decided_at := NULL;
      NEW.journal_entry_id := NULL;
      RETURN NEW;
    ELSIF OLD.status = 'submitted' AND NEW.status IN ('issued', 'rejected') THEN
      IF who IS NOT NULL AND who = OLD.submitted_by THEN
        RAISE EXCEPTION 'You submitted this claim, so someone else must approve or reject it.';
      END IF;
      NEW.decided_by := coalesce(who, OLD.created_by); NEW.decided_at := now();
      IF NEW.status = 'rejected' THEN
        IF btrim(coalesce(NEW.rejection_reason, '')) = '' THEN
          RAISE EXCEPTION 'Give a reason for rejecting the claim.';
        END IF;
        RETURN NEW;
      END IF;
      SELECT * INTO e FROM journal_entries WHERE id = NEW.journal_entry_id;
      IF e.id IS NULL OR e.source_id IS DISTINCT FROM NEW.id OR e.company_id <> NEW.company_id OR e.entry_date <> NEW.issue_date THEN
        RAISE EXCEPTION 'An approved claim needs its own posted journal entry.';
      END IF;
      NEW.issued_at := now(); NEW.issued_by := NEW.decided_by;
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'This claim cannot move from % to %.', OLD.status, NEW.status;
  END IF;

  -- Purchase orders: draft -> sent -> received -> billed (or cancelled). Nothing else changes once sent; no posting.
  IF NEW.type = 'purchase_order' THEN
    IF OLD.status = 'draft' THEN
      IF NEW.status <> 'cancelled' THEN PERFORM check_document_complete(NEW); END IF;
    ELSIF (to_jsonb(NEW) - 'status' - 'number') <> (to_jsonb(OLD) - 'status' - 'number') OR NEW.number IS DISTINCT FROM OLD.number THEN
      RAISE EXCEPTION 'A sent purchase order cannot be changed. Cancel it and make a new one.';
    END IF;
    IF NEW.journal_entry_id IS NOT NULL THEN RAISE EXCEPTION 'A purchase order is not posted.'; END IF;
    IF (OLD.status, NEW.status) IN (('draft','sent'), ('sent','received'), ('draft','received'), ('sent','billed'), ('received','billed'), ('draft','billed'),
                                    ('draft','cancelled'), ('sent','cancelled'), ('received','cancelled')) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'This purchase order cannot move from % to %.', OLD.status, NEW.status;
  END IF;

  -- Issuing (recording) an invoice, debit note, credit note, bill, supplier credit or expense
  IF NEW.type <> 'quotation' AND OLD.status = 'draft' AND NEW.status = 'issued' THEN
    PERFORM check_document_complete(NEW);
    IF NEW.type = 'expense' AND NEW.paid_from_account_id IS NULL THEN
      RAISE EXCEPTION 'Choose the bank or cash account the expense was paid from.';
    END IF;
    IF NEW.type = 'expense' AND NEW.contact_id IS NULL AND btrim(coalesce(NEW.payee, '')) = '' THEN
      RAISE EXCEPTION 'Enter who was paid (a supplier or a payee name).';
    END IF;
    SELECT * INTO e FROM journal_entries WHERE id = NEW.journal_entry_id;
    IF e.id IS NULL OR e.source_id IS DISTINCT FROM NEW.id OR e.company_id <> NEW.company_id OR e.entry_date <> NEW.issue_date THEN
      RAISE EXCEPTION 'An issued document needs its own posted journal entry.';
    END IF;
    IF NEW.type IN ('credit_note', 'supplier_credit') THEN
      SELECT * INTO orig FROM documents WHERE id = NEW.original_id;
      SELECT coalesce(sum(gross_total), 0) INTO credited FROM documents
      WHERE original_id = NEW.original_id AND type = NEW.type AND status = 'issued' AND id <> NEW.id;
      IF credited + NEW.gross_total > orig.gross_total THEN
        RAISE EXCEPTION 'A credit note cannot be more than what is left on the original (%).', orig.gross_total - credited;
      END IF;
    END IF;
    NEW.issued_at := now();
    NEW.issued_by := coalesce(who, NEW.created_by);
    RETURN NEW;
  END IF;

  -- Voiding a recorded expense: only the void fields change, and the void entry reverses the original.
  IF NEW.type IN ('expense', 'bill') AND OLD.status = 'issued' AND NEW.status = 'voided' THEN
    IF NEW.type = 'bill' AND (
         EXISTS (SELECT 1 FROM payment_allocations a JOIN payments p ON p.id = a.payment_id WHERE a.document_id = OLD.id AND p.voided_at IS NULL)
         OR EXISTS (SELECT 1 FROM documents x WHERE x.original_id = OLD.id AND x.status = 'issued')) THEN
      RAISE EXCEPTION 'A bill with payments or credit notes cannot be replaced. Void the payments and credits first.';
    END IF;
    IF (to_jsonb(NEW) - 'status' - 'voided_at' - 'void_entry_id') <> (to_jsonb(OLD) - 'status' - 'voided_at' - 'void_entry_id')
       OR NOT EXISTS (SELECT 1 FROM journal_entries WHERE id = NEW.void_entry_id AND reverses_entry_id = OLD.journal_entry_id) THEN
      RAISE EXCEPTION 'A recorded expense or bill is voided with a reversing entry and nothing else changes.';
    END IF;
    RETURN NEW;
  END IF;

  -- Quotations: draft -> sent / accepted / declined -> invoiced. Nothing else changes once sent.
  IF NEW.type = 'quotation' THEN
    IF OLD.status = 'draft' THEN
      PERFORM check_document_complete(NEW);
    ELSIF (to_jsonb(NEW) - 'status') <> (to_jsonb(OLD) - 'status') THEN
      RAISE EXCEPTION 'A sent quotation cannot be changed. Create a new one instead.';
    END IF;
    IF (OLD.status, NEW.status) IN (('draft','sent'), ('draft','accepted'), ('draft','declined'), ('sent','accepted'),
                                    ('sent','declined'), ('accepted','invoiced'), ('sent','invoiced'), ('declined','accepted')) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'This quotation cannot move from % to %.', OLD.status, NEW.status;
  END IF;

  RAISE EXCEPTION 'Issued documents are never changed. Use a credit note to correct one.';
END $$;

-- Attachments: kept on the record, and removable once the record has been edited (the owner's call), as before for a replaced one.
CREATE OR REPLACE FUNCTION before_attachment_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE a attachments%ROWTYPE; draft boolean; u portal_uploads%ROWTYPE;
BEGIN
  a := CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  IF a.portal_upload_id IS NOT NULL THEN SELECT * INTO u FROM portal_uploads WHERE id = a.portal_upload_id; END IF;
  draft := coalesce(CASE WHEN a.booking_id IS NOT NULL THEN false END,
                    (SELECT status = 'draft'
                            OR (status = 'voided' AND EXISTS (SELECT 1 FROM documents n WHERE n.replaces_document_id = documents.id))
                            OR (type IN ('expense', 'bill') AND EXISTS (SELECT 1 FROM document_versions v WHERE v.document_id = documents.id))
                       FROM documents WHERE id = a.document_id),
                    (SELECT status = 'draft' FROM stock_notes WHERE id = a.stock_note_id),
                    CASE WHEN a.employee_document_id IS NOT NULL THEN true END,
                    CASE WHEN u.id IS NOT NULL THEN u.status = 'new' OR u.from_firm END);
  IF TG_OP = 'DELETE' THEN
    IF NOT draft THEN RAISE EXCEPTION 'Attachments of an issued document are kept. They can be added to, not removed.'; END IF;
    DELETE FROM attachment_files WHERE attachment_id = OLD.id;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' THEN RAISE EXCEPTION 'An attachment is never changed. Add a new one instead.'; END IF;
  IF app_user_id() IS NOT NULL THEN NEW.uploaded_by := app_user_id(); END IF;
  NEW.uploaded_at := now();
  IF (NEW.document_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM documents WHERE id = NEW.document_id AND company_id = NEW.company_id))
     OR (NEW.stock_note_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM stock_notes WHERE id = NEW.stock_note_id AND company_id = NEW.company_id))
     OR (NEW.employee_document_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM employee_documents WHERE id = NEW.employee_document_id AND company_id = NEW.company_id))
     OR (NEW.booking_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM bookings WHERE id = NEW.booking_id AND company_id = NEW.company_id))
     OR (NEW.portal_upload_id IS NOT NULL AND u.company_id IS DISTINCT FROM NEW.company_id) THEN
    RAISE EXCEPTION 'That belongs to a different company.';
  END IF;
  IF NEW.booking_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM bookings WHERE id = NEW.booking_id AND contract_type = 'long_term') THEN
    RAISE EXCEPTION 'Only a long-term rental takes the registered contract. Never attach a copy of an ID or passport.';
  END IF;
  IF NEW.portal_upload_id IS NOT NULL THEN
    IF u.uploaded_by <> NEW.uploaded_by THEN RAISE EXCEPTION 'Only the person who sent these documents adds files to them.'; END IF;
    IF u.status = 'processed' AND NOT u.from_firm THEN RAISE EXCEPTION 'Your accountant has dealt with these documents. Send new ones instead.'; END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION begin_document_edit(p_id uuid, p_reversal uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE d documents%ROWTYPE; n int;
BEGIN
  SELECT * INTO d FROM documents WHERE id = p_id FOR UPDATE;
  IF NOT FOUND OR app_user_id() IS NULL OR NOT app_has_role(d.company_id, posting_roles()) THEN
    RAISE EXCEPTION 'Not found.';
  END IF;
  IF d.type NOT IN ('expense', 'bill') OR d.status <> 'issued' THEN
    RAISE EXCEPTION 'Only a recorded expense or supplier bill is edited this way.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM journal_entries r WHERE r.id = p_reversal AND r.company_id = d.company_id AND r.reverses_entry_id = d.journal_entry_id) THEN
    RAISE EXCEPTION 'The original entry must be reversed first.';
  END IF;
  IF d.type = 'bill' AND (
       EXISTS (SELECT 1 FROM payment_allocations a JOIN payments p ON p.id = a.payment_id WHERE a.document_id = d.id AND p.voided_at IS NULL)
       OR EXISTS (SELECT 1 FROM documents x WHERE x.original_id = d.id AND x.status = 'issued')) THEN
    RAISE EXCEPTION 'A bill with payments or credit notes cannot be edited. Void the payments and credits first.';
  END IF;
  IF EXISTS (SELECT 1 FROM prepaid_schedule WHERE document_id = d.id) THEN
    RAISE EXCEPTION 'This cost is spread over months. Void it and record it again to change it.';
  END IF;
  SELECT count(*) + 1 INTO n FROM document_versions WHERE document_id = d.id;
  INSERT INTO document_versions (company_id, document_id, version_no, number, journal_entry_id, reversal_entry_id, snapshot, edited_by)
  VALUES (d.company_id, d.id, n, d.number, d.journal_entry_id, p_reversal,
          jsonb_build_object('document', to_jsonb(d),
                             'lines', (SELECT coalesce(jsonb_agg(to_jsonb(l) ORDER BY l.line_no), '[]'::jsonb) FROM document_lines l WHERE l.document_id = d.id)),
          app_user_id());
  PERFORM set_config('app.editing_document', d.id::text, true);
  UPDATE documents SET status = 'draft', number = NULL, journal_entry_id = NULL, issued_at = NULL, issued_by = NULL WHERE id = d.id;
  RETURN d.number;
END $$;
REVOKE ALL ON FUNCTION begin_document_edit(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION begin_document_edit(uuid, uuid) TO nusuh_app;

