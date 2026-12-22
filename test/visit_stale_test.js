// Visit ki date nikal gayi + baad me baat hui => visit apne aap Cancelled
import { D1Shim } from './d1shim.js';
import { handle } from '../src/api.js';
import { fixStaleVisitsOnce } from '../src/crm.js';
import { sha256Hex } from '../src/util.js';
const env = { DB: new D1Shim(new URL('../schema.sql', import.meta.url).pathname), SYNC_KEY: 'test-sync-key-1234567890' };
let ok = 0, bad = 0;
const check = (c, m) => { if (c) { ok++; console.log('ok -', m); } else { bad++; console.log('FAIL -', m); } };
const call = async (name, body) => (await handle(new Request('https://x/api/' + name, { method: 'POST', body: JSON.stringify(body) }), env, name)).json();
const sync = b => call('sync', Object.assign({ key: env.SYNC_KEY }, b));
const H = await sha256Hex('pass1234', 's');
await sync({ op: 'append', table: 'Users', headers: ['Username', 'PasswordHash', 'Salt', 'DisplayName', 'Role', 'TeamMemberName', 'Active'], rows: [['khushi', H, 's', 'Khushi', 'CRM', 'Khushi', true]] });
await sync({ op: 'append', table: 'Team', headers: ['Name', 'Active'], rows: [['Khushi', true]] });
const dAgo = n => new Date(Date.now() - n * 86400000);
const day = d => d.toISOString().slice(0, 10), iso = d => d.toISOString(), fut = iso(new Date(Date.now() + 86400000));
await sync({ op: 'append', table: 'Leads', headers: ['ID', 'Name', 'Mobile', 'CRM', 'Status', 'Disposition', 'LastCallAt', 'NextFollowupAt', 'CreatedAt', 'RowVersion'], rows: [
  ['A', 'A', '9810000001', 'Khushi', 'callback', 'Interested', iso(dAgo(5)), fut, iso(dAgo(20)), 1],
  ['B', 'B', '9810000002', 'Khushi', 'callback', 'Not Picked', iso(dAgo(5)), fut, iso(dAgo(20)), 1],
  ['C', 'C', '9810000003', 'Khushi', 'callback', 'Interested', iso(dAgo(9)), fut, iso(dAgo(20)), 1],
  ['D', 'D', '9810000004', 'Khushi', 'callback', 'Interested', iso(dAgo(9)), fut, iso(dAgo(20)), 1],
  ['E', 'E', '9810000005', 'Khushi', 'callback', 'Interested', iso(dAgo(9)), fut, iso(dAgo(20)), 1]] });
await sync({ op: 'append', table: 'CRM Visits', headers: ['ID', 'LeadID', 'CRM', 'PlannedDate', 'Status', 'ActualAt', 'Note', 'Version', 'UpdatedAt', 'UpdatedBy'], rows: [
  ['VA', 'A', 'Khushi', day(dAgo(8)), 'Planned', '', 'aayega', 1, iso(dAgo(9)), 'khushi'],
  ['VB', 'B', 'Khushi', day(dAgo(8)), 'Planned', '', '', 1, iso(dAgo(9)), 'khushi'],
  ['VC', 'C', 'Khushi', day(dAgo(8)), 'Planned', '', '', 1, iso(dAgo(9)), 'khushi'],
  ['VD', 'D', 'Khushi', day(dAgo(8)), 'Planned', '', '', 1, iso(dAgo(9)), 'khushi'],
  ['VE', 'E', 'Khushi', day(new Date(Date.now() + 3 * 86400000)), 'Planned', '', '', 1, iso(dAgo(9)), 'khushi']] });
await sync({ op: 'append', table: 'CallLog', headers: ['ID', 'LeadID', 'CallDate', 'Response', 'CRM', 'CreatedBy', 'CreatedAt'], rows: [
  ['a1', 'A', iso(dAgo(5)), 'Interested', 'Khushi', 'khushi', iso(dAgo(5))],
  ['b1', 'B', iso(dAgo(5)), 'Not Picked', 'Khushi', 'khushi', iso(dAgo(5))]] });
const st = async id => (await env.DB.prepare('SELECT Status, Note FROM Visits WHERE ID=?').bind(id).first());
await env.DB.prepare("DELETE FROM Meta WHERE Key='fix_stale_visits_v1'").run();
const n = await fixStaleVisitsOnce(env.DB);
check(n === 1, 'purani: 1 visit band hui: ' + n);
check((await st('VA')).Status === 'Cancelled' && /aayega/.test((await st('VA')).Note), 'A (baad me baat hui) → Cancelled, purana note bacha');
check((await st('VB')).Status === 'Planned', 'B (sirf Not Picked) → waisi hi');
const tok = (await call('login', { args: ['khushi', 'pass1234'] })).result.token;
const save = (id, resp) => call('saveCallOutcome', { token: tok, args: [{ leadId: id, knownRowVersion: 1, response: resp, nextActionType: resp === 'No Requirement' ? 'Close Lead' : 'Call', nextFollowupAt: resp === 'No Requirement' ? '' : fut, note: 'jan me aayega' }, 'rq' + Math.random()] });
let r = await save('C', 'Interested');
check(r.ok && r.result.success && (await st('VC')).Status === 'Cancelled', 'naya save: date nikli visit + Interested → Cancelled');
r = await save('D', 'Not Picked');
check(r.ok && (await st('VD')).Status === 'Planned', 'naya save: Not Picked → visit waisi hi');
r = await save('E', 'Interested');
check(r.ok && (await st('VE')).Status === 'Planned', 'aage ki date wali visit nahi chhedi');
console.log(`\n${ok} passed, ${bad} failed`);
if (bad) process.exit(1);
