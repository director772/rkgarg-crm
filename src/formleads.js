// Smart CRM — Meta Lead Form (Google Sheet) → app, apne aap.
//
// Meta ke "Instant Form" wale lead ek Google Sheet me aate hai (RK GARG LEADS). Us Sheet me ek
// chhota Apps Script (apps-script/LeadSheetToCRM.gs) har 1 minute me sirf NAYI lines yahan bhejta hai:
//   POST /api/form-leads?key=<LEAD_FORM_KEY>   body: { leads: [ {id, created_time, full_name, phone, city, ...}, ... ] }
//
// Kya hota hai (har line ke liye):
//  - Meta lead id (l:123…) pehle aa chuki → kuch nahi, jawab "pehle hi aa chuka" (Sheet dobara bheje to bhi duplicate nahi).
//  - Mobile CRM me nahi → naya customer, Source "Meta Ad", product / shehar / kitne piece bhar ke.
//      Sab active CRM me barabar baari (jiske paas sabse kam naye customer). Apni baari wale khatam → doosron ke bhi
//      le sakti hai; jo pehle call kare, customer uska.
//  - Mobile pehle se CRM me:
//      • CRM ne isi form wala lead haath se pehle hi daal diya tha (lead form time se 1 din pehle ya baad me bana)
//        → naya nahi banta, sirf khaali product / shehar bhar jaate hai + note. Follow-up nahi chhedte.
//      • Purana customer dobara form bhar ke aaya → naya nahi banta, note "Meta form se dobara aaya",
//        aur uske CRM ki aaj ki list me aa jaata hai (band customer dobara khulta hai) — WhatsApp ad jaisa.
//  - Videshi / galat number → chhod dete hai.
//  - Hindi form (पूरा_नाम, डाक_कोड, राज्य, Hindi product) bhi chalta hai. Pincode (z:458118) app ki pincode list me mile
//    to Pincode + City + State wahi se bharte hai; customer ka likha "राज्य" sirf note me (log usme shehar/pata bhi likhte hai).
import { first, all, stmt, insertStmt, auditStmt, isUniqueFailure } from './db.js';
import { normalizeMobile, isValidMobile, uuid, fmtDateTime } from './util.js';
import { turnPicker, rebalanceAutoPool } from './crm.js';
import { pinInfo } from './whatsapp.js';

const WHO = 'Sheet: Meta Form';
const SOURCE = 'Meta Ad';
const NEW_SCORE = 10;
const MAX_ROWS = 100;
const DAY = 24 * 3600 * 1000;
// Dobara aayi line: pehli baar kya hua tha (Sheet ka status mit jaaye to bhi sahi baat dikhe)
const DONE_WAS = { new: 'naya lead bana tha', filled: 'number pehle se tha', again: 'purana customer tha, note juda', 'skip-number': 'Indian number nahi tha' };

const reply = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
});
function keyOk(env, request, url) {
  const want = String(env.LEAD_FORM_KEY || '');
  const got = url.searchParams.get('key') || request.headers.get('x-hook-key') || '';
  if (want.length < 16 || got.length !== want.length) return false;
  let d = 0; for (let i = 0; i < want.length; i++) d |= want.charCodeAt(i) ^ got.charCodeAt(i);
  return d === 0;
}

const str = (v, max) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
const cleanText = (v, max) => str(v, max).replace(/^[=+@\-\s]+/, ''); // Sheet formula jaisa kuch na jaaye
/** "p:+918174891163" / "+91 81748 91163" / "8174891163" → "8174891163"; videshi = '' */
function one10(d) {
  if (/^91[6-9]\d{9}$/.test(d)) return d.slice(2);
  if (/^0[6-9]\d{9}$/.test(d)) return d.slice(1);
  if (/^[6-9]\d{9}$/.test(d)) return d;
  return '';
}
export function indianMobile(v) {
  const raw = String(v == null ? '' : v).replace(/^p:/i, '');
  const whole = one10(raw.replace(/\D/g, ''));
  if (whole) return whole;
  // Customer ne do number likh diye ("+916306415182*7991580442") → pehla sahi wala
  for (const part of raw.split(/[^\d+ ]+/)) { const m = one10(part.replace(/\D/g, '')); if (m) return m; }
  return '';
}
const ALL3 = ['Jeans', 'Cotton Trouser', 'Formal Trouser'];
const PRODUCT = { denim_jeans: 'Jeans', jeans: 'Jeans', cotton_trousers: 'Cotton Trouser', formal_trousers: 'Formal Trouser', kids_jeans: 'Kids Jeans',
  'डेनिम_जींस': 'Jeans', 'जींस': 'Jeans', 'कॉटन_ट्राउज़र्स': 'Cotton Trouser', 'फॉर्मल_ट्राउज़र्स': 'Formal Trouser', 'किड्स_जींस': 'Kids Jeans',
  'उपरोक्त_सभी': ALL3, all_of_the_above: ALL3, 'अभी_तय_नहीं_है': null, not_decided_yet: null };
