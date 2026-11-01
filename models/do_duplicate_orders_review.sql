-- =====================================================================
-- Review nomor DO duplikat di ws_orders   (READ-ONLY, hanya SELECT)
-- Diuji di : staging_smile5_20260922 (salinan production per 2026-09-22)
-- Untuk production: jalankan di DB production dengan user read-only.
--
-- Duplikat = >1 order aktif (bukan CANCELED=6, belum dihapus) dengan
--            delivery_number yang sama.
--
-- Usulan per order:
--   KEEP            -> dipertahankan. Prioritas: FULFILLED (5) dulu,
--                      lalu id terkecil (order pertama).
--   CANCEL_KANDIDAT -> order kembar yang sebaiknya DIBATALKAN lewat
--                      aplikasi/API (bukan UPDATE langsung), karena
--                      pembatalan order SHIPPED menyangkut stok.
--   CEK_MANUAL      -> order kembar yang sudah FULFILLED (sudah diterima);
--                      tidak bisa sekadar dibatalkan, perlu keputusan bisnis.
--
-- Status: 1 PENDING, 2 CONFIRMED, 3 ALLOCATED, 4 SHIPPED, 5 FULFILLED,
--         6 CANCELED, 7 INDEPENDENT_EXTERMINATION, 8 DRAFT
-- =====================================================================

WITH dup AS (
  SELECT delivery_number
  FROM ws_orders
  WHERE delivery_number IS NOT NULL AND delivery_number <> ''
    AND order_status_id <> 6
    AND deleted_at IS NULL
  GROUP BY delivery_number
  HAVING COUNT(*) > 1
),
ranked AS (
  SELECT
    o.delivery_number,
    o.id            AS order_id,
    o.order_status_id,
    o.customer_id,
    o.vendor_id,
    o.created_at,
    o.created_by,
    o.updated_at,
    CASE WHEN o.metadata LIKE '%"client_key":"biofarma"%' THEN 'biofarma' ELSE 'lainnya' END AS sumber,
    MD5(JSON_EXTRACT(CASE WHEN JSON_VALID(o.metadata) THEN o.metadata END, '$.items')) AS items_hash,
    ROW_NUMBER() OVER (
      PARTITION BY o.delivery_number
      ORDER BY (o.order_status_id = 5) DESC, o.id ASC
    ) AS rn,
    COUNT(*) OVER (PARTITION BY o.delivery_number) AS n_order_aktif
  FROM ws_orders o
  JOIN dup d ON d.delivery_number = o.delivery_number
  WHERE o.order_status_id <> 6
    AND o.deleted_at IS NULL
)
SELECT
  r.delivery_number,
  r.n_order_aktif,
  r.order_id,
  CASE
    WHEN r.rn = 1               THEN 'KEEP'
    WHEN r.order_status_id = 5  THEN 'CEK_MANUAL'
    ELSE                             'CANCEL_KANDIDAT'
  END AS usulan,
  r.order_status_id,
  r.sumber,
  r.customer_id,
  cust.name AS customer_name,
  r.vendor_id,
  r.items_hash,
  r.created_at,
  r.created_by,
  r.updated_at
FROM ranked r
LEFT JOIN ws_entities cust ON cust.id = r.customer_id
ORDER BY r.created_at DESC, r.delivery_number, r.rn;


-- ---------------------------------------------------------------------
-- (Opsional) Ringkasan — ganti SELECT terakhir di atas dengan ini
-- ---------------------------------------------------------------------
-- SELECT sumber,
--        COUNT(DISTINCT delivery_number)                     AS do_dobel,
--        SUM(rn > 1)                                         AS order_kelebihan,
--        SUM(rn > 1 AND order_status_id <> 5)                AS cancel_kandidat,
--        SUM(rn > 1 AND order_status_id = 5)                 AS cek_manual,
--        MIN(created_at) AS paling_awal, MAX(created_at) AS paling_akhir
-- FROM ranked
-- GROUP BY sumber;
