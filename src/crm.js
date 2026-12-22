// Smart CRM — customers, calls, visits and reports on Cloudflare D1.
// Same rules and same results as the Apps Script Leads.gs (revision 4.6),
// so the existing screens work unchanged.
import { all, first, stmt, insertStmt, updateStmt, guardStmt, auditStmt, isGuardFailure, isUniqueFailure } from './db.js';
import { activeTeam, requireOwner } from './auth.js';
import { getMyTarget } from './analysis.js';
import { stateOf } from './states.js';
import {
  fail, uuid, iso, fmtDate, fmtDateTime, dayKey, text, normalizeMobile, isValidMobile,
  reportDate, validRequestId, stableJson, sha256Hex
} from './util.js';

export const RESPONSE_TO_STATUS = { 'Interested': 'interested', 'Call Later': 'callback', 'Not Picked': 'callback', 'Catalogue Sent': 'interested', 'Price Poocha': 'interested', 'Visit Scheduled': 'visit', 'No Requirement': 'closed', 'Shop Visit Done': 'interested', 'Product Purchased': 'interested' };
/** Customer dukaan aaya / maal liya — call card se seedha. Isse Visit record bhi Done / Converted hota hai. */
const VISIT_RESULT = ['Shop Visit Done', 'Product Purchased'];
const ALLOWED_ACTIONS = ['Call', 'WhatsApp', 'Catalogue Follow-up', 'Visit Reminder', 'Close Lead'];
export const LEAD_FIELDS = ['ID', 'Name', 'Mobile', 'City', 'Source', 'Product', 'CRM', 'Status', 'Disposition', 'Score', 'LastCallAt', 'NextActionType', 'NextFollowupAt', 'Note', 'CreatedAt', 'CreatedBy', 'LastUpdatedAt', 'LastUpdatedBy', 'RowVersion', 'Pincode', 'State'];

/* ---------------- Reading ---------------- */

const toIso = v => { if (v === '' || v == null) return ''; const d = new Date(v); return isNaN(d.getTime()) ? '' : d.toISOString(); };
/** Display texts are worked out only for customers actually sent to the screen (saves CPU). */
const displayProps = {
  lastCallDisplay: { enumerable: true, get() { return this.lastCallAt ? fmtDateTime(this.lastCallAt) : '—'; } },
  nextFollowupDisplay: { enumerable: true, get() { return this.nextFollowupAt ? fmtDateTime(this.nextFollowupAt) : '—'; } }
};
export function leadObj(r) {
  const o = {
    id: r.ID, name: r.Name, mobile: r.Mobile, city: r.City, source: r.Source, product: r.Product, crm: r.CRM,
    status: r.Status, disposition: r.Disposition, score: Number(r.Score) || 0,
    lastCallAt: toIso(r.LastCallAt), nextActionType: r.NextActionType, nextFollowupAt: toIso(r.NextFollowupAt),
    note: r.Note, createdAt: toIso(r.CreatedAt), rowVersion: Number(r.RowVersion) || 0, pincode: r.Pincode || '', state: r.State || ''
  };
  return Object.defineProperties(o, displayProps);
}
/** One request = each table read at most once. */
class Run {
  constructor(env) { this.db = env.DB; this.cache = Object.create(null); }
  async get(key, sql) { if (!this.cache[key]) this.cache[key] = all(this.db, sql); return this.cache[key]; }
  leadRows() { return this.get('leads', 'SELECT * FROM Leads ORDER BY rowid'); }
  async leads() { return (await this.leadRows()).filter(r => r.ID).map(leadObj); }
  /** Only the calls needed (keeps each request light). */
  todayCallRows(now) {
    const [a, b] = dayRangeUtc(dayKey(now), dayKey(now));
    return this.get('callsToday', `SELECT LeadID, CallDate, CRM, CreatedBy, Response FROM CallLog WHERE CallDate >= '${a}' AND CallDate < '${b}' ORDER BY rowid`);
  }
  visitCallRows() { return this.get('visitCalls', "SELECT LeadID FROM CallLog WHERE lower(trim(Response))='visit scheduled'"); }
  visitRows() { return this.get('visits', 'SELECT * FROM Visits ORDER BY rowid'); }
  userRows() { return this.get('users', 'SELECT Username, TeamMemberName FROM Users'); }
  team() { if (!this.cache.team) this.cache.team = activeTeam(this.db); return this.cache.team; }
}

/** India-day range [from 00:00 IST, day after "to" 00:00 IST) as UTC ISO strings. */
function dayRangeUtc(fromDay, toDay) {
  const a = new Date(Date.parse(fromDay + 'T00:00:00+05:30')).toISOString();
  const b = new Date(Date.parse(toDay + 'T00:00:00+05:30') + 86400000).toISOString();
  return [a, b];
}
function callsToday(logs, users, now) {
  const all = new Set(), by = Object.create(null), ent = Object.create(null), talk = Object.create(null), talkAll = new Set(), today = dayKey(now);
  let userTeams = null, entries = 0;
  logs.forEach(r => {
    const d = r.CallDate, id = String(r.LeadID || '');
    if (!d || !id) return;
    const date = new Date(d);
    if (isNaN(date.getTime()) || dayKey(date) !== today) return;
    all.add(id); entries++;
    let crm = r.CRM;
    if (!crm) {
      if (!userTeams) { userTeams = Object.create(null); users.forEach(u => userTeams[String(u.Username).trim()] = u.TeamMemberName); }
      crm = userTeams[String(r.CreatedBy).trim()] || '';
    }
    const picked = String(r.Response || '').trim().toLowerCase() !== 'not picked';
    if (picked) talkAll.add(id);
    if (crm) { if (!by[crm]) by[crm] = new Set(); by[crm].add(id); ent[crm] = (ent[crm] || 0) + 1; if (picked) { if (!talk[crm]) talk[crm] = new Set(); talk[crm].add(id); } }
  });
  const counts = Object.create(null), idsByCrm = Object.create(null);
  Object.keys(by).forEach(k => { counts[k] = by[k].size; idsByCrm[k] = Array.from(by[k]); });
  return { total: all.size, byCrm: counts, ids: Array.from(all), idsByCrm, entries, entriesByCrm: ent, talkAll, talkByCrm: talk };
}
function bucket(lead, now) {
  if (lead.status === 'closed') return '';
  if (lead.nextFollowupAt) {
    const d = new Date(lead.nextFollowupAt);
    if (d <= now) return 'overdue';
    return dayKey(d) === dayKey(now) ? 'due' : 'upcoming';
  }
  return lead.lastCallAt ? 'unscheduled' : 'fresh';
}
/*
 * New customers (no call yet, no follow-up) are shared: every CRM sees them.
 * The CRM who records the first call becomes the customer's CRM; follow-ups stay with them.
 * While a new customer is on someone's screen it is "held" for them (LeadClaims) so two
 * people don't phone the same customer.
 */
/**
 * Naye customer barabar baantna: apne aap aaya naya lead (Sheet / WhatsApp) us CRM ke naam lagta hai jiske paas
 * abhi sabse kam "pehli call baaki" wale customer hain (login wale active CRM). Ye sirf BAARI hai, pakka maalik nahi:
 * apni baari wale khatam ho jaayein to CRM doosron ke naye customer bhi le sakti hai — jo pehle call kare, uska.
 */
const AUTO_POOL_SQL = "Status<>'closed' AND COALESCE(LastCallAt,'')='' AND COALESCE(NextFollowupAt,'')='' AND CreatedBy IN ('Sheet: Meta Form','WhatsApp Ad')";
// Baari sirf unki jo sach me call kar rahi hai: login chalu + pichhle 4 din me kam se kam 1 call.
// (Jaise Dimpy — login hai par call nahi karti — use naye lead nahi; wo call karna shuru kare to apne aap wapas.)
// Sab chhutti pe hon (kisi ki call nahi) to login wale sab gine.
const TURN_ACTIVE_DAYS = 4;
async function turnCallers(db, now = new Date()) {
  const team = await activeTeam(db);
  const users = await all(db, "SELECT TeamMemberName FROM Users WHERE Role='CRM' AND Active=1");
  const can = new Set(users.map(u => String(u.TeamMemberName || '')));
  const withLogin = team.filter(t => can.has(t));
  const since = new Date(now.getTime() - TURN_ACTIVE_DAYS * 86400000).toISOString();
  const recent = new Set((await all(db, 'SELECT DISTINCT CRM FROM CallLog WHERE CallDate >= ?', since)).map(r => String(r.CRM || '')));
  const working = withLogin.filter(t => recent.has(t));
  return working.length ? working : withLogin;
}
export async function turnPicker(db) {
  const callers = await turnCallers(db);
  const load = new Map(callers.map(c => [c, 0]));
  if (callers.length) {
    (await all(db, 'SELECT CRM, COUNT(*) AS n FROM Leads WHERE ' + AUTO_POOL_SQL + ' AND CRM IN (' + callers.map(() => '?').join(',') + ') GROUP BY CRM', ...callers))
      .forEach(r => load.set(String(r.CRM), Number(r.n) || 0));
  }
  return () => {
    if (!callers.length) return '';
    let best = callers[0];
    callers.forEach(c => { if (load.get(c) < load.get(best)) best = c; });
    load.set(best, load.get(best) + 1);
    return best;
  };
}
/**
 * Pehle se pade (abhi tak bina call) apne aap aaye lead bhi barabar: jiske paas zyada hai, uske sabse naye lead
 * kam wale CRM ki baari me. Jo lead kisi CRM ki screen pe abhi khula hai (LeadClaims) usko nahi chhedte.
 * Sirf tab likhta hai jab farak 1 se zyada ho — warna koi likhai nahi.
 */
export async function rebalanceAutoPool(db, now = new Date()) {
  const callers = await turnCallers(db, now);
  if (!callers.length) return 0;
  const rows = await all(db, 'SELECT ID, CRM, CreatedAt FROM Leads WHERE ' + AUTO_POOL_SQL);
  if (!rows.length) return 0;
  const held = new Set((await all(db, 'SELECT LeadID FROM LeadClaims WHERE Until > ?', now.getTime())).map(r => String(r.LeadID)));
  const by = new Map(callers.map(c => [c, []])), free = [];
  rows.forEach(r => { const c = String(r.CRM || ''); if (by.has(c)) by.get(c).push(r); else free.push(r); });
  by.forEach(list => list.sort((a, b) => String(a.CreatedAt).localeCompare(String(b.CreatedAt))));
  const moves = [];
  const minC = () => callers.reduce((m, c) => by.get(c).length < by.get(m).length ? c : m, callers[0]);
  const maxC = () => callers.reduce((m, c) => by.get(c).length > by.get(m).length ? c : m, callers[0]);
  free.forEach(r => { if (held.has(String(r.ID))) return; const c = minC(); by.get(c).push(r); moves.push([r.ID, c]); }); // band / bina login CRM wale
  for (let guard = 0; guard < 500; guard++) {
    const hi = maxC(), lo = minC();
    if (by.get(hi).length - by.get(lo).length <= 1) break;
    const list = by.get(hi);
    let i = list.length - 1; while (i >= 0 && held.has(String(list[i].ID))) i--;
    if (i < 0) break;
    const [r] = list.splice(i, 1); by.get(lo).push(r); moves.push([r.ID, lo]);
  }
  if (!moves.length) return 0;
  const stamp = now.toISOString();
  for (let i = 0; i < moves.length; i += 40) {
    await db.batch(moves.slice(i, i + 40).map(([id, crm]) => stmt(db, "UPDATE Leads SET CRM=?, LastUpdatedAt=?, LastUpdatedBy='Barabar baari', RowVersion=RowVersion+1 WHERE ID=? AND " + AUTO_POOL_SQL, crm, stamp, id)));
  }
  return moves.length;
}
export const isPoolLead = l => l.status !== 'closed' && !l.lastCallAt && !l.nextFollowupAt;
const isPoolRow = r => isPoolLead({ status: r.Status, lastCallAt: toIso(r.LastCallAt), nextFollowupAt: toIso(r.NextFollowupAt) });
/** Customers this CRM may see: own customers + all new (not yet called) customers. */
const visibleTo = (s, l) => s.role === 'Owner' || (!!s.teamMemberName && (l.crm === s.teamMemberName || isPoolLead(l)));
const HOLD_MS = 15 * 60000, HOLD_RENEW_MS = 10 * 60000, HOLD_COUNT = 3, TURN_WAIT_MS = 2 * 3600000;
const takenMessage = crm => 'Ye customer ab ' + (crm || 'kisi aur CRM') + ' ke paas hai (unhone pehle call kar li ya owner ne badla). Aapki entry save nahi hui.';

// Alag list: jinka aakhri jawab "Interested" ya "Catalogue Sent" hai (band customer nahi) — CRM ko baar baar dhoondna na pade.
const RESP_LIST = { intr: 'Interested', cat: 'Catalogue Sent' };
/** ❄ Cold: CRM ne customer ko abhi ke liye side me rakha (kisi list me nahi aata). Status 'closed' + NextActionType 'Cold'. "Chalu karo" se wapas. */
export const COLD_ACTION = 'Cold';
export const isColdLead = l => l.status === 'closed' && l.nextActionType === COLD_ACTION;
const isBandLead = l => l.status === 'closed' && l.nextActionType !== COLD_ACTION;
const respList = l => l.status === 'closed' ? '' : l.disposition === RESP_LIST.intr ? 'intr' : l.disposition === RESP_LIST.cat ? 'cat' : '';
function summary(s, leads, calls, now) {
  const out = { done: s.role === 'Owner' ? calls.total : (calls.byCrm[s.teamMemberName] || 0), doneCalls: s.role === 'Owner' ? (calls.entries || 0) : ((calls.entriesByCrm || {})[s.teamMemberName] || 0), fresh: 0, due: 0, overdue: 0, upcoming: 0, unscheduled: 0,
    intr: 0, cat: 0, intrDue: 0, catDue: 0, cold: 0, band: 0 };
  leads.forEach(l => {
    if (!visibleTo(s, l)) return; const b = bucket(l, now); if (b) out[b]++;
    const k = respList(l); if (k) { out[k]++; if (b === 'overdue') out[k + 'Due']++; }
    if (isColdLead(l)) out.cold++; else if (isBandLead(l)) out.band++;
  });
  return out;
}

/**
 * Aaj jin customers ko call hui: kitne naye (aaj pehli baar call) aur kitne purane, aur kitno se baat hui.
 * Sirf aaj ke customers ki purani call dekhte hai (index se) — halki query.
 */
async function addNewOldSplit(db, s, calls, now, out) {
  const ids = s.role === 'Owner' ? calls.ids : ((calls.idsByCrm || {})[s.teamMemberName] || []);
  const talk = s.role === 'Owner' ? calls.talkAll : ((calls.talkByCrm || {})[s.teamMemberName] || new Set());
  const start = dayRangeUtc(dayKey(now), dayKey(now))[0], old = new Set();
  for (let i = 0; i < ids.length; i += 90) {
    const part = ids.slice(i, i + 90);
    (await all(db, `SELECT DISTINCT LeadID FROM CallLog WHERE CallDate < ? AND CallDate <> '' AND LeadID IN (${part.map(() => '?').join(',')})`, start, ...part)).forEach(r => old.add(String(r.LeadID)));
  }
  const t = id => talk && talk.has(id);
  out.newCust = ids.filter(id => !old.has(id)).length; out.oldCust = ids.length - out.newCust;
  out.newTalk = ids.filter(id => !old.has(id) && t(id)).length; out.oldTalk = ids.filter(id => old.has(id) && t(id)).length;
  return out;
}
/** held: Map LeadID -> CRM holding it. New customers held by someone else are skipped. */
function nextList(s, leads, now, held) {
  const me = s.teamMemberName;
  if (!me) return [];
  held = held || new Map();
  const list = leads.filter(l => {
    if (l.status === 'closed') return false;
    if (isPoolLead(l)) { const h = held.get(String(l.id)); return !h || h === me; }
    return l.crm === me && !!l.nextFollowupAt && new Date(l.nextFollowupAt) <= now;
  });
  const rank = l => held.get(String(l.id)) === me ? 0 : 1;
  // Naye customer: pehle apni baari wale (ya bina baari / 2 ghante se zyada ruke hue), phir doosron ki baari wale
  const nowMs = now.getTime();
  const turn = l => !l.crm || l.crm === me || (nowMs - (Date.parse(l.createdAt) || nowMs)) > TURN_WAIT_MS ? 0 : 1;
  list.sort((a, b) => {
    const x = a.nextFollowupAt ? 0 : 1, y = b.nextFollowupAt ? 0 : 1;
    return x - y || (x === 0 ? new Date(a.nextFollowupAt) - new Date(b.nextFollowupAt) : rank(a) - rank(b) || turn(a) - turn(b) || b.score - a.score ||
      new Date(a.createdAt || 0) - new Date(b.createdAt || 0) || String(a.id).localeCompare(String(b.id)));
  });
  return list;
}
/**
 * My Calls list: own due follow-ups + up to HOLD_COUNT new customers held for me.
 * Holds are renewed only when needed, so most refreshes cost one small read.
 */
