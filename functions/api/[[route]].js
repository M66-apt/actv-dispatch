/**
 * Angthong Cable TV — Cloudflare Pages Function
 * Handles all /api/* routes → D1 database (angthong-db)
 *
 * Auth: every request (except the public ones below) needs
 *       Authorization: Bearer <token>   (token comes from a login endpoint)
 *
 * Public:
 *   GET    /api/staff                      names for the login screen
 *   GET    /api/roles                      role names (perms only when signed in)
 *   POST   /api/staff/:id/login   { pin }  -> { token, user, perms, isDefault }
 *   POST   /api/auth/admin        { pin }  -> { token, user, perms }
 *   PUT    /api/staff/:id/pin     { oldPin, newPin }   (needs the old PIN)
 *
 * Signed in (permission in brackets):
 *   POST   /api/auth/logout
 *   GET    /api/jobs            [jobs.view]  (comm.* only → own jobs)
 *   POST   /api/jobs            [jobs.create]
 *   PUT    /api/jobs/:id        [jobs.edit] full · [jobs.upload] files · [jobs.verify] checks/status
 *   DELETE /api/jobs/:id        [jobs.delete]
 *   POST   /api/jobs/:id/arrive { lat?, lng? }  stamp arrival (server time) [assignee · jobs.verify · jobs.edit]
 *   GET    /api/customers               [jobs.view]  ทะเบียนลูกค้า (รหัส ชื่อ เบอร์ ที่อยู่ หมายเหตุ)
 *   PUT    /api/customers/:code         [jobs.create|jobs.edit] เพิ่ม/แก้ไข · DELETE [admin]
 *   POST   /api/customers/import { rows, overwrite }   [jobs.edit]
 *   POST   /api/customers/assign { items:[{jobId,code}] }  เติมรหัสให้ใบงานเก่า [jobs.edit]
 *   (บันทึกงานที่มีรหัสลูกค้า → เพิ่มลูกค้าใหม่อัตโนมัติ · custUpdate:true → อัปเดตชื่อ/เบอร์ของรหัสเดิม)
 *   GET    /api/incentive            config + locked months [comm.view|comm.all]
 *   PUT    /api/incentive/config     [admin]
 *   GET    /api/job-types            [jobs.view] ประเภทงาน (แอดมินเพิ่มเองได้) · PUT [admin]
 *   POST   /api/incentive/lock/:month { snapshot }   · DELETE = unlock [admin]
 *   GET    /api/sales           [sales.view] (comm.* only → own sales)
 *   POST   /api/sales           [sales.create]
 *   PUT    /api/sales/:id       [sales.edit] full · [sales.upload] receipt only
 *   DELETE /api/sales/:id       [sales.delete]
 *   GET    /api/roles
 * Admin only:
 *   POST/PUT/DELETE /api/staff[/:id] · PUT /api/staff/:id/pin {reset:true,newPin}
 *   POST/PUT/DELETE /api/roles[/:id]
 *   PUT    /api/auth/admin-pin  { oldPin, newPin }
 *   GET    /api/logs?limit&offset&actor&entity&q&month
 * Channel check (ห้องส่ง):
 *   GET    /api/channels                [ch.view]   · POST/PUT/DELETE, POST /api/channels/import  [ch.manage]
 *   GET    /api/checks?date= | ?month=  [ch.view]
 *   PUT    /api/checks/:date/:channelId { status: ok|warn|down|'', note }   [ch.check]
 *   POST   /api/checks/:date/all-ok     [ch.check]
 *   GET    /api/chk-config              [ch.view]   { slots, roster }      · PUT [ch.manage]
 *   GET    /api/slot-checks?date=       [ch.view]   · ?month= daily summary
 *   PUT    /api/slot-checks/:date/:slot { staff, issues:[{ch,num,name,problem,fix,fixed}], note }  [ch.check]
 *   DELETE /api/slot-checks/:date/:slot?staff=   undo a check (own / entered by you, today · ch.proxy today · ch.manage any)
 *   POST   /api/slot-checks/:date/:slot/rename { from, to }   fix a wrongly chosen name [ch.proxy today · ch.manage any]
 *          (staff = the signed-in person, today only; anyone may add an extra check — ch.manage may record for others / other days)
 */

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

const cleanCode = v => String(v ?? '').trim().replace(/\s+/g, '').toUpperCase().slice(0, 40);
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json' },
  });
}

function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

function nowLocal() {
  return new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Bangkok' }).replace(' ', 'T');
}

function vFilled(v) {
  if (v === null || v === undefined || v === false || v === '') return false;
  if (Array.isArray(v)) return v.length > 0;
  return true;
}
const allVerified = v => ['v1', 'v2', 'v3', 'v4', 'v5'].every(k => vFilled(v?.[k]));
function safeJSON(str, fallback) {
  try { return JSON.parse(str); } catch { return fallback; }
}

// ════════════════════════════════════════════════════════════════
// PERMISSIONS
// ════════════════════════════════════════════════════════════════
const ALL_PERMS = [
  'jobs.view', 'jobs.create', 'jobs.edit', 'jobs.delete', 'jobs.upload', 'jobs.verify',
  'sales.view', 'sales.create', 'sales.edit', 'sales.delete', 'sales.upload',
  'comm.view', 'comm.all',
  'ch.view', 'ch.check', 'ch.manage', 'ch.proxy',
  'car.view', 'car.log', 'car.manage',
];
// Same as what non-admin staff could do before permissions existed
const DEFAULT_STAFF_PERMS = ['jobs.view', 'jobs.upload', 'jobs.verify', 'sales.view', 'sales.upload', 'comm.view', 'comm.all', 'ch.view', 'ch.check'];
const CH_STATUS = ['ok', 'warn', 'down'];
const CH_COUNT = 90;
const DEFAULT_ROLES = [
  ['technician', 'ช่างเทคนิค'],
  ['sale', 'พนักงานขาย'],
  ['lead', 'หัวหน้า'],
];
const SESSION_HOURS = 24;
const DEFAULT_PIN = '1234';

// ── Schema upgrades (run once per worker, safe to repeat) ─────────────────────
let colsReady = false;
// เวอร์ชันโครงสร้างฐานข้อมูล: เพิ่มคอลัมน์/ตารางใหม่เมื่อไร ให้เปลี่ยนเลขนี้ → ระบบตรวจทุกตารางอีกครั้งเดียว
// (ครั้งต่อ ๆ ไปเช็กแค่ 1 query ทำให้ระบบตื่นเร็ว ไม่ทำให้ LINE webhook timeout)
const SCHEMA_V = '2026-12-21';
async function ensureCols(env) {
  if (colsReady) return;
  try {
    const v = await env.DB.prepare(`SELECT value FROM settings WHERE key='schema_v'`).first();
    if (v?.value === SCHEMA_V) { colsReady = true; return; }
  } catch (e) { /* ยังไม่มีตาราง settings */ }
  const run = async (sql) => { try { await env.DB.prepare(sql).run(); } catch (e) { /* exists */ } };
  await run(`ALTER TABLE staff ADD COLUMN pin_hash TEXT`);
  await run(`ALTER TABLE jobs  ADD COLUMN receipt_at TEXT`);
  await run(`ALTER TABLE jobs  ADD COLUMN done_at TEXT`);
  await run(`ALTER TABLE sales ADD COLUMN receipt_at TEXT`);
  await run(`ALTER TABLE jobs  ADD COLUMN pay_cycle TEXT`);    // manual payout month 'YYYY-MM' (empty = automatic)
  await run(`ALTER TABLE sales ADD COLUMN pay_cycle TEXT`);
  await run(`ALTER TABLE jobs  ADD COLUMN verified_at TEXT`);
  await run(`ALTER TABLE jobs  ADD COLUMN job_type TEXT`);       // repair | install_nc | install_cctv | install_other | service
  await run(`ALTER TABLE jobs  ADD COLUMN customer_code TEXT`);
  await run(`ALTER TABLE jobs  ADD COLUMN appoint_at TEXT`);     // 'YYYY-MM-DDTHH:MM' (Bangkok)
  await run(`ALTER TABLE jobs  ADD COLUMN arrive_at TEXT`);
  await run(`ALTER TABLE jobs  ADD COLUMN arrive_geo TEXT`);
  await run(`ALTER TABLE jobs  ADD COLUMN arrive_by TEXT`);
  await run(`CREATE TABLE IF NOT EXISTS customers (code TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', phone TEXT DEFAULT '', address TEXT DEFAULT '', note TEXT DEFAULT '', created_at TEXT, updated_at TEXT, updated_by TEXT)`);
  await run(`CREATE TABLE IF NOT EXISTS inc_locks (month TEXT PRIMARY KEY, data TEXT, locked_at TEXT, locked_by TEXT)`);  // date all 5 verify checks became complete
  await run(`CREATE TABLE IF NOT EXISTS roles (id TEXT PRIMARY KEY, label TEXT NOT NULL, perms TEXT DEFAULT '[]', sort INTEGER DEFAULT 0)`);
  await run(`CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)`);
  await run(`CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, staff_id TEXT, name TEXT, role TEXT, created_at TEXT, expires_at TEXT)`);
  await run(`CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT, actor TEXT, actor_role TEXT,
    action TEXT, entity TEXT, entity_id TEXT, label TEXT, changes TEXT, ip TEXT)`);
  await run(`CREATE INDEX IF NOT EXISTS idx_audit_at ON audit_log(at DESC)`);
  await run(`CREATE INDEX IF NOT EXISTS idx_audit_entity ON audit_log(entity, entity_id)`);
  // channel check (ห้องส่ง)
  await run(`CREATE TABLE IF NOT EXISTS channels (id TEXT PRIMARY KEY, num INTEGER, name TEXT, grp TEXT DEFAULT '', active INTEGER DEFAULT 1)`);
  await run(`CREATE TABLE IF NOT EXISTS channel_checks (date TEXT, channel_id TEXT, status TEXT, note TEXT, checked_by TEXT, checked_at TEXT, PRIMARY KEY (date, channel_id))`);
  const cc = await env.DB.prepare(`SELECT COUNT(*) AS n FROM channels`).first();
  if (!cc?.n) {
    const st = [];
    for (let i = 1; i <= CH_COUNT; i++) st.push(env.DB.prepare(`INSERT OR IGNORE INTO channels (id,num,name) VALUES (?,?,?)`).bind('ch' + i, i, `ช่อง ${i}`));
    for (let i = 0; i < st.length; i += 50) await env.DB.batch(st.slice(i, i + 50));
  }
  // seed roles once
  const c = await env.DB.prepare(`SELECT COUNT(*) AS n FROM roles`).first();
  if (!c?.n) {
    for (const [i, [id, label]] of DEFAULT_ROLES.entries()) {
      await env.DB.prepare(`INSERT OR IGNORE INTO roles (id,label,perms,sort) VALUES (?,?,?,?)`)
        .bind(id, label, JSON.stringify(DEFAULT_STAFF_PERMS), i).run();
    }
  }
  await run(`CREATE TABLE IF NOT EXISTS slot_checks (date TEXT, slot TEXT, staff TEXT, checked_at TEXT, updated_at TEXT,
    issues TEXT DEFAULT '[]', note TEXT DEFAULT '', created_by TEXT, PRIMARY KEY (date, slot, staff))`);
  await run(`ALTER TABLE slot_checks ADD COLUMN updated_by TEXT`);
  // one-time: give existing roles view+check on the new channel page
  const mig = await env.DB.prepare(`SELECT value FROM settings WHERE key='mig_ch_perms'`).first();
  if (!mig) {
    const { results: rs } = await env.DB.prepare(`SELECT id, perms FROM roles`).all();
    for (const r of rs) {
      const p = new Set(safeJSON(r.perms, [])); p.add('ch.view'); p.add('ch.check');
      await env.DB.prepare(`UPDATE roles SET perms=? WHERE id=?`).bind(JSON.stringify([...p]), r.id).run();
    }
    await env.DB.prepare(`INSERT OR REPLACE INTO settings (key,value) VALUES ('mig_ch_perms','1')`).run();
  }
  // Backfill commission dates for rows that existed before these columns
  await env.DB.prepare(`UPDATE jobs SET receipt_at = substr(updated_at,1,10)
    WHERE receipt_at IS NULL AND COALESCE(receipt_data,'') <> ''`).run();
  await env.DB.prepare(`UPDATE jobs SET done_at = COALESCE(NULLIF(completion_date,''), substr(updated_at,1,10))
    WHERE done_at IS NULL AND status = 'done'`).run();
  await env.DB.prepare(`UPDATE sales SET receipt_at = substr(updated_at,1,10)
    WHERE receipt_at IS NULL AND COALESCE(receipt_data,'') <> ''`).run();
  { // backfill verified_at for jobs that were already fully verified
    const { results } = await env.DB.prepare(`SELECT id, verify, updated_at FROM jobs WHERE verified_at IS NULL`).all();
    const st = results.filter(r => allVerified(safeJSON(r.verify, {})))
      .map(r => env.DB.prepare(`UPDATE jobs SET verified_at=? WHERE id=?`).bind(String(r.updated_at || '').slice(0, 10), r.id));
    for (let i = 0; i < st.length; i += 50) await env.DB.batch(st.slice(i, i + 50));
  }
  { // ทะเบียนลูกค้า: ครั้งแรกดึงจากใบงานที่มีรหัสลูกค้าแล้ว (ใช้ชื่อ/เบอร์จากงานล่าสุด)
    const done = await env.DB.prepare(`SELECT value FROM settings WHERE key='cust_backfill'`).first();
    if (!done) {
      const now = nowLocal();
      const { results } = await env.DB.prepare(`SELECT customer_code AS code, customer AS name, phone FROM jobs
        WHERE COALESCE(customer_code,'') <> '' ORDER BY report_date DESC, created_at DESC`).all();
      const seen = new Set(), st = [];
      for (const r of results) {
        const code = cleanCode(r.code); if (!code || seen.has(code)) continue; seen.add(code);
        st.push(env.DB.prepare(`INSERT OR IGNORE INTO customers (code,name,phone,created_at,updated_at,updated_by) VALUES (?,?,?,?,?,?)`)
          .bind(code, r.name || '', r.phone || '', now, now, 'ระบบ (จากใบงาน)'));
      }
      for (let i = 0; i < st.length; i += 50) await env.DB.batch(st.slice(i, i + 50));
      await env.DB.prepare(`INSERT OR REPLACE INTO settings (key,value) VALUES ('cust_backfill',?)`).bind(now).run();
    }
  }
  await run(`CREATE TABLE IF NOT EXISTS vehicles (id TEXT PRIMARY KEY, plate TEXT NOT NULL, model TEXT, tank REAL, odo_init INTEGER, init_date TEXT, active INTEGER DEFAULT 1, sort INTEGER DEFAULT 0)`);
  await run(`CREATE TABLE IF NOT EXISTS odo_reads (id TEXT PRIMARY KEY, vehicle_id TEXT, date TEXT, at TEXT, odo INTEGER, kind TEXT, driver TEXT, img TEXT, src TEXT, by TEXT, line_msg TEXT, created_at TEXT)`);
  await run(`CREATE INDEX IF NOT EXISTS idx_odo_v ON odo_reads (vehicle_id, at)`);
  await run(`CREATE TABLE IF NOT EXISTS fuel_logs (id TEXT PRIMARY KEY, vehicle_id TEXT, date TEXT, at TEXT, odo INTEGER, liters REAL, amount REAL, full INTEGER DEFAULT 0, driver TEXT, img TEXT, src TEXT, by TEXT, line_msg TEXT, created_at TEXT)`);
  await run(`CREATE TABLE IF NOT EXISTS line_users (uid TEXT PRIMARY KEY, name TEXT, pic TEXT, staff TEXT, first_at TEXT, last_at TEXT, msgs INTEGER DEFAULT 0)`);
  await run(`CREATE TABLE IF NOT EXISTS line_events (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT, uid TEXT, kind TEXT, text TEXT)`);
  { // รถเริ่มต้น 3 คัน (ครั้งแรกเท่านั้น)
    const n = await env.DB.prepare(`SELECT COUNT(*) AS n FROM vehicles`).first();
    const seeded = await env.DB.prepare(`SELECT value FROM settings WHERE key='car_seed'`).first();
    if (!n?.n && !seeded) {
      await env.DB.batch([['กข 4399', 0], ['บต 1874', 1], ['ตส 4554', 2]].map(([p, i]) =>
        env.DB.prepare(`INSERT INTO vehicles (id,plate,model,active,sort) VALUES (?,?,?,1,?)`).bind(uid(), p, 'TOYOTA', i)));
      await env.DB.prepare(`INSERT OR REPLACE INTO settings (key,value) VALUES ('car_seed','1')`).run();
    }
  }
  try { await env.DB.prepare(`INSERT OR REPLACE INTO settings (key,value) VALUES ('schema_v',?)`).bind(SCHEMA_V).run(); } catch (e) {}
  colsReady = true;
}

