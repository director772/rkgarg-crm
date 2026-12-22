// Smart CRM — Owner ka "Team" aur "Analysis" hisaab (naye tab).
// Sirf owner ke tab kholne / list dabane pe chalta hai — background mein kabhi nahi.
// Ek baar padha hua data 60 second yaad rehta hai (tab badlo / list kholo = Cloudflare dobara nahi padhta).
//
// Matlab (baaki dashboard / Daily MIS jaisa hi):
//   Call hui   = us din/range mein call entry hui (har customer ek baar gina)
//   Baat hui   = koi bhi response jo "Not Picked" nahi
//   Interested = Interested / Catalogue Sent / Price Poocha / Visit Scheduled / Shop Visit Done / Product Purchased
//   Visit aaye = visit "Done" ya "Converted" (customer dukaan aaya)
//   Maal liya  = visit "Converted" (customer ne maal liya) — Funnel aur Daily MIS ke "Orders" jaisa
//   Late       = follow-up ki date/time nikal gayi, customer band nahi
import { all, first, run, tableVer } from './db.js';
import { fail, dayKey, fmtDateTime, reportDate } from './util.js';
import { requireOwner, activeTeam } from './auth.js';
import { stateOf } from './states.js';
import { funnelLevel } from './crm.js';

const INT = new Set(['Interested', 'Catalogue Sent', 'Price Poocha', 'Visit Scheduled', 'Shop Visit Done', 'Product Purchased']);
const IST = 19800000, MIN = 60000, DAY = 86400000;
const OPEN_H = 10, CLOSE_H = 19;          // office 10 AM – 7 PM
const CACHE_MS = 60000;
const toMs = v => { if (v === '' || v == null) return NaN; const t = Date.parse(v); return t; };
const ok = t => Number.isFinite(t);
/** Koi akshar ya number hai tabhi likha hua maano ("...." = khaali). */
const meaningful = v => { const s = String(v || '').replace(/\s+/g, ' ').trim(); return /[\p{L}\p{N}]/u.test(s) ? s : ''; };

/* ---------------- Ek baar padhna (60 sec yaad) ---------------- */
let CORE = null; // { at, p }

