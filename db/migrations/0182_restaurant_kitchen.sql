-- 0182 Restaurant till: table number, order number and the kitchen ticket (owner's request, 2026-12-22).
-- Every sale made at the till gets an order number: a running number per company that starts again each day (the company's own day). It is what the kitchen
-- calls out and what the kitchen ticket shows. A sale may also carry a table number (free text, up to 20 characters); no table means a takeaway.
-- Sales brought in by the POS file import and sales made before this have neither (their columns stay empty). Like the rest of restaurant_sales the
-- numbers are written once with the sale and never change (the table already refuses updates and deletes).
ALTER TABLE restaurant_sales
  ADD COLUMN table_no   text    CHECK (table_no IS NULL OR (btrim(table_no) <> '' AND length(table_no) <= 20)),
  ADD COLUMN order_no   integer CHECK (order_no IS NULL OR order_no > 0),
  ADD COLUMN order_date date,
  ADD CONSTRAINT restaurant_sales_order_pair CHECK ((order_no IS NULL) = (order_date IS NULL));
-- one order number per company per day, whatever happens
CREATE UNIQUE INDEX restaurant_sales_order ON restaurant_sales (company_id, order_date, order_no) WHERE order_no IS NOT NULL;

-- The last order number given on each day. A technical counter like document_sequences: a sale takes the next number inside its own transaction, so a sale that
-- fails gives its number back and the numbers of a day have no gaps. One small row per company per day.
CREATE TABLE restaurant_order_counters (
  company_id uuid NOT NULL REFERENCES companies(id),
  order_date date NOT NULL,
  last_no    integer NOT NULL CHECK (last_no > 0),
  PRIMARY KEY (company_id, order_date)
);
ALTER TABLE restaurant_order_counters ENABLE ROW LEVEL SECURITY;
CREATE POLICY restaurant_order_counters_read  ON restaurant_order_counters FOR SELECT USING (company_id = ANY (app_company_ids()));
CREATE POLICY restaurant_order_counters_write ON restaurant_order_counters FOR ALL
  USING (app_has_role(company_id, posting_roles())) WITH CHECK (app_has_role(company_id, posting_roles()));
GRANT SELECT, INSERT, UPDATE ON restaurant_order_counters TO nusuh_app;