// ── Sessions ──────────────────────────────────────────────────────────────────
function newToken() {
  const b = new Uint8Array(24); crypto.getRandomValues(b);
  return [...b].map(x => x.toString(16).padStart(2, '0')).join('');
}
async function createSession(env, { staffId = null, name, role }) {
  const token = newToken();
  const now = new Date();
  const exp = new Date(now.getTime() + SESSION_HOURS * 3600e3).toISOString();
  await env.DB.prepare(`INSERT INTO sessions (token,staff_id,name,role,created_at,expires_at) VALUES (?,?,?,?,?,?)`)
    .bind(token, staffId, name, role, now.toISOString(), exp).run();
  // housekeeping
  await env.DB.prepare(`DELETE FROM sessions WHERE expires_at < ?`).bind(now.toISOString()).run();
  return token;
}
async function permsForRole(env, role) {
  if (role === 'admin') return new Set(ALL_PERMS);
  const r = await env.DB.prepare(`SELECT perms FROM roles WHERE id=?`).bind(role).first();
  return new Set(safeJSON(r?.perms, []).filter(p => ALL_PERMS.includes(p)));
}
async function getMe(request, env) {
  const h = request.headers.get('Authorization') || '';
  const token = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
  if (!token) return null;
  const s = await env.DB.prepare(`SELECT * FROM sessions WHERE token=?`).bind(token).first();
  if (!s || s.expires_at < new Date().toISOString()) return null;
  let name = s.name, role = s.role;
  if (s.staff_id) { // pick up renames / role changes immediately
    const st = await env.DB.prepare(`SELECT name, role FROM staff WHERE id=?`).bind(s.staff_id).first();
    if (!st) return null; // staff deleted → session dead
    name = st.name; role = st.role || 'technician';
  }
  const perms = await permsForRole(env, role);
  return { token, staffId: s.staff_id, name, role, isAdmin: role === 'admin', perms, can: p => perms.has(p) };
}
function deny(me, msg = 'ไม่มีสิทธิ์ทำรายการนี้') {
  return me ? json({ error: msg }, 403) : json({ error: 'กรุณาเข้าสู่ระบบ', auth: true }, 401);
}

