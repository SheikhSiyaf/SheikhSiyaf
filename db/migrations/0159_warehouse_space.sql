-- Warehouse space (square metres): a warehouse has a total and a usable area, an item says how much floor it takes per unit,
-- and the occupancy is worked out from the stock the warehouse already holds (item_stock). Nothing here posts to the ledger.
-- The columns ride on the row-level security, the audit trigger and the item stock rules of the tables they sit on.

ALTER TABLE warehouses
  ADD COLUMN area_sqm        numeric(12,2),
  ADD COLUMN usable_area_sqm numeric(12,2),
  ADD CONSTRAINT warehouses_area_ok CHECK (area_sqm IS NULL OR area_sqm >= 0),
  ADD CONSTRAINT warehouses_usable_area_ok CHECK (usable_area_sqm IS NULL OR (usable_area_sqm >= 0 AND area_sqm IS NOT NULL AND usable_area_sqm <= area_sqm));

ALTER TABLE items
  ADD COLUMN sqm_per_unit numeric(12,4),
  ADD CONSTRAINT items_sqm_per_unit_ok CHECK (sqm_per_unit IS NULL OR sqm_per_unit >= 0);
