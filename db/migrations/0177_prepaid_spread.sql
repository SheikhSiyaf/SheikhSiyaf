-- 0177 Spread a cost over months (prepaid expenses).
--
-- A line of a bill, an expense or a supplier credit can say "spread over N months from month M" (2 to 60). On issue the line's net goes to
-- the asset account "Prepaid expenses" instead of the expense account, except the share of the bill's own month and of every earlier month, which is
-- expensed at once. The VAT and the payable post exactly as for any bill, and the VAT return reads the bill's own lines and date, so VAT never moves.
-- Each later month's share moves from Prepaid expenses to the expense account when that month is released (month-end closing): one entry per release.
-- A supplier credit on a spread bill mirrors it: its lines carry the same months, with the sign reversed.
--
-- prepaid_schedule is the record of the shares: written once when the bill is issued, never edited or deleted; the only thing that changes on a row
-- is that it is released, once. A mistake in a release is reversed in the Journal like any entry; the overview shows when the schedule and the account
-- no longer agree.
-- The standard chart gets "Prepaid expenses" (the first free code from 1210); companies that already have a chart get it here.

INSERT INTO accounts (company_id, code, name, name_ar, type)
SELECT c.id, pick.code, 'Prepaid expenses', 'مصروفات مدفوعة مقدماً', 'asset'
FROM companies c
CROSS JOIN LATERAL (SELECT min(n)::text AS code FROM generate_series(1210, 1249) n
                     WHERE NOT EXISTS (SELECT 1 FROM accounts a WHERE a.company_id = c.id AND a.code = n::text)) pick
WHERE pick.code IS NOT NULL
  AND EXISTS (SELECT 1 FROM accounts a WHERE a.company_id = c.id AND a.type = 'asset')
  AND NOT EXISTS (SELECT 1 FROM accounts a WHERE a.company_id = c.id AND a.name = 'Prepaid expenses');

ALTER TABLE document_lines
  ADD COLUMN spread_months integer,
  ADD COLUMN spread_from   date,
  ADD CONSTRAINT line_spread_both   CHECK ((spread_months IS NULL) = (spread_from IS NULL)),
  ADD CONSTRAINT line_spread_months CHECK (spread_months IS NULL OR spread_months BETWEEN 2 AND 60),
  ADD CONSTRAINT line_spread_first  CHECK (spread_from IS NULL OR extract(day FROM spread_from) = 1);
COMMENT ON COLUMN document_lines.spread_months IS 'Spread the net over this many months (2 to 60); with spread_from. Bills, expenses and supplier credits only.';

CREATE FUNCTION before_document_line_spread() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE d documents; a accounts;
BEGIN
  IF NEW.spread_months IS NULL THEN RETURN NEW; END IF;
  SELECT * INTO d FROM documents WHERE id = NEW.document_id;
  IF d.id IS NULL OR d.type NOT IN ('bill', 'supplier_credit', 'expense') OR d.is_opening OR d.is_history THEN
    RAISE EXCEPTION 'Only a bill, an expense or a supplier credit can be spread over months.';
  END IF;
  SELECT * INTO a FROM accounts WHERE id = NEW.account_id;
  IF a.id IS NULL OR a.company_id <> d.company_id OR a.type <> 'expense' THEN
    RAISE EXCEPTION 'Only a line on an expense account can be spread over months.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER document_lines_spread BEFORE INSERT OR UPDATE ON document_lines FOR EACH ROW EXECUTE FUNCTION before_document_line_spread();

