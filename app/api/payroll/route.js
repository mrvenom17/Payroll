import { NextResponse } from 'next/server';
import { getSecureCompanyId } from '@/lib/authHelper';
import { getPool, generateId } from '@/lib/db';
import { calculatePF, computePFWages } from '@/lib/compliance/pf';
import { calculateESIC } from '@/lib/compliance/esic';
import { calculatePT } from '@/lib/compliance/pt-mp';
import { calculateLWF } from '@/lib/compliance/lwf-mp';
import { calculateTDS } from '@/lib/compliance/tds';
import {
  planLoanDeductions,
  applyLoanRepayments,
  reverseLoanRepayments,
} from '@/lib/loans';

export async function GET(request) {
  try {
    const pool = getPool();
    const { searchParams } = new URL(request.url);
    const companyId = await getSecureCompanyId(request);
    const month = parseInt(searchParams.get('month')) || new Date().getMonth() + 1;
    const year = parseInt(searchParams.get('year')) || new Date().getFullYear();

    const [records] = await pool.execute(`
      SELECT p.*, e.full_name, e.employee_code, e.designation,
             e.uan, e.pf_number, e.esic_number, e.pan_number,
             d.name as department_name
      FROM payroll p
      JOIN employees e ON p.employee_id = e.id
      LEFT JOIN departments d ON e.department_id = d.id
      WHERE e.company_id = ? AND p.month = ? AND p.year = ?
      ORDER BY e.employee_code ASC
    `, [companyId, month, year]);

    if (records.length > 0) {
      const empIds = records.map(r => r.employee_id);
      const placeholders = empIds.map(() => '?').join(',');
      const [salaryDetails] = await pool.execute(`
        SELECT ss.employee_id, sc.code as component_code, ssd.monthly_amount
        FROM salary_structure_details ssd
        JOIN salary_components sc ON sc.id = ssd.component_id
        JOIN salary_structures ss ON ss.id = ssd.salary_structure_id
        WHERE ss.employee_id IN (${placeholders})
      `, empIds);
      
      const salaryMap = {};
      salaryDetails.forEach(s => {
        if (!salaryMap[s.employee_id]) salaryMap[s.employee_id] = {};
        salaryMap[s.employee_id][s.component_code] = s.monthly_amount;
      });
      
      records.forEach(r => {
        r.full_components = salaryMap[r.employee_id] || {};
      });
    }

    const summary = {
      totalGross: records.reduce((s, r) => s + (r.gross_earnings || 0), 0),
      totalDeductions: records.reduce((s, r) => s + (r.total_deductions || 0), 0),
      totalNet: records.reduce((s, r) => s + (r.net_salary || 0), 0),
      totalPF: records.reduce((s, r) => s + (r.pf_deduction || 0), 0),
      totalESIC: records.reduce((s, r) => s + (r.esic_deduction || 0), 0),
      totalPT: records.reduce((s, r) => s + (r.pt_deduction || 0), 0),
      totalTDS: records.reduce((s, r) => s + (r.tds_deduction || 0), 0),
      employerPF: records.reduce((s, r) => s + (r.employer_pf || 0), 0),
      employerESIC: records.reduce((s, r) => s + (r.employer_esic || 0), 0),
      draftCount: records.filter(r => r.status === 'DRAFT').length,
      approvedCount: records.filter(r => r.status === 'APPROVED').length,
      paidCount: records.filter(r => r.status === 'PAID').length,
    };

    return NextResponse.json({ records, summary, month, year });
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const pool = getPool();
    const body = await request.json();
    const { company_id, month, year } = body;
    const companyId = await getSecureCompanyId(request);

    // Get all active employees with salary structures
    const [employees] = await pool.execute(`
      SELECT e.*, ss.ctc_annual, ss.ctc_monthly,
             d.name as department_name
      FROM employees e
      JOIN salary_structures ss ON ss.employee_id = e.id
      LEFT JOIN departments d ON e.department_id = d.id
      WHERE e.company_id = ? AND e.is_active = 1
    `, [companyId]);

    // Get attendance for the month
    const attendanceMap = {};
    const [attendance] = await pool.execute(
      'SELECT * FROM attendance WHERE month = ? AND year = ?',
      [month, year]
    );
    attendance.forEach(a => { attendanceMap[a.employee_id] = a; });

    // Get active loans — scoped to this company so another tenant's loans can
    // never be recovered from this company's payroll.
    const loansMap = {};
    const [loans] = await pool.execute(`
      SELECT l.* FROM loans l
      JOIN employees e ON e.id = l.employee_id
      WHERE l.status = 'ACTIVE' AND l.balance_outstanding > 0 AND e.company_id = ?
    `, [companyId]);
    loans.forEach(l => {
      if (!loansMap[l.employee_id]) loansMap[l.employee_id] = [];
      loansMap[l.employee_id].push(l);
    });

    // Investment declarations for the FY containing this month (April-cutoff, India FY).
    // Used by the old-regime TDS calculation; new regime ignores them.
    const fyStart = month >= 4 ? year : year - 1;
    const fyLabel = `${fyStart}-${fyStart + 1}`;
    const investmentsBySection = {};
    const [invRows] = await pool.execute(
      'SELECT employee_id, section, verified_amount, declared_amount FROM investments WHERE financial_year = ?',
      [fyLabel]
    );
    for (const r of invRows) {
      const emp = (investmentsBySection[r.employee_id] ||= {});
      const sec = String(r.section || '').toUpperCase();
      const amt = Number(r.verified_amount) || Number(r.declared_amount) || 0;
      emp[sec] = (emp[sec] || 0) + amt;
    }
    const declMap = {};
    const [declRows] = await pool.execute(
      'SELECT * FROM investment_declarations WHERE financial_year = ?',
      [fyLabel]
    );
    for (const d of declRows) declMap[d.employee_id] = d;

    // Existing payroll rows for this period — used to skip APPROVED/PAID rows
    // so re-running payroll doesn't silently roll back a payment.
    const existingMap = {};
    const [existing] = await pool.execute(
      'SELECT employee_id, status FROM payroll WHERE month = ? AND year = ?',
      [month, year]
    );
    for (const r of existing) existingMap[r.employee_id] = r.status;

    let skippedLocked = 0;

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      for (const emp of employees) {
        if (existingMap[emp.id] && existingMap[emp.id] !== 'DRAFT') {
          // Already approved/paid for this period — never recompute or downgrade.
          skippedLocked++;
          continue;
        }
        const att = attendanceMap[emp.id];
        const daysInMonth = new Date(year, month, 0).getDate();

        // Per-employee calendar window. If the employee joined mid-month, only the
        // days from their joining_date onwards count. Sundays inside that window are
        // paid. The window is also the fallback when no attendance row exists yet.
        const monthStart = new Date(year, month - 1, 1);
        const monthEnd = new Date(year, month, 0);
        let windowStart = monthStart;
        if (emp.joining_date) {
          // Parse as local time — new Date("YYYY-MM-DD") is UTC which mismatches
          // the local-time monthEnd, causing the last day to be skipped.
          const parts = String(emp.joining_date).slice(0, 10).split('-');
          const j = new Date(parseInt(parts[0]), parseInt(parts[1]) - 1, parseInt(parts[2]));
          if (!isNaN(j.getTime()) && j > monthStart) windowStart = j;
        }
        let windowDays = 0;
        let windowSundays = 0;
        if (windowStart <= monthEnd) {
          for (let d = new Date(windowStart); d <= monthEnd; d.setDate(d.getDate() + 1)) {
            windowDays++;
            if (d.getDay() === 0) windowSundays++;
          }
        }
        const windowWorkingDays = Math.max(windowDays - windowSundays, 0);

        const totalWorkingDays = att?.total_working_days ?? windowWorkingDays;
        const sundays = Number(att?.sundays ?? windowSundays) || 0;
        const holidays = Number(att?.holidays) || 0;
        const paidLeaves = Number(att?.paid_leaves) || 0;
        const halfDays = Number(att?.half_days) || 0;
        const absentDays = Number(att?.absent_days) || 0;
        const unpaidLeaves = Number(att?.unpaid_leaves) || 0;

        // Present days = actual weekdays worked. Cap at (workingDays - absences)
        // so that absent_days and unpaid_leaves always reduce pay even if
        // present_days was not manually adjusted in the UI.
        const rawPresent = att && att.present_days !== undefined && att.present_days !== null
          ? Number(att.present_days)
          : totalWorkingDays;
        const maxPresent = Math.max(totalWorkingDays - absentDays - unpaidLeaves, 0);
        const presentDays = Math.min(rawPresent, maxPresent);

        // Paid days = days the employer pays for. Sundays + declared holidays + approved
        // paid leaves are paid even though no work was done. Half days lose half pay.
        const paidDays = Math.max(presentDays + sundays + holidays + paidLeaves - (halfDays * 0.5), 0);

        // Calendar-day proration: full month → ratio 1; partial month (LOP or late joiner)
        // → paid_days / calendar_days_in_month. Capped at 1 to guard against bad data.
        const payRatio = daysInMonth > 0 ? Math.min(paidDays / daysInMonth, 1) : 1;

        // Get salary components
        const [components] = await conn.execute(`
          SELECT ssd.*, sc.code as component_code
          FROM salary_structure_details ssd
          JOIN salary_components sc ON sc.id = ssd.component_id
          JOIN salary_structures ss ON ss.id = ssd.salary_structure_id
          WHERE ss.employee_id = ?
        `, [emp.id]);

        const compMap = {};
        components.forEach(c => { compMap[c.component_code] = c.monthly_amount; });

        // Pro-rate earnings
        const basic = Math.round((compMap['BASIC'] || 0) * payRatio);
        // DA / VDA — part of statutory "wages" and of MP minimum wage (Basic + VDA)
        const da = Math.round(((compMap['DA'] || 0) + (compMap['VDA'] || 0)) * payRatio);
        const hra = Math.round((compMap['HRA'] || 0) * payRatio);
        const conv = Math.round((compMap['CONV'] || 0) * payRatio);
        const petrol = Math.round((compMap['PETROL'] || 0) * payRatio);
        const med = Math.round((compMap['MED'] || 0) * payRatio);
        const spl = Math.round((compMap['SPL'] || 0) * payRatio);
        
        const fullGross = (compMap['BASIC'] || 0) + (compMap['DA'] || 0) + (compMap['VDA'] || 0) + (compMap['HRA'] || 0) + (compMap['CONV'] || 0) + (compMap['PETROL'] || 0) + (compMap['MED'] || 0) + (compMap['SPL'] || 0);

        // Extra Days (ED) pay — computed based on per-day gross.
        // A full month's gross is divided by daysInMonth (31) to get the per-day rate.
        const perDayGross = daysInMonth > 0 ? (fullGross / daysInMonth) : 0;
        const extraDays = att?.overtime_hours || 0;
        const bonus = 0;
        const overtime = Math.round(extraDays * perDayGross);
        const arrears = 0;
        const reimbursements = 0;
        const grossEarnings = basic + da + hra + conv + petrol + med + spl + bonus + overtime + arrears + reimbursements;

        // ESI wages = total earnings for the days actually paid (all components,
        // pro-rated by paid days, incl. extra-days pay). Employer 3.25% and employee
        // 0.75% are both on this same base, as the ESI law requires.
        const esicBase = Math.max(grossEarnings, 0);

        // Statutory deductions
        // PF wages on pro-rated pay (already adjusted for attendance). From Nov-2026 the
        // Labour Code rule applies: wages = max(Basic + DA, 50% of (gross + employer PF)),
        // so PF wages never go below Basic.
        // PF ceiling: ₹15,000 → ₹25,000 from 17-Sep-2026 (Sep-2026 apportioned).
        const pfOptedOut = emp.pf_override !== null && emp.pf_override !== undefined && Number(emp.pf_override) === 0;
        const { wages: pfWages } = computePFWages({ basic, da, gross: grossEarnings, month, year, employerPf: !pfOptedOut });
        const pfResult = calculatePF(pfWages, { month, year });
        let pfDeduction = 0;
        let employerPf = pfResult.employerContribution;
        if (emp.pf_override !== null && emp.pf_override !== undefined) {
          const overrideVal = Number(emp.pf_override);
          // Custom rate applies to statutory PF wages (capped at the period's ceiling)
          pfDeduction = Math.round(pfResult.wageBase * (overrideVal / 100));
          if (overrideVal === 0) {
            employerPf = 0;
          }
        } else {
          pfDeduction = pfResult.employeeContribution;
        }

        // Calculate full month gross for ESI applicability
        // Coverage (≤ ₹21,000) is judged as before — full-month gross excluding
        // Conveyance / Petrol (travel allowances) — so nobody already insured drops out
        // of ESI mid contribution period. Contributions above use total earnings.
        const fullEsicBase = Math.max(fullGross - (compMap['CONV'] || 0) - (compMap['PETROL'] || 0), 0);
        const isEsicApplicable = fullEsicBase <= 21000;

        let esicDeduction = 0;
        let employerEsic = 0;
        if (emp.esic_override !== null && emp.esic_override !== undefined) {
          const overrideVal = Number(emp.esic_override);
          // ESI contributions are rounded up to the next higher rupee
          esicDeduction = Math.ceil(esicBase * (overrideVal / 100) - 1e-9);
          if (overrideVal > 0) {
            employerEsic = Math.ceil(esicBase * 0.0325 - 1e-9);
          } else {
            employerEsic = 0;
          }
        } else if (isEsicApplicable) {
          const esicResult = calculateESIC(esicBase, false, fullEsicBase);
          esicDeduction = esicResult.employeeContribution;
          employerEsic = esicResult.employerContribution;
        }

        // PT — slab tables are state-specific. Only MP is implemented today, so route MP
        // (and unset / unknown states) through calculatePT and skip others with PT = 0 so we
        // never silently mis-deduct PT for a non-MP employee.
        const ptState = (emp.pt_state || 'MP').toUpperCase();
        // CTC now includes employer PF, which is not salary — PT, LWF and TDS are
        // based on the employee's gross earnings from the structure instead.
        const annualGross = fullGross * 12;
        const ptResult = ptState === 'MP' ? calculatePT(annualGross, month) : null;
        const ptDeduction = ptResult ? (ptResult.monthlyAmount || 0) : 0;

        // LWF (MP) — half-yearly deduction in June & December. Other states' LWF rules differ;
        // fold into other_deductions so the schema doesn't need a new column.
        let lwfEmployee = 0;
        let lwfEmployer = 0;
        if (emp.lwf_applicable && ptState === 'MP') {
          const designation = String(emp.designation || '').toLowerCase();
          const isManagerial = designation.includes('manager') || designation.includes('supervisor') || designation.includes('director') || designation.includes('head');
          const lwfRes = calculateLWF(fullGross, isManagerial, month);
          if (lwfRes.applicable) {
            lwfEmployee = lwfRes.employeeContribution || 0;
            lwfEmployer = lwfRes.employerContribution || 0;
          }
        }

        // TDS
        let tdsDeduction = 0;
        if (emp.tds_applicable) {
          const regime = emp.tax_regime || 'NEW';
          const sec = investmentsBySection[emp.id] || {};
          const decl = declMap[emp.id] || {};

          // HRA exemption (old regime only): min(actual HRA, rent - 10% basic, 50%/40% of basic)
          let hraExemption = 0;
          if (regime === 'OLD') {
            // "Salary" for HRA exemption = Basic + DA (forming part of retirement benefits)
            const annualBasic = ((compMap['BASIC'] || 0) + (compMap['DA'] || 0) + (compMap['VDA'] || 0)) * 12;
            const annualHra = (compMap['HRA'] || 0) * 12;
            const annualRent = (Number(decl.rent_paid) || 0) * 12;
            const metroPct = decl.is_metro_city ? 0.5 : 0.4;
            if (annualRent > 0 && annualBasic > 0) {
              hraExemption = Math.max(0, Math.min(
                annualHra,
                annualRent - 0.1 * annualBasic,
                metroPct * annualBasic
              ));
            }
          }

          const tdsResult = calculateTDS({
            grossAnnualSalary: annualGross,
            regime,
            section80c: (sec['80C'] || 0) + (Number(decl.section_80c) || 0),
            section80d: (sec['80D'] || 0) + (Number(decl.section_80d) || 0),
            hraExemption,
            otherDeductions: Number(decl.other_deductions) || 0,
            otherIncome: Number(decl.other_income) || 0,
            previousEmployerIncome: emp.previous_employer_income || 0,
            previousEmployerTds: emp.previous_employer_tds || 0,
          });
          tdsDeduction = tdsResult.monthlyTds || 0;
        }

        // LWF rolls into other_deductions for storage (no schema change).
        const otherDeductions = lwfEmployee;

        // Loan and Advance recovery. Everything above is withheld first, so the
        // recovery is capped at what is actually left in the pay packet — the
        // amount stored here is the amount genuinely withheld, which is what the
        // loan ledger is credited with when the payslip is paid.
        const statutoryDeductions = pfDeduction + esicDeduction + ptDeduction + tdsDeduction + otherDeductions;
        const availableForRecovery = Math.max(grossEarnings - statutoryDeductions, 0);
        const recovery = planLoanDeductions(loansMap[emp.id] || [], {
          month,
          year,
          available: availableForRecovery,
        });
        const loanDeduction = recovery.loanDeduction;
        const advanceDeduction = recovery.advanceDeduction;

        const totalDeductions = statutoryDeductions + loanDeduction + advanceDeduction;
        // Employer PF/ESI are the employer's own liability and are paid on top of wages.
        // They must never be recovered from the employee's pay (SS Code; EPFO FAQ Q14-15),
        // so net = gross earnings − employee-side deductions only.
        const netSalary = Math.max(grossEarnings - totalDeductions, 0);

        const payrollId = generateId();
        await conn.execute(`
          INSERT INTO payroll (id, employee_id, month, year, total_working_days, paid_days,
            basic_salary, da, hra, conveyance, petrol_allowance, medical, special_allowance, bonus, overtime, arrears, reimbursements, gross_earnings,
            pf_deduction, esic_deduction, pt_deduction, tds_deduction, loan_deduction, advance_deduction, other_deductions, total_deductions,
            net_salary, employer_pf, employer_esic, ctc_monthly, status)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON DUPLICATE KEY UPDATE
            total_working_days = VALUES(total_working_days), paid_days = VALUES(paid_days),
            basic_salary = VALUES(basic_salary), da = VALUES(da), hra = VALUES(hra), conveyance = VALUES(conveyance),
            petrol_allowance = VALUES(petrol_allowance),
            medical = VALUES(medical), special_allowance = VALUES(special_allowance),
            bonus = VALUES(bonus), overtime = VALUES(overtime), arrears = VALUES(arrears),
            reimbursements = VALUES(reimbursements), gross_earnings = VALUES(gross_earnings),
            pf_deduction = VALUES(pf_deduction), esic_deduction = VALUES(esic_deduction),
            pt_deduction = VALUES(pt_deduction), tds_deduction = VALUES(tds_deduction),
            loan_deduction = VALUES(loan_deduction), advance_deduction = VALUES(advance_deduction),
            other_deductions = VALUES(other_deductions), total_deductions = VALUES(total_deductions),
            net_salary = VALUES(net_salary), employer_pf = VALUES(employer_pf),
            employer_esic = VALUES(employer_esic), ctc_monthly = VALUES(ctc_monthly), status = VALUES(status),
            -- remarks are entered by hand in Edit and survive re-processing
            updated_at = NOW()
        `, [
          payrollId, emp.id, month, year, totalWorkingDays, paidDays,
          basic, da, hra, conv, petrol, med, spl, bonus, overtime, arrears, reimbursements, grossEarnings,
          pfDeduction, esicDeduction, ptDeduction, tdsDeduction, loanDeduction, advanceDeduction, otherDeductions, totalDeductions,
          netSalary, employerPf, employerEsic, emp.ctc_monthly ?? null, 'DRAFT'
        ]);
      }

      await conn.commit();
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }

    // Audit log
    try {
      await pool.execute(`INSERT INTO audit_logs (id, company_id, action, entity_type, entity_id, details, performed_by) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [generateId(), companyId, 'PAYROLL_PROCESSED', 'payroll', `${month}-${year}`, JSON.stringify({ month, year, count: employees.length }), 'system']);
    } catch(e) { console.error('audit error:', e.message); }

    return NextResponse.json({
      success: true,
      processedCount: employees.length - skippedLocked,
      skippedLockedCount: skippedLocked,
    });
  } catch (error) {
    console.error('Payroll processing error:', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

export async function PUT(request) {
  try {
    const pool = getPool();
    const body = await request.json();
    const { action, month, year, company_id } = body;
    const companyId = await getSecureCompanyId(request);

    if (action === 'approve') {
      await pool.execute(`
        UPDATE payroll SET status = 'APPROVED', approved_at = NOW(), updated_at = NOW()
        WHERE month = ? AND year = ? AND status = 'DRAFT'
        AND employee_id IN (SELECT id FROM employees WHERE company_id = ?)
      `, [month, year, companyId]);

      try {
        await pool.execute(`INSERT INTO audit_logs (id, company_id, action, entity_type, entity_id, details, performed_by) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [generateId(), companyId, 'PAYROLL_APPROVED', 'payroll', `${month}-${year}`, JSON.stringify({ month, year }), 'system']);
      } catch(e) { console.error('audit error:', e.message); }
    } else if (action === 'mark_paid') {
      const conn = await pool.getConnection();
      try {
        await conn.beginTransaction();

        // Get payrolls that are about to be marked as PAID
        const [payrollsToPay] = await conn.execute(`
          SELECT id, employee_id, loan_deduction, advance_deduction 
          FROM payroll 
          WHERE month = ? AND year = ? AND status = 'APPROVED'
          AND employee_id IN (SELECT id FROM employees WHERE company_id = ?)
        `, [month, year, companyId]);

        // Credit the loan ledger with what each payslip actually withheld.
        // Advances count here too — they used to be ignored, so an imprest
        // balance never came down however many times it was deducted.
        for (const payroll of payrollsToPay) {
          await applyLoanRepayments(conn, {
            employeeId: payroll.employee_id,
            source: 'PAYROLL',
            sourceId: payroll.id,
            month,
            year,
            loanDeduction: payroll.loan_deduction,
            advanceDeduction: payroll.advance_deduction,
          });
        }

        await conn.execute(`
          UPDATE payroll SET status = 'PAID', paid_at = NOW(), updated_at = NOW()
          WHERE month = ? AND year = ? AND status = 'APPROVED'
          AND employee_id IN (SELECT id FROM employees WHERE company_id = ?)
        `, [month, year, companyId]);

        await conn.commit();
      } catch (err) {
        await conn.rollback();
        throw err;
      } finally {
        conn.release();
      }

      try {
        await pool.execute(`INSERT INTO audit_logs (id, company_id, action, entity_type, entity_id, details, performed_by) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [generateId(), companyId, 'PAYROLL_PAID', 'payroll', `${month}-${year}`, JSON.stringify({ month, year }), 'system']);
      } catch(e) { console.error('audit error:', e.message); }
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

// DELETE — clear payroll records for a given month/year
// Only DRAFT records can be deleted. Use ?month=X&year=Y&company=Z
// Pass scope=all to delete ALL statuses (admin override)
export async function DELETE(request) {
  try {
    const pool = getPool();
    const { searchParams } = new URL(request.url);
    const month = parseInt(searchParams.get('month'));
    const year = parseInt(searchParams.get('year'));
    const companyId = await getSecureCompanyId(request);
    const scope = searchParams.get('scope') || 'draft';

    if (!month || !year) {
      return NextResponse.json({ error: 'month and year are required' }, { status: 400 });
    }

    let statusClause = `AND p.status = 'DRAFT'`;
    if (scope === 'all') {
      statusClause = ''; // Delete all statuses
    }

    const conn = await pool.getConnection();
    let result;
    try {
      await conn.beginTransaction();

      // Hand back any loan repayment these payslips had posted, otherwise the
      // outstanding balance stays reduced for a payslip that no longer exists.
      const [doomed] = await conn.execute(`
        SELECT p.id FROM payroll p
        JOIN employees e ON e.id = p.employee_id
        WHERE p.month = ? AND p.year = ? AND e.company_id = ? ${statusClause}
      `, [month, year, companyId]);

      for (const row of doomed) {
        await reverseLoanRepayments(conn, { source: 'PAYROLL', sourceId: row.id });
      }

      [result] = await conn.execute(`
        DELETE p FROM payroll p
        JOIN employees e ON e.id = p.employee_id
        WHERE p.month = ? AND p.year = ? AND e.company_id = ? ${statusClause}
      `, [month, year, companyId]);

      await conn.commit();
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }

    try {
      await pool.execute(`INSERT INTO audit_logs (id, company_id, action, entity_type, entity_id, details, performed_by) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [generateId(), companyId, 'PAYROLL_DELETED', 'payroll', `${month}-${year}`, JSON.stringify({ month, year, scope, deleted: result.affectedRows }), 'admin']);
    } catch (e) { console.error('audit:', e.message); }

    return NextResponse.json({ success: true, deleted: result.affectedRows });
  } catch (error) {
    console.error('DELETE /api/payroll:', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
