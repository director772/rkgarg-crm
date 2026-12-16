// Owner Analysis + Team tab test — local SQLite copy of D1.
import { D1Shim } from './d1shim.js';
import { handle } from '../src/api.js';
import { sha256Hex, dayKey } from '../src/util.js';

const env = { DB: new D1Shim(new URL('../schema.sql', import.meta.url).pathname), SYNC_KEY: 'test-sync-key-1234567890' };
let ok = 0, bad = 0;
const check = (c, m) => { if (c) { ok++; console.log('ok -', m); } else { bad++; console.log('FAIL -', m); } };
const call = async (name, body) => (await handle(new Request('https://x/api/' + name, { method: 'POST', body: JSON.stringify(body) }), env, name)).json();
const api = async (name, token, ...args) => { const r = await call(name, { token, args }); if (!r.ok) throw new Error(r.error); return r.result; };
const apiErr = async (name, token, ...args) => { const r = await call(name, { token, args }); return r.ok ? null : r.error; };
const sync = b => call('sync', Object.assign({ key: env.SYNC_KEY }, b));

const H = await sha256Hex('pass1234', 's');
await sync({ op: 'append', table: 'Users', headers: ['Username', 'PasswordHash', 'Salt', 'DisplayName', 'Role', 'TeamMemberName', 'Active'],
  rows: [['owner', H, 's', 'Owner', 'Owner', '', true], ['neha', H, 's', 'Neha', 'CRM', 'Neha', true], ['dimpy', H, 's', 'Dimpy', 'CRM', 'Dimpy', true]] });
await sync({ op: 'append', table: 'Team', headers: ['Name', 'Active'], rows: [['Neha', true], ['Dimpy', true]] });
const now = Date.now(), D = 86400000, iso = ms => new Date(ms).toISOString();
// A: Meta Ad, Neha, bana 2 din pehle, 1 ghante me call (Interested), visit Converted (aaj)
// B: Meta Ad, Neha, bana aaj, abhi call nahi (naya)
// C: Walk-in, Dimpy, bana 40 din pehle, Not Picked, follow-up 20 din late
// D: Walk-in, Dimpy, bana 3 din pehle, No Requirement (band)
// E: Reference, Neha, product "lb cotton", city Jaipur, pincode 302001, follow-up 2 din late
const L = [
  ['A', 'Amit', '9810000001', 'Delhi', 'Meta Ad', 'LB Cotton', 'Neha', 'interested', 'Interested', 8, iso(now - 2 * D + 3600000), 'Call', iso(now + D), '', iso(now - 2 * D), 1, '110006', 'Delhi'],
  ['B', 'Bala', '9810000002', '', 'Meta Ad', '', 'Neha', 'fresh', 'Yet To Call', 8, '', 'Call', '', '', iso(now - 3600000), 1, '', ''],
  ['C', 'Chand', '9810000003', 'Agra', 'Walk-in', 'Jeans', 'Dimpy', 'callback', 'Not Picked', 8, iso(now - 25 * D), 'Call', iso(now - 20 * D), '', iso(now - 40 * D), 1, '', ''],
  ['D', 'Dev', '9810000004', 'Agra', 'Walk-in', 'Jeans', 'Dimpy', 'closed', 'No Requirement', 8, iso(now - 2 * D), 'Close Lead', '', '', iso(now - 3 * D), 1, '', ''],
  ['E', 'Esha', '9810000005', 'jaipur', 'Reference', 'lb cotton', 'Neha', 'interested', 'Price Poocha', 8, iso(now - 5 * D), 'Call', iso(now - 2 * D), '', iso(now - 6 * D), 1, '302001', 'Rajasthan']
];
await sync({ op: 'append', table: 'Leads', headers: ['ID', 'Name', 'Mobile', 'City', 'Source', 'Product', 'CRM', 'Status', 'Disposition', 'Score', 'LastCallAt', 'NextActionType', 'NextFollowupAt', 'Note', 'CreatedAt', 'RowVersion', 'Pincode', 'State'], rows: L });
await sync({ op: 'append', table: 'CallLog', headers: ['ID', 'LeadID', 'CallDate', 'Response', 'NextActionType', 'NextFollowupAt', 'Note', 'CreatedBy', 'CreatedAt', 'CRM'], rows: [
  ['c1', 'A', iso(now - 2 * D + 3600000), 'Interested', 'Call', '', '', 'neha', '', 'Neha'],
  ['c2', 'C', iso(now - 25 * D), 'Not Picked', 'Call', '', '', 'dimpy', '', 'Dimpy'],
  ['c3', 'D', iso(now - 2 * D), 'No Requirement', 'Close Lead', '', '', 'dimpy', '', 'Dimpy'],
  ['c4', 'E', iso(now - 5 * D), 'Price Poocha', 'Call', '', '', 'neha', '', 'Neha']] });
