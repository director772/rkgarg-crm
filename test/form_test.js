// Meta Lead Form (Google Sheet) → CRM test — local SQLite copy of D1.
import { D1Shim } from './d1shim.js';
import { handle } from '../src/api.js';
import { sha256Hex } from '../src/util.js';
import { indianMobile, productOf, pinOf } from '../src/formleads.js';

const KEY = 'form-test-key-1234567890';
import fs from 'node:fs';
const PINCODES = JSON.parse(fs.readFileSync(new URL('../public/pincodes.json', import.meta.url), 'utf8'));
const env = { DB: new D1Shim(new URL('../schema.sql', import.meta.url).pathname), SYNC_KEY: 'test-sync-key-1234567890', LEAD_FORM_KEY: KEY, PINCODES };
let ok = 0, bad = 0;
const check = (c, m) => { if (c) { ok++; console.log('ok -', m); } else { bad++; console.log('FAIL -', m); } };
const call = async (name, body) => (await handle(new Request('https://x/api/' + name, { method: 'POST', body: JSON.stringify(body) }), env, name)).json();
const send = async (leads, key = KEY) => { const r = await handle(new Request('https://x/api/form-leads?key=' + encodeURIComponent(key), { method: 'POST', body: JSON.stringify({ leads }) }), env, 'form-leads'); return { status: r.status, data: await r.json() }; };
const lead = m => env.DB.db.prepare('SELECT * FROM Leads WHERE Mobile=?').get(m);
const count = () => env.DB.db.prepare('SELECT COUNT(*) AS n FROM Leads').get().n;
const row = (id, phone, extra) => Object.assign({ id, created_time: new Date(Date.now() - 3600000).toISOString().replace('Z', '+00:00'), full_name: 'Test ' + id, phone, city: 'Jaipur',
  company_name: 'Raj Fashion', email: 'a@b.com', product: 'denim_jeans|cotton_trousers', pieces: '100–500_pieces', ad_name: 'VID AD 1', campaign_name: 'FORMS FOR KHUSHI', form_name: '11 DECEMBER 2026 RK GARG', platform: 'ig' }, extra || {});

// chhote kaam
check(indianMobile('p:+918174891163') === '8174891163' && indianMobile('p:+16465550000') === '' && indianMobile('08174891163') === '8174891163' && indianMobile('p:+916306415182*7991580442') === '6306415182', 'number saaf (+91, 0, videshi)');
check(productOf('denim_jeans|cotton_trousers|formal_trousers') === 'Jeans + Cotton Trouser + Formal Trouser', 'product naam');

// setup
const salt = 's1';
await call('sync', { key: env.SYNC_KEY, op: 'append', table: 'Team', headers: ['Name', 'Active'], rows: [['Khushi', true], ['Ananya', true], ['Neha', true]] });
await call('sync', { key: env.SYNC_KEY, op: 'append', table: 'Users', headers: ['Username', 'PasswordHash', 'Salt', 'DisplayName', 'Role', 'TeamMemberName', 'Active'], rows: [['khushi', 'x', 's', 'Khushi', 'CRM', 'Khushi', true], ['ananya', 'x', 's', 'Ananya', 'CRM', 'Ananya', true]] });
const old = new Date(Date.now() - 30 * 86400000).toISOString(), recent = new Date(Date.now() - 2 * 3600000).toISOString();
await call('sync', { key: env.SYNC_KEY, op: 'append', table: 'Leads', headers: ['ID', 'Name', 'Mobile', 'City', 'Source', 'Product', 'CRM', 'Status', 'Disposition', 'Score', 'LastCallAt', 'NextActionType', 'NextFollowupAt', 'Note', 'CreatedAt', 'RowVersion'],
  rows: [['OLD1', 'Purana', '9810000009', 'Agra', 'Meta Ad', 'Jeans', 'Ananya', 'closed', 'No Requirement', 8, old, 'Close Lead', '', 'mana kiya', old, 2],
         ['MAN1', 'Haath se daala', '9810000008', '....', 'Meta Ad', '...', 'Khushi', 'callback', 'Call Later', 8, recent, 'Call', new Date(Date.now() + 86400000).toISOString(), 'kal call', recent, 2]] });

