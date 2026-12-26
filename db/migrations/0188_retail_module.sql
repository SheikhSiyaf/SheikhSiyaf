-- 0188 Retail as its own optional module.
--
-- Until now the shop's till was a tab inside the warehouse counter, shown to anyone with Inventory and Sales, and there was no switch for it: "retail" was only a company type. Retail is now an
-- OPTIONAL MODULE of its own that sells from Inventory's items and stock (owner's decision, 2026-12-26), so it needs Inventory and nothing else: the database refuses a company that has Retail without
-- Inventory, exactly as it does for Production. Its till, the day's sales and the receipt are reached through the Retail module, apart from the warehouse desk. No new tables: a sale is still the goods
-- delivered note, the simplified tax invoice and the payment that the counter already makes (0036), so nothing new posts to the ledger.
--
-- The Retail storekeeper title now works in Retail and Sales only (no Inventory) and is offered only to a company that has Retail. A company that already has a member with that title (it was Inventory
-- and Sales) gets the Retail module switched on, so that person keeps their till; every other company gets it only when the platform owner switches it on.

-- ---------------------------------------------------------------------------
-- The module: the checks, and each function that spells the list of modules out (rewritten from its own current definition).
-- ---------------------------------------------------------------------------
ALTER TABLE companies DROP CONSTRAINT companies_modules_check;
ALTER TABLE companies ADD CONSTRAINT companies_modules_check
  CHECK (modules <@ ARRAY['Inventory', 'Restaurant', 'Assets', 'Projects', 'HRM', 'CRM', 'Rentals', 'Rooms', 'Manpower', 'Logistics', 'Production', 'Retail', 'Portal']);
ALTER TABLE companies ADD CONSTRAINT companies_retail_needs_inventory
  CHECK (NOT ('Retail' = ANY (modules)) OR 'Inventory' = ANY (modules));

ALTER TABLE client_roles DROP CONSTRAINT client_roles_requires_module_check;
ALTER TABLE client_roles ADD CONSTRAINT client_roles_requires_module_check
  CHECK (requires_module IS NULL OR requires_module IN ('Inventory', 'Restaurant', 'Rooms', 'Assets', 'Rentals', 'Projects', 'HRM', 'CRM', 'Manpower', 'Logistics', 'Production', 'Retail', 'Portal'));

DO $$
DECLARE f record; def text; fixed text; n int := 0;
BEGIN
  FOR f IN SELECT p.oid, p.proname FROM pg_proc p JOIN pg_namespace ns ON ns.oid = p.pronamespace
           WHERE ns.nspname = 'public' AND p.prokind = 'f'
             AND pg_get_functiondef(p.oid) LIKE '%''Logistics'', ''Production''%' AND pg_get_functiondef(p.oid) NOT LIKE '%''Production'', ''Retail''%'
  LOOP
    def := pg_get_functiondef(f.oid);
    fixed := replace(def, '''Logistics'', ''Production''', '''Logistics'', ''Production'', ''Retail''');
    IF f.proname = 'add_default_client_roles' THEN
      -- Finance looks at it; the Retail storekeeper works in it and in Sales only, and no longer in the warehouse
      fixed := replace(fixed, '"Logistics":"view","Production":"view"}', '"Logistics":"view","Production":"view","Retail":"view"}');
      fixed := replace(fixed, $q$'{"Inventory":"edit","Sales":"edit"}'::jsonb, false, NULL, false, '{}'::jsonb, 'Inventory', 12)$q$,
                              $q$'{"Retail":"edit","Sales":"edit"}'::jsonb, false, NULL, false, '{}'::jsonb, 'Retail', 12)$q$);
      fixed := replace(fixed, 'prints the receipt, and runs the warehouse desk. Sees no reports, purchases or accounts',
                              'prints the receipt and lists the day''''s sales. Sees no warehouse, reports, purchases or accounts');   -- the body is SQL, where an apostrophe is doubled
      IF fixed NOT LIKE '%"Production":"view","Retail":"view"%' OR fixed NOT LIKE '%''Retail'', 12)%' OR fixed NOT LIKE '%lists the day''''s sales%' THEN
        RAISE EXCEPTION 'Retail: the standard job titles were not found where expected';
      END IF;
    END IF;
    IF fixed <> def THEN EXECUTE fixed; n := n + 1; END IF;
  END LOOP;
  IF n < 9 THEN RAISE EXCEPTION 'Retail: expected to update at least 9 functions that list the modules, updated %', n; END IF;
END $$;

-- ---------------------------------------------------------------------------
-- Companies and titles that exist today
-- ---------------------------------------------------------------------------
-- A company with a person on the Retail storekeeper title keeps their till: Retail is switched on for it.
UPDATE companies c SET modules = c.modules || ARRAY['Retail']
 WHERE 'Inventory' = ANY (c.modules) AND NOT ('Retail' = ANY (c.modules))
   AND EXISTS (SELECT 1 FROM memberships m JOIN client_roles r ON r.id = m.client_role_id
                WHERE m.company_id = c.id AND r.name = 'Retail storekeeper' AND r.permissions ->> 'Inventory' = 'edit' AND r.permissions ->> 'Sales' = 'edit');

-- A company that is a shop (its type is retail) and has Inventory gets the till, as the new setup would give it.
UPDATE companies SET modules = modules || ARRAY['Retail'] WHERE industry = 'retail' AND 'Inventory' = ANY (modules) AND NOT ('Retail' = ANY (modules));

-- The accounting titles can look at (or, for the client accountant, work in) the new module; the others reach it only when an Administrator gives it.
UPDATE client_roles SET permissions = permissions || jsonb_build_object('Retail', CASE WHEN name = 'Client accountant' THEN 'edit' ELSE 'view' END)
 WHERE name IN ('Client accountant', 'Client management', 'Owner', 'Finance') AND NOT permissions ? 'Retail';

-- The Retail storekeeper that a firm has not changed (Inventory and Sales, as 0180 made it) becomes Retail and Sales.
UPDATE client_roles SET permissions = permissions || '{"Retail":"edit","Inventory":"none"}'::jsonb, requires_module = 'Retail',
       description = 'The counter of a shop: scans items, sells them for cash or card, prints the receipt and lists the day''s sales. Sees no warehouse, reports, purchases or accounts'
 WHERE name = 'Retail storekeeper' AND permissions ->> 'Inventory' = 'edit' AND permissions ->> 'Sales' = 'edit' AND requires_module = 'Inventory';
