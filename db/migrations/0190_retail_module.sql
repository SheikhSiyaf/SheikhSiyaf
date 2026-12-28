-- 0190 Retail: the optional module of its own, apart from Inventory.
--
-- Until now the retail counter (the till: a scan or a tap, cash or card, the simplified tax invoice and the receipt) lived inside Inventory, the warehouse's module, and the
-- "Retail shop" type only switched Inventory on. Retail is now a module of its own: its own switch on the company, its own access setting on each job title, its own menu
-- section. Inventory keeps the warehouse (items, goods received and delivered, gate pass, transfers, counts, stock value).
--
-- Retail sells goods out of stock, so a company with Retail must also have Inventory (the database refuses one without it), the same rule Production has.
-- Retail is NOT billed yet (it is not in the billing and buying lists): the platform owner switches it on for a company, and a shop that already used the counter keeps it
-- at no new charge. Pricing it is the owner's decision, made later in billing_modules_raw / billing_usage and the buy panel.
--
-- Nothing posts to the ledger here and no existing table changes shape. Live shops keep their counter: a company of the "retail" type, and any company where someone
-- already works on a counter title (counter mode with Inventory and Sales), gets the Retail module, and those titles get Retail access.
-- A title an Administrator already edited keeps its choices (only titles that lack a Retail setting get one).

-- ---------------------------------------------------------------------------
-- The module: the checks.
-- ---------------------------------------------------------------------------
ALTER TABLE companies DROP CONSTRAINT companies_modules_check;
ALTER TABLE companies ADD CONSTRAINT companies_modules_check
  CHECK (modules <@ ARRAY['Inventory', 'Restaurant', 'Assets', 'Projects', 'HRM', 'CRM', 'Rentals', 'Rooms', 'Manpower', 'Logistics', 'Production', 'Retail', 'Portal']);
ALTER TABLE companies ADD CONSTRAINT companies_retail_needs_inventory
  CHECK (NOT ('Retail' = ANY (modules)) OR 'Inventory' = ANY (modules));

ALTER TABLE client_roles DROP CONSTRAINT client_roles_requires_module_check;
ALTER TABLE client_roles ADD CONSTRAINT client_roles_requires_module_check
  CHECK (requires_module IS NULL OR requires_module IN ('Inventory', 'Restaurant', 'Rooms', 'Assets', 'Rentals', 'Projects', 'HRM', 'CRM', 'Manpower', 'Logistics', 'Production', 'Retail', 'Portal'));

-- ---------------------------------------------------------------------------
-- The functions that spell out the modules: the access keys a job title may set, the standard titles, and the trial's module switch.
-- ---------------------------------------------------------------------------
DO $$
DECLARE def text; fixed text;
BEGIN
  -- the keys a job title may set
  def := pg_get_functiondef('before_client_role_change()'::regprocedure);
  fixed := replace(def, '''Logistics'', ''Production'', ''Journal''', '''Logistics'', ''Production'', ''Retail'', ''Journal''');
  IF fixed = def THEN RAISE EXCEPTION 'Retail: the job title key list was not found where expected'; END IF;
  EXECUTE fixed;

  -- the trial's own module switch (the industry's starting modules include Retail for a shop)
  def := pg_get_functiondef('setup_apply_modules(uuid, text[])'::regprocedure);
  fixed := replace(def, '''Logistics'', ''Production'']', '''Logistics'', ''Production'', ''Retail'']');
  IF fixed = def THEN RAISE EXCEPTION 'Retail: the trial module list was not found where expected'; END IF;
  EXECUTE fixed;

  -- the standard job titles: every title lists the new key; Finance looks at Retail; the Retail storekeeper keeps the counter AND the warehouse desk and now needs the Retail
  -- module; a new Retail cashier title works the counter only (no warehouse desk, no purchases, no reports).
  def := pg_get_functiondef('add_default_client_roles(uuid)'::regprocedure);
  fixed := replace(def, '''Logistics'', ''Production'', ''Journal''', '''Logistics'', ''Production'', ''Retail'', ''Journal''');
  IF fixed = def THEN RAISE EXCEPTION 'Retail: the standard job titles key list was not found where expected'; END IF;
  def := fixed;
  fixed := replace(def, '"Manpower":"view","Logistics":"view","Production":"view"}', '"Manpower":"view","Logistics":"view","Production":"view","Retail":"view"}');
  IF fixed = def THEN RAISE EXCEPTION 'Retail: the Finance title was not found where expected'; END IF;
  def := fixed;
  fixed := replace(def, $q$'{"Inventory":"edit","Sales":"edit"}'::jsonb, false, NULL, false, '{}'::jsonb, 'Inventory', 12)$q$,
                        $q$'{"Inventory":"edit","Retail":"edit","Sales":"edit"}'::jsonb, false, NULL, false, '{}'::jsonb, 'Retail', 12),
    ('Retail cashier', 'كاشير التجزئة', 'The till of a shop: scans or taps items, takes cash or card, prints the receipt. Sees no warehouse, purchases, accounts or reports', 'none',
      '{"Retail":"edit","Sales":"edit"}'::jsonb, false, NULL, false, '{}'::jsonb, 'Retail', 13)$q$);
  IF fixed = def THEN RAISE EXCEPTION 'Retail: the Retail storekeeper title was not found where expected'; END IF;
  def := fixed;
  fixed := replace(def, $q$(v.name IN ('Storekeeper', 'Retail storekeeper'))$q$, $q$(v.name IN ('Storekeeper', 'Retail storekeeper', 'Retail cashier'))$q$);
  IF fixed = def THEN RAISE EXCEPTION 'Retail: the counter mode of the standard titles was not found where expected'; END IF;
  EXECUTE fixed;
