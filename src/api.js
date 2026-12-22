// Smart CRM — API router. The browser calls POST /api/<functionName> with
// { token, args } — the same function names the Apps Script version used.
import * as auth from './auth.js';
import * as crm from './crm.js';
import * as legacy from './legacy.js';
import * as analysis from './analysis.js';
import { syncApi } from './sync.js';
import { handleWebhook } from './whatsapp.js';
import { handleFormLeads } from './formleads.js';
import { UserError } from './util.js';
import { SCHEMA_STATEMENTS } from './schema.js';

/** Creates any missing tables once per server start (safe, never deletes data). */
let schemaReady = null;
/** Columns added after the first version: purani database me ek baar apne aap jud jaate hai. */
const ADDED_COLUMNS = { Leads: ['Pincode', 'State'], LeadClaims: ['Pin'] };
async function addMissingColumns(db) {
  for (const [table, cols] of Object.entries(ADDED_COLUMNS)) {
    const have = new Set(((await db.prepare(`PRAGMA table_info(${table})`).all()).results || []).map(r => r.name));
    for (const c of cols) if (!have.has(c)) {
      try { await db.prepare(`ALTER TABLE ${table} ADD COLUMN ${c} TEXT DEFAULT ''`).run(); }
      catch (e) { if (!/duplicate column/i.test(String(e && e.message || e))) throw e; }
    }
  }
}
function ensureSchema(db) {
  if (!schemaReady) schemaReady = db.batch(SCHEMA_STATEMENTS.map(sql => db.prepare(sql))).then(() => addMissingColumns(db)).then(() => crm.fixNotPickedNotesOnce(db).then(n => { if (n) analysis.forgetAnalysis(); }).catch(e => console.error('np fix', e))).then(() => crm.undoStaleVisitsOnce(db).then(n => { if (n) analysis.forgetAnalysis(); }).catch(e => console.error('visit undo', e))).catch(e => { schemaReady = null; throw e; });
  return schemaReady;
}

const WITH_SESSION = {
  getBootstrapData: crm.getBootstrapData,
  getMyQueueSummary: crm.getMyQueueSummary,
  getNextLead: crm.getNextLead,
  getMyCallsData: crm.getMyCallsData,
  getOwnerDashboard: crm.getOwnerDashboard,
  checkDuplicateMobile: crm.checkDuplicateMobile,
  getCustomerProfile: crm.getCustomerProfile,
  searchCustomers: crm.searchCustomers,
  searchEverywhere: crm.searchEverywhere,
  resetCaches: crm.resetCaches,
  getMyQueueDetails: crm.getMyQueueDetails,
  getOwnerCallReport: crm.getOwnerCallReport,
  getVisitDashboard: crm.getVisitDashboard,
  getCrmScreenData: crm.getCrmScreenData,
  getDashboardExcelData: crm.getDashboardExcelData,
  getOwnerSummary: crm.getOwnerSummary,
  getDailyMis: crm.getDailyMis,
  getOwnerHome: crm.getOwnerHome,
  getOwnerList: crm.getOwnerList,
  getMisLists: crm.getMisLists,
  getListMilaan: crm.getListMilaan,
  getSourceList: crm.getSourceList,
  getLiveToday: crm.getLiveToday,
  getRotation: crm.getRotation,
  getRotationList: crm.getRotationList,
  getStaleCustomers: crm.getStaleCustomers,
  updateCustomersCrm: crm.updateCustomersCrm,
  getFunnelList: crm.getFunnelList,
  getStateList: crm.getStateList,
  createLead: crm.createLead,
  createLeadAndCall: crm.createLeadAndCall,
  updateLead: crm.updateLead,
  saveCallOutcome: crm.saveCallOutcome,
  openLead: crm.openLead,
  setLeadCold: crm.setLeadCold,
  saveLegacyDetailsAndCall: crm.saveLegacyDetailsAndCall,
  saveCustomerVisit: crm.saveCustomerVisit,
  analyzeBulkUpload: legacy.analyzeBulkUpload,
  approveBulkUpload: legacy.approveBulkUpload,
  getLegacyQueue: legacy.getLegacyQueue,
  getLegacyPage: legacy.getLegacyPage,
  resolveLegacyRecord: legacy.resolveLegacyRecord,
  getOwnerAnalysis: analysis.getOwnerAnalysis,
  getTeamCard: analysis.getTeamCard,
  getHealthCard: analysis.getHealthCard,
  getAnalysisList: analysis.getAnalysisList,
  setCallTarget: analysis.setCallTarget,
  adminListUsers: auth.adminListUsers,
  adminCreateCrmUser: auth.adminCreateCrmUser,
  adminRemoveCrmAccess: auth.adminRemoveCrmAccess
};

const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
});

export async function handle(request, env, name) {
  // WhatsApp ad leads (provider yahan bhejta hai). GET bhi chalta hai (link check / Meta verify).
  if (name === 'wa-webhook') {
    if (!env.DB) return json({ ok: false, error: 'Database is not connected.' }, 500);
    try { await ensureSchema(env.DB); } catch (e) { console.error('schema', e); return json({ ok: false, error: 'Server error.' }, 500); }
    return handleWebhook(request, env);
  }
  // Meta Lead Form wali Google Sheet (Apps Script) yahan nayi lines bhejti hai.
  if (name === 'form-leads') {
    if (!env.DB) return json({ ok: false, error: 'Database is not connected.' }, 500);
    try { await ensureSchema(env.DB); } catch (e) { console.error('schema', e); return json({ ok: false, error: 'Server error.' }, 500); }
    return handleFormLeads(request, env);
  }
  if (request.method !== 'POST') return json({ ok: false, error: 'Use POST.' }, 405);
  if (!env.DB) return json({ ok: false, error: 'Database is not connected. In Cloudflare: Settings > Bindings > add D1 database as DB.' }, 500);
  let body;
  try { body = await request.json(); } catch (e) { return json({ ok: false, error: 'Bad request.' }, 400); }
  try {
    await ensureSchema(env.DB);
    let result;
    if (name === 'sync') result = await syncApi(env, body || {});
    else if (name === 'login') result = await auth.login(env, ...(body.args || []));
    else if (name === 'logout') result = await auth.logout(env, ...(body.args || []));
    else if (Object.prototype.hasOwnProperty.call(WITH_SESSION, name)) {
      const session = await auth.requireSession(env, body.token);
      result = await WITH_SESSION[name](env, session, ...(Array.isArray(body.args) ? body.args : []));
      // Kuch save hua → Analysis ka 60 sec wala yaad kiya data hatao, agli baar taaza aaye.
      if (/^(save|create|update|resolve|approve|adminCreate|adminRemove|setCallTarget|setLeadCold)/.test(name)) analysis.forgetAnalysis();
    } else return json({ ok: false, error: 'Unknown action: ' + name }, 404);
    return json({ ok: true, result: result === undefined ? null : result });
  } catch (e) {
    const known = e instanceof UserError;
    if (!known) console.error(name, e && e.stack || e);
    // Unknown server errors: plain message; data is never half-saved (each save is one transaction).
    return json({ ok: false, error: known ? e.message : 'Server error: ' + String(e && e.message || e).slice(0, 300) }, known ? 200 : 500);
  }
}
