-- 0125: discounts on sales and purchase documents.
-- A line can carry a discount (a percentage or an amount) and the document can carry one over the whole of it. The
-- document discount is shared over the lines (largest remainder, so the shares add up to the halala) and stored on
-- each line as doc_discount. The discount comes off the net BEFORE VAT, so VAT, the ledger and every total follow the
-- discounted net and nothing else in the system needs to know a discount exists.
--   line net = round(quantity x unit price, 2) - discount_amount - doc_discount
-- A document in another currency cannot carry a discount yet (the converted and written figures would each need their own).
ALTER TABLE document_lines
  ADD COLUMN discount_pct    numeric(7,4) CHECK (discount_pct IS NULL OR (discount_pct >= 0 AND discount_pct <= 100)),
  ADD COLUMN discount_amount numeric(18,2) NOT NULL DEFAULT 0 CHECK (discount_amount >= 0),
  ADD COLUMN doc_discount    numeric(18,2) NOT NULL DEFAULT 0 CHECK (doc_discount >= 0);

ALTER TABLE documents
  ADD COLUMN discount_pct    numeric(7,4) CHECK (discount_pct IS NULL OR (discount_pct >= 0 AND discount_pct <= 100)),
  ADD COLUMN discount_amount numeric(18,2) NOT NULL DEFAULT 0 CHECK (discount_amount >= 0);

ALTER TABLE document_lines DROP CONSTRAINT line_net_is_qty_times_price;
ALTER TABLE document_lines
  ADD CONSTRAINT line_net_is_qty_times_price_less_discount
    CHECK (net_amount = round(quantity * unit_price, 2) - discount_amount - doc_discount AND net_amount >= 0),
  ADD CONSTRAINT line_no_discount_in_other_currency
    CHECK (fx_net_amount IS NULL OR (discount_amount = 0 AND doc_discount = 0));