async function myQueue(db, s, leads, now) {
  const me = s.teamMemberName, nowMs = now.getTime();
  if (!me) return [];
  const rows = await all(db, 'SELECT LeadID, CRM, Until, Pin FROM LeadClaims WHERE Until > ?', nowMs);
  const held = new Map(), myUntil = new Map();
  rows.forEach(r => { held.set(String(r.LeadID), r.CRM); if (r.CRM === me && !Number(r.Pin)) myUntil.set(String(r.LeadID), Number(r.Until)); });
  let list = nextList(s, leads, now, held);
  for (let round = 0; round < 3; round++) {
    const want = list.filter(isPoolLead).slice(0, HOLD_COUNT).map(l => String(l.id));
    const fresh = want.every(id => (myUntil.get(id) || 0) > nowMs + HOLD_RENEW_MS) && myUntil.size === want.length;
    if (fresh) break;
    const stmts = [
      stmt(db, 'DELETE FROM LeadClaims WHERE Until <= ?', nowMs),
      stmt(db, "DELETE FROM LeadClaims WHERE CRM=? AND COALESCE(Pin,'')<>'1'" + (want.length ? ' AND LeadID NOT IN (' + want.map(() => '?').join(',') + ')' : ''), me, ...want)
    ];
    want.forEach(id => stmts.push(stmt(db, 'INSERT INTO LeadClaims (LeadID, CRM, Until) VALUES (?,?,?) ON CONFLICT(LeadID) DO UPDATE SET Pin=CASE WHEN LeadClaims.CRM=excluded.CRM THEN LeadClaims.Pin ELSE \'\' END, CRM=excluded.CRM, Until=excluded.Until WHERE LeadClaims.CRM=excluded.CRM OR LeadClaims.Until<=?', id, me, nowMs + HOLD_MS, nowMs)));
    await db.batch(stmts);
    myUntil.clear();
    held.forEach((crm, id) => { if (crm === me) held.delete(id); });
    if (!want.length) break;
    const got = await all(db, 'SELECT LeadID, CRM, Until FROM LeadClaims WHERE LeadID IN (' + want.map(() => '?').join(',') + ')', ...want);
    let lost = false;
    got.forEach(g => { held.set(String(g.LeadID), g.CRM); if (g.CRM === me) myUntil.set(String(g.LeadID), Number(g.Until)); else lost = true; });
    list = nextList(s, leads, now, held);
    if (!lost) break;
  }
  // Only new customers actually held for me are sent (the screen shows them instantly after Save & Next).
  return list.filter(l => !isPoolLead(l) || held.get(String(l.id)) === me);
}
/* ---- Ek naya (bina call) number ek waqt me ek hi CRM ke paas ----
 * CRM list / search se number kholti hai to wo 15 min uske naam "pakda" rehta hai (LeadClaims, Pin=1):
 * doosri CRM ki list me nahi dikhta, aur doosri CRM uski call save nahi kar sakti. Call save hote hi chhoot jaata hai. */
async function heldByOther(db, leadId, me) {
  const r = await first(db, 'SELECT CRM FROM LeadClaims WHERE LeadID=? AND Until>?', leadId, Date.now());
  return r && r.CRM && r.CRM !== me ? String(r.CRM) : '';
}
async function heldByOthers(db, me, now) {
  return new Set((await all(db, 'SELECT LeadID FROM LeadClaims WHERE Until>? AND CRM<>?', now.getTime(), me || '')).map(r => String(r.LeadID)));
}
function heldMessage(crm) { return 'Ye number abhi ' + crm + ' ne khola hua hai — wahi call kar rahi hai. Koi aur number lo.'; }
export async function openLead(env, s, leadId) {
  const db = env.DB; leadId = String(leadId || '');
  if (!leadId) fail('Missing lead.');
  if (s.role !== 'CRM' || !s.teamMemberName) return { ok: true };
  const row = await leadById(db, leadId);
  if (!row) fail('Lead not found.');
  if (!isPoolRow(row)) return { ok: true };            // apna follow-up customer — sirf usi CRM ka, pakadne ki zarurat nahi
  const me = s.teamMemberName, nowMs = Date.now();
  await db.batch([stmt(db, "INSERT INTO LeadClaims (LeadID, CRM, Until, Pin) VALUES (?,?,?,'1') ON CONFLICT(LeadID) DO UPDATE SET CRM=excluded.CRM, Until=excluded.Until, Pin='1' WHERE LeadClaims.CRM=excluded.CRM OR LeadClaims.Until<=?", leadId, me, nowMs + HOLD_MS, nowMs)]);
  const got = await first(db, 'SELECT CRM FROM LeadClaims WHERE LeadID=?', leadId);
  if (got && got.CRM !== me) return { ok: false, heldBy: String(got.CRM), message: heldMessage(got.CRM) };
  return { ok: true };
}
async function legacyPendingCount(db) { return Number(await first(db, "SELECT COUNT(*) AS n FROM LegacyReview WHERE Status='pending'").then(r => r.n)); }
function requireLeadAccess(s, crm, pool) {
  if (s.role === 'Owner' || (s.role === 'CRM' && s.teamMemberName && (crm === s.teamMemberName || pool))) return;
  fail('Not authorized to access this lead.');
}

export async function getBootstrapData(env, s) {
  const b = { username: s.username, role: s.role, displayName: s.displayName, teamMemberName: s.teamMemberName || '', team: await activeTeam(env.DB), apiVersion: 4, queueDetailsVersion: 1 };
  if (s.role === 'Owner') b.legacyPending = await legacyPendingCount(env.DB);
  return b;
}
export async function getMyQueueSummary(env, s) {
  const r = new Run(env), now = new Date();
  const c = callsToday(await r.todayCallRows(now), await r.userRows(), now);
  const [sm, target] = await Promise.all([addNewOldSplit(env.DB, s, c, now, summary(s, await r.leads(), c, now)), getMyTarget(env.DB, s)]);
  sm.target = target;
  return sm;
}
export async function getNextLead(env, s) {
  if (!s.teamMemberName) fail('This login is not linked to a CRM team member. Use the Owner Dashboard.');
  return (await myQueue(env.DB, s, await new Run(env).leads(), new Date()))[0] || null;
}
let lastRebalance = 0;
export async function getMyCallsData(env, s) {
  const started = Date.now(), r = new Run(env), now = new Date();
  if (started - lastRebalance > 10 * 60000) { lastRebalance = started; try { await rebalanceAutoPool(env.DB, now); } catch (e) { console.error('rebalance', e && e.stack || e); } }
  const [leads, logs, users] = await Promise.all([r.leads(), r.todayCallRows(now), r.userRows()]);
  const list = await myQueue(env.DB, s, leads, now);
  const c = callsToday(logs, users, now);
  const [sm, target] = await Promise.all([addNewOldSplit(env.DB, s, c, now, summary(s, leads, c, now)), getMyTarget(env.DB, s)]);
  sm.target = target; // roz ka call target (owner Team tab se rakhta hai) — 1 chhoti row
  return { summary: sm, lead: list[0] || null, queue: list.slice(0, 8), serverMs: Date.now() - started };
}

async function ownerDashboard(env, s, searchQuery, allRows, r = new Run(env)) {
  requireOwner(s);
  const q = text(searchQuery, 'Search', 200).toLowerCase(), now = new Date();
  const [team, leads, logs, users, legacyPending] = await Promise.all([r.team(), r.leads(), r.todayCallRows(now), r.userRows(), legacyPendingCount(env.DB)]);
  const calls = callsToday(logs, users, now), perf = Object.create(null), queue = [];
  const kpis = { freshPending: 0, callbacksDue: 0, interested: 0, callsDoneToday: calls.total, upcoming: 0, unscheduled: 0, overdue: 0 };
  team.forEach(t => perf[t] = { fresh: 0, due: 0, overdue: 0, done: calls.byCrm[t] || 0 });
  leads.forEach(l => {
    const b = bucket(l, now);
    if (b === 'fresh') kpis.freshPending++; if (b === 'due') kpis.callbacksDue++; if (b === 'upcoming') kpis.upcoming++;
    if (b === 'unscheduled') kpis.unscheduled++; if (b === 'overdue') kpis.overdue++; if (l.status === 'interested') kpis.interested++;
    if (perf[l.crm] && ['fresh', 'due', 'overdue'].includes(b)) perf[l.crm][b]++;
    if (!q || String(l.name).toLowerCase().includes(q) || String(l.mobile).includes(q) || String(l.crm).toLowerCase().includes(q)) queue.push(l);
  });
  queue.sort((a, b) => b.score - a.score);
  return { kpis, perf, team, legacyPending, queue: allRows ? queue : queue.slice(0, 300), totalMatches: queue.length, hasMore: !allRows && queue.length > 300 };
}
export const getOwnerDashboard = (env, s, q) => ownerDashboard(env, s, q, false);

async function leadById(db, id) { return first(db, 'SELECT * FROM Leads WHERE ID=?', String(id)); }
async function leadByMobile(db, m) { return first(db, 'SELECT * FROM Leads WHERE Mobile=?', String(m)); }

export async function checkDuplicateMobile(env, s, mobile) {
  const m = normalizeMobile(mobile);
  if (!isValidMobile(m)) return { found: false };
  const row = await leadByMobile(env.DB, m);
  if (!row) return { found: false };
  const l = leadObj(row);
  if (!visibleTo(s, l)) return { found: true, canAccess: false, name: 'Existing customer', disposition: 'Already assigned to another CRM' };
  return { found: true, canAccess: true, id: l.id, name: l.name, disposition: l.disposition, lead: l };
}
export async function getCustomerProfile(env, s, leadId) {
  const row = await leadById(env.DB, leadId);
  if (!row) fail('Lead not found.');
  const lead = leadObj(row);
  requireLeadAccess(s, lead.crm, isPoolLead(lead));
  const logs = await all(env.DB, 'SELECT * FROM CallLog WHERE LeadID=? ORDER BY rowid', lead.id);
  const history = logs.map(g => ({ time: new Date(g.CallDate || g.CreatedAt).getTime(), date: fmtDate(g.CallDate), event: String(g.Response || '') + (g.Note ? ' — ' + g.Note : '') }))
    .sort((a, b) => a.time - b.time).map(h => [h.date, h.event]);
  return { lead, history, canEdit: true, canReassign: s.role === 'Owner' };
}
export async function searchCustomers(env, s, query) {
  const q = text(query, 'Search', 200).toLowerCase();
  if (!q) return { leads: [], legacy: [], hasMore: false };
  const r = new Run(env);
  const matched = (await r.leads()).filter(l => visibleTo(s, l) && (String(l.name).toLowerCase().includes(q) || String(l.mobile).includes(q)));
  const legacy = [];
  if (s.role === 'Owner') {
    (await all(env.DB, "SELECT ID, Name, Mobile, RowsFound FROM LegacyReview WHERE Status='pending' ORDER BY rowid")).forEach(g => {
      if (String(g.Name).toLowerCase().includes(q) || String(g.Mobile).includes(q)) legacy.push({ id: g.ID, name: g.Name, mobile: g.Mobile, rows: g.RowsFound });
    });
  }
  return { leads: matched.slice(0, 50), legacy: legacy.slice(0, 50), hasMore: matched.length > 50 || legacy.length > 50 };
}
/**
 * Poora search (button / Enter se): naam, mobile, shehar, product, source aur NOTE — customer ka note, har call ka note
 * aur visit ka note. Kai shabd likho ("COD jaipur") to sab shabd hone chahiye. Sirf button dabane pe chalta hai
 * (har akshar pe nahi), taaki Cloudflare pe call / visit notes baar baar na padhe.
 */
export async function searchEverywhere(env, s, query) {
  const raw = text(query, 'Search', 200).toLowerCase();
  const words = [...new Set(raw.split(/\s+/).filter(Boolean))];
  if (!words.length || raw.replace(/\s+/g, '').length < 2) fail('Kam se kam 2 akshar likho.');
  const db = env.DB, r = new Run(env);
  const key = [...words].sort((a, b) => b.length - a.length)[0];
  const like = '%' + key.replace(/[\\%_]/g, m => '\\' + m) + '%';
  const [leads, callRows, visitRows] = await Promise.all([
    r.leads(),
    all(db, "SELECT LeadID, Note, CallDate, Response, CRM FROM CallLog WHERE Note LIKE ? ESCAPE '\\' ORDER BY CallDate DESC", like),
    all(db, "SELECT LeadID, Note, PlannedDate, Status FROM Visits WHERE Note LIKE ? ESCAPE '\\'", like)
  ]);
  const notes = new Map();
  const addNote = (id, where, when, note) => { id = String(id); if (!notes.has(id)) notes.set(id, []); notes.get(id).push({ where, when, note: String(note || '').slice(0, 400) }); };
  callRows.forEach(c => addNote(c.LeadID, 'Call note', c.CallDate ? fmtDateTime(new Date(c.CallDate)) : '', c.Note));
  visitRows.forEach(v => addNote(v.LeadID, 'Visit note', v.PlannedDate || '', v.Note));
  const has = (txt, w) => String(txt || '').toLowerCase().includes(w);
  const out = [];
  leads.forEach(l => {
    if (!visibleTo(s, l)) return;
    const extra = notes.get(String(l.id)) || [];
    const fields = [l.name, l.mobile, l.city, l.state, l.product, l.source, l.note, ...extra.map(x => x.note)].join(' \n ').toLowerCase();
    if (!words.every(w => fields.includes(w))) return;
    const found = [];
    if (words.some(w => has(l.name, w) || has(l.mobile, w))) found.push('Naam / mobile');
    if (words.some(w => has(l.city, w) || has(l.state, w))) found.push('Shehar');
    if (words.some(w => has(l.product, w))) found.push('Product');
    if (words.some(w => has(l.note, w))) found.push('Customer note');
    const hit = extra.filter(x => words.some(w => has(x.note, w)));
    if (hit.length) found.push(hit.length + ' call / visit note');
    out.push({ id: l.id, name: l.name, mobile: l.mobile, city: l.city, state: l.state, product: l.product, source: l.source, crm: l.crm, disposition: l.disposition,
      status: l.status, lastCallDisplay: l.lastCallDisplay, nextFollowupDisplay: l.nextFollowupDisplay, note: String(l.note || '').slice(0, 400), found: found.join(', '),
      notes: hit.slice(0, 3), _t: Date.parse(l.lastCallAt) || Date.parse(l.createdAt) || 0 });
  });
  out.sort((a, b) => b._t - a._t);
  out.forEach(x => delete x._t);
  const LIMIT = 2000;
  return { query: raw, words, total: out.length, items: out.slice(0, LIMIT), more: out.length > LIMIT, canDownload: true, asOfDisplay: fmtDateTime(new Date()) }; // download sabko — CRM ko sirf apne (aur pool ke) customer hi milte hai
}
export async function resetCaches(env, s) { requireOwner(s); return 'Caches cleared'; }

