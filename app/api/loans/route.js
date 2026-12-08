import { NextResponse } from 'next/server';
import { getSecureCompanyId } from '@/lib/authHelper';
import { getPool, generateId } from '@/lib/db';
import { isAdvanceType } from '@/lib/loans';

export async function GET(request) {
  try {
    const pool = getPool();
    const { searchParams } = new URL(request.url);
    const companyId = await getSecureCompanyId(request);
    const status = searchParams.get('status') || '';

    let query = `
      SELECT l.*, e.full_name, e.employee_code, e.designation
      FROM loans l
      JOIN employees e ON l.employee_id = e.id
      WHERE e.company_id = ?
    `;
    const params = [companyId];

    if (status) {
      query += ' AND l.status = ?';
      params.push(status);
    }

    query += ' ORDER BY l.created_at DESC';
    const [loans] = await pool.execute(query, params);

    // Attach each loan's repayment history so the outstanding balance on screen
    // can always be traced to the payslips that reduced it.
    if (loans.length > 0) {
      const ids = loans.map(l => l.id);
      const ph = ids.map(() => '?').join(',');
      const [repayments] = await pool.execute(`
        SELECT r.loan_id, r.source, r.source_id, r.month, r.year, r.amount,
               r.balance_before, r.balance_after, r.created_at
        FROM loan_repayments r
        WHERE r.loan_id IN (${ph})
        ORDER BY r.year ASC, r.month ASC, r.created_at ASC
      `, ids);

      const byLoan = {};
      for (const r of repayments) (byLoan[r.loan_id] ||= []).push(r);
      for (const l of loans) {
        l.repayments = byLoan[l.id] || [];
        l.total_repaid = l.repayments.reduce((s, r) => s + Number(r.amount), 0);
      }
    }

    const active = loans.filter(l => l.status === 'ACTIVE');
    const summary = {
      totalActive: active.length,
      totalOutstanding: active.reduce((s, l) => s + Number(l.balance_outstanding), 0),
      totalDisbursed: loans.reduce((s, l) => s + Number(l.loan_amount), 0),
      totalRecovered: loans.reduce((s, l) => s + (Number(l.total_repaid) || 0), 0),
      loanOutstanding: active.filter(l => !isAdvanceType(l.loan_type))
        .reduce((s, l) => s + Number(l.balance_outstanding), 0),
      advanceOutstanding: active.filter(l => isAdvanceType(l.loan_type))
        .reduce((s, l) => s + Number(l.balance_outstanding), 0),
    };

    return NextResponse.json({ loans, summary });
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const pool = getPool();
    const body = await request.json();

    if (!body.employee_id) return NextResponse.json({ error: 'employee_id is required' }, { status: 400 });
    if (!body.loan_amount || body.loan_amount <= 0) return NextResponse.json({ error: 'loan_amount must be positive' }, { status: 400 });

    // A blank EMI used to be stored as 0, and payroll then deducted
    // min(0, balance) = nothing — the loan sat there forever. No EMI plan means
    // "recover it on the next payslip", so store the full amount as the EMI.
    const loanAmount = parseFloat(body.loan_amount);
    const requestedEmi = parseFloat(body.emi_amount);
    const emiAmount = Number.isFinite(requestedEmi) && requestedEmi > 0 ? requestedEmi : loanAmount;
    const totalEmis = Math.max(Math.ceil(loanAmount / emiAmount), 1);

    const id = generateId();

    await pool.execute(`
      INSERT INTO loans (id, employee_id, loan_type, loan_amount, emi_amount, total_emis, balance_outstanding, start_date, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE')
    `, [id, body.employee_id, body.loan_type || 'Advance', loanAmount, emiAmount, totalEmis, loanAmount, body.start_date || new Date().toISOString().split('T')[0]]);

    // Audit log
    try {
      const [[emp]] = await pool.execute('SELECT company_id FROM employees WHERE id = ?', [body.employee_id]);
      await pool.execute(`INSERT INTO audit_logs (id, company_id, action, entity_type, entity_id, details, performed_by) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [generateId(), emp?.company_id, 'LOAN_CREATED', 'loan', id, JSON.stringify({ employee_id: body.employee_id, amount: body.loan_amount, type: body.loan_type }), 'admin']);
    } catch (e) { console.error('audit:', e.message); }

    const [[loan]] = await pool.execute('SELECT * FROM loans WHERE id = ?', [id]);
    return NextResponse.json({ success: true, id, loan }, { status: 201 });
  } catch (error) {
    console.error('POST /api/loans:', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

// PUT — edit loan fields, or perform actions: 'close', 'write_off', 'reactivate'
export async function PUT(request) {
  try {
    const pool = getPool();
    const body = await request.json();
    const { id, action } = body;

    if (!id) return NextResponse.json({ error: 'Loan id is required' }, { status: 400 });

    const [[loan]] = await pool.execute('SELECT * FROM loans WHERE id = ?', [id]);
    if (!loan) return NextResponse.json({ error: 'Loan not found' }, { status: 404 });

    // Action-based updates
    if (action === 'close') {
      if (loan.status !== 'ACTIVE') {
        return NextResponse.json({ error: `Cannot close a loan in ${loan.status} state` }, { status: 400 });
      }
      await pool.execute(
        `UPDATE loans SET status = 'CLOSED', balance_outstanding = 0, paid_emis = total_emis, end_date = CURDATE() WHERE id = ?`,
        [id]
      );
      try {
        const [[emp]] = await pool.execute('SELECT company_id FROM employees WHERE id = ?', [loan.employee_id]);
        await pool.execute(`INSERT INTO audit_logs (id, company_id, action, entity_type, entity_id, details, performed_by) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [generateId(), emp?.company_id, 'LOAN_CLOSED', 'loan', id, JSON.stringify({ amount: loan.loan_amount }), 'admin']);
      } catch (e) { console.error('audit:', e.message); }
      return NextResponse.json({ success: true });
    }

    if (action === 'write_off') {
      if (loan.status !== 'ACTIVE') {
        return NextResponse.json({ error: `Cannot write off a loan in ${loan.status} state` }, { status: 400 });
      }
      await pool.execute(
        `UPDATE loans SET status = 'WRITTEN_OFF', end_date = CURDATE() WHERE id = ?`,
        [id]
      );
      try {
        const [[emp]] = await pool.execute('SELECT company_id FROM employees WHERE id = ?', [loan.employee_id]);
        await pool.execute(`INSERT INTO audit_logs (id, company_id, action, entity_type, entity_id, details, performed_by) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [generateId(), emp?.company_id, 'LOAN_WRITTEN_OFF', 'loan', id, JSON.stringify({ outstanding: loan.balance_outstanding }), 'admin']);
      } catch (e) { console.error('audit:', e.message); }
      return NextResponse.json({ success: true });
    }

    if (action === 'reactivate') {
      if (loan.status === 'ACTIVE') {
        return NextResponse.json({ error: 'Loan is already active' }, { status: 400 });
      }
      await pool.execute(`UPDATE loans SET status = 'ACTIVE', end_date = NULL WHERE id = ?`, [id]);
      return NextResponse.json({ success: true });
    }

    // Generic field updates — manual corrections by an admin.
    // Allowed on ACTIVE loans and on CLOSED ones (so a balance closed in error,
    // or one already settled outside the system, can be put right). A written-off
    // loan has to be reactivated first — that is a deliberate business decision.
    if (loan.status === 'WRITTEN_OFF') {
      return NextResponse.json(
        { error: 'Cannot edit a written-off loan. Reactivate it first.' },
        { status: 400 }
      );
    }

    const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
    const updates = [];
    const values = [];
    const changed = {};

    if (body.loan_type !== undefined && body.loan_type !== null && body.loan_type !== '') {
      updates.push('loan_type = ?');
      values.push(body.loan_type);
      if (body.loan_type !== loan.loan_type) changed.loan_type = { from: loan.loan_type, to: body.loan_type };
    }

    if (body.start_date) {
      updates.push('start_date = ?');
      values.push(String(body.start_date).slice(0, 10));
    }

    // Outstanding balance — the manual correction this whole block exists for.
    let newBalance = round2(loan.balance_outstanding);
    if (body.balance_outstanding !== undefined && body.balance_outstanding !== null && body.balance_outstanding !== '') {
      const parsed = parseFloat(body.balance_outstanding);
      if (!Number.isFinite(parsed) || parsed < 0) {
        return NextResponse.json({ error: 'Outstanding balance must be zero or a positive number' }, { status: 400 });
      }
      if (parsed > Number(loan.loan_amount)) {
        return NextResponse.json(
          { error: `Outstanding balance cannot exceed the loan amount (${loan.loan_amount})` },
          { status: 400 }
        );
      }
      newBalance = round2(parsed);
      if (newBalance !== round2(loan.balance_outstanding)) {
        changed.balance_outstanding = { from: round2(loan.balance_outstanding), to: newBalance };
      }
      updates.push('balance_outstanding = ?');
      values.push(newBalance);
    }

    let newPaidEmis = Number(loan.paid_emis) || 0;
    if (body.paid_emis !== undefined && body.paid_emis !== null && body.paid_emis !== '') {
      const parsed = parseInt(body.paid_emis, 10);
      if (!Number.isFinite(parsed) || parsed < 0) {
        return NextResponse.json({ error: 'EMIs paid must be zero or a positive whole number' }, { status: 400 });
      }
      newPaidEmis = parsed;
      if (newPaidEmis !== Number(loan.paid_emis)) {
        changed.paid_emis = { from: Number(loan.paid_emis), to: newPaidEmis };
      }
      updates.push('paid_emis = ?');
      values.push(newPaidEmis);
    }

    // EMI is recalculated against whatever the balance ends up being, so editing
    // both in one go cannot leave total_emis describing the old balance.
    if (body.emi_amount !== undefined && body.emi_amount !== null && body.emi_amount !== '') {
      // An EMI of 0 means "recover the rest on the next payslip" rather than
      // "deduct nothing", which is what it used to do. A blank field is left
      // alone — it is not an instruction to change the plan.
      const requested = parseFloat(body.emi_amount);
      const newEmi = Number.isFinite(requested) && requested > 0 ? requested : newBalance;
      const instalments = newEmi > 0 ? Math.ceil(newBalance / newEmi) : 0;
      updates.push('emi_amount = ?', 'total_emis = ?');
      values.push(newEmi, newPaidEmis + Math.max(instalments, newBalance > 0 ? 1 : 0));
      if (round2(newEmi) !== round2(loan.emi_amount)) {
        changed.emi_amount = { from: round2(loan.emi_amount), to: round2(newEmi) };
      }
    }

    if (updates.length === 0) {
      return NextResponse.json({ error: 'Nothing to update' }, { status: 400 });
    }

    // A balance edited down to zero closes the loan; one edited back up reopens
    // a loan that an earlier recovery had closed.
    if (newBalance <= 0 && loan.status === 'ACTIVE') {
      updates.push('status = ?', 'end_date = CURDATE()');
      values.push('CLOSED');
    } else if (newBalance > 0 && loan.status === 'CLOSED') {
      updates.push('status = ?', 'end_date = NULL');
      values.push('ACTIVE');
    }

    const adjustment = round2(Number(loan.balance_outstanding) - newBalance);

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      await conn.execute(`UPDATE loans SET ${updates.join(', ')} WHERE id = ?`, [...values, id]);

      // A hand-edited balance is posted to the ledger like any other movement,
      // so the repayment history still explains how the outstanding figure got
      // where it is. A positive amount reduced the balance, a negative one
      // raised it.
      if (adjustment !== 0) {
        await conn.execute(`
          INSERT INTO loan_repayments
            (id, loan_id, employee_id, source, source_id, month, year, amount, balance_before, balance_after)
          VALUES (?, ?, ?, 'MANUAL', ?, NULL, NULL, ?, ?, ?)
        `, [
          generateId(), id, loan.employee_id, generateId(),
          adjustment, round2(loan.balance_outstanding), newBalance,
        ]);
      }

      await conn.commit();
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }

    if (Object.keys(changed).length > 0) {
      try {
        const [[emp]] = await pool.execute('SELECT company_id FROM employees WHERE id = ?', [loan.employee_id]);
        await pool.execute(`INSERT INTO audit_logs (id, company_id, action, entity_type, entity_id, details, performed_by) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [generateId(), emp?.company_id, 'LOAN_ADJUSTED', 'loan', id, JSON.stringify(changed), 'admin']);
      } catch (e) { console.error('audit:', e.message); }
    }

    const [[updated]] = await pool.execute('SELECT * FROM loans WHERE id = ?', [id]);
    return NextResponse.json({ success: true, loan: updated });
  } catch (error) {
    console.error('PUT /api/loans:', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

// DELETE — remove a loan (only if CLOSED or WRITTEN_OFF, or force=true for ACTIVE)
export async function DELETE(request) {
  try {
    const pool = getPool();
    const { searchParams } = new URL(request.url);
    const id = searchParams.get('id');
    const force = searchParams.get('force') === 'true';

    if (!id) return NextResponse.json({ error: 'Loan id is required' }, { status: 400 });

    const [[loan]] = await pool.execute('SELECT * FROM loans WHERE id = ?', [id]);
    if (!loan) return NextResponse.json({ error: 'Loan not found' }, { status: 404 });

    if (loan.status === 'ACTIVE' && !force) {
      return NextResponse.json({
        error: 'Cannot delete an active loan. Close or write-off first, or use force=true.',
      }, { status: 409 });
    }

    await pool.execute('DELETE FROM loans WHERE id = ?', [id]);

    try {
      const [[emp]] = await pool.execute('SELECT company_id FROM employees WHERE id = ?', [loan.employee_id]);
      await pool.execute(`INSERT INTO audit_logs (id, company_id, action, entity_type, entity_id, details, performed_by) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [generateId(), emp?.company_id, 'LOAN_DELETED', 'loan', id, JSON.stringify({ type: loan.loan_type, amount: loan.loan_amount }), 'admin']);
    } catch (e) { console.error('audit:', e.message); }

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('DELETE /api/loans:', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
