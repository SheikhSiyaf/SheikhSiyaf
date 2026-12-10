-- 0153 Multi-country, step M3: a customer or supplier can have a default currency. A new document to them starts in that currency (the person can still change it).
-- Nothing is converted or posted by this column: it only pre-fills a new document. Empty means the company's own currency. Every existing contact stays empty.
ALTER TABLE contacts ADD COLUMN currency char(3) CHECK (currency ~ '^[A-Z]{3}$');
