import { generateId } from '@/lib/db';

/**
 * Loan & advance recovery — the single source of truth.
 *
 * Every rupee that comes off a loan balance goes through `applyLoanRepayments`,
 * which posts a row to the `loan_repayments` ledger. That ledger is what makes
 * the outstanding balance correct everywhere:
 *   - posting is idempotent per (loan, source, source_id), so the same payslip
 *     can never amortise a loan twice;
 *   - `reverseLoanRepayments` restores the balance when a payroll row is
 *     deleted or un-paid;
 *   - the payslip reads it to show the opening and remaining balance for the
 *     month instead of just "whatever the balance happens to be right now".
 */

// Loan types booked as a salary advance rather than a loan. They land in
// payroll.advance_deduction; everything else lands in payroll.loan_deduction.
export const ADVANCE_TYPES = ['Advance', 'Imprest Money', 'Festival Advance'];

export function isAdvanceType(loanType) {
  return ADVANCE_TYPES.includes(String(loanType || '').trim());
}

// Rupee-paise rounding. Balances are DECIMAL(14,2) so anything finer is noise.
function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

// A balance this small is rounding dust — close the loan rather than leaving a
// one-paisa row that can never be recovered.
const CLOSE_TOLERANCE = 0.5;

/** Parse a DATE column ("YYYY-MM-DD", dateStrings: true) as local midnight. */
function parseDate(value) {
  if (!value) return null;
  const [y, m, d] = String(value).slice(0, 10).split('-').map(Number);
  if (!y || !m || !d) return null;
  const dt = new Date(y, m - 1, d);
  return isNaN(dt.getTime()) ? null : dt;
}

function byRecoveryOrder(a, b) {
  const da = parseDate(a.start_date)?.getTime() ?? 0;
  const db = parseDate(b.start_date)?.getTime() ?? 0;
  if (da !== db) return da - db;
  return String(a.created_at || '').localeCompare(String(b.created_at || ''));
}

/** Active loans with something left to recover, oldest first. */
function recoverable(loans) {
  return (loans || [])
    .filter(l => String(l.status || '').toUpperCase() === 'ACTIVE')
    .filter(l => round2(l.balance_outstanding) > 0)
    .sort(byRecoveryOrder);
}

/**
 * The instalment due on one loan this period.
 *
 * A loan with no EMI plan (emi_amount 0 or unset) means "recover it in full" —
 * the old code read that as min(0, balance) and deducted nothing, which is why
 * imprest money never came off a payslip.
 */
export function installmentFor(loan) {
  const balance = round2(loan.balance_outstanding);
  const emi = round2(loan.emi_amount);
  return emi > 0 ? Math.min(emi, balance) : balance;
}

/**
 * Split a loan pot and an advance pot across an employee's live loans, oldest
 * first and only against loans of the matching kind. Shared by payroll
 * processing (to decide the amounts), by posting (to move the money) and by the
 * payslip (to project the remaining balance), so all three always agree.
 *
 * Returns one allocation per loan actually touched, plus whatever could not be
 * matched to a loan.
 */
export function allocateByType(loans, loanAmount, advanceAmount) {
  let loanPot = round2(loanAmount);
  let advancePot = round2(advanceAmount);
  const allocations = [];

  for (const loan of recoverable(loans)) {
    const advance = isAdvanceType(loan.loan_type);
    const pot = advance ? advancePot : loanPot;
    if (pot <= 0) continue;

    const before = round2(loan.balance_outstanding);
    const amount = round2(Math.min(pot, before));
    if (amount <= 0) continue;

    const after = round2(before - amount);
    const closes = after <= CLOSE_TOLERANCE;
    allocations.push({
      loan,
      loanId: loan.id,
      loanType: loan.loan_type,
      isAdvance: advance,
      emi: round2(loan.emi_amount),
      amount,
      balanceBefore: before,
      balanceAfter: closes ? 0 : after,
      closes,
    });

    if (advance) advancePot = round2(advancePot - amount);
    else loanPot = round2(loanPot - amount);
  }

  return {
    allocations,
    unallocatedLoan: Math.max(loanPot, 0),
    unallocatedAdvance: Math.max(advancePot, 0),
  };
}

