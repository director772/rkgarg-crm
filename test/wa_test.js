// WhatsApp ad leads test — local SQLite copy of D1.
import { D1Shim } from './d1shim.js';
import { handle } from '../src/api.js';
import { sha256Hex } from '../src/util.js';
import { readMessages, pincodeIn } from '../src/whatsapp.js';
import fs from 'node:fs';

const KEY = 'wa-test-key-1234567890';
const PINCODES = JSON.parse(fs.readFileSync(new URL('../public/pincodes.json', import.meta.url), 'utf8'));
const env = { DB: new D1Shim(new URL('../schema.sql', import.meta.url).pathname), SYNC_KEY: 'test-sync-key-1234567890', WA_HOOK_KEY: KEY, PINCODES };
let ok = 0, bad = 0;
const check = (c, m) => { if (c) { ok++; console.log('ok -', m); } else { bad++; console.log('FAIL -', m); } };
const call = async (name, body) => (await handle(new Request('https://x/api/' + name, { method: 'POST', body: JSON.stringify(body) }), env, name)).json();
const api = async (name, token, ...args) => { const r = await call(name, { token, args }); if (!r.ok) throw new Error(r.error); return r.result; };
const hook = async (body, key = KEY) => {
  const res = await handle(new Request('https://x/api/wa-webhook?key=' + encodeURIComponent(key), { method: 'POST', body: JSON.stringify(body) }), env, 'wa-webhook');
  return { status: res.status, data: await res.json() };
};
const lead = mobile => env.DB.db.prepare('SELECT * FROM Leads WHERE Mobile=?').get(mobile);
const meta = (from, name, text, referral, id) => ({ object: 'whatsapp_business_account', entry: [{ id: 'WABA', changes: [{ field: 'messages', value: {
  messaging_product: 'whatsapp', metadata: { phone_number_id: '1' }, contacts: [{ profile: { name }, wa_id: from }],
  messages: [Object.assign({ from, id: id || ('wamid.' + Math.random()), timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: text } }, referral ? { referral } : {})] } }] }] });
const AD = { source_type: 'ad', source_id: '120201', headline: 'LB Cotton Trouser — Wholesale', source_url: 'https://fb.me/x', ctwa_clid: 'abc' };

// Setup: owner + 1 CRM + one old customer
const salt = 's1';
await call('sync', { key: env.SYNC_KEY, op: 'append', table: 'Users', headers: ['Username', 'PasswordHash', 'Salt', 'DisplayName', 'Role', 'TeamMemberName', 'Active'],
  rows: [['owner', await sha256Hex('pass1234', salt), salt, 'Owner', 'Owner', '', true], ['neha', await sha256Hex('pass1234', salt), salt, 'Neha', 'CRM', 'Neha', true]] });
await call('sync', { key: env.SYNC_KEY, op: 'append', table: 'Team', headers: ['Name', 'Active'], rows: [['Neha', true]] });
await call('sync', { key: env.SYNC_KEY, op: 'append', table: 'Leads', headers: ['ID', 'Name', 'Mobile', 'City', 'Source', 'Product', 'CRM', 'Status', 'Disposition', 'Score', 'LastCallAt', 'NextActionType', 'NextFollowupAt', 'Note', 'CreatedAt', 'RowVersion'],
  rows: [['OLD1', 'Purana Grahak', '9810000009', 'Agra', 'WhatsApp', 'Jeans', 'Neha', 'closed', 'No Requirement', 8, '2026-10-20T05:00:00.000Z', 'Close Lead', '', 'pehle mana kiya', '2026-10-01T05:00:00.000Z', 2],
         ['OLD2', 'Fresh Wala', '9810000008', '', 'Sheet', '', 'Neha', 'fresh', 'Yet To Call', 8, '', 'Call', '', '', '2026-10-01T05:00:00.000Z', 1]] });
const neha = (await call('login', { args: ['neha', 'pass1234'] })).result.token;

