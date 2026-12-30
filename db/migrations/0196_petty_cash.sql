-- 0196: petty cash (imprest funds) in Expenses.
-- A fund is an ordinary cash account (bank_accounts.kind = 'cash') that has a custodian, a fixed float, a limit for one voucher and an amount above which a receipt
-- must be attached. Nothing about spending is new: a voucher is the existing expense document paid from the fund's cash account, so VAT, numbering, the
-- ledger and every report work as they always did. What this adds is the fund itself and three kinds of movement, each one an ordinary journal entry:
--   fund       Dr the fund's cash account / Cr the bank account it came from   (the first float, or any other top-up)
--   replenish  the same entry, for what was spent, which brings the fund back to its float
--   count      the custodian counts the cash; a difference is posted to 5075 Cash over and short (a shortage Dr 5075 / Cr cash, an overage the other way)
-- Only the company Administrator creates a fund or changes its float, limits or custodian. A fund is closed (never deleted) once its balance is zero.
-- The movements are never changed or removed; a mistake is put right with another entry. Posted entries are untouched.

CREATE FUNCTION add_petty_cash_accounts(p_company uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  INSERT INTO accounts (company_id, code, name, name_ar, type, cost_centre_required)
  SELECT p_company, v.code, v.name, v.name_ar, v.type::account_type, false
  FROM (VALUES
    ('5075', 'Cash over and short', 'عجز وزيادة الصندوق', 'expense')
  ) v(code, name, name_ar, type)
  ON CONFLICT (company_id, code) DO NOTHING
$$;
REVOKE ALL ON FUNCTION add_petty_cash_accounts(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION add_petty_cash_accounts(uuid) TO nusuh_app;
SELECT add_petty_cash_accounts(id) FROM companies;

CREATE TABLE petty_cash_funds (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      uuid NOT NULL REFERENCES companies(id),
  bank_account_id uuid NOT NULL UNIQUE,
  name            text NOT NULL CHECK (btrim(name) <> '' AND length(name) <= 120),
  name_ar         text CHECK (name_ar IS NULL OR length(name_ar) <= 120),
  custodian_id    uuid NOT NULL REFERENCES users(id),
  float_amount    numeric(18,2) NOT NULL CHECK (float_amount > 0),
  voucher_limit   numeric(18,2) NOT NULL CHECK (voucher_limit > 0),                 -- above this, only an administrator or an approver issues the voucher
  receipt_above   numeric(18,2) CHECK (receipt_above IS NULL OR receipt_above >= 0), -- above this, a receipt must be attached (empty = never required)
  status          text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'closed')),
  created_by      uuid REFERENCES users(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (voucher_limit <= float_amount),
  FOREIGN KEY (company_id, bank_account_id) REFERENCES bank_accounts (company_id, id),
  UNIQUE (company_id, id)
);
CREATE INDEX petty_cash_funds_custodian ON petty_cash_funds (company_id, custodian_id);

CREATE TABLE petty_cash_entries (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id       uuid NOT NULL REFERENCES companies(id),
  fund_id          uuid NOT NULL,
  kind             text NOT NULL CHECK (kind IN ('fund', 'replenish', 'count')),
  entry_date       date NOT NULL,
  amount           numeric(18,2) NOT NULL,          -- money into the fund (fund, replenish); for a count, counted minus the book balance (negative = short)
  from_account_id  uuid REFERENCES accounts(id),    -- the bank account the money came from (fund, replenish)
  counted          numeric(18,2) CHECK (counted IS NULL OR counted >= 0),
  book_balance     numeric(18,2),
  denominations    jsonb,                           -- how the cash was counted, by note and coin
  note             text CHECK (note IS NULL OR length(note) <= 500),
  journal_entry_id uuid REFERENCES journal_entries(id),   -- empty only for a count with no difference
  created_by       uuid REFERENCES users(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (company_id, fund_id) REFERENCES petty_cash_funds (company_id, id),
  CHECK ((kind = 'count') = (counted IS NOT NULL AND book_balance IS NOT NULL)),
  CHECK (kind = 'count' OR (amount > 0 AND from_account_id IS NOT NULL)),
  CHECK (journal_entry_id IS NOT NULL OR (kind = 'count' AND amount = 0))
);
CREATE INDEX petty_cash_entries_fund ON petty_cash_entries (fund_id, entry_date);

CREATE FUNCTION before_petty_cash_fund() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE b bank_accounts%ROWTYPE; bal numeric;
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'A petty cash fund is closed, never deleted.'; END IF;
  IF TG_OP = 'INSERT' THEN
    SELECT * INTO b FROM bank_accounts WHERE id = NEW.bank_account_id;
    IF b.id IS NULL OR b.company_id <> NEW.company_id OR b.kind <> 'cash' OR b.status <> 'active' THEN
      RAISE EXCEPTION 'A petty cash fund needs an open cash account of the same company.';
    END IF;
    NEW.status := 'active';
    NEW.created_by := coalesce(app_user_id(), NEW.created_by);
    NEW.created_at := now();
  ELSE
    IF (NEW.company_id, NEW.bank_account_id) IS DISTINCT FROM (OLD.company_id, OLD.bank_account_id) THEN
      RAISE EXCEPTION 'The cash account of a petty cash fund is not changed.';
    END IF;
    IF OLD.status = 'closed' THEN RAISE EXCEPTION 'A closed petty cash fund is not changed.'; END IF;
    IF NEW.status = 'closed' THEN
      SELECT coalesce(sum(l.debit - l.credit), 0) INTO bal FROM journal_lines l JOIN bank_accounts ba ON ba.account_id = l.account_id WHERE ba.id = OLD.bank_account_id;
      IF bal <> 0 THEN RAISE EXCEPTION 'Only a fund with a zero balance in the books can be closed.'; END IF;
    END IF;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM memberships WHERE user_id = NEW.custodian_id AND company_id = NEW.company_id) THEN
    RAISE EXCEPTION 'The custodian must be a user of this company.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER petty_cash_funds_guard BEFORE INSERT OR UPDATE OR DELETE ON petty_cash_funds FOR EACH ROW EXECUTE FUNCTION before_petty_cash_fund();
CREATE TRIGGER petty_cash_funds_audit AFTER INSERT OR UPDATE OR DELETE ON petty_cash_funds FOR EACH ROW EXECUTE FUNCTION audit_row();

CREATE FUNCTION before_petty_cash_entry() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'A petty cash movement is never changed. Record another entry to correct it.'; END IF;
  IF NEW.journal_entry_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM journal_entries WHERE id = NEW.journal_entry_id AND company_id = NEW.company_id) THEN
    RAISE EXCEPTION 'The journal entry belongs to a different company.';
  END IF;
  IF NEW.from_account_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM accounts WHERE id = NEW.from_account_id AND company_id = NEW.company_id) THEN
    RAISE EXCEPTION 'The bank account belongs to a different company.';
  END IF;
  IF NEW.kind = 'count' AND NEW.amount <> NEW.counted - NEW.book_balance THEN
    RAISE EXCEPTION 'The difference of a count is the cash counted minus the balance in the books.';
  END IF;
  NEW.created_by := coalesce(app_user_id(), NEW.created_by);
  NEW.created_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER petty_cash_entries_guard BEFORE INSERT OR UPDATE OR DELETE ON petty_cash_entries FOR EACH ROW EXECUTE FUNCTION before_petty_cash_entry();
