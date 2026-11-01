-- =====================================================================
-- Review duplikat ws_bmhp_approval_periods (READ-ONLY, hanya SELECT)
-- Database : staging_smile5_20260922
-- Duplikat  = >1 period aktif (deleted_at IS NULL) untuk
--             (program_plan_id, entity_id) yang sama.
--
-- Aturan usulan KEEP (urutan prioritas):
--   1. period dengan data turunan terbanyak (8 tabel anak)
--   2. status tertinggi
--   3. sudah terhubung ke province / signature / submitted
--   4. updated_at terbaru
--   5. id terkecil
--
-- Kolom `usulan`:
--   KEEP              -> dipertahankan
--   DROP_AMAN         -> tidak punya data turunan, aman di-soft-delete
--   DROP_PERLU_MERGE  -> punya data turunan; datanya harus dipindah /
--                        dicek dulu sebelum period ini dihapus
-- =====================================================================

WITH dup_groups AS (
  SELECT program_plan_id, entity_id
  FROM ws_bmhp_approval_periods
  WHERE deleted_at IS NULL
  GROUP BY program_plan_id, entity_id
  HAVING COUNT(*) > 1
),
periods AS (
  SELECT p.*
  FROM ws_bmhp_approval_periods p
  JOIN dup_groups g
    ON g.program_plan_id = p.program_plan_id
   AND g.entity_id       = p.entity_id
  WHERE p.deleted_at IS NULL
),
children AS (
  SELECT
    p.id AS period_id,
    (SELECT COUNT(*) FROM ws_bmhp_planning               x WHERE x.approval_period_id = p.id) AS n_planning,
    (SELECT COUNT(*) FROM ws_bmhp_approval_logs          x WHERE x.approval_period_id = p.id) AS n_logs,
    (SELECT COUNT(*) FROM ws_bmhp_approval_signature     x WHERE x.approval_period_id = p.id) AS n_signature,
    (SELECT COUNT(*) FROM ws_bmhp_desk_results           x WHERE x.approval_period_id = p.id) AS n_desk_results,
    (SELECT COUNT(*) FROM ws_bmhp_material_calculations  x WHERE x.approval_period_id = p.id) AS n_material_calc,
    (SELECT COUNT(*) FROM ws_bmhp_revision_notifications x WHERE x.approval_period_id = p.id) AS n_revision_notif,
    (SELECT COUNT(*) FROM ws_bmhp_screening_completions  x WHERE x.approval_period_id = p.id) AS n_screening,
    (SELECT COUNT(*) FROM ws_bmhp_stock_recaps           x WHERE x.approval_period_id = p.id) AS n_stock_recaps
  FROM periods p
),
ranked AS (
  SELECT
    p.program_plan_id,
    wpp.year,
    p.entity_id,
    e.name AS entity_name,
    p.id   AS period_id,
    p.status,
    p.current_step,
    p.approval_period_province_id,
    p.approval_signature_id,
    p.submitted_at,
    p.remaining_stock_date,
    p.created_at,
    p.created_by,
    p.updated_at,
    c.n_planning, c.n_logs, c.n_signature, c.n_desk_results,
    c.n_material_calc, c.n_revision_notif, c.n_screening, c.n_stock_recaps,
    ( c.n_planning + c.n_logs + c.n_signature + c.n_desk_results
    + c.n_material_calc + c.n_revision_notif + c.n_screening + c.n_stock_recaps
    ) AS total_children,
    ROW_NUMBER() OVER (
      PARTITION BY p.program_plan_id, p.entity_id
      ORDER BY
        ( c.n_planning + c.n_logs + c.n_signature + c.n_desk_results
        + c.n_material_calc + c.n_revision_notif + c.n_screening + c.n_stock_recaps
        ) DESC,
        p.status DESC,
        (p.approval_period_province_id IS NOT NULL
         OR p.approval_signature_id    IS NOT NULL
         OR p.submitted_at             IS NOT NULL) DESC,
        p.updated_at DESC,
        p.id ASC
    ) AS rn,
    COUNT(*) OVER (PARTITION BY p.program_plan_id, p.entity_id) AS rows_in_group
  FROM periods p
  JOIN children c              ON c.period_id = p.id
  LEFT JOIN ws_program_plans wpp ON wpp.id = p.program_plan_id
  LEFT JOIN ws_entities e        ON e.global_id = p.entity_id AND e.program_id = wpp.program_id
)
SELECT
  year,
  program_plan_id,
  entity_id,
  entity_name,
  period_id,
  CASE
    WHEN rn = 1              THEN 'KEEP'
    WHEN total_children = 0  THEN 'DROP_AMAN'
    ELSE                          'DROP_PERLU_MERGE'
  END AS usulan,
  status,
  current_step,
  approval_period_province_id,
  approval_signature_id,
  submitted_at,
  remaining_stock_date,
  total_children,
  n_planning, n_logs, n_signature, n_desk_results,
  n_material_calc, n_revision_notif, n_screening, n_stock_recaps,
  created_at,
  created_by,
  updated_at
FROM ranked
ORDER BY year, entity_name, rn;


-- ---------------------------------------------------------------------
-- (Opsional) Ringkasan per kategori usulan
-- Jalankan terpisah: ganti SELECT terakhir di atas dengan ini
-- ---------------------------------------------------------------------
-- SELECT year,
--        SUM(rn = 1)                         AS keep_rows,
--        SUM(rn > 1 AND total_children = 0)  AS drop_aman,
--        SUM(rn > 1 AND total_children > 0)  AS drop_perlu_merge
-- FROM ranked
-- GROUP BY year
-- ORDER BY year;
