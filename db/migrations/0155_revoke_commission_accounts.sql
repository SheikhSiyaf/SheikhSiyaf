-- Deep Check finding: migration 0154 granted EXECUTE on add_commission_accounts(uuid) to the app role. The function is
-- SECURITY DEFINER and writes accounts into ANY company id it is given, and the application never calls it (new companies
-- get the accounts from the chart template). The sibling functions (add_manpower_accounts, add_hr_provision_accounts,
-- add_logistics_accounts) are not granted to the app role; this puts commissions in line with them.
REVOKE ALL ON FUNCTION add_commission_accounts(uuid) FROM nusuh_app;