/** Itni baar lagatar Not Picked = 'cold karne layak' list me */
const NP_MANY = 4;
async function readCore(db) {
  const now = Date.now();
  // Call lines: pichhle 13 mahine (trend 12 mahine + is mahine). Isse purani call nahi padhte.
  const since = new Date(Date.UTC(new Date(now + IST).getUTCFullYear(), new Date(now + IST).getUTCMonth() - 12, 1) - IST).toISOString();
  const [leads, calls, visits, team, users] = await Promise.all([
    all(db, 'SELECT ID, Name, Mobile, CRM, Source, Product, City, State, Pincode, Disposition, Status, NextActionType, LastCallAt, NextFollowupAt, CreatedAt, CreatedBy, Note FROM Leads'),
    all(db, 'SELECT LeadID, CallDate, Response, CRM, CreatedBy FROM CallLog WHERE CallDate >= ?', since),
    all(db, 'SELECT LeadID, CRM, Status, PlannedDate, ActualAt, UpdatedAt FROM Visits'),
    activeTeam(db),
    all(db, 'SELECT Username, DisplayName, TeamMemberName, Role FROM Users')
  ]);
  const vMax = new Map(), rank = { Planned: 1, Rescheduled: 1, Cancelled: 1, Done: 2, Converted: 3 };
  const vis = visits.map(v => {
    const k = String(v.LeadID || ''), r = rank[v.Status] || 1;
    if (r > (vMax.get(k) || 0)) vMax.set(k, r);
    const act = toMs(v.ActualAt), upd = toMs(v.UpdatedAt), plRaw = String(v.PlannedDate || '').trim(), plT = plRaw.length > 10 ? toMs(plRaw) : NaN, pl = ok(plT) ? dayKey(plT) : plRaw.slice(0, 10);
    return { lead: k, crm: String(v.CRM || '').trim() || '(khaali)', status: String(v.Status || ''),
      planDk: /^\d{4}-\d{2}-\d{2}$/.test(pl) ? pl : '', open: v.Status === 'Planned' || v.Status === 'Rescheduled',
      cameDk: ['Done', 'Converted'].includes(v.Status) ? (ok(act) ? dayKey(act) : ok(upd) ? dayKey(upd) : '') : '',
      soldDk: v.Status === 'Converted' && ok(upd) ? dayKey(upd) : '' };
  });
  const byLead = new Map(), lastResp = new Map();
  const cl = [];
  calls.forEach(c => {
    const t = toMs(c.CallDate); if (!ok(t)) return;
    const x = { lead: String(c.LeadID || ''), t, dk: dayKey(t), resp: String(c.Response || ''), crm: String(c.CRM || '').trim() || '(khaali)', by: String(c.CreatedBy || '').trim() };
    cl.push(x);
    const f = byLead.get(x.lead); if (!f || t < f.t) byLead.set(x.lead, x);
    const lr = lastResp.get(x.lead); (lr || lastResp.set(x.lead, []).get(x.lead)).push(x);
  });
  // Lagatar kitni baar phone nahi uthaya (aakhri calls se peeche ginte hai, beech me baat hui to ruk jaate hai)
  const npRun = new Map();
  lastResp.forEach((a, k) => { a.sort((p, q) => q.t - p.t); let n = 0; for (const c of a) { if (c.resp.trim().toLowerCase() === 'not picked') n++; else break; } npRun.set(k, n); });
  // Lead kisne banaya: username → CRM ka naam (owner / upload alag pehchane jaate hai)
  const who = new Map(users.map(u => [String(u.Username || '').trim().toLowerCase(), { name: String(u.TeamMemberName || u.DisplayName || u.Username || '').trim(), owner: u.Role === 'Owner' }]));
  const creatorOf = (by, src) => {
    const b = String(by || '').trim();
    if (src === 'Legacy Import' || /^legacy|import/i.test(b)) return { name: 'Purana data upload (Legacy Import)', kind: 'upload' };
    if (/^Sheet/i.test(b)) return { name: 'Google Sheet se', kind: 'auto' };
    if (b === 'WhatsApp Ad') return { name: 'WhatsApp Ad (apne aap)', kind: 'auto' };
    const u = who.get(b.toLowerCase());
    if (u) return { name: u.owner ? u.name + ' (Owner)' : u.name, kind: u.owner ? 'owner' : 'crm' };
    return { name: b || '(pata nahi)', kind: 'other' };
  };
  const prodLabel = new Map();
  const recs = leads.filter(l => l.ID).map(l => {
    const id = String(l.ID), created = toMs(l.CreatedAt), next = toMs(l.NextFollowupAt), last = toMs(l.LastCallAt);
    const status = String(l.Status || ''), closed = status === 'closed';
    // Sirf ". .." jaisa likha (koi akshar / number nahi) = khaali maana
    // "Only men's" aur "Only mens" ek hi gine: chhote akshar, ' . hata ke
    const pRaw = meaningful(l.Product), pKey = pRaw.toLowerCase().replace(/['’`.]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
    if (pKey && !prodLabel.has(pKey)) prodLabel.set(pKey, pRaw.slice(0, 40));
    const cRaw = meaningful(l.City), st = l.State || stateOf(l.City) || '';
    // City ki jagah state likha ("Bihar", "Up") → shehar nahi, "sirf state likha"
    const onlyState = !!cRaw && !!st && (cRaw.toLowerCase() === st.toLowerCase() || cRaw.replace(/[^a-z]/gi, '').length <= 3);
    const fc = byLead.get(id);
    // Lead CRM ne call karte-karte banaya (pehli call 2 min ke andar, usi bande ne) — "pehli call kitni der" mein nahi ginte
    const onCall = !!fc && ok(created) && Math.abs(fc.t - created) <= 10 * MIN && !!fc.by && fc.by === String(l.CreatedBy || '').trim();
    return {
      id, name: l.Name || '', mobile: l.Mobile || '', note: l.Note || '', disp: l.Disposition || '', crm: String(l.CRM || '').trim() || '(khaali)',
      src: String(l.Source || '').trim() || '(likha nahi)', prod: pKey || '',
      city: onlyState ? 'state:' + st : cRaw.toLowerCase(), cityLabel: onlyState ? st + ' (sirf state likha)' : cRaw.replace(/\b\w/g, m => m.toUpperCase()),
      state: st, pin: String(l.Pincode || '').trim(), onCall, creator: creatorOf(l.CreatedBy, String(l.Source || '').trim()),
      prodBad: !pRaw, cityBad: !cRaw, cityState: onlyState, nameBad: !meaningful(l.Name),
      created, cdk: ok(created) ? dayKey(created) : '', last, next, closed,
      cold: closed && String(l.NextActionType || '') === 'Cold', np: npRun.get(id) || 0,
      pool: !closed && !ok(last) && !ok(next),
      lvl: funnelLevel({ Disposition: l.Disposition, LastCallAt: l.LastCallAt }, vMax.get(id) || 0),
      firstAt: fc ? fc.t : NaN, firstCrm: fc ? fc.crm : ''
    };
  });
  return { at: now, recs, calls: cl, visits: vis, team, prodLabel };
}
async function core(db, fresh) {
  // Data badla hi nahi (Leads / CallLog / Visits / Team ka version same) to dobara poora nahi padhte — Cloudflare reads bachte hai.
  const v = await tableVer(db, ['Leads', 'CallLog', 'CRM Visits', 'Team', 'Users']);
  if (CORE && CORE.v === v && (!fresh || Date.now() - CORE.at < 5000)) return CORE.p;
  if (!fresh && CORE && CORE.v === v) return CORE.p;
  const p = readCore(db).then(c => c, e => { CORE = null; throw e; });
  CORE = { at: Date.now(), v, p };
  return p;
}
/** Save hone ke baad purana yaad kiya data hata do (agli baar taaza padhega). */
export function forgetAnalysis() { CORE = null; }

/* ---------------- Madadgaar ---------------- */
function range(from, to) {
  from = String(from || ''); to = String(to || '');
  if (from) reportDate(from, 'From date');
  if (to) reportDate(to, 'To date');
  if (from && to && from > to) fail('From date, To date se pehle ki honi chahiye.');
  return { from, to, inR: dk => !!dk && (!from || dk >= from) && (!to || dk <= to) };
}
/** Raat / subah aaya lead: pehli call ka time agle office khulne (10 AM) se gina jaata hai. */
function officeStart(t) {
  const d = new Date(t + IST), h = d.getUTCHours();
  if (h >= OPEN_H && h < CLOSE_H) return t;
  const base = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + (h >= CLOSE_H ? 1 : 0), OPEN_H) - IST;
  return base;
}
const FIRST_B = ['1 ghante ke andar', '1 – 4 ghante', 'Usi din (4 ghante se zyada)', 'Agle din', '2 – 3 din baad', '3 din se zyada', 'Abhi tak call nahi hui'];
function firstBucket(r, nowMs) {
  if (!ok(r.created) || !isNewLead(r)) return -1;
  if (!ok(r.firstAt) || r.firstAt < r.created - 5 * MIN) {
    // Call nahi hui (ya data purana — call lead banne se pehle ki)
    return ok(r.firstAt) ? -1 : (r.closed ? -1 : 6);
  }
  const st = officeStart(r.created), m = Math.max(0, (r.firstAt - st) / MIN);
  if (m <= 60) return 0;
  if (m <= 240) return 1;
  const d0 = dayKey(st), d1 = dayKey(r.firstAt);
  if (d0 === d1) return 2;
  const days = Math.round((Date.parse(d1 + 'T00:00:00Z') - Date.parse(d0 + 'T00:00:00Z')) / DAY);
  return days <= 1 ? 3 : days <= 3 ? 4 : 5;
}
// Pehli call ki der sirf asli naye lead ki: purana data upload (Legacy) aur call karte waqt bana lead nahi gine
const isNewLead = r => !r.onCall && r.creator.kind !== 'upload';
const firstMinutes = r => isNewLead(r) && ok(r.created) && ok(r.firstAt) && r.firstAt >= r.created - 5 * MIN ? Math.max(0, (r.firstAt - officeStart(r.created)) / MIN) : null;
const AGE_B = ['1 din tak', '2 – 3 din', '4 – 7 din', '8 – 15 din', '16 – 30 din', '30 din se zyada'];
function ageBucket(r, nowMs) {
  if (r.closed || !ok(r.next) || r.next > nowMs) return -1;
  const d = (nowMs - r.next) / DAY;
  return d <= 1 ? 0 : d <= 3 ? 1 : d <= 7 ? 2 : d <= 15 ? 3 : d <= 30 ? 4 : 5;
}
const median = a => { if (!a.length) return null; const s = a.slice().sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
/** Visit wale number: customer ek baar gina (ek customer ki 2 Converted visit = 1 customer) — Funnel jaisa. */
const uniqLeads = (vs, f, test) => new Set(vs.filter(v => test(v[f])).map(v => v.lead)).size;
const pct = (a, b) => b ? Math.round(a * 1000 / b) / 10 : 0;
const monthKey = t => new Date(t + IST).toISOString().slice(0, 7);
const lvlBlank = () => ({ n: 0, called: 0, baat: 0, int: 0, came: 0, sold: 0 });
function addLvl(o, lvl) { o.n++; if (lvl >= 1) o.called++; if (lvl >= 2) o.baat++; if (lvl >= 3) o.int++; if (lvl >= 5) o.came++; if (lvl >= 6) o.sold++; }

/** Call wale number (range + CRM): customer ek baar. */
function callStats(C, R, crm) {
  const called = new Set(), baat = new Set(), intr = new Set(), byCrm = new Map();
  let entries = 0;
  C.calls.forEach(c => {
    if (!R.inR(c.dk) || (crm && c.crm !== crm)) return;
    entries++; called.add(c.lead);
    if (c.resp && c.resp !== 'Not Picked') baat.add(c.lead);
    if (INT.has(c.resp)) intr.add(c.lead);
    let o = byCrm.get(c.crm); if (!o) byCrm.set(c.crm, o = { entries: 0, called: new Set(), baat: new Set(), int: new Set() });
    o.entries++; o.called.add(c.lead); if (c.resp && c.resp !== 'Not Picked') o.baat.add(c.lead); if (INT.has(c.resp)) o.int.add(c.lead);
  });
  return { entries, called, baat, intr, byCrm };
}

/* ---------------- Analysis tab ---------------- */
export async function getOwnerAnalysis(env, s, from, to, crm, cohortInRange, fresh) {
  requireOwner(s);
  const R = range(from, to); crm = String(crm || '');
  const C = await core(env.DB, fresh === true), nowMs = Date.now(), today = dayKey(nowMs);
  const mine = r => !crm || r.crm === crm;
  const L = C.recs.filter(mine);

  // 1) Upar ke number
  const cs = callStats(C, R, crm);
  const vIn = C.visits.filter(v => !crm || v.crm === crm);
  const kpi = {
    total: L.length, chalu: L.filter(r => !r.closed).length, newLeads: L.filter(r => R.inR(r.cdk)).length,
    called: cs.called.size, entries: cs.entries, baat: cs.baat.size, interested: cs.intr.size,
    came: uniqLeads(vIn, 'cameDk', R.inR), sold: uniqLeads(vIn, 'soldDk', R.inR),
    late: L.filter(r => ageBucket(r, nowMs) >= 0).length,
    dueToday: L.filter(r => !r.closed && ok(r.next) && r.next > nowMs && dayKey(r.next) === today).length,
    fresh: L.filter(r => r.pool).length,
    cold: L.filter(r => r.cold).length,
    npMany: L.filter(r => !r.closed && r.np >= NP_MANY).length
  };
  { // Pehli call baaki — CRM wise, aur apne aap aaye lead (Sheet / WhatsApp) me kitno ko call ho chuki
    const by = new Map(); L.forEach(r => { if (r.pool) by.set(r.crm, (by.get(r.crm) || 0) + 1); });
    kpi.freshBy = [...by].map(([c, n]) => ({ crm: c, n })).sort((x, y) => y.n - x.n);
    const A = L.filter(r => r.creator.kind === 'auto');
    kpi.auto = { tot: A.length, called: A.filter(r => Number.isFinite(r.firstAt) || ok(r.last)).length, pending: A.filter(r => r.pool).length };
  }

  // 2) Mahine ka trend (12 mahine)
  const months = [];
  { const d = new Date(nowMs + IST); for (let i = 11; i >= 0; i--) months.push(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - i, 1)).toISOString().slice(0, 7)); }
  const T = new Map(months.map(m => [m, { m, newLeads: 0, called: new Set(), int: new Set(), sold: new Set() }]));
  L.forEach(r => { if (ok(r.created)) { const o = T.get(monthKey(r.created)); if (o) o.newLeads++; } });
  C.calls.forEach(c => { if (crm && c.crm !== crm) return; const o = T.get(c.dk.slice(0, 7)); if (!o) return; o.called.add(c.lead); if (INT.has(c.resp)) o.int.add(c.lead); });
  vIn.forEach(v => { if (v.soldDk) { const o = T.get(v.soldDk.slice(0, 7)); if (o) o.sold.add(v.lead); } });
  const trend = [...T.values()].map(o => ({ month: o.m, newLeads: o.newLeads, called: o.called.size, interested: o.int.size, sold: o.sold.size }));

  // 3) Is mahine vs pichhla mahina (same din tak)
  const tD = Number(today.slice(8, 10)), curFrom = today.slice(0, 8) + '01';
  const pm = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 2, 1)), pmDays = new Date(Date.UTC(pm.getUTCFullYear(), pm.getUTCMonth() + 1, 0)).getUTCDate();
  const prevFrom = pm.toISOString().slice(0, 10), prevTo = pm.toISOString().slice(0, 8) + String(Math.min(tD, pmDays)).padStart(2, '0');
  const cmp = (f, t) => {
    const RR = { inR: dk => !!dk && dk >= f && dk <= t }, c2 = callStats(C, RR, crm);
    const prods = new Map(); L.forEach(r => { if (RR.inR(r.cdk)) { const k = r.prod || ''; prods.set(k, (prods.get(k) || 0) + 1); } });
    return { from: f, to: t, newLeads: L.filter(r => RR.inR(r.cdk)).length, called: c2.called.size, baat: c2.baat.size, interested: c2.intr.size,
      came: uniqLeads(vIn, 'cameDk', RR.inR), sold: uniqLeads(vIn, 'soldDk', RR.inR), prods };
  };
  const cur = cmp(curFrom, today), prev = cmp(prevFrom, prevTo);
  const pk = new Set([...cur.prods.keys(), ...prev.prods.keys()]);
  const movers = [...pk].map(k => ({ product: k ? (C.prodLabel.get(k) || k) : '(likha nahi)', key: k, cur: cur.prods.get(k) || 0, prev: prev.prods.get(k) || 0 }))
    .sort((a, b) => Math.abs(b.cur - b.prev) - Math.abs(a.cur - a.prev) || b.cur - a.cur).slice(0, 8);
  cur.prodBlank = cur.prods.get('') || 0; prev.prodBlank = prev.prods.get('') || 0;
  delete cur.prods; delete prev.prods;

  // 4) Source / Product / City / Pincode / State — customer ab tak kahan pahunche
  const coh = L.filter(r => !cohortInRange || R.inR(r.cdk));
  const grp = keyOf => { const m = new Map(); coh.forEach(r => { const k = keyOf(r); if (k == null) return; let o = m.get(k); if (!o) m.set(k, o = lvlBlank()); addLvl(o, r.lvl); }); return m; };
  const listOf = (m, label, limit) => [...m.entries()].map(([k, o]) => Object.assign({ key: k, label: label(k), conv: pct(o.sold, o.n), intPct: pct(o.int, o.n) }, o))
    .sort((a, b) => b.n - a.n).slice(0, limit);
  const sources = listOf(grp(r => r.src), k => k, 30);
  const products = listOf(grp(r => r.prod), k => k ? (C.prodLabel.get(k) || k) : '(likha nahi)', 25);
  const cityM = grp(r => r.city || ''), cityState = new Map(); coh.forEach(r => { if (r.city && !cityState.has(r.city)) cityState.set(r.city, [r.cityLabel, r.state]); });
  const cities = listOf(cityM, k => k ? cityState.get(k)[0] : '(city khaali)', 25).map(x => Object.assign(x, { state: x.key ? cityState.get(x.key)[1] : '' }));
  const pincodes = listOf(grp(r => r.pin || null), k => k, 20);
  const pinCount = coh.filter(r => r.pin).length;
  const states = listOf(grp(r => r.state || ''), k => k || 'Pata nahi', 40);

  // 5) Late kitna purana + 6) Pehli call kitni der mein
  const aging = AGE_B.map((label, i) => ({ i, label, n: 0, byCrm: {} }));
  L.forEach(r => { const b = ageBucket(r, nowMs); if (b < 0) return; aging[b].n++; aging[b].byCrm[r.crm] = (aging[b].byCrm[r.crm] || 0) + 1; });
  const fc = L.filter(r => R.inR(r.cdk) && isNewLead(r)); // pehli call: is range mein bane lead (call pe bane lead chhod ke)
  const first = FIRST_B.map((label, i) => ({ i, label, n: 0 }));
  fc.forEach(r => { const b = firstBucket(r, nowMs); if (b >= 0) first[b].n++; });
  const fMins = fc.map(firstMinutes).filter(x => x != null);

  return {
    asOf: fmtDateTime(new Date(C.at)), from: R.from, to: R.to, crm, cohortInRange: !!cohortInRange,
    kpi, trend, compare: { cur, prev, movers }, sources, products, cities, pincodes, pinCount, cohortTotal: coh.length, states,
    aging, first, firstMedian: median(fMins), firstTotal: fc.length, firstOnCall: L.filter(r => R.inR(r.cdk) && r.onCall && r.creator.kind !== 'upload').length
  };
}

