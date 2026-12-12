import { NextResponse } from 'next/server';
import { getSecureCompanyId, getSession } from '@/lib/authHelper';
import { getPool, generateId } from '@/lib/db';
import { settleAllLoans, reverseLoanRepayments } from '@/lib/loans';
import { calculateGratuity } from '@/lib/compliance/gratuity';
import { codeWagesFromComponents } from '@/lib/compliance/pf';

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
};

// Net settlement = everything payable − everything recoverable.
function finalAmountOf(f) {
  return num(
    num(f.salary_payable) + num(f.expense_payable) + num(f.leave_encashment) +
    num(f.gratuity) + num(f.bonus_payable) -
    num(f.notice_period_recovery) - num(f.pending_deductions) - num(f.asset_recovery_amount)
  );
}

// Notice pay shortfall: when the employee served fewer days than the notice
// period, recover (required − served) × daily gross, daily gross = monthly
// gross ÷ 30 (notice runs in calendar days). Gross = fixed monthly earnings
// from the salary structure (OT / bonus excluded), falling back to CTC/month.
async function noticeDailyRate(pool, employeeId) {
  const [rows] = await pool.execute(`
    SELECT ssd.monthly_amount, sc.code, ss.ctc_monthly
    FROM salary_structures ss
    LEFT JOIN salary_structure_details ssd ON ssd.salary_structure_id = ss.id
    LEFT JOIN salary_components sc ON sc.id = ssd.component_id AND sc.type = 'EARNING'
    WHERE ss.employee_id = ?
  `, [employeeId]);
  let gross = 0;
  let ctc = 0;
  for (const r of rows) {
    ctc = Number(r.ctc_monthly) || ctc;
    if (r.code && !['OT', 'BONUS'].includes(r.code)) gross += Number(r.monthly_amount) || 0;
  }
  if (gross <= 0) gross = ctc;
  return { monthlyGross: num(gross), dailyRate: num(gross / 30) };
}

function noticeRecoveryOf(dailyRate, requiredDays, servedDays) {
  const shortfall = Math.max(0, (parseInt(requiredDays, 10) || 0) - (parseInt(servedDays, 10) || 0));
  return { shortfall, amount: Math.round(shortfall * dailyRate) };
}

const servedOf = (v) => (v === undefined || v === null || v === '' ? null : Math.max(0, parseInt(v, 10) || 0));

// Fields HR may edit on a settlement that hasn't been paid.
const EDITABLE_AMOUNTS = ['salary_payable', 'expense_payable', 'leave_encashment', 'gratuity',
  'bonus_payable', 'notice_period_recovery', 'pending_deductions', 'asset_recovery_amount'];

