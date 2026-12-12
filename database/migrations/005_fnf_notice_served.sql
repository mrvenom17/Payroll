-- ============================================================
-- Migration 005 — FnF: notice period actually served
-- ============================================================
-- notice_served_days : days of notice the employee actually served.
--   Shortfall (notice_period_days − notice_served_days) × daily gross
--   (monthly gross ÷ 30) is auto-filled as notice_period_recovery.
--
-- Apply: mysql -u root -p payroll_db < database/migrations/005_fnf_notice_served.sql
-- Safe to re-run.
-- ============================================================

USE payroll_db;

SET @c1 := (SELECT COUNT(*) FROM information_schema.COLUMNS
            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'fnf_settlements' AND COLUMN_NAME = 'notice_served_days');
SET @s1 := IF(@c1 = 0, 'ALTER TABLE fnf_settlements ADD COLUMN notice_served_days INT NULL AFTER notice_period_days', 'SELECT 1');
PREPARE st FROM @s1; EXECUTE st; DEALLOCATE PREPARE st;
