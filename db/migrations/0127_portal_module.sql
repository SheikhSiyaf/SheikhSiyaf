-- 0127 The customer portal is an extra module a company can buy, like the others (owner's decision, 2026-12-07).
-- The company's module list may now include 'Portal'. Every company that exists today is given it, so nobody loses a page they use now;
-- from here on a company has the Portal menu only when it bought it (or the platform owner switched it on).
ALTER TABLE companies DROP CONSTRAINT companies_modules_check;
ALTER TABLE companies ADD CONSTRAINT companies_modules_check
  CHECK (modules <@ ARRAY['Inventory', 'Restaurant', 'Assets', 'Projects', 'HRM', 'CRM', 'Rentals', 'Rooms', 'Manpower', 'Portal']);
UPDATE companies SET modules = array_append(modules, 'Portal') WHERE NOT ('Portal' = ANY (modules));
