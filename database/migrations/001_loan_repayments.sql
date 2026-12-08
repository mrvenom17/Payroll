-- ============================================================
-- Migration 001 — Loan repayment ledger
-- ============================================================
-- Apply to an existing database:
--   mysql -u root -p payroll_db < database/migrations/001_loan_repayments.sql
--
-- New installs get this from database/schema.sql already; this file exists so
-- a database created before the loan-deduction fix can be brought forward
-- without re-importing the whole schema. Safe to re-run.
-- ============================================================

USE payroll_db;

CREATE TABLE IF NOT EXISTS loan_repayments (
  id                   VARCHAR(36) PRIMARY KEY,
  loan_id              VARCHAR(36) NOT NULL,
  employee_id          VARCHAR(36) NOT NULL,
  source               ENUM('PAYROLL','FNF','MANUAL') NOT NULL DEFAULT 'PAYROLL',
  source_id            VARCHAR(36) NOT NULL,
  month                TINYINT UNSIGNED,
  year                 SMALLINT UNSIGNED,
  amount               DECIMAL(14,2) NOT NULL,
  balance_before       DECIMAL(14,2) NOT NULL,
  balance_after        DECIMAL(14,2) NOT NULL,
  created_at           DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (loan_id) REFERENCES loans(id) ON DELETE CASCADE,
  FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE,
  UNIQUE KEY uq_loan_repayment (loan_id, source, source_id),
  INDEX idx_lrep_loan (loan_id),
  INDEX idx_lrep_employee (employee_id),
  INDEX idx_lrep_source (source, source_id),
  INDEX idx_lrep_period (year, month)
) ENGINE=InnoDB;

-- No data backfill is needed. A loan with no EMI plan used to deduct nothing at
-- all (min(0, balance) = 0); lib/loans.js now reads an unset EMI as "recover the
-- balance in full on the next payslip", so existing rows start working as soon
-- as this table exists. Their emi_amount is deliberately left at 0 — it records
-- that no instalment plan was chosen, and the UI shows it as "Full balance".
