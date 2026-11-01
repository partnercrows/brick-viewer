-- =====================================================================
-- CLEANUP duplikat ws_bmhp_approval_periods  (SOFT DELETE)  — v2
-- Database : staging_smile5_20260922   (MySQL 8.0)
-- Dibuat   : 2026-09-28, dari hasil bmhp_duplicate_approval_periods_review.sql
--
-- v2: TANPA variabel sesi (@ids dsb). Versi 1 gagal diam-diam karena
--     @ids kosong di sesi eksekusi, sehingga 0 baris ter-backup / ter-update.
--     Sekarang semua ID ditulis langsung, jadi setiap statement bisa
--     dijalankan sendiri-sendiri di tool apa pun (DBeaver, Workbench, dll).
--
-- Yang dilakukan:
--   Soft-delete 118 period duplikat berkategori DROP_AMAN
--   (tidak punya data turunan di 8 tabel anak). Period KEEP tidak disentuh.
--
-- Cara pakai: jalankan LANGKAH 1 s/d 4 berurutan, satu statement per kali.
-- =====================================================================


-- ---------------------------------------------------------------------
-- LANGKAH 1. BACKUP
-- Tabel ws_bmhp_approval_periods_bak_20260928 sudah ada (kosong, dari
-- percobaan pertama), jadi cukup INSERT.
-- Harapan: 118 rows affected.
-- ---------------------------------------------------------------------
INSERT INTO staging_smile5_20260922.ws_bmhp_approval_periods_bak_20260928
SELECT *
FROM staging_smile5_20260922.ws_bmhp_approval_periods
WHERE id IN (
  18, 20, 22, 24, 26, 28, 30, 32, 34, 35, 38, 40, 42, 44, 47, 49, 53, 57, 60, 64,
  66, 68, 70, 72, 76, 78, 81, 83, 85, 88, 91, 94, 96, 100, 103, 105, 108, 110, 112, 114,
  116, 118, 120, 123, 125, 127, 129, 131, 135, 140, 144, 149, 154, 156, 160, 164, 166, 169, 174, 176,
  180, 182, 190, 192, 194, 198, 208, 213, 231, 248, 255, 269, 274, 279, 289, 297, 300, 309, 316, 321,
  334, 340, 348, 354, 357, 369, 384, 415, 428, 455, 458, 463, 469, 483, 489, 501, 515, 537, 541, 556,
  566, 570, 573, 577, 599, 632, 648, 650, 668, 760, 762, 764, 835, 847, 881, 942, 970, 974
);


-- ---------------------------------------------------------------------
-- LANGKAH 2. UPDATE (soft delete)
-- Satu statement = otomatis atomic (semua atau tidak sama sekali).
-- Guard: masih aktif, tanpa data turunan, dan pasangan KEEP-nya masih aktif.
-- Harapan: 118 rows affected.
-- ---------------------------------------------------------------------
UPDATE staging_smile5_20260922.ws_bmhp_approval_periods p
JOIN (
  SELECT DISTINCT program_plan_id, entity_id
  FROM staging_smile5_20260922.ws_bmhp_approval_periods
  WHERE deleted_at IS NULL
    AND id NOT IN (
      18, 20, 22, 24, 26, 28, 30, 32, 34, 35, 38, 40, 42, 44, 47, 49, 53, 57, 60, 64,
      66, 68, 70, 72, 76, 78, 81, 83, 85, 88, 91, 94, 96, 100, 103, 105, 108, 110, 112, 114,
      116, 118, 120, 123, 125, 127, 129, 131, 135, 140, 144, 149, 154, 156, 160, 164, 166, 169, 174, 176,
      180, 182, 190, 192, 194, 198, 208, 213, 231, 248, 255, 269, 274, 279, 289, 297, 300, 309, 316, 321,
      334, 340, 348, 354, 357, 369, 384, 415, 428, 455, 458, 463, 469, 483, 489, 501, 515, 537, 541, 556,
      566, 570, 573, 577, 599, 632, 648, 650, 668, 760, 762, 764, 835, 847, 881, 942, 970, 974
    )
) k
  ON k.program_plan_id = p.program_plan_id
 AND k.entity_id       = p.entity_id
