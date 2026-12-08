// Shared salary auto-breakdown logic.
// Single source of truth used by:
//   - employee creation (app/api/employees/route.js)
//   - bulk auto-breakdown tool (app/api/salary-structures/auto-breakdown/route.js)
//
// Given an annual CTC and the company template, it splits the monthly CTC into
// the fixed statutory components. Special Allowance is the balancing figure.
// When a skill category is given, the split is made MP-minimum-wage compliant:
// Basic ≥ notified basic and Basic + DA (VDA) ≥ notified minimum, taking the room
// from allowances. If the CTC itself is below the minimum, the result totals
// more than the CTC (compare breakdownTotal() with the CTC).

import { makeMinimumWageCompliant } from './compliance/minimum-wage-mp.js';
import { calculatePF, codeWagesFromComponents } from './compliance/pf.js';
import { ESIC_CONFIG } from './compliance/esic.js';

const EARNING_ORDER = ['BASIC', 'DA', 'HRA', 'CONV', 'PETROL', 'MED', 'SPL'];

// Read the template percentages/amounts from system_settings (with sane fallbacks).
export async function getBreakdownTemplate(pool) {
  const setting = async (key, fallback) => {
    const [[row]] = await pool.execute(
      'SELECT setting_value FROM system_settings WHERE setting_key = ?',
      [key]
    );
    return row ? Number(row.setting_value) : fallback;
  };
  return {
    basic_pct: await setting('template_basic_pct', 50),
    hra_pct: await setting('template_hra_pct', 40),
    conv: await setting('template_conv_amount', 1600),
    petrol: await setting('template_petrol_amount', 0),
    med: await setting('template_med_amount', 1250),
  };
}

// CTC = gross earnings + employer PF (12%) + employer ESI (3.25%, when the
// employee is ESI-covered). Employer contributions are the employer's own cost:
// never part of Basic/earnings and never deducted from pay, but part of CTC.
//
// opts: { pfApplicable = true, esicOverride = null }
//   pfApplicable : false when the employee has opted out of PF (pf_override = 0)
//   esicOverride : employees.esic_override — 0 = not covered, > 0 = force-covered,
//                  null = covered when gross (excl. conveyance/petrol) ≤ ₹21,000

const toMap = (components) => (Array.isArray(components) ? toAmountMap(components) : (components || {}));
const grossOf = (map) => Object.values(map).reduce((s, v) => s + (Number(v) || 0), 0);

export function employerPfFor(components, { pfApplicable = true } = {}) {
  if (!pfApplicable) return 0;
  return calculatePF(codeWagesFromComponents(toMap(components))).employerContribution;
}

export function employerEsiFor(components, { esicOverride = null } = {}) {
  const map = toMap(components);
  const gross = grossOf(map);
  if (esicOverride !== null && esicOverride !== undefined && esicOverride !== '') {
    if (!(Number(esicOverride) > 0)) return 0;
  } else {
    const coverage = gross - (Number(map.CONV) || 0) - (Number(map.PETROL) || 0);
    if (coverage > ESIC_CONFIG.WAGE_CEILING) return 0;
  }
  return Math.ceil(gross * ESIC_CONFIG.EMPLOYER_RATE - 1e-9);
}

/** Options for employerPfFor / employerEsiFor / ctcMonthlyFor from an employee row. */
export function statutoryOpts(emp = {}) {
  const pfo = emp.pf_override;
  return {
    pfApplicable: !(pfo !== null && pfo !== undefined && pfo !== '' && Number(pfo) === 0),
    esicOverride: emp.esic_override === '' ? null : (emp.esic_override ?? null),
  };
}

/** { gross, employerPf, employerEsi, ctc } for a full-month structure. */
export function ctcPartsFor(components, opts) {
  const map = toMap(components);
  const gross = grossOf(map);
  const employerPf = employerPfFor(map, opts);
  const employerEsi = employerEsiFor(map, opts);
  return { gross, employerPf, employerEsi, ctc: gross + employerPf + employerEsi };
}

export function ctcMonthlyFor(components, opts) {
  return ctcPartsFor(components, opts).ctc;
}

// Split a monthly gross into template components (+ minimum wage when a
// minimum-wage spec is given: an MP skill category string, or
// { skillCategory, ptState, workLocation } from minimumWageSpec()).
function splitGross(monthly, template, skillCategory) {
  const basic = Math.round(monthly * (template.basic_pct / 100));
  const hra = Math.round(basic * (template.hra_pct / 100));
  const conv = Math.round(template.conv);
  const petrol = Math.round(template.petrol);
  const med = Math.round(template.med);
  const special = Math.max(monthly - basic - hra - conv - petrol - med, 0);

  const base = [
    { code: 'BASIC', monthly: basic },
    { code: 'HRA', monthly: hra },
    { code: 'CONV', monthly: conv },
    ...(petrol > 0 ? [{ code: 'PETROL', monthly: petrol }] : []),
    { code: 'MED', monthly: med },
    { code: 'SPL', monthly: special },
  ];
  if (!skillCategory) return base;

  const fixed = makeMinimumWageCompliant(toAmountMap(base), skillCategory).amounts;
  return EARNING_ORDER
    .filter(code => code === 'BASIC' || (fixed[code] || 0) > 0)
    .map(code => ({ code, monthly: fixed[code] || 0 }));
}

// Compute the earnings breakdown for a given annual CTC. The CTC includes the
// employer's PF and ESI, so gross = CTC − employer PF − employer ESI (solved
// iteratively, since both depend on the split). Returns [{ code, monthly }] —
// earnings only. If the CTC is below minimum wage + employer contributions, the
// earnings are still compliant and ctcMonthlyFor(result) will exceed the CTC.
export function computeBreakdown(ctcAnnual, template, skillCategory = null, opts = {}) {
  const ctcMonthly = Math.round(Number(ctcAnnual) / 12);
  let gross = ctcMonthly;
  let parts = splitGross(gross, template, skillCategory);
  const seen = new Set([gross]);
  for (let i = 0; i < 20; i++) {
    const { employerPf, employerEsi } = ctcPartsFor(parts, opts);
    const next = Math.max(ctcMonthly - employerPf - employerEsi, 0);
    if (next === gross) break;
    if (seen.has(next)) { // oscillating at the ESI ₹21,000 edge — take the lower gross
      gross = Math.min(gross, next);
      parts = splitGross(gross, template, skillCategory);
      break;
    }
    seen.add(next);
    gross = next;
    parts = splitGross(gross, template, skillCategory);
  }
  return parts;
}

// Sum of a breakdown's monthly amounts (gross earnings).
export function breakdownTotal(components) {
  return components.reduce((s, c) => s + (Number(c.monthly ?? c.monthly_amount) || 0), 0);
}

// Normalize a component list into a comparable { CODE: monthly } map (integers).
export function toAmountMap(components) {
  const map = {};
  for (const c of components) {
    map[c.code] = Math.round(Number(c.monthly ?? c.monthly_amount) || 0);
  }
  return map;
}

// True when two breakdowns are identical (same codes, same rounded amounts).
export function breakdownsEqual(a, b) {
  const ma = toAmountMap(a);
  const mb = toAmountMap(b);
  const keys = new Set([...Object.keys(ma), ...Object.keys(mb)]);
  for (const k of keys) {
    if ((ma[k] || 0) !== (mb[k] || 0)) return false;
  }
  return true;
}

export { EARNING_ORDER };
