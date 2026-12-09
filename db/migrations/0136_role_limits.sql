-- 0136 Finer role limits: the Administrator decides what each role sees inside a module, not only none / view / edit.
--   limits jsonb on a role (all keys optional, an empty object = no limit):
--     hideAmounts   modules in which prices, costs, totals and balances are hidden from the person (the server removes them)
--     docTypes      the only document types the role may see and make (e.g. quotation, bill); absent = every type of its modules
--     hideReports   reports the role may not open even though it has the Reports module
--     hideDeadlines calendar deadline kinds the role does not see, on top of the ones its modules already hide
--   requires_module  a role that only makes sense when the company has a module (Salesman needs CRM): it cannot be given to
--                    people of a company without it.
--   compliance_custom.audience  a person's own calendar entry is private ('me') unless they share it with everyone.
-- New preset roles: Operations, HR, Salesman. Commercial may only prepare quotations; accountants no longer see reports by default;
-- Finance also looks at sales leads (the owner reports stay the Owner's, as before). Existing roles an Administrator has already edited are left alone.

ALTER TABLE client_roles ADD COLUMN limits jsonb NOT NULL DEFAULT '{}'::jsonb
  CHECK (jsonb_typeof(limits) = 'object' AND pg_column_size(limits) <= 4000);
ALTER TABLE client_roles ADD COLUMN requires_module text
  CHECK (requires_module IS NULL OR requires_module IN ('Inventory', 'Restaurant', 'Rooms', 'Assets', 'Rentals', 'Projects', 'HRM', 'CRM', 'Manpower', 'Portal'));

ALTER TABLE compliance_custom ADD COLUMN audience text NOT NULL DEFAULT 'everyone' CHECK (audience IN ('me', 'everyone'));

-- The limits of the caller's role in a company (null when they have no client role: no limit).
CREATE FUNCTION app_client_limits(p_company uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT r.limits FROM memberships m JOIN client_roles r ON r.id = m.client_role_id
  WHERE m.user_id = app_user_id() AND m.company_id = p_company
$$;
GRANT EXECUTE ON FUNCTION app_client_limits(uuid) TO nusuh_app;

CREATE OR REPLACE FUNCTION add_default_client_roles(p_firm uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  INSERT INTO client_roles (firm_id, name, name_ar, description, permissions, can_approve, default_for, can_manage_users, limits, requires_module)
  SELECT p_firm, v.name, v.name_ar, v.description,
         (SELECT jsonb_object_agg(k, coalesce(v.perm ->> k, v.base))
          FROM unnest(ARRAY['Sales', 'Purchases', 'Expenses', 'Bank', 'Inventory', 'Restaurant', 'Assets', 'Rentals', 'Rooms', 'Projects',
                            'HRM', 'CRM', 'Manpower', 'Journal', 'Ledger', 'Ownership', 'OwnerReports', 'Reports']) k),
         v.can_approve, v.default_for::user_role, v.manages, v.limits, v.requires
  FROM (VALUES
    ('Client accountant', 'محاسب العميل', 'Daily entry in every module the client has, except reports and ownership', 'edit', '{"Ownership":"none","OwnerReports":"none","Reports":"none"}'::jsonb, true, 'client_accountant', false, '{}'::jsonb, NULL, 1),
    ('Client management', 'إدارة العميل', 'Sees everything, changes nothing', 'view', '{}'::jsonb, false, 'client_viewer', false, '{}'::jsonb, NULL, 2),
    ('Owner', 'المالك', 'Sees everything including the owner reports, records ownership money, approves. Does not manage users: the company''s separate Administrator does that', 'view', '{"Ownership":"edit"}'::jsonb, true, NULL, false, '{}'::jsonb, NULL, 3),
    ('Finance', 'المالية', 'The money side of every department and the finance reports; looks at payroll, stock, projects and sales leads; approves', 'none',
      '{"Sales":"edit","Purchases":"edit","Expenses":"edit","Bank":"edit","Journal":"edit","Ledger":"edit","Assets":"edit","Reports":"edit","HRM":"view","Inventory":"view","Projects":"view","Restaurant":"view","Rentals":"view","Rooms":"view","CRM":"view","Manpower":"view"}'::jsonb, true, NULL, false, '{}'::jsonb, NULL, 4),
    ('Sales', 'المبيعات', 'Customers, quotations, invoices, CRM and the selling side of rooms, restaurant and rentals', 'none',
      '{"Sales":"edit","CRM":"edit","Rooms":"edit","Restaurant":"edit","Rentals":"edit","Inventory":"view","Projects":"view"}'::jsonb, false, NULL, false, '{}'::jsonb, NULL, 5),
    ('Commercial', 'التجاري', 'Purchasing and stock: suppliers, purchase orders, bills, inventory, rentals and projects; prepares quotations but cannot issue invoices', 'none',
      '{"Purchases":"edit","Inventory":"edit","Rentals":"edit","Projects":"edit","Sales":"edit"}'::jsonb, false, NULL, false,
      '{"docTypes":["quotation","bill","supplier_credit","purchase_order"]}'::jsonb, NULL, 6),
    ('Salesman', 'مندوب المبيعات', 'Leads, deals and quotations. Cannot issue invoices and does not see stock costs', 'none',
      '{"CRM":"edit","Sales":"edit","Inventory":"view"}'::jsonb, false, NULL, false,
      '{"docTypes":["quotation"],"hideAmounts":["Inventory"]}'::jsonb, 'CRM', 7),
    ('Operations', 'العمليات', 'Day-to-day entries only: stock movements, kitchen, rooms, rentals, projects. No invoices, figures, prices or reports', 'none',
      '{"Inventory":"edit","Restaurant":"edit","Rooms":"edit","Rentals":"edit","Projects":"edit","Assets":"view"}'::jsonb, false, NULL, false,
      '{"hideAmounts":["Inventory","Restaurant","Rooms","Rentals","Projects","Assets"]}'::jsonb, NULL, 8),
    ('HR', 'الموارد البشرية', 'People: employees, attendance, leave, payroll and their documents. No sales, purchases or reports', 'none',
      '{"HRM":"edit"}'::jsonb, true, NULL, false, '{}'::jsonb, 'HRM', 9)
  ) v(name, name_ar, description, base, perm, can_approve, default_for, manages, limits, requires, ord)
  WHERE NOT EXISTS (SELECT 1 FROM client_roles r WHERE r.firm_id = p_firm AND lower(r.name) = lower(v.name))
  ORDER BY v.ord
  ON CONFLICT DO NOTHING
$$;

-- Existing firms: the new defaults, only on roles still exactly as the previous defaults left them.
UPDATE client_roles SET
  permissions = permissions || '{"Reports":"none"}'::jsonb,
  description = 'Daily entry in every module the client has, except reports and ownership'
WHERE name = 'Client accountant' AND default_for = 'client_accountant'
  AND description = 'Daily entry in every module the client has, except the owner reports and ownership'
  AND permissions ->> 'OwnerReports' = 'none' AND permissions ->> 'Reports' = 'edit';

UPDATE client_roles SET
  permissions = permissions || '{"CRM":"view"}'::jsonb,
  description = 'The money side of every department and the finance reports; looks at payroll, stock, projects and sales leads; approves'
WHERE name = 'Finance' AND default_for IS NULL
  AND description = 'The money side of every department and the finance reports; looks at payroll, stock and projects; approves'
  AND permissions ->> 'CRM' = 'none';

UPDATE client_roles SET
  permissions = permissions || '{"Sales":"edit"}'::jsonb,
  limits = '{"docTypes":["quotation","bill","supplier_credit","purchase_order"]}'::jsonb,
  description = 'Purchasing and stock: suppliers, purchase orders, bills, inventory, rentals and projects; prepares quotations but cannot issue invoices'
WHERE name = 'Commercial' AND default_for IS NULL
  AND description = 'Purchasing and stock: suppliers, purchase orders, bills, inventory, rentals and projects; looks at sales'
  AND permissions ->> 'Sales' = 'view';

SELECT add_default_client_roles(id) FROM firms;
