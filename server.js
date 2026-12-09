// Tent Rental Billing — Express + PostgreSQL server
const express = require('express');
const path = require('path');
const fs = require('fs');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cookieParser = require('cookie-parser');
const { Pool, types } = require('pg');

types.setTypeParser(1700, v => (v === null ? null : parseFloat(v))); // numeric -> number
types.setTypeParser(1082, v => v);                                    // date -> 'YYYY-MM-DD'

const PORT = process.env.PORT || 3000;
const TZ = process.env.APP_TZ || 'Asia/Kolkata';
const SECRET = process.env.JWT_SECRET || 'dev-only-secret-change-me';
const PROD = process.env.NODE_ENV === 'production';
if (PROD && !process.env.JWT_SECRET) console.warn('WARNING: JWT_SECRET is not set');

const DBURL = process.env.DATABASE_URL || '';
// Supabase and external Render URLs need SSL; Render's internal URL (host like dpg-xxxx-a) does not
const useSSL = process.env.PGSSL === 'require' || /supabase\.(co|com)|\.render\.com/.test(DBURL);
const pool = new Pool({ connectionString: DBURL, ssl: useSSL ? { rejectUnauthorized: false } : false, max: 5 });
// Keep this app's tables in their own schema so it can share a database with other projects
const SCHEMA = (process.env.DB_SCHEMA || 'public').replace(/[^a-z0-9_]/gi, '') || 'public';
pool.on('connect', c => { c.query(`SET search_path TO "${SCHEMA}"`).catch(e => console.error('search_path', e.message)); });

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '200kb' }));
app.use(cookieParser());

// ---------- helpers ----------
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date()); // YYYY-MM-DD
const isDate = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s + 'T00:00:00Z'));
const daySpan = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 864e5) + 1;
const r2 = n => Math.round((+n || 0) * 100) / 100;
const num = (v, d = 0) => (Number.isFinite(+v) ? +v : d);
const str = (v, max = 300) => String(v ?? '').trim().slice(0, max);
const wrap = fn => (req, res) => fn(req, res).catch(err => {
  const code = err.status || 500;
  if (code === 500) console.error(err);
  res.status(code).json({ error: code === 500 ? 'Server error' : err.message });
});
const fail = (status, message) => Object.assign(new Error(message), { status });

function auth(role) {
  return (req, res, next) => {
    try {
      const u = jwt.verify(req.cookies.tr_session || '', SECRET);
      if (role && u.role !== role) return res.status(403).json({ error: 'Owner only' });
      req.user = u; next();
    } catch { res.status(401).json({ error: 'Please sign in' }); }
  };
}

// ---------- mapping ----------
const mapItem = r => ({ id: String(r.id), name: r.name, cat: r.category, total: r.total_qty, rate: r.rate });
const mapBill = (r, lines) => ({
  id: String(r.id), seq: r.seq, no: r.bill_no,
  cust: { name: r.customer_name, phone: r.customer_phone, addr: r.customer_addr },
  notes: r.notes, start: r.start_date, end: r.end_date, days: r.days,
  lines: (lines || []).map(l => ({ itemId: l.item_id == null ? null : String(l.item_id), name: l.item_name, qty: l.qty, rate: l.rate, amt: l.amount })),
  sub: r.subtotal, disc: r.discount, gstOn: r.gst_on, gstRate: r.gst_rate, gst: r.gst, total: r.total, adv: r.advance,
  status: r.status, by: r.created_by, editedBy: r.edited_by,
  at: new Date(r.created_at).getTime(), upd: new Date(r.updated_at).getTime(),
});
const mapSettings = r => ({ biz: r.biz, addr: r.addr, phone: r.phone, gstin: r.gstin, gstOn: r.gst_on, gstRate: r.gst_rate, terms: r.terms });

// Max quantity of each item in use on any single day of [start,end], from booked bills.
// A bill that is past its end date but not returned counts as out until today.
async function usage(client, start, end, excludeId) {
  const { rows } = await client.query(`
    WITH days AS (SELECT generate_series($1::date, $2::date, interval '1 day')::date AS d),
    act AS (
      SELECT id, start_date,
             CASE WHEN end_date < $4::date AND start_date <= $4::date THEN $4::date ELSE end_date END AS eff_end
      FROM bills WHERE status = 'booked' AND ($3::int IS NULL OR id <> $3::int)
    ),
    daily AS (
      SELECT l.item_id, days.d, SUM(l.qty) AS q
      FROM days JOIN act ON days.d BETWEEN act.start_date AND act.eff_end
      JOIN bill_lines l ON l.bill_id = act.id
      WHERE l.item_id IS NOT NULL
      GROUP BY l.item_id, days.d
    )
    SELECT item_id, MAX(q)::int AS used FROM daily GROUP BY item_id`,
    [start, end, excludeId || null, today()]);
  return Object.fromEntries(rows.map(r => [r.item_id, r.used]));
}