// security
check((await send([row('l:1', 'p:+919811111111')], 'galat-key-galat-key-xx')).status === 403, 'galat key → 403');
const noKey = { ...env }; delete noKey.LEAD_FORM_KEY;
check((await handle(new Request('https://x/api/form-leads?key=' + KEY, { method: 'POST', body: '{}' }), noKey, 'form-leads')).status === 500, 'LEAD_FORM_KEY na ho to band');

const n0 = count();
const r1 = await send([row('l:1', 'p:+919811111111'), row('l:2', 'p:+919811111112', { campaign_name: 'FORMS 11.12' }), row('l:3', 'p:+16465550000'),
  row('l:4', 'p:+919810000009'), row('l:5', 'p:+919810000008'), row('l:6', 'p:+919811111111')]);
const R = Object.fromEntries(r1.data.results.map(x => [x.id, x]));
check(r1.status === 200 && r1.data.ok, '200 ok');
check(R['l:1'].result === 'new' && ['Khushi', 'Ananya'].includes(lead('9811111111').CRM) && lead('9811111111').Source === 'Meta Ad' && lead('9811111111').Product === 'Jeans + Cotton Trouser' && lead('9811111111').City === 'Jaipur', 'naya lead: kisi CRM ki baari, product/shehar bhara');
check(/Kitne piece: 100–500 piece/.test(lead('9811111111').Note) && /Instagram/.test(lead('9811111111').Note) && lead('9811111111').CreatedBy === 'Sheet: Meta Form', 'note me piece, platform; CreatedBy Sheet');
check(Math.abs(Date.parse(lead('9811111111').CreatedAt) - (Date.now() - 3600000)) < 5000, 'CreatedAt = form ka time');
check(R['l:2'].result === 'new' && new Set([lead('9811111111').CRM, lead('9811111112').CRM]).size === 2 && lead('9811111112').CRM !== 'Neha', '2 naye lead → Khushi aur Ananya me ek-ek (bina login wali Neha ko nahi)');
check(R['l:3'].result === 'skip' && !lead('6465550000'), 'videshi number chhoda');
check(R['l:4'].result === 'again' && lead('9810000009').Status === 'callback' && /Meta form se dobara aaya/.test(lead('9810000009').Note) && lead('9810000009').CRM === 'Ananya', 'purana band customer → dobara khula, wahi CRM');
const m = lead('9810000008');
check(R['l:5'].result === 'filled' && m.Product === 'Jeans + Cotton Trouser' && m.City === 'Jaipur' && m.Status === 'callback' && Date.parse(m.NextFollowupAt) > Date.now() + 3600000, 'CRM ne haath se daala tha → sirf khaali bhara, follow-up nahi chheda');
check(R['l:6'].result === 'again' || R['l:6'].result === 'filled', 'same number doosri line → naya nahi (' + R['l:6'].result + ')');
check(count() === n0 + 2, 'sirf 2 naye lead bane (duplicate nahi): ' + (count() - n0));
const r2 = await send([row('l:1', 'p:+919811111111'), row('l:4', 'p:+919810000009')]);
check(r2.data.results.every(x => x.result === 'done') && count() === n0 + 2, 'Sheet dobara bheje → "pehle hi aa chuka", kuch nahi bana');
check(env.DB.db.prepare("SELECT COUNT(*) AS n FROM SyncLog WHERE Tab='Leads'").get().n >= 4, 'backup Sheet ke liye SyncLog me gaya');

// Pehle se pade bina-call lead (sab Khushi ke) → agla POST aate hi barabar
const ago = h => new Date(Date.now() - h * 3600000).toISOString();
await call('sync', { key: env.SYNC_KEY, op: 'append', table: 'Leads', headers: ['ID', 'Name', 'Mobile', 'CRM', 'Status', 'Disposition', 'Score', 'CreatedAt', 'CreatedBy', 'RowVersion'],
  rows: [1, 2, 3, 4, 5, 6].map(i => ['K' + i, 'Purana pool ' + i, '98300000' + String(i).padStart(2, '0'), 'Khushi', 'fresh', 'Yet To Call', 10, ago(i), 'Sheet: Meta Form', 1])
    .concat([['M1', 'Haath ka', '9830000099', 'Khushi', 'fresh', 'Yet To Call', 10, ago(1), 'khushi', 1]]) });
