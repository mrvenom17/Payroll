-- ============================================================
-- Migration 004 — FnF: salary & expense payable, settlement letter
-- ============================================================
-- salary_payable  : unpaid salary for the final period (entered / edited by HR)
-- expense_payable : pending expense reimbursements
-- letter_text     : editable full & final settlement letter for the employee
--
-- Apply: mysql -u root -p payroll_db < database/migrations/004_fnf_salary_expense_letter.sql
-- Safe to re-run.
-- ============================================================

USE payroll_db;

SET @c1 := (SELECT COUNT(*) FROM information_schema.COLUMNS
            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'fnf_settlements' AND COLUMN_NAME = 'salary_payable');
SET @s1 := IF(@c1 = 0, 'ALTER TABLE fnf_settlements ADD COLUMN salary_payable DECIMAL(14,2) DEFAULT 0.00 AFTER notice_period_recovery', 'SELECT 1');
PREPARE st FROM @s1; EXECUTE st; DEALLOCATE PREPARE st;

SET @c2 := (SELECT COUNT(*) FROM information_schema.COLUMNS
            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'fnf_settlements' AND COLUMN_NAME = 'expense_payable');
SET @s2 := IF(@c2 = 0, 'ALTER TABLE fnf_settlements ADD COLUMN expense_payable DECIMAL(14,2) DEFAULT 0.00 AFTER salary_payable', 'SELECT 1');
PREPARE st FROM @s2; EXECUTE st; DEALLOCATE PREPARE st;

SET @c3 := (SELECT COUNT(*) FROM information_schema.COLUMNS
            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'fnf_settlements' AND COLUMN_NAME = 'letter_text');
SET @s3 := IF(@c3 = 0, 'ALTER TABLE fnf_settlements ADD COLUMN letter_text MEDIUMTEXT NULL AFTER payment_notes', 'SELECT 1');
PREPARE st FROM @s3; EXECUTE st; DEALLOCATE PREPARE st;
