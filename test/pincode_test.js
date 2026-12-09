// Pincode: naye customer me pincode + state save hota hai; purani database me column apne aap judta hai.
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { D1Shim } from './d1shim.js';
import { handle } from '../src/api.js';
import { sha256Hex } from '../src/util.js';

// Purani schema (Pincode/State ke bina) se database banao — jaise live database abhi hai.
const oldSchema = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8').replace(",\n  Pincode TEXT DEFAULT '',\n  State TEXT DEFAULT ''", '');
const dir = mkdtempSync(join(tmpdir(), 'pin-')), file = join(dir, 'old.sql');
writeFileSync(file, oldSchema);
const env = { DB: new D1Shim(file), SYNC_KEY: 'test-sync-key-1234567890' };
let ok = 0, bad = 0;
const check = (c, m) => { if (c) { ok++; console.log('ok -', m); } else { bad++; console.log('FAIL -', m); } };
const call = async (name, body) => (await handle(new Request('https://x/api/' + name, { method: 'POST', body: JSON.stringify(body) }), env, name)).json();
const api = async (name, token, ...args) => { const r = await call(name, { token, args }); if (!r.ok) throw new Error(r.error); return r.result; };
const apiErr = async (name, token, ...args) => { const r = await call(name, { token, args }); return r.ok ? null : r.error; };
const sql = (q, ...a) => env.DB.db.prepare(q).all(...a);
const cols = () => sql('PRAGMA table_info(Leads)').map(r => r.name);

check(!cols().includes('Pincode'), 'shuru me purani database me Pincode column nahi');
const users = [];
for (const [u, role, team] of [['owner', 'Owner', ''], ['neha', 'CRM', 'Neha']]) users.push([u, await sha256Hex('pass1234', 's-' + u), 's-' + u, u, role, team, true]);
await call('sync', { key: env.SYNC_KEY, op: 'append', table: 'Users', headers: ['Username', 'PasswordHash', 'Salt', 'DisplayName', 'Role', 'TeamMemberName', 'Active'], rows: users });
check(cols().includes('Pincode') && cols().includes('State'), 'pehli request pe Pincode aur State column apne aap jud gaye');
await call('sync', { key: env.SYNC_KEY, op: 'append', table: 'Team', headers: ['Name', 'Active'], rows: [['Neha', true]] });
const neha = (await api('login', null, 'neha', 'pass1234')).token;

const base = { mobile: '9811100001', name: 'Pin Test', city: 'West Delhi', source: 'WhatsApp', product: 'Jeans', crm: 'Neha', note: '', pincode: '110018', state: 'Delhi' };
const r1 = await api('createLead', neha, base, 'pin-create-1');
const row = sql('SELECT * FROM Leads WHERE ID=?', r1.leadId)[0];
check(row.Pincode === '110018' && row.State === 'Delhi' && row.City === 'West Delhi', 'naye customer me pincode, city, state save');
check(String(await apiErr('createLead', neha, Object.assign({}, base, { mobile: '9811100002', pincode: '1100' }), 'pin-create-2')).includes('Pincode 6 digit'), 'galat pincode pe saaf message');
const r3 = await api('createLead', neha, Object.assign({}, base, { mobile: '9811100003', pincode: '', state: '' }), 'pin-create-3');
check(sql('SELECT Pincode FROM Leads WHERE ID=?', r3.leadId)[0].Pincode === '', 'pincode khaali bhi chal jata hai');
const noPin = Object.assign({}, base); delete noPin.pincode; delete noPin.state;
await api('updateLead', neha, Object.assign({}, noPin, { leadId: r1.leadId, knownRowVersion: 1, name: 'Pin Test 2' }), 'pin-edit-1');
const row2 = sql('SELECT * FROM Leads WHERE ID=?', r1.leadId)[0];
check(row2.Name === 'Pin Test 2' && row2.Pincode === '110018' && row2.State === 'Delhi', 'pincode na bheja to purana pincode waisa hi rehta hai');
await api('updateLead', neha, Object.assign({}, base, { leadId: r1.leadId, knownRowVersion: 2, pincode: '302001', state: 'Rajasthan', city: 'Jaipur' }), 'pin-edit-2');
check(sql('SELECT Pincode FROM Leads WHERE ID=?', r1.leadId)[0].Pincode === '302001', 'edit me pincode badal sakte hai');
const prof = await api('getCustomerProfile', neha, r1.leadId);
check(JSON.stringify(prof).includes('302001'), 'customer detail me pincode dikhta hai');
const exp = (await call('sync', { key: env.SYNC_KEY, op: 'export', table: 'Leads' })).result;
check(exp && exp.headers.includes('Pincode') && exp.headers.includes('State'), 'Google Sheet me Pincode aur State column jayenge');

// pincode list file
const list = JSON.parse(readFileSync(new URL('../public/pincodes.json', import.meta.url), 'utf8'));
const look = p => list.d[list.p[p]];
check(look('110018') === 'Delhi|Delhi' && look('302001') === 'Jaipur|Rajasthan' && look('395003') === 'Surat|Gujarat', 'pincode list: Delhi, Jaipur, Surat sahi');
check(Object.keys(list.p).length > 19000, 'pincode list me 19000+ pincode');
console.log('\n' + ok + ' ok, ' + bad + ' failed');
if (bad) process.exit(1);