export async function getMyQueueDetails(env, s, bucketName, offset, limit) {
  const labels = { done: 'Customers called today', fresh: 'First call pending', due: 'Later today', overdue: 'Overdue / due now', upcoming: 'After today', unscheduled: 'Follow-up missing',
    intr: 'Interested customers', cat: 'Catalogue bheja', cold: 'Cold me rakhe customer', band: 'Band kiye customer (No Requirement)' };
  if (typeof bucketName !== 'string' || !Object.prototype.hasOwnProperty.call(labels, bucketName)) fail('Select a valid queue card.');
  offset = offset == null ? 0 : Number(offset); limit = limit == null ? 25 : Number(limit);
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) fail('Invalid page. Refresh the list and retry.');
  const r = new Run(env), now = new Date(), leads = await r.leads();
  let items;
  if (bucketName === 'done') {
    const called = callsToday(await r.todayCallRows(now), await r.userRows(), now);
    const ids = s.role === 'Owner' ? called.ids : (called.idsByCrm[s.teamMemberName] || []);
    const byId = new Map(leads.map(l => [String(l.id), l]));
    items = ids.map(id => {
      const lead = byId.get(String(id));
      if (!lead || (s.role !== 'Owner' && lead.crm !== s.teamMemberName)) {
        return { id: '', canAccess: false, name: 'Customer details unavailable', mobile: '', city: '', product: '', disposition: "Included in today's call count",
          accessMessage: 'This customer is no longer assigned to you or the record is unavailable. Contact the owner.',
          lastCallAt: '', lastCallDisplay: '—', nextFollowupAt: '', nextFollowupDisplay: '—', note: '' };
      }
      return Object.assign({}, lead, { canAccess: true });
    });
  } else if (bucketName === 'cold' || bucketName === 'band') {
    items = leads.filter(l => (bucketName === 'cold' ? isColdLead(l) : isBandLead(l)) && (s.role === 'Owner' || l.crm === s.teamMemberName)).map(l => Object.assign({}, l, { canAccess: true }));
  } else if (bucketName === 'intr' || bucketName === 'cat') {
    items = leads.filter(l => visibleTo(s, l) && respList(l) === bucketName).map(l => Object.assign({}, l, { canAccess: true }));
  } else {
    items = leads.filter(l => visibleTo(s, l) && bucket(l, now) === bucketName).map(l => Object.assign({}, l, { canAccess: true }));
    if (bucketName === 'fresh' && s.role === 'CRM') { const other = await heldByOthers(env.DB, s.teamMemberName, now); items = items.filter(l => !other.has(String(l.id))); }
  }
  items.sort((a, b) => {
    if (a.canAccess !== b.canAccess) return a.canAccess ? -1 : 1;
    let d = 0;
    // Overdue: sabse nayi date upar, sabse purani neeche. Baaki: jo pehle aana hai wo upar.
    // Interested / Catalogue: jiska follow-up sabse pehle (late wale sabse upar), bina date wale neeche
    if (bucketName === 'intr' || bucketName === 'cat') d = (Date.parse(a.nextFollowupAt) || 8.64e15) - (Date.parse(b.nextFollowupAt) || 8.64e15);
    else if (bucketName === 'overdue') d = new Date(b.nextFollowupAt).getTime() - new Date(a.nextFollowupAt).getTime();
    else if (['due', 'upcoming'].includes(bucketName)) d = new Date(a.nextFollowupAt).getTime() - new Date(b.nextFollowupAt).getTime();
    else if (bucketName === 'done') d = (Date.parse(b.lastCallAt) || 0) - (Date.parse(a.lastCallAt) || 0);
    else if (bucketName === 'cold' || bucketName === 'band') d = (Date.parse(b.lastCallAt) || 0) - (Date.parse(a.lastCallAt) || 0);
    else d = (Number(b.score) || 0) - (Number(a.score) || 0);
    return d || String(a.id).localeCompare(String(b.id));
  });
  const total = items.length, pageOffset = total ? Math.min(offset, Math.floor((total - 1) / limit) * limit) : 0;
  return { bucket: bucketName, title: labels[bucketName], total, offset: pageOffset, limit, items: items.slice(pageOffset, pageOffset + limit), hasMore: pageOffset + limit < total,
    restrictedCount: items.filter(i => !i.canAccess).length, asOf: now.toISOString(), asOfDisplay: fmtDateTime(now) };
}

/* ---------------- Call report (owner) ---------------- */

async function ownerCallReport(env, s, fromDate, toDate, offset, limit, exportAll, r = new Run(env)) {
  requireOwner(s);
  const started = Date.now();
  const from = reportDate(fromDate, 'From date'), to = reportDate(toDate, 'To date');
  const days = Math.round((to - from) / 86400000) + 1;
  if (days < 1) fail('From date must be on or before To date.');
  if (days > 366) fail('Select a range of up to 366 days.');
  offset = offset == null ? 0 : Number(offset); limit = limit == null ? 50 : Number(limit);
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) fail('Invalid report page.');
  // Only calls in the chosen dates are read; rows with a broken date are counted separately.
  const [a, b] = dayRangeUtc(fromDate, toDate);
  const [logs, users, bad] = await Promise.all([
    all(env.DB, 'SELECT * FROM CallLog WHERE CallDate >= ? AND CallDate < ? ORDER BY rowid', a, b),
    r.userRows(),
    first(env.DB, "SELECT COUNT(*) AS n FROM CallLog WHERE CallDate='' OR CallDate IS NULL OR CallDate NOT LIKE '____-__-__T__:__:__%'")
  ]);
  const matches = [], seenIds = new Set(), byDay = new Map(), byCrm = new Map();
  let invalidDateRecords = Number(bad && bad.n) || 0, duplicateIdRecords = 0, missingLeadRecords = 0, userTeams = null;
  const newBucket = () => ({ records: 0, customers: new Set(), notPicked: 0, otherResponses: 0, responses: Object.create(null) });
  for (let i = 0; i < days; i++) byDay.set(new Date(from.getTime() + i * 86400000).toISOString().slice(0, 10), newBucket());
  const attributed = g => {
    if (g.CRM) return String(g.CRM);
    if (!userTeams) { userTeams = Object.create(null); users.forEach(u => userTeams[String(u.Username || '').trim()] = String(u.TeamMemberName || '')); }
    return userTeams[String(g.CreatedBy || '').trim()] || 'Unassigned / unknown';
  };
  const add = (b, leadId, response) => {
    b.records++; if (leadId) b.customers.add(leadId);
    if (response === 'Not Picked') b.notPicked++; else b.otherResponses++;
    const label = response || 'No response recorded'; b.responses[label] = (b.responses[label] || 0) + 1;
  };
  const totals = newBucket();
  logs.forEach((g, i) => {
    if (!Object.values(g).some(v => v !== '' && v != null)) return;
    const d = g.CallDate ? new Date(g.CallDate) : null;
    if (!d || isNaN(d.getTime())) { invalidDateRecords++; return; }
    const day = dayKey(d);
    if (day < fromDate || day > toDate) return;
    const id = String(g.ID || '');
    if (id && seenIds.has(id)) { duplicateIdRecords++; return; }
    if (id) seenIds.add(id);
    const leadId = String(g.LeadID || ''), crm = attributed(g), response = String(g.Response || '');
    if (!leadId) missingLeadRecords++;
    if (!byCrm.has(crm)) byCrm.set(crm, newBucket());
    add(totals, leadId, response); add(byDay.get(day), leadId, response); add(byCrm.get(crm), leadId, response);
    matches.push({ id, leadId, crm, response, callAt: d.toISOString(), time: d.getTime(), row: i + 2, nextActionType: String(g.NextActionType || ''), nextFollowupAt: g.NextFollowupAt, note: String(g.Note || ''), createdBy: String(g.CreatedBy || '') });
  });
  const key = x => String(x.response || '').trim().toLowerCase();
  matches.sort((a, b) => { const ar = key(a), br = key(b); return (ar === br ? 0 : !ar ? 1 : !br ? -1 : ar < br ? -1 : 1) || b.time - a.time || b.row - a.row; });
  if (exportAll) { offset = 0; limit = Math.max(1, matches.length); }
  const total = matches.length, pageOffset = total ? Math.min(offset, Math.floor((total - 1) / limit) * limit) : 0;
  const page = matches.slice(pageOffset, pageOffset + limit), wanted = new Set(page.map(x => x.leadId)), info = new Map();
  if (page.length) (await r.leadRows()).forEach(l => { if (wanted.has(String(l.ID))) info.set(String(l.ID), { name: String(l.Name || ''), mobile: String(l.Mobile || '') }); });
  const compact = b => ({ records: b.records, uniqueCustomers: b.customers.size, notPicked: b.notPicked, otherResponses: b.otherResponses, responses: b.responses });
  return {
    fromDate, toDate, timeZone: 'Asia/Kolkata', asOf: new Date().toISOString(),
    totals: compact(totals),
    byDay: Array.from(byDay, ([date, b]) => Object.assign({ date }, compact(b))),
    byCrm: Array.from(byCrm, ([crm, b]) => Object.assign({ crm }, compact(b))).sort((a, b) => b.records - a.records || a.crm.localeCompare(b.crm)),
    items: page.map(x => {
      const lead = info.get(x.leadId), nf = x.nextFollowupAt ? new Date(x.nextFollowupAt) : null;
      return { id: x.id, leadId: lead ? x.leadId : '', canAccess: !!lead, name: lead ? (lead.name || 'Name not available') : 'Customer unavailable', mobile: lead ? lead.mobile : '',
        crm: x.crm, response: x.response, callAt: x.callAt, callDisplay: fmtDateTime(x.callAt), nextActionType: x.nextActionType,
        nextFollowupDisplay: nf && !isNaN(nf.getTime()) ? fmtDateTime(nf) : '—', note: x.note, createdBy: x.createdBy };
    }),
    total, offset: pageOffset, limit, hasMore: pageOffset + limit < total,
    warnings: { invalidDateRecordsAllTime: invalidDateRecords, duplicateIdsSkippedInRange: duplicateIdRecords, missingLeadIdsInRange: missingLeadRecords },
    serverMs: Date.now() - started
  };
}
export const getOwnerCallReport = (env, s, f, t, o, l) => ownerCallReport(env, s, f, t, o, l, false);

/* ---------------- Visits ---------------- */

const visitDay = v => { const s = String(v || ''); return /^\d{4}-\d{2}-\d{2}/.test(s) && s.length === 10 ? s : (s ? (isNaN(new Date(s)) ? s : dayKey(s)) : ''); };

async function visitDashboard(env, s, fromDate, toDate, r = new Run(env)) {
  reportDate(fromDate, 'From date'); reportDate(toDate, 'To date');
  if (fromDate > toDate) fail('Check visit date range.');
  const leads = {}; (await r.leads()).forEach(l => leads[l.id] = l);
  const today = dayKey(new Date()), items = [];
  (await r.visitRows()).forEach(g => {
    const lead = leads[g.LeadID];
    if (!lead || (s.role !== 'Owner' && lead.crm !== s.teamMemberName)) return;
    const date = visitDay(g.PlannedDate), actual = iso(g.ActualAt, 'Actual visit');
    items.push({ id: g.ID, leadId: lead.id, name: lead.name, mobile: lead.mobile, crm: lead.crm, lastCall: lead.lastCallAt ? fmtDateTime(lead.lastCallAt) : '', date, status: g.Status, actual,
      actualDisplay: actual ? fmtDateTime(actual) : '—', convertedDisplay: g.Status === 'Converted' ? fmtDateTime(g.UpdatedAt) : '—', convertedAt: g.Status === 'Converted' ? (toIso(g.UpdatedAt) || '') : '', note: g.Note, version: Number(g.Version) });
  });
  // Earlier "Visit Scheduled" responses without a visit record appear once per customer.
  const represented = new Set(items.map(v => String(v.leadId))), candidates = new Set();
  Object.values(leads).forEach(l => { if (String(l.disposition || '').trim().toLowerCase() === 'visit scheduled') candidates.add(String(l.id)); });
  (await r.visitCallRows()).forEach(g => candidates.add(String(g.LeadID || '')));
  candidates.forEach(id => {
    const lead = leads[id];
    if (!lead || represented.has(id) || (s.role !== 'Owner' && lead.crm !== s.teamMemberName)) return;
    represented.add(id);
    items.push({ id: 'legacy-visit:' + id, leadId: lead.id, name: lead.name, mobile: lead.mobile, crm: lead.crm, lastCall: lead.lastCallAt ? fmtDateTime(lead.lastCallAt) : '', date: '', status: 'Planned', actual: '', actualDisplay: '—', convertedDisplay: '—',
      note: 'Earlier Visit Scheduled response — confirm visit date or update outcome.', version: 0, legacy: true });
  });
  const pending = v => ['Planned', 'Rescheduled'].includes(v.status), scheduled = items.filter(v => v.date === today && v.status !== 'Cancelled');
  // Date nikal gayi to kyun: visit date ke baad kitni call hui, kitni baar phone nahi uthaya, aakhri call me kya hua.
  const late = items.filter(v => pending(v) && v.date && v.date < today);
  if (late.length) {
    const ids = [...new Set(late.map(v => String(v.leadId)))], from = dayRangeUtc(late.reduce((m, v) => v.date < m ? v.date : m, today), today)[0], calls = [];
    for (let i = 0; i < ids.length; i += 90) {
      const part = ids.slice(i, i + 90);
      calls.push(...await all(r.db, `SELECT LeadID, CallDate, Response, Note FROM CallLog WHERE CallDate >= ? AND LeadID IN (${part.map(() => '?').join(',')})`, from, ...part));
    }
    const byLead = new Map();
    calls.forEach(c => { const k = String(c.LeadID), at = toIso(c.CallDate); if (!at) return; if (!byLead.has(k)) byLead.set(k, []); byLead.get(k).push({ at, resp: String(c.Response || ''), note: String(c.Note || '') }); });
    late.forEach(v => {
      const start = dayRangeUtc(v.date, v.date)[0], list = (byLead.get(String(v.leadId)) || []).filter(c => c.at >= start).sort((a, b) => a.at.localeCompare(b.at));
      const lastC = list[list.length - 1];
      v.after = { n: list.length, notPicked: list.filter(c => c.resp.trim().toLowerCase() === 'not picked').length,
        last: lastC ? { at: fmtDateTime(lastC.at), resp: lastC.resp, note: lastC.note } : null,
        days: Math.max(0, Math.round((Date.parse(today + 'T00:00:00Z') - Date.parse(v.date + 'T00:00:00Z')) / 86400000)) };
    });
  }
  const counts = { scheduled: scheduled.length, arrived: scheduled.filter(v => ['Done', 'Converted'].includes(v.status)).length, remaining: scheduled.filter(pending).length,
    doneToday: items.filter(v => v.actual && dayKey(v.actual) === today).length, overdue: items.filter(v => pending(v) && !!v.date && v.date < today).length };
  return { today, counts, items: items.sort((a, b) => a.date.localeCompare(b.date)), fromDate, toDate };
}
export const getVisitDashboard = (env, s, f, t) => visitDashboard(env, s, f, t);

export async function getCrmScreenData(env, s, screen, fromDate, toDate) {
  const started = Date.now(), r = new Run(env), today = dayKey(new Date());
  if (screen === 'owner') requireOwner(s); else if (screen !== 'calls') fail('Unknown dashboard.');
  const capture = async fn => { try { return await fn(); } catch (e) { return { loadError: String(e.message || e) }; } };
  let result;
  if (screen === 'owner') result = { report: await capture(() => ownerCallReport(env, s, fromDate, toDate, 0, 50, false, r)) };
  else result = { calls: await capture(async () => { const now = new Date(), leads = await r.leads(); const c = callsToday(await r.todayCallRows(now), await r.userRows(), now); return { summary: await addNewOldSplit(env.DB, s, c, now, summary(s, leads, c, now)), lead: nextList(s, leads, now)[0] || null }; }) };
  result.visits = await capture(() => visitDashboard(env, s, today, today, r));
  result.serverMs = Date.now() - started;
  return result;
}
export async function getDashboardExcelData(env, s, fromDate, toDate, visitFrom, visitTo) {
  requireOwner(s);
  const r = new Run(env);
  const calls = await ownerCallReport(env, s, fromDate, toDate, 0, 50, true, r);
  const visits = await visitDashboard(env, s, visitFrom, visitTo, r);
  const dashboard = await ownerDashboard(env, s, '', true, r);
  const mis = await dailyMis(env, s, fromDate, toDate, r);
  return { generatedAt: fmtDateTime(new Date()), calls, visits, dashboard, mis };
}

/* ---------------- Owner: Daily MIS (Excel + PDF) ---------------- */

/**
 * Daily MIS — WhatsApp wale format jaisa hisaab, Total + har CRM alag.
 * Sirf owner ke button dabane pe chalta hai (background mein kabhi nahi).
 * Padhta hai: chuni hui dates ki call lines + customers + converted visits (ek-ek baar).
 *
 * Call wale number (chuni hui dates mein, har customer ek baar gina):
 *   Called     = jinko call hui · RNR = jinki saari call "Not Picked" · Connected = Called - RNR
 *   Hot / Warm / Cold = aakhri uthayi hui call ka response:
 *     Hot = Visit Scheduled · Warm = Interested / Catalogue Sent / Price Poocha · Cold = Call Later
 *   Quote Shared = "Price Poocha" · Catalogue shared = "Catalogue Sent"
 *   Interested for Future = baat hui, customer band nahi, agla follow-up aaj ke baad
 *   Not Interested = aakhri response "No Requirement"
 * New Leads = in dates mein bane customer · Orders Confirmed = visit "Converted — maal liya"
 * Follow-up Today / Pending = abhi ka haal (aaj ki date wale / aaj se pehle ke, band customer chhod ke)
 */
