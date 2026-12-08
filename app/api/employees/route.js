import { NextResponse } from 'next/server';
import { getSecureCompanyId } from '@/lib/authHelper';
import { getPool, generateId } from '@/lib/db';
import { getBreakdownTemplate, computeBreakdown, ctcMonthlyFor, statutoryOpts } from '@/lib/salaryBreakdown';
import { makeMinimumWageCompliant, minimumWageSpec, workState } from '@/lib/compliance/minimum-wage-mp';

export async function GET(request) {
  try {
    const pool = getPool();
    const { searchParams } = new URL(request.url);
    const companyId = await getSecureCompanyId(request);
    const search = searchParams.get('search') || '';
    const status = searchParams.get('status') || 'all';
    const department = searchParams.get('department') || '';

    let query = `
      SELECT e.*, d.name as department_name, d.code as department_code,
             rm.full_name as reporting_manager_name,
             ss.ctc_annual, ss.ctc_monthly,
             (SELECT ssd.monthly_amount FROM salary_structure_details ssd JOIN salary_components sc ON sc.id = ssd.component_id
               WHERE ssd.salary_structure_id = ss.id AND sc.code = 'BASIC' LIMIT 1) AS basic_monthly,
             (SELECT COALESCE(SUM(ssd.monthly_amount), 0) FROM salary_structure_details ssd JOIN salary_components sc ON sc.id = ssd.component_id
               WHERE ssd.salary_structure_id = ss.id AND sc.code IN ('DA', 'VDA')) AS da_monthly
      FROM employees e
      LEFT JOIN departments d ON e.department_id = d.id
      LEFT JOIN employees rm ON e.reporting_manager_id = rm.id
      LEFT JOIN salary_structures ss ON ss.employee_id = e.id
      WHERE e.company_id = ?
    `;
    const params = [companyId];

    if (search) {
      query += ` AND (e.full_name LIKE ? OR e.employee_code LIKE ? OR e.email_id LIKE ? OR e.mobile_number LIKE ?)`;
      const searchTerm = `%${search}%`;
      params.push(searchTerm, searchTerm, searchTerm, searchTerm);
    }

    if (status === 'active') {
      query += ` AND e.is_active = 1`;
    } else if (status === 'inactive') {
      query += ` AND e.is_active = 0`;
    }

    if (department) {
      query += ` AND e.department_id = ?`;
      params.push(department);
    }

    query += ` ORDER BY e.employee_code ASC`;

    const [employees] = await pool.execute(query, params);

    return NextResponse.json({ employees });
  } catch (error) {
    console.error('GET /api/employees error:', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const pool = getPool();
    const body = await request.json();

    // Generate employee code
    const companyId = await getSecureCompanyId(request);
    const [[company]] = await pool.execute('SELECT code FROM companies WHERE id = ?', [companyId]);
    const [[lastEmp]] = await pool.execute(
      "SELECT employee_code FROM employees WHERE company_id = ? ORDER BY employee_code DESC LIMIT 1",
      [companyId]
    );

    let nextNum = 1;
    if (lastEmp) {
      const parts = lastEmp.employee_code.split('-');
      nextNum = parseInt(parts[1]) + 1;
    }
    const employeeCode = `${company.code}-${String(nextNum).padStart(3, '0')}`;

    // Normalize FK fields: empty/whitespace -> null, then verify referenced row exists
    const normalizeFk = (v) => {
      if (!v) return null;
      if (typeof v !== 'string') return null;
      const t = v.trim();
      return t === '' || t.toLowerCase() === 'null' || t.toLowerCase() === 'undefined' || t === '0' ? null : t;
    };
    body.reporting_manager_id = normalizeFk(body.reporting_manager_id);
    body.department_id = normalizeFk(body.department_id);
    // State of work drives PT/LWF and minimum wage — infer UP from the work location if not given.
    if (!body.pt_state) body.pt_state = workState({ workLocation: body.work_location });

    if (body.reporting_manager_id) {
      const [[mgr]] = await pool.execute('SELECT id FROM employees WHERE id = ?', [body.reporting_manager_id]);
      if (!mgr) {
        console.warn('[employees POST] reporting_manager_id not found, nulling:', body.reporting_manager_id);
        body.reporting_manager_id = null;
      }
    }
    if (body.department_id) {
      const [[dept]] = await pool.execute('SELECT id FROM departments WHERE id = ?', [body.department_id]);
      if (!dept) {
        console.warn('[employees POST] department_id not found, nulling:', body.department_id);
        body.department_id = null;
      }
    }

    const id = generateId();
    const fields = [
      'company_id', 'employee_code', 'full_name', 'father_spouse_name',
      'date_of_birth', 'gender', 'mobile_number', 'email_id',
      'current_address', 'permanent_address', 'joining_date',
      'department_id', 'designation', 'reporting_manager_id',
      'employment_type', 'work_location', 'probation_end_date',
      'pan_number', 'aadhaar_number', 'uan', 'pf_number',
      'esic_number', 'pt_state', 'lwf_applicable', 'tds_applicable',
      'previous_employer_income', 'previous_employer_tds',
      'bank_name', 'account_number', 'ifsc_code', 'branch_name',
      'payment_mode', 'tax_regime', 'skill_category'
    ];

    const values = [id, companyId, employeeCode];
    const placeholders = ['?', '?', '?'];

    fields.slice(2).forEach(field => {
      const v = body[field];
      values.push(v === undefined || v === '' ? null : v);
      placeholders.push('?');
    });

    const insertFields = ['id', ...fields];
    await pool.execute(
      `INSERT INTO employees (${insertFields.join(', ')}) VALUES (${placeholders.join(', ')})`,
      values
    );

    // Salary structure: prefer explicit components from client (manual entry).
    // Fall back to auto-breakdown using template settings if only ctc_annual is given.
    const hasExplicitComponents = Array.isArray(body.salary_components) && body.salary_components.length > 0;

    if (hasExplicitComponents || (body.ctc_annual && body.ctc_annual > 0)) {
      // Resolve the components by code
      const [allComps] = await pool.execute(`SELECT id, code FROM salary_components WHERE type='EARNING'`);
      const codeToId = Object.fromEntries(allComps.map(c => [c.code, c.id]));

      // MP minimum wage applies (Basic + VDA) unless the employee works in another state.
      // Minimum wage by state of work (MP, or UP by district); null if not covered.
      const skillCategory = minimumWageSpec(body);
      // Employer PF / ESI that go into CTC (PF opt-out via pf_override = 0, ESI via esic_override)
      const ctcOpts = statutoryOpts(body);

      let comps;
      if (hasExplicitComponents) {
        let amounts = {};
        for (const c of body.salary_components) {
          if (codeToId[c.code]) amounts[c.code] = Math.max(0, Math.round(Number(c.monthly_amount) || 0));
        }
        if (skillCategory) amounts = makeMinimumWageCompliant(amounts, skillCategory).amounts;
        comps = Object.entries(amounts)
          .map(([code, monthly]) => ({ component_id: codeToId[code], monthly }))
          .filter(c => c.component_id);
      } else {
        // Auto-breakdown from the company template (same logic the bulk tool uses).
        const template = await getBreakdownTemplate(pool);
        comps = computeBreakdown(parseFloat(body.ctc_annual), template, skillCategory, ctcOpts)
          .map(c => ({ component_id: codeToId[c.code], monthly: c.monthly }))
          .filter(c => c.component_id);
      }

      // CTC = gross + employer PF + employer ESI (paid separately, never from the employee).
      const amountsByCode = {};
      for (const c of comps) { const code = Object.keys(codeToId).find(k => codeToId[k] === c.component_id); if (code) amountsByCode[code] = c.monthly; }
      const ctcMonthlyCalc = ctcMonthlyFor(amountsByCode, ctcOpts);
      // Auto mode: the entered CTC already includes employer PF + ESI (raised only if below minimum).
      // Manual mode: components are earnings, so CTC is computed from them.
      const ctcAnnual = hasExplicitComponents
        ? ctcMonthlyCalc * 12
        : Math.max(Math.round(parseFloat(body.ctc_annual)), ctcMonthlyCalc * 12);
      const ctcMonthly = Math.round(ctcAnnual / 12);

      const structId = generateId();
      await pool.execute(
        'INSERT INTO salary_structures (id, employee_id, ctc_annual, ctc_monthly, effective_from) VALUES (?, ?, ?, ?, ?)',
        [structId, id, ctcAnnual, ctcMonthly, body.joining_date || new Date().toISOString().split('T')[0]]
      );

      for (const c of comps) {
        await pool.execute(
          'INSERT INTO salary_structure_details (id, salary_structure_id, component_id, monthly_amount, annual_amount) VALUES (?, ?, ?, ?, ?)',
          [generateId(), structId, c.component_id, c.monthly, c.monthly * 12]
        );
      }
    }

    const [[newEmployee]] = await pool.execute('SELECT * FROM employees WHERE id = ?', [id]);
    return NextResponse.json({ employee: newEmployee, employeeCode }, { status: 201 });
  } catch (error) {
    console.error('POST /api/employees error:', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