await send([row('l:9', 'p:+919811111119')]);
const cnt = c => env.DB.db.prepare("SELECT COUNT(*) AS n FROM Leads WHERE CRM=? AND COALESCE(LastCallAt,'')='' AND CreatedBy='Sheet: Meta Form' AND Status<>'closed'").get(c).n;
check(Math.abs(cnt('Khushi') - cnt('Ananya')) <= 1, 'pehle se pade apne aap wale lead barabar ho gaye: Khushi ' + cnt('Khushi') + ' · Ananya ' + cnt('Ananya'));
check(lead('9830000099').CRM === 'Khushi', 'CRM ka haath se daala lead nahi chheda');
const ver = env.DB.db.prepare('SELECT SUM(RowVersion) AS v FROM Leads').get().v;
await send([row('l:10', 'p:+919811111120')]);
check(Math.abs(cnt('Khushi') - cnt('Ananya')) <= 1, 'naya lead bhi kam wale ko');

// Jo CRM call nahi karti (pichhle 4 din me 0 call) use baari nahi; uske bina-call lead baaki me bant jaate hain
await call('sync', { key: env.SYNC_KEY, op: 'append', table: 'Users', headers: ['Username', 'PasswordHash', 'Salt', 'DisplayName', 'Role', 'TeamMemberName', 'Active'], rows: [['dimpy', 'x', 's', 'Dimpy', 'CRM', 'Dimpy', true]] });
await call('sync', { key: env.SYNC_KEY, op: 'append', table: 'Team', headers: ['Name', 'Active'], rows: [['Dimpy', true]] });
await call('sync', { key: env.SYNC_KEY, op: 'append', table: 'CallLog', headers: ['ID', 'LeadID', 'CallDate', 'Response', 'CRM', 'CreatedAt'], rows: [['cl1', 'x1', new Date().toISOString(), 'Not Picked', 'Khushi', new Date().toISOString()], ['cl2', 'x2', new Date().toISOString(), 'Not Picked', 'Ananya', new Date().toISOString()], ['cl3', 'x3', ago(24 * 10), 'Not Picked', 'Dimpy', ago(24 * 10)]] });
await call('sync', { key: env.SYNC_KEY, op: 'append', table: 'Leads', headers: ['ID', 'Name', 'Mobile', 'CRM', 'Status', 'Disposition', 'Score', 'CreatedAt', 'CreatedBy', 'RowVersion'],
  rows: [1, 2, 3, 4].map(i => ['D' + i, 'Dimpy ka ' + i, '98400000' + String(i).padStart(2, '0'), 'Dimpy', 'fresh', 'Yet To Call', 10, ago(i), 'Sheet: Meta Form', 1]) });
await send([row('l:11', 'p:+919811111121')]);
check(cnt('Dimpy') === 0 && lead('9811111121').CRM !== 'Dimpy', 'Dimpy (10 din se call nahi) ko naya nahi, uske 4 bina-call lead baaki me: Dimpy ' + cnt('Dimpy') + ' · Khushi ' + cnt('Khushi') + ' · Ananya ' + cnt('Ananya'));
check(Math.abs(cnt('Khushi') - cnt('Ananya')) <= 1, 'Khushi / Ananya barabar');

// Hindi form (RK GARG HINDI) — पूरा_नाम, डाक_कोड (z:458118), राज्य, Hindi product
check(productOf('डेनिम_जींस|कॉटन_ट्राउज़र्स|फॉर्मल_ट्राउज़र्स') === 'Jeans + Cotton Trouser + Formal Trouser' && productOf('उपरोक्त_सभी') === 'Jeans + Cotton Trouser + Formal Trouser'
  && productOf('अभी_तय_नहीं_है।') === '' && productOf('डेनिम_जींस|उपरोक्त_सभी') === 'Jeans + Cotton Trouser + Formal Trouser', 'Hindi product naam');
