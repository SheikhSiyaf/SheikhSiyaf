-- 0197 Post an imported opening invoice or bill as a real sale or purchase, keeping its number and id.
-- The owner's call (2026-12-30): an invoice that was imported as an opening balance (posted to 3000, no sales, no VAT) but belongs in this year's sales and
-- VAT is changed to a sale. begin_opening_conversion() reopens the issued opening document as a draft inside one transaction (its number and its entry are kept
-- in document_versions, the entry having been reversed first) and turns it into a history document, the same kind a past invoice import makes: it keeps its number
-- and date and is never sent to e-invoicing. The service then writes its line against the chosen sales (or expense) account with the VAT, posts the entry that
-- replaces the reversed one, and issues it again. Only a document with no payment and no credit or debit note can be converted. Nothing else about opening
-- documents or history documents changes: the three guards below only step aside when this transaction's flag names that very document.

-- 1. An issued opening invoice or bill may move back to a draft, but only under this function's flag.
DO $$
DECLARE def text; changed text;
BEGIN
  def := pg_get_functiondef('before_document_update()'::regprocedure);
  changed := replace(def,
    'IF NEW.type IN (''expense'', ''bill'', ''supplier_credit'') AND current_setting(''app.editing_document'', true) = OLD.id::text',
    'IF (NEW.type IN (''expense'', ''bill'', ''supplier_credit'') OR (NEW.type IN (''invoice'', ''bill'') AND OLD.is_opening AND current_setting(''app.converting_opening'', true) = OLD.id::text)) AND current_setting(''app.editing_document'', true) = OLD.id::text');
  IF changed = def THEN RAISE EXCEPTION 'before_document_update() was not what 0197 expected'; END IF;
  EXECUTE changed;
END $$;

-- 2. An opening document stays one, except while it is being converted.
DO $$
DECLARE def text; changed text;
BEGIN
  def := pg_get_functiondef('before_document_opening()'::regprocedure);
  changed := replace(def,
    'IF TG_OP = ''UPDATE'' AND NEW.is_opening IS DISTINCT FROM OLD.is_opening THEN',
    'IF TG_OP = ''UPDATE'' AND NEW.is_opening IS DISTINCT FROM OLD.is_opening AND current_setting(''app.converting_opening'', true) IS DISTINCT FROM OLD.id::text THEN');
  IF changed = def THEN RAISE EXCEPTION 'before_document_opening() was not what 0197 expected'; END IF;
  EXECUTE changed;
END $$;

-- 3. A document becomes history only through the conversion.
DO $$
DECLARE def text; changed text;
BEGIN
  def := pg_get_functiondef('before_document_history()'::regprocedure);
  changed := replace(def,
    'IF TG_OP = ''UPDATE'' AND NEW.is_history IS DISTINCT FROM OLD.is_history THEN',
    'IF TG_OP = ''UPDATE'' AND NEW.is_history IS DISTINCT FROM OLD.is_history AND current_setting(''app.converting_opening'', true) IS DISTINCT FROM OLD.id::text THEN');
  IF changed = def THEN RAISE EXCEPTION 'before_document_history() was not what 0197 expected'; END IF;
  EXECUTE changed;
END $$;

CREATE FUNCTION begin_opening_conversion(p_id uuid, p_reversal uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE d documents%ROWTYPE; n int;
BEGIN
  SELECT * INTO d FROM documents WHERE id = p_id FOR UPDATE;
  IF NOT FOUND OR app_user_id() IS NULL OR NOT app_has_role(d.company_id, posting_roles()) THEN
    RAISE EXCEPTION 'Not found.';
  END IF;
  IF NOT d.is_opening OR d.status <> 'issued' OR d.type NOT IN ('invoice', 'bill') THEN
    RAISE EXCEPTION 'Only an invoice or bill that was brought in as an opening balance is converted this way.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM journal_entries r WHERE r.id = p_reversal AND r.company_id = d.company_id AND r.reverses_entry_id = d.journal_entry_id) THEN
    RAISE EXCEPTION 'The original entry must be reversed first.';
  END IF;
  IF EXISTS (SELECT 1 FROM payment_allocations a JOIN payments p ON p.id = a.payment_id WHERE a.document_id = d.id AND p.voided_at IS NULL) THEN
    RAISE EXCEPTION 'This one has a payment. Void the payment first.';
  END IF;
  IF EXISTS (SELECT 1 FROM documents x WHERE x.original_id = d.id AND x.status = 'issued') THEN
    RAISE EXCEPTION 'This one has a credit or debit note. Void it first.';
  END IF;
  SELECT count(*) + 1 INTO n FROM document_versions WHERE document_id = d.id;
  INSERT INTO document_versions (company_id, document_id, version_no, number, journal_entry_id, reversal_entry_id, snapshot, edited_by)
  VALUES (d.company_id, d.id, n, d.number, d.journal_entry_id, p_reversal,
          jsonb_build_object('document', to_jsonb(d),
                             'lines', (SELECT coalesce(jsonb_agg(to_jsonb(l) ORDER BY l.line_no), '[]'::jsonb) FROM document_lines l WHERE l.document_id = d.id)),
          app_user_id());
  PERFORM set_config('app.editing_document', d.id::text, true);
  PERFORM set_config('app.converting_opening', d.id::text, true);
  UPDATE documents SET status = 'draft', number = NULL, journal_entry_id = NULL, issued_at = NULL, issued_by = NULL WHERE id = d.id;
  UPDATE documents SET is_opening = false, is_history = true WHERE id = d.id;
  RETURN d.number;
END $$;
REVOKE ALL ON FUNCTION begin_opening_conversion(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION begin_opening_conversion(uuid, uuid) TO nusuh_app;