/* ---------------- Team tab ---------------- */
export async function getTeamCard(env, s, from, to, fresh) {
  requireOwner(s);
  const R = range(from, to), C = await core(env.DB, fresh === true), nowMs = Date.now(), today = dayKey(nowMs);
  const target = await getTarget(env.DB);
  const cs = callStats(C, R, ''), td = callStats(C, { inR: dk => dk === today }, '');
  const names = new Set(C.team);
  C.recs.forEach(r => { if (r.crm !== '(khaali)' && !r.closed) names.add(r.crm); });
  cs.byCrm.forEach((_, k) => { if (k !== '(khaali)') names.add(k); });
  const rows = [...names].map(c => {
    const L = C.recs.filter(r => r.crm === c), o = cs.byCrm.get(c) || { entries: 0, called: new Set(), baat: new Set(), int: new Set() };
    const v = C.visits.filter(x => x.crm === c);
    const fm = L.filter(r => R.inR(r.cdk) && r.firstCrm === c).map(firstMinutes).filter(x => x != null);
    const late = L.filter(r => ageBucket(r, nowMs) >= 0), old = late.filter(r => ageBucket(r, nowMs) >= 3).length;
    const sold = uniqLeads(v, 'soldDk', R.inR);
    const t = td.byCrm.get(c);
    return { crm: c, active: C.team.includes(c), customers: L.length, chalu: L.filter(r => !r.closed).length, late: late.length, lateOld: old,
      entries: o.entries, called: o.called.size, baat: o.baat.size, interested: o.int.size,
      came: uniqLeads(v, 'cameDk', R.inR), sold, baatPct: pct(o.baat.size, o.called.size), soldPer100: pct(sold, o.baat.size),
      firstMedian: median(fm), todayCalled: t ? t.called.size : 0, target: targetFor(target, c) };
  }).sort((a, b) => (b.active - a.active) || b.called - a.called || b.customers - a.customers);
  // Data kaun kaisa bhar raha hai: in dino me bane lead, banane wale ke hisaab se
  const dq = new Map();
  C.recs.forEach(r => {
    if (!R.inR(r.cdk)) return;
    const k = r.creator.name; let o = dq.get(k);
    if (!o) dq.set(k, o = { creator: k, kind: r.creator.kind, created: 0, prodBad: 0, cityBad: 0, cityState: 0, pinEmpty: 0, nameBad: 0 });
    o.created++; if (r.prodBad) o.prodBad++; if (r.cityBad) o.cityBad++; if (r.cityState) o.cityState++; if (!r.pin) o.pinEmpty++; if (r.nameBad) o.nameBad++;
  });
  // Follow-up date nahi daali (call hui, customer chalu, agli date khaali) — abhi ka haal, CRM ke hisaab se
  const noFollow = new Map();
  C.recs.forEach(r => { if (!r.closed && ok(r.last) && !ok(r.next)) noFollow.set(r.crm, (noFollow.get(r.crm) || 0) + 1); });
  rows.forEach(r => { r.noFollow = noFollow.get(r.crm) || 0; });
  const quality = [...dq.values()].sort((a, b) => (a.kind === 'crm' ? 0 : 1) - (b.kind === 'crm' ? 0 : 1) || b.created - a.created);
  return { asOf: fmtDateTime(new Date(C.at)), from: R.from, to: R.to, today, target, rows, quality };
}

