// ❄ Cold me daalo / Chalu karo
import { D1Shim } from './d1shim.js';
import { handle } from '../src/api.js';
import { sha256Hex } from '../src/util.js';
const env = { DB: new D1Shim(new URL('../schema.sql', import.meta.url).pathname), SYNC_KEY: 'test-sync-key-1234567890' };
let ok = 0, bad = 0;
const check = (c, m) => { if (c) { ok++; console.log('ok -', m); } else { bad++; console.log('FAIL -', m); } };
const call = async (name, body) => (await handle(new Request('https://x/api/' + name, { method: 'POST', body: JSON.stringify(body) }), env, name)).json();
const sync = b => call('sync', Object.assign({ key: env.SYNC_KEY }, b));
const H = await sha256Hex('pass1234', 's');
await sync({ op: 'append', table: 'Users', headers: ['Username', 'PasswordHash', 'Salt', 'DisplayName', 'Role', 'TeamMemberName', 'Active'], rows: [['khushi', H, 's', 'Khushi', 'CRM', 'Khushi', true], ['ananya', H, 's', 'Ananya', 'CRM', 'Ananya', true], ['own', H, 's', 'Owner', 'Owner', '', true]] });
await sync({ op: 'append', table: 'Team', headers: ['Name', 'Active'], rows: [['Khushi', true], ['Ananya', true]] });
const t = h => new Date(Date.now() + h * 3600000).toISOString(), past = t(-48);
await sync({ op: 'append', table: 'Leads', headers: ['ID', 'Name', 'Mobile', 'CRM', 'Status', 'Disposition', 'LastCallAt', 'NextFollowupAt', 'CreatedAt', 'RowVersion'], rows: [
  ['A', 'NP wala', '9810000001', 'Khushi', 'callback', 'Not Picked', past, t(-2), past, 1],
  ['B', 'Naya', '9810000002', 'Ananya', 'fresh', '', '', '', past, 1],
  ['C', 'Ananya ka', '9810000003', 'Ananya', 'callback', 'Not Picked', past, t(-1), past, 1],
  ['D', 'Band', '9810000004', 'Khushi', 'closed', 'No Requirement', past, '', past, 1]] });
await sync({ op: 'append', table: 'CallLog', headers: ['ID', 'LeadID', 'CallDate', 'Response', 'CRM', 'CreatedBy', 'CreatedAt'], rows:
  [1, 2, 3, 4].map(i => ['n' + i, 'A', t(-10 * i), 'Not Picked', 'Khushi', 'khushi', t(-10 * i)]) });
