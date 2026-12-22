// Daily MIS test: chhota data, har number haath se gina hua.
import { D1Shim } from './d1shim.js';
import { handle } from '../src/api.js';
import { sha256Hex } from '../src/util.js';
const env = { DB: new D1Shim(new URL('../schema.sql', import.meta.url).pathname), SYNC_KEY: 'test-sync-key-1234567890' };
let ok = 0, bad = 0;
const check = (c, m) => { if (c) { ok++; console.log('ok -', m); } else { bad++; console.log('FAIL -', m); } };
const call = async (name, body) => (await handle(new Request('https://x/api/' + name, { method: 'POST', body: JSON.stringify(body) }), env, name)).json();
const api = async (name, token, ...args) => { const r = await call(name, { token, args }); if (!r.ok) throw new Error(r.error); return r.result; };
const sync = body => call('sync', Object.assign({ key: env.SYNC_KEY }, body));
const istDay = ms => new Date(ms + 19800000).toISOString().slice(0, 10);
const today = istDay(Date.now()), now = Date.now(), H = 3600000, D = 864e5;
const iso = ms => new Date(ms).toISOString();
const so = 's1', sa = 's2', sk = 's3';
await sync({ op: 'append', table: 'Users', headers: ['Username', 'PasswordHash', 'Salt', 'DisplayName', 'Role', 'TeamMemberName', 'Active'],
  rows: [['owner', await sha256Hex('pass1234', so), so, 'Owner', 'Owner', '', true], ['ananya', await sha256Hex('pass1234', sa), sa, 'Ananya', 'CRM', 'Ananya', true], ['khushi', await sha256Hex('pass1234', sk), sk, 'Khushi', 'CRM', 'Khushi', true]] });
