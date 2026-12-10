-- 0001_flat_sales.sql: the messy sales spreadsheet, loaded as it is.
--
-- Stockroom's first customer sent a year of sales (calendar 2025) as one flat
-- spreadsheet: one row per order line, with the customer's details and the
-- product's details typed again on every row. This migration loads it,
-- unchanged, into a separate "staging" schema so we can study its problems
-- (update, insert and delete anomalies) before designing proper tables in 0002.
--
-- Deliberate problems in the data, used by this step's anomaly queries:
--   * Lakeside Grocers moved from Lahore to Islamabad on 2025-07-01, so its
--     rows disagree about its city (update anomaly).
--   * Hilltop Pharmacy has exactly one order line, and it is the only sale of
--     the Cold-Chain Temperature Logger (delete anomaly).
--   * Three rows list two products in one cell, with the quantity and unit
--     price left blank and only a line total (breaks first normal form).
--   * Thermal Receipt Paper went from 24.00 to 26.50 on 2025-07-01, so its
--     price differs between rows. That one is real history, not an error.
-- Prices are in US dollars. No company (org_id) yet: that arrives in 0002.
-- The runner wraps this whole file in one transaction, so it applies fully or
-- not at all.

create schema staging;

create table staging.flat_sales (
  row_no           integer primary key,    -- the spreadsheet's row number, so we can point at a row
  order_number     text not null,          -- e.g. SO-1001; repeats on every line of the same order
  order_date       date not null,
  customer_name    text not null,          -- typed again on every row...
  customer_email   text not null,          -- ...along with the email...
  customer_city    text not null,          -- ...and the city
  product_name     text not null,          -- usually one product, sometimes several in one cell
  product_category text not null,
  unit_price       numeric(10, 2),         -- blank (null) when the cell holds several products
  quantity         integer,                -- blank (null) when the cell holds several products
  line_total       numeric(10, 2) not null -- what the spreadsheet says this row was worth
);

comment on table staging.flat_sales is
  'Step 5: the original flat sales spreadsheet for 2025, one row per order line. Read-only teaching data; never update it.';

insert into staging.flat_sales
  (row_no, order_number, order_date, customer_name, customer_email, customer_city,
   product_name, product_category, unit_price, quantity, line_total)