/* ---------------- Overall haal (report card: Achha / Theek / Kamzor) ---------------- */
// Visit tay: in dino ke interested customers me se jinki visit tay hui — is time me "Visit Scheduled" call hui,
// ya unki koi visit is time ki shuruaat ya uske baad ki date pe likhi hai (aage ki date bhi gini).
function visitTaySet(C, R, crm, intr) {
  const vs = new Set();
  C.calls.forEach(c => { if (R.inR(c.dk) && (!crm || c.crm === crm) && c.resp === 'Visit Scheduled') vs.add(c.lead); });
  C.visits.forEach(v => { if ((!crm || v.crm === crm) && v.planDk && (!R.from || v.planDk >= R.from)) vs.add(v.lead); });
  return new Set([...intr].filter(id => vs.has(id)));
}
// Visit pe aana: jin visits ki date is time me thi (aaj tak), un customers me se kitne aaye (Done / Converted).
function bikriSetOf(C, R, crm, intr) {
  const sold = new Set();
  C.visits.forEach(v => { if ((!crm || v.crm === crm) && v.soldDk && (!R.from || v.soldDk >= R.from)) sold.add(v.lead); });
  return new Set([...intr].filter(id => sold.has(id)));
}
// Visit pe aana: sirf un visits pe jinka nateeja CRM me likha hai — Aaya (Done/Converted) ya Cancel.
// Date nikal gayi par update nahi hua = "pata nahi" (alag dikhta hai, % me nahi). Aaj ki khuli visit = din abhi baaki.
function visitDueSets(C, R, crm, today) {
  const came = new Set(), notCame = new Set(), unknown = new Set(), todayOpen = new Set();
  C.visits.forEach(v => {
    if ((crm && v.crm !== crm) || !R.inR(v.planDk) || v.planDk > today) return;
    if (v.status === 'Done' || v.status === 'Converted') came.add(v.lead);
    else if (v.status === 'Cancelled') notCame.add(v.lead);
    else if (v.planDk === today) todayOpen.add(v.lead);
    else unknown.add(v.lead);
  });
  came.forEach(id => { notCame.delete(id); unknown.delete(id); todayOpen.delete(id); });
  notCame.forEach(id => { unknown.delete(id); todayOpen.delete(id); });
  return { came, notCame, unknown, todayOpen, due: new Set([...came, ...notCame]) };
}
// Har hissa ek % ya ginti, aur do had: isse achha = Achha, isse bura = Kamzor, beech me = Theek.
// up = zyada achha (jaise bikri), down = kam achha (jaise late).
const HEALTH = [
  { key: 'phone', title: 'Phone uthna', what: 'Jinko call hui, unme se kitno se baat hui', dir: 'up', good: 75, bad: 55, unit: '%', list: 'baat',
    fix: 'Alag-alag time pe call karo — shaam 6–7 baje sabse zyada phone uthte hain.' },
  { key: 'interest', title: 'Customer ka interest', what: 'Jinse baat hui, unme se kitne interested hue', dir: 'up', good: 60, bad: 40, unit: '%', list: 'interested',
    fix: 'Ad / catalogue sahi customer nahi la raha — ad ka maal aur rate dobara dekho.' },
  { key: 'visitTay', title: 'Visit tay karna', what: 'Interested customers me se kitno ki dukaan visit tay hui', dir: 'up', good: 25, bad: 12, unit: '%', list: 'visitTay',
    fix: 'Catalogue bhejte hi usi call me visit ka din aur time pakka karo.' },
  { key: 'aaye', title: 'Visit pe aana', what: 'Jin visits ka nateeja CRM ne likha (aaya / cancel), unme se kitne sach me dukaan aaye', dir: 'up', good: 40, bad: 20, unit: '%', list: 'visitCame',
    fix: 'Visit se ek din pehle aur usi subah yaad dilane ka call karo.' },
  { key: 'bikri', title: 'Bikri', what: 'In dino jo customer interested hue, unme se har 100 me kitno ne maal liya (ab tak)', dir: 'up', good: 5, bad: 2, unit: '', list: 'bikri',
    fix: 'Pehle visit ko pakka karo — dukaan aane wale hi maal lete hain.' },
  { key: 'late', title: 'Follow-up time pe', what: 'Chalu customers me se kitno ka follow-up abhi late hai (abhi ka haal)', dir: 'down', good: 15, bad: 35, unit: '%', list: 'late',
    fix: 'Roz pehle purane late customers ko call karwao, phir naye.' },
  { key: 'visitOld', title: 'Visit update', what: 'Jin visits ki date nikal gayi par "aaya / nahi aaya" update nahi hua (abhi ka haal)', dir: 'down', good: 10, bad: 30, unit: '%', list: 'visitOld',
    fix: 'Roz shaam purani visits ko Aaya / Nahi aaya / Nayi date karwao.' },
  { key: 'data', title: 'Data entry', what: 'CRM ki banayi naye leads me se kitno me product khaali ya "...." hai', dir: 'down', good: 10, bad: 30, unit: '%', list: '',
    fix: 'Lead banate waqt product aur shehar zaroor bharwao.' },
  { key: 'calls', title: 'Roz ke calls', what: 'Har CRM roz kitne customers ko call kar raha hai, target ke mukable (sabse kam wala CRM gina)', dir: 'up', good: 90, bad: 60, unit: '%', list: '',
    fix: 'Jiske calls kam hain usse baat karo — Team tab me roz ka target dekho.' }
];
const gradeOf = (m, v) => v == null ? 'na' : m.dir === 'up' ? (v >= m.good ? 'g' : v < m.bad ? 'b' : 'm') : (v <= m.good ? 'g' : v > m.bad ? 'b' : 'm');
export async function getHealthCard(env, s, from, to, crm, fresh) {
  requireOwner(s);
  const R = range(from, to); crm = String(crm || '');
  const C = await core(env.DB, fresh === true), nowMs = Date.now(), today = dayKey(nowMs);
  const target = await getTarget(env.DB);
  const cs = callStats(C, R, crm);
  const vIn = C.visits.filter(v => !crm || v.crm === crm);
  const L = C.recs.filter(r => !crm || r.crm === crm);
  const val = {}, MINN = 10; // itne se kam customer = "data kam hai", rang nahi lagta
  // Kam customer pe bhi % dikhao (grey), bas rang (Achha/Kamzor) tab lagao jab MINN+ customer ho
  const put = (k, n, d, extra) => { val[k] = Object.assign({ n, d, v: d > 0 ? pct(n, d) : null, few: d > 0 && d < MINN }, extra || {}); };
  put('phone', cs.baat.size, cs.called.size);
  put('interest', cs.intr.size, cs.baat.size);
  const tay = visitTaySet(C, R, crm, cs.intr), VD = visitDueSets(C, R, crm, today);
  put('visitTay', tay.size, cs.intr.size);
  put('aaye', VD.came.size, VD.due.size, { unknown: VD.unknown.size, todayOpen: VD.todayOpen.size, notCame: VD.notCame.size });
  if (VD.unknown.size > VD.due.size && VD.due.size) Object.assign(val.aaye, { few: true, mostUnknown: true });
  // Bikri: ISI time ke interested customers me se kitno ne (ab tak) maal liya — dono ginti same customers ki.
  // 7 din se chhote time pe nahi naapte: interested hone ke baad maal lene me aam taur pe ~1 hafta lagta hai.
  const bikriSet = bikriSetOf(C, R, crm, cs.intr), span = R.from && R.to ? Math.round((Date.parse(R.to) - Date.parse(R.from)) / DAY) + 1 : 999;
  put('bikri', bikriSet.size, cs.intr.size);
  if (span < 7) Object.assign(val.bikri, { v: null, few: false, short: true, span });
  const chalu = L.filter(r => !r.closed);
  put('late', chalu.filter(r => ageBucket(r, nowMs) >= 0).length, chalu.length);
  const openV = vIn.filter(v => v.open && v.planDk);
  put('visitOld', new Set(openV.filter(v => v.planDk < today).map(v => v.lead)).size, new Set(openV.map(v => v.lead)).size);
  const made = C.recs.filter(r => R.inR(r.cdk) && r.creator.kind === 'crm' && (!crm || r.crm === crm || r.creator.name === crm));
  put('data', made.filter(r => r.prodBad).length, made.length);
  // Roz ke calls: har CRM — us din jitne customers ko call (ek customer ek baar), un dino me jab team ne kaam kiya
  const days = new Set(), per = new Map();
  C.calls.forEach(c => {
    if (!R.inR(c.dk)) return; days.add(c.dk);
    if (crm && c.crm !== crm) return;
    let o = per.get(c.crm); if (!o) per.set(c.crm, o = { firstDk: c.dk, day: new Map() });
    if (c.dk < o.firstDk) o.firstDk = c.dk;
    let d = o.day.get(c.dk); if (!d) o.day.set(c.dk, d = new Set()); d.add(c.lead);
  });
  const openMs = Date.parse(today + 'T10:00:00+05:30');
  const todayFrac = Math.min(1, Math.max(0.15, (nowMs - openMs) / (9 * 3600000)));
  const crmRows = [...per.entries()].filter(([c]) => c !== '(khaali)' && (crm || C.team.includes(c))).map(([c, o]) => {
    // Aaj ka din abhi chal raha ho to aaj ko poora din nahi, utna hi gino jitna office time (10–7) beet chuka
    const workDays = [...days].filter(d => d >= o.firstDk).reduce((a, d) => a + (d === today ? todayFrac : 1), 0) || 1;
    const tot = [...o.day.values()].reduce((a, x) => a + x.size, 0);
    const avg = Math.round(tot / workDays), t = targetFor(target, c) || 60;
    return { crm: c, avg, target: t, ratio: Math.round(avg * 100 / t), days: workDays, callDays: o.day.size, tot, todayN: o.day.has(today) ? o.day.get(today).size : 0 };
  }).filter(r => r.callDays >= Math.min(3, days.size)).sort((a, b) => a.ratio - b.ratio); // lambe time me 1-2 din hi call kiya (naya / test) = gina nahi; 1-2 din ke filter pe sab gine
  val.calls = { v: crmRows.length ? crmRows[0].ratio : null, rows: crmRows, partToday: days.has(today) && todayFrac < 1, targetSet: !!(target.all || Object.keys(target.crm).length) };

  const items = HEALTH.map(m => Object.assign({ key: m.key, title: m.title, what: m.what, dir: m.dir, good: m.good, bad: m.bad, unit: m.unit, list: m.list, fix: m.fix }, val[m.key], { grade: val[m.key].few ? 'na' : gradeOf(m, val[m.key].v) }));
  const graded = items.filter(i => i.grade !== 'na');
  const score = graded.length ? graded.reduce((a, i) => a + (i.grade === 'g' ? 2 : i.grade === 'm' ? 1 : 0), 0) / graded.length : null;
  const overall = score == null ? 'na' : score >= 1.5 ? 'g' : score >= 0.9 ? 'm' : 'b';
  const count = { g: 0, m: 0, b: 0, na: 0 }; items.forEach(i => count[i.grade]++);
  return { asOf: fmtDateTime(new Date(C.at)), from: R.from, to: R.to, crm, overall, score: score == null ? null : Math.round(score * 50), count, items };
}

