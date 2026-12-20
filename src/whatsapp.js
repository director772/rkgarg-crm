// Smart CRM — WhatsApp ad (Click-to-WhatsApp) leads → app, apne aap.
//
// WhatsApp provider (coexistence wala, same number phone pe bhi chalta rahe) har aaye
// message ko is link pe bhejta hai:  POST /api/wa-webhook?key=<WA_HOOK_KEY>
//
// Kya hota hai:
//  - Message ad se aaya (Meta "referral" ke saath) → naya customer "Meta Ad" source ke saath,
//    sab CRM ki "naye customer" line mein sabse upar (Score 10). Jo pehle call kare, uska.
//  - Wahi mobile pehle se app mein hai → naya nahi banta. Note lagta hai "WhatsApp Ad se dobara aaya",
//    aur customer uske CRM ki aaj ki list mein aa jaata hai (band customer bhi dobara khul jaata hai).
//  - Customer ne 6 digit pincode bheja aur app mein uska pincode khaali hai → pincode, city, state bhar jaate hai.
//  - Baaki saare message (dost, supplier, normal chat) → kuch nahi padha, kuch nahi likha (Cloudflare bachta hai).
//
// Teen format chalte hai:
//  1) Meta WhatsApp Cloud API ka asli format (entry → changes → value → messages) — 360dialog jaise provider
//  2) DoubleTick: { from, contact:{name}, message:{text}, messageId, receivedAt, referralObject:{...} }
//     (MESSAGE_RECEIVED aur CALL_TO_WHATSAPP_MESSAGE_RECEIVED dono — ek hi message do baar aaye to bhi ek hi baar judta hai)
//  3) Seedha chhota format: { mobile, name, text, adTitle, adId, adUrl, msgId }
import { first, stmt, insertStmt, auditStmt, isUniqueFailure } from './db.js';
import { normalizeMobile, isValidMobile, uuid, fmtDateTime } from './util.js';
import { turnPicker } from './crm.js';

const WHO = 'WhatsApp Ad';
const SOURCE = 'Meta Ad';            // New Lead form mein jo "Meta Ad" source hai, wahi — reports ek jaisi rahe
const NEW_SCORE = 10;                // naye customer line mein sabse upar (aam naye = 8, purane customer = 9)
const MAX_TEXT = 500;

const reply = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
});

