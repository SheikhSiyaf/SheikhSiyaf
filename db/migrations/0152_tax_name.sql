-- 0152 Multi-country, step M2: the company's own name for its sales tax (VAT, GST, sales tax ...). A label only: no rate, ledger or report logic changes.
-- Every existing company stays 'VAT'. A Saudi company is always 'VAT' (enforced in code, not here, so a platform owner can still correct a row).
ALTER TABLE companies ADD COLUMN tax_name text NOT NULL DEFAULT 'VAT' CHECK (btrim(tax_name) <> '' AND length(tax_name) <= 30);
