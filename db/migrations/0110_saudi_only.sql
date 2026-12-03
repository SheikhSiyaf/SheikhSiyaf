-- 0110 Saudi Arabia only. UAE and Oman are removed from the product (the owner's decision, 2026-12-02: there are no UAE or Oman companies).
-- The database now refuses any company outside Saudi Arabia, any new sign-up outside Saudi Arabia, and any e-invoice that is not ZATCA.
-- Nothing is deleted. If a UAE or Oman company, or a UAE e-invoice, does exist, this migration stops with a plain message instead of changing it.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM companies WHERE country <> 'SA') THEN
    RAISE EXCEPTION 'A company outside Saudi Arabia exists. Move or remove it before this change (0110).';
  END IF;
  IF EXISTS (SELECT 1 FROM einvoices WHERE scheme <> 'zatca') THEN
    RAISE EXCEPTION 'A UAE e-invoice exists. Move or remove it before this change (0110).';
  END IF;
END $$;

ALTER TABLE companies DROP CONSTRAINT companies_country_check;
ALTER TABLE companies ADD CONSTRAINT companies_country_check CHECK (country = 'SA');
ALTER TABLE companies DROP CONSTRAINT currency_matches_country;
ALTER TABLE companies ADD CONSTRAINT currency_matches_country CHECK (country = 'SA' AND currency = 'SAR');
ALTER TABLE companies DROP CONSTRAINT ae_trn_format;                 -- the UAE TRN rule: no company can be a UAE company now
ALTER TABLE contacts DROP CONSTRAINT contact_ae_trn;                 -- a customer abroad keeps whatever tax number it has; we do not police it

-- Sign-ups: old rows stay as they are (NOT VALID); every new one must be Saudi.
ALTER TABLE signup_requests DROP CONSTRAINT signup_requests_country_check;
ALTER TABLE signup_requests ADD CONSTRAINT signup_requests_country_check CHECK (country = 'SA') NOT VALID;

ALTER TABLE einvoices DROP CONSTRAINT einvoices_scheme_check;
ALTER TABLE einvoices ADD CONSTRAINT einvoices_scheme_check CHECK (scheme = 'zatca');
