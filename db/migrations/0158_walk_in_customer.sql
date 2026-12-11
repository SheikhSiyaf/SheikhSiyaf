-- The built-in B2C ("walk-in") customer. A retail sale to a person who has no VAT number is a simplified (B2C) invoice: it is issued WITH VAT and needs no
-- customer VAT number or national address. Until now a company had to create such a contact by hand. Now every company can get one on demand (found again,
-- never duplicated): one per company, a customer only, and it can never carry a VAT number, because a number would turn its invoice into a standard (B2B) one
-- that ZATCA clears and that needs the buyer's national address.
ALTER TABLE contacts ADD COLUMN is_walk_in boolean NOT NULL DEFAULT false;
ALTER TABLE contacts ADD CONSTRAINT contacts_walk_in_shape CHECK (NOT is_walk_in OR (is_customer AND NOT is_supplier AND NOT is_employee AND vat_number IS NULL));
CREATE UNIQUE INDEX contacts_one_walk_in ON contacts (company_id) WHERE is_walk_in;