// --- security ---
check((await hook(meta('919811111111', 'X', 'hi', AD), 'wrong-key-wrong-key-x')).status === 403, 'galat key → 403');
const noKey = { ...env }; delete noKey.WA_HOOK_KEY;
const r0 = await handle(new Request('https://x/api/wa-webhook?key=' + KEY, { method: 'POST', body: '{}' }), noKey, 'wa-webhook');
check(r0.status === 500, 'WA_HOOK_KEY na ho to kaam nahi karta');
const g = await handle(new Request('https://x/api/wa-webhook?hub.mode=subscribe&hub.verify_token=' + KEY + '&hub.challenge=777'), env, 'wa-webhook');
check(g.status === 200 && (await g.text()) === '777', 'Meta verify (GET) chalta hai');

// --- normal chat: zero DB ---
const q0 = env.DB.queries;
const n1 = await hook(meta('919822222222', 'Dost', 'kal milte hai'));
check(n1.status === 200 && n1.data.results[0].skipped === 'normal-chat' && env.DB.queries === q0, 'normal chat (ad nahi) → database ko haath nahi lagaya');

// --- new ad lead ---
const r1 = await hook(meta('919811111111', '=Ramesh Garments', 'Rate batao LB cotton ka', AD, 'wamid.A1'));
const L = lead('9811111111');
check(r1.data.results[0].created && L && L.Source === 'Meta Ad' && L.CRM === 'Neha' && Number(L.Score) === 10 && L.Status === 'fresh', 'ad se naya customer bana (Meta Ad, Score 10, Neha ki baari — akeli CRM)');
check(L.Name === 'Ramesh Garments', 'naam se = hata (Sheet formula na bane)');
check(/LB Cotton Trouser/.test(L.Note) && /Rate batao/.test(L.Note), 'note mein ad ka naam + pehla message');
const dup = await hook(meta('919811111111', 'Ramesh', 'Rate batao LB cotton ka', AD, 'wamid.A1'));
check(dup.data.results[0].skipped === 'already-done', 'wahi message dobara aaya → do baar nahi juda');

// shows in CRM My Calls, before the older fresh customer
const calls = await api('getMyCallsData', neha);
const ids = [calls.lead, ...calls.queue].filter(Boolean).map(x => x.id);
check(ids[0] === L.ID, 'CRM ki My Calls mein sabse upar: ' + JSON.stringify(ids.slice(0, 3)));

// --- pincode reply fills city/state ---
const r2 = await hook(meta('919811111111', 'Ramesh', '110006', null, 'wamid.A2'));
const L2 = lead('9811111111');
check(r2.data.results[0].result === 'pincode' && L2.Pincode === '110006' && L2.State && L2.City, 'pincode bheja → pincode/city/state bhar gaye: ' + [L2.Pincode, L2.City, L2.State].join(', '));
const r3 = await hook(meta('919811111111', 'Ramesh', 'pincode 302001', null, 'wamid.A3'));
check(lead('9811111111').Pincode === '110006', 'pehle se bhara pincode nahi badla');
check(pincodeIn('Qty 100000 pcs chahiye bhai rate bhejo') === '' && pincodeIn('110006 ya 110005') === '' && pincodeIn('Mera pincode hai 302001, Jaipur') === '302001', 'lamba qty wala / do number wala message pincode nahi maana');
const r4 = await hook(meta('919833333333', 'Anjaan', '110006', null, 'wamid.A4'));
check(r4.data.results[0].skipped === 'pincode-unknown-customer' && !lead('9833333333'), 'anjaan number ka pincode → naya customer nahi bana');
const r5 = await hook(meta('919844444444', 'Galat Pin', 'ad', AD, 'wamid.A5'));
const r5b = await hook(meta('919844444444', 'Galat Pin', '999999', null, 'wamid.A5b'));
check(lead('9844444444').Pincode === '', 'list mein na mila pincode → kuch nahi bhara (galat data nahi)');