SET p.deleted_at = NOW()
WHERE p.id IN (
    18, 20, 22, 24, 26, 28, 30, 32, 34, 35, 38, 40, 42, 44, 47, 49, 53, 57, 60, 64,
    66, 68, 70, 72, 76, 78, 81, 83, 85, 88, 91, 94, 96, 100, 103, 105, 108, 110, 112, 114,
    116, 118, 120, 123, 125, 127, 129, 131, 135, 140, 144, 149, 154, 156, 160, 164, 166, 169, 174, 176,
    180, 182, 190, 192, 194, 198, 208, 213, 231, 248, 255, 269, 274, 279, 289, 297, 300, 309, 316, 321,
    334, 340, 348, 354, 357, 369, 384, 415, 428, 455, 458, 463, 469, 483, 489, 501, 515, 537, 541, 556,
    566, 570, 573, 577, 599, 632, 648, 650, 668, 760, 762, 764, 835, 847, 881, 942, 970, 974
  )
  AND p.deleted_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM staging_smile5_20260922.ws_bmhp_planning               x WHERE x.approval_period_id = p.id)
  AND NOT EXISTS (SELECT 1 FROM staging_smile5_20260922.ws_bmhp_approval_logs          x WHERE x.approval_period_id = p.id)
  AND NOT EXISTS (SELECT 1 FROM staging_smile5_20260922.ws_bmhp_approval_signature     x WHERE x.approval_period_id = p.id)
  AND NOT EXISTS (SELECT 1 FROM staging_smile5_20260922.ws_bmhp_desk_results           x WHERE x.approval_period_id = p.id)
  AND NOT EXISTS (SELECT 1 FROM staging_smile5_20260922.ws_bmhp_material_calculations  x WHERE x.approval_period_id = p.id)
  AND NOT EXISTS (SELECT 1 FROM staging_smile5_20260922.ws_bmhp_revision_notifications x WHERE x.approval_period_id = p.id)
  AND NOT EXISTS (SELECT 1 FROM staging_smile5_20260922.ws_bmhp_screening_completions  x WHERE x.approval_period_id = p.id)
  AND NOT EXISTS (SELECT 1 FROM staging_smile5_20260922.ws_bmhp_stock_recaps           x WHERE x.approval_period_id = p.id);


-- ---------------------------------------------------------------------
-- LANGKAH 3. VERIFIKASI
-- ---------------------------------------------------------------------

-- 3a. Sisa duplikat aktif — harapan: 0 baris
SELECT program_plan_id, entity_id, COUNT(*) AS n, GROUP_CONCAT(id) AS ids
FROM staging_smile5_20260922.ws_bmhp_approval_periods
WHERE deleted_at IS NULL
GROUP BY program_plan_id, entity_id
HAVING n > 1;

-- 3b. Aceh Barat (entity 10903, plan 2027) — harapan: 761 aktif, 762 terisi deleted_at
SELECT id, program_plan_id, entity_id, status, deleted_at
FROM staging_smile5_20260922.ws_bmhp_approval_periods
WHERE entity_id = 10903 AND program_plan_id = 13;

-- 3c. Replikasi query endpoint GET /bmhp-approval untuk entity 10903
--     harapan: 2026, 2027, 2033 masing-masing SEKALI
SELECT wpp.id, wpp.year, wbap.id AS period_id, wbap.status
FROM staging_smile5_20260922.ws_program_plans wpp
LEFT JOIN staging_smile5_20260922.ws_bmhp_approval_periods wbap
  ON wbap.program_plan_id = wpp.id
 AND wbap.entity_id = 10903
 AND wbap.deleted_at IS NULL
WHERE wpp.deleted_at IS NULL AND wpp.approach_id = 4
  AND wpp.program_id = 9 AND wpp.status = 1
  AND EXISTS (SELECT 1 FROM staging_smile5_20260922.bmhp_examinations be
              WHERE be.program_plan_id = wpp.id AND be.deleted_at IS NULL)
ORDER BY wpp.year;


-- =====================================================================
-- LANGKAH 4 (HANYA JIKA PERLU MEMBATALKAN)
-- Mengembalikan 118 baris ke kondisi semula dari tabel backup.
-- =====================================================================
-- UPDATE staging_smile5_20260922.ws_bmhp_approval_periods p
-- JOIN staging_smile5_20260922.ws_bmhp_approval_periods_bak_20260928 b ON b.id = p.id
-- SET p.deleted_at = b.deleted_at,
--     p.deleted_by = b.deleted_by,
--     p.updated_at = b.updated_at;