check(pinOf('z:458118') === '458118' && pinOf('z:Agra') === '' && pinOf('z:22301') === '' && pinOf('458118') === '458118', 'pincode z: hata ke, sirf 6 digit');
const hi = (id, phone, extra) => Object.assign({ id, created_time: '2026-12-18T11:00:11-05:00', full_name: 'जितेंद्र परसेंडिया', phone, product: 'उपरोक्त_सभी', pieces: '100–500_पीस',
  pincode: 'z:458118', state: 'madya paradesh', ad_name: 'CASAOUSEL JEANS', campaign_name: 'FORMS | 16.12.26', form_name: 'RK GARG HINDI 18.12.26', platform: 'fb' }, extra || {});
await call('sync', { key: env.SYNC_KEY, op: 'append', table: 'Leads', headers: ['ID', 'Name', 'Mobile', 'City', 'Source', 'Product', 'CRM', 'Status', 'Disposition', 'Score', 'LastCallAt', 'NextActionType', 'NextFollowupAt', 'Note', 'CreatedAt', 'RowVersion', 'Pincode', 'State'],
  rows: [['HP1', 'Pin wala', '9850000001', 'Kota', 'Meta Ad', 'Jeans', 'Ananya', 'callback', 'Call Later', 8, old, 'Call', '', '', old, 1, '324001', 'Rajasthan'],
         ['HP2', 'Bina pin', '9850000002', '', 'Meta Ad', 'Jeans', 'Ananya', 'callback', 'Call Later', 8, old, 'Call', '', '', old, 1, '', '']] });
const rh = await send([hi('l:h1', 'p:+919850000011'), hi('l:h2', 'p:+919850000012', { pincode: 'z:Agra', state: 'up', product: 'अभी_तय_नहीं_है।', pieces: '_1,000+_pieces' }),
  hi('l:h3', 'p:+919850000013', { pincode: 'z:999999' }), hi('l:h4', 'p:+919850000001'), hi('l:h5', 'p:+919850000002')]);
const H = Object.fromEntries(rh.data.results.map(x => [x.id, x]));
const h1 = lead('9850000011');
check(H['l:h1'].result === 'new' && h1.Name === 'जितेंद्र परसेंडिया' && h1.Product === 'Jeans + Cotton Trouser + Formal Trouser' && h1.Pincode === '458118' && h1.City && h1.State === 'Madhya Pradesh',
  'Hindi naya lead: naam, teeno product, pincode se city/state (' + h1.City + ', ' + h1.State + ')');
check(/Kitne piece: 100–500 piece/.test(h1.Note) && /Rajya \(form\): madya paradesh/.test(h1.Note) && !/Pincode/.test(h1.Note), 'note: piece, likha hua rajya; pincode mil gaya to note me nahi');
check(Date.parse(h1.CreatedAt) === Date.parse('2026-12-18T16:00:11Z'), 'form time (-05:00) sahi padha');
const h2 = lead('9850000012');
check(H['l:h2'].result === 'new' && h2.Product === '' && h2.Pincode === '' && h2.State === '' && h2.City === '' && /Pincode \(form\): Agra/.test(h2.Note) && /Kitne piece: 1,000\+ piece/.test(h2.Note),
  'galat pincode (Agra) → kuch nahi bhara, note me; "abhi tay nahi" → product khaali; 1,000+ piece');
const h3 = lead('9850000013');
check(h3.Pincode === '' && h3.State === '' && /Pincode: 999999/.test(h3.Note), 'list me na mila pincode → bhara nahi, note me');
check(lead('9850000001').Pincode === '324001' && lead('9850000001').City === 'Kota' && lead('9850000001').State === 'Rajasthan', 'purane ka pincode pehle se tha → nahi badla');
const hp2 = lead('9850000002');
check(hp2.Pincode === '458118' && hp2.State === 'Madhya Pradesh' && hp2.City !== '', 'purane ka pincode khaali tha → form wala bhara (' + hp2.City + ')');
const rh2 = await send([hi('l:h1', 'p:+919850000011')]);
check(rh2.data.results[0].result === 'done' && /naya lead bana tha/.test(rh2.data.results[0].msg), 'Hindi line dobara → pehle hi aa chuka, aur batata hai naya lead bana tha');

console.log(`\n${ok} passed, ${bad} failed`);
if (bad) process.exit(1);
