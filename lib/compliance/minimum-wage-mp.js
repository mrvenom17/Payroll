/**
 * Minimum Wage — Madhya Pradesh
 * Effective: 1 October 2026 – 31 March 2027
 *
 * The notified minimum = Basic Wage + Variable Dearness Allowance (VDA ₹3,000/month).
 * Under the Code on Wages, 2019 minimum wages are tested on "wages" (Basic + DA +
 * retaining allowance); HRA, conveyance, medical, special and other allowances do
 * NOT count towards the minimum. So an employee is compliant only when
 *   Basic ≥ notified basic   AND   Basic + DA/VDA ≥ notified total.
 *
 * Unskilled:      ₹9,575 + ₹3,000  = ₹12,575/month (₹484/day)
 * Semi-skilled:   ₹10,571 + ₹3,000 = ₹13,571/month (₹522/day)
 * Skilled:        ₹12,294 + ₹3,000 = ₹15,294/month (₹588/day)
 * Highly Skilled: ₹13,919 + ₹3,000 = ₹16,919/month (₹651/day)
 */

const MINIMUM_WAGES_MP = {
  'Unskilled': { monthly: 12575, daily: 484, basic: 9575, vda: 3000 },
  'Semi-skilled': { monthly: 13571, daily: 522, basic: 10571, vda: 3000 },
  'Skilled': { monthly: 15294, daily: 588, basic: 12294, vda: 3000 },
  'Highly Skilled': { monthly: 16919, daily: 651, basic: 13919, vda: 3000 },
};

const EFFECTIVE_PERIOD = {
  from: '2026-10-01',
  to: '2027-03-31',
};

// States whose minimum wage this module covers.
const MP_STATE_CODES = ['MP'];

/**
 * Uttar Pradesh minimum wages, 1 Oct 2026 – 31 Mar 2027 (basic + VDA, monthly),
 * by district category. UP notifies Unskilled / Semi-skilled / Skilled only;
 * Highly Skilled is held to the Skilled rate.
 *   Category I  : Gautam Buddh Nagar (Noida), Ghaziabad
 *   Category II : Nagar Nigam districts
 *   Category III: all other districts
 */
const MINIMUM_WAGES_UP = {
  I: { 'Unskilled': 13883.59, 'Semi-skilled': 15271.41, 'Skilled': 17106.39 },
  II: { 'Unskilled': 13189.68, 'Semi-skilled': 14507.46, 'Skilled': 16250.86 },
  III: { 'Unskilled': 12530.25, 'Semi-skilled': 13782.30, 'Skilled': 15438.42 },
};
const UP_CATEGORY_I = ['gautam buddh nagar', 'gautam budh nagar', 'noida', 'greater noida', 'ghaziabad'];
const UP_NAGAR_NIGAM = ['lucknow', 'kanpur', 'agra', 'varanasi', 'prayagraj', 'allahabad', 'meerut', 'bareilly',
  'aligarh', 'moradabad', 'saharanpur', 'gorakhpur', 'firozabad', 'jhansi', 'mathura', 'vrindavan', 'ayodhya',
  'faizabad', 'shahjahanpur'];
// Work locations known to be in UP (used when pt_state isn't set).
const UP_LOCATIONS = [...UP_CATEGORY_I, ...UP_NAGAR_NIGAM, 'banda', 'lalitpur', 'jalaun', 'orai', 'mahoba', 'hamirpur', 'chitrakoot'];

export function upDistrictCategory(workLocation) {
  const loc = String(workLocation || '').trim().toLowerCase();
  if (UP_CATEGORY_I.some(d => loc.includes(d))) return 'I';
  if (UP_NAGAR_NIGAM.some(d => loc.includes(d))) return 'II';
  return 'III';
}

/** State of work for minimum-wage purposes: pt_state, else inferred from work location. */
export function workState({ ptState, workLocation } = {}) {
  const st = String(ptState || '').trim().toUpperCase();
  if (st) return st;
  const loc = String(workLocation || '').trim().toLowerCase();
  return UP_LOCATIONS.some(d => loc.includes(d)) ? 'UP' : 'MP';
}

// Company decision (6-Dec-2026): the company's establishment is registered in
// Gwalior, MP, so MP minimum wages apply to all employees, including those working
// in UP. Set to true to apply the UP district minimum where it is higher.
const APPLY_WORK_STATE_MINIMUM = false;

/**
 * Company policy (from Nov-2026): Basic carries the full minimum — the MP figure
 * (₹13,571 for Semi-skilled etc.) for everyone — and, where the state of work
 * notifies a higher minimum (e.g. UP districts), that higher statutory figure.
 * @param {string|Object} spec - MP skill category, or { skillCategory, ptState, workLocation }
 * @returns {{ monthly, basic, vda, state, source }}
 */
export function resolveMinimum(spec) {
  const o = typeof spec === 'string' ? { skillCategory: spec, ptState: 'MP' } : (spec || {});
  const cat = MINIMUM_WAGES_MP[o.skillCategory] ? o.skillCategory : 'Unskilled';
  const mp = MINIMUM_WAGES_MP[cat];
  const state = workState(o);
  if (state === 'UP' && APPLY_WORK_STATE_MINIMUM) {
    const dc = upDistrictCategory(o.workLocation);
    const upCat = cat === 'Highly Skilled' ? 'Skilled' : cat;
    const upMonthly = Math.ceil(MINIMUM_WAGES_UP[dc][upCat]);
    const monthly = Math.max(mp.monthly, upMonthly);
    return { monthly, basic: monthly, vda: 0, state, source: upMonthly > mp.monthly ? `UP Category ${dc} statutory minimum` : 'Company policy (MP rate)' };
  }
  return { ...mp, state, source: state === 'MP' ? 'MP minimum wage' : 'MP minimum wage (Gwalior establishment)' };
}