async function loadBills(client, where = '', params = []) {
  const { rows } = await client.query(`SELECT * FROM bills ${where} ORDER BY created_at DESC`, params);
  if (!rows.length) return [];
  const { rows: lines } = await client.query('SELECT * FROM bill_lines WHERE bill_id = ANY($1) ORDER BY id', [rows.map(r => r.id)]);
  const by = {};
  for (const l of lines) (by[l.bill_id] ||= []).push(l);
  return rows.map(r => mapBill(r, by[r.id]));
}

// ---------- auth ----------
const attempts = new Map();
app.post('/api/login', wrap(async (req, res) => {
  const ip = req.ip, a = attempts.get(ip) || { n: 0, t: Date.now() };
  if (Date.now() - a.t > 15 * 60e3) { a.n = 0; a.t = Date.now(); }
  if (a.n >= 10) throw fail(429, 'Too many tries. Wait 15 minutes.');
  const role = req.body.role === 'owner' ? 'owner' : 'staff';
  const { rows } = await pool.query('SELECT * FROM users WHERE role = $1', [role]);
  const u = rows[0];
  const ok = u && u.username.toLowerCase() === str(req.body.username).toLowerCase() && await bcrypt.compare(String(req.body.password || ''), u.password_hash);
  if (!ok) { a.n++; attempts.set(ip, a); throw fail(401, `Wrong login ID or password for ${role === 'owner' ? 'Owner' : 'Staff'}.`); }
  attempts.delete(ip);
  res.cookie('tr_session', jwt.sign({ role, username: u.username }, SECRET, { expiresIn: '12h' }),
    { httpOnly: true, sameSite: 'lax', secure: PROD, maxAge: 12 * 3600e3 });
  res.json({ role, username: u.username });
}));
app.post('/api/logout', (req, res) => { res.clearCookie('tr_session'); res.json({ ok: true }); });
app.get('/api/me', auth(), (req, res) => res.json(req.user));
app.get('/api/brand', wrap(async (req, res) => {
  const { rows } = await pool.query('SELECT biz FROM settings WHERE id = 1');
  res.json({ biz: rows[0]?.biz || 'My Tent House' });
}));

// ---------- bootstrap data for the app ----------
app.get('/api/data', auth(), wrap(async (req, res) => {
  const client = await pool.connect();
  try {
    const [items, s, bills] = await Promise.all([
      client.query('SELECT * FROM items WHERE active ORDER BY name'),
      client.query('SELECT * FROM settings WHERE id = 1'),
      loadBills(client),
    ]);
    const users = req.user.role === 'owner'
      ? Object.fromEntries((await client.query('SELECT role, username FROM users')).rows.map(r => [r.role, { u: r.username }]))
      : undefined;
    res.json({ today: today(), items: items.rows.map(mapItem), settings: mapSettings(s.rows[0]), bills, users });
  } finally { client.release(); }
}));

// ---------- items (owner) ----------
function itemBody(b) {
  const d = { name: str(b.name, 120), cat: str(b.cat, 60), total: Math.max(0, parseInt(b.total) || 0), rate: Math.max(0, r2(b.rate)) };
  if (!d.name) throw fail(400, 'Item name is required');
  return d;
}
app.post('/api/items', auth('owner'), wrap(async (req, res) => {
  const d = itemBody(req.body);
  const { rows } = await pool.query('INSERT INTO items (name, category, total_qty, rate) VALUES ($1,$2,$3,$4) RETURNING *', [d.name, d.cat, d.total, d.rate]);
  res.json(mapItem(rows[0]));
}));
app.put('/api/items/:id', auth('owner'), wrap(async (req, res) => {
  const d = itemBody(req.body);
  const { rows } = await pool.query('UPDATE items SET name=$1, category=$2, total_qty=$3, rate=$4 WHERE id=$5 AND active RETURNING *', [d.name, d.cat, d.total, d.rate, +req.params.id]);
  if (!rows[0]) throw fail(404, 'Item not found');
  res.json(mapItem(rows[0]));
}));
app.delete('/api/items/:id', auth('owner'), wrap(async (req, res) => {
  await pool.query('UPDATE items SET active = false WHERE id = $1', [+req.params.id]); // soft delete keeps old bills intact
  res.json({ ok: true });
}));