export async function GET(request) {
  try {
    const pool = getPool();
    const { searchParams } = new URL(request.url);
    const companyId = await getSecureCompanyId(request);

    const [settlements] = await pool.execute(`
      SELECT f.*, e.full_name, e.employee_code, e.designation, e.joining_date,
             e.bank_name, e.account_number, e.ifsc_code, e.exit_date, e.exit_reason,
             d.name as department_name
      FROM fnf_settlements f
      JOIN employees e ON f.employee_id = e.id
      LEFT JOIN departments d ON e.department_id = d.id
      WHERE e.company_id = ?
      ORDER BY f.created_at DESC
    `, [companyId]);

    // Attach payments per settlement
    const settlementIds = settlements.map(s => s.id);
    let paymentsBySettlement = {};
    if (settlementIds.length > 0) {
      const placeholders = settlementIds.map(() => '?').join(',');
      const [payments] = await pool.execute(
        `SELECT * FROM payments WHERE payment_kind = 'FNF' AND reference_id IN (${placeholders}) ORDER BY payment_date DESC`,
        settlementIds
      );
      payments.forEach(p => {
        (paymentsBySettlement[p.reference_id] ||= []).push(p);
      });
    }
    settlements.forEach(s => { s.payments = paymentsBySettlement[s.id] || []; });

    // Get exited employees without FNF
    const [exitedWithoutFnf] = await pool.execute(`
      SELECT e.id, e.full_name, e.employee_code, e.designation, e.exit_date, e.exit_reason, e.joining_date
      FROM employees e
      WHERE e.company_id = ? AND e.is_active = 0
      AND e.id NOT IN (SELECT employee_id FROM fnf_settlements)
      ORDER BY e.exit_date DESC
    `, [companyId]);

    // Daily gross for notice-pay recovery preview in the forms.
    const empIds = [...new Set([...settlements.map(x => x.employee_id), ...exitedWithoutFnf.map(x => x.id)])];
    const rates = {};
    for (const eid of empIds) rates[eid] = (await noticeDailyRate(pool, eid)).dailyRate;
    settlements.forEach(x => { x.notice_daily_rate = rates[x.employee_id] || 0; });
    exitedWithoutFnf.forEach(x => { x.notice_daily_rate = rates[x.id] || 0; });

    const [[company]] = await pool.execute('SELECT name, address FROM companies WHERE id = ?', [companyId]);

    return NextResponse.json({ settlements, exitedWithoutFnf, company: company || null });
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const pool = getPool();
    const body = await request.json();

    const [[emp]] = await pool.execute(`
      SELECT e.*, ss.ctc_monthly, ss.ctc_annual
      FROM employees e
      LEFT JOIN salary_structures ss ON ss.employee_id = e.id
      WHERE e.id = ?
    `, [body.employee_id]);

    if (!emp) return NextResponse.json({ error: 'Employee not found' }, { status: 404 });

    // Calculate components
    const [components] = await pool.execute(`
      SELECT ssd.monthly_amount, sc.code
      FROM salary_structure_details ssd
      JOIN salary_components sc ON sc.id = ssd.component_id
      JOIN salary_structures ss ON ss.id = ssd.salary_structure_id
      WHERE ss.employee_id = ?
    `, [body.employee_id]);

    // Labour Codes: gratuity and leave encashment are on "wages" = Basic + DA, with
    // allowances above 50% of pay added back — never less than Basic + DA.
    const compMap = {};
    for (const c of components) compMap[c.code] = Number(c.monthly_amount) || 0;
    const basicMonthly = codeWagesFromComponents(compMap);

    // Calculate gratuity via shared helper (5y eligibility, 15×LDS/26, ₹25L tax-free cap)
    let gratuity = 0;
    if (emp.joining_date && body.last_working_date) {
      const g = calculateGratuity(basicMonthly, null, emp.joining_date, body.last_working_date);
      if (g.eligible) gratuity = g.amount;
    }

    // Calculate leave encashment (EL balance × daily rate)
    const [[lastAtt]] = await pool.execute(`
      SELECT el_balance FROM attendance WHERE employee_id = ?
      ORDER BY year DESC, month DESC LIMIT 1
    `, [body.employee_id]);
    const elBalance = lastAtt?.el_balance || 0;
    const dailyRate = Math.round(basicMonthly / 26); // Labour Code wages, not CTC
    const leaveEncashment = Math.round(elBalance * dailyRate);

    // Pending loans
    const [[pendingLoans]] = await pool.execute(`
      SELECT SUM(balance_outstanding) as total FROM loans
      WHERE employee_id = ? AND status = 'ACTIVE'
    `, [body.employee_id]);
    const pendingDeductions = (pendingLoans?.total || 0) + (body.pending_deductions || 0);

    const noticeDays = body.notice_period_days === undefined || body.notice_period_days === ''
      ? 30 : Math.max(0, parseInt(body.notice_period_days, 10) || 0);
    const noticeServed = servedOf(body.notice_served_days);
    const { monthlyGross, dailyRate: noticeRate } = await noticeDailyRate(pool, body.employee_id);
    const notice = noticeRecoveryOf(noticeRate, noticeDays, noticeServed ?? noticeDays);
    // Auto unless HR switched to a manual figure.
    const noticePeriodRecovery = body.notice_recovery_auto === false
      ? num(body.notice_period_recovery)
      : notice.amount;
    const bonusPayable = num(body.bonus_payable);
    const assetRecoveryAmount = num(body.asset_recovery_amount);
    const salaryPayable = num(body.salary_payable);
    const expensePayable = num(body.expense_payable);

    const finalAmount = finalAmountOf({
      salary_payable: salaryPayable, expense_payable: expensePayable,
      leave_encashment: leaveEncashment, gratuity, bonus_payable: bonusPayable,
      notice_period_recovery: noticePeriodRecovery, pending_deductions: pendingDeductions,
      asset_recovery_amount: assetRecoveryAmount,
    });

    const id = generateId();
    await pool.execute(`
      INSERT INTO fnf_settlements (id, employee_id, last_working_date, notice_period_days, notice_served_days,
        notice_period_recovery, salary_payable, expense_payable,
        leave_encashment, gratuity, bonus_payable, pending_deductions, asset_recovery, asset_recovery_amount,
        noc_status, final_amount, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'DRAFT')
    `, [id, body.employee_id, body.last_working_date, noticeDays, noticeServed,
      noticePeriodRecovery, salaryPayable, expensePayable, leaveEncashment, gratuity, bonusPayable, pendingDeductions,
      body.asset_recovery ? 1 : 0, assetRecoveryAmount, body.noc_status || 'PENDING', finalAmount]);

    const [[settlement]] = await pool.execute('SELECT * FROM fnf_settlements WHERE id = ?', [id]);
    return NextResponse.json({ settlement, details: {
      basicMonthly, elBalance, dailyRate,
      notice: { monthlyGross, dailyRate: noticeRate, shortfall: notice.shortfall, auto: body.notice_recovery_auto !== false },
    } }, { status: 201 });
  } catch (error) {
    console.error('FNF error:', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

// DELETE — clear settlements
//   ?id=<settlement_id>  → delete one
//   ?company=<id>&scope=all  → delete every settlement under company (clears history)
export async function DELETE(request) {
  try {
    const pool = getPool();
    const { searchParams } = new URL(request.url);
    const id = searchParams.get('id');
    const scope = searchParams.get('scope');
    const companyId = await getSecureCompanyId(request);

    if (id) {
      const [[s]] = await pool.execute('SELECT employee_id FROM fnf_settlements WHERE id = ?', [id]);
      if (!s) return NextResponse.json({ error: 'Not found' }, { status: 404 });

      const conn = await pool.getConnection();
      try {
        await conn.beginTransaction();
        // Put back any loan balance this settlement had recovered.
        await reverseLoanRepayments(conn, { source: 'FNF', sourceId: id });
        await conn.execute(`DELETE FROM payments WHERE payment_kind = 'FNF' AND reference_id = ?`, [id]);
        await conn.execute('DELETE FROM fnf_settlements WHERE id = ?', [id]);
        await conn.commit();
      } catch (err) {
        await conn.rollback();
        throw err;
      } finally {
        conn.release();
      }
      return NextResponse.json({ success: true, deleted: 1 });
    }

    if (scope === 'all') {
      const [rows] = await pool.execute(
        `SELECT f.id FROM fnf_settlements f JOIN employees e ON e.id = f.employee_id WHERE e.company_id = ?`,
        [companyId]
      );
      const ids = rows.map(r => r.id);

      if (ids.length > 0) {
        const conn = await pool.getConnection();
        try {
          await conn.beginTransaction();
          for (const sid of ids) {
            await reverseLoanRepayments(conn, { source: 'FNF', sourceId: sid });
          }
          const ph = ids.map(() => '?').join(',');
          await conn.execute(`DELETE FROM payments WHERE payment_kind = 'FNF' AND reference_id IN (${ph})`, ids);
          await conn.execute(`DELETE FROM fnf_settlements WHERE id IN (${ph})`, ids);
          await conn.commit();
        } catch (err) {
          await conn.rollback();
          throw err;
        } finally {
          conn.release();
        }
      }

      try {
        await pool.execute(`INSERT INTO audit_logs (id, company_id, action, entity_type, entity_id, details, performed_by) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [generateId(), companyId, 'FNF_CLEARED_ALL', 'fnf_settlement', null, JSON.stringify({ count: ids.length }), 'admin']);
      } catch (e) { console.error('audit:', e.message); }
      return NextResponse.json({ success: true, deleted: ids.length });
    }

    return NextResponse.json({ error: 'Provide id=<settlement_id> or scope=all&company=<id>' }, { status: 400 });
  } catch (error) {
    console.error('FNF DELETE:', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

// PUT — actions: 'update' | 'letter' | 'approve' | 'pay' | 'cancel'
//   update : edit amounts / dates / NOC of a DRAFT or APPROVED settlement
//            (an APPROVED one goes back to DRAFT for re-approval)
//   letter : save the editable settlement letter text (any status)
export async function PUT(request) {
  try {
    const pool = getPool();
    const body = await request.json();
    const { id, action } = body;
    if (!id || !action) {
      return NextResponse.json({ error: 'id and action are required' }, { status: 400 });
    }

    const [[settlement]] = await pool.execute('SELECT * FROM fnf_settlements WHERE id = ?', [id]);
    if (!settlement) return NextResponse.json({ error: 'Settlement not found' }, { status: 404 });

    const [[emp]] = await pool.execute('SELECT company_id FROM employees WHERE id = ?', [settlement.employee_id]);
    const session = await getSession(request);
    if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    if (session.role !== 'super_admin' && emp?.company_id !== session.company_id) {
      return NextResponse.json({ error: 'Settlement not found' }, { status: 404 });
    }

    if (action === 'update') {
      if (settlement.status === 'PAID') {
        return NextResponse.json({ error: 'A PAID settlement cannot be edited' }, { status: 400 });
      }
      const next = { ...settlement };
      for (const k of EDITABLE_AMOUNTS) {
        if (body[k] !== undefined) {
          const v = num(body[k]);
          if (v < 0) return NextResponse.json({ error: `${k} cannot be negative` }, { status: 400 });
          next[k] = v;
        }
      }
      if (body.last_working_date) next.last_working_date = body.last_working_date;
      if (body.notice_period_days !== undefined) next.notice_period_days = parseInt(body.notice_period_days, 10) || 0;
      if (body.notice_served_days !== undefined) next.notice_served_days = servedOf(body.notice_served_days);
      if (body.notice_recovery_auto) {
        const { dailyRate } = await noticeDailyRate(pool, settlement.employee_id);
        next.notice_period_recovery = noticeRecoveryOf(
          dailyRate, next.notice_period_days, next.notice_served_days ?? next.notice_period_days).amount;
      }
      if (body.noc_status && ['PENDING', 'CLEARED', 'REJECTED'].includes(body.noc_status)) next.noc_status = body.noc_status;
      if (body.asset_recovery !== undefined) next.asset_recovery = body.asset_recovery ? 1 : 0;
      if (!next.asset_recovery) next.asset_recovery_amount = 0;
      next.final_amount = finalAmountOf(next);

      await pool.execute(`
        UPDATE fnf_settlements
        SET last_working_date = ?, notice_period_days = ?, notice_served_days = ?, notice_period_recovery = ?,
            salary_payable = ?, expense_payable = ?, leave_encashment = ?, gratuity = ?,
            bonus_payable = ?, pending_deductions = ?, asset_recovery = ?, asset_recovery_amount = ?,
            noc_status = ?, final_amount = ?, status = 'DRAFT', updated_at = NOW()
        WHERE id = ?
      `, [next.last_working_date, next.notice_period_days, next.notice_served_days ?? null, next.notice_period_recovery,
        next.salary_payable, next.expense_payable, next.leave_encashment, next.gratuity,
        next.bonus_payable, next.pending_deductions, next.asset_recovery, next.asset_recovery_amount,
        next.noc_status, next.final_amount, id]);

      try {
        await pool.execute(`INSERT INTO audit_logs (id, company_id, action, entity_type, entity_id, details, performed_by) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [generateId(), emp?.company_id, 'FNF_EDITED', 'fnf_settlement', id,
            JSON.stringify({ before: settlement.final_amount, after: next.final_amount }), 'admin']);
      } catch (e) { console.error('audit:', e.message); }

      const [[updated]] = await pool.execute('SELECT * FROM fnf_settlements WHERE id = ?', [id]);
      return NextResponse.json({ success: true, settlement: updated });
    }

    if (action === 'letter') {
      const text = typeof body.letter_text === 'string' ? body.letter_text.slice(0, 100000) : null;
      await pool.execute('UPDATE fnf_settlements SET letter_text = ?, updated_at = NOW() WHERE id = ?', [text, id]);
      return NextResponse.json({ success: true });
    }

    if (action === 'approve') {
      if (settlement.status !== 'DRAFT') {
        return NextResponse.json({ error: `Cannot approve settlement in ${settlement.status} state` }, { status: 400 });
      }
      await pool.execute(`UPDATE fnf_settlements SET status = 'APPROVED', updated_at = NOW() WHERE id = ?`, [id]);
      try {
        await pool.execute(`INSERT INTO audit_logs (id, company_id, action, entity_type, entity_id, details, performed_by) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [generateId(), emp?.company_id, 'FNF_APPROVED', 'fnf_settlement', id, JSON.stringify({ amount: settlement.final_amount }), 'admin']);
      } catch (e) { console.error('audit:', e.message); }
      return NextResponse.json({ success: true });
    }

    if (action === 'pay') {
      if (settlement.status !== 'APPROVED') {
        return NextResponse.json({ error: `Settlement must be APPROVED before payment (current: ${settlement.status})` }, { status: 400 });
      }
      const {
        payment_mode = 'NEFT', payment_date, payment_reference, payment_bank,
        cheque_number, cheque_bank, cheque_date, utr_number, from_bank_account,
        payment_notes,
      } = body;

      if (!payment_date) return NextResponse.json({ error: 'payment_date is required' }, { status: 400 });

      const mode = String(payment_mode).toUpperCase();
      if (!['NEFT','CHEQUE','CASH','UPI','IMPS','RTGS','RAZORPAY'].includes(mode)) {
        return NextResponse.json({ error: 'Unsupported payment_mode' }, { status: 400 });
      }
      if (mode === 'CHEQUE' && !cheque_number) {
        return NextResponse.json({ error: 'cheque_number is required for CHEQUE payments' }, { status: 400 });
      }
      if ((mode === 'NEFT' || mode === 'IMPS' || mode === 'RTGS') && !(utr_number || payment_reference)) {
        return NextResponse.json({ error: `${mode} requires utr_number / payment_reference` }, { status: 400 });
      }

      const conn = await pool.getConnection();
      try {
        await conn.beginTransaction();

        await conn.execute(`
          UPDATE fnf_settlements
          SET status = 'PAID',
              payment_mode = ?,
              payment_reference = ?,
              payment_bank = ?,
              payment_date = ?,
              payment_notes = ?,
              paid_at = NOW(),
              updated_at = NOW()
          WHERE id = ?
        `, [
          mode,
          payment_reference || utr_number || cheque_number || null,
          payment_bank || cheque_bank || from_bank_account || null,
          payment_date,
          payment_notes || null,
          id
        ]);

        await conn.execute(`
          INSERT INTO payments (id, payment_kind, reference_id, employee_id, company_id, amount, payment_mode,
            payment_date, utr_number, from_bank_account, cheque_number, cheque_bank, cheque_date, notes, status)
          VALUES (?, 'FNF', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'COMPLETED')
        `, [
          generateId(), id, settlement.employee_id, emp?.company_id,
          settlement.final_amount, mode, payment_date,
          utr_number || (mode !== 'CHEQUE' ? payment_reference : null) || null,
          from_bank_account || null,
          cheque_number || null, cheque_bank || null, cheque_date || null,
          payment_notes || null,
        ]);

        if (mode === 'CHEQUE' && cheque_number) {
          const next = String(parseInt(cheque_number, 10) + 1).padStart(cheque_number.length, '0');
          await conn.execute(`
            INSERT INTO system_settings (setting_key, setting_value, updated_at) VALUES ('next_cheque_number', ?, NOW())
            ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value), updated_at = NOW()
          `, [next]);
        }

        // The settlement already netted off every outstanding loan through
        // pending_deductions, so once it is paid those loans are recovered in
        // full — post them to the ledger and close them, rather than leaving a
        // balance behind on an employee who has been fully settled.
        await settleAllLoans(conn, {
          employeeId: settlement.employee_id,
          source: 'FNF',
          sourceId: id,
        });

        await conn.commit();
      } catch (err) {
        await conn.rollback();
        throw err;
      } finally {
        conn.release();
      }

      try {
        await pool.execute(`INSERT INTO audit_logs (id, company_id, action, entity_type, entity_id, details, performed_by) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [generateId(), emp?.company_id, 'FNF_PAID', 'fnf_settlement', id,
            JSON.stringify({ mode, amount: settlement.final_amount, ref: payment_reference || utr_number || cheque_number }), 'admin']);
      } catch (e) { console.error('audit:', e.message); }

      return NextResponse.json({ success: true });
    }

    if (action === 'cancel') {
      await pool.execute(`UPDATE fnf_settlements SET status = 'DRAFT', updated_at = NOW() WHERE id = ?`, [id]);
      return NextResponse.json({ success: true });
    }

    return NextResponse.json({ error: `Unknown action: ${action}` }, { status: 400 });
  } catch (error) {
    console.error('FNF PUT error:', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