await sync({ op: 'append', table: 'CRM Visits', headers: ['ID', 'LeadID', 'CRM', 'PlannedDate', 'Status', 'ActualAt', 'Note', 'Version', 'UpdatedAt', 'UpdatedBy'],
  rows: [['v1', 'A', 'Neha', dayKey(now), 'Converted', iso(now - 3600000), '', 1, iso(now - 1800000), 'neha']] });
const owner = (await call('login', { args: ['owner', 'pass1234'] })).result.token;
const neha = (await call('login', { args: ['neha', 'pass1234'] })).result.token;
const today = dayKey(now), w7 = dayKey(now - 6 * D);

// security
check(await apiErr('getOwnerAnalysis', neha, w7, today, '', false) === 'Not authorized for this action.', 'CRM analysis nahi dekh sakta');
check(/From date/.test(await apiErr('getOwnerAnalysis', owner, today, w7, '', false) || ''), 'galat date range pe saaf message');

// KPI (pichhle 7 din)
const A = await api('getOwnerAnalysis', owner, w7, today, '', false, true);
check(A.kpi.total === 5 && A.kpi.newLeads === 4 && A.kpi.fresh === 1, 'kul 5, 7 din me naye 4, naya (call nahi) 1: ' + JSON.stringify(A.kpi));
check(A.kpi.called === 3 && A.kpi.baat === 3 && A.kpi.interested === 2 && A.kpi.sold === 1 && A.kpi.came === 1, 'call 3 · baat 3 · interested 2 · aaye 1 · maal 1');
check(A.kpi.late === 2, 'late 2 (C aur E)');
// list = number (har KPI)
for (const k of ['total', 'chalu', 'newLeads', 'called', 'baat', 'interested', 'came', 'sold', 'late', 'dueToday', 'fresh']) {
  const r = await api('getAnalysisList', owner, k, '', w7, today, '', false);
  check(r.total === A.kpi[k], 'list = number: ' + k + ' (' + r.total + ')');
}
// sources / products / cities
const meta = A.sources.find(x => x.key === 'Meta Ad');
check(meta && meta.n === 2 && meta.sold === 1 && meta.conv === 50, 'Meta Ad: 2 lead, 1 ne maal liya (50%)');
const lb = A.products.find(x => x.key === 'lb cotton');
check(lb && lb.n === 2 && lb.label === 'LB Cotton', '"LB Cotton" aur "lb cotton" ek hi product gine');
check(A.cities.some(x => x.key === 'jaipur' && x.label === 'Jaipur' && x.state === 'Rajasthan'), 'city ka naam saaf (Jaipur, Rajasthan)');
check(A.pincodes.length === 2 && A.pinCount === 2, 'pincode wale 2');
const srcList = await api('getAnalysisList', owner, 'source', 'Meta Ad|sold', '', '', '', false);
check(srcList.total === 1 && srcList.rows[0].id === 'A', 'source → maal liya list');
// aging + first call
check(A.aging[1].n === 1 && A.aging[5].n === 0 && A.aging[4].n === 1, 'late kitna purana: 2-3 din = 1, 16-30 din = 1');
const fcTotal = A.first.reduce((a, b) => a + b.n, 0);
check(A.first[6].n === 1 && fcTotal >= 3, 'pehli call: 1 abhi tak nahi hui (B)');
// trend + compare
check(A.trend.length === 12 && A.trend[11].newLeads >= 1, '12 mahine ka trend');
check(A.compare.cur.from.endsWith('-01') && A.compare.prev.to < A.compare.cur.from, 'is mahine vs pichhla mahina');
// CRM filter
const N = await api('getOwnerAnalysis', owner, w7, today, 'Neha', false);
check(N.kpi.total === 3 && N.kpi.called === 2, 'CRM chuna (Neha): sirf uske customer/call');