/** "denim_jeans|cotton_trousers" → "Jeans + Cotton Trouser"; "उपरोक्त_सभी" → teeno; "अभी_तय_नहीं_है।" → '' */
export function productOf(v) {
  const parts = String(v || '').split(/[|,]/).map(x => x.trim().toLowerCase().replace(/[।.?!]+$/, '')).filter(Boolean);
  const out = [];
  parts.forEach(p => {
    const n = p in PRODUCT ? PRODUCT[p] : p.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
    [].concat(n || []).forEach(x => { if (!out.includes(x)) out.push(x); });
  });
  return out.join(' + ').slice(0, 200);
}
const piecesOf = v => str(v, 60).replace(/_/g, ' ').replace(/pieces?|पीस/i, 'piece').trim();
/** "z:458118" / "458118" → "458118"; galat ho to '' */
export function pinOf(v) {
  const d = String(v == null ? '' : v).replace(/^z:/i, '').replace(/\s+/g, '');
  return /^[1-9]\d{5}$/.test(d) ? d : '';
}
const PLATFORM = { fb: 'Facebook', ig: 'Instagram', wa: 'WhatsApp', an: 'Audience Network', ms: 'Messenger' };
/** Meta ka time (2026-12-13T14:37:15+05:30) → ISO UTC; galat ya aage ka ho to abhi ka time. */
function timeOf(v, now) {
  const t = Date.parse(String(v || ''));
  return Number.isFinite(t) && t <= now + 5 * 60000 && t > now - 400 * DAY ? new Date(t).toISOString() : new Date(now).toISOString();
}
function formNote(f) {
  const bits = ['Meta form' + (f.form ? ': ' + f.form : '')];
  if (f.ad) bits.push('Ad: ' + f.ad);
  if (f.platform) bits.push(f.platform);
  if (f.pieces) bits.push('Kitne piece: ' + f.pieces);
  if (f.company) bits.push('Dukaan: ' + f.company);
  if (f.rawPin && !f.pin) bits.push('Pincode (form): ' + f.rawPin);
  else if (f.pin && !f.pinFound) bits.push('Pincode: ' + f.pin);
  if (f.stateText) bits.push('Rajya (form): ' + f.stateText);
  if (f.email) bits.push(f.email);
  return bits.join(' · ');
}
/** Sheet ki ek line → saaf roop */
export function readRow(r, now) {
  r = r || {};
  const g = k => r[k] == null ? '' : r[k];
  return {
    id: str(g('id'), 80),
    at: timeOf(g('created_time'), now),
    name: cleanText(g('full_name'), 200),
    mobile: indianMobile(g('phone')),
    rawPhone: str(g('phone'), 40),
    city: cleanText(g('city'), 100),
    company: cleanText(g('company_name'), 120),
    email: cleanText(g('email'), 120),
    product: productOf(g('product')),
    pieces: piecesOf(g('pieces')),
    ad: cleanText(g('ad_name'), 120),
    campaign: cleanText(g('campaign_name'), 120),
    form: cleanText(g('form_name'), 120),
    platform: PLATFORM[String(g('platform')).toLowerCase()] || cleanText(g('platform'), 30),
    pin: pinOf(g('pincode')),
    rawPin: cleanText(String(g('pincode')).replace(/^z:/i, ''), 60),
    stateText: cleanText(g('state'), 120),
    pinFound: null
  };
}