// ── PIN helpers ───────────────────────────────────────────────────────────────
async function sha(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}
const hashPin = (id, pin) => sha(`actv:${id}:${pin}`);
async function checkPin(row, pin) {
  if (!row) return false;
  if (!row.pin_hash) return String(pin) === DEFAULT_PIN;
  return (await hashPin(row.id, String(pin))) === row.pin_hash;
}
// 5 wrong PINs in 15 minutes → locked for the rest of that window
async function tooManyFails(env, entityId) {
  const t = new Date(Date.now() - 15 * 60e3).toLocaleString('sv-SE', { timeZone: 'Asia/Bangkok' });
  const r = await env.DB.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE action='login_fail' AND entity_id=? AND at >= ?`)
    .bind(entityId, t).first();
  return (r?.n ?? 0) >= 5;
}

// ── Audit log ─────────────────────────────────────────────────────────────────
async function audit(env, request, me, action, entity, entityId, label, changes) {
  try {
    await env.DB.prepare(`INSERT INTO audit_log (at,actor,actor_role,action,entity,entity_id,label,changes,ip) VALUES (?,?,?,?,?,?,?,?,?)`)
      .bind(
        new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Bangkok' }),
        me?.name ?? '—', me?.role ?? '', action, entity, entityId ?? '', label ?? '',
        changes ? JSON.stringify(changes) : null,
        request.headers.get('CF-Connecting-IP') || ''
      ).run();
  } catch (e) { console.error('audit failed', e); }
}
const FILE_FIELDS = new Set(['receiptData', 'jobFormData']);
function fileState(v) { return v ? 'มีไฟล์' : 'ไม่มีไฟล์'; }
// returns [{f, from, to}] for fields that changed
function diff(oldObj, newObj, fields) {
  const out = [];
  for (const f of fields) {
    let a = oldObj?.[f], b = newObj?.[f];
    if (FILE_FIELDS.has(f)) {
      if (!!a === !!b && (!a || a === b)) continue;
      out.push({ f, from: fileState(a), to: a && b && a !== b ? 'แนบไฟล์ใหม่' : fileState(b) });
      continue;
    }
    const norm = v => (v === null || v === undefined) ? '' : (typeof v === 'object' ? JSON.stringify(v) : String(v));
    if (norm(a) !== norm(b)) out.push({ f, from: a ?? '', to: b ?? '' });
  }
  return out;
}
function snapshot(obj, fields) {
  const o = {};
  for (const f of fields) o[f] = FILE_FIELDS.has(f) ? fileState(obj?.[f]) : obj?.[f];
  return o;
}
const JOB_FIELDS = ['jobNumber', 'reportDate', 'customer', 'phone', 'details', 'dueDate', 'techReport', 'status',
  'assignees', 'completionDate', 'serviceFee', 'verify', 'receiptData', 'jobFormData', 'payCycle', 'jobType', 'customerCode', 'appointAt', 'arriveAt'];
const JOB_TYPES = ['repair', 'install_nc', 'install_cctv', 'install_other', 'service'];
const cleanDT = v => { const m = String(v ?? '').trim().replace(' ', 'T').match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/); return m ? `${m[1]}T${m[2]}` : ''; };
const cleanCycle = v => (/^\d{4}-\d{2}$/.test(String(v ?? '')) ? String(v) : '');
const SALE_FIELDS = ['payCycle', 'saleDate', 'customer', 'phone', 'details', 'amount', 'commType', 'staff', 'receiptData'];

// ════════════════════════════════════════════════════════════════
// ROUTER
// ════════════════════════════════════════════════════════════════
export async function onRequest(context) {
  const { request, env, params } = context;
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

  const route = params.route || [];
  const resource = route[0];
  const id = route[1];
  const sub = route[2];
  const method = request.method;

  // LINE webhook: ตอบ LINE ทันที (ตรวจลายเซ็นไม่ต้องใช้ฐานข้อมูล) แล้วค่อยทำงานต่อเบื้องหลัง
  if (resource === 'line' && id === 'webhook' && method === 'POST') {
    try { return await lineWebhook(context); } catch (e) { return json({ ok: true }); }
  }

  try {
    await ensureCols(env);

    // ── Public endpoints ────────────────────────────────────────
    if (resource === 'staff' && !id && method === 'GET') return await getStaff(env, await getMe(request, env));
    if (resource === 'staff' && id && sub === 'login' && method === 'POST') return await staffLogin(id, request, env);
    if (resource === 'staff' && id && sub === 'pin' && method === 'PUT') return await staffSetPin(id, request, env, await getMe(request, env));
    if (resource === 'auth' && id === 'admin' && method === 'POST') return await adminLogin(request, env);
    if (resource === 'roles' && !id && method === 'GET') return await getRoles(env, await getMe(request, env));

    // ── Everything else needs a session ─────────────────────────
    const me = await getMe(request, env);
    if (!me) return deny(null);

    if (resource === 'auth') {
      if (id === 'logout' && method === 'POST') {
        await env.DB.prepare(`DELETE FROM sessions WHERE token=?`).bind(me.token).run();
        return json({ ok: true });
      }
      if (id === 'me' && method === 'GET') return json({ user: { name: me.name, role: me.role, id: me.staffId }, perms: [...me.perms] });
      if (id === 'admin-pin' && method === 'PUT') return me.isAdmin ? await adminSetPin(request, env, me) : deny(me);
    }

    if (resource === 'jobs') {
      if (!id) {
        if (method === 'GET') return await getJobs(env, me);
        if (method === 'POST') return me.can('jobs.create') ? await createJob(request, env, me) : deny(me);
      } else {
        if (sub === 'arrive' && method === 'POST') return await arriveJob(id, request, env, me);
        if (method === 'PUT') return await updateJob(id, request, env, me);
        if (method === 'DELETE') return me.can('jobs.delete') ? await deleteJob(id, request, env, me) : deny(me);
      }
    }

    if (resource === 'sales') {
      if (!id) {
        if (method === 'GET') return await getSales(env, me);
        if (method === 'POST') return me.can('sales.create') ? await createSale(request, env, me) : deny(me);
      } else {
        if (method === 'PUT') return await updateSale(id, request, env, me);
        if (method === 'DELETE') return me.can('sales.delete') ? await deleteSale(id, request, env, me) : deny(me);
      }
    }

    if (resource === 'roles') {
      if (!me.isAdmin) return deny(me);
      if (!id && method === 'POST') return await createRole(request, env, me);
      if (id && method === 'PUT') return await updateRole(id, request, env, me);
      if (id && method === 'DELETE') return await deleteRole(id, request, env, me);
    }

    if (resource === 'staff') {
      if (!me.isAdmin) return deny(me);
      if (!id && method === 'POST') return await createStaff(request, env, me);
      if (id && !sub && method === 'PUT') return await updateStaff(id, request, env, me);
      if (id && !sub && method === 'DELETE') return await deleteStaff(id, request, env, me);
    }

    if (resource === 'customers') {
      if (!id && method === 'GET') return me.can('jobs.view') ? await getCustomers(env) : deny(me);
      if (id === 'import' && method === 'POST') return me.can('jobs.edit') ? await importCustomers(request, env, me) : deny(me);
      if (id === 'assign' && method === 'POST') return me.can('jobs.edit') ? await assignCustomerCodes(request, env, me) : deny(me);
      if (id && method === 'PUT') return await putCustomer(id, request, env, me);
      if (id && method === 'DELETE') return me.isAdmin ? await deleteCustomer(id, request, env, me) : deny(me);
    }

    if (resource === 'cars') {
      if (!id && method === 'GET') return me.can('car.view') ? await getCars(env, me) : deny(me);
      if (id === 'img' && sub && method === 'GET') return me.can('car.view') ? await getCarImg(sub, route[3], env) : deny(me);
      if (id === 'vehicles' && method === 'PUT') return me.can('car.manage') ? await putVehicles(request, env, me) : deny(me);
      if (id === 'reads' && !sub && method === 'POST') return me.can('car.log') ? await postRead(request, env, me) : deny(me);
      if (id === 'reads' && sub && method === 'PUT') return me.can('car.manage') ? await putRead(sub, request, env, me) : deny(me);
      if (id === 'reads' && sub && method === 'DELETE') return me.can('car.manage') ? await delRow('odo_reads', sub, request, env, me) : deny(me);
      if (id === 'fuel' && !sub && method === 'POST') return me.can('car.log') ? await postFuel(request, env, me) : deny(me);
      if (id === 'fuel' && sub && method === 'PUT') return me.can('car.manage') ? await putFuel(sub, request, env, me) : deny(me);
      if (id === 'fuel' && sub && method === 'DELETE') return me.can('car.manage') ? await delRow('fuel_logs', sub, request, env, me) : deny(me);
    }
    if (resource === 'line') {
      if (!me.can('car.manage')) return deny(me);
      if (id === 'config' && method === 'GET') return await getLineConfig(env);
      if (id === 'config' && method === 'PUT') return await putLineConfig(request, env, me);
      if (id === 'users' && sub && method === 'PUT') return await putLineUser(sub, request, env, me);
      if (id === 'users' && sub && method === 'DELETE') return await delLineUser(sub, request, env, me);
      if (id === 'test-ai' && method === 'POST') return await lineTestAI(request, env);
    }

    if (resource === 'incentive') {
      if (!id && method === 'GET') return (me.can('comm.view') || me.can('comm.all')) ? await getIncentive(env) : deny(me);
      if (!me.isAdmin) return deny(me);
      if (id === 'config' && method === 'PUT') return await putIncConfig(request, env, me);
      if (id === 'lock' && sub && method === 'POST') return await lockInc(sub, request, env, me);
      if (id === 'lock' && sub && method === 'DELETE') return await unlockInc(sub, request, env, me);
    }

    if (resource === 'logs' && method === 'GET') return me.isAdmin ? await getLogs(request, env) : deny(me);

    if (resource === 'channels') {
      if (!id && method === 'GET') return me.can('ch.view') ? await getChannels(env) : deny(me);
      if (!me.can('ch.manage')) return deny(me);
      if (id === 'import' && method === 'POST') return await importChannels(request, env, me);
      if (!id && method === 'POST') return await createChannel(request, env, me);
      if (id && method === 'PUT') return await updateChannel(id, request, env, me);
      if (id && method === 'DELETE') return await deleteChannel(id, request, env, me);
    }
    if (resource === 'job-types') {
      if (method === 'GET') return me.can('jobs.view') ? json({ types: await getJobTypes(env) }) : deny(me);
      if (method === 'PUT') return me.isAdmin ? await putJobTypes(request, env, me) : deny(me);
    }
    if (resource === 'chk-config') {
      if (method === 'GET') return me.can('ch.view') ? json(await getChkConfig(env)) : deny(me);
      if (method === 'PUT') return me.can('ch.manage') ? await putChkConfig(request, env, me) : deny(me);
    }
    if (resource === 'slot-checks') {
      if (!id && method === 'GET') return me.can('ch.view') ? await getSlotChecks(request, env) : deny(me);
      if (id && sub && !route[3] && method === 'PUT') return me.can('ch.check') ? await putSlotCheck(id, decodeURIComponent(sub), request, env, me) : deny(me);
      if (id && sub && !route[3] && method === 'DELETE') return me.can('ch.check') ? await deleteSlotCheck(id, decodeURIComponent(sub), request, env, me) : deny(me);
      if (id && sub && route[3] === 'rename' && method === 'POST') return me.can('ch.check') ? await renameSlotCheck(id, decodeURIComponent(sub), request, env, me) : deny(me);
    }
    if (resource === 'checks') {
      // GET /api/checks?date=YYYY-MM-DD   ·   GET /api/checks?month=YYYY-MM (daily summary)
      if (!id && method === 'GET') return me.can('ch.view') ? await getChecks(request, env) : deny(me);
      if (!me.can('ch.check')) return deny(me);
      if (id && sub === 'all-ok' && method === 'POST') return await checksAllOk(id, request, env, me);
      if (id && sub && method === 'PUT') return await setCheck(id, sub, request, env, me);
    }

    return json({ error: 'Not found' }, 404);
  } catch (err) {
    console.error(err);
    return json({ error: err.message ?? 'Internal error' }, 500);
  }
}

// ════════════════════════════════════════════════════════════════
// AUTH
// ════════════════════════════════════════════════════════════════
async function staffLogin(id, request, env) {
  const { pin } = await request.json();
  const row = await env.DB.prepare(`SELECT id, name, role, pin_hash FROM staff WHERE id=?`).bind(id).first();
  if (!row) return json({ ok: false, error: 'ไม่พบพนักงาน' }, 404);
  const who = { name: row.name, role: row.role };
  if (await tooManyFails(env, id)) return json({ ok: false, error: 'ใส่รหัสผิดหลายครั้ง กรุณารอ 15 นาที' }, 429);
  if (!(await checkPin(row, pin))) {
    await audit(env, request, who, 'login_fail', 'auth', id, row.name);
    return json({ ok: false, error: 'รหัสผ่านไม่ถูกต้อง' }, 401);
  }
  const role = row.role || 'technician';
  const token = await createSession(env, { staffId: row.id, name: row.name, role });
  await audit(env, request, who, 'login', 'auth', id, row.name);
  return json({
    ok: true, token, isDefault: !row.pin_hash,
    staff: { id: row.id, name: row.name, role }, user: { id: row.id, name: row.name, role },
    perms: [...(await permsForRole(env, role))],
  });
}

async function adminLogin(request, env) {
  const { pin } = await request.json();
  const who = { name: 'แอดมิน', role: 'admin' };
  if (await tooManyFails(env, 'admin')) return json({ ok: false, error: 'ใส่ PIN ผิดหลายครั้ง กรุณารอ 15 นาที' }, 429);
  const s = await env.DB.prepare(`SELECT value FROM settings WHERE key='admin_pin_hash'`).first();
  const ok = s?.value ? (await hashPin('admin', String(pin))) === s.value : String(pin) === DEFAULT_PIN;
  if (!ok) {
    await audit(env, request, who, 'login_fail', 'auth', 'admin', 'แอดมิน');
    return json({ ok: false, error: 'PIN ไม่ถูกต้อง' }, 401);
  }
  const token = await createSession(env, { name: 'แอดมิน', role: 'admin' });
  await audit(env, request, who, 'login', 'auth', 'admin', 'แอดมิน');
  return json({ ok: true, token, isDefault: !s?.value, user: { name: 'แอดมิน', role: 'admin' }, perms: ALL_PERMS });
}

async function adminSetPin(request, env, me) {
  const { oldPin, newPin } = await request.json();
  if (!/^\d{4}$/.test(String(newPin ?? ''))) return json({ ok: false, error: 'PIN ต้องเป็นตัวเลข 4 หลัก' }, 400);
  const s = await env.DB.prepare(`SELECT value FROM settings WHERE key='admin_pin_hash'`).first();
  const ok = s?.value ? (await hashPin('admin', String(oldPin))) === s.value : String(oldPin) === DEFAULT_PIN;
  if (!ok) return json({ ok: false, error: 'PIN เดิมไม่ถูกต้อง' }, 401);
  await env.DB.prepare(`INSERT INTO settings (key,value) VALUES ('admin_pin_hash',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
    .bind(await hashPin('admin', String(newPin))).run();
  await audit(env, request, me, 'pin_change', 'auth', 'admin', 'Admin PIN');
  return json({ ok: true });
}

// ════════════════════════════════════════════════════════════════
// JOBS
// ════════════════════════════════════════════════════════════════
function parseJob(row) {
  if (!row) return null;
  return {
    ...row,
    assignees: safeJSON(row.assignees, []),
    verify: safeJSON(row.verify, { v1: false, v2: false, v3: false, v4: false, v5: false }),
    serviceFee: row.service_fee ?? 0,
    reportDate: row.report_date,
    jobNumber: row.job_number,
    techReport: row.tech_report,
    dueDate: row.due_date,
    completionDate: row.completion_date,
    receiptData: row.receipt_data ?? '',
    receiptName: row.receipt_name ?? '',
    jobFormData: row.job_form_data ?? '',
    jobFormName: row.job_form_name ?? '',
    receiptAt: row.receipt_at ?? '',
    doneAt: row.done_at ?? '',
    payCycle: row.pay_cycle ?? '',
    verifiedAt: row.verified_at ?? '',
    jobType: row.job_type ?? '',
    customerCode: row.customer_code ?? '',
    appointAt: row.appoint_at ?? '',
    arriveAt: row.arrive_at ?? '',
    arriveGeo: row.arrive_geo ?? '',
    arriveBy: row.arrive_by ?? '',
  };
}

// Server decides the commission dates — first receipt attach / first time done.
async function stampJob(env, id) {
  const today = nowLocal().slice(0, 10);
  const r = await env.DB.prepare(`SELECT verify FROM jobs WHERE id=?`).bind(id).first();
  const ver = allVerified(safeJSON(r?.verify, {})) ? 1 : 0;
  await env.DB.prepare(`UPDATE jobs SET
      receipt_at  = CASE WHEN COALESCE(receipt_data,'') = '' THEN NULL ELSE COALESCE(receipt_at, ?) END,
      done_at     = CASE WHEN status = 'done' THEN COALESCE(done_at, ?) ELSE NULL END,
      verified_at = CASE WHEN ? = 1 THEN COALESCE(verified_at, ?) ELSE NULL END
    WHERE id = ?`).bind(today, today, ver, today, id).run();
}
// a technician report means work has started
function autoStatus(b) {
  if (String(b.techReport ?? '').trim() && (b.status ?? 'pending') === 'pending') b.status = 'active';
  return b;
}

async function getJobs(env, me) {
  const { results } = await env.DB.prepare(`SELECT * FROM jobs ORDER BY created_at DESC`).all();
  let jobs = results.map(parseJob);
  if (!me.can('jobs.view')) {
    if (!me.can('comm.view') && !me.can('comm.all')) return deny(me);
    jobs = jobs.filter(j => (j.assignees || []).includes(me.name)); // own jobs only (for own commission)
  }
  return json({ jobs });
}

// normalise either camelCase or snake_case input into the camelCase job shape
function jobFromBody(body) {
  return {
    reportDate: body.reportDate ?? body.report_date ?? '',
    jobNumber: body.jobNumber ?? body.job_number ?? '',
    customer: body.customer,
    phone: body.phone ?? '',
    details: body.details ?? '',
    dueDate: body.due ?? body.dueDate ?? body.due_date ?? '',
    techReport: body.techReport ?? body.tech_report ?? '',
    status: body.status ?? 'pending',
    assignees: body.assignees ?? [],
    completionDate: body.completionDate ?? body.completion_date ?? '',
    serviceFee: body.serviceFee ?? body.service_fee ?? 0,
    receiptData: body.receiptData ?? body.receipt_data ?? '',
    receiptName: body.receiptName ?? body.receipt_name ?? '',
    jobFormData: body.jobFormData ?? body.job_form_data ?? '',
    jobFormName: body.jobFormName ?? body.job_form_name ?? '',
    verify: body.verify ?? { v1: false, v2: false, v3: false, v4: false, v5: false },
    payCycle: cleanCycle(body.payCycle ?? body.pay_cycle),
    jobType: /^[a-z0-9_]{1,32}$/.test(String(body.jobType || '')) ? body.jobType : '',
    customerCode: cleanCode(body.customerCode ?? body.customer_code),
    appointAt: cleanDT(body.appointAt ?? body.appoint_at),
    arriveAt: cleanDT(body.arriveAt ?? body.arrive_at),
  };
}

async function createJob(request, env, me) {
  const raw = await request.json();
  const b = autoStatus(jobFromBody(raw));
  await feeRule(env, b);
  const id = uid();
  const now = nowLocal();
  await env.DB.prepare(`
    INSERT INTO jobs
      (id, report_date, job_number, customer, phone, details, due_date,
       tech_report, status, assignees, completion_date, service_fee,
       receipt_data, receipt_name, job_form_data, job_form_name, verify,
       created_at, updated_at, pay_cycle, job_type, customer_code, appoint_at, arrive_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).bind(
    id, b.reportDate || now.slice(0, 10), b.jobNumber, b.customer, b.phone, b.details, b.dueDate,
    b.techReport, b.status, JSON.stringify(b.assignees), b.completionDate, b.serviceFee,
    b.receiptData, b.receiptName, b.jobFormData, b.jobFormName, JSON.stringify(b.verify), now, now, b.payCycle || null,
    b.jobType || null, b.customerCode || null, b.appointAt || null, b.arriveAt || null
  ).run();
  await stampJob(env, id);
  await syncCustomer(env, request, me, b, raw.custUpdate);
  const job = parseJob(await env.DB.prepare(`SELECT * FROM jobs WHERE id=?`).bind(id).first());
  await audit(env, request, me, 'create', 'job', id, `${job.jobNumber || '—'} · ${job.customer}`, snapshot(job, JOB_FIELDS));
  return json({ job }, 201);
}

async function updateJob(id, request, env, me) {
  const canEdit = me.can('jobs.edit'), canUp = me.can('jobs.upload'), canVer = me.can('jobs.verify');
  if (!canEdit && !canUp && !canVer) return deny(me);
  const old = parseJob(await env.DB.prepare(`SELECT * FROM jobs WHERE id=?`).bind(id).first());
  if (!old) return json({ error: 'ไม่พบงาน' }, 404);
  const raw = await request.json();
  const inc = jobFromBody(raw);
  let b;
  if (canEdit) b = inc;
  else {
    // restricted users: start from the stored job and only take the fields they may change
    b = { ...old };
    const filesChanged = inc.jobFormData !== old.jobFormData || inc.receiptData !== old.receiptData;
    if (canUp) {
      b.receiptData = inc.receiptData; b.receiptName = inc.receiptName;
      b.jobFormData = inc.jobFormData; b.jobFormName = inc.jobFormName;
    }
    // closing a job when its job sheet is uploaded counts as part of uploading
    if (canVer || (canUp && filesChanged)) {
      b.status = inc.status; b.verify = inc.verify; b.completionDate = inc.completionDate;
    }
  }
  autoStatus(b);
  await feeRule(env, b);
  await env.DB.prepare(`
    UPDATE jobs SET
      report_date=?, job_number=?, customer=?, phone=?, details=?,
      due_date=?, tech_report=?, status=?, assignees=?, completion_date=?,
      service_fee=?, receipt_data=?, receipt_name=?, job_form_data=?,
      job_form_name=?, verify=?, updated_at=?, pay_cycle=?,
      job_type=?, customer_code=?, appoint_at=?, arrive_at=?
    WHERE id=?
  `).bind(
    b.reportDate ?? '', b.jobNumber ?? '', b.customer, b.phone ?? '', b.details ?? '',
    b.dueDate ?? '', b.techReport ?? '', b.status ?? 'pending', JSON.stringify(b.assignees ?? []), b.completionDate ?? '',
    b.serviceFee ?? 0, b.receiptData ?? '', b.receiptName ?? '', b.jobFormData ?? '',
    b.jobFormName ?? '', JSON.stringify(b.verify ?? {}), nowLocal(), b.payCycle || null,
    b.jobType || null, b.customerCode || null, b.appointAt || null, b.arriveAt || null, id
  ).run();
  await stampJob(env, id);
  if (canEdit) await syncCustomer(env, request, me, b, raw.custUpdate);
  const job = parseJob(await env.DB.prepare(`SELECT * FROM jobs WHERE id=?`).bind(id).first());
  const ch = diff(old, job, JOB_FIELDS);
  if (ch.length) await audit(env, request, me, 'update', 'job', id, `${job.jobNumber || '—'} · ${job.customer}`, ch);
  return json({ job });
}

// ── ทะเบียนลูกค้า ──────────────────────────────────────────────
const CUST_FIELDS = ['name', 'phone', 'address', 'note'];
const custOut = r => ({ code: r.code, name: r.name || '', phone: r.phone || '', address: r.address || '', note: r.note || '', updatedAt: r.updated_at || '', updatedBy: r.updated_by || '' });
// งานที่มีรหัสลูกค้า: รหัสใหม่ → เพิ่มลูกค้า · รหัสเดิม + custUpdate → อัปเดตชื่อ/เบอร์
async function syncCustomer(env, request, me, b, update) {
  const code = cleanCode(b.customerCode); if (!code || !String(b.customer || '').trim()) return;
  const old = await env.DB.prepare(`SELECT * FROM customers WHERE code=?`).bind(code).first();
  const now = nowLocal(), name = String(b.customer).trim(), phone = String(b.phone || '').trim();
  if (!old) {
    await env.DB.prepare(`INSERT INTO customers (code,name,phone,created_at,updated_at,updated_by) VALUES (?,?,?,?,?,?)`).bind(code, name, phone, now, now, me.name).run();
    await audit(env, request, me, 'create', 'customer', code, `${code} · ${name}`, { name, phone, from: `งาน ${b.jobNumber || ''}` });
  } else if (update && (old.name !== name || (phone && old.phone !== phone))) {
    const nw = { ...old, name, phone: phone || old.phone };
    await env.DB.prepare(`UPDATE customers SET name=?, phone=?, updated_at=?, updated_by=? WHERE code=?`).bind(nw.name, nw.phone, now, me.name, code).run();
    await audit(env, request, me, 'update', 'customer', code, `${code} · ${name}`, diff(custOut(old), custOut(nw), CUST_FIELDS));
  }
}
async function getCustomers(env) {
  const { results } = await env.DB.prepare(`SELECT * FROM customers ORDER BY code`).all();
  return json({ customers: results.map(custOut) });
}
async function putCustomer(codeIn, request, env, me) {
  const b = await request.json();
  const code = cleanCode(decodeURIComponent(codeIn)), newCode = cleanCode(b.code ?? code);
  if (!code || !newCode) return json({ error: 'กรุณาระบุรหัสลูกค้า' }, 400);
  const v = Object.fromEntries(CUST_FIELDS.map(f => [f, String(b[f] ?? '').trim()]));
  if (!v.name) return json({ error: 'กรุณาระบุชื่อลูกค้า' }, 400);
  const old = await env.DB.prepare(`SELECT * FROM customers WHERE code=?`).bind(code).first();
  const now = nowLocal();
  if (newCode !== code && await env.DB.prepare(`SELECT 1 AS x FROM customers WHERE code=?`).bind(newCode).first())
    return json({ error: `รหัส ${newCode} มีอยู่แล้ว` }, 409);
  if (!old) {
    if (!me.can('jobs.create') && !me.can('jobs.edit')) return deny(me);
    await env.DB.prepare(`INSERT INTO customers (code,name,phone,address,note,created_at,updated_at,updated_by) VALUES (?,?,?,?,?,?,?,?)`)
      .bind(newCode, v.name, v.phone, v.address, v.note, now, now, me.name).run();
    await audit(env, request, me, 'create', 'customer', newCode, `${newCode} · ${v.name}`, v);
  } else {
    if (!me.can('jobs.edit')) return deny(me);
    await env.DB.prepare(`UPDATE customers SET code=?, name=?, phone=?, address=?, note=?, updated_at=?, updated_by=? WHERE code=?`)
      .bind(newCode, v.name, v.phone, v.address, v.note, now, me.name, code).run();
    const ch = diff(custOut(old), { ...v, code: newCode }, ['code', ...CUST_FIELDS]);
    if (newCode !== code) { // เปลี่ยนรหัส → ใบงานที่ใช้รหัสเดิมเปลี่ยนตาม
      await env.DB.prepare(`UPDATE jobs SET customer_code=? WHERE customer_code=?`).bind(newCode, code).run();
    }
    if (ch.length) await audit(env, request, me, 'update', 'customer', newCode, `${newCode} · ${v.name}`, ch);
  }
  const row = await env.DB.prepare(`SELECT * FROM customers WHERE code=?`).bind(newCode).first();
  return json({ customer: custOut(row), renamedFrom: newCode !== code ? code : null });
}
async function deleteCustomer(codeIn, request, env, me) {
  const code = cleanCode(decodeURIComponent(codeIn));
  const old = await env.DB.prepare(`SELECT * FROM customers WHERE code=?`).bind(code).first();
  if (!old) return json({ error: 'ไม่พบลูกค้า' }, 404);
  await env.DB.prepare(`DELETE FROM customers WHERE code=?`).bind(code).run();
  await audit(env, request, me, 'delete', 'customer', code, `${code} · ${old.name}`, custOut(old));
  return json({ ok: true });
}
async function importCustomers(request, env, me) {
  const b = await request.json();
  const rows = Array.isArray(b.rows) ? b.rows.slice(0, 5000) : [];
  const { results } = await env.DB.prepare(`SELECT * FROM customers`).all();
  const have = new Map(results.map(r => [r.code, r]));
  const now = nowLocal(), st = [], seen = new Set();
  let added = 0, updated = 0, same = 0, bad = 0;
  for (const r of rows) {
    const code = cleanCode(r.code), name = String(r.name ?? '').trim();
    if (!code || !name || seen.has(code)) { bad++; continue; }
    seen.add(code);
    const v = { name, phone: String(r.phone ?? '').trim(), address: String(r.address ?? '').trim(), note: String(r.note ?? '').trim() };
    const o = have.get(code);
    if (!o) { added++; st.push(env.DB.prepare(`INSERT INTO customers (code,name,phone,address,note,created_at,updated_at,updated_by) VALUES (?,?,?,?,?,?,?,?)`).bind(code, v.name, v.phone, v.address, v.note, now, now, me.name)); continue; }
    const nw = { name: v.name, phone: v.phone || o.phone || '', address: v.address || o.address || '', note: v.note || o.note || '' };
    if (!b.overwrite || CUST_FIELDS.every(f => (o[f] || '') === nw[f])) { same++; continue; }
    updated++; st.push(env.DB.prepare(`UPDATE customers SET name=?, phone=?, address=?, note=?, updated_at=?, updated_by=? WHERE code=?`).bind(nw.name, nw.phone, nw.address, nw.note, now, me.name, code));
  }
  for (let i = 0; i < st.length; i += 50) await env.DB.batch(st.slice(i, i + 50));
  await audit(env, request, me, 'create', 'customer', 'import', `นำเข้าลูกค้า ${added + updated} ราย`, { added, updated, same, bad });
  return json({ added, updated, same, bad });
}
async function assignCustomerCodes(request, env, me) {
  const b = await request.json();
  const items = (Array.isArray(b.items) ? b.items : []).slice(0, 2000).map(x => ({ id: String(x.jobId || ''), code: cleanCode(x.code) })).filter(x => x.id && x.code);
  const st = items.map(x => env.DB.prepare(`UPDATE jobs SET customer_code=?, updated_at=? WHERE id=? AND COALESCE(customer_code,'')=''`).bind(x.code, nowLocal(), x.id));
  let n = 0;
  for (let i = 0; i < st.length; i += 50) { const rs = await env.DB.batch(st.slice(i, i + 50)); n += rs.reduce((a, r) => a + (r.meta?.changes || 0), 0); }
  await audit(env, request, me, 'update', 'customer', 'assign', `เติมรหัสลูกค้าให้ใบงานเก่า ${n} งาน`, { jobs: n });
  return json({ updated: n });
}

// ช่างกด "ถึงหน้างาน" — เวลาจากเซิร์ฟเวอร์ + พิกัด (ครั้งแรกเท่านั้น ยกเว้น jobs.edit)
async function arriveJob(id, request, env, me) {
  const old = parseJob(await env.DB.prepare(`SELECT * FROM jobs WHERE id=?`).bind(id).first());
  if (!old) return json({ error: 'ไม่พบงาน' }, 404);
  const mine = (old.assignees || []).includes(me.name);
  if (!mine && !me.can('jobs.verify') && !me.can('jobs.edit')) return deny(me, 'บันทึกได้เฉพาะช่างที่รับงานนี้');
  if (old.arriveAt && !me.can('jobs.edit')) return json({ error: `บันทึกเวลาถึงหน้างานไว้แล้ว (${old.arriveAt.replace('T', ' ')})` }, 409);
  const b = await request.json().catch(() => ({}));
  const geo = Number.isFinite(+b.lat) && Number.isFinite(+b.lng) ? `${(+b.lat).toFixed(6)},${(+b.lng).toFixed(6)}` : '';
  const at = nowLocal().slice(0, 16);
  await env.DB.prepare(`UPDATE jobs SET arrive_at=?, arrive_geo=?, arrive_by=?, updated_at=? WHERE id=?`).bind(at, geo, me.name, nowLocal(), id).run();
  await audit(env, request, me, 'update', 'job', id, `${old.jobNumber || '—'} · ${old.customer}`, [{ f: 'arriveAt', from: old.arriveAt || '', to: at + (geo ? ` @ ${geo}` : '') }]);
  return json({ job: parseJob(await env.DB.prepare(`SELECT * FROM jobs WHERE id=?`).bind(id).first()) });
}

// ════════════════════════════════════════════════════════════════
// INCENTIVE (ช่าง) — คำนวณที่หน้าเว็บ, เซิร์ฟเวอร์เก็บค่าตั้ง + ยอดที่ปิดรอบแล้ว
// ════════════════════════════════════════════════════════════════
const DEFAULT_INC = { tiers: [{ max: 70, amt: 1000 }, { max: 90, amt: 800 }, { max: null, amt: 500 }],
  tolerance: 6, deduct: 100, installAmt: 100, repeatDays: 7, calcDay: 8, role: 'technician', start: '2026-11' };
// ── ประเภทงาน ── inc: repair (นับเงินเหมางานซ่อม) | install (100 บาท/งาน) | none · comm: คิดค่าคอม 3%
const JT_INC = ['repair', 'install', 'none'];
async function getJobTypes(env) {
  const r = await env.DB.prepare(`SELECT value FROM settings WHERE key='job_types'`).first();
  try { const v = JSON.parse(r?.value || 'null'); return Array.isArray(v) ? v : null; } catch { return null; }
}
// ประเภทงานที่ตั้งเป็น "ไม่มีค่าบริการ" → ค่าบริการ = 0 เสมอ
async function feeRule(env, b) {
  if (!b.jobType || !(b.serviceFee > 0)) return;
  const t = (await getJobTypes(env) || []).find(x => x.key === b.jobType);
  if (t && t.fee === false) b.serviceFee = 0;
}
async function putJobTypes(request, env, me) {
  const b = await request.json(), seen = new Set(), out = [];
  for (const t of (Array.isArray(b.types) ? b.types : []).slice(0, 40)) {
    const key = String(t.key || ''), label = String(t.label || '').trim().slice(0, 40);
    if (!/^[a-z0-9_]{1,32}$/.test(key) || !label || seen.has(key)) continue;
    seen.add(key);
    out.push({ key, label, inc: JT_INC.includes(t.inc) ? t.inc : 'none', comm: t.fee === false ? false : !!t.comm, fee: t.fee !== false, col: Math.max(0, Math.min(11, parseInt(t.col) || 0)), on: t.on !== false, builtin: JOB_TYPES.includes(key) });
  }
  for (const k of JOB_TYPES) if (!seen.has(k)) return json({ error: `ห้ามลบประเภทงานหลัก (${k})` }, 400);
  const old = await getJobTypes(env);
  await env.DB.prepare(`INSERT INTO settings (key,value) VALUES ('job_types',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).bind(JSON.stringify(out)).run();
  await audit(env, request, me, 'update', 'settings', 'job_types', 'ประเภทงาน', { before: (old || []).map(t => t.label).join(', ') || 'ค่าเริ่มต้น', after: out.map(t => t.label + (t.on ? '' : ' (ปิด)')).join(', ') });
  return json({ types: out });
}

async function incConfig(env) {
  const r = await env.DB.prepare(`SELECT value FROM settings WHERE key='inc_cfg'`).first();
  return { ...DEFAULT_INC, ...(safeJSON(r?.value, {}) || {}) };
}
async function getIncentive(env) {
  const { results } = await env.DB.prepare(`SELECT month, data, locked_at, locked_by FROM inc_locks ORDER BY month DESC`).all();
  return json({ config: await incConfig(env), locks: results.map(x => ({ ...x, data: safeJSON(x.data, null) })) });
}
async function putIncConfig(request, env, me) {
  const b = await request.json(), old = await incConfig(env);
  const n = (v, d) => (Number.isFinite(+v) && +v >= 0 ? +v : d);
  const tiers = (Array.isArray(b.tiers) ? b.tiers : old.tiers).map(t => ({ max: t.max === null || t.max === '' ? null : n(t.max, 0), amt: n(t.amt, 0) }))
    .sort((a, c) => (a.max ?? 1e9) - (c.max ?? 1e9));
  const cfg = { tiers, tolerance: n(b.tolerance, old.tolerance), deduct: n(b.deduct, old.deduct), installAmt: n(b.installAmt, old.installAmt),
    repeatDays: n(b.repeatDays, old.repeatDays), calcDay: Math.min(28, Math.max(1, n(b.calcDay, old.calcDay))),
    role: String(b.role ?? old.role), start: /^\d{4}-\d{2}$/.test(b.start) ? b.start : old.start };
  await env.DB.prepare(`INSERT INTO settings (key,value) VALUES ('inc_cfg',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).bind(JSON.stringify(cfg)).run();
  const ch = Object.keys(cfg).filter(k => JSON.stringify(cfg[k]) !== JSON.stringify(old[k])).map(k => ({ f: 'inc.' + k, from: JSON.stringify(old[k]), to: JSON.stringify(cfg[k]) }));
  if (ch.length) await audit(env, request, me, 'update', 'incentive', 'config', 'ตั้งค่าอินเซนทีฟช่าง', ch);
  return json({ config: cfg });
}
async function lockInc(month, request, env, me) {
  if (!/^\d{4}-\d{2}$/.test(month)) return json({ error: 'เดือนไม่ถูกต้อง' }, 400);
  const ex = await env.DB.prepare(`SELECT 1 AS x FROM inc_locks WHERE month=?`).bind(month).first();
  if (ex) return json({ error: 'เดือนนี้ปิดรอบไปแล้ว' }, 409);
  const b = await request.json();
  const at = new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Bangkok' });
  await env.DB.prepare(`INSERT INTO inc_locks (month,data,locked_at,locked_by) VALUES (?,?,?,?)`).bind(month, JSON.stringify(b.snapshot ?? null), at, me.name).run();
  const tot = (b.snapshot?.rows || []).reduce((a, r) => a + (+r.total || 0), 0);
  await audit(env, request, me, 'create', 'incentive', month, `ปิดรอบอินเซนทีฟ ${month}`, { month, total: tot, people: (b.snapshot?.rows || []).length });
  return json({ ok: true, lock: { month, data: b.snapshot ?? null, locked_at: at, locked_by: me.name } });
}
async function unlockInc(month, request, env, me) {
  const old = await env.DB.prepare(`SELECT * FROM inc_locks WHERE month=?`).bind(month).first();
  if (!old) return json({ error: 'เดือนนี้ยังไม่ได้ปิดรอบ' }, 404);
  await env.DB.prepare(`DELETE FROM inc_locks WHERE month=?`).bind(month).run();
  await audit(env, request, me, 'delete', 'incentive', month, `ยกเลิกปิดรอบอินเซนทีฟ ${month}`, { month, locked_at: old.locked_at, locked_by: old.locked_by });
  return json({ ok: true });
}

async function deleteJob(id, request, env, me) {
  const old = parseJob(await env.DB.prepare(`SELECT * FROM jobs WHERE id=?`).bind(id).first());
  await env.DB.prepare(`DELETE FROM jobs WHERE id=?`).bind(id).run();
  if (old) await audit(env, request, me, 'delete', 'job', id, `${old.jobNumber || '—'} · ${old.customer}`, snapshot(old, JOB_FIELDS));
  return json({ success: true });
}

// ════════════════════════════════════════════════════════════════
// SALES
// ════════════════════════════════════════════════════════════════
function parseSale(row) {
  if (!row) return null;
  return {
    ...row,
    commType: row.comm_type,
    receiptData: row.receipt_data ?? '',
    receiptName: row.receipt_name ?? '',
    saleDate: row.sale_date,
    receiptAt: row.receipt_at ?? '',
    payCycle: row.pay_cycle ?? '',
  };
}
async function stampSale(env, id) {
  const today = nowLocal().slice(0, 10);
  await env.DB.prepare(`UPDATE sales SET
      receipt_at = CASE WHEN COALESCE(receipt_data,'') = '' THEN NULL ELSE COALESCE(receipt_at, ?) END
    WHERE id = ?`).bind(today, id).run();
}
function saleFromBody(body) {
  return {
    saleDate: body.date ?? body.saleDate ?? body.sale_date ?? '',
    customer: body.customer,
    phone: body.phone ?? '',
    details: body.details ?? '',
    amount: body.amount ?? 0,
    commType: body.commType ?? body.comm_type ?? 'project',
    staff: body.staff ?? '',
    receiptData: body.receiptData ?? body.receipt_data ?? '',
    receiptName: body.receiptName ?? body.receipt_name ?? '',
    payCycle: cleanCycle(body.payCycle ?? body.pay_cycle),
  };
}

async function getSales(env, me) {
  const { results } = await env.DB.prepare(`SELECT * FROM sales ORDER BY sale_date DESC, created_at DESC`).all();
  let sales = results.map(parseSale);
  if (!me.can('sales.view')) {
    if (!me.can('comm.view') && !me.can('comm.all')) return deny(me);
    sales = sales.filter(s => s.staff === me.name);
  }
  return json({ sales });
}

async function createSale(request, env, me) {
  const b = saleFromBody(await request.json());
  const id = uid();
  const now = nowLocal();
  await env.DB.prepare(`
    INSERT INTO sales
      (id, sale_date, customer, phone, details, amount, comm_type,
       staff, receipt_data, receipt_name, created_at, updated_at, pay_cycle)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).bind(id, b.saleDate || now.slice(0, 10), b.customer, b.phone, b.details, b.amount, b.commType,
    b.staff, b.receiptData, b.receiptName, now, now, b.payCycle || null).run();
  await stampSale(env, id);
  const sale = parseSale(await env.DB.prepare(`SELECT * FROM sales WHERE id=?`).bind(id).first());
  await audit(env, request, me, 'create', 'sale', id, `${sale.customer} · ${sale.staff || '—'}`, snapshot(sale, SALE_FIELDS));
  return json({ sale }, 201);
}

async function updateSale(id, request, env, me) {
  const canEdit = me.can('sales.edit'), canUp = me.can('sales.upload');
  if (!canEdit && !canUp) return deny(me);
  const old = parseSale(await env.DB.prepare(`SELECT * FROM sales WHERE id=?`).bind(id).first());
  if (!old) return json({ error: 'ไม่พบรายการ' }, 404);
  const inc = saleFromBody(await request.json());
  const b = canEdit ? inc : { ...old, receiptData: inc.receiptData, receiptName: inc.receiptName };
  await env.DB.prepare(`
    UPDATE sales SET
      sale_date=?, customer=?, phone=?, details=?, amount=?,
      comm_type=?, staff=?, receipt_data=?, receipt_name=?, updated_at=?, pay_cycle=?
    WHERE id=?
  `).bind(b.saleDate ?? '', b.customer, b.phone ?? '', b.details ?? '', b.amount ?? 0,
    b.commType ?? 'project', b.staff ?? '', b.receiptData ?? '', b.receiptName ?? '', nowLocal(), b.payCycle || null, id).run();
  await stampSale(env, id);
  const sale = parseSale(await env.DB.prepare(`SELECT * FROM sales WHERE id=?`).bind(id).first());
  const ch = diff(old, sale, SALE_FIELDS);
  if (ch.length) await audit(env, request, me, 'update', 'sale', id, `${sale.customer} · ${sale.staff || '—'}`, ch);
  return json({ sale });
}

async function deleteSale(id, request, env, me) {
  const old = parseSale(await env.DB.prepare(`SELECT * FROM sales WHERE id=?`).bind(id).first());
  await env.DB.prepare(`DELETE FROM sales WHERE id=?`).bind(id).run();
  if (old) await audit(env, request, me, 'delete', 'sale', id, `${old.customer} · ${old.staff || '—'}`, snapshot(old, SALE_FIELDS));
  return json({ success: true });
}

// ════════════════════════════════════════════════════════════════
// STAFF
// ════════════════════════════════════════════════════════════════
async function getStaff(env, me) {
  const { results } = await env.DB.prepare(
    `SELECT id, name, role, created_at, (pin_hash IS NULL) AS default_pin FROM staff ORDER BY name`
  ).all();
  // who still has the default PIN is only shown to admins
  if (!me?.isAdmin) results.forEach(r => delete r.default_pin);
  return json({ staff: results });
}

async function staffSetPin(id, request, env, me) {
  const body = await request.json();
  const newPin = String(body.newPin ?? '');
  if (!/^\d{4,6}$/.test(newPin)) return json({ ok: false, error: 'รหัสต้องเป็นตัวเลข 4-6 หลัก' }, 400);
  const row = await env.DB.prepare(`SELECT id, name, pin_hash FROM staff WHERE id=?`).bind(id).first();
  if (!row) return json({ ok: false, error: 'ไม่พบพนักงาน' }, 404);
  if (body.reset) {
    if (!me?.isAdmin) return deny(me, 'เฉพาะแอดมินเท่านั้นที่ตั้งรหัสให้ผู้อื่นได้');
  } else if (!(await checkPin(row, body.oldPin))) {
    return json({ ok: false, error: 'รหัสเดิมไม่ถูกต้อง' }, 401);
  }
  const h = newPin === DEFAULT_PIN && body.reset ? null : await hashPin(id, newPin);
  await env.DB.prepare(`UPDATE staff SET pin_hash=? WHERE id=?`).bind(h, id).run();
  await audit(env, request, body.reset ? me : { name: row.name, role: '' }, body.reset ? 'pin_reset' : 'pin_change', 'staff', id, row.name,
    body.reset ? [{ f: 'pin', from: '', to: h ? 'ตั้งรหัสใหม่' : 'รีเซ็ตเป็น 1234' }] : null);
  return json({ ok: true, isDefault: !h });
}

async function createStaff(request, env, me) {
  const body = await request.json();
  const name = String(body.name ?? '').trim();
  if (!name) return json({ error: 'กรุณากรอกชื่อ' }, 400);
  const id = uid();
  const role = body.role ?? 'technician';
  await env.DB.prepare(`INSERT INTO staff (id, name, role) VALUES (?,?,?)`).bind(id, name, role).run();
  await audit(env, request, me, 'create', 'staff', id, name, { name, role });
  return json({ id, name, role }, 201);
}

async function updateStaff(id, request, env, me) {
  const body = await request.json();
  const row = await env.DB.prepare(`SELECT id, name, role FROM staff WHERE id=?`).bind(id).first();
  if (!row) return json({ error: 'ไม่พบพนักงาน' }, 404);
  const name = String(body.name ?? row.name).trim();
  const role = String(body.role ?? row.role).trim() || 'technician';
  if (!name) return json({ error: 'กรุณากรอกชื่อ' }, 400);
  if (name !== row.name) {
    const dup = await env.DB.prepare(`SELECT id FROM staff WHERE name=? AND id<>?`).bind(name, id).first();
    if (dup) return json({ error: `มีพนักงานชื่อ "${name}" อยู่แล้ว` }, 409);
  }
  const stmts = [env.DB.prepare(`UPDATE staff SET name=?, role=? WHERE id=?`).bind(name, role, id)];
  let jobsChanged = 0, salesChanged = 0;
  if (name !== row.name) {
    // jobs.assignees is a JSON array of names, sales.staff is a name → rename everywhere
    const { results } = await env.DB.prepare(`SELECT id, assignees FROM jobs WHERE assignees LIKE ?`)
      .bind(`%${JSON.stringify(row.name).slice(1, -1)}%`).all();
    for (const j of results) {
      const arr = safeJSON(j.assignees, []);
      if (!arr.includes(row.name)) continue;
      stmts.push(env.DB.prepare(`UPDATE jobs SET assignees=? WHERE id=?`)
        .bind(JSON.stringify(arr.map(a => (a === row.name ? name : a))), j.id));
      jobsChanged++;
    }
    const c = await env.DB.prepare(`SELECT COUNT(*) AS n FROM sales WHERE staff=?`).bind(row.name).first();
    salesChanged = c?.n ?? 0;
    stmts.push(env.DB.prepare(`UPDATE sales SET staff=? WHERE staff=?`).bind(name, row.name));
  }
  await env.DB.batch(stmts);
  const ch = diff(row, { name, role }, ['name', 'role']);
  if (ch.length) await audit(env, request, me, 'update', 'staff', id, name, ch);
  return json({ ok: true, staff: { id, name, role }, oldName: row.name, jobsChanged, salesChanged });
}

async function deleteStaff(id, request, env, me) {
  const row = await env.DB.prepare(`SELECT id, name, role FROM staff WHERE id=?`).bind(id).first();
  await env.DB.prepare(`DELETE FROM staff WHERE id=?`).bind(id).run();
  await env.DB.prepare(`DELETE FROM sessions WHERE staff_id=?`).bind(id).run();
  if (row) await audit(env, request, me, 'delete', 'staff', id, row.name, { name: row.name, role: row.role });
  return json({ success: true });
}

// ════════════════════════════════════════════════════════════════
// ROLES
// ════════════════════════════════════════════════════════════════
async function getRoles(env, me) {
  const { results } = await env.DB.prepare(`SELECT id, label, perms FROM roles ORDER BY sort, label`).all();
  // before login only the names are needed (login screen)
  if (!me) return json({ roles: results.map(r => ({ id: r.id, label: r.label })) });
  return json({ roles: results.map(r => ({ id: r.id, label: r.label, perms: safeJSON(r.perms, []) })), allPerms: ALL_PERMS });
}
const cleanPerms = p => [...new Set((Array.isArray(p) ? p : []).filter(x => ALL_PERMS.includes(x)))];

async function createRole(request, env, me) {
  const body = await request.json();
  const label = String(body.label ?? '').trim();
  if (!label) return json({ error: 'กรุณากรอกชื่อบทบาท' }, 400);
  const dup = await env.DB.prepare(`SELECT id FROM roles WHERE label=?`).bind(label).first();
  if (dup) return json({ error: 'มีบทบาทนี้แล้ว' }, 409);
  const id = 'r_' + uid();
  const perms = body.perms ? cleanPerms(body.perms) : ['jobs.view', 'sales.view'];
  const m = await env.DB.prepare(`SELECT COALESCE(MAX(sort),0)+1 AS s FROM roles`).first();
  await env.DB.prepare(`INSERT INTO roles (id,label,perms,sort) VALUES (?,?,?,?)`).bind(id, label, JSON.stringify(perms), m?.s ?? 0).run();
  await audit(env, request, me, 'create', 'role', id, label, { label, perms });
  return json({ role: { id, label, perms } }, 201);
}

async function updateRole(id, request, env, me) {
  const body = await request.json();
  const row = await env.DB.prepare(`SELECT id, label, perms FROM roles WHERE id=?`).bind(id).first();
  if (!row) return json({ error: 'ไม่พบบทบาท' }, 404);
  const label = String(body.label ?? row.label).trim() || row.label;
  const perms = body.perms ? cleanPerms(body.perms) : safeJSON(row.perms, []);
  await env.DB.prepare(`UPDATE roles SET label=?, perms=? WHERE id=?`).bind(label, JSON.stringify(perms), id).run();
  const before = safeJSON(row.perms, []);
  const ch = [];
  if (label !== row.label) ch.push({ f: 'label', from: row.label, to: label });
  const added = perms.filter(p => !before.includes(p)), removed = before.filter(p => !perms.includes(p));
  if (added.length) ch.push({ f: 'perms+', from: '', to: added.join(', ') });
  if (removed.length) ch.push({ f: 'perms-', from: removed.join(', '), to: '' });
  if (ch.length) await audit(env, request, me, 'update', 'role', id, label, ch);
  return json({ role: { id, label, perms } });
}

async function deleteRole(id, request, env, me) {
  const row = await env.DB.prepare(`SELECT id, label FROM roles WHERE id=?`).bind(id).first();
  if (!row) return json({ error: 'ไม่พบบทบาท' }, 404);
  const used = await env.DB.prepare(`SELECT COUNT(*) AS n FROM staff WHERE role=?`).bind(id).first();
  if (used?.n) return json({ error: `มีพนักงาน ${used.n} คนใช้บทบาทนี้อยู่ — เปลี่ยนบทบาทของพนักงานก่อน` }, 409);
  await env.DB.prepare(`DELETE FROM roles WHERE id=?`).bind(id).run();
  await audit(env, request, me, 'delete', 'role', id, row.label);
  return json({ success: true });
}

// ════════════════════════════════════════════════════════════════
// AUDIT LOG
// ════════════════════════════════════════════════════════════════
async function getLogs(request, env) {
  const u = new URL(request.url);
  const limit = Math.min(200, Math.max(1, +u.searchParams.get('limit') || 100));
  const offset = Math.max(0, +u.searchParams.get('offset') || 0);
  const where = [], args = [];
  const actor = u.searchParams.get('actor'); if (actor) { where.push('actor=?'); args.push(actor); }
  const entity = u.searchParams.get('entity'); if (entity) { where.push('entity=?'); args.push(entity); }
  const eid = u.searchParams.get('entityId'); if (eid) { where.push('entity_id=?'); args.push(eid); }
  const action = u.searchParams.get('action'); if (action) { where.push('action=?'); args.push(action); }
  const month = u.searchParams.get('month'); if (month) { where.push('at LIKE ?'); args.push(month + '%'); }
  const q = u.searchParams.get('q'); if (q) { where.push('(label LIKE ? OR actor LIKE ? OR changes LIKE ?)'); args.push(`%${q}%`, `%${q}%`, `%${q}%`); }
  const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
  const total = await env.DB.prepare(`SELECT COUNT(*) AS n FROM audit_log ${w}`).bind(...args).first();
  const { results } = await env.DB.prepare(`SELECT * FROM audit_log ${w} ORDER BY id DESC LIMIT ? OFFSET ?`)
    .bind(...args, limit, offset).all();
  const actors = await env.DB.prepare(`SELECT DISTINCT actor FROM audit_log ORDER BY actor`).all();
  return json({
    logs: results.map(r => ({ ...r, changes: safeJSON(r.changes, null) })),
    total: total?.n ?? 0, actors: actors.results.map(a => a.actor),
  });
}

// ════════════════════════════════════════════════════════════════
// SLOT CHECK — 5 rounds a day, two people on duty by day-of-month
// ════════════════════════════════════════════════════════════════
const DEFAULT_SLOTS = ['08:30', '12:00', '14:00', '16:00', '18:00'];
const DEFAULT_ROSTER = [
  { from: 1, to: 10, staff: ['อภิชัย', 'พรชัย'] },
  { from: 11, to: 20, staff: ['สงกรานต์', 'ชรัมภ์'] },
  { from: 21, to: 31, staff: ['สงกรานต์', 'อภิชัย'] },
];
async function getChkConfig(env) {
  const r = await env.DB.prepare(`SELECT key, value FROM settings WHERE key IN ('ch_slots','ch_roster')`).all();
  const m = Object.fromEntries(r.results.map(x => [x.key, safeJSON(x.value, null)]));
  const roster = Array.isArray(m.ch_roster) && m.ch_roster.length ? m.ch_roster : DEFAULT_ROSTER;
  // roster may hold first names only ("อภิชัย") while accounts hold full names ("อภิชัย มุกน้อย")
  const { results: st } = await env.DB.prepare(`SELECT name FROM staff`).all();
  const names = st.map(x => x.name);
  const full = n => {
    if (!n || names.includes(n)) return n;
    const hit = names.filter(x => x.trim().split(/\s+/)[0] === n.trim());
    return hit.length === 1 ? hit[0] : n;
  };
  return { slots: Array.isArray(m.ch_slots) && m.ch_slots.length ? m.ch_slots : DEFAULT_SLOTS,
           roster: roster.map(r => ({ ...r, staff: (r.staff || []).map(full) })) };
}
const dutyFor = (cfg, date) => { const d = +String(date).slice(8, 10); return (cfg.roster.find(r => d >= r.from && d <= r.to) || { staff: [] }).staff; };

async function putChkConfig(request, env, me) {
  const b = await request.json();
  const old = await getChkConfig(env);
  const slots = [...new Set((b.slots || []).map(String).filter(t => /^\d{2}:\d{2}$/.test(t)))].sort();
  if (!slots.length) return json({ error: 'ต้องมีอย่างน้อย 1 ช่วงเวลา' }, 400);
  const roster = (b.roster || []).map(r => ({ from: Math.max(1, Math.min(31, +r.from || 1)), to: Math.max(1, Math.min(31, +r.to || 31)),
    staff: (r.staff || []).map(x => String(x).trim()).filter(Boolean) })).filter(r => r.to >= r.from).sort((a, c) => a.from - c.from);
  const up = (k, v) => env.DB.prepare(`INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).bind(k, JSON.stringify(v));
  await env.DB.batch([up('ch_slots', slots), up('ch_roster', roster)]);
  const fmtR = rs => rs.map(r => `${r.from}-${r.to}: ${r.staff.join(', ')}`).join(' | ');
  const ch = [];
  if (old.slots.join() !== slots.join()) ch.push({ f: 'slots', from: old.slots.join(', '), to: slots.join(', ') });
  if (fmtR(old.roster) !== fmtR(roster)) ch.push({ f: 'roster', from: fmtR(old.roster), to: fmtR(roster) });
  if (ch.length) await audit(env, request, me, 'update', 'check', 'config', 'ตั้งค่าเวร/ช่วงเวลาเช็คช่อง', ch);
  return json({ slots, roster });
}

function parseSlot(r) { return { ...r, issues: safeJSON(r.issues, []) }; }
async function getSlotChecks(request, env) {
  const u = new URL(request.url);
  const month = u.searchParams.get('month');
  if (month && /^\d{4}-\d{2}$/.test(month)) {
    const { results } = await env.DB.prepare(`SELECT date, slot, staff, issues FROM slot_checks WHERE date LIKE ?`).bind(month + '%').all();
    return json({ checks: results.map(parseSlot) });
  }
  const date = u.searchParams.get('date');
  if (!isDate(date)) return json({ error: 'วันที่ไม่ถูกต้อง' }, 400);
  const { results } = await env.DB.prepare(`SELECT * FROM slot_checks WHERE date=? ORDER BY slot, checked_at`).bind(date).all();
  return json({ date, checks: results.map(parseSlot) });
}

async function putSlotCheck(date, slot, request, env, me) {
  if (!isDate(date)) return json({ error: 'วันที่ไม่ถูกต้อง' }, 400);
  const cfg = await getChkConfig(env);
  if (!cfg.slots.includes(slot)) return json({ error: 'ไม่พบช่วงเวลานี้' }, 400);
  const b = await request.json();
  const staff = String(b.staff ?? me.name).trim();
  const boss = me.isAdmin || me.can('ch.manage');
  const todayBkk = nowLocal().slice(0, 10);
  if (!boss) {
    // ch.proxy = may record a check on behalf of another person (entered-by is kept)
    if (staff !== me.name && !me.can('ch.proxy')) return deny(me, 'ไม่มีสิทธิ์บันทึกการเช็คแทนผู้อื่น');
    if (date !== todayBkk) return deny(me, 'บันทึกได้เฉพาะวันนี้');
    // คนที่ไม่ได้อยู่เวรก็เช็คเพิ่มเติมได้ (บันทึกในชื่อตัวเอง)
    const hm = nowLocal().slice(11, 16), toMin = t => +t.slice(0, 2) * 60 + +t.slice(3, 5);
    if (toMin(hm) < toMin(slot) - 15) return deny(me, `ยังไม่ถึงเวลาเช็ครอบ ${slot} (เปิดให้เช็คก่อนเวลา 15 นาที)`);
  }
  if (staff !== me.name) {
    const ex = await env.DB.prepare(`SELECT id FROM staff WHERE name=?`).bind(staff).first();
    if (!ex) return json({ error: `ไม่พบพนักงานชื่อ "${staff}"` }, 400);
  }
  const issues = (Array.isArray(b.issues) ? b.issues : []).slice(0, 200).map(i => ({
    ch: String(i.ch ?? ''), num: +i.num || 0, name: String(i.name ?? '').slice(0, 80),
    problem: String(i.problem ?? '').slice(0, 120), fix: String(i.fix ?? '').slice(0, 500), fixed: !!i.fixed,
  })).filter(i => i.num > 0);
  const note = String(b.note ?? '').trim().slice(0, 500);
  const now = new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Bangkok' });
  const old = await env.DB.prepare(`SELECT * FROM slot_checks WHERE date=? AND slot=? AND staff=?`).bind(date, slot, staff).first();
  await env.DB.prepare(`INSERT INTO slot_checks (date,slot,staff,checked_at,updated_at,issues,note,created_by,updated_by) VALUES (?,?,?,?,?,?,?,?,?)
    ON CONFLICT(date,slot,staff) DO UPDATE SET issues=excluded.issues, note=excluded.note, updated_at=excluded.updated_at, updated_by=excluded.updated_by`)
    .bind(date, slot, staff, now, now, JSON.stringify(issues), note, me.name, me.name).run();
  const sum = is => is.length ? is.map(i => `ช่อง ${i.num}${i.problem ? ' (' + i.problem + ')' : ''}${i.fixed ? ' ✓' : ''}`).join(', ') : 'ปกติทุกช่อง';
  const label = `เช็คช่อง ${slot} · ${date} · ${staff}${staff !== me.name ? ' (ลงข้อมูลโดย ' + me.name + ')' : ''}`;
  if (!old) await audit(env, request, me, 'create', 'check', `${date}:${slot}:${staff}`, label, { slot, staff, result: sum(issues), note });
  else {
    const ch = [];
    const oi = safeJSON(old.issues, []);
    if (JSON.stringify(oi) !== JSON.stringify(issues)) ch.push({ f: 'result', from: sum(oi), to: sum(issues) });
    if ((old.note || '') !== note) ch.push({ f: 'note', from: old.note || '', to: note });
    if (ch.length) await audit(env, request, me, 'update', 'check', `${date}:${slot}:${staff}`, label, ch);
  }
  const row = await env.DB.prepare(`SELECT * FROM slot_checks WHERE date=? AND slot=? AND staff=?`).bind(date, slot, staff).first();
  return json({ check: parseSlot(row) });
}

async function deleteSlotCheck(date, slot, request, env, me) {
  const staff = String(new URL(request.url).searchParams.get('staff') ?? '').trim();
  const old = await env.DB.prepare(`SELECT * FROM slot_checks WHERE date=? AND slot=? AND staff=?`).bind(date, slot, staff).first();
  if (!old) return json({ error: 'ไม่พบรายการเช็ค' }, 404);
  const boss = me.isAdmin || me.can('ch.manage');
  if (!boss) {
    if (date !== nowLocal().slice(0, 10)) return deny(me, 'ยกเลิกได้เฉพาะรายการของวันนี้');
    const mine = old.staff === me.name || old.created_by === me.name;
    if (!mine && !me.can('ch.proxy')) return deny(me, 'ยกเลิกได้เฉพาะรายการของตัวเอง หรือที่ตัวเองลงข้อมูล');
  }
  await env.DB.prepare(`DELETE FROM slot_checks WHERE date=? AND slot=? AND staff=?`).bind(date, slot, staff).run();
  const is = safeJSON(old.issues, []);
  await audit(env, request, me, 'delete', 'check', `${date}:${slot}:${staff}`, `เช็คช่อง ${slot} · ${date} · ${staff}`, {
    slot, checker: staff, result: is.length ? is.map(i => `ช่อง ${i.num}${i.problem ? ' (' + i.problem + ')' : ''}`).join(', ') : 'ปกติทุกช่อง',
    note: old.note || '', entered: `${String(old.checked_at || '').slice(11, 16)} น. โดย ${old.created_by || staff}`,
  });
  return json({ success: true });
}

async function renameSlotCheck(date, slot, request, env, me) {
  const { from, to } = await request.json();
  const f = String(from ?? '').trim(), t = String(to ?? '').trim();
  if (!f || !t || f === t) return json({ error: 'ระบุชื่อให้ถูกต้อง' }, 400);
  const boss = me.isAdmin || me.can('ch.manage');
  if (!boss) {
    if (!me.can('ch.proxy')) return deny(me, 'ไม่มีสิทธิ์แก้ชื่อผู้เช็ค');
    if (date !== nowLocal().slice(0, 10)) return deny(me, 'แก้ชื่อได้เฉพาะรายการของวันนี้');
  }
  const old = await env.DB.prepare(`SELECT * FROM slot_checks WHERE date=? AND slot=? AND staff=?`).bind(date, slot, f).first();
  if (!old) return json({ error: 'ไม่พบรายการเช็ค' }, 404);
  const ex = await env.DB.prepare(`SELECT id FROM staff WHERE name=?`).bind(t).first();
  if (!ex) return json({ error: `ไม่พบพนักงานชื่อ "${t}"` }, 400);
  const dup = await env.DB.prepare(`SELECT 1 AS x FROM slot_checks WHERE date=? AND slot=? AND staff=?`).bind(date, slot, t).first();
  if (dup) return json({ error: `${t} มีรายการเช็ครอบ ${slot} อยู่แล้ว` }, 409);
  const now = new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Bangkok' });
  await env.DB.prepare(`UPDATE slot_checks SET staff=?, updated_at=?, updated_by=? WHERE date=? AND slot=? AND staff=?`)
    .bind(t, now, me.name, date, slot, f).run();
  await audit(env, request, me, 'update', 'check', `${date}:${slot}:${t}`, `เช็คช่อง ${slot} · ${date} · ${t}`, [{ f: 'checker', from: f, to: t }]);
  const row = await env.DB.prepare(`SELECT * FROM slot_checks WHERE date=? AND slot=? AND staff=?`).bind(date, slot, t).first();
  return json({ check: parseSlot(row) });
}

// ════════════════════════════════════════════════════════════════
// CHANNEL CHECK (ห้องส่ง)
// ════════════════════════════════════════════════════════════════
const isDate = d => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ''));
const chLabel = c => `ช่อง ${c.num}${c.name && c.name !== `ช่อง ${c.num}` ? ' · ' + c.name : ''}`;
const CH_ST_TH = { ok: 'ปกติ', warn: 'มีปัญหา', down: 'ไม่มีสัญญาณ', '': 'ยังไม่เช็ค' };

async function getChannels(env) {
  const { results } = await env.DB.prepare(`SELECT * FROM channels ORDER BY num, name`).all();
  return json({ channels: results.map(c => ({ ...c, active: !!c.active })) });
}
function chFromBody(b) {
  return { num: parseInt(b.num, 10) || 0, name: String(b.name ?? '').trim(), grp: String(b.grp ?? '').trim(), active: b.active === false || b.active === 0 ? 0 : 1 };
}
async function createChannel(request, env, me) {
  const c = chFromBody(await request.json());
  if (!c.num) return json({ error: 'กรุณาใส่เลขช่อง' }, 400);
  const id = 'ch_' + uid();
  await env.DB.prepare(`INSERT INTO channels (id,num,name,grp,active) VALUES (?,?,?,?,?)`).bind(id, c.num, c.name || `ช่อง ${c.num}`, c.grp, c.active).run();
  const row = await env.DB.prepare(`SELECT * FROM channels WHERE id=?`).bind(id).first();
  await audit(env, request, me, 'create', 'channel', id, chLabel(row), { num: row.num, name: row.name, grp: row.grp });
  return json({ channel: { ...row, active: !!row.active } }, 201);
}
async function updateChannel(id, request, env, me) {
  const old = await env.DB.prepare(`SELECT * FROM channels WHERE id=?`).bind(id).first();
  if (!old) return json({ error: 'ไม่พบช่อง' }, 404);
  const c = chFromBody({ ...old, ...(await request.json()) });
  await env.DB.prepare(`UPDATE channels SET num=?, name=?, grp=?, active=? WHERE id=?`).bind(c.num, c.name, c.grp, c.active, id).run();
  const row = await env.DB.prepare(`SELECT * FROM channels WHERE id=?`).bind(id).first();
  const ch = diff(old, row, ['num', 'name', 'grp', 'active']);
  if (ch.length) await audit(env, request, me, 'update', 'channel', id, chLabel(row), ch);
  return json({ channel: { ...row, active: !!row.active } });
}
async function deleteChannel(id, request, env, me) {
  const old = await env.DB.prepare(`SELECT * FROM channels WHERE id=?`).bind(id).first();
  await env.DB.prepare(`DELETE FROM channels WHERE id=?`).bind(id).run();
  if (old) await audit(env, request, me, 'delete', 'channel', id, chLabel(old), { num: old.num, name: old.name, grp: old.grp });
  return json({ success: true });
}
// rows: [{num,name,grp}] — update by number, add numbers that don't exist
async function importChannels(request, env, me) {
  const { rows } = await request.json();
  const list = (Array.isArray(rows) ? rows : []).map(chFromBody).filter(r => r.num > 0);
  if (!list.length) return json({ error: 'ไม่พบข้อมูลช่อง' }, 400);
  const { results } = await env.DB.prepare(`SELECT id, num FROM channels`).all();
  const byNum = new Map(results.map(r => [r.num, r.id]));
  let added = 0, updated = 0; const st = [];
  for (const r of list) {
    const ex = byNum.get(r.num);
    if (ex) { st.push(env.DB.prepare(`UPDATE channels SET name=?, grp=? WHERE id=?`).bind(r.name || `ช่อง ${r.num}`, r.grp, ex)); updated++; }
    else { const nid = 'ch_' + uid() + added; st.push(env.DB.prepare(`INSERT INTO channels (id,num,name,grp,active) VALUES (?,?,?,?,1)`).bind(nid, r.num, r.name || `ช่อง ${r.num}`, r.grp)); byNum.set(r.num, nid); added++; }
  }
  for (let i = 0; i < st.length; i += 50) await env.DB.batch(st.slice(i, i + 50));
  await audit(env, request, me, 'update', 'channel', 'import', 'นำเข้ารายชื่อช่อง', [{ f: 'import', from: '', to: `แก้ ${updated} · เพิ่ม ${added}` }]);
  return json({ ok: true, added, updated });
}

async function getChecks(request, env) {
  const u = new URL(request.url);
  const month = u.searchParams.get('month');
  if (month && /^\d{4}-\d{2}$/.test(month)) {
    const { results } = await env.DB.prepare(`SELECT date, status, COUNT(*) AS n FROM channel_checks WHERE date LIKE ? GROUP BY date, status`).bind(month + '%').all();
    return json({ summary: results });
  }
  const date = u.searchParams.get('date');
  if (!isDate(date)) return json({ error: 'วันที่ไม่ถูกต้อง' }, 400);
  const { results } = await env.DB.prepare(`SELECT * FROM channel_checks WHERE date=?`).bind(date).all();
  return json({ date, checks: results });
}

async function setCheck(date, chId, request, env, me) {
  if (!isDate(date)) return json({ error: 'วันที่ไม่ถูกต้อง' }, 400);
  const ch = await env.DB.prepare(`SELECT * FROM channels WHERE id=?`).bind(chId).first();
  if (!ch) return json({ error: 'ไม่พบช่อง' }, 404);
  const b = await request.json();
  const status = CH_STATUS.includes(b.status) ? b.status : '';
  const note = String(b.note ?? '').trim().slice(0, 500);
  const old = await env.DB.prepare(`SELECT * FROM channel_checks WHERE date=? AND channel_id=?`).bind(date, chId).first();
  if (!status) {
    await env.DB.prepare(`DELETE FROM channel_checks WHERE date=? AND channel_id=?`).bind(date, chId).run();
  } else {
    await env.DB.prepare(`INSERT INTO channel_checks (date,channel_id,status,note,checked_by,checked_at) VALUES (?,?,?,?,?,?)
      ON CONFLICT(date,channel_id) DO UPDATE SET status=excluded.status, note=excluded.note, checked_by=excluded.checked_by, checked_at=excluded.checked_at`)
      .bind(date, chId, status, note, me.name, nowLocal()).run();
  }
  const changes = [];
  if ((old?.status || '') !== status) changes.push({ f: 'chStatus', from: CH_ST_TH[old?.status || ''], to: CH_ST_TH[status] });
  if ((old?.note || '') !== note) changes.push({ f: 'note', from: old?.note || '', to: note });
  if (changes.length) await audit(env, request, me, 'update', 'check', `${date}:${chId}`, `${chLabel(ch)} · ${date}`, changes);
  const row = await env.DB.prepare(`SELECT * FROM channel_checks WHERE date=? AND channel_id=?`).bind(date, chId).first();
  return json({ check: row || null });
}

// mark every active channel that has no result yet on this date as "ok"
async function checksAllOk(date, request, env, me) {
  if (!isDate(date)) return json({ error: 'วันที่ไม่ถูกต้อง' }, 400);
  const { results } = await env.DB.prepare(`SELECT c.id FROM channels c
    LEFT JOIN channel_checks k ON k.channel_id = c.id AND k.date = ?
    WHERE c.active = 1 AND k.channel_id IS NULL`).bind(date).all();
  const at = nowLocal();
  const st = results.map(r => env.DB.prepare(`INSERT OR IGNORE INTO channel_checks (date,channel_id,status,note,checked_by,checked_at) VALUES (?,?,?,?,?,?)`)
    .bind(date, r.id, 'ok', '', me.name, at));
  for (let i = 0; i < st.length; i += 50) await env.DB.batch(st.slice(i, i + 50));
  if (st.length) await audit(env, request, me, 'update', 'check', `${date}:all`, `เช็คช่อง ${date}`, [{ f: 'chAllOk', from: '', to: `ตั้ง ${st.length} ช่องที่เหลือเป็นปกติ` }]);
  const { results: checks } = await env.DB.prepare(`SELECT * FROM channel_checks WHERE date=?`).bind(date).all();
  return json({ ok: true, count: st.length, checks });
}

// ════════════════════════════════════════════════════════════════
// การใช้รถ — เลขไมค์ / เติมน้ำมัน / บอท LINE
// odo_reads.kind: start | end (กรอกผ่านเว็บ) · auto (จากรูปใน LINE: แรกของวัน = เริ่ม, ล่าสุด = จบ) · fuel (ไมค์ตอนเติมน้ำมัน)
// ════════════════════════════════════════════════════════════════
const DEFAULT_LINE = { mode: 'off', silent: true, ai: 'cf', cfModel: '@cf/meta/llama-3.2-11b-vision-instruct', claudeModel: 'claude-haiku-4-5',
  pairMin: 15, maxDay: 400, maxGap: 2000, fullDefault: false };
const READ_KINDS = ['start', 'end', 'auto', 'fuel'];
const numOr = (v, d = null) => { const n = parseFloat(String(v ?? '').replace(/,/g, '')); return Number.isFinite(n) ? n : d; };
const plateKey = s => String(s || '').replace(/[\s\-.]/g, '');
const imgOk = v => typeof v === 'string' && /^data:(image\/(jpeg|png|webp)|application\/pdf);base64,/.test(v) && v.length < 1400000 ? v : null;
async function getLineCfg(env) {
  const r = await env.DB.prepare(`SELECT value FROM settings WHERE key='line_cfg'`).first();
  let v = {}; try { v = JSON.parse(r?.value || '{}') || {}; } catch {}
  return { ...DEFAULT_LINE, ...v };
}
const vehOut = r => ({ id: r.id, plate: r.plate, model: r.model || '', tank: r.tank || null, odoInit: r.odo_init ?? null, initDate: r.init_date || '', active: !!r.active, sort: r.sort || 0 });
const readOut = r => ({ id: r.id, vehicleId: r.vehicle_id, date: r.date, at: r.at, odo: r.odo, kind: r.kind, driver: r.driver || '', src: r.src || 'web', by: r.by || '', hasImg: !!r.has_img });
const fuelOut = r => ({ id: r.id, vehicleId: r.vehicle_id || '', date: r.date, at: r.at, odo: r.odo ?? null, liters: r.liters ?? null, amount: r.amount ?? null, full: !!r.full, driver: r.driver || '', src: r.src || 'web', by: r.by || '', hasImg: !!r.has_img });

async function getCars(env, me) {
  const [v, rd, fl, cfg] = await Promise.all([
    env.DB.prepare(`SELECT * FROM vehicles ORDER BY sort, plate`).all(),
    env.DB.prepare(`SELECT id,vehicle_id,date,at,odo,kind,driver,src,by,(img IS NOT NULL AND img<>'') AS has_img FROM odo_reads ORDER BY at`).all(),
    env.DB.prepare(`SELECT id,vehicle_id,date,at,odo,liters,amount,full,driver,src,by,(img IS NOT NULL AND img<>'') AS has_img FROM fuel_logs ORDER BY at`).all(),
    getLineCfg(env)]);
  return json({ vehicles: v.results.map(vehOut), reads: rd.results.map(readOut), fuel: fl.results.map(fuelOut), line: { mode: cfg.mode, silent: cfg.silent } });
}
async function getCarImg(kind, id, env) {
  const t = kind === 'fuel' ? 'fuel_logs' : 'odo_reads';
  const r = await env.DB.prepare(`SELECT img FROM ${t} WHERE id=?`).bind(id).first();
  return r?.img ? json({ img: r.img }) : json({ error: 'ไม่มีรูป' }, 404);
}
async function putVehicles(request, env, me) {
  const b = await request.json(); const list = Array.isArray(b.vehicles) ? b.vehicles.slice(0, 30) : [];
  const old = (await env.DB.prepare(`SELECT * FROM vehicles`).all()).results;
  const st = [], keep = new Set();
  list.forEach((x, i) => {
    const plate = String(x.plate || '').trim().slice(0, 20); if (!plate) return;
    const id = /^[a-z0-9]{4,20}$/.test(x.id || '') ? x.id : uid(); keep.add(id);
    st.push(env.DB.prepare(`INSERT INTO vehicles (id,plate,model,tank,odo_init,init_date,active,sort) VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET plate=excluded.plate,model=excluded.model,tank=excluded.tank,odo_init=excluded.odo_init,init_date=excluded.init_date,active=excluded.active,sort=excluded.sort`)
      .bind(id, plate, String(x.model || '').slice(0, 40), numOr(x.tank), x.odoInit === '' || x.odoInit == null ? null : Math.round(numOr(x.odoInit, 0)), String(x.initDate || '').slice(0, 10), x.active === false ? 0 : 1, i));
  });
  for (const o of old) if (!keep.has(o.id)) {
    const used = await env.DB.prepare(`SELECT (SELECT COUNT(*) FROM odo_reads WHERE vehicle_id=?)+(SELECT COUNT(*) FROM fuel_logs WHERE vehicle_id=?) AS n`).bind(o.id, o.id).first();
    if (used?.n) return json({ error: `ลบรถ ${o.plate} ไม่ได้ เพราะมีบันทึกแล้ว ${used.n} รายการ — ปิดใช้งานแทน` }, 400);
    st.push(env.DB.prepare(`DELETE FROM vehicles WHERE id=?`).bind(o.id));
  }
  if (st.length) await env.DB.batch(st);
  await audit(env, request, me, 'update', 'car', 'vehicles', 'ตั้งค่ารถ', { vehicles: list.map(x => `${x.plate} · ไมค์เริ่มต้น ${x.odoInit ?? '-'}`).join(' | ') });
  const v = await env.DB.prepare(`SELECT * FROM vehicles ORDER BY sort, plate`).all();
  return json({ vehicles: v.results.map(vehOut) });
}
async function lastOdo(env, vid, beforeAt) {
  const r = await env.DB.prepare(`SELECT MAX(odo) AS m FROM (SELECT odo FROM odo_reads WHERE vehicle_id=?1 ${beforeAt ? 'AND at<?2' : ''} UNION ALL SELECT odo FROM fuel_logs WHERE vehicle_id=?1 AND odo IS NOT NULL ${beforeAt ? 'AND at<?2' : ''})`).bind(...(beforeAt ? [vid, beforeAt] : [vid])).first();
  if (r?.m != null) return r.m;
  const v = await env.DB.prepare(`SELECT odo_init FROM vehicles WHERE id=?`).bind(vid).first();
  return v?.odo_init ?? null;
}
async function postRead(request, env, me) {
  const b = await request.json();
  const v = await env.DB.prepare(`SELECT * FROM vehicles WHERE id=?`).bind(b.vehicleId || '').first();
  if (!v) return json({ error: 'ไม่พบรถ' }, 400);
  const odo = Math.round(numOr(b.odo, NaN)); if (!(odo > 0)) return json({ error: 'กรุณากรอกเลขไมค์' }, 400);
  const kind = ['start', 'end'].includes(b.kind) ? b.kind : 'start';
  const driver = String(b.driver || me.name).trim();
  if (driver !== me.name && !me.can('car.manage')) return deny(me, 'บันทึกแทนคนอื่นได้เฉพาะผู้จัดการรถ');
  let at = nowLocal(), date = at.slice(0, 10);
  // ปิดงานย้อนหลัง (ลืมกดจบ): บันทึกเป็นวันที่ของงานนั้น ย้อนได้ไม่เกิน 7 วัน
  if (kind === 'end' && /^\d{4}-\d\d-\d\d$/.test(b.date || '') && b.date < date && (new Date(date) - new Date(b.date)) <= 7 * 864e5) { date = b.date; at = `${date}T23:59:00`; }
  const last = await lastOdo(env, v.id);
  if (last != null && odo < last && !b.force) return json({ error: `เลขไมค์ ${odo.toLocaleString()} ต่ำกว่าไมค์ล่าสุดของ ${v.plate} (${last.toLocaleString()})`, code: 'low', last }, 400);
  const id = uid();
  await env.DB.prepare(`INSERT INTO odo_reads (id,vehicle_id,date,at,odo,kind,driver,img,src,by,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .bind(id, v.id, date, at, odo, kind, driver, imgOk(b.img), 'web', me.name, at).run();
  await audit(env, request, me, 'create', 'car', id, `${v.plate} · ${kind === 'start' ? 'เริ่มใช้รถ' : 'จบการใช้รถ'}`, { odo, driver });
  return json({ read: readOut({ ...(await env.DB.prepare(`SELECT id,vehicle_id,date,at,odo,kind,driver,src,by,(img IS NOT NULL AND img<>'') AS has_img FROM odo_reads WHERE id=?`).bind(id).first()) }) });
}
async function putRead(id, request, env, me) {
  const b = await request.json(); const o = await env.DB.prepare(`SELECT * FROM odo_reads WHERE id=?`).bind(id).first();
  if (!o) return json({ error: 'ไม่พบรายการ' }, 404);
  const n = { odo: Math.round(numOr(b.odo, o.odo)), kind: READ_KINDS.includes(b.kind) ? b.kind : o.kind, driver: String(b.driver ?? o.driver).trim(),
    vehicle_id: b.vehicleId || o.vehicle_id, at: /^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(b.at || '') ? String(b.at).slice(0, 19) : o.at };
  await env.DB.prepare(`UPDATE odo_reads SET odo=?,kind=?,driver=?,vehicle_id=?,at=?,date=? WHERE id=?`).bind(n.odo, n.kind, n.driver, n.vehicle_id, n.at, n.at.slice(0, 10), id).run();
  await audit(env, request, me, 'update', 'car', id, `แก้เลขไมค์ ${o.odo} → ${n.odo}`, diff(o, n, ['odo', 'kind', 'driver', 'vehicle_id', 'at']));
  return json({ ok: true });
}
async function delRow(table, id, request, env, me) {
  const o = await env.DB.prepare(`SELECT * FROM ${table} WHERE id=?`).bind(id).first(); if (!o) return json({ error: 'ไม่พบรายการ' }, 404);
  await env.DB.prepare(`DELETE FROM ${table} WHERE id=?`).bind(id).run();
  const { img, ...rest } = o;
  await audit(env, request, me, 'delete', 'car', id, table === 'fuel_logs' ? 'ลบรายการเติมน้ำมัน' : 'ลบเลขไมค์', rest);
  return json({ ok: true });
}
async function postFuel(request, env, me) {
  const b = await request.json();
  const v = await env.DB.prepare(`SELECT * FROM vehicles WHERE id=?`).bind(b.vehicleId || '').first();
  if (!v) return json({ error: 'ไม่พบรถ' }, 400);
  const liters = numOr(b.liters), amount = numOr(b.amount), odo = b.odo === '' || b.odo == null ? null : Math.round(numOr(b.odo, NaN));
  if (!(liters > 0) || !(amount > 0)) return json({ error: 'กรุณากรอกจำนวนลิตรและจำนวนเงิน' }, 400);
  const driver = String(b.driver || me.name).trim();
  if (driver !== me.name && !me.can('car.manage')) return deny(me, 'บันทึกแทนคนอื่นได้เฉพาะผู้จัดการรถ');
  const now = nowLocal(), date = /^\d{4}-\d\d-\d\d$/.test(b.date || '') ? b.date : now.slice(0, 10);
  const at = date === now.slice(0, 10) ? now : `${date}T12:00:00`;
  const id = uid();
  await env.DB.prepare(`INSERT INTO fuel_logs (id,vehicle_id,date,at,odo,liters,amount,full,driver,img,src,by,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .bind(id, v.id, date, at, Number.isFinite(odo) ? odo : null, liters, amount, b.full ? 1 : 0, driver, imgOk(b.img), 'web', me.name, now).run();
  await audit(env, request, me, 'create', 'car', id, `${v.plate} · เติมน้ำมัน ${liters} ลิตร ${amount} บาท`, { odo, liters, amount, full: !!b.full });
  return json({ ok: true, id });
}
async function putFuel(id, request, env, me) {
  const b = await request.json(); const o = await env.DB.prepare(`SELECT * FROM fuel_logs WHERE id=?`).bind(id).first();
  if (!o) return json({ error: 'ไม่พบรายการ' }, 404);
  const n = { vehicle_id: b.vehicleId ?? o.vehicle_id, date: /^\d{4}-\d\d-\d\d$/.test(b.date || '') ? b.date : o.date,
    odo: b.odo === '' ? null : (b.odo == null ? o.odo : Math.round(numOr(b.odo, o.odo))), liters: numOr(b.liters, o.liters), amount: numOr(b.amount, o.amount),
    full: b.full == null ? o.full : (b.full ? 1 : 0), driver: String(b.driver ?? o.driver ?? '').trim() };
  const at = n.date === o.date ? o.at : `${n.date}T12:00:00`;
  await env.DB.prepare(`UPDATE fuel_logs SET vehicle_id=?,date=?,at=?,odo=?,liters=?,amount=?,full=?,driver=? WHERE id=?`).bind(n.vehicle_id, n.date, at, n.odo, n.liters, n.amount, n.full, n.driver, id).run();
  await audit(env, request, me, 'update', 'car', id, 'แก้รายการเติมน้ำมัน', diff(o, n, ['vehicle_id', 'date', 'odo', 'liters', 'amount', 'full', 'driver']));
  return json({ ok: true });
}

// ── LINE: ตั้งค่า / ผูกผู้ใช้ ──
async function getLineConfig(env) {
  const cfg = await getLineCfg(env);
  const [u, e] = await Promise.all([env.DB.prepare(`SELECT * FROM line_users ORDER BY last_at DESC`).all(),
    env.DB.prepare(`SELECT * FROM line_events ORDER BY id DESC LIMIT 60`).all()]);
  return json({ config: cfg, ready: { secret: !!env.LINE_CHANNEL_SECRET, token: !!env.LINE_CHANNEL_ACCESS_TOKEN, cfAI: !!env.AI, claude: !!env.ANTHROPIC_API_KEY },
    users: u.results.map(r => ({ uid: r.uid, name: r.name || '', pic: r.pic || '', staff: r.staff || '', firstAt: r.first_at, lastAt: r.last_at, msgs: r.msgs || 0 })),
    events: e.results });
}
async function putLineConfig(request, env, me) {
  const b = await request.json(), old = await getLineCfg(env);
  const c = { mode: ['off', 'register', 'on'].includes(b.mode) ? b.mode : old.mode, silent: b.silent == null ? old.silent : !!b.silent,
    ai: ['cf', 'claude'].includes(b.ai) ? b.ai : old.ai, cfModel: String(b.cfModel || old.cfModel).slice(0, 120), claudeModel: String(b.claudeModel || old.claudeModel).slice(0, 80),
    pairMin: Math.max(1, Math.min(120, parseInt(b.pairMin ?? old.pairMin) || 15)), maxDay: Math.max(50, Math.min(3000, parseInt(b.maxDay ?? old.maxDay) || 400)),
    maxGap: Math.max(200, Math.min(20000, parseInt(b.maxGap ?? old.maxGap) || 2000)), fullDefault: b.fullDefault == null ? old.fullDefault : !!b.fullDefault };
  await env.DB.prepare(`INSERT OR REPLACE INTO settings (key,value) VALUES ('line_cfg',?)`).bind(JSON.stringify(c)).run();
  await audit(env, request, me, 'update', 'car', 'line', 'ตั้งค่าบอท LINE', diff(old, c, Object.keys(c)));
  return json({ config: c });
}
async function putLineUser(uidv, request, env, me) {
  const b = await request.json(); const o = await env.DB.prepare(`SELECT * FROM line_users WHERE uid=?`).bind(uidv).first();
  if (!o) return json({ error: 'ไม่พบผู้ใช้ LINE' }, 404);
  const staff = String(b.staff || '').trim();
  await env.DB.prepare(`UPDATE line_users SET staff=? WHERE uid=?`).bind(staff, uidv).run();
  await audit(env, request, me, 'update', 'car', uidv, `จับคู่ LINE "${o.name}"`, { staff: `${o.staff || '-'} → ${staff || '-'}` });
  return json({ ok: true });
}
async function delLineUser(uidv, request, env, me) {
  await env.DB.prepare(`DELETE FROM line_users WHERE uid=?`).bind(uidv).run();
  return json({ ok: true });
}
// ทดสอบให้ AI อ่านรูปจากหน้าเว็บ (ไม่ผ่าน LINE)
async function lineTestAI(request, env) {
  const b = await request.json(); const m = /^data:([^;]+);base64,(.*)$/.exec(b.img || '');
  if (!m) return json({ error: 'ไม่มีรูป' }, 400);
  const bytes = Uint8Array.from(atob(m[2]), c => c.charCodeAt(0));
  const cfg = await getLineCfg(env); if (b.ai) cfg.ai = b.ai;
  const t0 = Date.now();
  try { const r = await aiRead(env, cfg, bytes, m[1]); return json({ result: r, ms: Date.now() - t0 }); }
  catch (e) { return json({ error: String(e.message || e) }, 500); }
}

// ── AI อ่านรูป ──
const AI_PROMPT = `You read photos sent by Thai technicians. Classify the image and extract numbers. Reply with ONE JSON object only, no other text.
{"type":"odometer"|"receipt"|"other","odometer":integer|null,"liters":number|null,"amount":number|null,"date":"YYYY-MM-DD"|null,"confidence":number}
- "odometer": a car dashboard / instrument cluster showing the total odometer (ODO). Give the ODO total in km as an integer. Ignore TRIP A/B, speed, fuel range, clock and temperature.
- "receipt": a fuel / gas station receipt or slip (e.g. PTT, Bangchak, Shell, Caltex, PT). liters = litres of fuel, amount = total baht paid. Thai receipts may use Buddhist Era years (e.g. 2569 = 2026): convert date to Gregorian. If the receipt shows an odometer / mileage (เลขไมล์) put it in "odometer".
- "other": anything else. Use null for values you cannot read clearly. confidence 0..1.`;
function b64(bytes) { let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000)); return btoa(s); }
function parseAI(text) {
  const m = String(text || '').match(/\{[\s\S]*\}/); if (!m) throw new Error('AI ตอบไม่เป็น JSON: ' + String(text).slice(0, 120));
  const j = JSON.parse(m[0]);
  const type = ['odometer', 'receipt', 'other'].includes(j.type) ? j.type : 'other';
  const odo = numOr(j.odometer); const date = /^\d{4}-\d\d-\d\d$/.test(j.date || '') ? j.date : null;
  return { type, odometer: odo != null ? Math.round(odo) : null, liters: numOr(j.liters), amount: numOr(j.amount), date, confidence: numOr(j.confidence, 0.5) };
}
async function aiRead(env, cfg, bytes, mime) {
  if (cfg.ai === 'claude') {
    if (!env.ANTHROPIC_API_KEY) throw new Error('ยังไม่ได้ตั้งค่า ANTHROPIC_API_KEY');
    const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST',
      headers: { 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: cfg.claudeModel, max_tokens: 200, messages: [{ role: 'user', content: [
        { type: 'image', source: { type: 'base64', media_type: /png|webp|gif/.test(mime) ? mime : 'image/jpeg', data: b64(bytes) } }, { type: 'text', text: AI_PROMPT }] }] }) });
    const j = await r.json(); if (!r.ok) throw new Error('Claude API: ' + (j.error?.message || r.status));
    return { ...parseAI(j.content?.map(c => c.text || '').join('')), engine: cfg.claudeModel };
  }
  if (!env.AI) throw new Error('ยังไม่ได้เพิ่ม Workers AI binding ชื่อ AI');
  const run = () => env.AI.run(cfg.cfModel, { messages: [{ role: 'user', content: AI_PROMPT }], image: [...bytes], max_tokens: 200 });
  let out;
  try { out = await run(); }
  catch (e) { // Llama 3.2 Vision ต้องยอมรับเงื่อนไขของ Meta ครั้งแรก
    if (/agree/i.test(String(e.message || e))) { await env.AI.run(cfg.cfModel, { prompt: 'agree' }); out = await run(); } else throw e;
  }
  return { ...parseAI(out?.response ?? out?.result?.response ?? JSON.stringify(out)), engine: cfg.cfModel };
}

// ── LINE webhook ──
async function lineVerify(env, body, sig) {
  if (!env.LINE_CHANNEL_SECRET || !sig) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.LINE_CHANNEL_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body)));
  return b64(mac) === sig;
}
async function lineWebhook(context) {
  const { request, env } = context;
  const body = await request.text();
  if (!(await lineVerify(env, body, request.headers.get('x-line-signature')))) return json({ error: 'bad signature' }, 401);
  let data; try { data = JSON.parse(body); } catch { return json({ ok: true }); }
  const work = (async () => { if ((data.events || []).length) await ensureCols(env); for (const ev of data.events || []) { try { await lineEvent(env, ev); } catch (e) { await lineLog(env, ev?.source?.userId, 'error', String(e.message || e)); } } })();
  if (context.waitUntil) context.waitUntil(work); else await work;
  return json({ ok: true });
}
async function lineLog(env, uidv, kind, text) {
  try {
    await env.DB.prepare(`INSERT INTO line_events (at,uid,kind,text) VALUES (?,?,?,?)`).bind(nowLocal(), uidv || '', kind, String(text).slice(0, 500)).run();
    if (Math.random() < 0.1) await env.DB.prepare(`DELETE FROM line_events WHERE id < (SELECT MAX(id)-300 FROM line_events)`).run();
  } catch {}
}
async function lineApi(env, path, opt = {}) {
  return fetch((opt.data ? 'https://api-data.line.me' : 'https://api.line.me') + path, { method: opt.method || 'GET',
    headers: { Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}`, ...(opt.body ? { 'Content-Type': 'application/json' } : {}) }, body: opt.body ? JSON.stringify(opt.body) : undefined });
}
async function lineEvent(env, ev) {
  const cfg = await getLineCfg(env);
  if (cfg.mode === 'off') return;
  const src = ev.source || {}, uidv = src.userId;
  if (ev.type === 'join') return lineLog(env, '', 'join', `บอทเข้ากลุ่ม ${src.groupId || ''}`);
  if (ev.type !== 'message' || !uidv) return;
  // จดผู้ใช้ LINE (ชื่อ + รูปโปรไฟล์ ดึงครั้งแรก)
  const now = nowLocal();
  let u = await env.DB.prepare(`SELECT * FROM line_users WHERE uid=?`).bind(uidv).first();
  if (!u) {
    let name = '', pic = '';
    try {
      const p = await lineApi(env, src.groupId ? `/v2/bot/group/${src.groupId}/member/${uidv}` : `/v2/bot/profile/${uidv}`);
      if (p.ok) { const j = await p.json(); name = j.displayName || ''; pic = j.pictureUrl || ''; }
    } catch {}
    await env.DB.prepare(`INSERT OR IGNORE INTO line_users (uid,name,pic,staff,first_at,last_at,msgs) VALUES (?,?,?,?,?,?,1)`).bind(uidv, name, pic, '', now, now).run();
    await lineLog(env, uidv, 'register', `พบผู้ใช้ LINE ใหม่: ${name || uidv}`);
    u = { uid: uidv, name, staff: '' };
  } else await env.DB.prepare(`UPDATE line_users SET last_at=?, msgs=COALESCE(msgs,0)+1 WHERE uid=?`).bind(now, uidv).run();
  if (cfg.mode !== 'on' || !u.staff) return;
  const msg = ev.message || {};
  if (msg.id && (await env.DB.prepare(`SELECT 1 AS x FROM odo_reads WHERE line_msg=? UNION SELECT 1 FROM fuel_logs WHERE line_msg=?`).bind(msg.id, msg.id).first())) return; // LINE ส่งซ้ำ
  const reply = async text => {
    await lineLog(env, uidv, 'reply', `${u.staff}: ${text}`);
    if (cfg.silent || !ev.replyToken || !env.LINE_CHANNEL_ACCESS_TOKEN) return;
    try {
      const r = await lineApi(env, '/v2/bot/message/reply', { method: 'POST', body: { replyToken: ev.replyToken, messages: [{ type: 'text', text }] } });
      if (!r.ok) await lineLog(env, uidv, 'error', `ตอบกลับไม่สำเร็จ (${r.status}) ${(await r.text()).slice(0, 150)}`);
    } catch (e) { await lineLog(env, uidv, 'error', 'ตอบกลับไม่สำเร็จ: ' + (e.message || e)); }
  };
  const ctx = { env, cfg, staff: u.staff, uid: uidv, now, date: now.slice(0, 10), reply, msgId: msg.id };
  if (msg.type === 'text') return lineText(ctx, String(msg.text || '').trim());
  if (msg.type !== 'image') return;
  if (env.LINE_MOCK === '1' && msg.mock) { // ทดสอบในเครื่องเท่านั้น (ไม่ได้ตั้งค่าบนเว็บจริง)
    await lineLog(env, uidv, 'ai', `${u.staff}: ${JSON.stringify(msg.mock)}`);
    if (msg.mock.type === 'odometer') return lineOdo(ctx, msg.mock.odometer, null);
    if (msg.mock.type === 'receipt') return lineReceipt(ctx, msg.mock, null);
    return;
  }
  const r = await lineApi(env, `/v2/bot/message/${msg.id}/content`, { data: true });
  if (!r.ok) return lineLog(env, uidv, 'error', `ดึงรูปไม่สำเร็จ (${r.status})`);
  const mime = (r.headers.get('content-type') || 'image/jpeg').split(';')[0];
  const bytes = new Uint8Array(await r.arrayBuffer());
  let ai; try { ai = await aiRead(env, cfg, bytes, mime); } catch (e) { return lineLog(env, uidv, 'error', 'AI: ' + (e.message || e)); }
  await lineLog(env, uidv, 'ai', `${u.staff}: ${JSON.stringify(ai)}`);
  if (ai.type === 'other') return;
  const img = bytes.length < 900000 ? `data:${mime};base64,${b64(bytes)}` : null;
  if (ai.type === 'odometer') return lineOdo(ctx, ai.odometer, img);
  return lineReceipt(ctx, ai, img);
}
const fmtN = n => Number(n).toLocaleString('en-US');
async function vehiclesWithBase(env) {
  const vs = (await env.DB.prepare(`SELECT * FROM vehicles WHERE active=1 ORDER BY sort`).all()).results;
  for (const v of vs) v.base = await lastOdo(env, v.id);
  return vs;
}
async function lineOdo(ctx, odo, img, forceVid) {
  const { env, cfg, staff, now, date, reply } = ctx;
  if (!(odo > 0)) return reply('อ่านเลขไมค์จากรูปไม่ได้ ช่วยถ่ายใหม่ให้เห็นตัวเลข ODO ชัด ๆ หรือพิมพ์ เช่น "กข 121060"');
  const vs = await vehiclesWithBase(env);
  let v;
  if (forceVid) v = vs.find(x => x.id === forceVid);
  else {
    const c = vs.filter(x => x.base != null && odo >= x.base && odo - x.base <= cfg.maxGap).sort((a, b) => (odo - a.base) - (odo - b.base));
    v = c[0];
    if (!v) {
      const list = vs.map(x => `${x.plate} ${x.base != null ? fmtN(x.base) : '(ยังไม่ตั้งไมค์)'}`).join(' / ');
      await lineLog(env, ctx.uid, 'nomatch', `${staff}: ${odo}`);
      return reply(`อ่านไมค์ได้ ${fmtN(odo)} แต่ไม่ตรงกับรถคันไหน\nไมค์ล่าสุด: ${list}\nถ้าเลขถูก พิมพ์ทะเบียนตามด้วยเลข เช่น "${vs[0]?.plate || 'กข'} ${fmtN(odo)}"`);
    }
  }
  if (!v) return reply('ไม่พบรถคันนี้ในระบบ หรือรถยังไม่ได้ตั้งค่า แจ้งแอดมิน');
  if (v.base != null && odo < v.base) return reply(`ไมค์ ${fmtN(odo)} ต่ำกว่าไมค์ล่าสุดของ ${v.plate} (${fmtN(v.base)}) ไม่ได้บันทึก`);
  const id = uid();
  // ไมค์ตอนเติมน้ำมัน: มีใบเสร็จของคนเดียวกันภายใน pairMin นาที ที่ยังไม่มีไมค์
  const since = new Date(new Date(now + '+07:00').getTime() - cfg.pairMin * 60000).toLocaleString('sv-SE', { timeZone: 'Asia/Bangkok' }).replace(' ', 'T');
  const f = await env.DB.prepare(`SELECT * FROM fuel_logs WHERE driver=? AND odo IS NULL AND at>=? ORDER BY at DESC LIMIT 1`).bind(staff, since).first();
  const first = await env.DB.prepare(`SELECT * FROM odo_reads WHERE vehicle_id=? AND date=? AND kind IN ('start','auto') ORDER BY at LIMIT 1`).bind(v.id, date).first();
  if (f && (!f.vehicle_id || f.vehicle_id === v.id)) {
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO odo_reads (id,vehicle_id,date,at,odo,kind,driver,img,src,by,line_msg,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).bind(id, v.id, date, now, odo, first ? 'fuel' : 'auto', staff, img, 'line', staff, ctx.msgId || null, now),
      env.DB.prepare(`UPDATE fuel_logs SET odo=?, vehicle_id=? WHERE id=?`).bind(odo, v.id, f.id)]);
    return reply(`⛽ บันทึกไมค์ตอนเติมน้ำมัน · ${v.plate} · ${fmtN(odo)}${first ? '' : '\n(ใช้เป็นไมค์เริ่มใช้รถวันนี้ด้วย)'}`);
  }
  await env.DB.prepare(`INSERT INTO odo_reads (id,vehicle_id,date,at,odo,kind,driver,img,src,by,line_msg,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .bind(id, v.id, date, now, odo, 'auto', staff, img, 'line', staff, ctx.msgId || null, now).run();
  const jump = v.base != null ? odo - v.base : 0;
  const warn = jump > cfg.maxDay ? `\n⚠ ห่างจากไมค์ล่าสุด ${fmtN(jump)} กม. ถ้าเลขผิด พิมพ์ "แก้ เลขที่ถูก"` : '';
  const t = now.slice(11, 16);
  if (!first) return reply(`✅ ${v.plate} เริ่มใช้รถ · ไมค์ ${fmtN(odo)} · ${staff} ${t}${warn}\nถ้าเลขผิด พิมพ์ "แก้ เลขที่ถูก"`);
  return reply(`✅ ${v.plate} จบการใช้รถ · ไมค์ ${fmtN(odo)} · ${t}\nวันนี้วิ่ง ${fmtN(odo - first.odo)} กม.${warn}\n(ส่งรูปไมค์อีกครั้ง ระบบจะใช้รูปล่าสุดเป็นไมค์จบ)`);
}
async function lineReceipt(ctx, ai, img) {
  const { env, cfg, staff, now, date, reply } = ctx;
  const since = new Date(new Date(now + '+07:00').getTime() - cfg.pairMin * 60000).toLocaleString('sv-SE', { timeZone: 'Asia/Bangkok' }).replace(' ', 'T');
  // รูปไมค์ที่ส่งก่อนใบเสร็จไม่เกิน pairMin นาที → เป็นไมค์ตอนเติม
  const pr = await env.DB.prepare(`SELECT * FROM odo_reads WHERE driver=? AND src='line' AND kind='auto' AND at>=? ORDER BY at DESC LIMIT 1`).bind(staff, since).first();
  const today = await env.DB.prepare(`SELECT vehicle_id FROM odo_reads WHERE driver=? AND date=? ORDER BY at DESC LIMIT 1`).bind(staff, date).first();
  let vid = pr?.vehicle_id || today?.vehicle_id || null, odo = pr?.odo ?? null;
  if (!odo && ai.odometer) {
    const vs = await vehiclesWithBase(env);
    const c = vs.filter(x => x.base != null && ai.odometer >= x.base && ai.odometer - x.base <= cfg.maxGap).sort((a, b) => (ai.odometer - a.base) - (ai.odometer - b.base))[0];
    if (c) { odo = ai.odometer; vid = vid || c.id; }
  }
  const id = uid(), fdate = ai.date && Math.abs(new Date(ai.date) - new Date(date)) < 3 * 864e5 ? ai.date : date;
  const st = [env.DB.prepare(`INSERT INTO fuel_logs (id,vehicle_id,date,at,odo,liters,amount,full,driver,img,src,by,line_msg,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .bind(id, vid, fdate, now, odo, ai.liters, ai.amount, cfg.fullDefault ? 1 : 0, staff, img, 'line', staff, ctx.msgId || null, now)];
  if (pr) { // ถ้าเป็นรูปไมค์แรกของวัน ให้คงเป็น "เริ่มใช้รถ" (ใช้เลขเดียวกันเป็นไมค์ตอนเติมด้วย)
    const earlier = await env.DB.prepare(`SELECT 1 AS x FROM odo_reads WHERE vehicle_id=? AND date=? AND kind IN ('start','auto') AND at<? LIMIT 1`).bind(pr.vehicle_id, pr.date, pr.at).first();
    if (earlier) st.push(env.DB.prepare(`UPDATE odo_reads SET kind='fuel' WHERE id=?`).bind(pr.id));
  }
  await env.DB.batch(st);
  const v = vid ? await env.DB.prepare(`SELECT plate FROM vehicles WHERE id=?`).bind(vid).first() : null;
  const ppl = ai.liters > 0 && ai.amount > 0 ? ` (${(ai.amount / ai.liters).toFixed(2)} บ./ลิตร)` : '';
  const lines = [`⛽ บันทึกเติมน้ำมัน${v ? ` · ${v.plate}` : ''} · ${ai.liters ?? '?'} ลิตร · ${ai.amount != null ? fmtN(ai.amount) : '?'} บาท${ppl}`];
  if (ai.liters == null || ai.amount == null) lines.push('อ่านลิตร/ยอดเงินไม่ครบ พิมพ์ เช่น "น้ำมัน 38.5 1240"');
  if (!v) lines.push('เติมให้รถคันไหน? พิมพ์ทะเบียน เช่น "กข"');
  if (pr) lines.push(`ใช้ไมค์ ${fmtN(pr.odo)} ที่ส่งก่อนหน้าเป็นไมค์ตอนเติม`);
  else if (!odo) lines.push('ส่งรูปหน้าปัดไมค์ตอนเติมภายใน ' + cfg.pairMin + ' นาที เพื่อคำนวณอัตราสิ้นเปลือง');
  lines.push(cfg.fullDefault ? 'ถ้าไม่ได้เติมเต็มถัง พิมพ์ "ไม่เต็ม"' : 'ถ้าเติมเต็มถัง พิมพ์ "เต็ม"');
  return reply(lines.join('\n'));
}
async function lineText(ctx, text) {
  const { env, staff, date, reply } = ctx;
  const t = text.replace(/\s+/g, ' ').trim(); if (!t || t.length > 40) return;
  const lastRead = () => env.DB.prepare(`SELECT r.*, v.plate FROM odo_reads r JOIN vehicles v ON v.id=r.vehicle_id WHERE r.driver=? AND r.date=? ORDER BY r.at DESC LIMIT 1`).bind(staff, date).first();
  const lastFuel = () => env.DB.prepare(`SELECT * FROM fuel_logs WHERE driver=? AND date>=? ORDER BY at DESC LIMIT 1`).bind(staff, date).first();
  let m;
  if ((m = /^แก้(?:ไข)?\s*([\d,]{3,9})$/.exec(t))) {
    const r = await lastRead(); if (!r) return reply('วันนี้ยังไม่มีเลขไมค์ของคุณให้แก้');
    const n = Math.round(numOr(m[1]));
    await env.DB.prepare(`UPDATE odo_reads SET odo=? WHERE id=?`).bind(n, r.id).run();
    if (r.kind === 'fuel') await env.DB.prepare(`UPDATE fuel_logs SET odo=? WHERE driver=? AND odo=? AND date=?`).bind(n, staff, r.odo, date).run();
    return reply(`✏️ แก้ไมค์ ${r.plate}: ${fmtN(r.odo)} → ${fmtN(n)}`);
  }
  if (/^ยกเลิก$/.test(t)) {
    const r = await lastRead(), f = await lastFuel();
    const pick = [r && { t: 'odo_reads', at: r.at, id: r.id, s: `ไมค์ ${fmtN(r.odo)} (${r.plate})` }, f && { t: 'fuel_logs', at: f.at, id: f.id, s: `เติมน้ำมัน ${f.liters ?? '?'} ลิตร` }]
      .filter(Boolean).sort((a, b) => b.at.localeCompare(a.at) || (a.t === 'fuel_logs' ? -1 : 1))[0];
    if (!pick) return reply('ไม่มีรายการของคุณวันนี้ให้ยกเลิก');
    await env.DB.prepare(`DELETE FROM ${pick.t} WHERE id=?`).bind(pick.id).run();
    return reply(`🗑 ยกเลิกรายการล่าสุดแล้ว: ${pick.s}`);
  }
  if (/^(เต็ม|เต็มถัง|ไม่เต็ม)$/.test(t)) {
    const f = await lastFuel(); if (!f) return reply('ยังไม่มีรายการเติมน้ำมันของคุณวันนี้');
    const full = t !== 'ไม่เต็ม' ? 1 : 0;
    await env.DB.prepare(`UPDATE fuel_logs SET full=? WHERE id=?`).bind(full, f.id).run();
    return reply(full ? '✅ บันทึกว่าเติมเต็มถัง' : '✅ บันทึกว่าไม่ได้เติมเต็มถัง');
  }
  if ((m = /^น้ำมัน\s*([\d.,]+)\s+([\d.,]+)$/.exec(t))) {
    const f = await lastFuel(); if (!f) return reply('ยังไม่มีรายการเติมน้ำมันของคุณวันนี้');
    const liters = numOr(m[1]), amount = numOr(m[2]);
    await env.DB.prepare(`UPDATE fuel_logs SET liters=?, amount=? WHERE id=?`).bind(liters, amount, f.id).run();
    return reply(`✅ แก้รายการเติมน้ำมัน: ${liters} ลิตร · ${fmtN(amount)} บาท`);
  }
  // ทะเบียน (+ เลขไมค์)
  const vs = (await env.DB.prepare(`SELECT * FROM vehicles WHERE active=1`).all()).results;
  // "กข" · "กข 4399" · "กข 121060" · "กข 4399 121060"
  const pm = /^([ก-ฮ]{1,3})\s*-?\s*(\d{1,4})?(?:\s+([\d,]{4,9}))?$/.exec(t);
  if (!pm) return;
  const v = vs.find(x => { const p = plateKey(x.plate), L = p.replace(/\d+$/, ''), D = (p.match(/\d+$/) || [''])[0]; return L === pm[1] && (!pm[2] || D === pm[2]); });
  if (!v) return;
  if (pm[3]) return lineOdo(ctx, Math.round(numOr(pm[3])), null, v.id);
  const f = await env.DB.prepare(`SELECT * FROM fuel_logs WHERE driver=? AND vehicle_id IS NULL AND date>=? ORDER BY at DESC LIMIT 1`).bind(staff, date).first();
  if (!f) return;
  await env.DB.prepare(`UPDATE fuel_logs SET vehicle_id=? WHERE id=?`).bind(v.id, f.id).run();
  return reply(`✅ ผูกรายการเติมน้ำมันกับ ${v.plate} แล้ว`);
}