// Team + target
check(await apiErr('setCallTarget', neha, { all: 50 }) === 'Not authorized for this action.', 'CRM target nahi badal sakta');
await api('setCallTarget', owner, { all: 50, crm: { Neha: 80 } });
const T = await api('getTeamCard', owner, w7, today);
const tn = T.rows.find(r => r.crm === 'Neha'), tdm = T.rows.find(r => r.crm === 'Dimpy');
check(tn && tn.target === 80 && tdm.target === 50, 'target: Neha 80, baaki 50');
check(tn.called === 2 && tn.sold === 1 && tn.late === 1 && tdm.lateOld === 1, 'CRM report card number sahi');
const tl = await api('getAnalysisList', owner, 'team', 'Dimpy|lateOld', w7, today, '', false);
check(tl.total === 1 && tl.rows[0].id === 'C' && /Late: 20 din/.test(tl.rows[0].flag), 'team → purane late ki list (20 din)');
const my = await api('getMyCallsData', neha);
check(my.summary.target === 80, 'CRM ki My Calls mein uska target aata hai');

// cache: tab badalne pe dobara nahi padhta
const q0 = env.DB.queries; await api('getOwnerAnalysis', owner, w7, today, 'Dimpy', true); const used = env.DB.queries - q0;
check(used <= 6, 'doosri baar (60 sec ke andar) database lagbhag nahi padha: ' + used + ' query (login check)');

// Asli data jaisi gandi entries: product "....", city "..", city me state ("Up"), call karte-karte bana lead
await sync({ op: 'append', table: 'Leads', headers: ['ID', 'Name', 'Mobile', 'City', 'Source', 'Product', 'CRM', 'Status', 'Disposition', 'Score', 'LastCallAt', 'NextActionType', 'NextFollowupAt', 'Note', 'CreatedAt', 'CreatedBy', 'RowVersion'], rows: [
  ['F', 'Faiz', '9810000006', '..', 'Meta Ad', '....', 'Neha', 'interested', 'Interested', 8, iso(now - 3600000), 'Call', iso(now + D), '', iso(now - 7200000), 'neha', 1],
  ['G', 'Gopal', '9810000007', 'Up', 'Meta Ad', 'Jeans', 'Neha', 'interested', 'Interested', 8, iso(now - 600000), 'Call', iso(now + D), '', iso(now - 600000), 'neha', 1]] });
await sync({ op: 'append', table: 'CallLog', headers: ['ID', 'LeadID', 'CallDate', 'Response', 'NextActionType', 'NextFollowupAt', 'Note', 'CreatedBy', 'CreatedAt', 'CRM'], rows: [
  ['c5', 'F', iso(now - 3600000), 'Interested', 'Call', '', '', 'neha', '', 'Neha'], ['c6', 'G', iso(now - 600000 + 30000), 'Interested', 'Call', '', '', 'neha', '', 'Neha']] });
const J = await api('getOwnerAnalysis', owner, w7, today, '', false, true);
check(!J.products.some(p => /^\.+$/.test(p.label)) && J.products.find(p => p.key === '').n >= 2, '"...." product = (likha nahi), alag line nahi');
check(!J.cities.some(c => /^\.+$/.test(c.label)) && J.cities.some(c => c.key === 'state:Uttar Pradesh' && /sirf state likha/.test(c.label)), 'city ".." khaali, city "Up" = Uttar Pradesh (sirf state likha)');
check(J.firstOnCall === 1 && J.firstTotal === 5, 'call karte-karte bana lead (G) pehli call ke hisaab me nahi gina');
const cl = await api('getAnalysisList', owner, 'city', 'state:Uttar Pradesh|n', '', '', '', false);
check(cl.total === 1 && cl.rows[0].id === 'G', 'sirf-state wali city ki list khulti hai');

