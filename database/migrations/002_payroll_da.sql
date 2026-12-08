-- ============================================================
-- Migration 002 — Dearness Allowance (DA / VDA) on payroll rows
-- ============================================================
-- MP minimum wages are notified as Basic + VDA, and under the Labour Codes
-- "wages" = Basic + DA + retaining allowance. Payroll therefore needs to carry
-- DA as its own earning so PF wages and minimum-wage checks can use it.
--
-- Apply: mysql -u root -p payroll_db < database/migrations/002_payroll_da.sql
-- Safe to re-run.
-- ============================================================

USE payroll_db;

SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS
             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'payroll' AND COLUMN_NAME = 'da');
SET @sql := IF(@col = 0,
  'ALTER TABLE payroll ADD COLUMN da DECIMAL(14,2) DEFAULT 0.00 AFTER basic_salary',
  'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
