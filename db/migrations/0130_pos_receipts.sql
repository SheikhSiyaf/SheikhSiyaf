-- 0130 Restaurant POS import: a food sale remembers the receipt number it came from (owner's request, 2026-12-07).
-- A receipt number can be recorded once per company, so sending the same till file twice cannot post a sale twice.
-- Sales typed in by hand have no receipt number and are not affected.
ALTER TABLE restaurant_sales ADD COLUMN receipt_ref text CHECK (receipt_ref IS NULL OR (btrim(receipt_ref) <> '' AND length(receipt_ref) <= 60));
CREATE UNIQUE INDEX restaurant_sales_receipt ON restaurant_sales (company_id, receipt_ref) WHERE receipt_ref IS NOT NULL;
