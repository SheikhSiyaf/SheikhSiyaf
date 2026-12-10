-- The owner's decision of 2026-12-10: the company stamp is never printed on tax documents (tax and simplified invoices,
-- credit and debit notes). Any switch already on for those types is turned off, and the database now refuses to turn it on.
UPDATE company_document_settings SET print_stamp = false
 WHERE print_stamp AND doc_type IN ('tax_invoice', 'simplified_invoice', 'credit_note', 'debit_note');
ALTER TABLE company_document_settings ADD CONSTRAINT stamp_not_on_tax_documents
  CHECK (NOT print_stamp OR doc_type NOT IN ('tax_invoice', 'simplified_invoice', 'credit_note', 'debit_note'));
