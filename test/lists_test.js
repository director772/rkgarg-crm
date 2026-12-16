// CRM ki alag list: Interested / Catalogue bheja
import { D1Shim } from './d1shim.js';
import { handle } from '../src/api.js';
import { sha256Hex } from '../src/util.js';
const env = { DB: new D1Shim(new URL('../schema.sql', import.meta.url).pathname), SYNC_KEY: 'test-sync-key-1234567890' };
let ok = 0, bad = 0;
const check = (c, m) => { if (c) { ok++; console.log('ok -', m); } else { bad++; console.log('FAIL -', m); } };
const call = async (name, body) => (await handle(new Request('https://x/api/' + name, { method: 'POST', body: JSON.stringify(body) }), env, name)).json();
const sync = b => call('sync', Object.assign({ key: env.SYNC_KEY }, b));
const H = await sha256Hex('pass1234', 's');
await sync({ op: 'append', table: 'Users', headers: ['Username', 'PasswordHash', 'Salt', 'DisplayName', 'Role', 'TeamMemberName', 'Active'], rows: [['khushi', H, 's', 'Khushi', 'CRM', 'Khushi', true], ['ananya', H, 's', 'Ananya', 'CRM', 'Ananya', true]] });
await sync({ op: 'append', table: 'Team', headers: ['Name', 'Active'], rows: [['Khushi', true], ['Ananya', true]] });
const t = h => new Date(Date.now() + h * 3600000).toISOString(), past = t(-48);
await sync({ op: 'append', table: 'Leads', headers: ['ID', 'Name', 'Mobile', 'CRM', 'Status', 'Disposition', 'LastCallAt', 'NextFollowupAt', 'CreatedAt', 'RowVersion'], rows: [
  ['A', 'Int late', '9810000001', 'Khushi', 'interested', 'Interested', past, t(-2), past, 1],
  ['B', 'Int kal', '9810000002', 'Khushi', 'interested', 'Interested', past, t(26), past, 1],
  ['C', 'Cat', '9810000003', 'Khushi', 'callback', 'Catalogue Sent', past, t(5), past, 1],
  ['D', 'Int band', '9810000004', 'Khushi', 'closed', 'Interested', past, '', past, 1],
  ['E', 'Ananya int', '9810000005', 'Ananya', 'interested', 'Interested', past, t(3), past, 1],
  ['F', 'Call later', '9810000006', 'Khushi', 'callback', 'Call Later', past, t(3), past, 1]] });
const tok = (await call('login', { args: ['khushi', 'pass1234'] })).result.token;
const sm = (await call('getMyQueueSummary', { token: tok, args: [] })).result;
check(sm.intr === 2 && sm.cat === 1 && sm.intrDue === 1 && sm.catDue === 0, 'Khushi: 2 interested (1 late), 1 catalogue; band aur Ananya ka nahi: ' + JSON.stringify([sm.intr, sm.cat, sm.intrDue]));
const li = (await call('getMyQueueDetails', { token: tok, args: ['intr', 0, 25] })).result;
check(li.total === 2 && li.items[0].id === 'A' && li.items[1].id === 'B', 'Interested list: late wala upar');
const lc = (await call('getMyQueueDetails', { token: tok, args: ['cat', 0, 25] })).result;
check(lc.total === 1 && lc.items[0].id === 'C', 'Catalogue list');
const badB = await call('getMyQueueDetails', { token: tok, args: ['xyz', 0, 25] });
check(!badB.ok, 'galat list naam → mana');
// Naye customer ki baari: apni baari wale pehle, doosron ke baad me; 2 ghante se ruka hua sabka
const fresh = (id, crm, ageH, score) => [id, 'Naya ' + id, '98200000' + id.padStart(2, '0'), crm, 'fresh', 'Yet To Call', '', '', new Date(Date.now() - ageH * 3600000).toISOString(), 1, score];
await sync({ op: 'append', table: 'Leads', headers: ['ID', 'Name', 'Mobile', 'CRM', 'Status', 'Disposition', 'LastCallAt', 'NextFollowupAt', 'CreatedAt', 'RowVersion', 'Score'], rows: [
  fresh('11', 'Ananya', 0.5, 10), fresh('12', 'Khushi', 0.2, 5), fresh('13', 'Ananya', 3, 5), fresh('14', 'Khushi', 0.1, 5)] });
const q = (await call('getMyCallsData', { token: tok, args: [] })).result;
const ids = (q.queue || []).filter(l => ['11', '12', '13', '14'].includes(l.id)).map(l => l.id);
check(ids.length === 3 && ids.includes('12') && ids.includes('14') && ids.includes('13') && !ids.includes('11'), 'Khushi ko pehle apni baari ke 2 + 3 ghante se ruka Ananya wala; Ananya ka naya wala nahi: ' + ids);
const tokA = (await call('login', { args: ['ananya', 'pass1234'] })).result.token;
const qa = (await call('getMyCallsData', { token: tokA, args: [] })).result;
const ia = (qa.queue || []).filter(l => ['11', '12', '13', '14'].includes(l.id)).map(l => l.id);
check(ia.includes('11') && !ia.includes('13'), 'Ananya ko apni baari wala 11 (13 Khushi ne pakda hua hai): ' + ia);

// Poora search: note me bhi
await sync({ op: 'append', table: 'CallLog', headers: ['ID', 'LeadID', 'CallDate', 'Response', 'Note', 'CRM', 'CreatedBy', 'CreatedAt'], rows: [
  ['c1', 'B', past, 'Interested', 'customer COD chahta hai, jaipur se', 'Khushi', 'khushi', past],
  ['c2', 'C', past, 'Catalogue Sent', 'advance dega, cod nahi', 'Khushi', 'khushi', past],
  ['c3', 'E', past, 'Interested', 'COD only', 'Ananya', 'ananya', past]] });
const s1 = (await call('searchEverywhere', { token: tok, args: ['cod'] })).result;
check(s1.total === 2 && s1.items.map(x => x.id).sort().join() === 'B,C' && s1.canDownload, 'Khushi: "cod" call note me 2 (Ananya wala nahi), apne wale download: ' + s1.items.map(x => x.id));
check(/call \/ visit note/.test(s1.items[0].found) && s1.items[0].notes.length === 1, 'kahan mila + note dikhaya');
const s2 = (await call('searchEverywhere', { token: tok, args: ['COD  jaipur'] })).result;
check(s2.total === 1 && s2.items[0].id === 'B', 'do shabd: dono wale hi (B)');
const s3 = (await call('searchEverywhere', { token: tok, args: ['c'] }));
check(!s3.ok, '1 akshar → mana');
const s4 = (await call('searchEverywhere', { token: tok, args: ['100%_x'] })).result;
check(s4.total === 0, '% _ jaise akshar se sab nahi aata');

console.log(`\n${ok} passed, ${bad} failed`);
if (bad) process.exit(1);
