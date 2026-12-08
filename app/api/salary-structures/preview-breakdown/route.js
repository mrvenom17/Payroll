import { NextResponse } from 'next/server';
import { getPool } from '@/lib/db';
import { getBreakdownTemplate, computeBreakdown, breakdownTotal, ctcPartsFor, statutoryOpts } from '@/lib/salaryBreakdown';
import { minimumWageSpec } from '@/lib/compliance/minimum-wage-mp';

// GET — compute the template breakdown for an ad-hoc CTC (no DB write).
// Used by the salary-structure editor's "Auto Break-down" button so a CTC can
// be split without hand-entering every component.
// Query: ?ctc_annual=NNN  (or ?ctc_monthly=NNN) [&employee=ID | &skill_category=...]
// With an employee (or skill category) the split is made MP-minimum-wage compliant.
export async function GET(request) {
  try {
    const pool = getPool();
    const { searchParams } = new URL(request.url);

    let ctcAnnual = Number(searchParams.get('ctc_annual'));
    const ctcMonthly = Number(searchParams.get('ctc_monthly'));
    if ((!ctcAnnual || ctcAnnual <= 0) && ctcMonthly > 0) {
      ctcAnnual = Math.round(ctcMonthly * 12);
    }
    if (!ctcAnnual || ctcAnnual <= 0) {
      return NextResponse.json({ error: 'A positive ctc_annual (or ctc_monthly) is required' }, { status: 400 });
    }

    const template = await getBreakdownTemplate(pool);

    let skillCategory = searchParams.get('skill_category') || null;
    let opts = { pfApplicable: true, esicOverride: null };
    const employeeId = searchParams.get('employee');
    if (employeeId) {
      const [[emp]] = await pool.execute('SELECT skill_category, pt_state, work_location, pf_override, esic_override FROM employees WHERE id = ?', [employeeId]);
      if (emp) skillCategory = minimumWageSpec(emp);
      if (emp) opts = statutoryOpts(emp);
    }

    // Component names for display (fall back to code if a component is missing).
    const [comps] = await pool.execute(`SELECT code, name FROM salary_components WHERE type = 'EARNING'`);
    const codeToName = Object.fromEntries(comps.map(c => [c.code, c.name]));

    // CTC = gross earnings + employer PF + employer ESI (employer contributions
    // are not part of earnings).
    const breakdown = computeBreakdown(ctcAnnual, template, skillCategory, opts);
    const componentsTotal = breakdownTotal(breakdown);
    const { employerPf, employerEsi } = ctcPartsFor(breakdown, opts);
    const components = breakdown.map(c => ({
      code: c.code,
      name: codeToName[c.code] || c.code,
      monthly: c.monthly,
      annual: c.monthly * 12,
    }));

    return NextResponse.json({
      ctc_annual: ctcAnnual,
      ctc_monthly: Math.round(ctcAnnual / 12),
      template,
      components,
      components_total: componentsTotal,
      employer_pf: employerPf,
      employer_esi: employerEsi,
      ctc_monthly_required: componentsTotal + employerPf + employerEsi,
      skill_category: skillCategory,
      ctc_raised_to_minimum: componentsTotal + employerPf + employerEsi > Math.round(ctcAnnual / 12),
    });
  } catch (e) {
    console.error('GET /api/salary-structures/preview-breakdown:', e);
    return NextResponse.json({ error: e.message }, { status: 500 });
  }
}