CREATE TABLE prepaid_schedule (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id         uuid NOT NULL REFERENCES companies(id),
  document_id        uuid NOT NULL REFERENCES documents(id),
  document_line_id   uuid NOT NULL REFERENCES document_lines(id),
  month              date NOT NULL CHECK (extract(day FROM month) = 1),
  -- the share of the line's net for this month, in the company's currency; negative on a supplier credit
  amount             numeric(18,2) NOT NULL CHECK (amount <> 0),
  expense_account_id uuid NOT NULL REFERENCES accounts(id),
  prepaid_account_id uuid NOT NULL REFERENCES accounts(id),
  cost_centre_id     uuid REFERENCES cost_centres(id),
  released_at        timestamptz,
  released_by        uuid REFERENCES users(id),
  -- the entry that expensed it: the bill's own entry (months up to its own) or a month-end release
  released_entry_id  uuid REFERENCES journal_entries(id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (document_line_id, month),
  CONSTRAINT prepaid_entry_needs_release CHECK (released_entry_id IS NULL OR released_at IS NOT NULL)
);
CREATE INDEX prepaid_schedule_pending  ON prepaid_schedule (company_id, month) WHERE released_at IS NULL;
CREATE INDEX prepaid_schedule_document ON prepaid_schedule (document_id);

CREATE FUNCTION before_prepaid_schedule() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE d documents; l document_lines; ea accounts; pa accounts; own date;
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'A scheduled share is never deleted.'; END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD.released_at IS NOT NULL THEN RAISE EXCEPTION 'A released share is never changed.'; END IF;
    IF (NEW.id, NEW.company_id, NEW.document_id, NEW.document_line_id, NEW.month, NEW.amount, NEW.expense_account_id, NEW.prepaid_account_id, NEW.cost_centre_id, NEW.created_at)
       IS DISTINCT FROM (OLD.id, OLD.company_id, OLD.document_id, OLD.document_line_id, OLD.month, OLD.amount, OLD.expense_account_id, OLD.prepaid_account_id, OLD.cost_centre_id, OLD.created_at) THEN
      RAISE EXCEPTION 'A scheduled share is never edited. Only its release is recorded, once.';
    END IF;
    IF NEW.released_at IS NOT NULL AND NEW.released_entry_id IS NOT NULL AND NOT EXISTS (
         SELECT 1 FROM journal_entries e WHERE e.id = NEW.released_entry_id AND e.company_id = NEW.company_id AND e.source_type = 'prepaid_release') THEN
      RAISE EXCEPTION 'A share is released by its own month-end entry.';
    END IF;
    IF NEW.released_at IS NOT NULL THEN NEW.released_by := coalesce(NEW.released_by, app_user_id()); END IF;
    RETURN NEW;
  END IF;

  SELECT * INTO l FROM document_lines WHERE id = NEW.document_line_id;
  SELECT * INTO d FROM documents WHERE id = NEW.document_id;
  IF l.id IS NULL OR d.id IS NULL OR l.document_id <> d.id OR d.company_id <> NEW.company_id THEN RAISE EXCEPTION 'That belongs to a different company or document.'; END IF;
  IF d.status <> 'issued' OR d.type NOT IN ('bill', 'supplier_credit', 'expense') OR l.spread_months IS NULL THEN
    RAISE EXCEPTION 'Only a line spread over months on an issued bill, expense or supplier credit has a schedule.';
  END IF;
  SELECT * INTO ea FROM accounts WHERE id = NEW.expense_account_id;
  SELECT * INTO pa FROM accounts WHERE id = NEW.prepaid_account_id;
  IF ea.id IS NULL OR pa.id IS NULL OR ea.company_id <> NEW.company_id OR pa.company_id <> NEW.company_id OR pa.type <> 'asset' OR ea.id <> l.account_id THEN
    RAISE EXCEPTION 'The schedule uses the line''s expense account and the company''s Prepaid expenses account.';
  END IF;
  IF NEW.cost_centre_id IS DISTINCT FROM l.cost_centre_id THEN RAISE EXCEPTION 'The schedule keeps the line''s cost centre.'; END IF;
  own := date_trunc('month', d.issue_date)::date;
  IF NEW.month < l.spread_from OR NEW.month >= (l.spread_from + make_interval(months => l.spread_months))::date THEN
    RAISE EXCEPTION 'A share must fall inside the months the line is spread over.';
  END IF;
  -- months up to the document's own are expensed in its entry; later months wait for their release
  IF NEW.month <= own THEN
    IF NEW.released_at IS NULL OR NEW.released_entry_id IS DISTINCT FROM d.journal_entry_id THEN
      RAISE EXCEPTION 'A share for the bill''s own month or an earlier one is expensed in the bill''s own entry.';
    END IF;
  ELSIF NEW.released_at IS NOT NULL THEN
    RAISE EXCEPTION 'A share for a later month is released at that month''s end, not when the bill is issued.';
  END IF;
  IF NEW.released_at IS NOT NULL THEN NEW.released_by := coalesce(NEW.released_by, app_user_id()); END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER prepaid_schedule_before_change BEFORE INSERT OR UPDATE OR DELETE ON prepaid_schedule FOR EACH ROW EXECUTE FUNCTION before_prepaid_schedule();

/** At the end of the transaction the shares of a line add up to its net, with the sign of the document. */
CREATE FUNCTION prepaid_schedule_sums_check() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE l document_lines; d documents; total numeric; sign int;
BEGIN
  SELECT * INTO l FROM document_lines WHERE id = NEW.document_line_id;
  SELECT * INTO d FROM documents WHERE id = l.document_id;
  sign := CASE WHEN d.type = 'supplier_credit' THEN -1 ELSE 1 END;
  SELECT coalesce(sum(amount), 0) INTO total FROM prepaid_schedule WHERE document_line_id = l.id;
  IF total <> sign * l.net_amount THEN RAISE EXCEPTION 'The shares of a line spread over months must add up to its net amount.'; END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER prepaid_schedule_sums AFTER INSERT ON prepaid_schedule DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION prepaid_schedule_sums_check();

CREATE TRIGGER prepaid_schedule_audit AFTER INSERT OR UPDATE OR DELETE ON prepaid_schedule FOR EACH ROW EXECUTE FUNCTION audit_row();

-- Row-level security: members read; the posting titles write (issuing a bill, releasing a month)
ALTER TABLE prepaid_schedule ENABLE ROW LEVEL SECURITY;
CREATE POLICY prepaid_schedule_read   ON prepaid_schedule FOR SELECT USING (company_id = ANY (app_company_ids()));
CREATE POLICY prepaid_schedule_insert ON prepaid_schedule FOR INSERT WITH CHECK (app_has_role(company_id, posting_roles()));
CREATE POLICY prepaid_schedule_update ON prepaid_schedule FOR UPDATE USING (app_has_role(company_id, posting_roles())) WITH CHECK (app_has_role(company_id, posting_roles()));
GRANT SELECT, INSERT, UPDATE ON prepaid_schedule TO nusuh_app;