// Data kaun kaisa bhar raha hai
const Q = await api('getTeamCard', owner, w7, today, true);
const qn = Q.quality.find(q => q.creator === 'Neha');
check(qn && qn.created === 2 && qn.prodBad === 1 && qn.cityBad === 1 && qn.cityState === 1 && qn.pinEmpty === 2, 'Neha ke banaye lead ki kamiyan: product 1, city 1, state 1, pincode 2: ' + JSON.stringify(qn));
const ql = await api('getAnalysisList', owner, 'dq', 'Neha|prodBad', w7, today, '', false);
check(ql.total === 1 && ql.rows[0].id === 'F' && /Product khaali/.test(ql.rows[0].flag), 'data kami ki list (F)');

// Ek customer ki 2 Converted visit = 1 customer (Funnel jaisa)
await sync({ op: 'append', table: 'CRM Visits', headers: ['ID', 'LeadID', 'CRM', 'PlannedDate', 'Status', 'ActualAt', 'Note', 'Version', 'UpdatedAt', 'UpdatedBy'],
  rows: [['v2', 'A', 'Neha', dayKey(now), 'Converted', iso(now - 1200000), '', 1, iso(now - 1200000), 'neha']] });
const U = await api('getOwnerAnalysis', owner, w7, today, '', false, true);
const Ul = await api('getAnalysisList', owner, 'sold', '', w7, today, '', false);
check(U.kpi.sold === 1 && Ul.total === 1, 'do Converted visit, ek customer → Maal liya 1 (list bhi 1)');
const UT = await api('getTeamCard', owner, w7, today, true);
check(UT.rows.find(r => r.crm === 'Neha').sold === 1 && U.trend[11].sold === 1, 'Team card aur trend me bhi 1');

// Overall haal (report card)
check(await apiErr('getHealthCard', neha, w7, today, '', false) === 'Not authorized for this action.', 'CRM overall haal nahi dekh sakta');
// 2 purani visit (date nikal gayi, update nahi) + 1 aage ki
await sync({ op: 'append', table: 'CRM Visits', headers: ['ID', 'LeadID', 'CRM', 'PlannedDate', 'Status', 'ActualAt', 'Note', 'Version', 'UpdatedAt', 'UpdatedBy'],
  rows: [['v3', 'E', 'Neha', iso(Date.parse(dayKey(now - 3 * D) + 'T00:00:00+05:30')), 'Planned', '', '', 1, iso(now - 5 * D), 'neha'],
         ['v4', 'C', 'Dimpy', dayKey(now + 2 * D), 'Planned', '', '', 1, iso(now), 'dimpy']] });
const HC = await api('getHealthCard', owner, w7, today, '', true);
const hi = k => HC.items.find(i => i.key === k);
check(HC.items.length === 9 && ['g', 'm', 'b', 'na'].includes(HC.overall), 'report card: 9 hisse + overall');
check(hi('phone').d < 10 && hi('phone').v !== null && hi('phone').few && hi('phone').grade === 'na', 'kam customer → rang nahi (na): ' + JSON.stringify([hi('phone').n, hi('phone').d]));
check(hi('visitOld').n === 1 && hi('visitOld').d === 2, 'purani visit 1 (E, IST date sahi padhi) / khuli visit 2: ' + JSON.stringify(hi('visitOld')));
const vo = await api('getAnalysisList', owner, 'visitOld', '', w7, today, '', false);
check(vo.total === 1 && vo.rows[0].id === 'E' && /update nahi hua/.test(vo.rows[0].flag), 'purani visit ki list = E');
const vp = await api('getAnalysisList', owner, 'visitPlan', '', w7, today, '', false);
check(vp.total === hi('visitTay').n, 'visit tay list = number (' + vp.total + ')');
check(hi('late').n === 2, 'late 2');
check(HC.count.g + HC.count.m + HC.count.b + HC.count.na === 9, 'ginti jod = 9');

console.log(`\n${ok} passed, ${bad} failed`);
if (bad) process.exit(1);
