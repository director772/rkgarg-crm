// "Call Later" + note me "not pick" = Not Picked (save pe, aur purani entries ek baar)
import { D1Shim } from './d1shim.js';
import { handle } from '../src/api.js';
import { fixNotPickedNotesOnce } from '../src/crm.js';
import { sha256Hex } from '../src/util.js';
const env = { DB: new D1Shim(new URL('../schema.sql', import.meta.url).pathname), SYNC_KEY: 'test-sync-key-1234567890' };
let ok = 0, bad = 0;
const check = (c, m) => { if (c) { ok++; console.log('ok -', m); } else { bad++; console.log('FAIL -', m); } };
const call = async (name, body) => (await handle(new Request('https://x/api/' + name, { method: 'POST', body: JSON.stringify(body) }), env, name)).json();
const sync = b => call('sync', Object.assign({ key: env.SYNC_KEY }, b));
const H = await sha256Hex('pass1234', 's');
await sync({ op: 'append', table: 'Users', headers: ['Username', 'PasswordHash', 'Salt', 'DisplayName', 'Role', 'TeamMemberName', 'Active'], rows: [['khushi', H, 's', 'Khushi', 'CRM', 'Khushi', true]] });
await sync({ op: 'append', table: 'Team', headers: ['Name', 'Active'], rows: [['Khushi', true]] });
const t = h => new Date(Date.now() + h * 3600000).toISOString(), past = t(-48);
await sync({ op: 'append', table: 'Leads', headers: ['ID', 'Name', 'Mobile', 'CRM', 'Status', 'Disposition', 'LastCallAt', 'NextFollowupAt', 'CreatedAt', 'RowVersion'], rows: [
  ['A', 'A', '9810000001', 'Khushi', 'callback', 'Call Later', t(-5), t(5), past, 1],
  ['B', 'B', '9810000002', 'Khushi', 'callback', 'Call Later', t(-5), t(5), past, 1],
  ['C', 'C', '9810000003', 'Khushi', 'callback', 'Call Later', t(-5), t(5), past, 1]] });
await sync({ op: 'append', table: 'CallLog', headers: ['ID', 'LeadID', 'CallDate', 'Response', 'Note', 'CRM', 'CreatedBy', 'CreatedAt'], rows: [
  ['c1', 'A', t(-5), 'Call Later', 'Not picked. Sample send.', 'Khushi', 'khushi', t(-5)],
  ['c2', 'B', t(-6), 'Call Later', 'not pick', 'Khushi', 'khushi', t(-6)],
  ['c3', 'B', t(-5), 'Call Later', 'baat hui, kal call karo', 'Khushi', 'khushi', t(-5)],
  ['c4', 'C', t(-5), 'Call Later', 'customer busy hai baad me', 'Khushi', 'khushi', t(-5)]] });
// test me schema pehle hi ban chuka (Meta nishaan laga) — nishaan hata ke dobara chalao
await env.DB.prepare("DELETE FROM Meta WHERE Key='fix_np_note_v1'").run();
const n = await fixNotPickedNotesOnce(env.DB);
check(n === 2, '2 purani entries sudhri: ' + n);
const resp = async id => (await env.DB.prepare('SELECT Response FROM CallLog WHERE ID=?').bind(id).first()).Response;
const disp = async id => (await env.DB.prepare('SELECT Disposition, RowVersion FROM Leads WHERE ID=?').bind(id).first());
check(await resp('c1') === 'Not Picked' && await resp('c2') === 'Not Picked', 'c1, c2 ab Not Picked');
check(await resp('c3') === 'Call Later' && await resp('c4') === 'Call Later', 'baat hui / busy wale nahi badle');
const da = await disp('A'), db_ = await disp('B');
check(da.Disposition === 'Not Picked' && Number(da.RowVersion) === 2, 'A ka aakhri jawab Not Picked, version badha');
check(db_.Disposition === 'Call Later', 'B ki aakhri call me baat hui thi — B ka jawab nahi badla');
check(await fixNotPickedNotesOnce(env.DB) === 0, 'dobara nahi chalta');
// naya save: Call Later + "not pick" note -> Not Picked
const tok = (await call('login', { args: ['khushi', 'pass1234'] })).result.token;
const r = await call('saveCallOutcome', { token: tok, args: [{ leadId: 'C', knownRowVersion: 1, response: 'Call Later', nextActionType: 'Call', nextFollowupAt: t(20), note: 'phone nahi uthaya' }, 'rq' + Date.now()] });
check(r.ok && r.result.success, 'save hua: ' + JSON.stringify(r.error || ''));
const last = await env.DB.prepare("SELECT Response FROM CallLog WHERE LeadID='C' ORDER BY CallDate DESC LIMIT 1").first();
check(last.Response === 'Not Picked', 'naya save Not Picked me gaya: ' + last.Response);
console.log(`\n${ok} passed, ${bad} failed`);
if (bad) process.exit(1);
