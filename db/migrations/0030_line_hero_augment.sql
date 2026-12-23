-- Inferred from the Master+ election sample. NULL means insufficient evidence.
-- IF NOT EXISTS because this shipped briefly as 0028_line_hero_augment.sql on a
-- branch: a database that applied it under that name already has the column, and
-- the runner tracks files by name, so it will run this one again.
ALTER TABLE comp_lines ADD COLUMN IF NOT EXISTS hero_augment_unit text;
