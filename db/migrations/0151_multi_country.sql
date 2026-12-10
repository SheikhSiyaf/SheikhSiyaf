-- 0151 Multi-country, step M1 (the owner's decision, 2026-12-10, reversing 0110): a company can be in any country, with its own currency and timezone.
-- A Saudi company is exactly as before: the riyal, the Saudi CR and VAT number formats, ZATCA. Nothing is deleted or changed for an existing company.
-- Self sign-up stays Saudi only (signup_requests is untouched), and e-invoicing stays ZATCA only: a company outside Saudi Arabia has no e-invoices.
ALTER TABLE companies DROP CONSTRAINT companies_country_check;
ALTER TABLE companies ADD CONSTRAINT companies_country_check CHECK (country ~ '^[A-Z]{2}$');
ALTER TABLE companies DROP CONSTRAINT currency_matches_country;
ALTER TABLE companies ADD CONSTRAINT currency_matches_country CHECK (currency ~ '^[A-Z]{3}$' AND (country <> 'SA' OR currency = 'SAR'));

-- The company's own timezone: the system date stamped on a tax document is the company's local date, not Riyadh's.
ALTER TABLE companies ADD COLUMN timezone text NOT NULL DEFAULT 'Asia/Riyadh' CHECK (btrim(timezone) <> '' AND length(timezone) <= 64);
