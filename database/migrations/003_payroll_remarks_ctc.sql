-- ============================================================
-- Migration 003 — Payslip remarks + CTC snapshot on payroll rows
-- ============================================================
-- remarks     : free text entered in Run Payroll → Edit, printed at the bottom of
--               the payslip (e.g. to explain a deduction).
-- ctc_monthly : the employee's monthly CTC (gross + employer PF) at the time the
--               payroll was processed, shown in the payslip header.
--
-- Apply: mysql -u root -p payroll_db < database/migrations/003_payroll_remarks_ctc.sql
-- Safe to re-run.
-- ============================================================

USE payroll_db;

SET @c1 := (SELECT COUNT(*) FROM information_schema.COLUMNS
            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'payroll' AND COLUMN_NAME = 'remarks');
SET @s1 := IF(@c1 = 0, 'ALTER TABLE payroll ADD COLUMN remarks TEXT NULL AFTER employer_esic', 'SELECT 1');
PREPARE st FROM @s1; EXECUTE st; DEALLOCATE PREPARE st;

SET @c2 := (SELECT COUNT(*) FROM information_schema.COLUMNS
            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'payroll' AND COLUMN_NAME = 'ctc_monthly');
SET @s2 := IF(@c2 = 0, 'ALTER TABLE payroll ADD COLUMN ctc_monthly DECIMAL(14,2) NULL AFTER employer_esic', 'SELECT 1');
PREPARE st FROM @s2; EXECUTE st; DEALLOCATE PREPARE st;
