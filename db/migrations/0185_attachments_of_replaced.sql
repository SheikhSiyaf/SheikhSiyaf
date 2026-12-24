-- Attachments of a record that was edited (0184). The attachments of an issued document are kept, and an edit leaves them where they are:
-- the corrected record starts with none. Once an expense or supplier bill has been replaced by its correction, the person may remove
-- the attachments of the replaced one if they want to. Nothing else changes: an attachment of any other issued document is still kept.
-- This is the 0095 version of the function with one added case.

CREATE OR REPLACE FUNCTION before_attachment_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE a attachments%ROWTYPE; draft boolean; u portal_uploads%ROWTYPE;
BEGIN
  a := CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  IF a.portal_upload_id IS NOT NULL THEN SELECT * INTO u FROM portal_uploads WHERE id = a.portal_upload_id; END IF;
  draft := coalesce(CASE WHEN a.booking_id IS NOT NULL THEN false END,
                    (SELECT status = 'draft' OR (status = 'voided' AND EXISTS (SELECT 1 FROM documents n WHERE n.replaces_document_id = documents.id))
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
