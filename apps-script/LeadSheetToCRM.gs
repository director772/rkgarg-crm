/** ============================================================
 * RK GARG LEADS (Meta form wali Google Sheet)  →  Smart CRM, apne aap
 * English aur Hindi (पूरा_नाम, डाक_कोड, राज्य) dono form wali Sheet me chalti hai.
 *
 * Ye script SIRF lead wali Sheet me lagti hai (Smart CRM Data wali Sheet me nahi).
 *
 * Kya karti hai:
 *  - Har 1 minute me Sheet dekhti hai. Jin lines ke aage "CRM me gaya?" khaali hai,
 *    sirf wahi CRM ko bhejti hai (purani lines dobara nahi jaati).
 *  - CRM batata hai kya hua, aur wahi "CRM me gaya?" column me likh deti hai:
 *      ✅ Naya lead bana        ↩ Number pehle se tha — naya nahi bana
 *      ✔ Pehle hi aa chuka      ⏭ Videshi / galat number      ❌ Dikkat (agli baar dobara)
 *  - Number pehle se CRM me ho to naya lead KABHI nahi banta (duplicate nahi).
 *  - Nayi line na ho to CRM ko call hi nahi jaati (Cloudflare bachta hai).
 *
 * Setup (ek baar):
 *  1. Sheet kholo → Extensions → Apps Script → is file ka poora code paste karo → Save.
 *  2. Sheet pe wapas aao, page refresh karo → upar menu "CRM" → "CRM se jodo".
 *  3. Key maangega → wahi lamba key daalo jo Cloudflare me LEAD_FORM_KEY rakha.
 *  4. Google permission maangega → Allow. Bas — ab har minute apne aap chalega.
 * ============================================================ */

const LS_DEFAULT_URL_ = 'https://rkgarg-crm.pages.dev';
const LS_STATUS_HEAD_ = 'CRM me gaya?';
const LS_BATCH_ = 50;

function onOpen() {
  SpreadsheetApp.getUi().createMenu('CRM')
    .addItem('CRM se jodo (ek baar)', 'lsSetup')
    .addItem('Abhi bhejo', 'lsSyncNow')
    .addItem('Band karo', 'lsStop')
    .addToUi();
}

/** Menu: key lo, check karo, har minute wala trigger lagao, ek baar abhi chalao. */
function lsSetup() {
  const ui = SpreadsheetApp.getUi();
  const r = ui.prompt('CRM se jodo', 'Cloudflare me jo LEAD_FORM_KEY rakha hai, wo yahan paste karo:', ui.ButtonSet.OK_CANCEL);
  if (r.getSelectedButton() !== ui.Button.OK) return;
  const key = String(r.getResponseText() || '').trim();
  if (key.length < 16) { ui.alert('Key chhota hai — poora key paste karo.'); return; }
  const props = PropertiesService.getScriptProperties();
  props.setProperty('LS_KEY', key);
  if (!props.getProperty('LS_URL')) props.setProperty('LS_URL', LS_DEFAULT_URL_);
  // Link check
  const res = UrlFetchApp.fetch(lsUrl_(), { method: 'get', muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) {
    ui.alert('CRM ne mana kiya (' + res.getResponseCode() + '): ' + res.getContentText().slice(0, 200) + '\n\nKey dobara check karo, ya Cloudflare me LEAD_FORM_KEY daal ke deploy hone do (2 minute).');
    return;
  }
  lsStop_();
  ScriptApp.newTrigger('lsSync').timeBased().everyMinutes(1).create();
  const n = lsSync();
  ui.alert('Jud gaya ✅\n\nAb har 1 minute me nayi lines apne aap CRM me jaayengi.\nAbhi ' + n + ' line bheji — "' + LS_STATUS_HEAD_ + '" column dekho.');
}

function lsSyncNow() {
  const n = lsSync();
  SpreadsheetApp.getUi().alert(n ? n + ' line CRM ko bheji — "' + LS_STATUS_HEAD_ + '" column dekho.' : 'Koi nayi line nahi thi.');
}

function lsStop() {
  lsStop_();
  SpreadsheetApp.getUi().alert('Band ho gaya. Dobara chalu karne ke liye "CRM se jodo".');
}
function lsStop_() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'lsSync') ScriptApp.deleteTrigger(t); });
}

function lsUrl_() {
  const p = PropertiesService.getScriptProperties();
  const base = String(p.getProperty('LS_URL') || LS_DEFAULT_URL_).replace(/\/+$/, '');
  return base + '/api/form-leads?key=' + encodeURIComponent(String(p.getProperty('LS_KEY') || ''));
}

/** Lead wala tab: jisme "id" aur "phone" column ho. */
function lsSheet_() {
  const sheets = SpreadsheetApp.getActiveSpreadsheet().getSheets();
  for (let i = 0; i < sheets.length; i++) {
    const sh = sheets[i];
    if (sh.getLastRow() < 1 || sh.getLastColumn() < 1) continue;
    const head = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(function (h) { return String(h).trim().toLowerCase(); });
    if (head.indexOf('id') >= 0 && head.indexOf('phone') >= 0) return sh;
  }
  return null;
}