await sync({ op: 'append', table: 'Team', headers: ['Name', 'Active'], rows: [['Ananya', true], ['Khushi', true], ['Purani', false]] });
const LH = ['ID', 'Name', 'Mobile', 'City', 'Source', 'Product', 'CRM', 'Status', 'Disposition', 'Score', 'LastCallAt', 'NextActionType', 'NextFollowupAt', 'Note', 'CreatedAt', 'CreatedBy', 'LastUpdatedAt', 'LastUpdatedBy', 'RowVersion'];
const startToday = Date.parse(today + 'T00:00:00+05:30');
const t = h => iso(startToday + h * H);        // aaj ka time
const L = (id, crm, status, next, created) => [id, id, '98100000' + id.slice(1).padStart(2, '0'), 'Delhi', 'WhatsApp', 'Jeans', crm, status, '', 8, '', 'Call', next, '', created, 'owner', '', '', 1];
await sync({ op: 'append', table: 'Leads', headers: LH, rows: [
  L('L1', 'Ananya', 'visit', iso(now + 3 * D), t(1)),          // aaj bana · Hot · future
  L('L2', 'Ananya', 'interested', iso(now + 2 * D), t(1)),     // aaj bana · Warm (price) · quote · future
  L('L3', 'Ananya', 'callback', iso(now + 1 * D), iso(now - 5 * D)), // RNR (sirf not picked)
  L('L4', 'Khushi', 'closed', '', iso(now - 5 * D)),           // Not interested
  L('L5', 'Khushi', 'callback', t(23.9), iso(now - 5 * D)),    // Cold (call later) · follow-up aaj
  L('L6', 'Khushi', 'callback', iso(now - 3 * D), iso(now - 9 * D)), // follow-up pending (pehle ka), aaj call nahi
  L('L7', 'Khushi', 'interested', iso(now + 4 * D), t(0.5)),   // aaj bana, catalogue
  L('L8', 'Khushi', 'closed', iso(now - 3 * D), iso(now - 9 * D)) // band → pending mein nahi
] });
const CH = ['ID', 'LeadID', 'CallDate', 'Response', 'NextActionType', 'NextFollowupAt', 'Note', 'CreatedBy', 'CreatedAt', 'CRM', 'UpdatedAt', 'UpdatedBy'];
const C = (id, lead, at, resp, crm, by) => [id, lead, at, resp, '', '', '', by || '', at, crm, at, ''];
await sync({ op: 'append', table: 'CallLog', headers: CH, rows: [
  C('c1', 'L1', t(0.2), 'Not Picked', 'Ananya'), C('c2', 'L1', t(0.3), 'Visit Scheduled', 'Ananya'),
  C('c3', 'L2', t(0.2), 'Price Poocha', 'Ananya'), C('c4', 'L2', t(0.4), 'Interested', 'Ananya'),
  C('c5', 'L3', t(0.2), 'Not Picked', 'Ananya'), C('c6', 'L3', t(0.25), 'Not Picked', '', 'ananya'),   // CRM khaali → user se Ananya
  C('c7', 'L4', t(0.2), 'Interested', 'Khushi'), C('c8', 'L4', t(0.3), 'No Requirement', 'Khushi'),
  C('c9', 'L5', t(0.2), 'Call Later', 'Khushi'),
  C('c10', 'L7', t(0.2), 'Catalogue Sent', 'Khushi'),
  C('c11', 'L2', t(0.5), 'Catalogue Sent', 'Khushi'),          // L2 ko Khushi ne bhi call kiya
  C('c12', 'L6', iso(startToday - 2 * D), 'Interested', 'Khushi') // purani date — gini nahi jaayegi
] });
await sync({ op: 'append', table: 'CRM Visits', headers: ['ID', 'LeadID', 'CRM', 'PlannedDate', 'Status', 'ActualAt', 'Note', 'Version', 'UpdatedAt', 'UpdatedBy'], rows: [
  ['v1', 'L1', 'Ananya', today, 'Converted', t(0.6), '', 2, t(0.6), 'ananya'],
  ['v2', 'L5', 'Khushi', today, 'Converted', iso(startToday - 3 * D), '', 2, iso(startToday - 3 * D), 'k'],   // purana order
  ['v3', 'L7', 'Khushi', today, 'Done', t(0.6), '', 2, t(0.6), 'k']
] });
const owner = (await call('login', { args: ['owner', 'pass1234'] })).result.token;
const ananya = (await call('login', { args: ['ananya', 'pass1234'] })).result.token;
const m = await api('getDailyMis', owner, today, today);
const B = n => m.blocks.find(b => b.name === n) || {};
const T = B('Total'), A = B('Ananya'), K = B('Khushi');
console.log(JSON.stringify(m.blocks));
const exp = (b, o, who) => Object.keys(o).forEach(k => check(b[k] === o[k], who + ' ' + k + ' = ' + o[k] + ' (mila ' + b[k] + ')'));
exp(T, { newLeads: 3, called: 6, rnr: 1, connected: 5, hot: 1, warm: 2, cold: 1, quote: 1, catalogue: 2, notInterested: 1, orders: 1, followToday: 1, followPending: 1, future: 3 }, 'Total');
exp(A, { newLeads: 2, called: 3, rnr: 1, connected: 2, hot: 1, warm: 1, cold: 0, quote: 1, catalogue: 0, notInterested: 0, orders: 1, future: 2, followToday: 0 }, 'Ananya');
exp(K, { newLeads: 1, called: 4, rnr: 0, connected: 4, hot: 0, warm: 2, cold: 1, catalogue: 2, notInterested: 1, orders: 0, followToday: 1, followPending: 1, future: 2 }, 'Khushi');
check(!m.blocks.some(b => b.name === 'Purani'), 'band CRM jiska kuch nahi, wo nahi dikhta');
// PDF ka "Abhi kya atka hai": alag se 2 naye customer (1 purana), 1 bahut late, 2 atki visit
{
  await sync({ op: 'append', table: 'Leads', headers: LH, rows: [
    L('L20', 'Ananya', 'fresh', '', iso(now - 5 * D)), L('L21', 'Khushi', 'fresh', '', iso(now - 1000)), L('L22', 'Khushi', 'callback', iso(now - 9 * D), iso(now - 12 * D))] });
  await sync({ op: 'append', table: 'CRM Visits', headers: ['ID', 'LeadID', 'CRM', 'PlannedDate', 'Status', 'ActualAt', 'Note', 'Version', 'UpdatedAt', 'UpdatedBy'], rows: [
    ['w1', 'L20', 'Ananya', istDay(now - 2 * D), 'Planned', '', '', 1, t(0), 'a'], ['w2', 'L21', 'Khushi', istDay(now - 1 * D), 'Rescheduled', '', '', 1, t(0), 'k'],
    ['w3', 'L22', 'Khushi', today, 'Planned', '', '', 1, t(0), 'k'], ['w4', 'L6', 'Khushi', istDay(now - 3 * D), 'Cancelled', '', '', 1, t(0), 'k']] });
  const g = await api('getDailyMis', owner, today, today), P = n => g.backlog.find(b => b.name === n) || {};
  exp(P('Total'), { fresh: 2, freshOld: 1, late: 2, late7: 1, today: 1, visitStuck: 2 }, 'Atka Total');
  exp(P('Ananya'), { fresh: 1, freshOld: 1, late: 0, late7: 0, visitStuck: 1 }, 'Atka Ananya');
  exp(P('Khushi'), { fresh: 1, freshOld: 0, late: 2, late7: 1, today: 1, visitStuck: 1 }, 'Atka Khushi');
  const gt = g.blocks.find(b => b.name === 'Total');
  check(P('Total').late === gt.followPending && P('Total').today === gt.followToday, 'Atka late / aaj = MIS Follow-up Pending / Today');
  for (const id of ['L20', 'L21', 'L22']) await env.DB.prepare('DELETE FROM Leads WHERE ID=?').bind(id).run();
  for (const id of ['w1', 'w2', 'w3', 'w4']) await env.DB.prepare('DELETE FROM Visits WHERE ID=?').bind(id).run();
}
const r = await call('getDailyMis', { token: ananya, args: [today, today] });
check(!r.ok, 'CRM ko MIS nahi milta (sirf owner)');
const ex = await api('getDashboardExcelData', owner, today, today, today, today);
check(ex.mis && ex.mis.blocks.length === m.blocks.length, 'Excel data mein MIS bhi aata hai');
// Price Poocha response save hota hai
const lead = (await api('getCustomerProfile', ananya, 'L3')).lead;
const sv = await api('saveCallOutcome', ananya, { leadId: 'L3', knownRowVersion: lead.rowVersion, response: 'Price Poocha', nextActionType: 'Call', nextFollowupAt: iso(now + D), note: 'rate poocha' }, 'req-mis-000001');
check(sv.success && (await api('getCustomerProfile', ananya, 'L3')).lead.status === 'interested', 'Price Poocha save → status interested');
const m2 = await api('getDailyMis', owner, today, today);
check(m2.blocks.find(b => b.name === 'Total').quote === 2 && m2.blocks.find(b => b.name === 'Total').rnr === 0, 'Price Poocha ke baad Quote 2, RNR 0');
// ---- Naya Owner Dashboard: getOwnerHome + getOwnerList ----
// L2 ko kal bhi call hui thi → purana; baaki naye
await sync({ op: 'append', table: 'CallLog', headers: CH, rows: [C('c13', 'L2', iso(startToday - 1 * D + 5 * H), 'Interested', 'Ananya')] });
const h = await api('getOwnerHome', owner, today, today);
const ht = h.mis.find(b => b.name === 'Total');
check(h.entries === 12 && ht.called === 6, 'Home: entries 12, called 6 (mila ' + h.entries + '/' + ht.called + ')');
check(h.newOld.purane.called === 1 && h.newOld.naye.called === 5, 'Naye 5 + purane 1 = called 6 (mila ' + h.newOld.naye.called + '/' + h.newOld.purane.called + ')');
check(h.newOld.purane.interested === 1 && h.newOld.naye.rnr === 0, 'Purane L2 interested, RNR 0 (L3 ab Price Poocha)');
const a2 = h.crmCalls.find(x => x.crm === 'Ananya');
check(a2 && a2.called === 3 && a2.entries === 7, 'CRM-wise: Ananya 3 customer, 7 entry (mila ' + (a2 && a2.called) + '/' + (a2 && a2.entries) + ')');
const keys = [['called', ht.called], ['connected', ht.connected], ['rnr', ht.rnr], ['hot', ht.hot], ['warm', ht.warm], ['cold', ht.cold], ['quote', ht.quote], ['catalogue', ht.catalogue], ['future', ht.future], ['notint', ht.notInterested], ['naye', h.newOld.naye.called], ['purane', h.newOld.purane.called]];
for (const [k, n] of keys) { const l = await api('getOwnerList', owner, k, '', today, today); check(l.total === n, 'List "' + k + '" = number ' + n + ' (mila ' + l.total + ')'); }
const late = await api('getOwnerList', owner, 'late', '', today, today);
check(late.total === ht.followPending, 'Late list = Follow-up Pending ' + ht.followPending + ' (mila ' + late.total + ')');
const ft = await api('getOwnerList', owner, 'followToday', '', today, today);
check(ft.total === ht.followToday, 'Aaj baaki list = Follow-up Today ' + ht.followToday);
const nl = await api('getOwnerList', owner, 'newLeads', '', today, today);
check(nl.total === ht.newLeads, 'New Leads list = ' + ht.newLeads);
const st = await api('getOwnerList', owner, 'status', 'closed', today, today);
check(st.total === 2, 'Band customer list = 2');
const kc = await api('getOwnerList', owner, 'crm', 'Khushi', today, today);
check(kc.total === 4, 'Khushi ki calls list = 4 customer (mila ' + kc.total + ')');
const nr = (await api('getOwnerList', owner, 'notint', '', today, today)).rows[0];
check(nr && nr.name === 'L4' && nr.response === 'No Requirement', 'List row me naam + aaj ka jawab');
const bad2 = await call('getOwnerList', { token: ananya, args: ['called', '', today, today] });
check(!bad2.ok, 'CRM ko owner list nahi milti');
const bad3 = await call('getOwnerList', { token: owner, args: ['xyz', '', today, today] });
check(!bad3.ok, 'Galat list ka naam mana');
const ml = await api('getMisLists', owner, today, today);
const mt = ml.mis;
check(ml.lists.warm.length === mt.warm && ml.lists.rnr.length === mt.rnr && ml.lists.late.length === mt.followPending && ml.lists.orders.length === mt.orders && ml.lists.newLeads.length === mt.newLeads, 'PDF lists = MIS numbers (warm/rnr/late/orders/newLeads)');
const od = await api('getOwnerList', owner, 'orders', '', today, today);
check(od.total === mt.orders && od.rows[0] && od.rows[0].response === 'Maal liya', 'Orders list = ' + mt.orders + ', jawab "Maal liya"');
const nd = await api('getOwnerList', owner, 'noDate', '', today, today);
check(nd.total === 0, 'Date nahi daali list = 0');
// ---------- Purani list ka milaan: har dabbe ke number = summary ke number ----------
await sync({ op: 'append', table: 'LegacyReview', headers: ['ID', 'Name', 'Mobile', 'RowsFound', 'LastKnownDisposition', 'LastKnownDate', 'Details', 'Status'],
  rows: [['LEG-P', 'Pending Wala', '9999900001', 1, '', '', '[]', 'pending'], ['LEG-C', 'Badla Wala', '9999900002', 1, '', '', '[]', 'active']] });
