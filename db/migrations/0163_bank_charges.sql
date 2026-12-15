-- Nusuh Books 0163: bank charges on a payment.
-- A payment can carry the fee the bank took, booked as an expense in the SAME journal entry as the payment:
--   paid to a supplier: Dr payables (payment), Dr bank charges (fee), Cr bank (payment + fee)
--   received:           Dr bank (receipt - fee), Dr bank charges (fee), Cr receivables (receipt)
-- Two columns record it on the payment (the fee, and the expense account it went to). A payment is never edited,
-- so the fee can only be set when the payment is made. The default is 0 and no account, which is exactly how every
-- existing payment already stands, so nothing existing changes and nothing is posted by this migration.
-- The standard chart now has a "Bank charges" expense account (5440); this gives the same account to companies that
-- already have a chart, on the first free code from 5440 to 5499, and does nothing for a company that already has one
-- by that name or has no expense accounts yet. Reversible: drop the two columns and delete the accounts that have no lines.
ALTER TABLE payments
  ADD COLUMN bank_charge numeric(18,2) NOT NULL DEFAULT 0 CHECK (bank_charge >= 0),
  ADD COLUMN bank_charge_account_id uuid REFERENCES accounts(id),
  ADD CONSTRAINT payments_bank_charge_account CHECK (bank_charge = 0 OR bank_charge_account_id IS NOT NULL);

INSERT INTO accounts (company_id, code, name, name_ar, type)
SELECT c.id, pick.code, 'Bank charges', 'رسوم بنكية', 'expense'
FROM companies c
CROSS JOIN LATERAL (SELECT min(n)::text AS code FROM generate_series(5440, 5499) n
                     WHERE NOT EXISTS (SELECT 1 FROM accounts a WHERE a.company_id = c.id AND a.code = n::text)) pick
WHERE pick.code IS NOT NULL
  AND EXISTS (SELECT 1 FROM accounts a WHERE a.company_id = c.id AND a.type = 'expense')
  AND NOT EXISTS (SELECT 1 FROM accounts a WHERE a.company_id = c.id AND a.name = 'Bank charges');