// ---------- bills ----------
async function saveBill(req, res, existingId) {
  const b = req.body || {};
  const start = b.start, end = b.end;
  if (!isDate(start) || !isDate(end) || end < start) throw fail(400, 'Check the rental dates');
  const days = daySpan(start, end);
  if (days > 366) throw fail(400, 'Rental period is too long');
  const cust = { name: str(b.cust?.name, 120), phone: str(b.cust?.phone, 30), addr: str(b.cust?.addr, 300) };
  if (!cust.name || !cust.phone) throw fail(400, 'Customer name and phone are required');
  const want = new Map();
  for (const l of Array.isArray(b.lines) ? b.lines : []) {
    const id = parseInt(l.itemId), q = parseInt(l.qty);
    if (id > 0 && q > 0) want.set(id, (want.get(id) || 0) + q);
  }
  if (!want.size) throw fail(400, 'Cart is empty');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Serialize bookings so two billers can't grab the same stock at once
    await client.query('SELECT pg_advisory_xact_lock(424242)');
    let old = null;
    if (existingId) {
      const r = await client.query('SELECT * FROM bills WHERE id = $1 FOR UPDATE', [existingId]);
      old = r.rows[0];
      if (!old) throw fail(404, 'Bill not found');
      if (old.status !== 'booked') throw fail(400, 'Only open bills can be edited');
    }
    const { rows: items } = await client.query('SELECT * FROM items WHERE id = ANY($1) AND active', [[...want.keys()]]);
    if (items.length !== want.size) throw fail(400, 'An item in the cart no longer exists');
    const used = await usage(client, start, end, existingId);
    const short = items.filter(i => want.get(i.id) > i.total_qty - (used[i.id] || 0))
      .map(i => `${i.name} (only ${Math.max(0, i.total_qty - (used[i.id] || 0))} free)`);
    if (short.length) throw fail(409, 'Not enough stock for these dates: ' + short.join(', '));

    // Prices: keep the old bill's rate for lines that were already on it, else current item rate
    const oldRates = {};
    if (old) for (const l of (await client.query('SELECT item_id, rate FROM bill_lines WHERE bill_id=$1', [old.id])).rows) oldRates[l.item_id] = l.rate;
    const lines = items.map(i => {
      const rate = oldRates[i.id] ?? i.rate, qty = want.get(i.id);
      return { item_id: i.id, name: i.name, qty, rate, amount: r2(qty * rate * days) };
    });
    const sub = r2(lines.reduce((s, l) => s + l.amount, 0));
    const disc = Math.min(sub, Math.max(0, r2(b.disc)));
    const gstOn = !!b.gstOn, gstRate = Math.max(0, Math.min(100, num(b.gstRate)));
    const gst = gstOn ? r2((sub - disc) * gstRate / 100) : 0;
    const total = r2(sub - disc + gst), adv = Math.max(0, r2(b.adv)), notes = str(b.notes, 300);

    let id;
    if (old) {
      id = old.id;
      await client.query(`UPDATE bills SET customer_name=$1, customer_phone=$2, customer_addr=$3, notes=$4, start_date=$5, end_date=$6, days=$7,
        subtotal=$8, discount=$9, gst_on=$10, gst_rate=$11, gst=$12, total=$13, advance=$14, edited_by=$15, updated_at=now() WHERE id=$16`,
        [cust.name, cust.phone, cust.addr, notes, start, end, days, sub, disc, gstOn, gstRate, gst, total, adv, req.user.role, id]);
      await client.query('DELETE FROM bill_lines WHERE bill_id = $1', [id]);
    } else {
      const { rows: [s] } = await client.query("SELECT nextval('bill_seq') AS n");
      const no = 'TB-' + String(s.n).padStart(4, '0');
      const r = await client.query(`INSERT INTO bills (seq, bill_no, customer_name, customer_phone, customer_addr, notes, start_date, end_date, days,
        subtotal, discount, gst_on, gst_rate, gst, total, advance, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING id`,
        [s.n, no, cust.name, cust.phone, cust.addr, notes, start, end, days, sub, disc, gstOn, gstRate, gst, total, adv, req.user.role]);
      id = r.rows[0].id;
    }
    for (const l of lines)
      await client.query('INSERT INTO bill_lines (bill_id, item_id, item_name, qty, rate, amount) VALUES ($1,$2,$3,$4,$5,$6)', [id, l.item_id, l.name, l.qty, l.rate, l.amount]);
    await client.query('COMMIT');
    const [bill] = await loadBills(client, 'WHERE id = $1', [id]);
    res.json(bill);
  } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; }
  finally { client.release(); }
}
app.post('/api/bills', auth(), wrap((req, res) => saveBill(req, res, null)));
app.put('/api/bills/:id', auth(), wrap((req, res) => saveBill(req, res, +req.params.id)));
app.post('/api/bills/:id/status', auth(), wrap(async (req, res) => {
  const status = req.body.status;
  if (!['returned', 'cancelled'].includes(status)) throw fail(400, 'Bad status');
  const col = status === 'returned' ? 'returned_at' : 'cancelled_at';
  const { rowCount } = await pool.query(`UPDATE bills SET status=$1, ${col}=now(), edited_by=$2, updated_at=now() WHERE id=$3 AND status='booked'`, [status, req.user.role, +req.params.id]);
  if (!rowCount) throw fail(400, 'Bill is not open');
  res.json({ ok: true });
}));