const MIS_WARM = ['Interested', 'Catalogue Sent', 'Price Poocha'];
const misBlank = () => ({ newLeads: 0, called: 0, connected: 0, rnr: 0, hot: 0, warm: 0, cold: 0, quote: 0, orders: 0, catalogue: 0,
  followToday: 0, followPending: 0, future: 0, notInterested: 0 });
const nwBlank = () => ({ called: 0, connected: 0, rnr: 0, interested: 0 });

/**
 * Ek hi jagah ka hisaab — Daily MIS, Owner Dashboard ke number aur click pe khulne wali list
 * teeno isi se bante hain, taaki kabhi alag-alag number na dikhein. Sirf PADHTA hai.
 * Padhta hai: chuni hui dates ki call lines, customers (pehle se cache), converted visits,
 * aur (withHistory par) sirf in dates ke customers ki pehle ki ek-ek call — naya/purana jaanne ke liye.
 */
async function misCore(env, s, fromDate, toDate, r, withHistory) {
  requireOwner(s);
  reportDate(fromDate, 'From date'); reportDate(toDate, 'To date');
  if (fromDate > toDate) fail('From date, To date se pehle ki honi chahiye.');
  const [a, b] = dayRangeUtc(fromDate, toDate);
  const [logs, users, leadRows, converted, team] = await Promise.all([
    all(env.DB, 'SELECT LeadID, CallDate, Response, CRM, CreatedBy FROM CallLog WHERE CallDate >= ? AND CallDate < ? ORDER BY rowid', a, b),
    r.userRows(), r.leadRows(),
    all(env.DB, "SELECT LeadID, CRM, UpdatedAt FROM Visits WHERE Status='Converted'"),
    r.team()
  ]);
  const now = new Date(), nowMs = now.getTime(), today = dayKey(now);
  const blocks = new Map([['Total', misBlank()]]);
  team.forEach(t => blocks.set(t, misBlank()));
  const blockOf = crm => { crm = String(crm || '').trim() || 'CRM khaali'; if (!blocks.has(crm)) blocks.set(crm, misBlank()); return blocks.get(crm); };
  const both = (crm, fn) => { fn(blocks.get('Total')); fn(blockOf(crm)); };

  // Customers: naye (in dates) + follow-up ka abhi ka haal (band customer chhod ke)
  //   Follow-up Pending = time nikal gaya (ab se pehle) · Follow-up Today = aaj, time abhi baaki
  const leadById = new Map();
  leadRows.forEach(l => {
    if (!l.ID) return;
    leadById.set(String(l.ID), l);
    const created = toIso(l.CreatedAt), closed = String(l.Status || '') === 'closed', next = toIso(l.NextFollowupAt);
    if (created) { const d = dayKey(created); if (d >= fromDate && d <= toDate) both(l.CRM, m => m.newLeads++); }
    if (!closed && next) { const t = Date.parse(next); if (t <= nowMs) both(l.CRM, m => m.followPending++); else if (dayKey(next) === today) both(l.CRM, m => m.followToday++); }
  });

  // Calls: har (CRM, customer) ki saari call is range mein → ek customer ek baar
  let userTeams = null;
  const crmOf = g => {
    if (g.CRM) return String(g.CRM).trim();
    if (!userTeams) { userTeams = Object.create(null); users.forEach(u => userTeams[String(u.Username || '').trim()] = String(u.TeamMemberName || '')); }
    return userTeams[String(g.CreatedBy || '').trim()] || '';
  };
  const per = new Map();   // key 'Total|lead' / 'crm|lead'
  const entries = new Map([['Total', 0]]);
  const note = (key, crm, response, at) => {
    let x = per.get(key);
    if (!x) per.set(key, x = { crm, picked: false, last: '', lastAt: -1, lastCall: -1, price: false, catalogue: false, lead: key.slice(key.indexOf('|') + 1) });
    if (at > x.lastCall) x.lastCall = at;
    if (response === 'Price Poocha') x.price = true;
    if (response === 'Catalogue Sent') x.catalogue = true;
    if (response && response !== 'Not Picked') { x.picked = true; if (at >= x.lastAt) { x.lastAt = at; x.last = response; } }
  };
  logs.forEach(g => {
    const lead = String(g.LeadID || ''), at = Date.parse(g.CallDate);
    if (!lead || isNaN(at)) return;
    const day = dayKey(at);
    if (day < fromDate || day > toDate) return;
    const crm = crmOf(g) || 'CRM khaali', response = String(g.Response || '').trim();
    note('\u0000Total|' + lead, 'Total', response, at);
    note(crm + '|' + lead, crm, response, at);
    entries.set('Total', entries.get('Total') + 1); entries.set(crm, (entries.get(crm) || 0) + 1);
  });
  const isFuture = x => { const l = leadById.get(x.lead), next = l && toIso(l.NextFollowupAt); return !!(x.picked && l && String(l.Status || '') !== 'closed' && x.last !== 'No Requirement' && next && dayKey(next) > today); };
  per.forEach(x => {
    const m = x.crm === 'Total' ? blocks.get('Total') : blockOf(x.crm);
    m.called++;
    if (!x.picked) { m.rnr++; return; }
    m.connected++;
    if (x.last === 'Visit Scheduled' || VISIT_RESULT.includes(x.last)) m.hot++;
    else if (MIS_WARM.includes(x.last)) m.warm++;
    else if (x.last === 'Call Later') m.cold++;
    if (x.last === 'No Requirement') m.notInterested++;
    if (x.price) m.quote++;
    if (x.catalogue) m.catalogue++;
    if (isFuture(x)) m.future++;
  });

  // Orders: visit "Converted" (maal liya) in dates mein
  converted.forEach(v => {
    const at = toIso(v.UpdatedAt);
    if (!at) return;
    const d = dayKey(at);
    if (d >= fromDate && d <= toDate) both(v.CRM, m => m.orders++);
  });

  // Naya ya purana: jis customer ki in dates se PEHLE koi call nahi, wo naya.
  // Sirf in dates ke customers ki pehle ki calls dekhte hain (index se, chhote tukdon mein).
  const total = [...per.values()].filter(x => x.crm === 'Total');
  let oldIds = null;
  if (withHistory) {
    oldIds = new Set();
    const ids = total.map(x => x.lead);
    for (let i = 0; i < ids.length; i += 80) {
      const part = ids.slice(i, i + 80);
      const rows = await all(env.DB, 'SELECT DISTINCT LeadID FROM CallLog WHERE CallDate < ? AND LeadID IN (' + part.map(() => '?').join(',') + ')', a, ...part);
      rows.forEach(r2 => oldIds.add(String(r2.LeadID)));
    }
  }
  return { fromDate, toDate, now, today, blocks, team, per, total, entries, leadById, oldIds, isFuture, converted };
}

function misBlocks(c) {
  const active = new Set(c.team);
  return [...c.blocks].filter(([name, m]) => name === 'Total' || active.has(name) || Object.values(m).some(n => n > 0))
    .map(([name, m]) => ({ name, ...m }));
}

/**
 * Daily MIS — WhatsApp wale format jaisa hisaab, Total + har CRM alag (Excel / PDF).
 *   Called = jinko call hui · RNR = jinki saari call "Not Picked" · Connected = Called - RNR
 *   Hot = Visit Scheduled · Warm = Interested / Catalogue Sent / Price Poocha · Cold = Call Later
 *   Quote Shared = "Price Poocha" · Catalogue shared = "Catalogue Sent" · Not Interested = "No Requirement"
 *   Interested for Future = baat hui, customer band nahi, agla follow-up aaj ke baad
 *   New Leads = in dates mein bane customer · Orders Confirmed = visit "Converted — maal liya"
 *   Follow-up Pending = time nikal gaya · Follow-up Today = aaj, time abhi baaki (abhi ka haal)
 */
async function dailyMis(env, s, fromDate, toDate, r = new Run(env)) {
  const c = await misCore(env, s, fromDate, toDate, r, false);
  return { fromDate, toDate, asOf: c.now.toISOString(), asOfDisplay: fmtDateTime(c.now), blocks: misBlocks(c) };
}
export const getDailyMis = (env, s, f, t) => dailyMis(env, s, f, t);

/** Owner Dashboard (naya) — MIS + naya/purana + CRM-wise calls. Baaki number getOwnerSummary / visits se. */
export async function getOwnerHome(env, s, fromDate, toDate) {
  const r = new Run(env);
  const c = await misCore(env, s, fromDate, toDate, r, true);
  const nw = { naye: nwBlank(), purane: nwBlank() };
  c.total.forEach(x => {
    const m = c.oldIds.has(x.lead) ? nw.purane : nw.naye;
    m.called++;
    if (x.picked) { m.connected++; if (MIS_WARM.includes(x.last) || x.last === 'Visit Scheduled' || VISIT_RESULT.includes(x.last)) m.interested++; } else m.rnr++;
  });
  const crmCalls = misBlocks(c).filter(b => b.name !== 'Total').map(b => ({ crm: b.name, entries: c.entries.get(b.name) || 0, called: b.called, connected: b.connected, rnr: b.rnr }));
  return { fromDate, toDate, asOfDisplay: fmtDateTime(c.now), entries: c.entries.get('Total') || 0, mis: misBlocks(c), newOld: nw, crmCalls };
}

/**
 * Dashboard pe kisi number pe dabane se: wahi customers jinse wo number bana.
 * key: called · connected · rnr · hot · warm · cold · quote · catalogue · future · notint · naye · purane · crm (arg = CRM naam)
 *      status (arg = interested/callback/visit/closed) · late (arg = CRM ya khaali) · aage · followToday · newLeads
 */
const LIST_KEYS = ['called', 'connected', 'rnr', 'hot', 'warm', 'cold', 'quote', 'catalogue', 'future', 'notint', 'naye', 'purane', 'crm', 'orders', 'status', 'late', 'aage', 'followToday', 'newLeads', 'noDate', 'all'];
const CALL_KEYS = ['called', 'connected', 'rnr', 'hot', 'warm', 'cold', 'quote', 'catalogue', 'future', 'notint', 'naye', 'purane', 'crm'];
function listFrom(c, key, arg) {
  if (!LIST_KEYS.includes(key)) fail('Ye list nahi mili.');
  const nowMs = c.now.getTime();
  const flagOf = (l, resp) => {
    const name = String(l.Name || '').trim(), noteText = String(l.Note || '');
    if (!name || /^(unknown|na|n\/a|\.+|-+)$/i.test(name) || name.replace(/[^a-z]/gi, '').length < 3) return 'Naam sahi nahi — "Edit lead details" se bharo';
    if (resp === 'No Requirement' && /(nahi\s*uth|not\s*pick|uthaya\s*nahi|phone\s*nahi|pick\s*nahi)/i.test(noteText)) return '"Mana kiya" daala par note me phone nahi uthaya likha hai — ye RNR hai?';
    return '';
  };
  const row = (l, resp, at) => ({
    id: String(l.ID), name: l.Name || '', mobile: l.Mobile || '', crm: l.CRM || '', response: resp || l.Disposition || '',
    lastCall: l.LastCallAt ? fmtDateTime(toIso(l.LastCallAt)) : '', callDisplay: at > 0 ? fmtDateTime(new Date(at)) : fmtDateTime(toIso(l.LastCallAt)), nextDisplay: fmtDateTime(toIso(l.NextFollowupAt)),
    note: l.Note || '', flag: flagOf(l, resp || l.Disposition)
  });
  if (CALL_KEYS.includes(key)) {
    const pool = key === 'crm' ? [...c.per.values()].filter(x => x.crm === (arg || 'CRM khaali')) : c.total;
    const keep = {
      called: () => true, connected: x => x.picked, rnr: x => !x.picked, hot: x => x.picked && (x.last === 'Visit Scheduled' || VISIT_RESULT.includes(x.last)),
      warm: x => x.picked && MIS_WARM.includes(x.last), cold: x => x.picked && x.last === 'Call Later', quote: x => x.price, catalogue: x => x.catalogue,
      future: c.isFuture, notint: x => x.picked && x.last === 'No Requirement', naye: x => !c.oldIds.has(x.lead), purane: x => c.oldIds.has(x.lead), crm: () => true
    }[key];
    return pool.filter(keep).sort((p, q) => q.lastCall - p.lastCall).map(x => { const l = c.leadById.get(x.lead); return l ? row(l, x.picked ? x.last : 'Not Picked', x.lastCall) : null; }).filter(Boolean);
  }
  if (key === 'orders') {
    return c.converted.filter(v => { const t = toIso(v.UpdatedAt); if (!t) return false; const d = dayKey(t); return d >= c.fromDate && d <= c.toDate; })
      .map(v => { const l = c.leadById.get(String(v.LeadID)); return l ? Object.assign(row(l, 'Maal liya', Date.parse(toIso(v.UpdatedAt))), { crm: v.CRM || l.CRM || '' }) : null; }).filter(Boolean);
  }
  const leads = [...c.leadById.values()];
  const open = l => String(l.Status || '') !== 'closed', nextMs = l => { const t = toIso(l.NextFollowupAt); return t ? Date.parse(t) : NaN; };
  let pick;
  if (key === 'status') { if (!['interested', 'callback', 'visit', 'closed'].includes(arg)) fail('Ye list nahi mili.'); pick = l => String(l.Status || '') === arg; }
  else if (key === 'late') pick = l => open(l) && nextMs(l) <= nowMs && (!arg || String(l.CRM || '') === arg);
  else if (key === 'aage') pick = l => open(l) && nextMs(l) > nowMs;
  else if (key === 'followToday') pick = l => open(l) && nextMs(l) > nowMs && dayKey(toIso(l.NextFollowupAt)) === c.today;
  else if (key === 'noDate') pick = l => open(l) && !toIso(l.NextFollowupAt) && !!toIso(l.LastCallAt);
  else if (key === 'all') pick = () => true;
  else pick = l => { const t = toIso(l.CreatedAt); if (!t) return false; const d = dayKey(t); return d >= c.fromDate && d <= c.toDate; };
  const list = leads.filter(pick);
  if (key === 'late' || key === 'aage' || key === 'followToday') list.sort((p, q) => nextMs(p) - nextMs(q));
  else list.sort((p, q) => String(q.LastCallAt || '').localeCompare(String(p.LastCallAt || '')));
  return list.map(l => row(l, '', 0));
}
/** Dashboard pe ek number dabaya → uske customers. Sirf padhta hai. */
export async function getOwnerList(env, s, key, arg, fromDate, toDate) {
  requireOwner(s);
  key = String(key || ''); arg = String(arg || '').trim();
  if (!LIST_KEYS.includes(key)) fail('Ye list nahi mili.');
  const c = await misCore(env, s, fromDate, toDate, new Run(env), key === 'naye' || key === 'purane');
  const rows = listFrom(c, key, arg);
  return { key, arg, total: rows.length, rows: rows.slice(0, 1000), cut: rows.length > 1000 };
}
/** Daily MIS PDF: har line ke customers ek hi baar me (server pe ek hi baar padhai). */
const MIS_LIST_KEYS = ['warm', 'cold', 'hot', 'notint', 'rnr', 'future', 'quote', 'catalogue', 'orders', 'newLeads', 'followToday', 'late'];
export async function getMisLists(env, s, fromDate, toDate) {
  const c = await misCore(env, s, fromDate, toDate, new Run(env), false);
  const lists = {};
  MIS_LIST_KEYS.forEach(k => { lists[k] = listFrom(c, k, '').slice(0, 1500); });
  return { fromDate, toDate, asOfDisplay: fmtDateTime(c.now), mis: misBlocks(c).find(b => b.name === 'Total'), lists };
}