/** Har minute: nayi lines CRM ko. Kitni bheji wo lautata hai. */
function lsSync() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return 0; // pichhla abhi chal raha hai
  try {
    if (!PropertiesService.getScriptProperties().getProperty('LS_KEY')) return 0;
    const sh = lsSheet_();
    if (!sh) return 0;
    let lastCol = sh.getLastColumn();
    let head = sh.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) { return String(h).trim(); });
    let stCol = head.indexOf(LS_STATUS_HEAD_) + 1;
    if (!stCol) { stCol = lastCol + 1; sh.getRange(1, stCol).setValue(LS_STATUS_HEAD_).setFontWeight('bold'); head.push(LS_STATUS_HEAD_); lastCol = stCol; }
    const lastRow = sh.getLastRow();
    if (lastRow < 2) return 0;
    const low = head.map(function (h) { return h.toLowerCase(); });
    const col = function (name) { return low.indexOf(name); };
    const like = function (word) { for (let i = 0; i < low.length; i++) if (low[i].indexOf(word) >= 0 && low[i] !== LS_STATUS_HEAD_.toLowerCase()) return i; return -1; };
    // Pehla jo mile (English form ya Hindi form — dono chalte hai)
    const pick = function () { for (let i = 0; i < arguments.length; i++) { const n = arguments[i]; const x = n.charAt(0) === '~' ? like(n.slice(1)) : col(n); if (x >= 0) return x; } return -1; };
    const C = { id: col('id'), created_time: col('created_time'), full_name: pick('full_name', '~नाम'), phone: col('phone'), city: pick('city', '~शहर'), company_name: col('company_name'),
      email: col('email'), ad_name: col('ad_name'), campaign_name: col('campaign_name'), form_name: col('form_name'), platform: col('platform'),
      product: pick('~product', '~प्रोडक्ट'), pieces: pick('~piece', '~पीस'), pincode: pick('post_code', 'zip_code', '~pincode', '~डाक'), state: pick('state', '~राज्य') };
    const vals = sh.getRange(2, 1, lastRow - 1, lastCol).getValues();
    const todo = [];
    vals.forEach(function (r) {
      const id = String(r[C.id] || '').trim();
      const st = String(r[stCol - 1] || '');
      if (!id || (st && st.charAt(0) !== '❌')) return; // khaali line ya pehle hi gayi
      const o = {};
      Object.keys(C).forEach(function (k) {
        if (C[k] < 0) return;
        const v = r[C[k]];
        o[k] = v instanceof Date ? v.toISOString() : String(v == null ? '' : v);
      });
      todo.push(o);
    });
    if (!todo.length) return 0;

    const results = {};
    for (let i = 0; i < todo.length; i += LS_BATCH_) {
      const part = todo.slice(i, i + LS_BATCH_);
      const res = UrlFetchApp.fetch(lsUrl_(), { method: 'post', contentType: 'application/json', payload: JSON.stringify({ leads: part }), muteHttpExceptions: true });
      let data = null;
      try { data = JSON.parse(res.getContentText()); } catch (e) {}
      if (res.getResponseCode() !== 200 || !data || !data.ok) {
        const msg = '❌ CRM se jawab nahi aaya (' + res.getResponseCode() + ') — agli minute dobara';
        part.forEach(function (p) { results[p.id] = msg; });
        break;
      }
      (data.results || []).forEach(function (x) { results[x.id] = lsStatusText_(x); });
    }

    // Likhne se pehle id aur status dobara padho (beech me Meta ne upar nayi line daali ho to galat line pe na likhe;
    // jo status pehle se likha hai — ❌ chhod ke — use kabhi nahi badalte)
    const n = sh.getLastRow() - 1;
    const ids = sh.getRange(2, C.id + 1, n, 1).getValues();
    const sts = sh.getRange(2, stCol, n, 1).getValues();
    ids.forEach(function (r, i) {
      const id = String(r[0] || '').trim();
      const old = String(sts[i][0] || '');
      if (id && results[id] && (!old || old.charAt(0) === '❌')) sh.getRange(i + 2, stCol).setValue(results[id]);
    });
    SpreadsheetApp.flush(); // turant Sheet me — agli minute wala run ye lines dobara na bheje
    return todo.length;
  } finally {
    lock.releaseLock();
  }
}

function lsStatusText_(x) {
  const when = Utilities.formatDate(new Date(), 'Asia/Kolkata', 'dd-MMM h:mm a');
  const icon = { 'new': '✅', 'filled': '↩', 'again': '↩', 'done': '✔', 'skip': '⏭', 'error': '❌' }[x.result] || '❌';
  return icon + ' ' + (x.msg || x.result) + ' · ' + when;
}