/**
 * Decide how much to recover from an employee on a payroll run.
 *
 * - loans that start after this payroll month are left alone;
 * - `available` caps total recovery to what is actually left in the pay packet,
 *   so net salary never clamps at zero while total_deductions quietly exceeds
 *   gross (and the ledger never claims more than was really withheld).
 */
export function planLoanDeductions(loans, { month, year, available = Infinity } = {}) {
  const periodEnd = month && year ? new Date(year, month, 0) : null;

  const eligible = recoverable(loans).filter(loan => {
    if (!periodEnd) return true;
    const start = parseDate(loan.start_date);
    return !start || start <= periodEnd;
  });

  let budget = Number.isFinite(available) ? Math.max(round2(available), 0) : Infinity;
  const allocations = [];
  let loanDeduction = 0;
  let advanceDeduction = 0;

  for (const loan of eligible) {
    if (budget <= 0) break;
    const due = installmentFor(loan);
    const amount = round2(Math.min(due, budget));
    if (amount <= 0) continue;

    const before = round2(loan.balance_outstanding);
    const after = round2(before - amount);
    const closes = after <= CLOSE_TOLERANCE;
    const advance = isAdvanceType(loan.loan_type);

    allocations.push({
      loan,
      loanId: loan.id,
      loanType: loan.loan_type,
      isAdvance: advance,
      emi: round2(loan.emi_amount),
      amount,
      balanceBefore: before,
      balanceAfter: closes ? 0 : after,
      closes,
    });

    if (advance) advanceDeduction = round2(advanceDeduction + amount);
    else loanDeduction = round2(loanDeduction + amount);
    if (Number.isFinite(budget)) budget = round2(budget - amount);
  }

  return { loanDeduction, advanceDeduction, allocations };
}

/** Active loans for an employee, locked for update inside a transaction. */
async function lockActiveLoans(conn, employeeId) {
  const [rows] = await conn.execute(
    `SELECT * FROM loans
      WHERE employee_id = ? AND status = 'ACTIVE' AND balance_outstanding > 0
      ORDER BY start_date ASC, created_at ASC
      FOR UPDATE`,
    [employeeId]
  );
  return rows;
}

/** Has this source already been posted? Keeps re-runs from double-amortising. */
export async function hasPostedRepayments(conn, source, sourceId) {
  const [[row]] = await conn.execute(
    'SELECT COUNT(*) AS n FROM loan_repayments WHERE source = ? AND source_id = ?',
    [source, sourceId]
  );
  return Number(row?.n) > 0;
}

/**
 * Move money off an employee's loans and post the ledger rows.
 *
 * Call this inside a transaction, once, when a payslip (or FNF settlement) is
 * actually paid. `loanDeduction` / `advanceDeduction` are the amounts recorded
 * on that payslip, so a manual edit on the payslip is honoured here too.
 */
