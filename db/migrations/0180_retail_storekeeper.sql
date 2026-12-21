-- The Retail storekeeper: a standard job title for a shop. It opens straight into the counter (no books menu), runs the warehouse desk and sells goods over the counter: a scan or a tap,
-- cash or card, a simplified tax invoice to the walk-in customer, and the receipt printed. Inventory and Sales (the counter's invoice needs Sales); everything else is off, and the amounts
-- are on (a sale needs the prices), unlike the Storekeeper. No table changes and nothing posts to the ledger here: the title is only a row of client_roles.
-- A firm that already has the standard titles gets it (a firm that deleted another title does not get it back); pos_mode is set only for a title being created now, so an Administrator
-- who turned the counter off for this title is not overruled the next time the standard titles are added.
DO $$
DECLARE def text; fixed text;
BEGIN
  def := pg_get_functiondef('add_default_client_roles(uuid)'::regprocedure);
  fixed := replace(def, $q$"hideAmounts":["Inventory"]}'::jsonb, 'Inventory', 11)$q$, $q$"hideAmounts":["Inventory"]}'::jsonb, 'Inventory', 11),
    ('Retail storekeeper', 'أمين مخزن التجزئة', 'The counter of a shop: scans items, sells them for cash or card, prints the receipt, and runs the warehouse desk. Sees no reports, purchases or accounts', 'none',
      '{"Inventory":"edit","Sales":"edit"}'::jsonb, false, NULL, false, '{}'::jsonb, 'Inventory', 12)$q$);
  IF fixed = def THEN RAISE EXCEPTION 'Retail storekeeper title: the standard job titles were not found where expected'; END IF;
  def := fixed;
  fixed := replace(def, $q$(v.name = 'Storekeeper')$q$, $q$(v.name IN ('Storekeeper', 'Retail storekeeper'))$q$);
  IF fixed = def THEN RAISE EXCEPTION 'Retail storekeeper title: the standard job titles could not be put on the counter'; END IF;
  EXECUTE fixed;
END $$;

INSERT INTO client_roles (firm_id, name, name_ar, description, permissions, can_approve, default_for, can_manage_users, limits, requires_module, pos_mode)
SELECT f.id, 'Retail storekeeper', 'أمين مخزن التجزئة', 'The counter of a shop: scans items, sells them for cash or card, prints the receipt, and runs the warehouse desk. Sees no reports, purchases or accounts',
       (SELECT jsonb_object_agg(k, CASE WHEN k IN ('Inventory', 'Sales') THEN 'edit' ELSE 'none' END)
        FROM unnest(ARRAY['Sales', 'Purchases', 'Expenses', 'Bank', 'Inventory', 'Restaurant', 'Assets', 'Rentals', 'Rooms', 'Projects',
                          'HRM', 'CRM', 'Manpower', 'Logistics', 'Production', 'Journal', 'Ledger', 'Ownership', 'OwnerReports', 'Reports']) k),
       false, NULL, false, '{}'::jsonb, 'Inventory', true
FROM firms f
WHERE EXISTS (SELECT 1 FROM client_roles r WHERE r.firm_id = f.id AND lower(r.name) = 'operations')
  AND NOT EXISTS (SELECT 1 FROM client_roles r WHERE r.firm_id = f.id AND lower(r.name) = 'retail storekeeper');