CREATE TRIGGER petty_cash_entries_audit AFTER INSERT OR UPDATE OR DELETE ON petty_cash_entries FOR EACH ROW EXECUTE FUNCTION audit_row();

ALTER TABLE petty_cash_funds ENABLE ROW LEVEL SECURITY;
CREATE POLICY petty_cash_funds_read   ON petty_cash_funds FOR SELECT USING (company_id = ANY (app_company_ids()));
CREATE POLICY petty_cash_funds_insert ON petty_cash_funds FOR INSERT WITH CHECK (app_is_company_admin(company_id) OR app_company_admin(company_id));
CREATE POLICY petty_cash_funds_update ON petty_cash_funds FOR UPDATE USING (app_is_company_admin(company_id) OR app_company_admin(company_id))
  WITH CHECK (app_is_company_admin(company_id) OR app_company_admin(company_id));
GRANT SELECT, INSERT, UPDATE ON petty_cash_funds TO nusuh_app;

ALTER TABLE petty_cash_entries ENABLE ROW LEVEL SECURITY;
CREATE POLICY petty_cash_entries_read   ON petty_cash_entries FOR SELECT USING (company_id = ANY (app_company_ids()));
CREATE POLICY petty_cash_entries_insert ON petty_cash_entries FOR INSERT WITH CHECK (app_has_role(company_id, posting_roles()));
GRANT SELECT, INSERT ON petty_cash_entries TO nusuh_app;

-- The people a fund can be given to (the users of the company), for the Administrator's form.
CREATE FUNCTION petty_cash_people(p_company uuid) RETURNS TABLE (user_id uuid, name text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT m.user_id, person_name(m.user_id) FROM memberships m WHERE m.company_id = p_company AND p_company = ANY (app_company_ids()) ORDER BY 2
$$;
GRANT EXECUTE ON FUNCTION petty_cash_people(uuid) TO nusuh_app;