// ---------- settings & logins (owner) ----------
app.put('/api/settings', auth('owner'), wrap(async (req, res) => {
  const b = req.body;
  const { rows } = await pool.query(`UPDATE settings SET biz=$1, addr=$2, phone=$3, gstin=$4, gst_on=$5, gst_rate=$6, terms=$7 WHERE id=1 RETURNING *`,
    [str(b.biz, 120) || 'My Tent House', str(b.addr), str(b.phone, 40), str(b.gstin, 20), !!b.gstOn, Math.max(0, Math.min(100, num(b.gstRate, 18))), str(b.terms, 500)]);
  res.json(mapSettings(rows[0]));
}));
app.put('/api/users/:role', auth('owner'), wrap(async (req, res) => {
  const role = req.params.role;
  if (!['owner', 'staff'].includes(role)) throw fail(400, 'Bad role');
  const username = str(req.body.username, 40).toLowerCase();
  if (!username) throw fail(400, 'Login ID is required');
  const pw = String(req.body.password || '');
  if (pw && pw.length < 6) throw fail(400, 'Password must be at least 6 characters');
  const other = await pool.query('SELECT 1 FROM users WHERE username=$1 AND role<>$2', [username, role]);
  if (other.rowCount) throw fail(400, 'That login ID is already used by the other account');
  if (pw) await pool.query('UPDATE users SET username=$1, password_hash=$2, updated_at=now() WHERE role=$3', [username, await bcrypt.hash(pw, 10), role]);
  else await pool.query('UPDATE users SET username=$1, updated_at=now() WHERE role=$2', [username, role]);
  res.json({ ok: true });
}));

app.get('/healthz', (req, res) => res.send('ok'));
app.use('/vendor', express.static(path.join(__dirname, 'node_modules/jspdf/dist'), { maxAge: '7d' }));
app.use('/vendor', express.static(path.join(__dirname, 'node_modules/jspdf-autotable/dist'), { maxAge: '7d' }));
app.use(express.static(path.join(__dirname, 'public'), { index: 'index.html' }));
app.use((req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

// ---------- start ----------
const SAMPLE = [
  ['Shamiana 20×40 ft', 'Tent', 6, 2500], ['Pandal cloth (per piece)', 'Tent', 40, 150], ['Plastic chair', 'Furniture', 500, 8],
  ['Chair cover with bow', 'Furniture', 300, 10], ['Round table 5 ft', 'Furniture', 40, 80], ['Sofa set (3+1+1)', 'Furniture', 8, 600],
  ['Stage 16×24 ft', 'Stage', 3, 3000], ['LED par light', 'Lighting', 60, 100], ['Jhalar light string', 'Lighting', 120, 40],
  ['Pedestal fan', 'Cooling', 30, 150], ['Cooler (jumbo)', 'Cooling', 15, 400], ['Gadda + chadar set', 'Bedding', 100, 30],
];
async function init() {
  if (SCHEMA !== 'public') await pool.query(`CREATE SCHEMA IF NOT EXISTS "${SCHEMA}"`);
  await pool.query(fs.readFileSync(path.join(__dirname, 'db', 'schema.sql'), 'utf8'));
  const fresh = (await pool.query('INSERT INTO settings (id) VALUES (1) ON CONFLICT DO NOTHING')).rowCount === 1;
  for (const [role, u, p] of [['owner', 'owner', 'owner123'], ['staff', 'staff', 'staff123']])
    await pool.query('INSERT INTO users (role, username, password_hash) VALUES ($1,$2,$3) ON CONFLICT (role) DO NOTHING', [role, u, await bcrypt.hash(p, 10)]);
  if (fresh && process.env.SEED_SAMPLE_ITEMS !== 'false') {
    for (const [n, c, q, r] of SAMPLE) await pool.query('INSERT INTO items (name, category, total_qty, rate) VALUES ($1,$2,$3,$4)', [n, c, q, r]);
    console.log('Seeded sample items');
  }
}
init().then(() => app.listen(PORT, () => console.log(`Tent Rental running on :${PORT}`)))
  .catch(err => { console.error('Startup failed:', err); process.exit(1); });