const FUNNEL_INT = ['Interested', 'Catalogue Sent', 'Price Poocha', 'Visit Scheduled', 'Shop Visit Done', 'Product Purchased'];
export function funnelLevel(l, v) {
  const d = l.Disposition || ''; let lvl = 0;
  if (l.LastCallAt || v) lvl = 1;
  if (lvl >= 1 && ((d && d !== 'Not Picked') || v)) lvl = 2;
  if (FUNNEL_INT.includes(d) || v) lvl = Math.max(lvl, 3);
  if (v) lvl = Math.max(lvl, 3 + v);
  return lvl;
}
async function funnelVisitMax(db) {
  const vMax = new Map(), rank = { Planned: 1, Rescheduled: 1, Cancelled: 1, Done: 2, Converted: 3 };
  (await all(db, 'SELECT LeadID, Status FROM Visits')).forEach(v => { const k = String(v.LeadID || ''), r = rank[v.Status] || 1; if (r > (vMax.get(k) || 0)) vMax.set(k, r); });
  return vMax;
}
async function funnelData(db) {
  const [ls, vMax] = await Promise.all([all(db, 'SELECT ID, CRM, Disposition, LastCallAt, CreatedAt, City, State FROM Leads'), funnelVisitMax(db)]);
  const blank = () => [0, 0, 0, 0, 0, 0, 0], tot = blank(), byCrm = {}, groups = {}, stG = {}, unknown = {};
  ls.forEach(l => {
    const lvl = funnelLevel(l, vMax.get(String(l.ID)) || 0), c = l.CRM || '(khaali)'; byCrm[c] = byCrm[c] || blank();
    const dk = l.CreatedAt && !isNaN(new Date(l.CreatedAt).getTime()) ? dayKey(new Date(l.CreatedAt)) : '', key = c + '|' + dk;
    groups[key] = groups[key] || [c, dk, blank()];
    for (let i = 0; i <= lvl; i++) { tot[i]++; byCrm[c][i]++; groups[key][2][i]++; }
    // State: City ke naam se. Jo pakka na mile wo "Pata nahi".
    const st = l.State || stateOf(l.City) || '', sk = st + '|' + dk + '|' + c;
    stG[sk] = stG[sk] || [st, dk, c, 0, 0, 0]; stG[sk][3]++; if (lvl >= 3) stG[sk][4]++; if (lvl >= 6) stG[sk][5]++;
    if (!st) { const raw = String(l.City || '').trim() || '(city khaali)'; unknown[raw] = (unknown[raw] || 0) + 1; }
  });
  const unk = Object.entries(unknown).sort((a, b) => b[1] - a[1]);
  return { total: tot, byCrm, groups: Object.values(groups), states: Object.values(stG), unknownCities: unk.slice(0, 25), unknownKinds: unk.length };
}
/** Funnel ke kisi step pe dabao: wahan tak pahunche customer (last call ke saath). Sirf click pe chalta hai. */
export async function getFunnelList(env, s, crm, from, upto, stage) {
  requireOwner(s);
  stage = Math.max(0, Math.min(6, Number(stage) || 0)); crm = String(crm || ''); from = String(from || ''); upto = String(upto || '');
  const db = env.DB;
  const [ls, vMax] = await Promise.all([all(db, 'SELECT ID, Name, Mobile, CRM, Disposition, LastCallAt, NextFollowupAt, Note, CreatedAt FROM Leads'), funnelVisitMax(db)]);
  const rows = [];
  ls.forEach(l => {
    const c = l.CRM || '(khaali)'; if (crm && c !== crm) return;
    if (from) { const dk = l.CreatedAt && !isNaN(new Date(l.CreatedAt).getTime()) ? dayKey(new Date(l.CreatedAt)) : ''; if (!dk || dk < from || (upto && dk > upto)) return; }
    const lvl = funnelLevel(l, vMax.get(String(l.ID)) || 0); if (lvl < stage) return;
    rows.push({ id: String(l.ID), name: l.Name || '', mobile: l.Mobile || '', crm: l.CRM || '', response: l.Disposition || '', lastCall: l.LastCallAt ? fmtDateTime(toIso(l.LastCallAt)) : '',
      nextDisplay: fmtDateTime(toIso(l.NextFollowupAt)), note: l.Note || '', flag: '', _t: toIso(l.LastCallAt) || '' });
  });
  rows.sort((x, y) => (y._t || '').localeCompare(x._t || ''));
  return { total: rows.length, rows: rows.slice(0, 1000).map(r => { delete r._t; return r; }), cut: rows.length > 1000 };
}

/** State bar pe dabao: us state ke customer (last call ke saath). Sirf click pe. */
export async function getStateList(env, s, state, crm, from, upto) {
  requireOwner(s);
  state = String(state || ''); crm = String(crm || ''); from = String(from || ''); upto = String(upto || '');
  const ls = await all(env.DB, 'SELECT ID, Name, Mobile, City, State, CRM, Disposition, LastCallAt, NextFollowupAt, Note, CreatedAt FROM Leads');
  const rows = [];
  ls.forEach(l => {
    if ((l.State || stateOf(l.City) || '') !== state) return;
    if (crm && (l.CRM || '(khaali)') !== crm) return;
    if (from) { const dk = l.CreatedAt && !isNaN(new Date(l.CreatedAt).getTime()) ? dayKey(new Date(l.CreatedAt)) : ''; if (!dk || dk < from || (upto && dk > upto)) return; }
    rows.push({ id: String(l.ID), name: l.Name || '', mobile: l.Mobile || '', crm: l.CRM || '', response: (l.City ? 'City: ' + l.City + ' · ' : 'City khaali · ') + (l.Disposition || ''),
      lastCall: l.LastCallAt ? fmtDateTime(toIso(l.LastCallAt)) : '', nextDisplay: fmtDateTime(toIso(l.NextFollowupAt)), note: l.Note || '', flag: '', _t: toIso(l.LastCallAt) || '' });
  });
  rows.sort((x, y) => (y._t || '').localeCompare(x._t || ''));
  return { total: rows.length, rows: rows.slice(0, 1000).map(r => { delete r._t; return r; }), cut: rows.length > 1000 };
}

/** Live / 2 ghante ki report: ek din ki saari call entries (CallDate index), un customers ka naam-number, pehli call kab hui (naye/purane), us din bane naye lead. */
export async function getLiveToday(env, s, day, withFunnel) {
  requireOwner(s);
  const db = env.DB, now = new Date(), today = dayKey(now);
  day = /^\d{4}-\d{2}-\d{2}$/.test(String(day || '')) ? String(day) : today;
  if (day > today) fail('Aage ki date ka data nahi hota.');
  const [a, b] = dayRangeUtc(day, day);
  const [rows, nl, team] = await Promise.all([
    all(db, 'SELECT LeadID, CallDate, Response, CRM, CreatedBy, Note FROM CallLog WHERE CallDate >= ? AND CallDate < ? ORDER BY CallDate', a, b),
    all(db, 'SELECT ID, Name, Mobile, CRM, Source, CreatedAt, CreatedBy FROM Leads WHERE CreatedAt >= ? AND CreatedAt < ?', a, b),
    activeTeam(db)
  ]);
  const calls = rows.map(r => ({ t: toIso(r.CallDate) || r.CallDate, crm: r.CRM || r.CreatedBy || '', lead: String(r.LeadID || ''), resp: r.Response || '', note: r.Note || '' }));
  const ids = [...new Set(calls.map(c => c.lead).filter(Boolean))], names = {}, firstCall = {};
  const visEarly = await all(db, "SELECT LeadID FROM Visits WHERE (ActualAt >= ? AND ActualAt < ?) OR (Status='Converted' AND UpdatedAt >= ? AND UpdatedAt < ?)", a, b, a, b);
  visEarly.forEach(v => { const k = String(v.LeadID || ''); if (k && !ids.includes(k)) ids.push(k); });
  for (let i = 0; i < ids.length; i += 90) {
    const part = ids.slice(i, i + 90), q = part.map(() => '?').join(',');
    const [ls, fc] = await Promise.all([
      all(db, `SELECT ID, Name, Mobile, LastCallAt, NextFollowupAt, Disposition FROM Leads WHERE ID IN (${q})`, ...part),
      all(db, `SELECT LeadID, MIN(CallDate) AS f FROM CallLog WHERE LeadID IN (${q}) GROUP BY LeadID`, ...part)
    ]);
    ls.forEach(l => { names[String(l.ID)] = [l.Name || '', l.Mobile || '', l.LastCallAt ? fmtDateTime(toIso(l.LastCallAt)) : '', l.NextFollowupAt ? fmtDateTime(toIso(l.NextFollowupAt)) : '', l.Disposition || '']; });
    fc.forEach(r => { firstCall[String(r.LeadID)] = toIso(r.f) || r.f; });
  }
  calls.forEach(c => { c.fresh = !!firstCall[c.lead] && firstCall[c.lead] === c.t; });
  const newLeads = nl.map(l => ({ t: toIso(l.CreatedAt) || l.CreatedAt, id: String(l.ID), name: l.Name || '', mobile: l.Mobile || '', crm: l.CRM || '', source: l.Source || '', by: l.CreatedBy || '' }));
  const nowIso = now.toISOString();
  const [vis, od] = await Promise.all([
    all(db, "SELECT LeadID, CRM, Status, ActualAt, UpdatedAt FROM Visits WHERE (ActualAt >= ? AND ActualAt < ?) OR (Status='Converted' AND UpdatedAt >= ? AND UpdatedAt < ?)", a, b, a, b),
    all(db, "SELECT ID, Name, Mobile, CRM, Disposition, NextFollowupAt, LastCallAt FROM Leads WHERE Status<>'closed' AND COALESCE(NextFollowupAt,'')<>'' AND NextFollowupAt<=? ORDER BY NextFollowupAt", nowIso)
  ]);
  const visits = vis.map(v => ({ lead: String(v.LeadID || ''), crm: v.CRM || '', status: v.Status || '', actual: toIso(v.ActualAt), updated: toIso(v.UpdatedAt) }));
  const overdue = od.map(l => ({ id: String(l.ID), name: l.Name || '', mobile: l.Mobile || '', crm: l.CRM || '', resp: l.Disposition || '', due: toIso(l.NextFollowupAt), lastCall: l.LastCallAt ? fmtDateTime(toIso(l.LastCallAt)) : '' }));
  let funnel = null;
  if (withFunnel) {
    funnel = await funnelData(db);
  }
  return { day, today, isToday: day === today, nowIso, calls, names, newLeads, team, visits, overdue, funnel };
}

/** "Customer kahan se aaye" — ek source ke customer. Sirf padhta hai, sirf click pe. */
export async function getSourceList(env, s, source) {
  requireOwner(s);
  source = String(source == null ? '' : source).trim();
  const blank = source === '(khaali)' || source === '';
  const rows = await all(env.DB, 'SELECT ID, Name, Mobile, CRM, Status, Disposition, LastCallAt, NextFollowupAt, Note, CreatedAt FROM Leads WHERE ' +
    (blank ? "(Source IS NULL OR Source='')" : 'Source=?') + ' ORDER BY CreatedAt DESC LIMIT 2001', ...(blank ? [] : [source]));
  const out = rows.slice(0, 2000).map(l => ({ id: String(l.ID), name: l.Name || '', mobile: l.Mobile || '', crm: l.CRM || '', response: l.Disposition || (l.LastCallAt ? '' : 'Call nahi hui'),
    lastCall: l.LastCallAt ? fmtDateTime(toIso(l.LastCallAt)) : '', callDisplay: l.LastCallAt ? fmtDateTime(toIso(l.LastCallAt)) : 'bana: ' + fmtDateTime(toIso(l.CreatedAt)), nextDisplay: fmtDateTime(toIso(l.NextFollowupAt)), note: l.Note || '', flag: '' }));
  return { source: blank ? '(khaali)' : source, total: out.length, rows: out, cut: rows.length > 2000 };
}

/** Purani list ka milaan: har dabba dabane pe asli number. Sirf padhta hai, sirf click pe chalta hai. */
export async function getListMilaan(env, s, which) {
  requireOwner(s);
  which = String(which || '');
  if (!['inApp', 'outside', 'changed', 'missing'].includes(which)) fail('Ye list nahi mili.');
  const db = env.DB, LIST = 'SELECT Mobile FROM LegacyImportRows WHERE ValidMobile=1';
  const COLS = 'ID, Name, Mobile, CRM, Source, Disposition, LastCallAt, NextFollowupAt, Note, CreatedAt';
  const row = (l, extra) => Object.assign({ id: String(l.ID), name: l.Name || '', mobile: l.Mobile || '', crm: l.CRM || '', response: l.Disposition || '',
    lastCall: l.LastCallAt ? fmtDateTime(toIso(l.LastCallAt)) : '', callDisplay: l.LastCallAt ? fmtDateTime(toIso(l.LastCallAt)) : 'call nahi hui', nextDisplay: fmtDateTime(toIso(l.NextFollowupAt)), note: l.Note || '', flag: '' }, extra || {});
  // Jo list numbers app me customer nahi bane, aur unme se kiska number CRM ne badla.
  const lost = await all(db, `SELECT DISTINCT r.Mobile AS mobile, MAX(r.Name) AS listName, g.ID AS reviewId, g.Status AS reviewStatus FROM LegacyImportRows r
      LEFT JOIN LegacyReview g ON g.Mobile=r.Mobile WHERE r.ValidMobile=1 AND r.Mobile NOT IN (SELECT Mobile FROM Leads) GROUP BY r.Mobile`);
  const changed = [], missing = [];
  for (const m of lost) {
    if (m.reviewId && ['active', 'existing'].includes(m.reviewStatus)) {
      const recId = 'REC-' + await sha256Hex(String(m.reviewId), 'legacy-recovered-lead-v1');
      const l = await first(db, `SELECT ${COLS} FROM Leads WHERE ID=?`, recId);
      if (l) { changed.push(row(l, { flag: 'List me number tha: ' + m.mobile + ' — CRM ne call ke time badal ke ' + l.Mobile + ' kiya' })); continue; }
    }
    let why = 'App me customer nahi bana';
    if (m.reviewId && m.reviewStatus === 'pending') why = 'Legacy Review me pending hai (CALL NOW nahi dabaya)';
    else if (m.reviewId) why = 'Legacy Review me "' + m.reviewStatus + '" chuna gaya';
    missing.push({ id: '', name: m.listName || '', mobile: m.mobile, crm: '', response: '', callDisplay: '', nextDisplay: '', note: '', flag: why, noLead: true });
  }
  let rows;
  if (which === 'changed') rows = changed;
  else if (which === 'missing') rows = missing;
  else if (which === 'inApp') rows = (await all(db, `SELECT ${COLS} FROM Leads WHERE Mobile IN (${LIST}) ORDER BY Name`)).map(l => row(l));
  else {
    const skip = new Set(changed.map(r => r.id));
    rows = (await all(db, `SELECT ${COLS} FROM Leads WHERE Mobile NOT IN (${LIST}) ORDER BY CreatedAt DESC`)).filter(l => !skip.has(String(l.ID)))
      .map(l => row(l, { flag: '', source: l.Source || '' }));
    rows.forEach(r => { r.response = (r.response ? r.response + ' · ' : '') + 'Source: ' + (r.source || 'khaali'); });
  }
  return { which, total: rows.length, rows: rows.slice(0, 2000), cut: rows.length > 2000 };
}

/* ---------------- Saving (safe, all-or-nothing) ---------------- */

/**
 * Every save runs as ONE database transaction. The request ID is stored with
 * the result, so pressing Retry (or a double click) never creates a second
 * entry. A save built on old data is cancelled by a guard (RowVersion check),
 * so newer data is never overwritten.
 */
async function operation(env, s, action, requestId, input, build) {
  validRequestId(requestId);
  const db = env.DB;
  const fp = await sha256Hex(stableJson([s.username, s.role, s.teamMemberName, action, input]), 'crm-operation-v1');
  const previous = async () => {
    const old = await first(db, 'SELECT * FROM Requests WHERE RequestID=? OR Fingerprint=? ORDER BY CASE WHEN RequestID=? THEN 0 ELSE 1 END LIMIT 1', requestId, fp, requestId);
    if (!old) return null;
    if (old.User !== s.username || old.Action !== action || old.Fingerprint !== fp) fail('Request ID was already used for a different operation.');
    return JSON.parse(old.Result);
  };
  const done = await previous();
  if (done) return done;
  const built = await build();
  if (built.early) return built.early;
  const result = built.result;
  const list = [insertStmt(db, 'Requests', { RequestID: requestId, Action: action, User: s.username, Fingerprint: fp, Result: JSON.stringify(result), CreatedAt: new Date().toISOString() })].concat(built.statements);
  try {
    await db.batch(list);
    return result;
  } catch (e) {
    if (isUniqueFailure(e, 'Requests')) { const again = await previous(); if (again) return again; }
    if (isGuardFailure(e) && built.onConflict) return built.onConflict();
    if (isUniqueFailure(e, 'Leads.Mobile') && built.onDuplicate) return built.onDuplicate();
    throw e;
  }
}