export async function applyLoanRepayments(conn, {
  employeeId,
  source = 'PAYROLL',
  sourceId,
  month = null,
  year = null,
  loanDeduction = 0,
  advanceDeduction = 0,
}) {
  if (!employeeId || !sourceId) {
    throw new Error('applyLoanRepayments requires employeeId and sourceId');
  }

  const loanAmount = round2(loanDeduction);
  const advanceAmount = round2(advanceDeduction);
  if (loanAmount <= 0 && advanceAmount <= 0) {
    return { posted: [], applied: 0, unallocated: 0, skipped: false };
  }

  if (await hasPostedRepayments(conn, source, sourceId)) {
    return { posted: [], applied: 0, unallocated: 0, skipped: true };
  }

  const loans = await lockActiveLoans(conn, employeeId);
  const { allocations, unallocatedLoan, unallocatedAdvance } =
    allocateByType(loans, loanAmount, advanceAmount);

  const posted = [];
  for (const a of allocations) {
    const paidEmis = (Number(a.loan.paid_emis) || 0) + 1;
    const totalEmis = Math.max(Number(a.loan.total_emis) || 0, paidEmis);

    if (a.closes) {
      await conn.execute(
        `UPDATE loans
            SET balance_outstanding = 0,
                paid_emis = ?,
                total_emis = ?,
                status = 'CLOSED',
                end_date = CURDATE()
          WHERE id = ?`,
        [paidEmis, totalEmis, a.loanId]
      );
    } else {
      await conn.execute(
        `UPDATE loans
            SET balance_outstanding = ?,
                paid_emis = ?,
                total_emis = ?
          WHERE id = ?`,
        [a.balanceAfter, paidEmis, totalEmis, a.loanId]
      );
    }

    await conn.execute(
      `INSERT INTO loan_repayments
         (id, loan_id, employee_id, source, source_id, month, year, amount, balance_before, balance_after)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [generateId(), a.loanId, employeeId, source, sourceId, month, year,
        a.amount, a.balanceBefore, a.balanceAfter]
    );

    posted.push({
      loanId: a.loanId,
      loanType: a.loanType,
      amount: a.amount,
      balanceBefore: a.balanceBefore,
      balanceAfter: a.balanceAfter,
      closed: a.closes,
    });
  }

  return {
    posted,
    applied: round2(posted.reduce((s, p) => s + p.amount, 0)),
    // Deducted on the payslip but with no matching loan left to credit —
    // usually a manual over-deduction. Surfaced so callers can log it.
    unallocated: round2(unallocatedLoan + unallocatedAdvance),
    skipped: false,
  };
}

/**
 * Undo every repayment posted by a source, putting the money back on the loans
 * and reopening any loan that was closed by it. Used when a payroll row is
 * deleted or its deduction amounts are edited after payment.
 */
export async function reverseLoanRepayments(conn, { source = 'PAYROLL', sourceId }) {
  if (!sourceId) return { reversed: 0, amount: 0 };

  const [rows] = await conn.execute(
    `SELECT * FROM loan_repayments WHERE source = ? AND source_id = ? FOR UPDATE`,
    [source, sourceId]
  );
  if (rows.length === 0) return { reversed: 0, amount: 0 };

  let amount = 0;
  for (const r of rows) {
    const [[loan]] = await conn.execute(
      'SELECT * FROM loans WHERE id = ? FOR UPDATE',
      [r.loan_id]
    );
    if (!loan) continue;

    const restored = round2(Number(loan.balance_outstanding) + Number(r.amount));
    const paidEmis = Math.max((Number(loan.paid_emis) || 0) - 1, 0);
    // A loan this repayment had closed goes back to ACTIVE; one written off
    // stays written off — that is a separate business decision.
    const reopen = String(loan.status).toUpperCase() === 'CLOSED';

    await conn.execute(
      `UPDATE loans
          SET balance_outstanding = ?,
              paid_emis = ?,
              end_date = ${reopen ? 'NULL' : 'end_date'},
              status = ${reopen ? "'ACTIVE'" : 'status'}
        WHERE id = ?`,
      [restored, paidEmis, r.loan_id]
    );
    amount = round2(amount + Number(r.amount));
  }

  await conn.execute(
    'DELETE FROM loan_repayments WHERE source = ? AND source_id = ?',
    [source, sourceId]
  );

  return { reversed: rows.length, amount };
}

/** Recover every remaining active loan for an employee (FNF final settlement). */
export async function settleAllLoans(conn, { employeeId, source = 'FNF', sourceId }) {
  const loans = await lockActiveLoans(conn, employeeId);
  const loanTotal = loans
    .filter(l => !isAdvanceType(l.loan_type))
    .reduce((s, l) => round2(s + Number(l.balance_outstanding)), 0);
  const advanceTotal = loans
    .filter(l => isAdvanceType(l.loan_type))
    .reduce((s, l) => round2(s + Number(l.balance_outstanding)), 0);

  return applyLoanRepayments(conn, {
    employeeId,
    source,
    sourceId,
    loanDeduction: loanTotal,
    advanceDeduction: advanceTotal,
  });
}

/**
 * Per-loan picture of what this payslip does to the employee's loans, for
 * display. Once the payroll is paid the figures come from the ledger (the real
 * opening and closing balance at the time of payment); before that they are a
 * projection of the current balances against the stored deduction amounts.
 */
export async function buildLoanSnapshot(db, {
  employeeId,
  payrollId,
  loanDeduction = 0,
  advanceDeduction = 0,
}) {
  const [ledger] = payrollId
    ? await db.execute(
        `SELECT r.*, l.loan_type, l.emi_amount, l.loan_amount, l.total_emis, l.status AS loan_status
           FROM loan_repayments r
           JOIN loans l ON l.id = r.loan_id
          WHERE r.source = 'PAYROLL' AND r.source_id = ?
          ORDER BY l.start_date ASC, l.created_at ASC`,
        [payrollId]
      )
    : [[]];

  const posted = ledger.length > 0;
  let lines;

  if (posted) {
    lines = ledger.map(r => ({
      loanId: r.loan_id,
      loanType: r.loan_type,
      isAdvance: isAdvanceType(r.loan_type),
      emi: round2(r.emi_amount),
      deducted: round2(r.amount),
      balanceBefore: round2(r.balance_before),
      balanceAfter: round2(r.balance_after),
      closed: round2(r.balance_after) <= 0,
    }));

    // A loan this payslip did not touch still has to be listed, or the
    // remaining-balance total would read as the liability on the one loan that
    // was charged rather than everything the employee still owes.
    const charged = new Set(lines.map(l => l.loanId));
    const [untouched] = await db.execute(
      `SELECT * FROM loans
        WHERE employee_id = ? AND status = 'ACTIVE' AND balance_outstanding > 0
        ORDER BY start_date ASC, created_at ASC`,
      [employeeId]
    );
    for (const loan of untouched) {
      if (charged.has(loan.id)) continue;
      const balance = round2(loan.balance_outstanding);
      lines.push({
        loanId: loan.id,
        loanType: loan.loan_type,
        isAdvance: isAdvanceType(loan.loan_type),
        emi: round2(loan.emi_amount),
        deducted: 0,
        balanceBefore: balance,
        balanceAfter: balance,
        closed: false,
      });
    }
  } else {
    const [active] = await db.execute(
      `SELECT * FROM loans
        WHERE employee_id = ? AND status = 'ACTIVE'
        ORDER BY start_date ASC, created_at ASC`,
      [employeeId]
    );
    const byId = new Map(
      allocateByType(active, loanDeduction, advanceDeduction)
        .allocations.map(a => [a.loanId, a])
    );
    // Every active loan is listed, including ones nothing was recovered from,
    // so the payslip shows the employee's full remaining liability.
    lines = active.map(loan => {
      const a = byId.get(loan.id);
      const before = round2(loan.balance_outstanding);
      return {
        loanId: loan.id,
        loanType: loan.loan_type,
        isAdvance: isAdvanceType(loan.loan_type),
        emi: round2(loan.emi_amount),
        deducted: a ? a.amount : 0,
        balanceBefore: before,
        balanceAfter: a ? a.balanceAfter : before,
        closed: a ? a.closes : false,
      };
    });
  }

  return {
    posted,
    lines,
    deducted: round2(lines.reduce((s, l) => s + l.deducted, 0)),
    outstandingBefore: round2(lines.reduce((s, l) => s + l.balanceBefore, 0)),
    outstandingAfter: round2(lines.reduce((s, l) => s + l.balanceAfter, 0)),
  };
}