const tok = (await call('login', { args: ['khushi', 'pass1234'] })).result.token;
const own = (await call('login', { args: ['own', 'pass1234'] })).result.token;
const rid = () => 'r' + Math.random().toString(36).slice(2) + Date.now();
const an0 = (await call('getOwnerAnalysis', { token: own, args: [] }));
const k0 = an0.result && an0.result.kpi;
check(k0 && k0.npMany === 1 && k0.cold === 0, 'owner: 1 customer 4+ baar lagatar NP, cold 0: ' + JSON.stringify(k0 && [k0.npMany, k0.cold]));
let r = (await call('setLeadCold', { token: tok, args: [{ leadId: 'A', knownRowVersion: 1, cold: true }, rid()] })).result;
check(r && r.success, 'Khushi ne A cold kiya');
let q = (await call('getMyCallsData', { token: tok, args: [] })).result;
check(!(q.queue || []).some(l => l.id === 'A'), 'A ab call list me nahi');
let sm = (await call('getMyQueueSummary', { token: tok, args: [] })).result;
check(sm.cold === 1 && sm.overdue === 0, 'summary: cold 1, overdue 0: ' + JSON.stringify([sm.cold, sm.overdue]));
let li = (await call('getMyQueueDetails', { token: tok, args: ['cold', 0, 25] })).result;
check(li.total === 1 && li.items[0].id === 'A', 'Cold list me A');
r = (await call('setLeadCold', { token: tok, args: [{ leadId: 'B', knownRowVersion: 1, cold: true }, rid()] })).result;
check(r && r.success, 'naya (bina call) customer bhi cold ho sakta hai');
li = (await call('getMyQueueDetails', { token: tok, args: ['cold', 0, 25] })).result;
check(li.total === 2, 'naya customer cold karne wale (Khushi) ke naam: ' + li.total);
const x = await call('setLeadCold', { token: tok, args: [{ leadId: 'C', knownRowVersion: 1, cold: true }, rid()] });
check(!x.ok || !(x.result && x.result.success), 'Ananya ka customer Khushi cold nahi kar sakti');
const y = await call('setLeadCold', { token: tok, args: [{ leadId: 'D', knownRowVersion: 1, cold: true }, rid()] });
check(!y.ok, 'band customer cold nahi');
const an1 = (await call('getOwnerAnalysis', { token: own, args: [] })).result.kpi;
check(an1.cold === 2 && an1.npMany === 0, 'owner: cold 2 dikhe: ' + JSON.stringify([an1.cold, an1.npMany]));
const ol = (await call('getAnalysisList', { token: own, args: ['cold'] }));
check(ol.ok && ol.result.total === 2, 'owner cold list: ' + JSON.stringify(ol.result && ol.result.total));
// chalu
r = (await call('setLeadCold', { token: tok, args: [{ leadId: 'A', knownRowVersion: 2, cold: false }, rid()] })).result;
check(r && r.success, 'A chalu');
q = (await call('getMyCallsData', { token: tok, args: [] })).result;
check((q.queue || []).some(l => l.id === 'A'), 'A turant call list me wapas');
r = (await call('setLeadCold', { token: tok, args: [{ leadId: 'B', knownRowVersion: 2, cold: false }, rid()] })).result;
const sm2 = (await call('getMyQueueSummary', { token: tok, args: [] })).result;
check(r && r.success && sm2.cold === 0 && sm2.fresh >= 1, 'B chalu → wapas pehli call baaki me');
// band (No Requirement) customer dobara kholna
sm = (await call('getMyQueueSummary', { token: tok, args: [] })).result;
check(sm.band === 1, 'summary: band 1: ' + sm.band);
li = (await call('getMyQueueDetails', { token: tok, args: ['band', 0, 25] })).result;
check(li.total === 1 && li.items[0].id === 'D', 'Band list me D');
r = (await call('setLeadCold', { token: tok, args: [{ leadId: 'D', knownRowVersion: 1, cold: false }, rid()] })).result;
check(r && r.success, 'D (No Requirement) dobara khula');
q = (await call('getMyCallsData', { token: tok, args: [] })).result;
check((q.queue || []).some(l => l.id === 'D'), 'D turant call list me');
const z = await call('setLeadCold', { token: tok, args: [{ leadId: 'D', knownRowVersion: 2, cold: false }, rid()] });
check(!z.ok, 'chalu customer ko dobara kholna mana');
// pending visit hai aur "New visit" me Cancelled save kiya -> wahi visit cancel ho, error na aaye
await sync({ op: 'append', table: 'Visits', headers: ['ID', 'LeadID', 'CRM', 'PlannedDate', 'Status', 'ActualAt', 'Note', 'Version', 'UpdatedAt', 'UpdatedBy'], rows: [['V1', 'A', 'Khushi', '2026-11-28', 'Planned', '', '', 1, past, 'khushi']] });
const vr = await call('saveCustomerVisit', { token: tok, args: [{ leadId: 'A', visitId: '', version: 0, status: 'Cancelled', date: '2026-11-28', note: 'nahi aayega' }, rid()] });
check(vr.ok && vr.result && vr.result.success, 'New visit form se Cancelled save hua: ' + JSON.stringify(vr.error || ''));
const vv = env.DB.db ? null : null;
const vis = (await call('getVisitDashboard', { token: tok, args: ['2026-11-01', '2026-12-31'] }));
const vl = (vis.result && (vis.result.items || [])) || [];
if (!vl.length) console.log(JSON.stringify(vis).slice(0, 300));
const mine = Array.isArray(vl) ? vl.filter(v => v.leadId === 'A') : [];
check(mine.length === 1 && mine[0].status === 'Cancelled', 'sirf ek visit, wo Cancelled: ' + JSON.stringify(mine.map(v => [v.id, v.status])));
console.log(`\n${ok} passed, ${bad} failed`);
if (bad) process.exit(1);