function leadInput(p) {
  if (!p) fail('Missing lead details.');
  return { mobile: normalizeMobile(p.mobile), name: text(p.name, 'Customer name', 200), city: text(p.city, 'City', 150), source: text(p.source, 'Source', 100),
    product: text(p.product, 'Product', 500), crm: text(p.crm, 'CRM', 150), note: text(p.note, 'Note', 3000),
    // Pincode na bheja ho (purani screen) to undefined — purana pincode waisa hi rehta hai.
    pincode: p.pincode === undefined ? undefined : pincodeInput(p.pincode), state: p.state === undefined ? undefined : text(p.state, 'State', 80) };
}
function pincodeInput(v) {
  const pin = String(v == null ? '' : v).replace(/\s+/g, '');
  if (pin && !/^[1-9][0-9]{5}$/.test(pin)) fail('Pincode 6 digit ka hona chahiye (jaise 110006).');
  return pin;
}
const keepOr = (v, old) => v === undefined ? (old || '') : v;
async function validateLead(db, x, allowUnknown, productOptional, cityOptional) {
  if (!isValidMobile(x.mobile)) fail('Enter a valid 10 digit mobile number.');
  const labels = allowUnknown === true ? { source: 'Source' } : { name: 'Customer name', city: 'City', source: 'Source', product: 'Product / requirement' };
  if (productOptional === true) delete labels.product;
  if (cityOptional === true) delete labels.city;
  Object.keys(labels).forEach(k => { if (!x[k]) fail(labels[k] + ' is required.'); });
  if (!x.crm || !(await activeTeam(db)).includes(x.crm)) fail('Select an active CRM team member.');
}
/**
 * Note me saaf likha ho ki phone utha hi nahi (not pick / nahi utha / switch off / no answer…) to wo call "Not Picked" hai,
 * chahe CRM ne jawab "Call Later" chuna ho. Warna report me "baat hui" galat badh jaata hai.
 * "busy" jaan-bujh ke nahi gina: "customer busy hai, baad me karo" me baat hui hoti hai.
 */
export const NOT_PICKED_NOTE = /not\s*pick|didn'?t\s*pick|did\s*not\s*pick|no\s*pick|n(a|)h?i\s*uth|nhi\s*uth|na\s*uthaya|no\s*answer|not\s*answer|switch(ed)?\s*off|not\s*reachable|unreachable|out\s*of\s*(coverage|reach)|band\s*aa\s*raha|phone\s*band|ring\s*ja\s*rahi|ring\s*ho\s*rahi|rnr\b/i;
export function fixResponseByNote(response, note) { return response === 'Call Later' && NOT_PICKED_NOTE.test(String(note || '')) ? 'Not Picked' : response; }
/** Ek baar (database me nishaan lagake): purani "Call Later + not pick note" wali entries ko "Not Picked" karo. */
export async function fixNotPickedNotesOnce(db) {
  const KEY = 'fix_np_note_v1';
  if (await first(db, 'SELECT 1 AS x FROM Meta WHERE Key=?', KEY)) return 0;
  const rows = await all(db, "SELECT ID, LeadID, Note, CallDate FROM CallLog WHERE Response='Call Later' AND COALESCE(Note,'')<>''");
  const bad = rows.filter(r => NOT_PICKED_NOTE.test(String(r.Note || '')));
  const stamp = new Date().toISOString(), list = [];
  for (let i = 0; i < bad.length; i += 50) {
    const ids = bad.slice(i, i + 50).map(r => r.ID);
    list.push(stmt(db, `UPDATE CallLog SET Response='Not Picked', UpdatedAt=?, UpdatedBy='auto-fix (note: phone nahi utha)' WHERE Response='Call Later' AND ID IN (${ids.map(() => '?').join(',')})`, stamp, ...ids));
  }
  // Customer ka "aakhri jawab" bhi sudhro, agar uski aakhri call wahi galat wali thi
  const leads = [...new Set(bad.map(r => r.LeadID))];
  for (let i = 0; i < leads.length; i += 50) {
    const ids = leads.slice(i, i + 50);
    list.push(stmt(db, `UPDATE Leads SET Disposition='Not Picked', RowVersion=RowVersion+1, LastUpdatedAt=?, LastUpdatedBy='auto-fix' WHERE Disposition='Call Later' AND ID IN (${ids.map(() => '?').join(',')})
      AND (SELECT Response FROM CallLog c WHERE c.LeadID=Leads.ID ORDER BY c.CallDate DESC, c.CreatedAt DESC LIMIT 1)='Not Picked'`, stamp, ...ids));
  }
  list.push(auditStmt(db, 'system', 'FIX_NOT_PICKED_NOTES', 'CallLog', '', { calls: bad.length, leads: leads.length }, stamp));
  list.push(stmt(db, 'INSERT OR IGNORE INTO Meta (Key, Value) VALUES (?, ?)', KEY, JSON.stringify({ at: stamp, calls: bad.length })));
  await db.batch(list);
  return bad.length;
}
function callInput(p) {
  return { leadId: String(p.leadId || ''), version: Number(p.knownRowVersion), response: text(p.response, 'Response', 100), nextActionType: text(p.nextActionType, 'Next action', 100),
    nextFollowupAt: iso(p.nextFollowupAt, 'Next follow-up'), note: text(p.note, 'Note', 3000), callDate: iso(p.callDate, 'Call date'),
    visitDate: p.response === 'Visit Scheduled' ? String(p.visitDate || '') : '',
    ...{ response: fixResponseByNote(text(p.response, 'Response', 100), p.note) },
    // Call ke saath pincode (purane customer): na bheja to kuch nahi badalta.
    pincode: p.pincode === undefined ? undefined : pincodeInput(p.pincode), state: p.state === undefined ? undefined : text(p.state, 'State', 80), pinCity: p.pinCity === undefined ? undefined : text(p.pinCity, 'City', 150) };
}
function validateCall(x, now) {
  if (!Object.prototype.hasOwnProperty.call(RESPONSE_TO_STATUS, x.response)) fail('Select a valid customer response.');
  if (x.response === 'Visit Scheduled') { reportDate(x.visitDate, 'Visit date'); if (x.visitDate < dayKey(now)) fail('Visit date cannot be in the past.'); }
  const callDate = x.callDate ? new Date(x.callDate) : now;
  if (callDate.getTime() > now.getTime() + 60000) fail('Call date cannot be in the future.');
  const closed = x.response === 'No Requirement';
  if (!closed) {
    if (!ALLOWED_ACTIONS.includes(x.nextActionType) || x.nextActionType === 'Close Lead') fail('Select a valid next action for this open lead.');
    if (!x.nextFollowupAt) fail('Enter the next follow-up date and time.');
    if (new Date(x.nextFollowupAt) <= now) fail('Next follow-up must be a future date and time.');
  }
  return { date: callDate.toISOString(), action: closed ? 'Close Lead' : x.nextActionType, followup: closed ? '' : x.nextFollowupAt };
}
function requireVersion(x) { if (!Number.isInteger(x.version) || x.version < 1) fail('Missing row version. Refresh this lead before saving.'); }
const conflictResult = row => ({ success: false, conflict: true, latest: leadObj(row), message: 'This lead changed. Review the latest details before saving.' });
function duplicateResult(s, row) {
  const lead = leadObj(row), result = { success: false, duplicate: true, message: 'This mobile already exists. Duplicate lead was not created.' };
  if (s.role === 'Owner' || lead.crm === s.teamMemberName) result.existing = lead;
  return result;
}

/** Call history row: same customer + same day + same response updates one record (as before). */
async function callLogPlan(db, s, leadId, crm, timing, x, stamp) {
  const logs = await all(db, 'SELECT * FROM CallLog WHERE LeadID=? AND Response=?', leadId, x.response);
  const day = dayKey(timing.date);
  const same = logs.filter(g => g.CallDate && !isNaN(new Date(g.CallDate)) && dayKey(g.CallDate) === day);
  if (same.length > 1) fail('Duplicate call-history rows for this response/date. Ask the owner to review.');
  const before = same[0] || null;
  if (before && !before.ID) fail('Existing call-history row has no ID. Ask the owner to correct it.');
  const log = before ? Object.assign({}, before) : { ID: uuid(), LeadID: leadId, CallDate: timing.date, Response: x.response, NextActionType: '', NextFollowupAt: '', Note: '', CreatedBy: s.username, CreatedAt: stamp, CRM: crm, UpdatedAt: '', UpdatedBy: '' };
  Object.assign(log, { NextActionType: timing.action, NextFollowupAt: timing.followup, UpdatedAt: stamp, UpdatedBy: s.username });
  if (x.note || !before) log.Note = x.note;
  if (before) {
    const { ID, ...rest } = log;
    return [updateStmt(db, 'CallLog', rest, 'ID=?', ID)];
  }
  return [insertStmt(db, 'CallLog', log)];
}
/** Visit Scheduled response creates / reschedules the confirmed visit in the same save. */
async function visitPlan(db, call, leadId, crm, user, stamp) {
  if (VISIT_RESULT.includes(call.response)) return visitResultPlan(db, call, leadId, crm, user, stamp);
  if (call.response !== 'Visit Scheduled') return staleVisitPlan(db, call, leadId, user, stamp);
  const active = await all(db, "SELECT * FROM Visits WHERE LeadID=? AND Status IN ('Planned','Rescheduled')", leadId);
  if (active.length > 1) fail('Multiple pending visits found. Resolve them in Manage visits first.');
  const old = active[0] || null, oldDate = old ? visitDay(old.PlannedDate) : '';
  const visit = { ID: old ? old.ID : uuid(), LeadID: leadId, CRM: crm, PlannedDate: call.visitDate, Status: old && oldDate !== call.visitDate ? 'Rescheduled' : old ? old.Status : 'Planned',
    ActualAt: '', Note: call.note || (old && old.Note) || '', Version: old ? Number(old.Version) + 1 : 1, UpdatedAt: stamp, UpdatedBy: user };
  if (!old) return [insertStmt(db, 'Visits', visit)];
  const { ID, ...rest } = visit;
  return [updateStmt(db, 'Visits', rest, 'ID=? AND Version=?', ID, Number(old.Version)), guardStmt(db, 'EXISTS (SELECT 1 FROM Visits WHERE ID=? AND Version=? AND UpdatedAt=?)', ID, visit.Version, stamp)];
}
/**
 * Visit ki date nikal gayi aur uske baad CRM ki customer se baat hui (jawab visit wala nahi) — matlab customer us din nahi aaya:
 * purani pending visit apne aap "Cancelled" (nahi aaya). Customer ne mana kiya (No Requirement) to pending visit hamesha band.
 * Phone nahi utha (Not Picked) to visit waisi hi rehti hai — baat hi nahi hui. Nayi visit tab bane jab CRM "Visit Scheduled" chune.
 */
async function staleVisitPlan(db, call, leadId, user, stamp) {
  if (call.response === 'Not Picked') return [];
  const today = dayKey(stamp), refused = call.response === 'No Requirement';
  const rows = await all(db, "SELECT * FROM Visits WHERE LeadID=? AND Status IN ('Planned','Rescheduled')", leadId);
  return rows.filter(v => refused || (visitDay(v.PlannedDate) && visitDay(v.PlannedDate) < today)).flatMap(v => {
    const note = (refused ? 'Apne aap band: customer ne mana kiya' : 'Apne aap: visit date (' + visitDay(v.PlannedDate) + ') ke baad baat hui, customer nahi aaya — jawab: ' + call.response) + (v.Note ? ' · ' + v.Note : '');
    const ver = Number(v.Version) + 1;
    return [updateStmt(db, 'Visits', { Status: 'Cancelled', Note: note.slice(0, 3000), Version: ver, UpdatedAt: stamp, UpdatedBy: user }, 'ID=? AND Version=?', v.ID, Number(v.Version))];
  });
}
/** Ek baar: jo pending visit ki date nikal chuki aur uske BAAD customer se baat ho chuki (visit wala jawab nahi), unhe Cancelled karo. */
export async function fixStaleVisitsOnce(db) {
  const KEY = 'fix_stale_visits_v1';
  if (await first(db, 'SELECT 1 AS x FROM Meta WHERE Key=?', KEY)) return 0;
  const today = dayKey(new Date()), stamp = new Date().toISOString();
  const vis = (await all(db, "SELECT * FROM Visits WHERE Status IN ('Planned','Rescheduled')")).filter(v => visitDay(v.PlannedDate) && visitDay(v.PlannedDate) < today);
  const list = [];
  for (const v of vis) {
    const d = visitDay(v.PlannedDate);
    const calls = await all(db, "SELECT CallDate, Response FROM CallLog WHERE LeadID=? AND CallDate>=? ORDER BY CallDate DESC", v.LeadID, d);
    const after = calls.filter(c => dayKey(c.CallDate) > d);
    const talk = after.find(c => !['Not Picked', 'Visit Scheduled', 'Shop Visit Done', 'Product Purchased'].includes(String(c.Response)));
    if (!talk || after.some(c => ['Visit Scheduled', 'Shop Visit Done', 'Product Purchased'].includes(String(c.Response)))) continue;
    const note = 'Apne aap: visit date (' + d + ') ke baad baat hui, customer nahi aaya — jawab: ' + talk.Response + (v.Note ? ' · ' + v.Note : '');
    list.push(updateStmt(db, 'Visits', { Status: 'Cancelled', Note: note.slice(0, 3000), Version: Number(v.Version) + 1, UpdatedAt: stamp, UpdatedBy: 'auto-fix' }, 'ID=? AND Version=?', v.ID, Number(v.Version)));
  }
  list.push(auditStmt(db, 'system', 'FIX_STALE_VISITS', 'Visits', '', { visits: list.length }, stamp));
  list.push(stmt(db, 'INSERT OR IGNORE INTO Meta (Key, Value) VALUES (?, ?)', KEY, JSON.stringify({ at: stamp, visits: list.length - 1 })));
  await db.batch(list);
  return list.length - 2;
}
/** "Shop Visit Done" → pending visit Done (na ho to aaj ki nayi Done visit). "Product Purchased" → visit Converted (na ho to nayi Converted visit). */
async function visitResultPlan(db, call, leadId, crm, user, stamp) {
  const done = call.response === 'Product Purchased' ? 'Converted' : 'Done';
  const rows = await all(db, "SELECT * FROM Visits WHERE LeadID=? AND Status IN ('Planned','Rescheduled','Done') ORDER BY UpdatedAt DESC", leadId);
  const pending = rows.filter(v => ['Planned', 'Rescheduled'].includes(v.Status));
  const old = done === 'Converted' ? (pending[0] || rows.find(v => v.Status === 'Done') || null) : (pending[0] || null);
  if (done === 'Done' && !old) {
    // Aaj pehle se Done visit hai to dobara mat banao
    const today = dayKey(stamp);
    if (rows.some(v => v.Status === 'Done' && v.ActualAt && dayKey(v.ActualAt) === today)) return [];
  }
  const note = call.note || (old && old.Note) || '';
  if (!old) return [insertStmt(db, 'Visits', { ID: uuid(), LeadID: leadId, CRM: crm, PlannedDate: dayKey(stamp), Status: done, ActualAt: stamp, Note: note, Version: 1, UpdatedAt: stamp, UpdatedBy: user })];
  const visit = { LeadID: leadId, CRM: old.CRM || crm, PlannedDate: old.PlannedDate || dayKey(stamp), Status: done, ActualAt: old.ActualAt || stamp, Note: note, Version: Number(old.Version) + 1, UpdatedAt: stamp, UpdatedBy: user };
  return [updateStmt(db, 'Visits', visit, 'ID=? AND Version=?', old.ID, Number(old.Version)), guardStmt(db, 'EXISTS (SELECT 1 FROM Visits WHERE ID=? AND Version=? AND UpdatedAt=?)', old.ID, visit.Version, stamp)];
}
/** Update a lead only if nobody changed it since it was read (RowVersion). */
function leadUpdate(db, before, after, requestId) {
  const fields = {};
  LEAD_FIELDS.forEach(k => { if (k !== 'ID') fields[k] = after[k]; });
  fields.LastReq = requestId;
  return [
    updateStmt(db, 'Leads', fields, 'ID=? AND RowVersion=?', before.ID, Number(before.RowVersion)),
    guardStmt(db, 'EXISTS (SELECT 1 FROM Leads WHERE ID=? AND LastReq=?)', before.ID, requestId)
  ];
}
/** Customer details changed in the same save (e.g. mobile corrected during a legacy call) — kept in AuditLog. */
function detailChanges(before, after) {
  const changes = {};
  ['Name', 'Mobile', 'City', 'Pincode', 'State', 'Source', 'Product'].forEach(h => { if (String(before[h] || '') !== String(after[h] || '')) changes[h] = { before: before[h], after: after[h] }; });
  return Object.keys(changes).length ? { changes } : {};
}
const pick = r => { const o = {}; LEAD_FIELDS.forEach(k => o[k] = r[k]); return o; };

