// Full & final settlement letter — default template, sanitising, and download
// helpers. The letter is edited as HTML (contentEditable) on the FnF page and
// stored in fnf_settlements.letter_text.

const ONES = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten',
  'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];

function twoDigits(n) {
  if (n < 20) return ONES[n];
  return TENS[Math.floor(n / 10)] + (n % 10 ? ' ' + ONES[n % 10] : '');
}
function threeDigits(n) {
  const h = Math.floor(n / 100);
  const r = n % 100;
  return [h ? ONES[h] + ' Hundred' : '', r ? twoDigits(r) : ''].filter(Boolean).join(' ');
}

/** Indian-system amount in words: 125430 → "One Lakh Twenty Five Thousand Four Hundred Thirty". */
export function amountInWords(amount) {
  let n = Math.round(Math.abs(Number(amount) || 0));
  if (n === 0) return 'Zero';
  const parts = [];
  const crore = Math.floor(n / 10000000); n %= 10000000;
  const lakh = Math.floor(n / 100000); n %= 100000;
  const thousand = Math.floor(n / 1000); n %= 1000;
  if (crore) parts.push(amountInWords(crore) + ' Crore');
  if (lakh) parts.push(twoDigits(lakh) + ' Lakh');
  if (thousand) parts.push(twoDigits(thousand) + ' Thousand');
  if (n) parts.push(threeDigits(n));
  return parts.join(' ');
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (n) => '₹ ' + Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const dateStr = (d) => d ? new Date(d).toLocaleDateString('en-IN', { day: '2-digit', month: 'long', year: 'numeric' }) : '—';

/** Default letter body (HTML) for a settlement row from GET /api/fnf. */
export function defaultLetterHtml(s, company) {
  const companyName = company?.name || 'the Company';
  const payable = [
    ['Salary for the final period', s.salary_payable],
    ['Expense reimbursement', s.expense_payable],
    ['Leave encashment', s.leave_encashment],
    ['Gratuity', s.gratuity],
    ['Bonus', s.bonus_payable],
  ].filter(([, v]) => Number(v) > 0);
  const recoverable = [
    ['Notice period recovery', s.notice_period_recovery],
    ['Loans / advances / other deductions', s.pending_deductions],
    ['Asset recovery', s.asset_recovery_amount],
  ].filter(([, v]) => Number(v) > 0);
  const totalPay = payable.reduce((t, [, v]) => t + Number(v || 0), 0);
  const totalRec = recoverable.reduce((t, [, v]) => t + Number(v || 0), 0);
  const net = Number(s.final_amount || 0);

  const row = (label, v, sign = '') =>
    `<tr><td style="border:1px solid #999;padding:6px 10px">${esc(label)}</td><td style="border:1px solid #999;padding:6px 10px;text-align:right">${sign}${money(v)}</td></tr>`;
  const head = (label) =>
    `<tr><td colspan="2" style="border:1px solid #999;padding:6px 10px;background:#f2f2f2;font-weight:bold">${esc(label)}</td></tr>`;

  const table = [
    '<table style="border-collapse:collapse;width:100%;margin:12px 0">',
    head('A. Amounts payable to you'),
    ...(payable.length ? payable.map(([l, v]) => row(l, v)) : [row('—', 0)]),
    `<tr><td style="border:1px solid #999;padding:6px 10px;font-weight:bold">Total payable (A)</td><td style="border:1px solid #999;padding:6px 10px;text-align:right;font-weight:bold">${money(totalPay)}</td></tr>`,
    head('B. Amounts recoverable from you'),
    ...(recoverable.length ? recoverable.map(([l, v]) => row(l, v, '− ')) : [row('—', 0)]),
    `<tr><td style="border:1px solid #999;padding:6px 10px;font-weight:bold">Total recoverable (B)</td><td style="border:1px solid #999;padding:6px 10px;text-align:right;font-weight:bold">− ${money(totalRec)}</td></tr>`,
    `<tr><td style="border:1px solid #999;padding:8px 10px;font-weight:bold;background:#f2f2f2">Net ${net >= 0 ? 'payable to you' : 'recoverable from you'} (A − B)</td><td style="border:1px solid #999;padding:8px 10px;text-align:right;font-weight:bold;background:#f2f2f2">${money(Math.abs(net))}</td></tr>`,
    '</table>',
  ].join('');

  const words = `(Rupees ${amountInWords(net)} Only)`;
  const bank = s.account_number
    ? `${esc(s.bank_name || 'your bank')} account no. ${esc(s.account_number)}${s.ifsc_code ? ` (IFSC ${esc(s.ifsc_code)})` : ''}`
    : 'your bank account registered with us';

  let paymentPara;
  if (net < 0) {
    paymentPara = `<p>As the recoveries exceed the amounts payable, you are requested to remit <strong>${money(Math.abs(net))}</strong> ${words} to the Company within 15 days of this letter.</p>`;
  } else if (s.status === 'PAID') {
    paymentPara = `<p>The net amount of <strong>${money(net)}</strong> ${words} has been paid to you by ${esc(s.payment_mode || '')}${s.payment_reference ? ` (Ref. ${esc(s.payment_reference)})` : ''}${s.payment_date ? ` on ${dateStr(s.payment_date)}` : ''}.</p>`;
  } else {
    paymentPara = `<p>The net amount of <strong>${money(net)}</strong> ${words} will be credited to ${bank}.</p>`;
  }

  const year = new Date().getFullYear();
  return [
    `<table style="width:100%;border-collapse:collapse;margin-bottom:10px"><tr><td style="padding:0">Ref: FNF/${esc(s.employee_code)}/${year}</td><td style="padding:0;text-align:right">Date: ${dateStr(new Date())}</td></tr></table>`,
    `<p>To,<br><strong>${esc(s.full_name)}</strong><br>Employee Code: ${esc(s.employee_code)}<br>Designation: ${esc(s.designation || '—')}${s.department_name ? `<br>Department: ${esc(s.department_name)}` : ''}</p>`,
    `<p><strong>Subject: Full and Final Settlement of Dues</strong></p>`,
    `<p>Dear ${esc(s.full_name)},</p>`,
    `<p>This is with reference to your separation from ${esc(companyName)}. You were with us from ${dateStr(s.joining_date)} and your last working day was ${dateStr(s.last_working_date)}. Your full and final settlement has been worked out as follows:</p>`,
    table,
    paymentPara,
    `<p>With this settlement, all dues between you and the Company stand cleared in full and final. Your Provident Fund withdrawal / transfer may be processed through the EPFO Member Portal using your UAN. Please contact HR for your relieving letter and experience certificate if not already received.</p>`,
    `<p>We thank you for your contribution and wish you success in your future endeavours.</p>`,
    `<p style="margin-top:28px">For <strong>${esc(companyName)}</strong><br><br><br>Authorised Signatory<br>Human Resources</p>`,
    `<hr style="margin:28px 0 16px">`,
    `<p><strong>Acknowledgement</strong></p>`,
    `<p>I, ${esc(s.full_name)}, acknowledge receipt of the above full and final settlement of ${money(Math.abs(net))} ${words} and confirm that I have no further claims of any kind against ${esc(companyName)}.</p>`,
    `<p style="margin-top:28px">Signature: ____________________ &nbsp;&nbsp;&nbsp; Date: ______________</p>`,
  ].join('\n');
}

/** Strip scripts, event handlers and javascript: URLs from edited letter HTML. */
export function sanitizeLetterHtml(html) {
  if (typeof window === 'undefined') return html || '';
  const doc = new DOMParser().parseFromString(`<div>${html || ''}</div>`, 'text/html');
  doc.querySelectorAll('script,style,iframe,object,embed,link,meta,form,input,button').forEach(el => el.remove());
  doc.querySelectorAll('*').forEach(el => {
    for (const a of [...el.attributes]) {
      const name = a.name.toLowerCase();
      if (name.startsWith('on')) el.removeAttribute(a.name);
      else if ((name === 'href' || name === 'src') && /^\s*javascript:/i.test(a.value)) el.removeAttribute(a.name);
    }
  });
  return doc.body.firstElementChild?.innerHTML || '';
}

/** Full standalone HTML document (letterhead + body) for printing / Word download. */
export function letterDocument(bodyHtml, company, title = 'Full and Final Settlement') {
  const letterhead = company?.name
    ? `<div style="text-align:center;border-bottom:2px solid #333;padding-bottom:8px;margin-bottom:18px">
         <div style="font-size:20px;font-weight:bold">${esc(company.name)}</div>
         ${company.address ? `<div style="font-size:12px">${esc(company.address)}</div>` : ''}
       </div>`
    : '';
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>
  @page { size: A4; margin: 18mm 18mm; }
  body { font-family: "Times New Roman", Georgia, serif; font-size: 13.5px; line-height: 1.5; color: #000; max-width: 760px; margin: 24px auto; padding: 0 16px; }
  p { margin: 0 0 10px; }
  table { page-break-inside: avoid; }
  @media print { body { margin: 0 auto; } }
</style></head><body>${letterhead}${bodyHtml}</body></html>`;
}
