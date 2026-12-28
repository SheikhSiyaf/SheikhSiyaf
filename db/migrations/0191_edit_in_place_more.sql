-- 0191 Edit in place, part 2: sent quotations, sent purchase orders and recorded supplier credits.
-- The owner's call (2026-12-28): every document except an invoice, credit note or debit note (the ZATCA ones) can be edited, keeping its number, without
-- being voided or reversed by hand. 0186 did this for expenses and supplier bills; this adds three more kinds.
--   * A quotation or purchase order posts nothing, so editing one moves nothing in the books. begin_unposted_edit() stores the version being replaced in
--     document_versions (read-only history, audit-logged) and sets this transaction's flag; the number and status are kept, and finish_unposted_edit()
--     checks the lines against the totals and lowers the flag. A quotation already turned into an invoice, or an order already turned into a bill or
--     cancelled, cannot be edited: another document stands on it.
--   * A supplier credit is edited exactly like a bill (0186): its entry is reversed and the corrected one posted, with the same number, in one transaction.
--     It is refused while a refund is allocated to it.
-- Invoices, credit notes and debit notes are not touched: they keep the rule that an issued document is never changed.

ALTER TABLE document_versions ALTER COLUMN journal_entry_id DROP NOT NULL;
ALTER TABLE document_versions ALTER COLUMN reversal_entry_id DROP NOT NULL;
ALTER TABLE document_versions ADD CONSTRAINT document_versions_entries_together CHECK ((journal_entry_id IS NULL) = (reversal_entry_id IS NULL));

CREATE OR REPLACE FUNCTION before_document_update() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE credited numeric; orig documents%ROWTYPE; e journal_entries%ROWTYPE; who uuid := app_user_id();
BEGIN
  IF NEW.company_id <> OLD.company_id OR NEW.type <> OLD.type OR NEW.created_by <> OLD.created_by THEN
    RAISE EXCEPTION 'Posted records cannot be changed or deleted. Post a reversal instead.';
  END IF;

  -- Editing a sent quotation or purchase order in place (0191). Nothing is posted for either, so nothing moves in the books: begin_unposted_edit()
  -- stores the version being replaced and sets this transaction's flag; only the details below may then change, and the number and status stay.
  IF NEW.type IN ('quotation', 'purchase_order') AND OLD.status = NEW.status AND OLD.status <> 'draft'
     AND current_setting('app.editing_document', true) = OLD.id::text THEN
    IF (to_jsonb(NEW) - ARRAY['contact_id','issue_date','due_date','reference','notes','net_total','vat_total','gross_total','payee','paid_from_account_id',
          'currency','fx_rate','fx_net_total','fx_vat_total','fx_gross_total','supply_date','supply_from','supply_to','discount_pct','discount_amount'])
       <> (to_jsonb(OLD) - ARRAY['contact_id','issue_date','due_date','reference','notes','net_total','vat_total','gross_total','payee','paid_from_account_id',
          'currency','fx_rate','fx_net_total','fx_vat_total','fx_gross_total','supply_date','supply_from','supply_to','discount_pct','discount_amount']) THEN
      RAISE EXCEPTION 'Only the details of a quotation or order are changed when it is edited.';
    END IF;
    IF NEW.contact_id IS DISTINCT FROM OLD.contact_id AND NOT EXISTS (
         SELECT 1 FROM contacts c WHERE c.id = NEW.contact_id AND c.company_id = NEW.company_id AND contact_fits(NEW.type, c)) THEN
      RAISE EXCEPTION 'Choose a customer or supplier of this company.';
    END IF;
    RETURN NEW;
  END IF;

  -- Editing a recorded expense or bill in place (0186). begin_document_edit() sets this transaction's flag and reopens the document as a
  -- draft (its number and its entry are kept in document_versions); the edit then saves and records it again, with the same number, in the
  -- same transaction. Nothing else may move an issued document back to a draft.
  IF OLD.status = 'issued' AND NEW.status = 'draft' THEN
    IF NEW.type IN ('expense', 'bill', 'supplier_credit') AND current_setting('app.editing_document', true) = OLD.id::text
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

