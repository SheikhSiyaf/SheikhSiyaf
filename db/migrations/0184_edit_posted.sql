-- 0184: Edit a posted record (phase 1: journal entries, expenses, supplier bills, bank bookings).
--   * Posted records are still never changed. "Edit" reverses the original and posts the corrected one in the same step.
--     These columns only link the two so both screens can say "replaced by" / "replaces", and the audit log shows the whole story.
--   * A supplier bill can now be voided (replaced), like an expense, but only while it has no live payment and no issued credit or debit note
--     (the database refuses otherwise).
--   * A statement line booked from the Bank screen remembers the entry that booking posted, so it can be re-booked.

-- The entry that replaces an earlier one: the earlier one must already be reversed, in the same company.
ALTER TABLE journal_entries ADD COLUMN replaces_entry_id uuid UNIQUE REFERENCES journal_entries(id);
CREATE FUNCTION check_entry_replaces() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE o journal_entries%ROWTYPE;
BEGIN
  IF NEW.replaces_entry_id IS NULL THEN RETURN NEW; END IF;
  SELECT * INTO o FROM journal_entries WHERE id = NEW.replaces_entry_id;
  IF o.id IS NULL OR o.company_id <> NEW.company_id OR o.reverses_entry_id IS NOT NULL
     OR NOT EXISTS (SELECT 1 FROM journal_entries r WHERE r.reverses_entry_id = o.id) THEN
    RAISE EXCEPTION 'An entry can only replace an earlier entry of the same company that has been reversed.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER entries_check_replaces BEFORE INSERT ON journal_entries FOR EACH ROW EXECUTE FUNCTION check_entry_replaces();

-- The document that replaces an earlier one: the earlier one must be voided, of the same company and type.
ALTER TABLE documents ADD COLUMN replaces_document_id uuid UNIQUE REFERENCES documents(id);
CREATE FUNCTION check_document_replaces() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE o documents%ROWTYPE;
BEGIN
  IF NEW.replaces_document_id IS NULL THEN RETURN NEW; END IF;
  SELECT * INTO o FROM documents WHERE id = NEW.replaces_document_id;
  IF o.id IS NULL OR o.company_id <> NEW.company_id OR o.type <> NEW.type OR o.status <> 'voided' THEN
    RAISE EXCEPTION 'A document can only replace an earlier voided document of the same company and kind.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER documents_check_replaces BEFORE INSERT OR UPDATE OF replaces_document_id ON documents FOR EACH ROW EXECUTE FUNCTION check_document_replaces();

-- A supplier bill can be voided (replaced) as well as an expense.
ALTER TABLE documents DROP CONSTRAINT doc_status_by_type;
ALTER TABLE documents ADD CONSTRAINT doc_status_by_type CHECK (
  (type = 'quotation' AND status IN ('draft', 'sent', 'accepted', 'declined', 'invoiced')) OR
  (type = 'purchase_order' AND status IN ('draft', 'sent', 'received', 'billed', 'cancelled')) OR
  (type IN ('expense', 'bill') AND status IN ('draft', 'issued', 'voided')) OR
  (type = 'claim' AND status IN ('draft', 'submitted', 'issued', 'rejected')) OR
  (type NOT IN ('quotation', 'purchase_order', 'expense', 'bill', 'claim') AND status IN ('draft', 'issued')));

-- The document rules (0034) with one change: a bill is voided like an expense, and the database refuses it while the bill has a live payment or an issued credit/debit note.
CREATE OR REPLACE FUNCTION before_document_update() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE credited numeric; orig documents%ROWTYPE; e journal_entries%ROWTYPE; who uuid := app_user_id();
BEGIN
  IF NEW.company_id <> OLD.company_id OR NEW.type <> OLD.type OR NEW.created_by <> OLD.created_by THEN
    RAISE EXCEPTION 'Posted records cannot be changed or deleted. Post a reversal instead.';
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

-- A statement line booked from the Bank screen remembers the entry the booking posted.
ALTER TABLE bank_statement_lines ADD COLUMN booked_entry_id uuid REFERENCES journal_entries(id);
CREATE OR REPLACE FUNCTION before_statement_line_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE jl journal_lines%ROWTYPE; je journal_entries%ROWTYPE; ledger uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status = 'matched' THEN
      RAISE EXCEPTION 'A matched statement line cannot be removed. Unmatch it first.';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NOT EXISTS (SELECT 1 FROM bank_imports WHERE id = NEW.import_id AND company_id = NEW.company_id AND bank_account_id = NEW.bank_account_id) THEN
      RAISE EXCEPTION 'Statement lines belong to an import of the same bank account.';
    END IF;
    IF NEW.status <> 'open' THEN RAISE EXCEPTION 'Imported lines start unmatched.'; END IF;
    NEW.created_at := now();
    RETURN NEW;
  END IF;
  -- UPDATE: the bank's record never changes; only the match does.
  IF (to_jsonb(NEW) - 'status' - 'journal_line_id' - 'matched_by' - 'matched_at' - 'booked_entry_id')
     <> (to_jsonb(OLD) - 'status' - 'journal_line_id' - 'matched_by' - 'matched_at' - 'booked_entry_id') THEN
    RAISE EXCEPTION 'Imported statement lines are never changed.';
  END IF;
  IF NEW.status = 'matched' AND NEW.journal_line_id IS DISTINCT FROM OLD.journal_line_id THEN
    SELECT account_id INTO ledger FROM bank_accounts WHERE id = NEW.bank_account_id;
    SELECT * INTO jl FROM journal_lines WHERE id = NEW.journal_line_id;
    SELECT * INTO je FROM journal_entries WHERE id = jl.entry_id;
    IF jl.account_id IS DISTINCT FROM ledger OR je.company_id <> NEW.company_id THEN
      RAISE EXCEPTION 'A statement line can only be matched to an entry on the same bank account.';
    END IF;
    IF (NEW.amount > 0 AND jl.debit <> NEW.amount) OR (NEW.amount < 0 AND jl.credit <> -NEW.amount) THEN
      RAISE EXCEPTION 'The amount in the books (%) is not the amount on the statement (%).',
        CASE WHEN jl.debit > 0 THEN jl.debit ELSE -jl.credit END, NEW.amount;
    END IF;
  END IF;
  IF NEW.status = 'matched' THEN
    NEW.matched_by := coalesce(app_user_id(), NEW.matched_by); NEW.matched_at := coalesce(NEW.matched_at, now());
  ELSE
    NEW.journal_line_id := NULL; NEW.matched_by := NULL; NEW.matched_at := NULL; NEW.booked_entry_id := NULL;
  END IF;
  RETURN NEW;
END $$;

-- Lines booked before this: the entry made from the line (a plain booking), or the expense made from it (same payee text and day, paid from this bank).
UPDATE bank_statement_lines l SET booked_entry_id = e.id
  FROM journal_lines jl JOIN journal_entries e ON e.id = jl.entry_id
 WHERE l.status = 'matched' AND jl.id = l.journal_line_id AND e.source_type = 'bank' AND e.source_id = l.id;
UPDATE bank_statement_lines l SET booked_entry_id = e.id
  FROM journal_lines jl JOIN journal_entries e ON e.id = jl.entry_id
  JOIN documents d ON d.id = e.source_id AND d.type = 'expense' AND d.journal_entry_id = e.id
 WHERE l.status = 'matched' AND jl.id = l.journal_line_id AND e.source_type = 'expense' AND l.booked_entry_id IS NULL
   AND d.payee = left(l.description, 120) AND d.issue_date = l.txn_date;
