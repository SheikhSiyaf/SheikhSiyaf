-- 0137 Manpower rental is an industry of its own.
-- A company in the business of supplying workers to other companies starts with the Manpower module (contracts, assignments, timesheets,
-- charges, advances) together with Human resources, CRM and Assets. Nothing existing changes: only the list of industries a company may have grows.

ALTER TABLE companies DROP CONSTRAINT companies_industry_check;
ALTER TABLE companies ADD CONSTRAINT companies_industry_check
  CHECK (industry IN ('trading', 'retail', 'restaurant', 'hospitality', 'services', 'construction', 'manpower', 'manufacturing', 'other'));