/** Secret key link mein (?key=) ya header mein (x-hook-key). */
function keyOk(env, request, url) {
  const want = String(env.WA_HOOK_KEY || '');
  const got = url.searchParams.get('key') || request.headers.get('x-hook-key') || '';
  return want.length >= 16 && got.length === want.length && safeEqual(got, want);
}
function safeEqual(a, b) {
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

export async function handleWebhook(request, env) {
  const url = new URL(request.url);
  // Meta ka "verify" (sirf tab jab seedha Meta se joda ho): token = WA_HOOK_KEY
  if (request.method === 'GET') {
    const want = String(env.WA_HOOK_KEY || '');
    if (url.searchParams.get('hub.mode') === 'subscribe' && want.length >= 16 && url.searchParams.get('hub.verify_token') === want) {
      return new Response(url.searchParams.get('hub.challenge') || '', { status: 200, headers: { 'content-type': 'text/plain' } });
    }
    return reply({ ok: keyOk(env, request, url), message: keyOk(env, request, url) ? 'WhatsApp link sahi hai.' : 'Key galat hai.' }, keyOk(env, request, url) ? 200 : 403);
  }
  if (request.method !== 'POST') return reply({ ok: false, error: 'Use POST.' }, 405);
  if (!env.WA_HOOK_KEY || String(env.WA_HOOK_KEY).length < 16) return reply({ ok: false, error: 'Cloudflare mein WA_HOOK_KEY secret nahi daala.' }, 500);
  if (!keyOk(env, request, url)) return reply({ ok: false, error: 'Key galat hai.' }, 403);

  let body;
  try { body = await request.json(); } catch (e) { return reply({ ok: false, error: 'Bad request.' }, 400); }
  const msgs = readMessages(body);
  const out = [];
  for (const m of msgs) {
    try { out.push(await handleMessage(env, request, m)); }
    catch (e) {
      console.error('wa-webhook', e && e.stack || e);
      // 500 = provider dobara bhejega. Dobara aaya message do baar nahi judta (MsgID se pehchaan).
      return reply({ ok: false, error: 'Server error: ' + String(e && e.message || e).slice(0, 200) }, 500);
    }
  }
  return reply({ ok: true, results: out });
}

/* ---------------- Message padhna (dono format) ---------------- */

/** Har aaye message ko ek chhote roop mein: { msgId, mobile, waId, name, text, ad:{id,title,url}|null, at } */
export function readMessages(body) {
  const list = [];
  if (!body || typeof body !== 'object') return list;
  // 2) DoubleTick / 3) seedha chhota format (ek hi message, upar hi number)
  if (body.mobile || body.phone || body.from) {
    const r = body.referralObject || body.referral;
    let ad = null;
    if (r && typeof r === 'object') { if (String(r.source_type || '').toLowerCase() === 'ad') ad = { id: str(r.source_id, 100), title: str(r.headline || r.body, 200), url: str(r.source_url, 300) }; }
    else if (body.adTitle || body.adId || body.adUrl || body.ad === true) ad = { id: str(body.adId, 100), title: str(body.adTitle, 200), url: str(body.adUrl, 300) };
    const msg = body.message;
    const txt = msg && typeof msg === 'object' ? (typeof msg.text === 'string' ? msg.text : (msg.text && msg.text.body) || (msg.type && msg.type !== 'TEXT' && msg.type !== 'text' ? '[' + String(msg.type).toLowerCase() + ']' : '')) : (body.text || msg);
    const at = body.receivedAt ? new Date(body.receivedAt) : null;
    list.push({ msgId: str(body.msgId || body.messageId || body.dtMessageId, 200), waId: digits(body.mobile || body.phone || body.from),
      name: str(body.name || (body.contact && body.contact.name), 200), text: str(txt, MAX_TEXT), ad, at: at && !isNaN(at) ? at.toISOString() : '' });
    return list;
  }
  // 1) Meta Cloud API format. Kuch provider sirf "value" hi bhejte hai — wo bhi chalega.
  const values = [];
  if (Array.isArray(body.entry)) body.entry.forEach(e => (e && Array.isArray(e.changes) ? e.changes : []).forEach(c => { if (c && c.field === 'messages' && c.value) values.push(c.value); }));
  else if (Array.isArray(body.messages)) values.push(body);
  values.forEach(v => {
    const names = new Map((Array.isArray(v.contacts) ? v.contacts : []).map(c => [digits(c && c.wa_id), str(c && c.profile && c.profile.name, 200)]));
    (Array.isArray(v.messages) ? v.messages : []).forEach(m => {
      if (!m || !m.from) return;
      const r = m.referral;
      const ad = r && String(r.source_type || '').toLowerCase() === 'ad' ? { id: str(r.source_id, 100), title: str(r.headline || r.body, 200), url: str(r.source_url, 300) } : null;
      list.push({ msgId: str(m.id, 200), waId: digits(m.from), name: names.get(digits(m.from)) || '', text: str(messageText(m), MAX_TEXT), ad,
        at: m.timestamp ? new Date(Number(m.timestamp) * 1000).toISOString() : '' });
    });
  });
  return list;
}
function messageText(m) {
  if (m.text && m.text.body) return m.text.body;
  if (m.button && m.button.text) return m.button.text;
  if (m.interactive) { const i = m.interactive; return (i.button_reply && i.button_reply.title) || (i.list_reply && i.list_reply.title) || ''; }
  if (m.type && m.type !== 'text') return '[' + m.type + ']';
  return '';
}
const str = (v, max) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
const digits = v => String(v == null ? '' : v).replace(/\D/g, '');

/** Sirf Indian number (91 + 10 digit, ya seedha 10 digit). Videshi number chhod dete hai. */
function indianMobile(waId) {
  if (/^91[6-9]\d{9}$/.test(waId)) return waId.slice(2);
  if (/^[6-9]\d{9}$/.test(waId)) return waId;
  return '';
}
/**
 * Pincode tabhi maante hai jab message mein ek hi 6 digit number ho, aur ya to message chhota ho
 * (jaise "110006", "mera 110006 hai") ya usme "pin" likha ho (jaise "pincode 302001").
 * "Qty 100000 pcs chahiye bhai rate bhejo" jaisa lamba message pincode nahi maana jaata.
 */
export function pincodeIn(text) {
  const t = String(text || '');
  if (!t || t.length > 80 || (t.length > 30 && !/pin/i.test(t))) return '';
  const all = t.match(/(?<!\d)[1-9]\d{5}(?!\d)/g) || [];
  return all.length === 1 ? all[0] : '';
}

/* ---------------- Pincode → City + State (app ke saath wali list se, database nahi) ---------------- */

let PINS = null;
export async function pinInfo(env, request, pin) {
  if (!pin) return null;
  try {
    if (!PINS) {
      if (env.PINCODES) PINS = Promise.resolve(env.PINCODES);                                   // tests
      else if (env.ASSETS) PINS = env.ASSETS.fetch(new URL('/pincodes.json', request.url)).then(r => { if (!r.ok) throw new Error('pincodes'); return r.json(); });
      else return null;
      PINS = PINS.catch(e => { PINS = null; throw e; });
    }
    const d = await PINS, i = d && d.p ? d.p[pin] : undefined;
    if (i == null || !d.d[i]) return null;
    const [city, state] = String(d.d[i]).split('|');
    return { pincode: pin, city: city || '', state: state || '' };
  } catch (e) { return null; } // list na mile to pincode bhi nahi bharte — galat/adhoora data nahi dikhana
}

/* ---------------- Ek message ---------------- */

async function handleMessage(env, request, m) {
  const db = env.DB;
  const mobile = indianMobile(m.waId);
  if (!mobile || !isValidMobile(normalizeMobile(mobile))) return { skipped: 'not-indian-mobile' };
  const pin = pincodeIn(m.text);
  // Na ad, na pincode → kuch nahi padhna, kuch nahi likhna.
  if (!m.ad && !pin) return { skipped: 'normal-chat' };

  // Ad wala aur bina-ad wala roop alag gine jaate hai (DoubleTick ek hi message do baar bhejta hai: pehle bina ad, phir ad ke saath).
  const msgId = (m.msgId || ('noid-' + mobile + '-' + (m.at || new Date().toISOString()))) + (m.ad ? ':ad' : '');
  if (await first(db, 'SELECT 1 AS x FROM WaInbox WHERE MsgID=?', msgId)) return { skipped: 'already-done' };
  const now = new Date(), stamp = now.toISOString();
  const pinData = pin ? await pinInfo(env, request, pin) : null;
  const log = (leadId, result) => insertStmt(db, 'WaInbox', { MsgID: msgId, Mobile: mobile, Name: m.name, AdID: m.ad ? m.ad.id : '', AdTitle: m.ad ? m.ad.title : '',
    AdUrl: m.ad ? m.ad.url : '', Text: m.text, LeadID: leadId || '', Result: result, ReceivedAt: m.at || stamp });

  for (let attempt = 0; attempt < 2; attempt++) {
    const lead = await first(db, 'SELECT * FROM Leads WHERE Mobile=?', mobile);
    try {
      if (!lead) {
        if (!m.ad) return { skipped: 'pincode-unknown-customer' }; // pincode aaya par customer app mein nahi — kuch nahi
        return await newLead(db, m, mobile, pinData, stamp, log);
      }
      return await existingLead(db, lead, m, pinData, now, stamp, log);
    } catch (e) {
      // Ek hi second mein do message (naya number) — doosri baar purane customer ki tarah chalao.
      if (attempt === 0 && isUniqueFailure(e, 'Leads')) continue;
      if (isUniqueFailure(e, 'WaInbox')) return { skipped: 'already-done' };
      throw e;
    }
  }
  return { skipped: 'retry' };
}

const cleanName = n => String(n || '').replace(/^[=+@\-\s]+/, '').slice(0, 200);
function adNote(m) {
  const parts = ['WhatsApp Ad' + (m.ad && m.ad.title ? ': ' + m.ad.title : '')];
  if (m.text && m.text !== '[text]') parts.push('Pehla message: ' + m.text);
  return parts.join(' · ').slice(0, 3000);
}

async function newLead(db, m, mobile, pinData, stamp, log) {
  const id = uuid();
  const lead = { ID: id, Name: cleanName(m.name) || 'WhatsApp customer', Mobile: mobile, City: pinData ? pinData.city : '', Source: SOURCE, Product: '', CRM: await turnPicker(db).then(next => next()), // sab CRM me barabar baari
    Pincode: pinData ? pinData.pincode : '', State: pinData ? pinData.state : '', Status: 'fresh', Disposition: 'Yet To Call', Score: NEW_SCORE,
    LastCallAt: '', NextActionType: 'Call', NextFollowupAt: '', Note: adNote(m), CreatedAt: stamp, CreatedBy: WHO, LastUpdatedAt: stamp, LastUpdatedBy: WHO, RowVersion: 1, LastReq: '' };
  await db.batch([
    insertStmt(db, 'Leads', lead),
    log(id, 'new'),
    auditStmt(db, WHO, 'WA_AD_NEW', 'Lead', id, { mobile, ad: m.ad ? m.ad.title : '', pincode: lead.Pincode }, stamp)
  ]);
  return { created: true, leadId: id };
}

async function existingLead(db, lead, m, pinData, now, stamp, log) {
  const set = {}, changes = {};
  const put = (k, v) => { if (String(lead[k] ?? '') !== String(v ?? '')) { changes[k] = { before: lead[k], after: v }; set[k] = v; } };

  // Pincode tabhi bharte hai jab app mein khaali ho (CRM ka bhara hua kabhi nahi badalta).
  if (pinData && !String(lead.Pincode || '').trim()) {
    put('Pincode', pinData.pincode);
    put('State', pinData.state);
    if (!String(lead.City || '').trim()) put('City', pinData.city);
  }
  let result = Object.keys(set).length ? 'pincode' : 'nothing';

  if (m.ad) {
    result = 'again';
    const tag = 'WhatsApp Ad se dobara aaya (' + fmtDateTime(stamp) + ')' + (m.ad.title ? ': ' + m.ad.title : '') + (m.text && m.text !== '[text]' ? ' · ' + m.text : '');
    put('Note', (tag + (lead.Note ? ' | ' + lead.Note : '')).slice(0, 3000));
    const neverCalled = !lead.LastCallAt && !lead.NextFollowupAt;
    if (neverCalled) {
      // Abhi tak call nahi hui (naye customer ki line mein hai) — bas line mein upar.
      if ((Number(lead.Score) || 0) < NEW_SCORE) put('Score', NEW_SCORE);
      if (String(lead.Status || '') === 'closed') put('Status', 'fresh');
    } else {
      // Uske CRM ki aaj ki list mein: follow-up abhi ka (pehle se aaj/peeche ka ho to waisa hi).
      const due = lead.NextFollowupAt && new Date(lead.NextFollowupAt) <= now;
      if (!due) put('NextFollowupAt', stamp);
      if (String(lead.Status || '') === 'closed') { put('Status', 'callback'); put('NextActionType', 'Call'); }
    }
  }
  if (!Object.keys(set).length) {
    await db.batch([log(lead.ID, result)]);
    return { updated: false, leadId: lead.ID };
  }
  set.LastUpdatedAt = stamp; set.LastUpdatedBy = WHO;
  await db.batch([
    stmt(db, `UPDATE Leads SET ${Object.keys(set).map(k => '"' + k + '"=?').join(',')}, RowVersion=RowVersion+1, LastReq='' WHERE ID=?`, ...Object.values(set), lead.ID),
    log(lead.ID, result),
    auditStmt(db, WHO, m.ad ? 'WA_AD_AGAIN' : 'WA_PINCODE', 'Lead', lead.ID, { changes }, stamp)
  ]);
  return { updated: true, leadId: lead.ID, result };
}
