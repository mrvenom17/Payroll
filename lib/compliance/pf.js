/**
 * Provident Fund Calculator — India
 * Code on Social Security, 2020 (Chapter III — EPF) / EPF Scheme
 *
 * Rates
 *   Employee: 12% of PF wages
 *   Employer: 12% of PF wages (3.67% EPF + 8.33% EPS)
 *   EDLI: 0.50%, Admin charges: 0.50% (employer cost, not deducted)
 *
 * Statutory wage ceiling (S.O. 5109(E), 17-Sep-2026; EPFO FAQs Q7–Q11, Q39)
 *   Up to 16-Sep-2026 : ₹15,000/month  (EPS max ₹1,250, EDLI max ₹75)
 *   From 17-Sep-2026  : ₹25,000/month  (EPS max ₹2,083, EDLI max ₹125)
 *   September 2026 is apportioned: 1–16 Sep on ₹15,000, 17–30 Sep on ₹25,000.
 *
 * PF wages — Labour Code definition (Code on Wages s.2(y) = SS Code s.2(88)),
 * applied by this payroll from payroll month Nov-2026:
 *   Wages = Basic + DA + Retaining Allowance. The excluded payments (HRA, conveyance,
 *   other allowances, overtime, commission, employer PF/pension contribution, bonus)
 *   may not exceed 50% of all remuneration; any excess is added back to wages
 *   (MoLE FAQs 30-12-2025 & Additional FAQs 16-03-2026 — employer PF counts in
 *   total remuneration; gratuity and ESI do not). Hence:
 *     PF wages = max(Basic + DA,  50% × (gross pay + employer PF))
 *   PF wages therefore never fall below Basic + DA. The test is monthly, on the
 *   remuneration actually payable for the month (i.e. after LOP proration).
 */

const PF_CONFIG = {
  WAGE_CEILING_OLD: 15000,
  WAGE_CEILING: 25000,           // current ceiling (from 17-Sep-2026)
  CEILING_REVISED_ON: { year: 2026, month: 9, day: 17 },
  EMPLOYEE_RATE: 0.12,
  EMPLOYER_RATE: 0.12,
  EPF_RATE: 0.0367,              // Employer's EPF share
  EPS_RATE: 0.0833,              // Employer's EPS share
  EDLI_RATE: 0.005,              // Employer's EDLI
  ADMIN_RATE: 0.005,             // Admin charges
  // Labour Code "50% wages" rule — first payroll period it applies to
  LABOUR_CODE_FROM: { year: 2026, month: 11 },
  MIN_WAGE_SHARE: 0.5,
  // MoLE Additional FAQ: employer PF/pension contribution is part of "all remuneration"
  INCLUDE_EMPLOYER_PF_IN_REMUNERATION: true,
};

const periodIndex = (month, year) => Number(year) * 12 + Number(month);

/** True when the Labour Code wage definition applies to the given payroll period. */
export function isLabourCodeApplicable(month, year) {
  const { year: y, month: m } = PF_CONFIG.LABOUR_CODE_FROM;
  return periodIndex(month, year) >= periodIndex(m, y);
}

/**
 * Split of a payroll month into segments with their wage ceiling.
 * Returns [{ share, ceiling }] where shares sum to 1.
 */
export function getCeilingSegments(month, year) {
  const { year: ry, month: rm, day: rd } = PF_CONFIG.CEILING_REVISED_ON;
  if (month == null || year == null) return [{ share: 1, ceiling: PF_CONFIG.WAGE_CEILING }];
  const p = periodIndex(month, year);
  const r = periodIndex(rm, ry);
  if (p < r) return [{ share: 1, ceiling: PF_CONFIG.WAGE_CEILING_OLD }];
  if (p > r) return [{ share: 1, ceiling: PF_CONFIG.WAGE_CEILING }];
  const days = new Date(ry, rm, 0).getDate();      // 30 for Sep
  const oldDays = rd - 1;                           // 1–16 Sep
  return [
    { share: oldDays / days, ceiling: PF_CONFIG.WAGE_CEILING_OLD },
    { share: (days - oldDays) / days, ceiling: PF_CONFIG.WAGE_CEILING },
  ];
}

/** Statutory wage ceiling for a payroll month (Sep-2026 returns the day-weighted figure). */
export function getPFWageCeiling(month, year) {
  return Math.round(getCeilingSegments(month, year).reduce((s, g) => s + g.share * g.ceiling, 0));
}

/** PF wages limited to the statutory ceiling for the period (apportioned for Sep-2026). */
export function capPFWages(wages, month, year) {
  const w = Math.max(Number(wages) || 0, 0);
  return Math.round(getCeilingSegments(month, year).reduce((s, g) => s + g.share * Math.min(w, g.ceiling), 0));
}

