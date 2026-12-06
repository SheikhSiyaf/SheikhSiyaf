-- 0126 One place for the bank account customers pay into: Owner > Payments (subpay.bank_live).
-- Before, the older order page (my_trial_order), the "where to pay" box on customer invoices and an Owner > Settings card each read or kept their own
-- copy in billing_settings. All of them now read the one protected account (changes wait for the delay, every Owner is told). The old columns are
-- copied across once if Payments has nothing yet, then dropped.

/** The live bank account to show customers (nothing waiting, nothing pending). No permission needed: customers see it on their order. */
CREATE FUNCTION subpay.bank_shown() RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = subpay, public, pg_temp AS $$
DECLARE l subpay.bank_live;
BEGIN
  PERFORM subpay.apply_due();
  SELECT * INTO l FROM subpay.bank_live;
  IF coalesce(l.iban, '') = '' OR coalesce(l.account_name, '') = '' OR coalesce(l.bank, '') = '' THEN RETURN NULL; END IF;
  RETURN jsonb_build_object('accountName', l.account_name, 'bank', l.bank, 'iban', l.iban, 'swift', coalesce(l.swift, ''));
END $$;
GRANT EXECUTE ON FUNCTION subpay.bank_shown() TO nusuh_app;

-- Keep what the owner already typed in the old card, unless Payments already has an account.
UPDATE subpay.bank_live l SET account_name = b.bank_account_name, bank = b.bank_name, iban = b.bank_iban, swift = b.bank_swift, changed_at = now()
  FROM billing_settings b
 WHERE l.iban IS NULL AND coalesce(b.bank_account_name, '') <> '' AND coalesce(b.bank_name, '') <> '' AND coalesce(b.bank_iban, '') <> '' AND subpay.iban_valid(b.bank_iban);

CREATE OR REPLACE FUNCTION my_trial_order() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE o trial_orders; b billing_settings; vat numeric;
BEGIN
  IF app_user_id() IS NULL OR app_is_owner() THEN RETURN NULL; END IF;
  SELECT * INTO b FROM billing_settings;
  SELECT * INTO o FROM trial_orders WHERE firm_id = app_firm_id() AND status = 'waiting';
  IF NOT FOUND THEN RETURN NULL; END IF;
  vat := round((o.one_time_total + o.yearly_total) * b.vat_rate / 100, 2);   -- the invoice's rule: VAT on the subtotal, rounded to the cent
  RETURN jsonb_build_object('id', o.id, 'vatRate', b.vat_rate::text, 'vat', vat::text, 'total', (o.one_time_total + o.yearly_total + vat)::text, 'modules', o.modules, 'cleanup', o.cleanup, 'currency', o.currency, 'lines', o.lines,
    'oneTime', o.one_time_total, 'yearly', o.yearly_total, 'placedAt', o.placed_at,
    'confirmed', o.payment_confirmed_at IS NOT NULL, 'paymentAmount', o.payment_amount::text, 'paymentDate', o.payment_date, 'paymentReference', o.payment_reference,
    'bank', subpay.bank_shown());
END $$;

ALTER TABLE billing_settings DROP COLUMN bank_account_name, DROP COLUMN bank_name, DROP COLUMN bank_iban, DROP COLUMN bank_swift;