export async function handleFormLeads(request, env) {
  const url = new URL(request.url);
  if (!env.LEAD_FORM_KEY || String(env.LEAD_FORM_KEY).length < 16) return reply({ ok: false, error: 'Cloudflare mein LEAD_FORM_KEY secret nahi daala.' }, 500);
  if (!keyOk(env, request, url)) return reply({ ok: false, error: 'Key galat hai.' }, 403);
  if (request.method === 'GET') return reply({ ok: true, message: 'Lead Sheet ka link sahi hai.' });
  if (request.method !== 'POST') return reply({ ok: false, error: 'Use POST.' }, 405);
  let body;
  try { body = await request.json(); } catch (e) { return reply({ ok: false, error: 'Bad request.' }, 400); }
  const rows = Array.isArray(body && body.leads) ? body.leads.slice(0, MAX_ROWS) : [];
  const now = Date.now(), db = env.DB;
  const nextTurn = await turnPicker(db);
  const results = [];
  for (const raw of rows) {
    const f = readRow(raw, now);
    try {
      // Pincode app ki list me mila → City/State wahi se (galat ya list me nahi → kuch nahi bharte, sirf note)
      if (f.pin) f.pinFound = await pinInfo(env, request, f.pin);
      results.push(Object.assign({ id: f.id }, await oneRow(db, f, nextTurn, now))); }
    catch (e) { console.error('form-leads', e && e.stack || e); results.push({ id: f.id, result: 'error', msg: 'Server error — agli baar dobara koshish hogi' }); }
  }
  // Pehle se pade bina-call wale apne aap aaye lead bhi barabar (sirf farak ho to likhta hai)
  try { await rebalanceAutoPool(db, new Date(now)); } catch (e) { console.error('rebalance', e && e.stack || e); }
  return reply({ ok: true, results });
}

async function oneRow(db, f, nextTurn, now) {
  if (!f.id) return { result: 'skip', msg: 'Lead id khaali' };
  const done = await first(db, 'SELECT Result, LeadID FROM FormInbox WHERE LeadgenID=?', f.id);
  if (done) return { result: 'done', leadId: done.LeadID, msg: 'Pehle hi CRM me aa chuka' + (DONE_WAS[done.Result] ? ' — ' + DONE_WAS[done.Result] : '') };
  const stamp = new Date(now).toISOString();
  const log = (leadId, result) => insertStmt(db, 'FormInbox', { LeadgenID: f.id, Mobile: f.mobile || f.rawPhone, Name: f.name, Form: f.form, Ad: f.ad, LeadID: leadId || '', Result: result, FormTime: f.at, ReceivedAt: stamp });
  if (!f.mobile || !isValidMobile(normalizeMobile(f.mobile))) {
    try { await db.batch([log('', 'skip-number')]); } catch (e) { if (!isUniqueFailure(e, 'FormInbox')) throw e; }
    return { result: 'skip', msg: 'Indian mobile number nahi (' + f.rawPhone + ')' };
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const lead = await first(db, 'SELECT * FROM Leads WHERE Mobile=?', f.mobile);
    try {
      return lead ? await existing(db, lead, f, now, stamp, log) : await create(db, f, nextTurn, stamp, log);
    } catch (e) {
      if (attempt === 0 && isUniqueFailure(e, 'Leads')) continue;           // isi waqt kisi ne same number daala — purane jaisa chalao
      if (isUniqueFailure(e, 'FormInbox')) return { result: 'done', msg: 'Pehle hi CRM me aa chuka' };
      throw e;
    }
  }
  return { result: 'error', msg: 'Dobara koshish hogi' };
}