CREATE OR REPLACE FUNCTION begin_document_edit(p_id uuid, p_reversal uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE d documents%ROWTYPE; n int;
BEGIN
  SELECT * INTO d FROM documents WHERE id = p_id FOR UPDATE;
  IF NOT FOUND OR app_user_id() IS NULL OR NOT app_has_role(d.company_id, posting_roles()) THEN
    RAISE EXCEPTION 'Not found.';
  END IF;
  IF d.type NOT IN ('expense', 'bill', 'supplier_credit') OR d.status <> 'issued' THEN
    RAISE EXCEPTION 'Only a recorded expense, supplier bill or supplier credit is edited this way.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM journal_entries r WHERE r.id = p_reversal AND r.company_id = d.company_id AND r.reverses_entry_id = d.journal_entry_id) THEN
    RAISE EXCEPTION 'The original entry must be reversed first.';
  END IF;
  IF d.type IN ('bill', 'supplier_credit') AND EXISTS (
       SELECT 1 FROM payment_allocations a JOIN payments p ON p.id = a.payment_id WHERE a.document_id = d.id AND p.voided_at IS NULL) THEN
    RAISE EXCEPTION 'A record with payments cannot be edited. Void the payments first.';
  END IF;
  IF d.type = 'bill' AND EXISTS (SELECT 1 FROM documents x WHERE x.original_id = d.id AND x.status = 'issued') THEN
    RAISE EXCEPTION 'A bill with credit notes cannot be edited. Void the credits first.';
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

CREATE OR REPLACE FUNCTION before_document_line_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE d documents%ROWTYPE; a accounts%ROWTYPE; rate numeric;
BEGIN
  SELECT * INTO d FROM documents WHERE id = CASE WHEN TG_OP = 'DELETE' THEN OLD.document_id ELSE NEW.document_id END;
  IF d.id IS NULL THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  IF d.status <> 'draft' AND NOT (d.type IN ('quotation', 'purchase_order') AND current_setting('app.editing_document', true) IS NOT DISTINCT FROM d.id::text) THEN
    RAISE EXCEPTION 'Issued documents are never changed. Use a credit note to correct one.';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  -- A document written in another currency carries the written price on every line, and one in the company's own
  -- currency carries none: there is no half-converted document (0058).
  IF (d.currency IS NULL) <> (NEW.fx_unit_price IS NULL) THEN
    IF d.currency IS NULL THEN
      RAISE EXCEPTION 'This document is in the company''s own currency, so its lines carry no other currency.';
    END IF;
    RAISE EXCEPTION 'This document is written in %, so every line needs its price in %.', d.currency, d.currency;
  END IF;
  SELECT * INTO a FROM accounts WHERE id = NEW.account_id;
  IF a.company_id IS DISTINCT FROM d.company_id THEN
    RAISE EXCEPTION 'This account belongs to a different company.';
  END IF;
  -- An opening document carries no revenue and no cost: the whole amount sits against 3000 Opening balances (0056).
  IF d.is_opening THEN
    IF a.code <> '3000' THEN
      RAISE EXCEPTION 'An opening invoice or bill is posted to 3000 Opening balances only.';
    END IF;
    IF NEW.vat_code <> 'out_of_scope' OR NEW.vat_rate <> 0 OR NEW.vat_amount <> 0 THEN
      RAISE EXCEPTION 'An opening invoice or bill carries no VAT: it was declared in the previous system.';
    END IF;
    RETURN NEW;
  END IF;
  -- An invoice line may also go to 2160 Customer advances: only an advance invoice is issued with it (0046).
  -- So may a credit note of an advance invoice: an unused advance is refunded by crediting it (0047).
  IF doc_side(d.type) = 'sales' AND a.type <> 'income' AND NOT (a.code = '2160' AND (d.type = 'invoice'
       OR (d.type = 'credit_note' AND EXISTS (SELECT 1 FROM documents o WHERE o.id = d.original_id AND o.is_advance)))) THEN
    RAISE EXCEPTION 'Sales lines use an income account.';
  ELSIF doc_side(d.type) = 'purchases' AND a.type NOT IN ('expense', 'asset') AND a.code <> '2050' THEN
    RAISE EXCEPTION 'Purchase lines use an expense or asset account.';
  END IF;
  IF NEW.cost_centre_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM cost_centres WHERE id = NEW.cost_centre_id AND company_id = d.company_id) THEN
    RAISE EXCEPTION 'This cost centre belongs to a different company.';
  END IF;
  SELECT vat_rate INTO rate FROM companies WHERE id = d.company_id;
  IF NEW.vat_code = 'standard' AND NEW.vat_rate <> rate THEN
    RAISE EXCEPTION 'Standard-rated lines use the company VAT rate (%).', rate;
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION begin_unposted_edit(p_id uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE d documents%ROWTYPE; n int;
BEGIN
  SELECT * INTO d FROM documents WHERE id = p_id FOR UPDATE;
  IF NOT FOUND OR app_user_id() IS NULL OR NOT app_has_role(d.company_id, posting_roles()) THEN
    RAISE EXCEPTION 'Not found.';
  END IF;
  IF d.type = 'quotation' AND d.status = 'invoiced' THEN
    RAISE EXCEPTION 'This quotation has been turned into an invoice, so it is no longer changed.';
  END IF;
  IF d.type = 'purchase_order' AND d.status IN ('billed', 'cancelled') THEN
    RAISE EXCEPTION 'This purchase order has been billed or cancelled, so it is no longer changed.';
  END IF;
  IF NOT ((d.type = 'quotation' AND d.status IN ('sent', 'accepted', 'declined')) OR (d.type = 'purchase_order' AND d.status IN ('sent', 'received'))) THEN
    RAISE EXCEPTION 'Only a sent quotation or purchase order is edited this way.';
  END IF;
  SELECT count(*) + 1 INTO n FROM document_versions WHERE document_id = d.id;
  INSERT INTO document_versions (company_id, document_id, version_no, number, journal_entry_id, reversal_entry_id, snapshot, edited_by)
  VALUES (d.company_id, d.id, n, d.number, NULL, NULL,
          jsonb_build_object('document', to_jsonb(d),
                             'lines', (SELECT coalesce(jsonb_agg(to_jsonb(l) ORDER BY l.line_no), '[]'::jsonb) FROM document_lines l WHERE l.document_id = d.id)),
          app_user_id());
  PERFORM set_config('app.editing_document', d.id::text, true);
  RETURN d.number;
END $$;
REVOKE ALL ON FUNCTION begin_unposted_edit(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION begin_unposted_edit(uuid) TO nusuh_app;

CREATE FUNCTION finish_unposted_edit(p_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE d documents%ROWTYPE;
BEGIN
  IF current_setting('app.editing_document', true) IS DISTINCT FROM p_id::text THEN RAISE EXCEPTION 'Not found.'; END IF;
  SELECT * INTO d FROM documents WHERE id = p_id;
  PERFORM check_document_complete(d);
  PERFORM set_config('app.editing_document', '', true);
END $$;
REVOKE ALL ON FUNCTION finish_unposted_edit(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION finish_unposted_edit(uuid) TO nusuh_app;