/* ---------------- Roz ka call target ---------------- */
// Meta table: Key 'call_target' = {"all": 60, "crm": {"Neha": 80}}  (customer ko call — ek customer ek baar)
async function getTarget(db) {
  const r = await first(db, "SELECT Value FROM Meta WHERE Key='call_target'");
  try { const v = JSON.parse(r && r.Value || '{}'); return { all: Number(v.all) || 0, crm: v.crm && typeof v.crm === 'object' ? v.crm : {} }; }
  catch (e) { return { all: 0, crm: {} }; }
}
const targetFor = (t, c) => Number(t.crm[c]) || t.all || 0;
export async function getMyTarget(db, s) {
  if (!s.teamMemberName) return 0;
  return targetFor(await getTarget(db), s.teamMemberName);
}
export async function setCallTarget(env, s, payload) {
  requireOwner(s);
  const p = payload || {}, all = Math.floor(Number(p.all) || 0), crmIn = p.crm && typeof p.crm === 'object' ? p.crm : {};
  if (all < 0 || all > 1000) fail('Target 0 se 1000 ke beech rakho.');
  const crm = {};
  Object.entries(crmIn).forEach(([k, v]) => { const n = Math.floor(Number(v) || 0); if (String(k).length <= 150 && n > 0 && n <= 1000) crm[String(k)] = n; });
  await run(env.DB, "INSERT INTO Meta (Key, Value) VALUES ('call_target', ?) ON CONFLICT(Key) DO UPDATE SET Value=excluded.Value", JSON.stringify({ all, crm }));
  return { success: true, target: { all, crm }, message: 'Roz ka target save ho gaya.' };
}