async function createLeadImpl(env, s, payload, requestId, withCall) {
  const db = env.DB, input = leadInput(payload);
  if (withCall) { if (!payload.call) fail('Missing first-call details.'); const c = callInput(payload.call); delete c.leadId; delete c.version; input.call = c; }
  return operation(env, s, withCall ? 'CREATE_LEAD_CALL' : 'CREATE_LEAD', requestId, input, async () => {
    // Only a recorded unanswered FIRST call allows unknown customer details.
    await validateLead(db, input, withCall === true && input.call.response === 'Not Picked', withCall !== true, withCall !== true);
    if (withCall && s.role === 'CRM' && input.crm !== s.teamMemberName) fail('To record the first call, assign this lead to your own CRM name.');
    const dup = await leadByMobile(db, input.mobile);
    if (dup) return { early: duplicateResult(s, dup) };
    const now = new Date(), stamp = now.toISOString(), id = uuid();
    const lead = { ID: id, Name: input.name, Mobile: input.mobile, City: input.city, Source: input.source, Product: input.product, CRM: input.crm, Pincode: input.pincode || '', State: input.state || '', Status: 'fresh', Disposition: 'Yet To Call', Score: 8,
      LastCallAt: '', NextActionType: 'Call', NextFollowupAt: '', Note: input.note, CreatedAt: stamp, CreatedBy: s.username, LastUpdatedAt: stamp, LastUpdatedBy: s.username, RowVersion: 1, LastReq: requestId };
    const list = [];
    const details = { mobile: input.mobile, crm: input.crm, requestId };
    if (withCall) {
      const c = input.call, timing = validateCall(c, now);
      Object.assign(lead, { Status: RESPONSE_TO_STATUS[c.response], Disposition: c.response, LastCallAt: timing.date, NextActionType: timing.action, NextFollowupAt: timing.followup, Note: c.note || input.note });
      list.push(insertStmt(db, 'CallLog', { ID: uuid(), LeadID: id, CallDate: timing.date, Response: c.response, NextActionType: timing.action, NextFollowupAt: timing.followup, Note: c.note || input.note, CreatedBy: s.username, CreatedAt: stamp, CRM: input.crm, UpdatedAt: stamp, UpdatedBy: s.username }));
      list.push(...await visitPlan(db, c, id, input.crm, s.username, stamp));
      details.response = c.response;
    }
    list.unshift(insertStmt(db, 'Leads', lead));
    list.push(auditStmt(db, s.username, withCall ? 'CREATE_LEAD_CALL' : 'CREATE_LEAD', 'Lead', id, details, stamp));
    return { result: { success: true, leadId: id }, statements: list, onDuplicate: async () => duplicateResult(s, await leadByMobile(db, input.mobile)) };
  });
}
export const createLead = (env, s, p, id) => createLeadImpl(env, s, p, id, false);
export const createLeadAndCall = (env, s, p, id) => createLeadImpl(env, s, p, id, true);

export async function updateLead(env, s, payload, requestId) {
  const db = env.DB, x = leadInput(payload);
  x.leadId = String(payload.leadId || ''); x.version = Number(payload.knownRowVersion); requireVersion(x);
  return operation(env, s, 'EDIT_LEAD', requestId, x, async () => {
    const row = await leadById(db, x.leadId);
    if (!row) fail('Lead not found.');
    requireLeadAccess(s, row.CRM, isPoolRow(row));
    if (Number(row.RowVersion) !== x.version) return { early: conflictResult(row) };
    await validateLead(db, x);
    if (s.role === 'CRM' && x.crm !== row.CRM) fail('Only the owner can reassign an existing lead.');
    const dup = await leadByMobile(db, x.mobile);
    if (dup && dup.ID !== row.ID) return { early: duplicateResult(s, dup) };
    const before = pick(row), stamp = new Date().toISOString();
    const after = Object.assign({}, before, { Name: x.name, Mobile: x.mobile, City: x.city, Source: x.source, Product: x.product, CRM: x.crm, Note: x.note, Pincode: keepOr(x.pincode, before.Pincode), State: keepOr(x.state, before.State), LastUpdatedAt: stamp, LastUpdatedBy: s.username, RowVersion: Number(before.RowVersion) + 1 });
    const changes = {};
    ['Name', 'Mobile', 'City', 'Pincode', 'State', 'Source', 'Product', 'CRM', 'Note'].forEach(h => { if (String(before[h] || '') !== String(after[h] || '')) changes[h] = { before: before[h], after: after[h] }; });
    if (!Object.keys(changes).length) return { early: { success: true, unchanged: true, leadId: x.leadId } };
    return {
      result: { success: true, leadId: x.leadId },
      statements: [...leadUpdate(db, before, after, requestId), auditStmt(db, s.username, 'EDIT_LEAD', 'Lead', x.leadId, { rowVersion: after.RowVersion, changes, requestId }, stamp)],
      onConflict: async () => conflictResult(await leadById(db, x.leadId)),
      onDuplicate: async () => duplicateResult(s, await leadByMobile(db, x.mobile))
    };
  });
}

async function callSave(env, s, x, requestId, action, details) {
  const db = env.DB;
  return operation(env, s, action, requestId, details ? Object.assign({}, x, { details }) : x, async () => {
    const row = await leadById(db, x.leadId);
    if (!row) fail('Lead not found.');
    const pool = isPoolRow(row);
    if (s.role === 'CRM' && row.CRM !== s.teamMemberName && !pool) fail(takenMessage(row.CRM));
    requireLeadAccess(s, row.CRM, pool);
    if (pool && s.role === 'CRM') { const h = await heldByOther(db, x.leadId, s.teamMemberName); if (h) fail(heldMessage(h)); }
    if (Number(row.RowVersion) !== x.version) return { early: conflictResult(row) };
    // First call on a new customer: the caller becomes its CRM.
    const crm = pool && s.teamMemberName ? s.teamMemberName : row.CRM;
    if (details) {
      if (row.Source !== 'Legacy Import') fail('This combined form is only for legacy customers.');
      if (pool && details.crm === row.CRM) details.crm = crm;
      await validateLead(db, details, x.response === 'Not Picked');
      if (details.crm !== crm) fail('Keep the assigned CRM unchanged while saving this call.');
      const dup = await leadByMobile(db, details.mobile);
      if (dup && dup.ID !== row.ID) return { early: duplicateResult(s, dup) };
    }
    const now = new Date(), timing = validateCall(x, now), stamp = now.toISOString();
    const before = pick(row);
    const after = Object.assign({}, before, details ? { Name: details.name, Mobile: details.mobile, City: details.city, Source: details.source, Product: details.product, Pincode: keepOr(details.pincode, before.Pincode), State: keepOr(details.state, before.State) } : {}, {
      CRM: crm, Status: RESPONSE_TO_STATUS[x.response], Disposition: x.response, LastCallAt: timing.date, NextActionType: timing.action, NextFollowupAt: timing.followup,
      Note: x.note || before.Note || '', LastUpdatedAt: stamp, LastUpdatedBy: s.username, RowVersion: Number(before.RowVersion) + 1 });
    if (!details && x.pincode !== undefined) {
      after.Pincode = x.pincode; after.State = x.pincode ? (x.state || '') : '';
      // City pehle se likhi ho to waisi hi rehti hai; khaali ho tab pincode wali city bharte hai.
      if (!String(before.City || '').trim() && x.pincode && x.pinCity) after.City = x.pinCity;
    }
    const list = [
      ...leadUpdate(db, before, after, requestId),
      ...await callLogPlan(db, s, x.leadId, crm, timing, x, stamp),
      ...await visitPlan(db, x, x.leadId, crm, s.username, stamp),
      stmt(db, 'DELETE FROM LeadClaims WHERE LeadID=?', x.leadId),
      auditStmt(db, s.username, action, 'Lead', x.leadId, Object.assign({ response: x.response, rowVersion: after.RowVersion, requestId }, crm !== before.CRM ? { crmFrom: before.CRM, crmTo: crm } : {}, detailChanges(before, after)), stamp)
    ];
    return { result: { success: true, leadId: x.leadId }, statements: list,
      onConflict: async () => {
        const latest = await leadById(db, x.leadId);
        if (latest && s.role === 'CRM' && latest.CRM !== s.teamMemberName && !isPoolRow(latest)) fail(takenMessage(latest.CRM));
        return conflictResult(latest);
      },
      onDuplicate: details ? async () => duplicateResult(s, await leadByMobile(db, details.mobile)) : null };
  });
}
/**
 * ❄ Cold me daalo / ✅ Chalu karo.
 * Cold: customer kisi call list me nahi aata (follow-up hat jata hai). CRM apne customer (ya naya bina-call customer) ko; owner kisi ko bhi.
 * Chalu: pehle call hui ho to aaj ki follow-up (turant CRM ki list me), warna wapas "pehli call baaki" me.
 * Customer khud dobara form / WhatsApp bhare, ya CRM uski call save kare, to wo apne aap chalu ho jata hai.
 */
export async function setLeadCold(env, s, payload, requestId) {
  const db = env.DB, cold = !!(payload && payload.cold), x = { leadId: String((payload && payload.leadId) || ''), version: Number(payload && payload.knownRowVersion), cold };
  if (!x.leadId) fail('Missing lead.');
  requireVersion(x);
  return operation(env, s, cold ? 'COLD_ON' : 'REOPEN', requestId, x, async () => {
    const row = await leadById(db, x.leadId);
    if (!row) fail('Lead not found.');
    const pool = isPoolRow(row);
    if (s.role === 'CRM' && row.CRM !== s.teamMemberName && !pool) fail(takenMessage(row.CRM));
    requireLeadAccess(s, row.CRM, pool);
    if (Number(row.RowVersion) !== x.version) return { early: conflictResult(row) };
    const isCold = String(row.Status || '') === 'closed' && String(row.NextActionType || '') === COLD_ACTION;
    if (cold && String(row.Status || '') === 'closed' && !isCold) fail('Ye customer pehle se band hai (No Requirement) — cold me daalne ki zarurat nahi.');
    if (!cold && String(row.Status || '') !== 'closed') fail('Ye customer pehle se chalu hai.');
    const stamp = new Date().toISOString(), before = pick(row);
    const after = Object.assign({}, before, { LastUpdatedAt: stamp, LastUpdatedBy: s.username, RowVersion: Number(before.RowVersion) + 1 });
    if (cold) Object.assign(after, { Status: 'closed', NextActionType: COLD_ACTION, NextFollowupAt: '', CRM: pool && s.teamMemberName ? s.teamMemberName : before.CRM });
    else if (before.LastCallAt) Object.assign(after, { Status: 'callback', NextActionType: 'Call', NextFollowupAt: stamp });
    else Object.assign(after, { Status: 'fresh', NextActionType: '', NextFollowupAt: '' });
    return {
      result: { success: true, leadId: x.leadId, cold },
      statements: [...leadUpdate(db, before, after, requestId), stmt(db, 'DELETE FROM LeadClaims WHERE LeadID=?', x.leadId),
        auditStmt(db, s.username, cold ? 'COLD_ON' : (isCold ? 'COLD_OFF' : 'REOPEN'), 'Lead', x.leadId, { rowVersion: after.RowVersion, requestId, crm: after.CRM, was: isCold ? 'Cold' : String(row.Disposition || '') }, stamp)],
      onConflict: async () => conflictResult(await leadById(db, x.leadId))
    };
  });
}
export async function saveCallOutcome(env, s, payload, requestId) {
  if (!payload || !payload.leadId) fail('Missing lead.');
  const x = callInput(payload); requireVersion(x);
  if (!Object.prototype.hasOwnProperty.call(RESPONSE_TO_STATUS, x.response)) fail('Select a valid customer response.');
  return callSave(env, s, x, requestId, 'SAVE_CALL', null);
}
export async function saveLegacyDetailsAndCall(env, s, payload, requestId) {
  if (!payload || !payload.leadId) fail('Missing lead.');
  const details = leadInput(payload);
  if (!payload.call) fail('Missing call response.');
  const x = callInput(Object.assign({}, payload.call, { leadId: payload.leadId, knownRowVersion: payload.knownRowVersion })); requireVersion(x);
  if (!Object.prototype.hasOwnProperty.call(RESPONSE_TO_STATUS, x.response)) fail('Select a valid customer response.');
  return callSave(env, s, x, requestId, 'LEGACY_DETAILS_CALL', details);
}

export async function saveCustomerVisit(env, s, p, requestId) {
  const db = env.DB;
  p = p || {};
  const x = { leadId: String(p.leadId || ''), visitId: String(p.visitId || ''), version: Number(p.version) || 0, status: String(p.status || ''), date: String(p.date || ''), note: text(p.note, 'Visit note', 3000) };
  return operation(env, s, 'SAVE_VISIT', requestId, x, async () => {
    const row = await leadById(db, x.leadId);
    if (!row) fail('Lead not found.');
    requireLeadAccess(s, row.CRM, isPoolRow(row));
    // "New visit" khola par customer ki ek visit pehle se pending hai: nayi visit banane ki jagah wahi pending visit update ho
    // (jaise Cancelled / Done / nayi date) — pehle yahan error aata tha "already has a pending visit".
    const pending = x.visitId ? null : await first(db, "SELECT * FROM Visits WHERE LeadID=? AND Status IN ('Planned','Rescheduled') ORDER BY PlannedDate DESC LIMIT 1", x.leadId);
    const old = x.visitId ? await first(db, 'SELECT * FROM Visits WHERE ID=?', x.visitId) : pending;
    if (x.visitId && !old) fail('Visit not found.');
    if (old && !pending && (old.LeadID !== x.leadId || Number(old.Version) !== x.version)) fail('Visit changed. Refresh visits and reopen it.');
    if (pending && x.status === 'Planned' && x.date && x.date !== visitDay(pending.PlannedDate)) x.status = 'Rescheduled';
    if (!['Planned', 'Rescheduled', 'Done', 'Cancelled', 'Converted'].includes(x.status)) fail('Choose a visit status.');
    if (x.date) reportDate(x.date, 'Visit date');
    if (['Planned', 'Rescheduled'].includes(x.status) && !x.date) fail('Enter the confirmed visit date.');
    if (['Planned', 'Rescheduled'].includes(x.status) && x.date < dayKey(new Date())) fail('Planned visit date cannot be in the past.');
    if (!old && x.status === 'Rescheduled') fail('Create a planned visit first.');
    if (old && (['Cancelled', 'Converted'].includes(old.Status) || (old.Status === 'Done' && x.status !== 'Converted'))) fail('This visit is finished. Done visits can only be marked Converted after purchase.');
    if (old && old.Status === 'Done') x.date = visitDay(old.PlannedDate);
    if (!old && (await all(db, "SELECT 1 FROM Visits WHERE LeadID=? AND Status IN ('Planned','Rescheduled')", x.leadId)).length) fail('This customer already has a pending visit. Update that visit.');
    const stamp = new Date().toISOString();
    const visit = { ID: old ? old.ID : uuid(), LeadID: x.leadId, CRM: row.CRM, PlannedDate: x.date || (old && visitDay(old.PlannedDate)) || '', Status: x.status,
      ActualAt: ['Done', 'Converted'].includes(x.status) ? ((old && old.ActualAt) || stamp) : '', Note: x.note, Version: old ? Number(old.Version) + 1 : 1, UpdatedAt: stamp, UpdatedBy: s.username };
    const before = pick(row), after = Object.assign({}, before, { RowVersion: Number(before.RowVersion) + 1, LastUpdatedAt: stamp, LastUpdatedBy: s.username });
    const list = [...leadUpdate(db, before, after, requestId)];
    if (old) { const { ID, ...rest } = visit; list.push(updateStmt(db, 'Visits', rest, 'ID=? AND Version=?', ID, Number(old.Version)), guardStmt(db, 'EXISTS (SELECT 1 FROM Visits WHERE ID=? AND Version=? AND UpdatedAt=?)', ID, visit.Version, stamp)); }
    else list.push(insertStmt(db, 'Visits', visit));
    list.push(auditStmt(db, s.username, 'SAVE_VISIT', 'Lead', x.leadId, { before: old, after: visit, requestId }, stamp));
    return { result: { success: true, leadId: x.leadId }, statements: list, onConflict: async () => fail('Visit changed. Refresh visits and reopen it.') };
  });
}

/* ---------------- Owner: pura hisaab (read only) ---------------- */

/**
 * One clear summary for the owner: how many numbers, how many called, how many
 * call entries, where every customer stands, per CRM, and how the uploaded list
 * matches the app. Only counts are read (SQL does the adding up); nothing changes.
 * Loaded only when the owner opens the dashboard, never in the background.
 */
