-- 0107 Sub-accounts. accounts.parent_id has existed since 0001 but nothing used it. Now an account can sit under a parent account (up to three levels,
-- for example Bank accounts > Bank A > Bank A current account). The parent shows its own balance and the total with everything under it in the
-- chart, ledgers and reports; a parent can still be posted to. The rules live here so no screen or import can break them:
--   the parent is in the same company and of the same type; an account is not its own parent and cannot move inside itself; three levels at most;
--   an account with sub-accounts keeps its type. Posted entries and lines are not touched by any of this (only the account's place in the tree changes).
CREATE FUNCTION before_account_parent_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE par accounts; depth int := 0; cur uuid; height int := 0;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.type <> OLD.type AND EXISTS (SELECT 1 FROM accounts WHERE parent_id = OLD.id) THEN
    RAISE EXCEPTION 'The type cannot change while the account has sub-accounts.';
  END IF;
  IF NEW.parent_id IS NULL THEN RETURN NEW; END IF;
  IF NEW.parent_id = NEW.id THEN RAISE EXCEPTION 'An account cannot be its own parent (itself).'; END IF;
  SELECT * INTO par FROM accounts WHERE id = NEW.parent_id;
  IF NOT FOUND OR par.company_id <> NEW.company_id THEN RAISE EXCEPTION 'The parent account must be in the same company.'; END IF;
  IF par.type <> NEW.type THEN RAISE EXCEPTION 'A sub-account must be of the same type as its parent.'; END IF;
  -- Walk up from the parent: a loop means the new parent sits inside this account.
  cur := par.id;
  WHILE cur IS NOT NULL AND depth < 10 LOOP
    IF cur = NEW.id THEN RAISE EXCEPTION 'That would put the account inside itself (a loop).'; END IF;
    SELECT parent_id INTO cur FROM accounts WHERE id = cur;
    IF cur IS NOT NULL THEN depth := depth + 1; END IF;
  END LOOP;
  -- depth = number of ancestors of the parent; this account's level = depth + 1 (0 = top); its own sub-accounts go below it.
  IF TG_OP = 'UPDATE' THEN
    WITH RECURSIVE sub AS (SELECT id, 0 AS h FROM accounts WHERE parent_id = NEW.id UNION ALL SELECT a.id, s.h + 1 FROM accounts a JOIN sub s ON a.parent_id = s.id WHERE s.h < 5)
    SELECT coalesce(max(h) + 1, 0) INTO height FROM sub;
  END IF;
  IF depth + 1 + height > 2 THEN RAISE EXCEPTION 'Accounts can have at most three levels.'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER accounts_parent_check BEFORE INSERT OR UPDATE OF parent_id, type ON accounts FOR EACH ROW EXECUTE FUNCTION before_account_parent_change();