async function create(db, f, nextTurn, stamp, log) {
  const id = uuid(), crm = nextTurn(); // sab CRM me barabar (campaign ka naam nahi dekhte)
  const p = f.pinFound;
  const lead = { ID: id, Name: f.name || 'Meta form customer', Mobile: f.mobile, City: f.city || (p ? p.city : ''), Source: SOURCE, Product: f.product, CRM: crm,
    Pincode: p ? p.pincode : '', State: p ? p.state : '', Status: 'fresh', Disposition: 'Yet To Call', Score: NEW_SCORE, LastCallAt: '', NextActionType: 'Call', NextFollowupAt: '',
    Note: formNote(f).slice(0, 3000), CreatedAt: f.at, CreatedBy: WHO, LastUpdatedAt: stamp, LastUpdatedBy: WHO, RowVersion: 1, LastReq: '' };
  await db.batch([
    insertStmt(db, 'Leads', lead),
    log(id, 'new'),
    auditStmt(db, WHO, 'FORM_LEAD_NEW', 'Lead', id, { mobile: f.mobile, form: f.form, ad: f.ad, crm }, stamp)
  ]);
  return { result: 'new', leadId: id, msg: 'Naya lead bana' + (crm ? ' — ' + crm + ' ki baari' : ' — sab CRM ke liye') };
}

async function existing(db, lead, f, now, stamp, log) {
  const set = {}, changes = {};
  const put = (k, v) => { if (String(lead[k] ?? '') !== String(v ?? '')) { changes[k] = { before: lead[k], after: v }; set[k] = v; } };
  const blank = v => !/[a-z0-9]/i.test(String(v || ''));
  if (blank(lead.Product) && f.product) put('Product', f.product);
  if (blank(lead.City) && f.city) put('City', f.city);
  if (blank(lead.Name) && f.name) put('Name', f.name);
  // Pincode khaali tha aur form ka pincode list me mila → pincode/state, aur city khaali ho to city bhi
  if (blank(lead.Pincode) && f.pinFound) {
    put('Pincode', f.pinFound.pincode); put('State', f.pinFound.state);
    if (blank(lead.City) && !set.City && f.pinFound.city) put('City', f.pinFound.city);
  }
  const created = Date.parse(lead.CreatedAt || ''), formT = Date.parse(f.at);
  // CRM ne yahi lead haath se daala tha (form ke aas paas bana) — sirf khaali cheezein bharo, follow-up mat chhedo.
  const sameLead = Number.isFinite(created) && Number.isFinite(formT) && Math.abs(created - formT) <= DAY;
  let result, msg;
  if (sameLead) {
    result = 'filled';
    msg = 'Number pehle se tha (CRM ne daal diya tha) — naya nahi bana' + (Object.keys(set).length ? ', khaali product/shehar bhar diya' : '');
    put('Note', ((lead.Note ? lead.Note + ' | ' : '') + formNote(f)).slice(0, 3000));
  } else {
    result = 'again';
    msg = 'Purana customer dobara aaya — naya nahi bana, note juda' + (lead.CRM ? ' (' + lead.CRM + ' ki list me)' : '');
    put('Note', ('Meta form se dobara aaya (' + fmtDateTime(f.at) + ') · ' + formNote(f) + (lead.Note ? ' | ' + lead.Note : '')).slice(0, 3000));
    const neverCalled = !lead.LastCallAt && !lead.NextFollowupAt;
    if (neverCalled) {
      if ((Number(lead.Score) || 0) < NEW_SCORE) put('Score', NEW_SCORE);
      if (String(lead.Status || '') === 'closed') put('Status', 'fresh');
    } else {
      const due = lead.NextFollowupAt && Date.parse(lead.NextFollowupAt) <= now;
      if (!due) put('NextFollowupAt', stamp);
      if (String(lead.Status || '') === 'closed') { put('Status', 'callback'); put('NextActionType', 'Call'); }
    }
  }
  if (!Object.keys(set).length) { await db.batch([log(lead.ID, result)]); return { result, leadId: lead.ID, msg }; }
  set.LastUpdatedAt = stamp; set.LastUpdatedBy = WHO;
  await db.batch([
    stmt(db, `UPDATE Leads SET ${Object.keys(set).map(k => '"' + k + '"=?').join(',')}, RowVersion=RowVersion+1, LastReq='' WHERE ID=?`, ...Object.values(set), lead.ID),
    log(lead.ID, result),
    auditStmt(db, WHO, result === 'again' ? 'FORM_LEAD_AGAIN' : 'FORM_LEAD_FILL', 'Lead', lead.ID, { changes }, stamp)
  ]);
  return { result, leadId: lead.ID, msg };
}
