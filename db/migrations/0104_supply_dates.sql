-- 0104 Date rules (master prompt, phase 1). A ZATCA document (tax invoice, credit note, debit note) gets its issue date and time from the system at
-- the moment it is issued (set in the application, in the company's local time; nobody types it). The date of the SUPPLY is its own, editable, field,
-- and may be earlier than the issue date; a supply that lasts a period has a start and an end.
ALTER TABLE documents
  ADD COLUMN supply_date date,
  ADD COLUMN supply_from date,
  ADD COLUMN supply_to   date,
  ADD CONSTRAINT documents_supply_period CHECK (supply_from IS NULL OR supply_to IS NULL OR supply_from <= supply_to);