END $$;

-- ---------------------------------------------------------------------------
-- Existing job titles. A title that has no Retail setting gets one:
--   * the standard titles that see or enter everything follow what they already do (the accountant edits, management, the Owner and Finance look);
--   * a counter-mode title that already sold at the counter (Inventory and Sales both on edit) keeps its counter: Retail on edit;
--   * the standard Retail storekeeper now needs the Retail module.
-- ---------------------------------------------------------------------------
UPDATE client_roles SET permissions = permissions || jsonb_build_object('Retail', CASE WHEN name = 'Client accountant' THEN 'edit' ELSE 'view' END)
WHERE name IN ('Client accountant', 'Client management', 'Owner', 'Finance') AND NOT permissions ? 'Retail';

UPDATE client_roles SET permissions = permissions || '{"Retail":"edit"}'::jsonb
WHERE pos_mode AND permissions ->> 'Inventory' = 'edit' AND permissions ->> 'Sales' = 'edit' AND NOT permissions ? 'Retail';

UPDATE client_roles SET requires_module = 'Retail' WHERE name = 'Retail storekeeper' AND requires_module = 'Inventory';

-- the Retail cashier title for firms that already have the standard titles (a firm that deleted another title does not get it back)
INSERT INTO client_roles (firm_id, name, name_ar, description, permissions, can_approve, default_for, can_manage_users, limits, requires_module, pos_mode)
SELECT f.id, 'Retail cashier', 'كاشير التجزئة', 'The till of a shop: scans or taps items, takes cash or card, prints the receipt. Sees no warehouse, purchases, accounts or reports',
       (SELECT jsonb_object_agg(k, CASE WHEN k IN ('Retail', 'Sales') THEN 'edit' ELSE 'none' END)
        FROM unnest(ARRAY['Sales', 'Purchases', 'Expenses', 'Bank', 'Inventory', 'Restaurant', 'Assets', 'Rentals', 'Rooms', 'Projects',
                          'HRM', 'CRM', 'Manpower', 'Logistics', 'Production', 'Retail', 'Journal', 'Ledger', 'Ownership', 'OwnerReports', 'Reports']) k),
       false, NULL, false, '{}'::jsonb, 'Retail', true
FROM firms f
WHERE EXISTS (SELECT 1 FROM client_roles r WHERE r.firm_id = f.id AND lower(r.name) = 'operations')
  AND NOT EXISTS (SELECT 1 FROM client_roles r WHERE r.firm_id = f.id AND lower(r.name) = 'retail cashier');

-- ---------------------------------------------------------------------------
-- Existing companies: a shop of the "retail" type, and any company where a person already works on a counter title, gets the Retail module (they must have Inventory).
-- ---------------------------------------------------------------------------
UPDATE companies c SET modules = ARRAY(SELECT DISTINCT m FROM unnest(c.modules || ARRAY['Retail']) m ORDER BY m)
WHERE 'Inventory' = ANY (c.modules) AND NOT ('Retail' = ANY (c.modules))
  AND (c.industry = 'retail'
       OR EXISTS (SELECT 1 FROM memberships m JOIN client_roles r ON r.id = m.client_role_id
                  WHERE m.company_id = c.id AND r.pos_mode AND r.permissions ->> 'Inventory' = 'edit' AND r.permissions ->> 'Sales' = 'edit'));