values
  (1, 'SO-1001', '2025-01-03', 'Metro Hardware Supplies', 'buyer@metrohardware.example', 'Karachi', 'POS Cash Drawer', 'Hardware', 129.00, 4, 516.00),
  (2, 'SO-1001', '2025-01-03', 'Metro Hardware Supplies', 'buyer@metrohardware.example', 'Karachi', 'Packing Tape 48mm (case of 36)', 'Packaging', 42.00, 17, 714.00),
  (3, 'SO-1002', '2025-01-06', 'Crescent Pharmacy', 'purchasing@crescentpharmacy.example', 'Karachi', 'Disposable Nitrile Gloves (box of 100)', 'Hygiene', 8.75, 15, 131.25),
  (4, 'SO-1002', '2025-01-06', 'Crescent Pharmacy', 'purchasing@crescentpharmacy.example', 'Karachi', 'Thermal Receipt Paper 80mm (box of 50)', 'Paper & Labels', 24.00, 4, 96.00),
  (5, 'SO-1002', '2025-01-06', 'Crescent Pharmacy', 'purchasing@crescentpharmacy.example', 'Karachi', 'Hand Sanitizer 5L', 'Hygiene', 18.00, 20, 360.00),
  (6, 'SO-1003', '2025-01-10', 'Lakeside Grocers', 'orders@lakesidegrocers.example', 'Lahore', 'Thermal Receipt Paper 80mm (box of 50)', 'Paper & Labels', 24.00, 10, 240.00),
  (7, 'SO-1004', '2025-02-15', 'Green Valley Mart', 'accounts@greenvalleymart.example', 'Faisalabad', 'Thermal Receipt Paper 80mm (box of 50)', 'Paper & Labels', 24.00, 12, 288.00),
  (8, 'SO-1004', '2025-02-15', 'Green Valley Mart', 'accounts@greenvalleymart.example', 'Faisalabad', 'USB Barcode Scanner', 'Hardware', 89.00, 3, 267.00),
  (9, 'SO-1004', '2025-02-15', 'Green Valley Mart', 'accounts@greenvalleymart.example', 'Faisalabad', 'Disposable Nitrile Gloves (box of 100)', 'Hygiene', 8.75, 11, 96.25),
  (10, 'SO-1005', '2025-02-18', 'Lakeside Grocers', 'orders@lakesidegrocers.example', 'Lahore', 'Shipping Boxes Medium (bundle of 25)', 'Packaging', 31.00, 3, 93.00),
  (11, 'SO-1005', '2025-02-18', 'Lakeside Grocers', 'orders@lakesidegrocers.example', 'Lahore', 'Shelf Price Labels (roll of 1000)', 'Paper & Labels', 9.50, 11, 104.50),
  (12, 'SO-1005', '2025-02-18', 'Lakeside Grocers', 'orders@lakesidegrocers.example', 'Lahore', 'Packing Tape 48mm (case of 36)', 'Packaging', 42.00, 4, 168.00),
  (13, 'SO-1006', '2025-02-25', 'Sunrise Bakery', 'hello@sunrisebakery.example', 'Lahore', 'Shipping Boxes Medium (bundle of 25)', 'Packaging', 31.00, 5, 155.00),
  (14, 'SO-1006', '2025-02-25', 'Sunrise Bakery', 'hello@sunrisebakery.example', 'Lahore', 'Thermal Receipt Paper 80mm (box of 50)', 'Paper & Labels', 24.00, 12, 288.00),
  (15, 'SO-1007', '2025-03-04', 'Sunrise Bakery', 'hello@sunrisebakery.example', 'Lahore', 'Packing Tape 48mm (case of 36), Shipping Boxes Medium (bundle of 25)', 'Packaging', null, null, 438.00),
  (16, 'SO-1007', '2025-03-04', 'Sunrise Bakery', 'hello@sunrisebakery.example', 'Lahore', 'Thermal Receipt Paper 80mm (box of 50)', 'Paper & Labels', 24.00, 8, 192.00),
  (17, 'SO-1008', '2025-03-21', 'Sunrise Bakery', 'hello@sunrisebakery.example', 'Lahore', 'Packing Tape 48mm (case of 36)', 'Packaging', 42.00, 14, 588.00),
  (18, 'SO-1008', '2025-03-21', 'Sunrise Bakery', 'hello@sunrisebakery.example', 'Lahore', 'Disposable Nitrile Gloves (box of 100)', 'Hygiene', 8.75, 3, 26.25),
  (19, 'SO-1009', '2025-03-29', 'Metro Hardware Supplies', 'buyer@metrohardware.example', 'Karachi', 'Thermal Label Printer', 'Hardware', 215.00, 3, 645.00),
  (20, 'SO-1009', '2025-03-29', 'Metro Hardware Supplies', 'buyer@metrohardware.example', 'Karachi', 'USB Barcode Scanner', 'Hardware', 89.00, 3, 267.00),
  (21, 'SO-1010', '2025-04-01', 'Crescent Pharmacy', 'purchasing@crescentpharmacy.example', 'Karachi', 'Disposable Nitrile Gloves (box of 100)', 'Hygiene', 8.75, 16, 140.00),
  (22, 'SO-1010', '2025-04-01', 'Crescent Pharmacy', 'purchasing@crescentpharmacy.example', 'Karachi', 'Hand Sanitizer 5L', 'Hygiene', 18.00, 7, 126.00),
  (23, 'SO-1011', '2025-04-11', 'Crescent Pharmacy', 'purchasing@crescentpharmacy.example', 'Karachi', 'Thermal Receipt Paper 80mm (box of 50)', 'Paper & Labels', 24.00, 6, 144.00),
  (24, 'SO-1011', '2025-04-11', 'Crescent Pharmacy', 'purchasing@crescentpharmacy.example', 'Karachi', 'Shelf Price Labels (roll of 1000)', 'Paper & Labels', 9.50, 7, 66.50),
  (25, 'SO-1011', '2025-04-11', 'Crescent Pharmacy', 'purchasing@crescentpharmacy.example', 'Karachi', 'Disposable Nitrile Gloves (box of 100)', 'Hygiene', 8.75, 5, 43.75),
  (26, 'SO-1012', '2025-04-29', 'Sunrise Bakery', 'hello@sunrisebakery.example', 'Lahore', 'Packing Tape 48mm (case of 36)', 'Packaging', 42.00, 14, 588.00),
  (27, 'SO-1013', '2025-05-08', 'Green Valley Mart', 'accounts@greenvalleymart.example', 'Faisalabad', 'Shipping Boxes Medium (bundle of 25)', 'Packaging', 31.00, 16, 496.00),
  (28, 'SO-1013', '2025-05-08', 'Green Valley Mart', 'accounts@greenvalleymart.example', 'Faisalabad', 'Thermal Receipt Paper 80mm (box of 50)', 'Paper & Labels', 24.00, 14, 336.00),
  (29, 'SO-1014', '2025-05-21', 'Green Valley Mart', 'accounts@greenvalleymart.example', 'Faisalabad', 'Shipping Boxes Medium (bundle of 25)', 'Packaging', 31.00, 4, 124.00),
  (30, 'SO-1014', '2025-05-21', 'Green Valley Mart', 'accounts@greenvalleymart.example', 'Faisalabad', 'Disposable Nitrile Gloves (box of 100)', 'Hygiene', 8.75, 17, 148.75),
  (31, 'SO-1015', '2025-05-24', 'Metro Hardware Supplies', 'buyer@metrohardware.example', 'Karachi', 'Thermal Label Printer', 'Hardware', 215.00, 1, 215.00),
  (32, 'SO-1015', '2025-05-24', 'Metro Hardware Supplies', 'buyer@metrohardware.example', 'Karachi', 'Packing Tape 48mm (case of 36)', 'Packaging', 42.00, 19, 798.00),
  (33, 'SO-1015', '2025-05-24', 'Metro Hardware Supplies', 'buyer@metrohardware.example', 'Karachi', 'USB Barcode Scanner', 'Hardware', 89.00, 1, 89.00),
  (34, 'SO-1016', '2025-05-25', 'Metro Hardware Supplies', 'buyer@metrohardware.example', 'Karachi', 'Thermal Label Printer', 'Hardware', 215.00, 2, 430.00),
  (35, 'SO-1016', '2025-05-25', 'Metro Hardware Supplies', 'buyer@metrohardware.example', 'Karachi', 'POS Cash Drawer', 'Hardware', 129.00, 3, 387.00),
  (36, 'SO-1017', '2025-06-07', 'Green Valley Mart', 'accounts@greenvalleymart.example', 'Faisalabad', 'USB Barcode Scanner', 'Hardware', 89.00, 1, 89.00),
  (37, 'SO-1018', '2025-06-09', 'Metro Hardware Supplies', 'buyer@metrohardware.example', 'Karachi', 'Packing Tape 48mm (case of 36)', 'Packaging', 42.00, 13, 546.00),
  (38, 'SO-1018', '2025-06-09', 'Metro Hardware Supplies', 'buyer@metrohardware.example', 'Karachi', 'POS Cash Drawer', 'Hardware', 129.00, 1, 129.00),
  (39, 'SO-1018', '2025-06-09', 'Metro Hardware Supplies', 'buyer@metrohardware.example', 'Karachi', 'USB Barcode Scanner', 'Hardware', 89.00, 2, 178.00),
  (40, 'SO-1019', '2025-06-12', 'Green Valley Mart', 'accounts@greenvalleymart.example', 'Faisalabad', 'Shipping Boxes Medium (bundle of 25)', 'Packaging', 31.00, 6, 186.00),
  (41, 'SO-1019', '2025-06-12', 'Green Valley Mart', 'accounts@greenvalleymart.example', 'Faisalabad', 'Disposable Nitrile Gloves (box of 100)', 'Hygiene', 8.75, 3, 26.25),
  (42, 'SO-1020', '2025-06-18', 'Hilltop Pharmacy', 'store@hilltoppharmacy.example', 'Peshawar', 'Cold-Chain Temperature Logger', 'Hardware', 64.00, 2, 128.00),
  (43, 'SO-1021', '2025-07-01', 'Lakeside Grocers', 'orders@lakesidegrocers.example', 'Islamabad', 'Shipping Boxes Medium (bundle of 25)', 'Packaging', 31.00, 8, 248.00),
  (44, 'SO-1021', '2025-07-01', 'Lakeside Grocers', 'orders@lakesidegrocers.example', 'Islamabad', 'POS Cash Drawer', 'Hardware', 129.00, 4, 516.00),
  (45, 'SO-1022', '2025-07-05', 'Lakeside Grocers', 'orders@lakesidegrocers.example', 'Islamabad', 'USB Barcode Scanner', 'Hardware', 89.00, 2, 178.00),
  (46, 'SO-1022', '2025-07-05', 'Lakeside Grocers', 'orders@lakesidegrocers.example', 'Islamabad', 'Thermal Receipt Paper 80mm (box of 50)', 'Paper & Labels', 26.50, 15, 397.50),
  (47, 'SO-1022', '2025-07-05', 'Lakeside Grocers', 'orders@lakesidegrocers.example', 'Islamabad', 'POS Cash Drawer', 'Hardware', 129.00, 4, 516.00),
  (48, 'SO-1023', '2025-07-09', 'Metro Hardware Supplies', 'buyer@metrohardware.example', 'Karachi', 'Thermal Label Printer', 'Hardware', 215.00, 3, 645.00),
  (49, 'SO-1024', '2025-07-28', 'Crescent Pharmacy', 'purchasing@crescentpharmacy.example', 'Karachi', 'Disposable Nitrile Gloves (box of 100)', 'Hygiene', 8.75, 7, 61.25),
  (50, 'SO-1024', '2025-07-28', 'Crescent Pharmacy', 'purchasing@crescentpharmacy.example', 'Karachi', 'Hand Sanitizer 5L', 'Hygiene', 18.00, 18, 324.00),
  (51, 'SO-1025', '2025-08-12', 'Green Valley Mart', 'accounts@greenvalleymart.example', 'Faisalabad', 'USB Barcode Scanner + Shelf Price Labels (roll of 1000)', 'Hardware, Paper & Labels', null, null, 413.00),
  (52, 'SO-1026', '2025-08-14', 'Lakeside Grocers', 'orders@lakesidegrocers.example', 'Islamabad', 'Packing Tape 48mm (case of 36)', 'Packaging', 42.00, 13, 546.00),
  (53, 'SO-1026', '2025-08-14', 'Lakeside Grocers', 'orders@lakesidegrocers.example', 'Islamabad', 'Shipping Boxes Medium (bundle of 25)', 'Packaging', 31.00, 9, 279.00),
  (54, 'SO-1027', '2025-08-21', 'Sunrise Bakery', 'hello@sunrisebakery.example', 'Lahore', 'Thermal Receipt Paper 80mm (box of 50)', 'Paper & Labels', 26.50, 10, 265.00),
  (55, 'SO-1028', '2025-08-29', 'Sunrise Bakery', 'hello@sunrisebakery.example', 'Lahore', 'Disposable Nitrile Gloves (box of 100)', 'Hygiene', 8.75, 16, 140.00),
  (56, 'SO-1028', '2025-08-29', 'Sunrise Bakery', 'hello@sunrisebakery.example', 'Lahore', 'Packing Tape 48mm (case of 36)', 'Packaging', 42.00, 13, 546.00),
  (57, 'SO-1029', '2025-09-07', 'Green Valley Mart', 'accounts@greenvalleymart.example', 'Faisalabad', 'Shipping Boxes Medium (bundle of 25)', 'Packaging', 31.00, 12, 372.00),
  (58, 'SO-1029', '2025-09-07', 'Green Valley Mart', 'accounts@greenvalleymart.example', 'Faisalabad', 'Thermal Receipt Paper 80mm (box of 50)', 'Paper & Labels', 26.50, 15, 397.50),
  (59, 'SO-1030', '2025-09-20', 'Crescent Pharmacy', 'purchasing@crescentpharmacy.example', 'Karachi', 'Disposable Nitrile Gloves (box of 100); Hand Sanitizer 5L', 'Hygiene', null, null, 97.75),
  (60, 'SO-1030', '2025-09-20', 'Crescent Pharmacy', 'purchasing@crescentpharmacy.example', 'Karachi', 'Shelf Price Labels (roll of 1000)', 'Paper & Labels', 9.50, 16, 152.00),
  (61, 'SO-1031', '2025-09-30', 'Crescent Pharmacy', 'purchasing@crescentpharmacy.example', 'Karachi', 'Shelf Price Labels (roll of 1000)', 'Paper & Labels', 9.50, 7, 66.50),
  (62, 'SO-1031', '2025-09-30', 'Crescent Pharmacy', 'purchasing@crescentpharmacy.example', 'Karachi', 'Thermal Receipt Paper 80mm (box of 50)', 'Paper & Labels', 26.50, 17, 450.50),
  (63, 'SO-1032', '2025-10-03', 'Lakeside Grocers', 'orders@lakesidegrocers.example', 'Islamabad', 'Thermal Receipt Paper 80mm (box of 50)', 'Paper & Labels', 26.50, 15, 397.50),
  (64, 'SO-1033', '2025-10-17', 'Lakeside Grocers', 'orders@lakesidegrocers.example', 'Islamabad', 'POS Cash Drawer', 'Hardware', 129.00, 4, 516.00),
  (65, 'SO-1034', '2025-10-29', 'Crescent Pharmacy', 'purchasing@crescentpharmacy.example', 'Karachi', 'Thermal Receipt Paper 80mm (box of 50)', 'Paper & Labels', 26.50, 10, 265.00),
  (66, 'SO-1034', '2025-10-29', 'Crescent Pharmacy', 'purchasing@crescentpharmacy.example', 'Karachi', 'Hand Sanitizer 5L', 'Hygiene', 18.00, 11, 198.00),
  (67, 'SO-1035', '2025-11-02', 'Lakeside Grocers', 'orders@lakesidegrocers.example', 'Islamabad', 'Thermal Receipt Paper 80mm (box of 50)', 'Paper & Labels', 26.50, 9, 238.50),
  (68, 'SO-1035', '2025-11-02', 'Lakeside Grocers', 'orders@lakesidegrocers.example', 'Islamabad', 'Shipping Boxes Medium (bundle of 25)', 'Packaging', 31.00, 19, 589.00),
  (69, 'SO-1035', '2025-11-02', 'Lakeside Grocers', 'orders@lakesidegrocers.example', 'Islamabad', 'USB Barcode Scanner', 'Hardware', 89.00, 2, 178.00),
  (70, 'SO-1036', '2025-11-09', 'Sunrise Bakery', 'hello@sunrisebakery.example', 'Lahore', 'Disposable Nitrile Gloves (box of 100)', 'Hygiene', 8.75, 15, 131.25),
  (71, 'SO-1036', '2025-11-09', 'Sunrise Bakery', 'hello@sunrisebakery.example', 'Lahore', 'Packing Tape 48mm (case of 36)', 'Packaging', 42.00, 7, 294.00),
  (72, 'SO-1037', '2025-11-17', 'Metro Hardware Supplies', 'buyer@metrohardware.example', 'Karachi', 'Thermal Label Printer', 'Hardware', 215.00, 2, 430.00),
  (73, 'SO-1037', '2025-11-17', 'Metro Hardware Supplies', 'buyer@metrohardware.example', 'Karachi', 'Packing Tape 48mm (case of 36)', 'Packaging', 42.00, 13, 546.00),
  (74, 'SO-1038', '2025-11-20', 'Sunrise Bakery', 'hello@sunrisebakery.example', 'Lahore', 'Shipping Boxes Medium (bundle of 25)', 'Packaging', 31.00, 17, 527.00),
  (75, 'SO-1039', '2025-12-21', 'Lakeside Grocers', 'orders@lakesidegrocers.example', 'Islamabad', 'POS Cash Drawer', 'Hardware', 129.00, 2, 258.00),
  (76, 'SO-1039', '2025-12-21', 'Lakeside Grocers', 'orders@lakesidegrocers.example', 'Islamabad', 'Thermal Receipt Paper 80mm (box of 50)', 'Paper & Labels', 26.50, 15, 397.50),
  (77, 'SO-1039', '2025-12-21', 'Lakeside Grocers', 'orders@lakesidegrocers.example', 'Islamabad', 'Packing Tape 48mm (case of 36)', 'Packaging', 42.00, 10, 420.00),
  (78, 'SO-1040', '2025-12-24', 'Crescent Pharmacy', 'purchasing@crescentpharmacy.example', 'Karachi', 'Hand Sanitizer 5L', 'Hygiene', 18.00, 6, 108.00),
  (79, 'SO-1040', '2025-12-24', 'Crescent Pharmacy', 'purchasing@crescentpharmacy.example', 'Karachi', 'Disposable Nitrile Gloves (box of 100)', 'Hygiene', 8.75, 6, 52.50),
  (80, 'SO-1040', '2025-12-24', 'Crescent Pharmacy', 'purchasing@crescentpharmacy.example', 'Karachi', 'Thermal Receipt Paper 80mm (box of 50)', 'Paper & Labels', 26.50, 16, 424.00),
  (81, 'SO-1041', '2025-12-28', 'Green Valley Mart', 'accounts@greenvalleymart.example', 'Faisalabad', 'Disposable Nitrile Gloves (box of 100)', 'Hygiene', 8.75, 8, 70.00),
  (82, 'SO-1042', '2025-12-30', 'Lakeside Grocers', 'orders@lakesidegrocers.example', 'Islamabad', 'Shipping Boxes Medium (bundle of 25)', 'Packaging', 31.00, 11, 341.00),
  (83, 'SO-1042', '2025-12-30', 'Lakeside Grocers', 'orders@lakesidegrocers.example', 'Islamabad', 'POS Cash Drawer', 'Hardware', 129.00, 4, 516.00);