export async function getOwnerSummary(env, s) {
  requireOwner(s);
  const db = env.DB, nowIso = new Date().toISOString(), [ta, tb] = dayRangeUtc(dayKey(new Date()), dayKey(new Date()));
  const [leadsAgg, crmRows, srcRows, callAgg, callCrm, teamRows, list, listMissing, repeats] = await Promise.all([
    first(db, `SELECT COUNT(*) AS total,
        SUM(CASE WHEN COALESCE(LastCallAt,'')<>'' THEN 1 ELSE 0 END) AS called,
        SUM(CASE WHEN Status='interested' THEN 1 ELSE 0 END) AS interested,
        SUM(CASE WHEN Status='callback' THEN 1 ELSE 0 END) AS callback,
        SUM(CASE WHEN Status='visit' THEN 1 ELSE 0 END) AS visit,
        SUM(CASE WHEN Status='closed' THEN 1 ELSE 0 END) AS closed,
        SUM(CASE WHEN Status<>'closed' AND COALESCE(NextFollowupAt,'')<>'' AND NextFollowupAt<=? THEN 1 ELSE 0 END) AS overdue,
        SUM(CASE WHEN Status<>'closed' AND NextFollowupAt>? THEN 1 ELSE 0 END) AS future,
        SUM(CASE WHEN Status<>'closed' AND COALESCE(NextFollowupAt,'')='' AND COALESCE(LastCallAt,'')<>'' THEN 1 ELSE 0 END) AS noFollowup
      FROM Leads`, nowIso, nowIso),
    all(db, `SELECT CRM AS crm, COUNT(*) AS total,
        SUM(CASE WHEN Status<>'closed' THEN 1 ELSE 0 END) AS open,
        SUM(CASE WHEN Status<>'closed' AND COALESCE(NextFollowupAt,'')<>'' AND NextFollowupAt<=? THEN 1 ELSE 0 END) AS overdue,
        SUM(CASE WHEN Status='closed' THEN 1 ELSE 0 END) AS closed
      FROM Leads GROUP BY CRM`, nowIso),
    all(db, 'SELECT Source AS source, COUNT(*) AS n FROM Leads GROUP BY Source ORDER BY n DESC'),
    first(db, `SELECT COUNT(*) AS entries, SUM(CASE WHEN CallDate>=? AND CallDate<? THEN 1 ELSE 0 END) AS today FROM CallLog`, ta, tb),
    all(db, `SELECT CRM AS crm, COUNT(*) AS entries, SUM(CASE WHEN CallDate>=? AND CallDate<? THEN 1 ELSE 0 END) AS today FROM CallLog GROUP BY CRM`, ta, tb),
    all(db, 'SELECT Name, Active FROM Team'),
    first(db, `SELECT COUNT(*) AS rows, COUNT(DISTINCT CASE WHEN ValidMobile=1 THEN Mobile END) AS unique_,
        SUM(CASE WHEN ValidMobile=1 THEN 0 ELSE 1 END) AS invalid, COUNT(DISTINCT BatchID) AS uploads FROM LegacyImportRows`),
    all(db, `SELECT DISTINCT r.Mobile AS mobile, g.ID AS reviewId, g.Status AS reviewStatus FROM LegacyImportRows r
        LEFT JOIN LegacyReview g ON g.Mobile=r.Mobile
        WHERE r.ValidMobile=1 AND r.Mobile NOT IN (SELECT Mobile FROM Leads) LIMIT 50`),
    first(db, `SELECT COUNT(*) AS n FROM (SELECT Mobile FROM LegacyImportRows WHERE ValidMobile=1 GROUP BY Mobile HAVING COUNT(*)>1)`)
  ]);
  const num = v => Number(v) || 0;
  const active = new Map(teamRows.map(t => [String(t.Name), Number(t.Active) === 1]));
  const calls = new Map(callCrm.map(c => [String(c.crm || ''), c]));
  const crms = new Set([...crmRows.map(r => String(r.crm || '')), ...callCrm.map(c => String(c.crm || ''))]);
  const perCrm = [...crms].map(name => {
    const r = crmRows.find(x => String(x.crm || '') === name) || {}, c = calls.get(name) || {};
    return { crm: name || '(CRM khaali)', active: active.get(name) === true, total: num(r.total), open: num(r.open), overdue: num(r.overdue), closed: num(r.closed), callEntries: num(c.entries), callsToday: num(c.today) };
  }).sort((a, b) => b.total - a.total || b.callEntries - a.callEntries);

  // Uploaded list numbers that are not a customer under the same number: explain why.
  const missing = [];
  for (const m of listMissing) {
    const item = { mobile: m.mobile, reason: 'App mein customer nahi bana', now: '' };
    if (m.reviewId && m.reviewStatus === 'pending') item.reason = 'Legacy Review mein pending hai (CALL NOW nahi dabaya)';
    else if (m.reviewId && ['active', 'existing'].includes(m.reviewStatus)) {
      const recId = 'REC-' + await sha256Hex(String(m.reviewId), 'legacy-recovered-lead-v1');
      const lead = await first(db, 'SELECT Name, Mobile, CRM FROM Leads WHERE ID=?', recId);
      if (lead) { item.reason = 'CRM ne call ke time number badal diya'; item.now = lead.Mobile + ' — ' + (lead.Name || '') + ' (' + lead.CRM + ')'; }
    } else if (m.reviewId) item.reason = 'Legacy Review mein "' + m.reviewStatus + '" chuna gaya';
    missing.push(item);
  }
  const unique = num(list && list.unique_), inApp = unique - missing.length;
  const changed = missing.filter(x => x.now).length;
  return {
    asOf: fmtDateTime(new Date()),
    customers: { total: num(leadsAgg.total), called: num(leadsAgg.called), neverCalled: num(leadsAgg.total) - num(leadsAgg.called) },
    calls: { entries: num(callAgg.entries), today: num(callAgg.today) },
    status: { interested: num(leadsAgg.interested), callback: num(leadsAgg.callback), visit: num(leadsAgg.visit), closed: num(leadsAgg.closed) },
    followup: { overdue: num(leadsAgg.overdue), future: num(leadsAgg.future), missing: num(leadsAgg.noFollowup) },
    perCrm,
    sources: srcRows.map(r => ({ source: r.source || '(khaali)', n: num(r.n) })),
    list: { uploads: num(list && list.uploads), rows: num(list && list.rows), repeatedNumbers: num(repeats && repeats.n), repeatRows: num(list && list.rows) - num(list && list.invalid) - unique,
      invalid: num(list && list.invalid), unique, inApp, changed, notInApp: missing.length - changed, missing,
      outsideList: num(leadsAgg.total) - inApp - changed }
  };
}

/*
 * "Saare number kahan hai" — har customer kis haal me hai aur CRM ke panel pe aayega ya nahi.
 * Ek hi chhoti SQL (sirf ginti) — dashboard pe kholne par hi chalti hai.
 */
const ROT_CRM_OK = "CRM IN (SELECT TeamMemberName FROM Users WHERE Role='CRM' AND Active=1 AND COALESCE(TeamMemberName,'')<>'')";
const ROT_POOL = "Status<>'closed' AND COALESCE(LastCallAt,'')='' AND COALESCE(NextFollowupAt,'')=''";
const ROT_WHERE = {
  naye: ROT_POOL,
  abhi: `Status<>'closed' AND COALESCE(NextFollowupAt,'')<>'' AND NextFollowupAt<=?1 AND ${ROT_CRM_OK}`,
  aage: `Status<>'closed' AND NextFollowupAt>?1 AND ${ROT_CRM_OK}`,
  noDate: "Status<>'closed' AND COALESCE(NextFollowupAt,'')='' AND COALESCE(LastCallAt,'')<>''",
  noCrm: `Status<>'closed' AND COALESCE(NextFollowupAt,'')<>'' AND NOT (${ROT_CRM_OK})`,
  band: "Status='closed'"
};
export async function getRotation(env, s) {
  requireOwner(s);
  const db = env.DB, now = new Date(), nowIso = now.toISOString(), wk = new Date(now.getTime() - 7 * 86400000).toISOString();
  const sum = k => `SUM(CASE WHEN ${ROT_WHERE[k]} THEN 1 ELSE 0 END) AS ${k}`;
  const [a, held, crms, firstWeek] = await Promise.all([
    first(db, `SELECT COUNT(*) AS total, ${Object.keys(ROT_WHERE).map(sum).join(', ')},
        MIN(CASE WHEN ${ROT_POOL} THEN CreatedAt END) AS oldest,
        SUM(CASE WHEN ${ROT_POOL} AND CreatedAt<?2 THEN 1 ELSE 0 END) AS old7
      FROM Leads`, nowIso, wk),
    first(db, 'SELECT COUNT(*) AS n FROM LeadClaims WHERE Until>?', now.getTime()),
    all(db, "SELECT TeamMemberName AS n FROM Users WHERE Role='CRM' AND Active=1 AND COALESCE(TeamMemberName,'')<>''"),
    first(db, 'SELECT COUNT(*) AS n FROM (SELECT LeadID FROM CallLog GROUP BY LeadID HAVING MIN(CallDate)>=?)', wk)
  ]);
  const n = v => Number(v) || 0, out = { total: n(a.total), held: n(held.n), crms: [...new Set(crms.map(r => String(r.n)))], firstWeek: n(firstWeek.n), old7: n(a.old7), oldest: a.oldest ? fmtDateTime(toIso(a.oldest)) : '', asOf: fmtDateTime(nowIso) };
  Object.keys(ROT_WHERE).forEach(k => { out[k] = n(a[k]); });
  out.oldestDays = a.oldest ? Math.floor((now - new Date(toIso(a.oldest))) / 86400000) : 0;
  out.other = out.total - Object.keys(ROT_WHERE).reduce((t, k) => t + out[k], 0);
  return out;
}
export async function getRotationList(env, s, which) {
  requireOwner(s);
  which = String(which || '');
  if (!ROT_WHERE[which]) fail('Ye list nahi mili.');
  const nowIso = new Date().toISOString();
  const order = which === 'naye' ? 'CAST(Score AS REAL) DESC, CreatedAt, ID' : (which === 'abhi' || which === 'aage' || which === 'noCrm') ? 'NextFollowupAt' : 'LastCallAt DESC';
  const rows = await all(env.DB, `SELECT ID, Name, Mobile, CRM, Disposition, LastCallAt, NextFollowupAt, CreatedAt, Note FROM Leads WHERE ${ROT_WHERE[which]} ORDER BY ${order} LIMIT 1001`, ...(ROT_WHERE[which].includes('?1') ? [nowIso] : []));
  const list = rows.slice(0, 1000).map((l, i) => ({
    id: String(l.ID), name: l.Name || '', mobile: l.Mobile || '', crm: l.CRM || '', response: l.Disposition || '',
    lastCall: l.LastCallAt ? fmtDateTime(toIso(l.LastCallAt)) : '', nextDisplay: l.NextFollowupAt ? fmtDateTime(toIso(l.NextFollowupAt)) : '',
    created: l.CreatedAt ? fmtDateTime(toIso(l.CreatedAt)) : '', note: l.Note || '', line: which === 'naye' ? i + 1 : 0
  }));
  return { which, total: list.length, rows: list, cut: rows.length > 1000 };
}

/*
 * "Number dusre CRM ko do": jin customers pe kai din se call nahi hui (follow-up ka time nikle X din ho gaye,
 * ya call hui par agli date nahi daali) — owner chun ke kisi chalu CRM ko de sakta hai.
 * Naye (kabhi call nahi hui) number yahan nahi aate: wo pehle se sab CRM ki common line me hai.
 */
const STALE_SQL = `Status<>'closed' AND COALESCE(CRM,'')<>'' AND (
    (COALESCE(NextFollowupAt,'')<>'' AND MAX(NextFollowupAt, COALESCE(LastCallAt,''))<=?1)
    OR (COALESCE(NextFollowupAt,'')='' AND COALESCE(LastCallAt,'')<>'' AND LastCallAt<=?1))`;
export async function getStaleCustomers(env, s, crm, days) {
  requireOwner(s);
  days = Math.max(0, Math.min(365, Math.floor(Number(days) || 0)));
  crm = String(crm || '').trim();
  const now = Date.now(), cut = new Date(now - days * 86400000).toISOString();
  const [counts, rows, team] = await Promise.all([
    all(env.DB, `SELECT CRM AS crm, COUNT(*) AS n FROM Leads WHERE ${STALE_SQL} GROUP BY CRM ORDER BY n DESC`, cut),
    crm ? all(env.DB, `SELECT ID, Name, Mobile, CRM, Disposition, LastCallAt, NextFollowupAt, Note FROM Leads WHERE ${STALE_SQL} AND CRM=?2 ORDER BY MAX(COALESCE(NextFollowupAt,''), COALESCE(LastCallAt,'')) LIMIT 1001`, cut, crm) : Promise.resolve([]),
    activeTeam(env.DB)
  ]);
  const list = rows.slice(0, 1000).map(l => {
    const nx = toIso(l.NextFollowupAt), lc = toIso(l.LastCallAt), since = nx && lc ? (nx > lc ? nx : lc) : nx || lc;
    return { id: String(l.ID), name: l.Name || '', mobile: l.Mobile || '', crm: l.CRM || '', response: l.Disposition || '',
      lastCall: lc ? fmtDateTime(lc) : '', nextDisplay: nx ? fmtDateTime(nx) : '', noDate: !nx,
      lateDays: since ? Math.max(0, Math.floor((now - Date.parse(since)) / 86400000)) : 0, note: l.Note || '' };
  });
  return { crm, days, counts: counts.map(c => ({ crm: String(c.crm || ''), n: Number(c.n) || 0, active: team.includes(String(c.crm || '')) })), team, rows: list, total: list.length, cut: rows.length > 1000 };
}
export async function updateCustomersCrm(env, s, payload, requestId) {
  requireOwner(s);
  const p = payload || {};
  const to = String(p.to || '').trim();
  const ids = [...new Set((Array.isArray(p.ids) ? p.ids : []).map(x => String(x || '').trim()).filter(Boolean))];
  if (!ids.length) fail('Pehle customer chuno.');
  if (ids.length > 500) fail('Ek baar me 500 tak customer transfer karo.');
  if (!(await activeTeam(env.DB)).includes(to)) fail('Jis CRM ko dena hai wo chalu CRM chuno.');
  return operation(env, s, 'TRANSFER_SELECTED', requestId, { ids, to, requestId }, async () => {
    const db = env.DB, stamp = new Date().toISOString(), rows = [];
    for (let i = 0; i < ids.length; i += 90) {
      const part = ids.slice(i, i + 90);
      rows.push(...await all(db, `SELECT ID, CRM, Status, NextFollowupAt FROM Leads WHERE ID IN (${part.map(() => '?').join(',')})`, ...part));
    }
    const move = rows.filter(r => String(r.Status || '') !== 'closed' && String(r.CRM || '') !== to);
    const byFrom = {};
    move.forEach(r => { const f = String(r.CRM || '(CRM khaali)'); byFrom[f] = (byFrom[f] || 0) + 1; });
    const statements = [];
    move.forEach(r => {
      const id = String(r.ID);
      // Date khaali ho to aaj ki date daal do — warna naye CRM ke panel pe bhi nahi aayega.
      statements.push(stmt(db, "UPDATE Leads SET CRM=?, NextFollowupAt=CASE WHEN COALESCE(NextFollowupAt,'')='' THEN ? ELSE NextFollowupAt END, RowVersion=RowVersion+1, LastUpdatedAt=?, LastUpdatedBy=?, LastReq='' WHERE ID=? AND COALESCE(Status,'')<>'closed'", to, stamp, stamp, s.username, id));
      statements.push(stmt(db, "UPDATE Visits SET CRM=?, Version=Version+1, UpdatedAt=?, UpdatedBy=? WHERE LeadID=? AND Status IN ('Planned','Rescheduled')", to, stamp, s.username, id));
    });
    if (move.length) statements.push(auditStmt(db, s.username, 'TRANSFER_SELECTED', 'Lead', move.length === 1 ? String(move[0].ID) : move.length + ' customers', { to, from: byFrom, ids: move.map(r => String(r.ID)) }, stamp));
    const skipped = ids.length - move.length;
    return { result: { success: true, moved: move.length, skipped, to, from: byFrom,
      message: move.length + ' customer ab ' + to + ' ke paas hai — uske panel pe abhi dikhenge.' + (skipped ? ' ' + skipped + ' customer chhod diye (band ho chuke ya pehle se ' + to + ' ke paas).' : '') }, statements };
  });
}