// --- existing closed customer comes again via ad ---
const r6 = await hook(meta('919810000009', 'Purana', 'phir se rate chahiye', AD, 'wamid.B1'));
const O = lead('9810000009');
check(r6.data.results[0].result === 'again' && !lead('9810000009x') && O.ID === 'OLD1', 'purana customer → naya nahi bana');
check(O.Status === 'callback' && O.NextFollowupAt && new Date(O.NextFollowupAt) <= new Date() && O.CRM === 'Neha', 'band customer dobara khula, Neha ki aaj ki list mein');
check(/WhatsApp Ad se dobara aaya/.test(O.Note) && /pehle mana kiya/.test(O.Note), 'note laga, purana note bhi bacha');
const ids2 = [...(await api('getMyCallsData', neha)).queue].map(x => x.id);
check(ids2.includes('OLD1'), 'Neha ki My Calls mein aa gaya');

// never-called existing customer → score up
await hook(meta('919810000008', 'Fresh', 'hello', AD, 'wamid.B2'));
check(Number(lead('9810000008').Score) === 10 && !lead('9810000008').NextFollowupAt, 'abhi tak call nahi hui wala → naye customer line mein upar');

// --- simple format + foreign number ---
const r7 = await hook({ mobile: '+91 98555 55555', name: 'Simple', text: 'hi', adTitle: 'Kids Jeans', msgId: 'S1' });
check(r7.data.results[0].created && lead('9855555555').Source === 'Meta Ad', 'chhota format bhi chalta hai');
const r8 = await hook(meta('971501234567', 'Dubai', 'price?', AD, 'wamid.F1'));
check(r8.data.results[0].skipped === 'not-indian-mobile', 'videshi number chhoda');

// --- DoubleTick format: MESSAGE_RECEIVED (bina ad) + CALL_TO_WHATSAPP_MESSAGE_RECEIVED (ad ke saath), same messageId ---
const dtBase = { from: '919866666666', to: '919999999999', contact: { name: 'DT Kumar' }, message: { type: 'TEXT', text: 'Kids jeans ka rate?' }, messageId: 'wamid.DT1', dtMessageId: 'dt-1', receivedAt: new Date().toISOString(), integrationType: 'WHATSAPP' };
const d1 = await hook(dtBase);
check(d1.data.results[0].skipped === 'normal-chat' && !lead('9866666666'), 'DoubleTick MESSAGE_RECEIVED (bina ad) → kuch nahi');
const d2 = await hook(Object.assign({}, dtBase, { referralObject: { source_id: '1202', source_type: 'ad', headline: 'Kids Jeans Wholesale', body: 'b', source_url: 'https://fb.me/k', ctwa_clid: 'c' } }));
const D = lead('9866666666');
check(d2.data.results[0].created && D && D.Name === 'DT Kumar' && /Kids Jeans Wholesale/.test(D.Note) && /Kids jeans ka rate/.test(D.Note), 'DoubleTick ad wala message → naya customer (naam, ad, message)');
const d3 = await hook(Object.assign({}, dtBase, { referralObject: { source_type: 'ad', headline: 'Kids Jeans Wholesale' } }));
check(d3.data.results[0].skipped === 'already-done', 'DoubleTick wahi ad message dobara → do baar nahi');
const d4 = await hook({ from: '919810000009', contact: { name: 'P' }, message: { type: 'TEXT', text: '282001' }, messageId: 'wamid.DT2' });
const d5 = await hook({ from: '919810000009', contact: { name: 'P' }, message: { type: 'TEXT', text: '282001' }, messageId: 'wamid.DT2', referralObject: { source_type: 'ad', headline: 'X' } });
check(d4.data.results[0].result === 'pincode' && d5.data.results[0].result === 'again', 'pehle pincode wala roop, phir ad wala roop — dono kaam karte hai');

// --- sync: new lead goes to Sheet change list; WaInbox not synced ---
const ch = await call('sync', { key: env.SYNC_KEY, op: 'changes', afterSeq: 0 });
check(ch.ok && ch.result.tabs.Leads && ch.result.tabs.Leads.rows.some(r => r.includes('9811111111')), 'naya customer Sheet sync mein jaata hai');
check(env.DB.db.prepare('SELECT COUNT(*) n FROM WaInbox').get().n >= 6, 'WaInbox mein hisaab hai');
check(readMessages({ entry: [{ changes: [{ field: 'statuses', value: {} }] }] }).length === 0, 'status updates (delivered/read) ignore');

console.log(`\n${ok} passed, ${bad} failed`);
if (bad) process.exit(1);