/** Minimum-wage spec for an employee row, or null if the state isn't covered. */
export function minimumWageSpec(emp) {
  if (!emp) return null;
  const state = workState({ ptState: emp.pt_state, workLocation: emp.work_location });
  if (state !== 'MP' && state !== 'UP') return null;
  return { skillCategory: emp.skill_category || 'Unskilled', ptState: state, workLocation: emp.work_location };
}

// Company pay policy (7-Dec-2026, from Nov-2026): Basic is never below ₹13,571 —
// Unskilled staff are paid the Semi-skilled figure. Skilled ₹15,294 and Highly
// Skilled ₹16,919 follow the notified minimum. This is above the statutory minimum,
// so validateMinimumWage() still tests the statutory figure.
const COMPANY_MIN_BASIC = 13571;

/** Basic the company pays for a minimum-wage spec (statutory minimum or policy floor). */
export function policyBasic(spec) {
  return Math.max(resolveMinimum(spec).monthly, COMPANY_MIN_BASIC);
}

// Allowances are trimmed in this order to make room for Basic + VDA within the same CTC.
const TRIM_ORDER = ['SPL', 'MED', 'CONV', 'PETROL', 'HRA'];

export function getMinimumWage(skillCategory = 'Unskilled') {
  return MINIMUM_WAGES_MP[skillCategory] || MINIMUM_WAGES_MP['Unskilled'];
}

/**
 * Validate an employee's monthly structure against MP minimum wage.
 * @param {Object} amounts - { BASIC, DA, ... } full-month amounts
 * @param {string} skillCategory
 */
export function validateMinimumWage(amounts, spec = 'Unskilled') {
  const min = resolveMinimum(spec);
  const skillCategory = typeof spec === 'string' ? spec : (spec?.skillCategory || 'Unskilled');

  // Backward compatible: a bare number is treated as Basic + DA.
  const a = typeof amounts === 'number' ? { BASIC: amounts } : (amounts || {});
  const basic = Number(a.BASIC) || 0;
  const da = (Number(a.DA) || 0) + (Number(a.VDA) || 0);
  const wages = basic + da;
  const basicShort = Math.max(min.basic - basic, 0);
  const totalShort = Math.max(min.monthly - wages, 0);
  const shortfall = Math.max(basicShort, totalShort);
  const valid = shortfall === 0;

  return {
    valid,
    skillCategory,
    requiredBasic: min.basic,
    requiredVda: min.vda,
    requiredMinimum: min.monthly,
    actualBasic: basic,
    actualDa: da,
    actualWages: wages,
    shortfall,
    dailyRequired: min.daily,
    message: valid
      ? `✓ Compliant — Basic + DA ₹${wages.toLocaleString('en-IN')} meets ${min.source} ₹${min.monthly.toLocaleString('en-IN')} (${skillCategory})`
      : `✗ Below minimum — Basic + DA ₹${wages.toLocaleString('en-IN')} vs ${min.source} ₹${min.monthly.toLocaleString('en-IN')} for ${skillCategory}`,
    effectivePeriod: EFFECTIVE_PERIOD,
  };
}

/**
 * Restructure a monthly component map so it meets MP minimum wage while keeping
 * the same gross wherever possible.
 *   Company policy (from Nov-2026): Basic carries the full notified minimum
 *   (basic + VDA, e.g. ₹13,571 for Semi-skilled) — any DA/VDA is merged into
 *   Basic. The extra is taken from allowances in TRIM_ORDER; if they can't absorb
 *   it, gross rises (a pay increase is legally unavoidable).
 * @param {Object} amounts - { BASIC, DA, HRA, CONV, PETROL, MED, SPL } monthly
 * @returns {{ amounts, changed, oldTotal, newTotal, increase }}
 */
export function makeMinimumWageCompliant(amounts, spec = 'Unskilled') {
  const min = resolveMinimum(spec);
  const out = {};
  for (const [k, v] of Object.entries(amounts || {})) out[k] = Math.round(Number(v) || 0);
  if (out.VDA) { out.DA = (out.DA || 0) + out.VDA; delete out.VDA; }
  const oldTotal = Object.values(out).reduce((s, v) => s + v, 0);

  const basicDa = (out.BASIC || 0) + (out.DA || 0);
  const newBasic = Math.max(basicDa, min.monthly, COMPANY_MIN_BASIC);
  let need = newBasic - basicDa;
  out.BASIC = newBasic;
  delete out.DA;

  for (const code of TRIM_ORDER) {
    if (need <= 0) break;
    const take = Math.min(out[code] || 0, need);
    if (take > 0) { out[code] -= take; need -= take; }
  }

  for (const k of Object.keys(out)) if (out[k] === 0 && k !== 'BASIC') delete out[k];
  const newTotal = Object.values(out).reduce((s, v) => s + v, 0);
  const changed = Object.keys({ ...amounts, ...out }).some(k => (Math.round(Number(amounts?.[k]) || 0)) !== (out[k] || 0));
  return { amounts: out, changed, oldTotal, newTotal, increase: newTotal - oldTotal };
}

/** True when the MP minimum wage applies to an employee's state of work. */
export function isMpEmployee(ptState) {
  return MP_STATE_CODES.includes(String(ptState || 'MP').toUpperCase());
}

export { MINIMUM_WAGES_MP, MINIMUM_WAGES_UP, EFFECTIVE_PERIOD, TRIM_ORDER, APPLY_WORK_STATE_MINIMUM, COMPANY_MIN_BASIC };