const recId = 'REC-' + await sha256Hex('LEG-C', 'legacy-recovered-lead-v1');
await sync({ op: 'append', table: 'Leads', headers: LH, rows: [[recId, 'Badla Wala', '9888800002', 'Delhi', 'Legacy Import', 'Jeans', 'Ananya', 'callback', '', 8, '', 'Call', iso(now + D), '', iso(now - D), 'owner', '', '', 1]] });
const IR = ['RecordKey', 'BatchID', 'CSVRow', 'Mobile', 'Name', 'Disposition', 'SourceDate', 'ValidMobile', 'Issue', 'RawJSON'];
await sync({ op: 'append', table: 'LegacyImportRows', headers: IR, rows: [
  ['k1', 'B1', 1, '9810000001', 'L1', '', '', true, '', ''], ['k2', 'B1', 2, '9810000002', 'L2', '', '', true, '', ''], ['k3', 'B1', 3, '9810000002', 'L2', '', '', true, '', ''],
  ['k4', 'B1', 4, '9999900001', 'Pending Wala', '', '', true, '', ''], ['k5', 'B1', 5, '9999900002', 'Badla Wala', '', '', true, '', ''], ['k6', 'B1', 6, '12345', 'Galat', '', '', false, 'bad', ''] ] });
const sumL = (await api('getOwnerSummary', owner)).list;
const mm = {};
for (const w of ['inApp', 'outside', 'changed', 'missing']) mm[w] = await api('getListMilaan', owner, w);
check(sumL.inApp === 2 && mm.inApp.total === 2 && mm.inApp.rows.every(r => ['9810000001', '9810000002'].includes(r.mobile)), 'Milaan: list se app me = 2 number');
check(sumL.changed === 1 && mm.changed.total === 1 && mm.changed.rows[0].mobile === '9888800002' && /9999900002/.test(mm.changed.rows[0].flag), 'Milaan: number badla = 1 (purana → naya dikhta hai)');
check(sumL.notInApp === 1 && mm.missing.total === 1 && mm.missing.rows[0].mobile === '9999900001' && /pending/.test(mm.missing.rows[0].flag), 'Milaan: app me nahi aaye = 1 (wajah ke saath)');
check(mm.outside.total === sumL.outsideList && mm.outside.total === 6 && !mm.outside.rows.some(r => r.id === recId), 'Milaan: list ke alawa naye = ' + sumL.outsideList);
const bad4 = await call('getListMilaan', { token: ananya, args: ['inApp'] });
check(!bad4.ok, 'CRM ko milaan list nahi milti');
const srcs = (await api('getOwnerSummary', owner)).sources;
let srcOk = true;
for (const x of srcs) { const r = await api('getSourceList', owner, x.source); if (r.total !== x.n) srcOk = false; }
check(srcs.length >= 2 && srcOk, 'Har source ki list ka count = chart ka number (' + srcs.map(x => x.source + ' ' + x.n).join(', ') + ')');
check(!(await call('getSourceList', { token: ananya, args: ['WhatsApp'] })).ok, 'CRM ko source list nahi milti');
const lv = await api('getLiveToday', owner);
const srcAll = (await api('getOwnerSummary', owner)).sources; const allLeadsCount = () => srcAll.reduce((a, x) => a + x.n, 0);
const hm = await api('getOwnerHome', owner, lv.today, lv.today);
check(lv.calls.length === hm.entries && new Set(lv.calls.map(c => c.lead)).size === hm.mis[0].called, 'Live: aaj ki call entry = dashboard (' + lv.calls.length + ')');
const fresh = lv.calls.filter(c => c.fresh).length, uniq = new Set(lv.calls.map(c => c.lead)).size;
check(fresh <= uniq && lv.calls.every(c => typeof c.fresh === 'boolean'), 'Live: naya/purana har call pe (' + fresh + ' naye)');
check(!(await call('getLiveToday', { token: owner, args: ['2999-01-01'] })).ok, 'Live: aage ki date nahi');
const lvf = await api('getLiveToday', owner, '', true);
const fnl = lvf.funnel.total;
check(fnl.every((x, i) => i === 0 || x <= fnl[i - 1]) && fnl[0] === allLeadsCount(), 'Funnel: har step pichhle se chhota/barabar (' + fnl.join(' > ') + ')');
let fOk = true;
for (let st = 0; st <= 6; st++) { const r = await api('getFunnelList', owner, '', '', '', st); if (r.total !== fnl[st] || !r.rows.every(x => 'lastCall' in x)) fOk = false; }
check(fOk, 'Funnel list: har step ki list = funnel number, sabme last call');
const stSum = {}; lvf.funnel.states.forEach(([st, , , n]) => { stSum[st] = (stSum[st] || 0) + n; });
let sOk = Object.values(stSum).reduce((a, b) => a + b, 0) === fnl[0];
for (const st of Object.keys(stSum)) { const r = await api('getStateList', owner, st, '', '', ''); if (r.total !== stSum[st] || !r.rows.every(x => 'lastCall' in x)) sOk = false; }
check(sOk, 'State: har state ki list = bar ka number (' + Object.entries(stSum).map(([k, v]) => (k || 'Pata nahi') + ' ' + v).join(', ') + ')');
check(Array.isArray(lvf.overdue) && lvf.overdue.every(l => l.due && Date.parse(l.due) <= Date.now()), 'Late follow-up list: sabki date nikal chuki (' + lvf.overdue.length + ')');
check(!(await call('getLiveToday', { token: ananya, args: [] })).ok, 'CRM ko Live nahi milta');
// ---------- Shop Visit Done / Product Purchased (call card se) ----------
{
  const t0 = new Date(Date.now() + 19800000).toISOString().slice(0, 10);
  const before = await api('getOwnerHome', owner, t0, t0);
  const ordersBefore = before.mis[0].orders;
  let ld = (await api('getCustomerProfile', ananya, 'L3')).lead;
  const a1 = await api('saveCallOutcome', ananya, { leadId: 'L3', knownRowVersion: ld.rowVersion, response: 'Shop Visit Done', nextActionType: 'Call', nextFollowupAt: iso(now + D), note: 'dukaan aaya' }, 'req-vis-000001');
  const vd = await api('getVisitDashboard', owner, t0, t0);
  const mine = vd.items.filter(v => v.leadId === 'L3' && !String(v.id).startsWith('legacy'));
  check(a1.success && mine.some(v => v.status === 'Done'), 'Shop Visit Done → visit Done ban gayi');
  ld = (await api('getCustomerProfile', ananya, 'L3')).lead;
  const a2 = await api('saveCallOutcome', ananya, { leadId: 'L3', knownRowVersion: ld.rowVersion, response: 'Product Purchased', nextActionType: 'Call', nextFollowupAt: iso(now + 5 * D), note: 'maal liya' }, 'req-vis-000002');
  const vd2 = await api('getVisitDashboard', owner, t0, t0);
  const mine2 = vd2.items.filter(v => v.leadId === 'L3' && !String(v.id).startsWith('legacy'));
  check(a2.success && mine2.length === mine.length && mine2.some(v => v.status === 'Converted'), 'Product Purchased → wahi visit Converted (nayi nahi bani)');
  const after = await api('getOwnerHome', owner, t0, t0);
  check(after.mis[0].orders === ordersBefore + 1, 'Owner dashboard: Orders Confirmed +1 (' + ordersBefore + ' → ' + after.mis[0].orders + ')');
  const lvx = await api('getLiveToday', owner, '', true);
  check(lvx.visits.some(v => v.lead === 'L3' && v.status === 'Converted'), 'Aaj ki calling: Maal liya me dikhta hai');
}

