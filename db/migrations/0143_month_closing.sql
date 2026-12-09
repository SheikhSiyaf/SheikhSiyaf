-- 0143 Month-end closing.
--
-- An accountant closes a month after answering the month-end questions (payroll posted, depreciation posted, bank and
-- cash reconciled, drafts cleared, VAT reviewed). Closing writes one record (who, when, every answer) and locks the
-- month in the same step, the same lock a sign-off makes:
--   * entries dated in a closed month are refused (bills, expenses, journals, anything that posts on a date in it);
--   * a tax invoice is dated the day it is issued, so invoices and credit notes issued now post to the open month and
--     are not blocked; nothing can be issued with an earlier date;
--   * reopening needs a reason, which is kept with who did it; a month with a standing sign-off, or in a closed year,
--     stays locked.
-- Closing and reopening go through two functions that check who is asking; nobody writes the table directly.

CREATE FUNCTION month_close_roles() RETURNS user_role[] LANGUAGE sql IMMUTABLE AS $$
  SELECT ARRAY['partner', 'reviewer', 'staff_accountant', 'client_accountant']::user_role[]
$$;
GRANT EXECUTE ON FUNCTION month_close_roles() TO nusuh_app;

CREATE TABLE month_closings (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    uuid NOT NULL REFERENCES companies(id),
  period_end    date NOT NULL CHECK (period_end = (date_trunc('month', period_end) + interval '1 month - 1 day')::date),
  answers       jsonb NOT NULL CHECK (jsonb_typeof(answers) = 'array' AND jsonb_array_length(answers) > 0),
  note          text,
  closed_by     uuid NOT NULL REFERENCES users(id),
  closed_at     timestamptz NOT NULL DEFAULT now(),
  reopened_by   uuid REFERENCES users(id),
  reopened_at   timestamptz,
  reopen_reason text,
  CHECK ((reopened_at IS NULL) = (reopened_by IS NULL) AND (reopened_at IS NULL OR btrim(coalesce(reopen_reason, '')) <> ''))
);
CREATE UNIQUE INDEX month_closings_standing ON month_closings (company_id, period_end) WHERE reopened_at IS NULL;

CREATE TRIGGER month_closings_audit AFTER INSERT OR UPDATE OR DELETE ON month_closings FOR EACH ROW EXECUTE FUNCTION audit_row();
ALTER TABLE month_closings ENABLE ROW LEVEL SECURITY;
CREATE POLICY month_closings_read ON month_closings FOR SELECT USING (company_id = ANY (app_company_ids()));
GRANT SELECT ON month_closings TO nusuh_app;

-- Every answer has a key and yes / no / na; a "no" says why the month is closed anyway.
CREATE FUNCTION month_answers_ok(p_answers jsonb) RETURNS boolean LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE a jsonb;
BEGIN
  IF p_answers IS NULL OR jsonb_typeof(p_answers) <> 'array' OR jsonb_array_length(p_answers) = 0 THEN RETURN false; END IF;
  FOR a IN SELECT * FROM jsonb_array_elements(p_answers) LOOP
    IF jsonb_typeof(a) <> 'object' OR btrim(coalesce(a->>'key', '')) = '' OR coalesce(a->>'answer', '') NOT IN ('yes', 'no', 'na') THEN RETURN false; END IF;
    IF a->>'answer' = 'no' AND btrim(coalesce(a->>'note', '')) = '' THEN RETURN false; END IF;
  END LOOP;
  RETURN true;
END $$;

CREATE FUNCTION close_month(p_company uuid, p_period_end date, p_answers jsonb, p_note text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE id uuid; today date;
BEGIN
  IF app_user_id() IS NULL OR NOT app_has_role(p_company, month_close_roles()) THEN
    RAISE EXCEPTION 'Only the accountant can close a month.' USING ERRCODE = '42501';
  END IF;
  IF p_period_end <> (date_trunc('month', p_period_end) + interval '1 month - 1 day')::date THEN
    RAISE EXCEPTION 'Choose a whole month.';
  END IF;
  today := (now() AT TIME ZONE 'Asia/Riyadh')::date;   -- Saudi Arabia only
  IF p_period_end >= today THEN RAISE EXCEPTION 'A month can be closed only after it has ended.'; END IF;
  IF year_is_closed(p_company, p_period_end) THEN RAISE EXCEPTION 'This month is in a closed year.'; END IF;
  IF NOT month_answers_ok(p_answers) THEN RAISE EXCEPTION 'Answer every question; a No needs the reason the month is closed anyway.'; END IF;
  IF EXISTS (SELECT 1 FROM month_closings WHERE company_id = p_company AND period_end = p_period_end AND reopened_at IS NULL) THEN
    RAISE EXCEPTION 'This month is already closed.';
  END IF;
  PERFORM lock_signed_off_month(p_company, p_period_end);
  INSERT INTO month_closings (company_id, period_end, answers, note, closed_by)
  VALUES (p_company, p_period_end, p_answers, nullif(btrim(coalesce(p_note, '')), ''), app_user_id()) RETURNING month_closings.id INTO id;
  RETURN id;
END $$;

CREATE FUNCTION reopen_month(p_closing uuid, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE c month_closings%ROWTYPE; ms date;
BEGIN
  SELECT * INTO c FROM month_closings WHERE id = p_closing FOR UPDATE;
  IF NOT FOUND OR app_user_id() IS NULL OR NOT app_has_role(c.company_id, month_close_roles()) THEN
    RAISE EXCEPTION 'Not found.' USING ERRCODE = '42501';
  END IF;
  IF c.reopened_at IS NOT NULL THEN RAISE EXCEPTION 'This month is already open.'; END IF;
  IF btrim(coalesce(p_reason, '')) = '' THEN RAISE EXCEPTION 'Say why the month is reopened.'; END IF;
  ms := date_trunc('month', c.period_end)::date;
  UPDATE month_closings SET reopened_by = app_user_id(), reopened_at = now(), reopen_reason = btrim(p_reason) WHERE id = p_closing;
  -- The same unlock a withdrawn sign-off makes: a closed year or a standing sign-off keeps its lock.
  UPDATE periods p SET locked_at = NULL
  WHERE p.company_id = c.company_id AND p.locked_at IS NOT NULL
    AND daterange(p.start_date, p.end_date, '[]') && daterange(ms, c.period_end, '[]')
    AND NOT year_is_closed(p.company_id, p.start_date) AND NOT year_is_closed(p.company_id, p.end_date)
    AND NOT period_signed_off(p.company_id, p.start_date, p.end_date);
END $$;

REVOKE ALL ON FUNCTION close_month(uuid, date, jsonb, text), reopen_month(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION close_month(uuid, date, jsonb, text), reopen_month(uuid, text) TO nusuh_app;
