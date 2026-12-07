-- 0128 Each document line can carry an Arabic description and a unit (owner's request, 2026-12-07).
-- Both are optional text shown on the PDF; neither is in the ZATCA XML. Old lines simply have none.
ALTER TABLE document_lines ADD COLUMN description_ar text CHECK (description_ar IS NULL OR length(description_ar) <= 500);
ALTER TABLE document_lines ADD COLUMN unit text CHECK (unit IS NULL OR length(unit) <= 20);