/* ---------------- Kisi bhi number pe dabao → customer list ---------------- */
export async function getAnalysisList(env, s, key, arg, from, to, crm, cohortInRange) {
  requireOwner(s);
  const R = range(from, to); crm = String(crm || ''); key = String(key || ''); arg = String(arg || '');
  const C = await core(env.DB, false), nowMs = Date.now(), today = dayKey(nowMs);
  const byId = new Map(C.recs.map(r => [r.id, r]));
  const mine = r => !crm || r.crm === crm;
  let ids = null, flag = r => '';
  const [a1, a2] = arg.split('|');
  const fromCalls = test => { const set = new Set(); C.calls.forEach(c => { if (R.inR(c.dk) && (!crm || c.crm === crm) && test(c)) set.add(c.lead); }); return set; };
  const fromVisits = (f, who) => new Set(C.visits.filter(v => (!(who || crm) || v.crm === (who || crm)) && R.inR(v[f])).map(v => v.lead));
  const lvlNeed = { n: 0, called: 1, baat: 2, int: 3, came: 5, sold: 6 }[a2 || 'n'] ?? 0;
  const coh = r => mine(r) && (!cohortInRange || R.inR(r.cdk)) && r.lvl >= lvlNeed;
  // Ek customer ko chune din me kitni baar call hui (har call entry ginti me)
  const callTimes = (test, day) => { const n = new Map(); C.calls.forEach(c => { if ((day ? c.dk === day : R.inR(c.dk)) && test(c)) n.set(c.lead, (n.get(c.lead) || 0) + 1); });
    return r => { const k = n.get(r.id) || 0; return k > 1 ? k + ' baar call hui' : k === 1 ? '1 baar call hui' : ''; }; };
  switch (key) {
    case 'total': ids = C.recs.filter(mine); break;
    case 'chalu': ids = C.recs.filter(r => mine(r) && !r.closed); break;
    case 'newLeads': ids = C.recs.filter(r => mine(r) && R.inR(r.cdk)); break;
    case 'called': ids = fromCalls(() => true); flag = callTimes(c => !crm || c.crm === crm); break;
    case 'baat': ids = fromCalls(c => c.resp && c.resp !== 'Not Picked'); break;
    case 'interested': ids = fromCalls(c => INT.has(c.resp)); break;
    case 'came': ids = fromVisits('cameDk'); break;
    case 'sold': ids = fromVisits('soldDk'); break;
    case 'late': ids = C.recs.filter(r => mine(r) && ageBucket(r, nowMs) >= 0); flag = r => 'Late: ' + lateText(nowMs - r.next); break;
    case 'dueToday': ids = C.recs.filter(r => mine(r) && !r.closed && ok(r.next) && r.next > nowMs && dayKey(r.next) === today); break;
    case 'fresh': ids = C.recs.filter(r => mine(r) && r.pool); break;
    case 'cold': ids = C.recs.filter(r => mine(r) && r.cold); flag = r => 'Cold me rakha'; break;
    case 'npMany': ids = C.recs.filter(r => mine(r) && !r.closed && r.np >= NP_MANY).sort((x, y) => y.np - x.np); flag = r => 'Lagatar ' + r.np + ' baar phone nahi uthaya'; break;
    case 'freshCrm': ids = C.recs.filter(r => mine(r) && r.pool && r.crm === a1); break;
    case 'autoCalled': ids = C.recs.filter(r => mine(r) && r.creator.kind === 'auto' && (Number.isFinite(r.firstAt) || ok(r.last))); break;
    case 'autoFresh': ids = C.recs.filter(r => mine(r) && r.creator.kind === 'auto' && r.pool); break;
    case 'source': ids = C.recs.filter(r => coh(r) && r.src === a1); break;
    case 'product': ids = C.recs.filter(r => coh(r) && r.prod === a1); break;
    case 'city': ids = C.recs.filter(r => coh(r) && r.city === a1); break;
    case 'pin': ids = C.recs.filter(r => coh(r) && r.pin === a1); break;
    case 'state': ids = C.recs.filter(r => coh(r) && (r.state || '') === a1); break;
    case 'age': ids = C.recs.filter(r => mine(r) && ageBucket(r, nowMs) === Number(a1) && (!a2 || r.crm === a2)); flag = r => 'Late: ' + lateText(nowMs - r.next); break;
    case 'first': ids = C.recs.filter(r => mine(r) && R.inR(r.cdk) && firstBucket(r, nowMs) === Number(a1));
      flag = r => { const m = firstMinutes(r); return 'Lead bana: ' + fmtDateTime(new Date(r.created)) + (m != null ? ' · pehli call: ' + fmtDateTime(new Date(r.firstAt)) + ' (' + lateText(m * MIN) + ' baad)' : ' · call abhi tak nahi'); }; break;
    case 'month': { const [m, f] = [a1, a2 || 'newLeads'];
      if (f === 'newLeads') ids = C.recs.filter(r => mine(r) && ok(r.created) && monthKey(r.created) === m);
      else if (f === 'sold') ids = new Set(C.visits.filter(v => (!crm || v.crm === crm) && v.soldDk.slice(0, 7) === m).map(v => v.lead));
      else { const set = new Set(); C.calls.forEach(c => { if (c.dk.slice(0, 7) === m && (!crm || c.crm === crm) && (f === 'called' || INT.has(c.resp))) set.add(c.lead); }); ids = set; }
      break; }
    case 'dq': { const f = a2 || 'created';
      ids = C.recs.filter(r => R.inR(r.cdk) && r.creator.name === a1 && (f === 'created' || (f === 'pinEmpty' ? !r.pin : r[f])));
      flag = r => [r.prodBad ? 'Product khaali / "...."' : '', r.cityBad ? 'City khaali / "...."' : r.cityState ? 'City me sirf state' : '', !r.pin ? 'Pincode nahi' : '', r.nameBad ? 'Naam nahi' : ''].filter(Boolean).join(' · ');
      break; }
    case 'bikri': ids = bikriSetOf(C, R, crm, callStats(C, R, crm).intr); break;
    case 'visitTay': ids = visitTaySet(C, R, crm, callStats(C, R, crm).intr); break;
    case 'visitCame': ids = visitDueSets(C, R, crm, today).came; break;
    case 'visitPlan': ids = new Set(C.visits.filter(v => (!crm || v.crm === crm) && R.inR(v.planDk) && v.planDk <= today).map(v => v.lead)); break;
    case 'visitOld': ids = new Set(C.visits.filter(v => (!crm || v.crm === crm) && v.open && v.planDk && v.planDk < today).map(v => v.lead));
      flag = r => { const v = C.visits.filter(x => x.lead === r.id && x.open && x.planDk && x.planDk < today).map(x => x.planDk).sort().pop(); return v ? 'Visit ki date thi: ' + v + ' — update nahi hua' : ''; }; break;
    case 'noFollow': ids = C.recs.filter(r => !r.closed && ok(r.last) && !ok(r.next) && (!a1 || r.crm === a1)); flag = r => 'Call hui, agli call ki date nahi daali'; break;
    case 'team': { const c = a1, f = a2 || 'customers', L = C.recs.filter(r => r.crm === c);
      if (f === 'customers') ids = L; else if (f === 'chalu') ids = L.filter(r => !r.closed);
      else if (f === 'late') { ids = L.filter(r => ageBucket(r, nowMs) >= 0); flag = r => 'Late: ' + lateText(nowMs - r.next); }
      else if (f === 'lateOld') { ids = L.filter(r => ageBucket(r, nowMs) >= 3); flag = r => 'Late: ' + lateText(nowMs - r.next); }
      else if (f === 'came') ids = fromVisits('cameDk', c); else if (f === 'sold') ids = fromVisits('soldDk', c);
      else if (f === 'today') { const set = new Set(); C.calls.forEach(x => { if (x.dk === today && x.crm === c) set.add(x.lead); }); ids = set; flag = callTimes(x => x.crm === c, today); }
      else { const set = new Set(); C.calls.forEach(x => { if (R.inR(x.dk) && x.crm === c && (f === 'called' || (f === 'baat' && x.resp && x.resp !== 'Not Picked') || (f === 'interested' && INT.has(x.resp)))) set.add(x.lead); }); ids = set; if (f === 'called') flag = callTimes(x => x.crm === c); }
      break; }
    default: fail('Ye list nahi mili. Page refresh karo.');
  }
  const recs = ids instanceof Set ? [...ids].map(id => byId.get(id)).filter(Boolean) : ids;
  recs.sort((x, y) => (ok(y.last) ? y.last : 0) - (ok(x.last) ? x.last : 0));
  const rows = recs.slice(0, 1000).map(r => ({ id: r.id, name: r.name, mobile: r.mobile, crm: r.crm === '(khaali)' ? '' : r.crm,
    response: [r.cityLabel, r.src].filter(Boolean).join(' · ') + (r.disp ? ' · ' + r.disp : ''),
    lastCall: ok(r.last) ? fmtDateTime(new Date(r.last)) : '', nextDisplay: ok(r.next) ? fmtDateTime(new Date(r.next)) : '—', note: r.note, flag: flag(r) }));
  return { total: recs.length, rows, cut: recs.length > 1000 };
}
function lateText(ms) {
  const m = Math.round(ms / MIN);
  if (m < 60) return m + ' min';
  if (m < 1440) return Math.floor(m / 60) + ' ghanta' + (m % 60 ? ' ' + (m % 60) + ' min' : '');
  const d = Math.floor(m / 1440); return d + ' din' + (d < 3 && m % 1440 >= 60 ? ' ' + Math.floor((m % 1440) / 60) + ' ghanta' : '');
}
