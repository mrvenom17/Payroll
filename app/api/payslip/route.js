import { NextResponse } from 'next/server';
import { getSecureCompanyId } from '@/lib/authHelper';
import { getPool } from '@/lib/db';
import { buildLoanSnapshot } from '@/lib/loans';
import { computePFWages, capPFWages } from '@/lib/compliance/pf';

// Payslip API — generate payslip data for a specific employee and month
export async function GET(request) {
  try {
    const pool = getPool();
    const { searchParams } = new URL(request.url);
    const companyId = await getSecureCompanyId(request);
    const employeeId = searchParams.get('employee');
    const month = parseInt(searchParams.get('month') || new Date().getMonth() + 1);
    const year = parseInt(searchParams.get('year') || new Date().getFullYear());

    if (!employeeId) {
      return NextResponse.json({ error: 'Employee ID is required' }, { status: 400 });
    }

    // Get employee details
    const [[employee]] = await pool.execute(`
      SELECT e.*, d.name as department_name
      FROM employees e
      LEFT JOIN departments d ON e.department_id = d.id
      WHERE e.id = ?
    `, [employeeId]);

    if (!employee) {
      return NextResponse.json({ error: 'Employee not found' }, { status: 404 });
    }

    // Get company
    const [[company]] = await pool.execute('SELECT * FROM companies WHERE id = ?', [companyId]);

    // Get payroll record
    const [[payrollRecord]] = await pool.execute(`
      SELECT * FROM payroll
      WHERE employee_id = ? AND month = ? AND year = ?
    `, [employeeId, month, year]);

    if (!payrollRecord) {
      return NextResponse.json({ error: 'No payroll processed for this month' }, { status: 404 });
    }

    // CTC: snapshot taken when payroll was processed, else the current structure.
    const [[structRow]] = await pool.execute('SELECT ctc_monthly FROM salary_structures WHERE employee_id = ?', [employeeId]);
    const ctcMonthly = payrollRecord.ctc_monthly !== null && payrollRecord.ctc_monthly !== undefined
      ? Number(payrollRecord.ctc_monthly)
      : (structRow ? Number(structRow.ctc_monthly) : null);

    // Get salary structure details
    const [salaryDetails] = await pool.execute(`
      SELECT ssd.*, sc.name as component_name, sc.code as component_code, sc.type as component_type
      FROM salary_structures ss
      JOIN salary_structure_details ssd ON ssd.salary_structure_id = ss.id
      JOIN salary_components sc ON sc.id = ssd.component_id
      WHERE ss.employee_id = ?
      ORDER BY sc.display_order ASC
    `, [employeeId]);

    // Get attendance
    const [[attendance]] = await pool.execute(
      'SELECT * FROM attendance WHERE employee_id = ? AND month = ? AND year = ?',
      [employeeId, month, year]
    );

    // Loan & advance position for this payslip: what each loan was charged and
    // what is left on it. Once the payroll is paid these come from the repayment
    // ledger (the real balances at the time of payment); before that they are a
    // projection of today's balances against this payslip's deductions.
    const loanSnapshot = await buildLoanSnapshot(pool, {
      employeeId,
      payrollId: payrollRecord.id,
      loanDeduction: payrollRecord.loan_deduction,
      advanceDeduction: payrollRecord.advance_deduction,
    });

    // Build payslip using payroll record values (already correctly calculated)
    const workingDays = payrollRecord.total_working_days !== undefined && payrollRecord.total_working_days !== null
      ? payrollRecord.total_working_days
      : (attendance?.total_working_days || 22);

    const sundays = Number(attendance?.sundays) || 0;
    const holidays = Number(attendance?.holidays) || 0;
    const paidLeaves = Number(attendance?.paid_leaves) || 0;
    const unpaidLeaves = Number(attendance?.unpaid_leaves) || 0;
    const absentDays = Number(attendance?.absent_days) || 0;
    const halfDays = Number(attendance?.half_days) || 0;

    // Present days (worked weekdays). Cap at (workingDays - absences) so that
    // absent_days and unpaid_leaves always reduce the displayed count.
    const rawPresent = attendance && attendance.present_days !== undefined && attendance.present_days !== null
      ? Number(attendance.present_days)
      : workingDays;
    const maxPresent = Math.max(workingDays - absentDays - unpaidLeaves, 0);
    const presentDays = Math.min(rawPresent, maxPresent);

    const paidDays = payrollRecord.paid_days !== undefined && payrollRecord.paid_days !== null
      ? Number(payrollRecord.paid_days)
      : Math.max(presentDays + sundays + holidays + paidLeaves - (halfDays * 0.5), 0);

    const daysInMonth = new Date(year, month, 0).getDate();
    const lossOfPay = Math.max(daysInMonth - paidDays, 0);

    // Snapshot-only: build earnings strictly from stored payroll-record columns.
    // If the column is null, the component was not part of payroll when it was processed
    // and is omitted from the payslip — no fallback to the current salary structure.
    const codeToColumn = {
      BASIC: 'basic_salary',
      DA: 'da',
      HRA: 'hra',
      CONV: 'conveyance',
      PETROL: 'petrol_allowance',
      MED: 'medical',
      SPL: 'special_allowance',
    };

    // allEarnings: every earning from the structure (used by the edit form, including
    // columns currently null). earnings: only those with a stored value (used for display).
    const allEarnings = salaryDetails
      .filter(s => s.component_type === 'EARNING')
      .map(s => {
        const col = codeToColumn[s.component_code];
        if (!col) return null;
        const stored = payrollRecord[col];
        return {
          name: s.component_name,
          code: s.component_code,
          column: col,
          actual: stored === null || stored === undefined ? null : Number(stored),
        };
      })
      .filter(Boolean);

    // Always include ED Pay in allEarnings so it's available in edit mode
    const edPayAmount = payrollRecord.overtime !== undefined && payrollRecord.overtime !== null ? Number(payrollRecord.overtime) : 0;
    allEarnings.push({
      name: 'Extra Days (ED) Pay',
      code: 'ED_PAY',
      column: 'overtime',
      actual: edPayAmount,
    });

    const earnings = allEarnings.filter(e => e.actual !== null && e.actual > 0);

    const totalEarnings = earnings.reduce((sum, e) => sum + e.actual, 0);

    // Build deductions from the payroll record (authoritative source)
    const deductions = [];
    const pfDeduction = payrollRecord.pf_deduction !== undefined && payrollRecord.pf_deduction !== null ? payrollRecord.pf_deduction : 0;
    // Show the wage the employee's PF was calculated on (Basic + DA for the paid days,
    // capped at the statutory ceiling).
    const pfWagesShown = capPFWages(computePFWages({
      basic: Number(payrollRecord.basic_salary) || 0,
      da: Number(payrollRecord.da) || 0,
      gross: Number(payrollRecord.gross_earnings) || 0,
      month, year,
      employerPf: Number(payrollRecord.employer_pf) > 0,
    }).wages, month, year);
    if (pfDeduction > 0) deductions.push({ name: `Provident Fund @ 12% on ₹${pfWagesShown.toLocaleString('en-IN')} (Employee)`, amount: pfDeduction });

    const esicDeduction = payrollRecord.esic_deduction !== undefined && payrollRecord.esic_deduction !== null ? payrollRecord.esic_deduction : 0;
    // ESI is on total earnings for the days paid
    if (esicDeduction > 0) deductions.push({ name: `ESI @ 0.75% on ₹${Math.round(Number(payrollRecord.gross_earnings) || 0).toLocaleString('en-IN')} (Employee)`, amount: esicDeduction });

    const ptData = payrollRecord.pt_deduction !== undefined && payrollRecord.pt_deduction !== null ? payrollRecord.pt_deduction : 0;
    if (ptData > 0) deductions.push({ name: 'Professional Tax', amount: ptData });

    const tds = payrollRecord.tds_deduction !== undefined && payrollRecord.tds_deduction !== null ? payrollRecord.tds_deduction : 0;
    if (tds > 0) deductions.push({ name: 'TDS', amount: tds });

    // Loan / advance recovery. Where the snapshot can attribute the amount to
    // specific loans, each one gets its own line naming the loan type and the
    // balance left on it, so the employee can see the deduction land.
    const loanDeduction = payrollRecord.loan_deduction !== undefined && payrollRecord.loan_deduction !== null ? Number(payrollRecord.loan_deduction) : 0;
    const advanceDeduction = payrollRecord.advance_deduction !== undefined && payrollRecord.advance_deduction !== null ? Number(payrollRecord.advance_deduction) : 0;

    const chargedLines = loanSnapshot.lines.filter(l => l.deducted > 0);
    const attributed = chargedLines.reduce((sum, l) => sum + l.deducted, 0);

    if (chargedLines.length > 0) {
      for (const line of chargedLines) {
        deductions.push({
          name: `${line.loanType} ${line.isAdvance ? 'Recovery' : 'EMI'}`,
          amount: line.deducted,
          note: line.balanceAfter > 0
            ? `Balance ${line.balanceAfter.toLocaleString('en-IN')} of ${line.balanceBefore.toLocaleString('en-IN')}`
            : 'Fully repaid',
        });
      }
    }

    // Anything deducted on the payslip that no live loan accounts for (a manual
    // over-deduction, or a loan deleted after payment) still has to appear, or
    // the deduction column would not add up to total_deductions.
    const unattributed = Math.round(((loanDeduction + advanceDeduction) - attributed) * 100) / 100;
    if (unattributed > 0) {
      deductions.push({
        name: chargedLines.length > 0 ? 'Other Loan / Advance Recovery' : 'Loan / Advance Deduction',
        amount: unattributed,
      });
    }

    const otherDeductions = payrollRecord.other_deductions !== undefined && payrollRecord.other_deductions !== null ? payrollRecord.other_deductions : 0;
    if (otherDeductions > 0) deductions.push({ name: 'Other Deductions', amount: otherDeductions });

    const totalDeductions = deductions.reduce((sum, d) => sum + d.amount, 0);

    // Employer contributions from payroll record
    const pfEmployer = payrollRecord.employer_pf !== undefined && payrollRecord.employer_pf !== null ? Number(payrollRecord.employer_pf) : 0;
    const esicEmployer = payrollRecord.employer_esic !== undefined && payrollRecord.employer_esic !== null ? Number(payrollRecord.employer_esic) : 0;

    // Employer PF/ESI are paid on top of wages, never recovered from the employee.
    const netPayable = Math.max(totalEarnings - totalDeductions, 0);

    // Raw values exposed for the manual edit form. Keeps employer-contribution
    // fields editable even though they are not displayed on the payslip.
    const editable = {
      basic_salary: payrollRecord.basic_salary ?? null,
      da: payrollRecord.da ?? null,
      hra: payrollRecord.hra ?? null,
      conveyance: payrollRecord.conveyance ?? null,
      petrol_allowance: payrollRecord.petrol_allowance ?? null,
      medical: payrollRecord.medical ?? null,
      special_allowance: payrollRecord.special_allowance ?? null,
      overtime: payrollRecord.overtime ?? null,
      pf_deduction: pfDeduction,
      esic_deduction: esicDeduction,
      pt_deduction: ptData,
      tds_deduction: tds,
      loan_deduction: loanDeduction,
      advance_deduction: advanceDeduction,
      other_deductions: otherDeductions,
      employer_pf: pfEmployer,
      employer_esic: esicEmployer,
      remarks: payrollRecord.remarks || '',
      total_working_days: payrollRecord.total_working_days ?? null,
      paid_days: payrollRecord.paid_days ?? null,
    };

    return NextResponse.json({
      payslip: {
        payrollId: payrollRecord.id,
        editable,
        company: {
          name: company?.name || '',
          address: company?.address || '',
          pan: company?.pan || '',
          tan: company?.tan || '',
        },
        employee: {
          name: employee.full_name,
          code: employee.employee_code,
          department: employee.department_name,
          designation: employee.designation,
          doj: employee.joining_date,
          pan: employee.pan_number,
          uan: employee.uan,
          pfNumber: employee.pf_number,
          esicNumber: employee.esic_number,
          bankName: employee.bank_name,
          accountNumber: employee.account_number,
          // Balance after this payslip's recovery — the figure the employee
          // still owes, not the pre-deduction balance.
          advanceBalance: loanSnapshot.outstandingAfter,
          ctcMonthly,
        },
        remarks: payrollRecord.remarks || '',
        period: {
          month,
          year,
          monthName: new Date(year, month - 1).toLocaleString('en-IN', { month: 'long' }),
        },
        attendance: {
          workingDays,
          presentDays,
          paidDays,
          lop: lossOfPay,
          lwp: lossOfPay,
          halfDays,
          holidays,
          sundays,
          overtime: attendance?.overtime_hours || 0,
          paidLeaves,
        },
        earnings,
        allEarnings,
        deductions,
        loans: {
          posted: loanSnapshot.posted,
          lines: loanSnapshot.lines,
          deducted: loanSnapshot.deducted,
          outstandingBefore: loanSnapshot.outstandingBefore,
          outstandingAfter: loanSnapshot.outstandingAfter,
        },
        totalEarnings,
        totalDeductions,
        netPayable,
        employerContributions: {
          pf: pfEmployer,
          esic: esicEmployer,
          total: pfEmployer + esicEmployer,
        },
        status: payrollRecord.status,
      },
    });
  } catch (error) {
    console.error('GET /api/payslip error:', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