// ---- Visit date nikal gayi: wajah (visit date ke baad ki calls) ----
{
  const vd = istDay(now - 3 * D), before = iso(Date.parse(vd + 'T00:00:00+05:30') - 2 * H), afterAt = k => iso(Date.parse(vd + 'T00:00:00+05:30') + D + k * H);
  await sync({ op: 'append', table: 'Leads', headers: LH, rows: ['W1', 'W2', 'W3'].map((id, i) => { const r = L(id, 'Ananya', 'callback', iso(now + D), iso(now - 9 * D)); r[2] = '977000000' + i; return r; }) });
  await sync({ op: 'append', table: 'CRM Visits', headers: ['ID', 'LeadID', 'CRM', 'PlannedDate', 'Status', 'ActualAt', 'Note', 'Version', 'UpdatedAt', 'UpdatedBy'], rows: [
    ['VW1', 'W1', 'Ananya', vd, 'Planned', '', '', 1, '', ''], ['VW2', 'W2', 'Ananya', vd, 'Planned', '', '', 1, '', ''], ['VW3', 'W3', 'Ananya', vd, 'Rescheduled', '', '', 1, '', '']] });
  await sync({ op: 'append', table: 'CallLog', headers: CH, rows: [
    C('w0', 'W1', before, 'Visit Scheduled', 'Ananya'),
    C('w1', 'W2', afterAt(1), 'Not Picked', 'Ananya'), C('w2', 'W2', afterAt(2), 'Not Picked', 'Ananya'),
    C('w3', 'W3', afterAt(1), 'Not Picked', 'Ananya'), C('w4', 'W3', afterAt(3), 'Call Later', 'Ananya')] });
  const vdsh = await api('getVisitDashboard', ananya, today, today);
  const get = id => vdsh.items.find(v => v.leadId === id);
  check(get('W1').after && get('W1').after.n === 0 && get('W1').after.days === 3, 'visit ke baad koi call nahi (pehle wali call nahi gini)');
  check(get('W2').after.n === 2 && get('W2').after.notPicked === 2, 'visit ke baad 2 baar phone nahi uthaya');
  check(get('W3').after.n === 2 && get('W3').after.notPicked === 1 && get('W3').after.last.resp === 'Call Later', 'baat hui — aakhri response Call Later');
  check(!get('L1') || !get('L1').after || get('L1').date < today, 'sirf nikli hui visit pe wajah');
  const ow = await api('getVisitDashboard', owner, today, today);
  check(ow.items.find(v => v.leadId === 'W2').after.notPicked === 2, 'owner ko bhi wajah dikhti hai');
}
console.log('\n' + ok + ' ok, ' + bad + ' failed');
process.exit(bad ? 1 : 0);
