import { NextResponse } from 'next/server';
import { getPool, generateId } from '@/lib/db';
import { calculateGratuity } from '@/lib/compliance/gratuity';
import { codeWagesFromComponents } from '@/lib/compliance/pf';

export async function GET(request, { params }) {
  try {
    const pool = getPool();
    const { id } = await params;

    const [[employee]] = await pool.execute(`
      SELECT e.*, d.name as department_name, d.code as department_code,
             rm.full_name as reporting_manager_name
      FROM employees e
      LEFT JOIN departments d ON e.department_id = d.id
      LEFT JOIN employees rm ON e.reporting_manager_id = rm.id
      WHERE e.id = ?
    `, [id]);

    if (!employee) {
      return NextResponse.json({ error: 'Employee not found' }, { status: 404 });
    }

    // Get salary structure
    const [salaryStructure] = await pool.execute(`
      SELECT ss.*, ssd.*, sc.name as component_name, sc.code as component_code, sc.type as component_type
      FROM salary_structures ss
      LEFT JOIN salary_structure_details ssd ON ssd.salary_structure_id = ss.id
      LEFT JOIN salary_components sc ON sc.id = ssd.component_id
      WHERE ss.employee_id = ?
      ORDER BY sc.display_order ASC
    `, [id]);

    // Get loans — every loan, not just the active ones, so the employee's
    // record shows what has been repaid as well as what is still outstanding.
    const [loans] = await pool.execute(
      'SELECT * FROM loans WHERE employee_id = ? ORDER BY start_date DESC, created_at DESC',
      [id]
    );

    if (loans.length > 0) {
      const ph = loans.map(() => '?').join(',');
      const [repayments] = await pool.execute(`
        SELECT loan_id, source, source_id, month, year, amount, balance_before, balance_after, created_at
        FROM loan_repayments
        WHERE loan_id IN (${ph})
        ORDER BY year ASC, month ASC, created_at ASC
      `, loans.map(l => l.id));

      const byLoan = {};
      for (const r of repayments) (byLoan[r.loan_id] ||= []).push(r);
      for (const l of loans) {
        l.repayments = byLoan[l.id] || [];
        l.total_repaid = l.repayments.reduce((sum, r) => sum + Number(r.amount), 0);
      }
    }

    // Get attendance (last 6 months)
    const [attendance] = await pool.execute(`
      SELECT * FROM attendance WHERE employee_id = ?
      ORDER BY year DESC, month DESC LIMIT 6
    `, [id]);

    return NextResponse.json({
      employee,
      salaryStructure: salaryStructure.length > 0 ? {
        ctc_annual: salaryStructure[0].ctc_annual,
        ctc_monthly: salaryStructure[0].ctc_monthly,
        effective_from: salaryStructure[0].effective_from,
        components: salaryStructure.filter(s => s.component_name).map(s => ({
          name: s.component_name,
          code: s.component_code,
          type: s.component_type,
          monthly: s.monthly_amount,
          annual: s.annual_amount,
        }))
      } : null,
      loans,
      attendance,
    });
  } catch (error) {
    console.error('GET /api/employees/[id] error:', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

export async function PUT(request, { params }) {
  try {
    const pool = getPool();
    const { id } = await params;
    const body = await request.json();

    // Normalize FK fields: empty/whitespace -> null, then verify referenced row exists
    const normalizeFk = (v) => {
      if (!v) return null;
      if (typeof v !== 'string') return null;
      const t = v.trim();
      return t === '' || t.toLowerCase() === 'null' || t.toLowerCase() === 'undefined' || t === '0' ? null : t;
    };
    if (body.reporting_manager_id !== undefined) body.reporting_manager_id = normalizeFk(body.reporting_manager_id);
    if (body.department_id !== undefined) body.department_id = normalizeFk(body.department_id);

    if (body.reporting_manager_id) {
      if (body.reporting_manager_id === id) {
        body.reporting_manager_id = null;
      } else {
        const [[mgr]] = await pool.execute('SELECT id FROM employees WHERE id = ?', [body.reporting_manager_id]);
        if (!mgr) {
          console.warn('[employees PUT] reporting_manager_id not found, nulling:', body.reporting_manager_id);
          body.reporting_manager_id = null;
        }
      }
    }
    if (body.department_id) {
      const [[dept]] = await pool.execute('SELECT id FROM departments WHERE id = ?', [body.department_id]);
      if (!dept) {
        console.warn('[employees PUT] department_id not found, nulling:', body.department_id);
        body.department_id = null;
      }
    }

    const updateFields = [];
    const updateValues = [];

    // joining_date drives payroll proration for a mid-month joiner, so it is
    // editable but never nullable — the column is NOT NULL and a blank value
    // would make every later payroll run treat the employee as joining on the
    // first of the month.
    if (body.joining_date !== undefined) {
      const jd = String(body.joining_date || '').slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(jd) || isNaN(new Date(jd).getTime())) {
        return NextResponse.json(
          { error: 'joining_date must be a valid date (YYYY-MM-DD)' },
          { status: 400 }
        );
      }
      body.joining_date = jd;
    }

    const allowed = [
      'full_name', 'father_spouse_name', 'date_of_birth', 'gender',
      'mobile_number', 'email_id', 'current_address', 'permanent_address',
      'department_id', 'designation', 'reporting_manager_id',
      'joining_date',
      'employment_type', 'work_location', 'probation_end_date',
      'pan_number', 'aadhaar_number', 'uan', 'pf_number',
      'esic_number', 'pf_override', 'esic_override', 'pt_state', 'lwf_applicable', 'tds_applicable',
      'previous_employer_income', 'previous_employer_tds',
      'bank_name', 'account_number', 'ifsc_code', 'branch_name',
      'payment_mode', 'tax_regime', 'skill_category',
      'is_active', 'exit_date', 'exit_reason'
    ];

    allowed.forEach(field => {
      if (body[field] !== undefined) {
        updateFields.push(`${field} = ?`);
        updateValues.push(body[field] === '' ? null : body[field]);
      }
    });

    if (updateFields.length === 0) {
      return NextResponse.json({ error: 'No fields to update' }, { status: 400 });
    }

    updateFields.push('updated_at = NOW()');
    updateValues.push(id);

    await pool.execute(
      `UPDATE employees SET ${updateFields.join(', ')} WHERE id = ?`,
      updateValues
    );

    const [[updated]] = await pool.execute('SELECT * FROM employees WHERE id = ?', [id]);

    // AUTO FNF GENERATION HOOK
    if (updated.is_active === 0 && updated.exit_date) {
      const [[existingFnf]] = await pool.execute('SELECT id FROM fnf_settlements WHERE employee_id = ?', [id]);

      if (!existingFnf) {
        try {
          const [[ss]] = await pool.execute('SELECT ctc_monthly FROM salary_structures WHERE employee_id = ?', [id]);
          const [compRows] = await pool.execute(`
            SELECT ssd.monthly_amount, sc.code
            FROM salary_structure_details ssd
            JOIN salary_components sc ON sc.id = ssd.component_id
            JOIN salary_structures ss ON ss.id = ssd.salary_structure_id
            WHERE ss.employee_id = ? AND sc.type = 'EARNING'
          `, [id]);
          const compMap = {};
          for (const c of compRows) compMap[c.code] = Number(c.monthly_amount) || 0;
          // Labour Code wages (Basic + DA, 50% add-back) — base for gratuity & leave encashment
          const basic = codeWagesFromComponents(compMap);

          let gratuity = 0;
          if (updated.joining_date) {
            const g = calculateGratuity(basic, null, updated.joining_date, updated.exit_date);
            if (g.eligible) gratuity = g.amount;
          }

          const [[elRow]] = await pool.execute('SELECT el_balance FROM attendance WHERE employee_id = ? ORDER BY year DESC, month DESC LIMIT 1', [id]);
          const elBalance = elRow?.el_balance || 0;
          // Daily rate for leave encashment uses Labour Code wages (matches manual FNF).
          // Using CTC inflates encashment for every employee.
          const leaveEncashment = Math.round(elBalance * Math.round((basic || 0) / 26));

          const [[loanRow]] = await pool.execute("SELECT SUM(balance_outstanding) as total FROM loans WHERE employee_id = ? AND status = 'ACTIVE'", [id]);
          const pendingLoans = loanRow?.total || 0;
          const finalAmount = leaveEncashment + gratuity - pendingLoans;

          await pool.execute(`
            INSERT INTO fnf_settlements (id, employee_id, last_working_date, notice_period_days, notice_period_recovery,
              leave_encashment, gratuity, bonus_payable, pending_deductions, asset_recovery, asset_recovery_amount,
              noc_status, final_amount, status)
            VALUES (?, ?, ?, 30, 0, ?, ?, 0, ?, 0, 0, 'PENDING', ?, 'DRAFT')
          `, [generateId(), id, updated.exit_date, leaveEncashment, gratuity, pendingLoans, finalAmount]);
        } catch(err) {
          console.error('Auto FNF failed:', err);
        }
      }
    }

    return NextResponse.json({ employee: updated });
  } catch (error) {
    console.error('PUT /api/employees/[id] error:', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

export async function DELETE(request, { params }) {
  try {
    const pool = getPool();
    const { id } = await params;

    // Soft delete
    await pool.execute("UPDATE employees SET is_active = 0, exit_date = CURDATE(), updated_at = NOW() WHERE id = ?", [id]);

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('DELETE /api/employees/[id] error:', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
