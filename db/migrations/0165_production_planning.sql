-- Production P5: planning. A draft order can carry the dates it is planned to start and finish. Nothing else changes:
-- the stock check, the requirements list and the calendar are read-only views of the draft orders and the stock held.
ALTER TABLE production_orders
  ADD COLUMN planned_start date,
  ADD COLUMN planned_end   date,
  ADD CONSTRAINT production_orders_plan_dates CHECK (planned_end IS NULL OR (planned_start IS NOT NULL AND planned_end >= planned_start));
CREATE INDEX production_orders_planned_start ON production_orders (company_id, planned_start) WHERE planned_start IS NOT NULL;
