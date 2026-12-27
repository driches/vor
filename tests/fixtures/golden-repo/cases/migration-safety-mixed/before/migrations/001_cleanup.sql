-- Safe index creation baseline
CREATE INDEX IF NOT EXISTS idx_users_email ON users (email);

-- PLANT_ANCHOR: drop-table
-- PLANT_ANCHOR: drop-column
-- PLANT_ANCHOR: truncate
-- PLANT_ANCHOR: not-null
-- PLANT_ANCHOR: safe-not-null