/**
 * Calculate PF contributions on given PF wages.
 * @param {number} pfWages - Monthly PF wages (see computePFWages)
 * @param {Object|boolean} [opts] - { month, year, voluntaryHigher }; a boolean is
 *   accepted for backward compatibility and means voluntaryHigher.
 */
export function calculatePF(pfWages, opts = {}) {
  const { month, year, voluntaryHigher = false } = typeof opts === 'boolean' ? { voluntaryHigher: opts } : opts;
  const wages = Math.max(Number(pfWages) || 0, 0);
  const statutoryBase = capPFWages(wages, month, year);
  const wageBase = voluntaryHigher ? wages : statutoryBase;

  const employeeContribution = Math.round(wageBase * PF_CONFIG.EMPLOYEE_RATE);

  // Employer split — EPS is always restricted to the statutory ceiling
  const epsContribution = Math.round(statutoryBase * PF_CONFIG.EPS_RATE);
  const employerContribution = Math.round(wageBase * PF_CONFIG.EMPLOYER_RATE);
  const epfContribution = employerContribution - epsContribution;

  // Additional employer charges (on wages up to the ceiling)
  const edli = Math.round(statutoryBase * PF_CONFIG.EDLI_RATE);
  const adminCharges = Math.round(statutoryBase * PF_CONFIG.ADMIN_RATE);

  return {
    pfWages: wages,
    wageBase,
    ceiling: getPFWageCeiling(month, year),
    employeeContribution,
    employerContribution,
    epfContribution,
    epsContribution,
    edli,
    adminCharges,
    totalEmployerCost: employerContribution + edli + adminCharges,
    totalContribution: employeeContribution + employerContribution,
  };
}

/**
 * Labour Code "wages" (Code on Wages s.2(y) / SS Code s.2(88)), no date gate:
 *   max(Basic + DA, 50% × (gross + employer PF)).
 * Used for PF (from Nov-2026), gratuity and leave encashment.
 * @param {Object} p
 * @param {number} p.basic   - Basic for the month (pro-rated where relevant)
 * @param {number} [p.da]    - DA / VDA / retaining allowance
 * @param {number} p.gross   - Total pay for the month (all earnings)
 * @param {number} [p.month] - Period, for the PF ceiling used in employer PF
 * @param {number} [p.year]
 * @param {boolean} [p.employerPf=true] - false when no employer PF is paid
 */
export function computeCodeWages({ basic = 0, da = 0, gross = 0, month, year, employerPf = true }) {
  const basicDa = Math.max(Number(basic) || 0, 0) + Math.max(Number(da) || 0, 0);
  const grossPay = Math.max(Number(gross) || 0, basicDa);

  // Employer PF is itself part of "all remuneration" and depends on wages, so solve
  // the 50% test as a fixed point (monotone, converges in a few steps).
  const includeEr = employerPf && PF_CONFIG.INCLUDE_EMPLOYER_PF_IN_REMUNERATION;
  let wages = Math.max(basicDa, Math.ceil(grossPay * PF_CONFIG.MIN_WAGE_SHARE));
  let total = grossPay;
  for (let i = 0; i < 20; i++) {
    const er = includeEr ? Math.round(capPFWages(wages, month, year) * PF_CONFIG.EMPLOYER_RATE) : 0;
    total = grossPay + er;
    const next = Math.max(basicDa, Math.ceil(total * PF_CONFIG.MIN_WAGE_SHARE));
    if (next === wages) break;
    wages = next;
  }
  return { wages, basicDa, deemedAddition: wages - basicDa, totalRemuneration: total };
}

/**
 * PF wages for a payroll period: Labour Code wages from Nov-2026 (see
 * computeCodeWages), Basic + DA before that.
 * @returns {{ wages, basicDa, deemedAddition, totalRemuneration, labourCode }}
 */
export function computePFWages({ basic = 0, da = 0, gross = 0, month, year, employerPf = true }) {
  const labourCode = isLabourCodeApplicable(month, year);
  if (!labourCode) {
    const basicDa = Math.max(Number(basic) || 0, 0) + Math.max(Number(da) || 0, 0);
    return { wages: basicDa, basicDa, deemedAddition: 0, totalRemuneration: Math.max(Number(gross) || 0, basicDa), labourCode };
  }
  return { ...computeCodeWages({ basic, da, gross, month, year, employerPf }), labourCode };
}

/**
 * Monthly Labour Code wages from a salary structure's component map
 * ({ BASIC, DA, HRA, ... } full-month amounts) — for gratuity / leave encashment.
 */
export function codeWagesFromComponents(compMap = {}) {
  const num = (k) => Number(compMap[k]) || 0;
  const gross = Object.values(compMap).reduce((s, v) => s + (Number(v) || 0), 0);
  return computeCodeWages({ basic: num('BASIC'), da: num('DA') + num('VDA'), gross }).wages;
}

export { PF_CONFIG };
