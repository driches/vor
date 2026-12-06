# SQL Query Standard (`sql-query-standard`)

Every query helper MUST specify explicit column projections and apply a bounded `LIMIT` clause.
Avoid `SELECT *` on transactional tables.
