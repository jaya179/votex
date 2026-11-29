const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const cors = require('cors');
const multer = require('multer');
const XLSX = require('xlsx');
const pdfParse = require('pdf-parse');
const PDFDocument = require('pdfkit');
const nodemailer = require('nodemailer');
const webpush = require('web-push');
let twilio = null; try { twilio = require('twilio'); } catch (_) {}
require('dotenv').config();

const pool = require('./db');
const { bootstrap } = require('./database/bootstrap');

const app = express();
const PORT = Number(process.env.PORT || 3000);
const publicDir = path.join(__dirname, 'public');
const uploadRoot = path.join(__dirname, 'uploads');
const profileDir = path.join(uploadRoot, 'profiles');
const importDir = path.join(uploadRoot, 'imports');
fs.mkdirSync(profileDir, { recursive: true });
fs.mkdirSync(importDir, { recursive: true });

app.disable('x-powered-by');
app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: '4mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(session({
  name: 'votexa.sid',
  secret: process.env.SESSION_SECRET || 'change-this-session-secret',
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    maxAge: 8 * 60 * 60 * 1000
  }
}));
app.use('/uploads', express.static(uploadRoot));
app.use(express.static(publicDir));

const imageStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, profileDir),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const owner = req.session.user ? `${req.session.user.type}-${req.session.user.id}` : 'profile';
    cb(null, `${owner}-${Date.now()}${ext}`);
  }
});
const imageUpload = multer({
  storage: imageStorage,
  limits: { fileSize: 2 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => cb(null, ['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype))
});
const importUpload = multer({
  dest: importDir,
  limits: { fileSize: 10 * 1024 * 1024 }
});

const asyncRoute = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const bad = (message, status = 400) => Object.assign(new Error(message), { status });
const hashPassword = password => bcrypt.hash(password, 12);

function passwordError(password) {
  if (typeof password !== 'string' || password.length < 8) return 'Password must contain at least 8 characters.';
  if (!/[A-Z]/.test(password)) return 'Password must contain at least one uppercase letter.';
  if (!/[a-z]/.test(password)) return 'Password must contain at least one lowercase letter.';
  if (!/[0-9]/.test(password)) return 'Password must contain at least one number.';
  if (!/[!@#$%^&*()[\]{};:'"\\|,.<>/?`~_+=-]/.test(password)) return 'Password must contain at least one special character.';
  return null;
}

function cleanText(value) {
  return typeof value === 'string' ? value.trim() : value;
}

function publicAdmin(admin) {
  if (!admin) return null;
  return {
    id: admin.id,
    full_name: admin.full_name,
    username: admin.username,
    email: admin.email,
    phone: admin.phone,
    college_name: admin.college_name,
    account_type: admin.account_type,
    status: admin.status,
    created_at: admin.created_at,
    last_login: admin.last_login
  };
}

function publicVoter(voter) {
  if (!voter) return null;
  return {
    id: voter.id,
    voter_id: voter.voter_id,
    roll_number: voter.roll_number,
    full_name: voter.full_name,
    department: voter.department,
    email: voter.email,
    mobile: voter.mobile,
    profile_photo: voter.profile_photo,
    status: voter.status,
    student_status: voter.student_status,
    eligibility_status: voter.eligibility_status,
    suspension_reason: voter.suspension_reason,
    suspension_start: voter.suspension_start,
    suspension_end: voter.suspension_end,
    institution_id: voter.institution_id,
    institution_name: voter.institution_name,
    password_change_required: Boolean(voter.password_change_required),
    created_at: voter.created_at,
    updated_at: voter.updated_at
  };
}

function isPrimary(req) {
  return req.session.user?.type === 'admin' && req.session.user.accountType === 'PRIMARY';
}

async function getAdmin(req) {
  if (!req.session.user || req.session.user.type !== 'admin') return null;
  if (req.session.user.accountType === 'STAFF') {
    const [rows] = await pool.query(
      `SELECT s.*, i.name AS college_name FROM staff_accounts s
       LEFT JOIN institutions i ON i.id=s.institution_id WHERE s.id=? LIMIT 1`,
      [req.session.user.id]
    );
    const staff = rows[0];
    if (!staff || staff.status !== 'Active') return null;
    return { ...staff, account_type: 'STAFF', full_name: staff.full_name, username: staff.username, institution_id: staff.institution_id };
  }
  const [rows] = await pool.query(
    `SELECT a.*, i.name AS college_name FROM admins a
     LEFT JOIN institutions i ON i.id=a.institution_id WHERE a.id=? LIMIT 1`,
    [req.session.user.id]
  );
  return rows[0] || null;
}

async function getVoter(req) {
  if (req.session.user?.type !== 'voter') return null;
  const [rows] = await pool.query(
    `SELECT v.*, i.name AS institution_name
     FROM voters v LEFT JOIN institutions i ON i.id=v.institution_id
     WHERE v.id=? LIMIT 1`,
    [req.session.user.id]
  );
  return rows[0] || null;
}

function requireVoter(req, res, next) {
  if (req.session.user?.type !== 'voter') return res.status(401).json({ error: 'Voter login required.' });
  next();
}

const requireAdmin = asyncRoute(async (req, res, next) => {
  const admin = await getAdmin(req);
  if (!admin) return res.status(401).json({ error: 'Admin login required.' });
  req.admin = admin;
  next();
});

function requirePrimary(req, res, next) {
  if (!isPrimary(req)) return res.status(403).json({ error: 'Primary Admin permission required.' });
  next();
}

async function requireModule(req, res, next, moduleName, access = 'VIEW') {
  const admin = req.admin || await getAdmin(req);
  if (!admin) return res.status(401).json({ error: 'Admin login required.' });
  if (admin.account_type === 'PRIMARY') return next();
  const [rows] = await pool.query(
    `SELECT permission_level FROM staff_permissions WHERE staff_id=? AND module_name=? LIMIT 1`,
    [admin.id, moduleName]
  );
  const level = rows[0]?.permission_level || 'NONE';
  const rank = { NONE: 0, VIEW: 1, MANAGE: 2 };
  if ((rank[level] || 0) < (rank[access] || 1)) return res.status(403).json({ error: `${moduleName} permission required.` });
  next();
}

function moduleGuard(moduleName, access = 'VIEW') {
  return asyncRoute(async (req, res, next) => requireModule(req, res, next, moduleName, access));
}

async function audit(req, action, entityType = null, entityId = null, details = null) {
  const actor = req.session.user;
  if (!actor) return;
  const actorType = actor.accountType === 'STAFF' ? 'STAFF' : actor.type === 'voter' ? 'VOTER' : 'PRIMARY_ADMIN';
  try {
    await pool.query(
      `INSERT INTO audit_logs(actor_type,actor_id,action,entity_type,entity_id,details) VALUES(?,?,?,?,?,?)`,
      [actorType, actor.id, action, entityType, entityId || null, details ? JSON.stringify(details) : null]
    );
  } catch (_) {}
}

function randomToken(size = 9) {
  return crypto.randomBytes(size).toString('base64url').slice(0, 12);
}

function safeJson(value, fallback = []) { try { return typeof value === 'string' ? JSON.parse(value) : (value ?? fallback); } catch { return fallback; } }

const mailTransport = (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASSWORD)
  ? nodemailer.createTransport({ host: process.env.SMTP_HOST, port: Number(process.env.SMTP_PORT || 587), secure: String(process.env.SMTP_SECURE || 'false') === 'true', auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD } })
  : null;
if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
  try { webpush.setVapidDetails(`mailto:${process.env.VAPID_EMAIL || 'admin@votexa.local'}`, process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY); } catch (_) {}
}
const smsClient = (twilio && process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN) ? twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN) : null;

async function deliverExternalNotification(institutionId, userType, userId, title, message, channels) {
  const wanted = Array.isArray(channels) ? channels : safeJson(channels, ['in-app']);
  const outcomes = { push: 0, email: 0, sms: 0 };
  if (wanted.includes('email') && mailTransport) {
    let email = null;
    if (userType === 'VOTER') { const [rows] = await pool.query(`SELECT email FROM voters WHERE id=? AND institution_id=? LIMIT 1`, [userId, institutionId]); email = rows[0]?.email; }
    else if (userType === 'PRIMARY_ADMIN') { const [rows] = await pool.query(`SELECT email FROM admins WHERE id=? AND institution_id=? LIMIT 1`, [userId, institutionId]); email = rows[0]?.email; }
    else if (userType === 'STAFF') { const [rows] = await pool.query(`SELECT email FROM staff_accounts WHERE id=? AND institution_id=? LIMIT 1`, [userId, institutionId]); email = rows[0]?.email; }
    if (email) { try { await mailTransport.sendMail({ from: process.env.SMTP_FROM || process.env.SMTP_USER, to: email, subject: `VOTEXA — ${title}`, text: message }); outcomes.email = 1; } catch (_) {} }
  }
  if (wanted.includes('push') && process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
    try {
      const [subs] = await pool.query(`SELECT endpoint,p256dh,auth_key FROM push_subscriptions WHERE user_type=? AND user_id=?`, [userType, userId]);
      for (const sub of subs) {
        try { await webpush.sendNotification({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth_key } }, JSON.stringify({ title, body: message, url: '/#/notifications' })); outcomes.push++; }
        catch (e) { if (e.statusCode === 404 || e.statusCode === 410) await pool.query(`DELETE FROM push_subscriptions WHERE endpoint=?`, [sub.endpoint]); }
      }
    } catch (_) {}
  }
  if (wanted.includes('sms') && smsClient && process.env.TWILIO_FROM) {
    let mobile = null;
    if (userType === 'VOTER') { const [rows] = await pool.query(`SELECT mobile FROM voters WHERE id=? AND institution_id=? LIMIT 1`, [userId, institutionId]); mobile = rows[0]?.mobile; }
    else if (userType === 'PRIMARY_ADMIN') { const [rows] = await pool.query(`SELECT phone AS mobile FROM admins WHERE id=? AND institution_id=? LIMIT 1`, [userId, institutionId]); mobile = rows[0]?.mobile; }
    else if (userType === 'STAFF') { const [rows] = await pool.query(`SELECT phone AS mobile FROM staff_accounts WHERE id=? AND institution_id=? LIMIT 1`, [userId, institutionId]); mobile = rows[0]?.mobile; }
    if (mobile) { try { await smsClient.messages.create({ from: process.env.TWILIO_FROM, to: mobile, body: `VOTEXA: ${title}\n${message}` }); outcomes.sms = 1; } catch (_) {} }
  }
  return outcomes;
}

async function createNotification({ institutionId, userType, userId, title, message, category = 'System', relatedEntityType = null, relatedEntityId = null, channels = ['in-app'], scheduledFor = null, campaignId = null }) {
  const status = scheduledFor && new Date(scheduledFor) > new Date() ? 'Scheduled' : 'Queued';
  const [r] = await pool.query(`INSERT INTO notifications(institution_id,user_type,user_id,title,message,category,related_entity_type,related_entity_id,campaign_id,channels,scheduled_for,delivery_status) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`, [institutionId, userType, userId, title, message, category, relatedEntityType, relatedEntityId || null, campaignId || null, JSON.stringify(channels), scheduledFor || null, status]);
  if (status === 'Queued') {
    const ext = await deliverExternalNotification(institutionId, userType, userId, title, message, channels);
    await pool.query(`UPDATE notifications SET delivered_at=NOW(),delivery_status='Delivered' WHERE id=?`, [r.insertId]);
    return { ...ext, id: r.insertId };
  }
  return { scheduled: true, id: r.insertId };
}

async function createCampaignAndNotify({ req, title, message, audience, channels, scheduledFor, electionId = null, voterIds = [] }) {
  const [campaign] = await pool.query(`INSERT INTO notification_campaigns(institution_id,created_by_type,created_by,title,message,audience,channels,scheduled_for) VALUES(?,?,?,?,?,?,?,?)`, [req.admin.institution_id, req.admin.account_type, req.admin.id, cleanText(title), cleanText(message), audience, JSON.stringify(channels), scheduledFor || null]);
  for (const voterId of voterIds) await createNotification({ institutionId: req.admin.institution_id, userType: 'VOTER', userId: voterId, title, message, category: 'Announcement', relatedEntityType: electionId ? 'ELECTION' : null, relatedEntityId: electionId, channels, scheduledFor, campaignId: campaign.insertId });
  return campaign.insertId;
}

async function dispatchScheduledNotifications() {
  try {
    const [rows] = await pool.query(`SELECT n.*,i.id institution_id FROM notifications n LEFT JOIN institutions i ON i.id=n.institution_id WHERE n.delivery_status='Scheduled' AND n.scheduled_for IS NOT NULL AND n.scheduled_for<=NOW() LIMIT 200`);
    for (const n of rows) {
      const channels = safeJson(n.channels, ['in-app']);
      await deliverExternalNotification(n.institution_id, n.user_type, n.user_id, n.title, n.message, channels);
      await pool.query(`UPDATE notifications SET delivery_status='Delivered',delivered_at=NOW(),scheduled_for=NULL WHERE id=?`, [n.id]);
    }
  } catch (e) { console.error('Scheduled notification dispatch failed:', e.message); }
}

async function getInstitutions() {
  const [rows] = await pool.query(`SELECT id,name FROM institutions ORDER BY name`);
  return rows;
}

async function getElectionForVoter(voter, electionId) {
  const [rows] = await pool.query(
    `SELECT * FROM elections WHERE id=? AND institution_id=? LIMIT 1`,
    [electionId, voter.institution_id]
  );
  return rows[0] || null;
}

async function voterElectionEligibility(voterId, electionId) {
  const [rows] = await pool.query(
    `SELECT ev.eligibility_status, ev.reason
     FROM eligible_voters ev WHERE ev.election_id=? AND ev.voter_id=? LIMIT 1`,
    [electionId, voterId]
  );
  return rows[0] || null;
}

async function validateCurrentEligibility(voter, election) {
  if (!voter) throw bad('Voter account not found.', 404);
  const suspensionActive = voter.student_status === 'Suspended' && voter.suspension_end && new Date(voter.suspension_end) >= new Date();
  if (voter.status === 'Inactive' || voter.student_status === 'Graduated' || voter.student_status === 'Left College' || voter.student_status === 'Expelled') {
    throw bad('Your account is not eligible to vote.', 403);
  }
  if (suspensionActive) throw bad(`Your voting access is unavailable. Suspended until ${new Date(voter.suspension_end).toLocaleDateString()}.`, 403);
  if (election) {
    const eligible = await voterElectionEligibility(voter.id, election.id);
    if (!eligible || eligible.eligibility_status !== 'Eligible') throw bad(eligible?.reason || 'You are not eligible for this election.', 403);
  }
}

function normalizeHeader(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

const voterFieldAliases = {
  voter_id: ['voter id', 'voterid', 'user id', 'userid', 'login id'],
  roll_number: ['roll number', 'roll no', 'rollno', 'roll'],
  full_name: ['full name', 'name', 'student name', 'voter name'],
  department: ['department', 'course', 'department course', 'dept'],
  year: ['year', 'academic year', 'study year'],
  student_status: ['student status', 'status', 'academic status'],
  suspension_start: ['suspension start', 'suspended from'],
  suspension_end: ['suspension end', 'suspended until', 'suspension until'],
  suspension_reason: ['suspension reason', 'reason'],
  email: ['email', 'email address', 'mail'],
  mobile: ['mobile', 'phone', 'phone number', 'mobile number']
};

function mapColumns(row) {
  const source = {};
  for (const [key, value] of Object.entries(row)) source[normalizeHeader(key)] = value;
  const output = {};
  for (const [field, aliases] of Object.entries(voterFieldAliases)) {
    const hit = aliases.find(alias => Object.prototype.hasOwnProperty.call(source, alias));
    if (hit) output[field] = source[hit];
  }
  return output;
}

function parseCsv(text) {
  const lines = String(text).split(/\r?\n/).filter(line => line.trim());
  if (!lines.length) return [];
  const parseLine = line => {
    const out = [];
    let current = '', quoted = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (quoted && line[i + 1] === '"') { current += '"'; i++; }
        else quoted = !quoted;
      } else if (ch === ',' && !quoted) { out.push(current.trim()); current = ''; }
      else current += ch;
    }
    out.push(current.trim());
    return out;
  };
  const headers = parseLine(lines[0]);
  return lines.slice(1).map(line => {
    const vals = parseLine(line);
    return Object.fromEntries(headers.map((h, i) => [h, vals[i] ?? '']));
  });
}

async function parseImportFile(file) {
  const ext = path.extname(file.originalname || file.filename).toLowerCase();
  if (ext === '.csv') return parseCsv(fs.readFileSync(file.path, 'utf8'));
  if (ext === '.xlsx' || ext === '.xls') {
    const wb = XLSX.readFile(file.path);
    const ws = wb.Sheets[wb.SheetNames[0]];
    return XLSX.utils.sheet_to_json(ws, { defval: '' });
  }
  if (ext === '.pdf') {
    const buf = fs.readFileSync(file.path);
    const parsed = await pdfParse(buf);
    const lines = parsed.text.split(/\r?\n/).map(x => x.trim()).filter(Boolean);
    if (!lines.length) return [];
    const split = line => line.split(/\t+|\s{2,}/).map(x => x.trim()).filter(Boolean);
    const headers = split(lines[0]);
    return lines.slice(1).map(line => {
      const vals = split(line);
      return Object.fromEntries(headers.map((h, i) => [h, vals[i] ?? '']));
    });
  }
  throw bad('Unsupported file format. Use CSV, XLSX or PDF.');
}

function eligibilityFromStudentStatus(studentStatus, suspensionEnd) {
  const status = cleanText(studentStatus) || 'Studying';
  if (status === 'Suspended') {
    if (suspensionEnd && new Date(suspensionEnd) < new Date()) return 'Eligible';
    return 'Not Eligible';
  }
  if (['Graduated', 'Left College', 'Expelled'].includes(status)) return 'Not Eligible';
  return 'Eligible';
}

function normalizeStudentStatus(value) {
  const v = String(value || '').toLowerCase();
  if (v.includes('suspend')) return 'Suspended';
  if (v.includes('graduate')) return 'Graduated';
  if (v.includes('left') || v.includes('leave')) return v.includes('leave') ? 'On Leave' : 'Left College';
  if (v.includes('expell')) return 'Expelled';
  if (v.includes('transfer')) return 'Transferred';
  return 'Studying';
}

// ---------------- Core / SPA ----------------
app.get('/api/db/status', asyncRoute(async (_req, res) => {
  await pool.query('SELECT 1');
  res.json({ connected: true, database: process.env.DB_NAME || 'voting1' });
}));

app.get('/api/app/config', (_req, res) => res.json({ app: 'VOTEXA', version: '2.0.0' }));
app.get('/api/public/institutions', asyncRoute(async (_req, res) => {
  const [rows] = await pool.query(`SELECT id,name FROM institutions WHERE status IS NULL OR status='Active' ORDER BY name`);
  res.json({ institutions: rows });
}));

app.get('/api/public/departments', asyncRoute(async (req, res) => {
  const institutionId = Number(req.query.institutionId);
  if (!institutionId) return res.json({ departments: [] });
  const [rows] = await pool.query(`SELECT DISTINCT department FROM voters WHERE institution_id=? AND department IS NOT NULL AND TRIM(department)<>'' ORDER BY department`, [institutionId]);
  res.json({ departments: rows.map(r => ({ department: r.department })) });
}));

app.get('/api/public/elections', asyncRoute(async (req, res) => {
  const institutionId = Number(req.query.institutionId);
  if (!institutionId) return res.json({ elections: [] });
  const [rows] = await pool.query(`SELECT id,name,type,status,start_time,end_time,institution_id,access_token FROM elections WHERE institution_id=? AND status IN ('Upcoming','Active','Paused') ORDER BY start_time DESC`, [institutionId]);
  res.json({ elections: rows });
}));
app.get('/election/:token', (req, res) => res.redirect(`/voter/login.html?token=${encodeURIComponent(req.params.token)}`));

// ---------------- Auth ----------------
app.get('/api/auth/context', asyncRoute(async (_req, res) => {
  const institutions = await getInstitutions();
  res.json({ institutions });
}));

app.get('/api/auth/voter/context', asyncRoute(async (req, res) => {
  const institutionId = Number(req.query.institutionId || 0);
  const [departments] = await pool.query(
    institutionId ? `SELECT DISTINCT department FROM voters WHERE institution_id=? AND department IS NOT NULL AND department<>'' ORDER BY department` : `SELECT DISTINCT department FROM voters WHERE department IS NOT NULL AND department<>'' ORDER BY department`,
    institutionId ? [institutionId] : []
  );
  const [elections] = await pool.query(
    institutionId ? `SELECT id,name,type,status,start_time,end_time,access_token FROM elections WHERE institution_id=? AND status IN ('Upcoming','Active') ORDER BY start_time DESC` : `SELECT id,name,type,status,start_time,end_time,access_token FROM elections WHERE status IN ('Upcoming','Active') ORDER BY start_time DESC`,
    institutionId ? [institutionId] : []
  );
  res.json({ departments: departments.map(x => x.department), elections });
}));

app.post('/api/auth/admin/signup', asyncRoute(async (req, res) => {
  const { collegeName, fullName, username, email, phone, password, confirmPassword, securityPin } = req.body || {};
  if (!collegeName || !fullName || !username || !email || !phone || !password || !confirmPassword || !securityPin) throw bad('Please complete all required Admin fields.');
  if (password !== confirmPassword) throw bad('Passwords do not match.');
  const pErr = passwordError(password); if (pErr) throw bad(pErr);
  if (!/^\d{4}$/.test(String(securityPin))) throw bad('Security PIN must be exactly 4 digits.');

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    let [institutions] = await conn.query(`SELECT id,name FROM institutions WHERE LOWER(name)=LOWER(?) ORDER BY id LIMIT 1 FOR UPDATE`, [cleanText(collegeName)]);
    let institutionId;
    if (institutions[0]) institutionId = institutions[0].id;
    else {
      const code = `VX-${randomToken(5).toUpperCase()}`;
      const [r] = await conn.query(`INSERT INTO institutions(name,code,status) VALUES(?,?, 'Active')`, [cleanText(collegeName), code]);
      institutionId = r.insertId;
    }
    const [countRows] = await conn.query(`SELECT COUNT(*) AS total FROM admins WHERE institution_id=? AND account_type='PRIMARY'`, [institutionId]);
    if (Number(countRows[0].total) > 0) throw bad('A Primary Admin account already exists for this college.', 409);
    const [dupe] = await conn.query(`SELECT id FROM admins WHERE username=? LIMIT 1`, [cleanText(username)]);
    if (dupe.length) throw bad('Username already exists.', 409);
    const [emailDupe] = await conn.query(`SELECT id FROM admins WHERE email=? LIMIT 1`, [cleanText(email)]);
    if (emailDupe.length) throw bad('Email already exists.', 409);
    const [r] = await conn.query(
      `INSERT INTO admins(institution_id,full_name,username,email,phone,password_hash,security_pin_hash,account_type,status)
       VALUES(?,?,?,?,?,?,?,?, 'Active')`,
      [institutionId, cleanText(fullName), cleanText(username), cleanText(email), cleanText(phone), await hashPassword(password), await hashPassword(String(securityPin)), 'PRIMARY']
    );
    await conn.commit();
    res.status(201).json({ message: 'Admin account created successfully.', adminId: r.insertId, redirect: '#/admin/login' });
  } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
}));

app.post('/api/auth/admin/login', asyncRoute(async (req, res) => {
  const { identifier, password } = req.body || {};
  if (!identifier || !password) throw bad('Username/email and password are required.');
  let [rows] = await pool.query(`SELECT a.*,i.name AS college_name FROM admins a LEFT JOIN institutions i ON i.id=a.institution_id WHERE a.username=? OR a.email=? OR a.admin_id=? LIMIT 1`, [identifier, identifier, identifier]);
  const admin = rows[0];
  if (!admin || admin.status !== 'Active' || !(await bcrypt.compare(password, admin.password_hash))) throw bad('Invalid admin credentials.', 401);
  await pool.query(`UPDATE admins SET last_login=NOW() WHERE id=?`, [admin.id]);
  req.session.user = { type: 'admin', id: admin.id, accountType: 'PRIMARY', institutionId: admin.institution_id, username: admin.username };
  await pool.query(`INSERT INTO admin_sessions(admin_id,session_id,expires_at) VALUES(?,?,DATE_ADD(NOW(),INTERVAL 8 HOUR))`, [admin.id, req.sessionID]);
  await audit(req, 'ADMIN_LOGIN', 'ADMIN', admin.id);
  res.json({ message: 'Login successful.', admin: publicAdmin(admin), redirect: '#/admin/dashboard' });
}));

app.post('/api/auth/admin/recover', asyncRoute(async (req, res) => {
  const { identifier, securityPin, newPassword, confirmPassword } = req.body || {};
  if (!identifier || !securityPin || !newPassword || !confirmPassword) throw bad('All recovery fields are required.');
  if (newPassword !== confirmPassword) throw bad('Passwords do not match.');
  const pErr = passwordError(newPassword); if (pErr) throw bad(pErr);
  const [rows] = await pool.query(`SELECT id,security_pin_hash FROM admins WHERE username=? OR email=? OR admin_id=? LIMIT 1`, [identifier, identifier, identifier]);
  const admin = rows[0];
  if (!admin || !(await bcrypt.compare(String(securityPin), admin.security_pin_hash || ''))) throw bad('Recovery details are invalid.', 401);
  await pool.query(`UPDATE admins SET password_hash=?,updated_at=NOW() WHERE id=?`, [await hashPassword(newPassword), admin.id]);
  res.json({ message: 'Admin password updated successfully.' });
}));

app.post('/api/auth/staff/login', asyncRoute(async (req, res) => {
  const { identifier, password } = req.body || {};
  const [rows] = await pool.query(`SELECT s.*,i.name AS college_name FROM staff_accounts s LEFT JOIN institutions i ON i.id=s.institution_id WHERE (s.username=? OR s.email=?) LIMIT 1`, [identifier, identifier]);
  const staff = rows[0];
  if (!staff || staff.status !== 'Active' || !(await bcrypt.compare(password || '', staff.password_hash))) throw bad('Invalid staff credentials.', 401);
  await pool.query(`UPDATE staff_accounts SET last_login=NOW() WHERE id=?`, [staff.id]);
  req.session.user = { type: 'admin', id: staff.id, accountType: 'STAFF', institutionId: staff.institution_id, username: staff.username };
  await pool.query(`INSERT INTO staff_sessions(staff_id,session_id,expires_at) VALUES(?,?,DATE_ADD(NOW(),INTERVAL 8 HOUR))`, [staff.id, req.sessionID]);
  await audit(req, 'STAFF_LOGIN', 'STAFF', staff.id);
  const [perms] = await pool.query(`SELECT module_name,permission_level FROM staff_permissions WHERE staff_id=?`, [staff.id]);
  res.json({ message: 'Staff login successful.', admin: { ...staff, account_type: 'STAFF', permissions: perms }, redirect: '#/staff/dashboard' });
}));

app.post('/api/auth/voter/login', asyncRoute(async (req, res) => {
  const { institutionId, department, electionId, identifier, password } = req.body || {};
  if (!institutionId || !department || !electionId || !identifier || !password) throw bad('Please complete all voter login fields.');
  const [electionRows] = await pool.query(`SELECT * FROM elections WHERE id=? AND institution_id=? LIMIT 1`, [Number(electionId), Number(institutionId)]);
  const election = electionRows[0];
  if (!election) throw bad('Selected election was not found.');
  const [rows] = await pool.query(
    `SELECT v.*, i.name AS institution_name
     FROM voters v JOIN institutions i ON i.id=v.institution_id
     WHERE v.institution_id=? AND (v.voter_id=? OR v.roll_number=? OR LOWER(v.full_name)=LOWER(?)) AND LOWER(COALESCE(v.department,''))=LOWER(?)
     LIMIT 1`,
    [Number(institutionId), identifier, identifier, identifier, department]
  );
  const voter = rows[0];
  if (!voter || !(await bcrypt.compare(password, voter.password_hash || ''))) throw bad('Invalid voter login details.', 401);
  await validateCurrentEligibility(voter, election);
  req.session.user = { type: 'voter', id: voter.id, institutionId: voter.institution_id, voterIdentifier: identifier, activeElectionId: election.id };
  res.json({ message: 'Login successful.', voter: publicVoter(voter), election, redirect: '#/voter/welcome' });
}));

app.post('/api/auth/voter/recover', asyncRoute(async (req, res) => {
  const { identifier, contact, newPassword, confirmPassword } = req.body || {};
  if (!identifier || !contact || !newPassword || !confirmPassword) throw bad('All recovery fields are required.');
  if (newPassword !== confirmPassword) throw bad('Passwords do not match.');
  const pErr = passwordError(newPassword); if (pErr) throw bad(pErr);
  const [rows] = await pool.query(`SELECT id,email,mobile FROM voters WHERE voter_id=? OR roll_number=? OR LOWER(full_name)=LOWER(?) LIMIT 1`, [identifier, identifier, identifier]);
  const voter = rows[0];
  if (!voter || (![voter.email, voter.mobile].includes(contact))) throw bad('Recovery details are invalid.', 401);
  await pool.query(`UPDATE voters SET password_hash=?,password_change_required=0,updated_at=NOW() WHERE id=?`, [await hashPassword(newPassword), voter.id]);
  res.json({ message: 'Voter password updated successfully.' });
}));

app.get('/api/election/:token', asyncRoute(async (req, res) => {
  const [rows] = await pool.query(`SELECT id,name,type,status,start_time,end_time,institution_id,access_token FROM elections WHERE access_token=? LIMIT 1`, [req.params.token]);
  if (!rows[0]) return res.status(404).json({ error: 'Election link is invalid or disabled.' });
  res.json({ election: rows[0] });
}));

app.post('/api/logout', asyncRoute(async (req, res) => {
  const sessionId = req.sessionID;
  if (req.session.user?.type === 'admin') {
    if (req.session.user.accountType === 'STAFF') await pool.query(`DELETE FROM staff_sessions WHERE session_id=?`, [sessionId]);
    else await pool.query(`UPDATE admin_sessions SET invalidated_at=NOW() WHERE session_id=?`, [sessionId]);
  }
  req.session.destroy(() => res.json({ message: 'Logged out.' }));
}));

app.get('/api/me', asyncRoute(async (req, res) => {
  if (req.session.user?.type === 'voter') {
    const voter = await getVoter(req); if (!voter) return res.status(401).json({ error: 'Session expired.' });
    return res.json({ type: 'voter', voter: publicVoter(voter), activeElectionId: req.session.user.activeElectionId || null });
  }
  if (req.session.user?.type === 'admin') {
    const admin = await getAdmin(req); if (!admin) return res.status(401).json({ error: 'Session expired.' });
    const permissions = admin.account_type === 'STAFF' ? (await pool.query(`SELECT module_name,permission_level FROM staff_permissions WHERE staff_id=?`, [admin.id]))[0] : [];
    return res.json({ type: 'admin', admin: { ...publicAdmin(admin), account_type: admin.account_type, permissions } });
  }
  res.status(401).json({ error: 'Not authenticated.' });
}));

// ---------------- Admin ----------------
app.get('/api/admin/dashboard', requireAdmin, asyncRoute(async (req, res) => {
  const institutionId = req.admin.institution_id;
  const [[voters]] = await pool.query(`SELECT COUNT(*) total FROM voters WHERE institution_id=?`, [institutionId]);
  const [[eligible]] = await pool.query(`SELECT COUNT(*) total FROM voters WHERE institution_id=? AND eligibility_status='Eligible'`, [institutionId]);
  const [[candidates]] = await pool.query(`SELECT COUNT(*) total FROM candidates c JOIN elections e ON e.id=c.election_id WHERE e.institution_id=?`, [institutionId]);
  const [[positions]] = await pool.query(`SELECT COUNT(*) total FROM positions p JOIN elections e ON e.id=p.election_id WHERE e.institution_id=?`, [institutionId]);
  const [[activeElections]] = await pool.query(`SELECT COUNT(*) total FROM elections WHERE institution_id=? AND status='Active'`, [institutionId]);
  const [[upcoming]] = await pool.query(`SELECT COUNT(*) total FROM elections WHERE institution_id=? AND status='Upcoming'`, [institutionId]);
  const [[completed]] = await pool.query(`SELECT COUNT(*) total FROM elections WHERE institution_id=? AND status='Ended'`, [institutionId]);
  const [[events]] = await pool.query(`SELECT COUNT(*) total FROM elections WHERE institution_id=? AND type='Event Poll' AND status='Active'`, [institutionId]);
  const [[votes]] = await pool.query(`SELECT COUNT(*) total FROM votes v JOIN elections e ON e.id=v.election_id WHERE e.institution_id=?`, [institutionId]);
  const [[pollVotes]] = await pool.query(`SELECT COUNT(*) total FROM poll_votes pv JOIN elections e ON e.id=pv.election_id WHERE e.institution_id=?`, [institutionId]);
  const totalVotes = Number(votes.total || 0) + Number(pollVotes.total || 0);
  const turnout = Number(voters.total || 0) ? Math.min(100, (totalVotes / Number(voters.total)) * 100) : 0;
  const [active] = await pool.query(`SELECT id,name,type,status,start_time,end_time,access_token,cover_image,academic_year FROM elections WHERE institution_id=? AND status='Active' ORDER BY start_time LIMIT 10`, [institutionId]);
  const [recent] = await pool.query(`SELECT id,name,type,status,start_time,end_time,access_token FROM elections WHERE institution_id=? ORDER BY created_at DESC LIMIT 10`, [institutionId]);
  res.json({ metrics: { voters: Number(voters.total), eligible: Number(eligible.total), candidates: Number(candidates.total), positions: Number(positions.total), activeElections: Number(activeElections.total), upcomingElections: Number(upcoming.total), completedElections: Number(completed.total), activeEvents: Number(events.total), votes: totalVotes, turnout: Number(turnout.toFixed(1)) }, active, recent });
}));

app.get('/api/admin/elections', requireAdmin, asyncRoute(async (req, res) => {
  const [rows] = await pool.query(`SELECT e.*, (SELECT COUNT(*) FROM eligible_voters ev WHERE ev.election_id=e.id AND ev.eligibility_status='Eligible') eligible_voters, (SELECT COUNT(*) FROM votes v WHERE v.election_id=e.id) vote_count FROM elections e WHERE e.institution_id=? ORDER BY e.start_time DESC,e.created_at DESC`, [req.admin.institution_id]);
  res.json({ elections: rows });
}));

async function createElectionTransaction(req, payload, statusOverride = null) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const token = payload.accessToken || randomToken();
    const status = statusOverride || payload.status || 'Draft';
    const academicYear = cleanText(payload.academicYear) || `${new Date().getFullYear()}-${new Date().getFullYear() + 1}`;
    const [e] = await conn.query(
      `INSERT INTO elections(institution_id,name,type,description,status,start_time,end_time,access_token,cover_image,academic_year,voting_model,selection_rule,result_published,eligibility_mode,eligibility_department,eligibility_year,allow_skip,allow_resume,show_countdown,auto_close,eligible_voter_ids_json,created_by)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [req.admin.institution_id, cleanText(payload.name), cleanText(payload.type || 'Student Election'), cleanText(payload.description) || null, status, payload.startTime || null, payload.endTime || null, token, cleanText(payload.coverImage) || null, academicYear, payload.votingModel || (payload.type === 'Event Poll' ? 'POLL' : 'CANDIDATE'), payload.selectionRule || 'ONE', payload.resultPublished ? 1 : 0, payload.eligibilityMode || 'all', cleanText(payload.eligibilityDepartment) || null, cleanText(payload.eligibilityYear) || null, payload.allowSkip ? 1 : 0, payload.allowResume !== false ? 1 : 0, payload.showCountdown !== false ? 1 : 0, payload.autoClose !== false ? 1 : 0, Array.isArray(payload.eligibleVoterIds) ? JSON.stringify(payload.eligibleVoterIds.map(Number).filter(Number.isFinite)) : null, req.admin.id]
    );
    const electionId = e.insertId;

    if (payload.type === 'Event Poll') {
      for (const q of payload.questions || []) {
        const [qr] = await conn.query(`INSERT INTO poll_questions(election_id,question_text,description,display_order,required) VALUES(?,?,?,?,?)`, [electionId, cleanText(q.text), cleanText(q.description) || null, q.order || 0, q.required !== false ? 1 : 0]);
        for (let i = 0; i < (q.options || []).length; i++) {
          await conn.query(`INSERT INTO poll_options(question_id,option_text,display_order) VALUES(?,?,?)`, [qr.insertId, cleanText(q.options[i].text || q.options[i]), i]);
        }
      }
    } else {
      for (let i = 0; i < (payload.positions || []).length; i++) {
        const p = payload.positions[i];
        const [pr] = await conn.query(`INSERT INTO positions(election_id,name,description,display_order,winner_limit,selection_rule,selection_limit,required) VALUES(?,?,?,?,?,?,?,?)`, [electionId, cleanText(p.name), cleanText(p.description) || null, i, p.winnerLimit || 1, p.selectionRule || payload.selectionRule || 'ONE', Number(p.selectionLimit || 1), p.required !== false ? 1 : 0]);
        for (const c of (p.candidates || [])) {
          await conn.query(`INSERT INTO candidates(institution_id,election_id,position_id,candidate_id,full_name,department,course,year,short_bio,profile_photo,approval_status,eligibility_status) VALUES(?,?,?,?,?,?,?,?,?,?, 'Approved','Eligible')`, [req.admin.institution_id, electionId, pr.insertId, cleanText(c.candidateId) || `C-${randomToken(3).toUpperCase()}`, cleanText(c.name), cleanText(c.department) || null, cleanText(c.department) || null, cleanText(c.year) || null, cleanText(c.bio) || null, cleanText(c.photo) || null]);
        }
      }
    }
    await conn.commit();
    return { id: electionId, token };
  } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
}

app.post('/api/admin/elections', requireAdmin, moduleGuard('Elections', 'MANAGE'), asyncRoute(async (req, res) => {
  if (!req.body.name) throw bad('Election/Event name is required.');
  const created = await createElectionTransaction(req, req.body, req.body.publish ? (new Date(req.body.startTime) > new Date() ? 'Upcoming' : 'Active') : 'Draft');
  if (req.body.publish) {
    await populateEligibleVoters(req.admin.institution_id, created.id);
  }
  await audit(req, 'ELECTION_CREATED', 'ELECTION', created.id, { type: req.body.type });
  res.status(201).json({ message: req.body.publish ? 'Election published.' : 'Election saved as draft.', electionId: created.id, token: created.token, link: `/election/${created.token}` });
}));

app.get('/api/admin/elections/:id', requireAdmin, asyncRoute(async (req, res) => {
  const [rows] = await pool.query(`SELECT * FROM elections WHERE id=? AND institution_id=? LIMIT 1`, [req.params.id, req.admin.institution_id]);
  if (!rows[0]) throw bad('Election/Event not found.', 404);
  const election = rows[0];
  const [positions] = await pool.query(`SELECT * FROM positions WHERE election_id=? ORDER BY display_order,id`, [election.id]);
  const [candidates] = await pool.query(`SELECT * FROM candidates WHERE election_id=? ORDER BY position_id,full_name`, [election.id]);
  const [questions] = await pool.query(`SELECT q.*,GROUP_CONCAT(o.option_text ORDER BY o.display_order SEPARATOR '||') options FROM poll_questions q LEFT JOIN poll_options o ON o.question_id=q.id WHERE q.election_id=? GROUP BY q.id ORDER BY q.display_order`, [election.id]);
  const [[eligible]] = await pool.query(`SELECT COUNT(*) total FROM eligible_voters WHERE election_id=? AND eligibility_status='Eligible'`, [election.id]);
  const [[voted]] = await pool.query(`SELECT COUNT(DISTINCT voter_id) total FROM votes WHERE election_id=?`, [election.id]);
  const [voters] = await pool.query(`SELECT v.id,v.voter_id,v.roll_number,v.full_name,v.department,v.student_status,v.eligibility_status,ev.eligibility_status AS election_eligibility,ev.reason FROM voters v LEFT JOIN eligible_voters ev ON ev.voter_id=v.id AND ev.election_id=? WHERE v.institution_id=? ORDER BY v.full_name`, [election.id, req.admin.institution_id]);
  res.json({ election, positions, candidates, questions: questions.map(q => ({ ...q, options: q.options ? q.options.split('||') : [] })), voters, eligible: Number(eligible.total), voted: Number(voted.total), link: election.access_token ? `${req.protocol}://${req.get('host')}/election/${election.access_token}` : null });
}));

app.patch('/api/admin/elections/:id', requireAdmin, moduleGuard('Elections', 'MANAGE'), asyncRoute(async (req, res) => {
  const fields = ['name','description','type','start_time','end_time','status','cover_image','academic_year','selection_rule','result_published','eligibility_mode','eligibility_department','eligibility_year','allow_skip','allow_resume','show_countdown','auto_close'];
  const updates = {};
  for (const f of fields) if (req.body[f] !== undefined) updates[f] = req.body[f];
  if (!Object.keys(updates).length) throw bad('No election changes supplied.');
  const set = Object.keys(updates).map(k => `\`${k}\`=?`).join(',');
  await pool.query(`UPDATE elections SET ${set},updated_at=NOW() WHERE id=? AND institution_id=?`, [...Object.values(updates), req.params.id, req.admin.institution_id]);
  await audit(req, 'ELECTION_UPDATED', 'ELECTION', req.params.id, updates);
  res.json({ message: 'Election updated.' });
}));

async function populateEligibleVoters(institutionId, electionId) {
  const [eRows] = await pool.query(`SELECT * FROM elections WHERE id=? AND institution_id=? LIMIT 1`, [electionId, institutionId]);
  const election = eRows[0]; if (!election) return;
  const [voters] = await pool.query(`SELECT * FROM voters WHERE institution_id=?`, [institutionId]);
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await conn.query(`DELETE FROM eligible_voters WHERE election_id=?`, [electionId]);
    for (const voter of voters) {
      let eligibility = eligibilityFromStudentStatus(voter.student_status, voter.suspension_end);
      let reason = eligibility === 'Eligible' ? 'Student status allows voting.' : `Student status is ${voter.student_status}.`;
      if (eligibility === 'Eligible' && election.eligibility_mode === 'selected') {
        const selectedIds = safeJson(election.eligible_voter_ids_json, []).map(Number);
        if (!selectedIds.includes(Number(voter.id))) { eligibility='Not Eligible'; reason='Voter was not included in the Admin-approved election list.'; }
      }
      if (eligibility === 'Eligible' && election.eligibility_mode === 'department') {
        if (String(voter.department || '').trim().toLowerCase() !== String(election.eligibility_department || '').trim().toLowerCase()) { eligibility='Not Eligible'; reason='Department / Course does not match this election.'; }
      }
      if (eligibility === 'Eligible' && election.eligibility_mode === 'year') {
        if (String(voter.year || '').trim().toLowerCase() !== String(election.eligibility_year || '').trim().toLowerCase()) { eligibility='Not Eligible'; reason='Year does not match this election.'; }
      }
      await conn.query(`INSERT INTO eligible_voters(election_id,voter_id,eligibility_status,reason) VALUES(?,?,?,?)`, [electionId, voter.id, eligibility, reason]);
    }
    await conn.commit();
  } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
}

async function syncElectionStatuses() {
  try {
    await pool.query(`UPDATE voters SET eligibility_status='Eligible', status='Eligible' WHERE student_status='Suspended' AND suspension_end IS NOT NULL AND suspension_end < CURDATE()`);
    await pool.query(`UPDATE elections SET status='Active',updated_at=NOW() WHERE status='Upcoming' AND start_time IS NOT NULL AND start_time<=NOW() AND (end_time IS NULL OR end_time>NOW())`);
    await pool.query(`UPDATE elections SET status='Ended',updated_at=NOW() WHERE status IN ('Upcoming','Active','Paused') AND end_time IS NOT NULL AND end_time<=NOW()`);
    const [rows] = await pool.query(`SELECT id,institution_id FROM elections WHERE status IN ('Draft','Upcoming','Active','Paused')`);
    for (const e of rows) await populateEligibleVoters(e.institution_id, e.id);
  } catch (e) { console.error('Status sync failed:', e.message); }
}

app.post('/api/admin/elections/:id/eligibility-refresh', requireAdmin, moduleGuard('Eligibility', 'MANAGE'), asyncRoute(async (req, res) => {
  await populateEligibleVoters(req.admin.institution_id, req.params.id);
  await audit(req, 'ELIGIBILITY_RECALCULATED', 'ELECTION', req.params.id);
  res.json({ message: 'Eligibility recalculated.' });
}));

app.get('/api/admin/elections/:id/eligible-voters', requireAdmin, asyncRoute(async (req, res) => {
  const [rows] = await pool.query(
    `SELECT v.id,v.voter_id,v.roll_number,v.full_name,v.department,v.student_status,v.eligibility_status,ev.eligibility_status AS election_eligibility,ev.reason
     FROM voters v LEFT JOIN eligible_voters ev ON ev.voter_id=v.id AND ev.election_id=?
     WHERE v.institution_id=? ORDER BY v.full_name`,
    [req.params.id, req.admin.institution_id]
  );
  res.json({ voters: rows });
}));

app.patch('/api/admin/elections/:id/eligible-voters/:voterId', requireAdmin, moduleGuard('Eligibility', 'MANAGE'), asyncRoute(async (req, res) => {
  const eligibility = req.body.eligibility === 'Eligible' ? 'Eligible' : 'Not Eligible';
  await pool.query(`INSERT INTO eligible_voters(election_id,voter_id,eligibility_status,reason) VALUES(?,?,?,?) ON DUPLICATE KEY UPDATE eligibility_status=VALUES(eligibility_status),reason=VALUES(reason)`, [req.params.id, req.params.voterId, eligibility, cleanText(req.body.reason) || 'Admin adjustment']);
  await audit(req, 'ELECTION_ELIGIBILITY_CHANGED', 'VOTER', req.params.voterId, { electionId: req.params.id, eligibility, reason: req.body.reason });
  res.json({ message: 'Election eligibility updated.' });
}));

app.post('/api/admin/elections/:id/publish-link', requireAdmin, moduleGuard('Elections', 'MANAGE'), asyncRoute(async (req, res) => {
  const token = randomToken();
  await pool.query(`UPDATE elections SET access_token=?,updated_at=NOW() WHERE id=? AND institution_id=?`, [token, req.params.id, req.admin.institution_id]);
  res.json({ link: `/election/${token}` });
}));

app.post('/api/admin/elections/:id/status', requireAdmin, moduleGuard('Elections', 'MANAGE'), asyncRoute(async (req, res) => {
  const status = cleanText(req.body.status);
  const allowed = ['Draft','Upcoming','Active','Paused','Ended','Cancelled'];
  if (!allowed.includes(status)) throw bad('Invalid election status.');
  await pool.query(`UPDATE elections SET status=?,updated_at=NOW() WHERE id=? AND institution_id=?`, [status, req.params.id, req.admin.institution_id]);
  await audit(req, `ELECTION_${status.toUpperCase()}`, 'ELECTION', req.params.id);
  res.json({ message: `Election status changed to ${status}.` });
}));

app.post('/api/admin/elections/:id/extend', requireAdmin, moduleGuard('Elections','MANAGE'), asyncRoute(async(req,res)=>{
  const { endTime }=req.body||{}; if(!endTime) throw bad('New end time is required.');
  const [rows]=await pool.query(`SELECT end_time,status FROM elections WHERE id=? AND institution_id=? LIMIT 1`,[req.params.id,req.admin.institution_id]);
  if(!rows[0]) throw bad('Election not found.',404);
  if(['Ended','Cancelled'].includes(rows[0].status)) throw bad('Closed elections cannot be extended.',409);
  if(rows[0].end_time && new Date(endTime)<=new Date(rows[0].end_time)) throw bad('New end time must be later than the current end time.');
  await pool.query(`UPDATE elections SET end_time=?,status=IF(start_time<=NOW(),'Active','Upcoming'),updated_at=NOW() WHERE id=? AND institution_id=?`,[endTime,req.params.id,req.admin.institution_id]);
  await audit(req,'ELECTION_EXTENDED','ELECTION',req.params.id,{endTime});
  res.json({message:'Election extended successfully.'});
}));

app.post('/api/admin/elections/:id/publish-results', requireAdmin, moduleGuard('Results', 'MANAGE'), asyncRoute(async (req, res) => {
  const [eRows] = await pool.query(`SELECT id,name,status FROM elections WHERE id=? AND institution_id=? LIMIT 1`, [req.params.id, req.admin.institution_id]);
  const e = eRows[0];
  if (!e) throw bad('Election not found.', 404);
  if (!['Ended','Cancelled'].includes(e.status)) throw bad('Results can be published only after the election has closed.', 409);
  await pool.query(`UPDATE elections SET result_published=1,updated_at=NOW() WHERE id=? AND institution_id=?`, [req.params.id, req.admin.institution_id]);
  const [voters] = await pool.query(`SELECT ev.voter_id FROM eligible_voters ev JOIN voters v ON v.id=ev.voter_id WHERE ev.election_id=? AND ev.eligibility_status='Eligible' AND v.status='Eligible'`, [req.params.id]);
  for (const v of voters) await createNotification({ institutionId: req.admin.institution_id, userType: 'VOTER', userId: v.voter_id, title: 'Results Published', message: `The official results for ${e.name} are now available.`, category: 'Results', relatedEntityType: 'ELECTION', relatedEntityId: req.params.id, channels: ['in-app','push','email'] });
  await audit(req, 'RESULTS_PUBLISHED', 'ELECTION', req.params.id, { notifiedVoters: voters.length, election: e.name });
  res.json({ message: 'Results published and eligible voters notified.' });
}));

app.post('/api/admin/elections/:id/unpublish-results', requireAdmin, moduleGuard('Results', 'MANAGE'), asyncRoute(async (req, res) => {
  await pool.query(`UPDATE elections SET result_published=0,updated_at=NOW() WHERE id=? AND institution_id=?`, [req.params.id, req.admin.institution_id]);
  await audit(req, 'RESULTS_UNPUBLISHED', 'ELECTION', req.params.id);
  res.json({ message: 'Results unpublished.' });
}));

// Positions / candidates
app.post('/api/admin/elections/:id/positions', requireAdmin, moduleGuard('Positions', 'MANAGE'), asyncRoute(async (req, res) => {
  const { name, description, selectionRule='ONE', selectionLimit=1, required=true } = req.body || {};
  if (!name) throw bad('Position name is required.');
  const [r] = await pool.query(`INSERT INTO positions(election_id,name,description,display_order,winner_limit,selection_rule,selection_limit,required) VALUES(?,?,?,?,?,?,?,?)`, [req.params.id, cleanText(name), cleanText(description) || null, Number(req.body.displayOrder || 0), 1, selectionRule, Number(selectionLimit), required ? 1 : 0]);
  await audit(req, 'POSITION_CREATED', 'POSITION', r.insertId, { electionId: req.params.id });
  res.status(201).json({ positionId: r.insertId });
}));
app.patch('/api/admin/positions/:id', requireAdmin, moduleGuard('Positions', 'MANAGE'), asyncRoute(async (req, res) => {
  const fields = ['name','description','display_order','selection_rule','selection_limit','required'];
  const updates = {}; fields.forEach(f => { if (req.body[f] !== undefined) updates[f] = req.body[f]; });
  if (!Object.keys(updates).length) throw bad('No position changes supplied.');
  const sql = Object.keys(updates).map(k => `\`${k}\`=?`).join(',');
  await pool.query(`UPDATE positions SET ${sql} WHERE id=?`, [...Object.values(updates), req.params.id]);
  res.json({ message: 'Position updated.' });
}));
app.delete('/api/admin/positions/:id', requireAdmin, moduleGuard('Positions', 'MANAGE'), asyncRoute(async (req, res) => {
  const [[count]] = await pool.query(`SELECT COUNT(*) total FROM votes WHERE position_id=?`, [req.params.id]);
  if (Number(count.total)) throw bad('Cannot delete a position that already has votes.');
  await pool.query(`DELETE FROM positions WHERE id=?`, [req.params.id]);
  res.json({ message: 'Position deleted.' });
}));

app.get('/api/admin/candidates', requireAdmin, asyncRoute(async (req, res) => {
  const [rows] = await pool.query(`SELECT c.*,e.name AS election_name,p.name AS position_name FROM candidates c JOIN elections e ON e.id=c.election_id JOIN positions p ON p.id=c.position_id WHERE e.institution_id=? ORDER BY e.name,p.display_order,c.full_name`, [req.admin.institution_id]);
  res.json({ candidates: rows });
}));
app.post('/api/admin/candidates', requireAdmin, moduleGuard('Candidates', 'MANAGE'), asyncRoute(async (req, res) => {
  const { electionId, positionId, candidateId, name, department, year, bio, photo } = req.body || {};
  if (!electionId || !positionId || !name) throw bad('Election, position and name are required.');
  const [r] = await pool.query(`INSERT INTO candidates(institution_id,election_id,position_id,candidate_id,full_name,department,course,year,short_bio,profile_photo,approval_status,eligibility_status) VALUES(?,?,?,?,?,?,?,?,?,?, 'Approved','Eligible')`, [req.admin.institution_id, electionId, positionId, candidateId || `C-${randomToken(3).toUpperCase()}`, cleanText(name), cleanText(department) || null, cleanText(department) || null, cleanText(year) || null, cleanText(bio) || null, photo || null]);
  await audit(req, 'CANDIDATE_CREATED', 'CANDIDATE', r.insertId);
  res.status(201).json({ candidateId: r.insertId });
}));
app.patch('/api/admin/candidates/:id', requireAdmin, moduleGuard('Candidates', 'MANAGE'), asyncRoute(async (req, res) => {
  const fields = ['full_name','department','year','short_bio','profile_photo','position_id']; const updates = {};
  fields.forEach(f => { if (req.body[f] !== undefined) updates[f] = req.body[f]; });
  if (!Object.keys(updates).length) throw bad('No candidate changes supplied.');
  const sql = Object.keys(updates).map(k => `\`${k}\`=?`).join(','); await pool.query(`UPDATE candidates SET ${sql},updated_at=NOW() WHERE id=?`, [...Object.values(updates), req.params.id]);
  res.json({ message: 'Candidate updated.' });
}));
app.delete('/api/admin/candidates/:id', requireAdmin, moduleGuard('Candidates', 'MANAGE'), asyncRoute(async (req, res) => {
  const [[count]] = await pool.query(`SELECT COUNT(*) total FROM votes v WHERE v.candidate_id=?`, [req.params.id]); if (Number(count.total)) throw bad('Cannot delete a candidate who already received votes.');
  await pool.query(`DELETE FROM candidates WHERE id=?`, [req.params.id]); res.json({ message: 'Candidate deleted.' });
}));

// Candidate bulk import
app.post('/api/admin/candidates/import/parse', requireAdmin, moduleGuard('Candidates','MANAGE'), importUpload.single('file'), asyncRoute(async(req,res)=>{
  if(!req.file) throw bad('Please upload a CSV or XLSX candidate file.');
  try { const ext=path.extname(req.file.originalname).toLowerCase(); if(!['.csv','.xlsx','.xls'].includes(ext)) throw bad('Candidate import supports CSV or XLSX.'); const raw=await parseImportFile({path:req.file.path,originalname:req.file.originalname}); const aliases={'candidate_id':['candidate id','candidateid','id'],'full_name':['full name','name','candidate name'],'position':['position','post'],'department':['department','dept'],'year':['year'],'bio':['bio','short bio','profile'],'photo':['photo','profile photo','image']}; const rows=raw.map(r=>{const n={};const norm={};for(const [k,v] of Object.entries(r))norm[normalizeHeader(k)]=v;for(const [f,a] of Object.entries(aliases)){const hit=a.find(x=>Object.prototype.hasOwnProperty.call(norm,x));if(hit)n[f]=norm[hit];}return n;}); res.json({fileName:req.file.originalname,totalRows:rows.length,preview:rows.slice(0,100),rawRows:rows}); } finally { fs.rmSync(req.file.path,{force:true}); }
}));
app.post('/api/admin/candidates/import/confirm', requireAdmin, moduleGuard('Candidates','MANAGE'), asyncRoute(async(req,res)=>{
  const electionId=Number(req.body.electionId), rows=Array.isArray(req.body.rows)?req.body.rows:[]; if(!electionId||!rows.length) throw bad('Election and candidate rows are required.');
  const [er]=await pool.query(`SELECT id FROM elections WHERE id=? AND institution_id=? LIMIT 1`,[electionId,req.admin.institution_id]); if(!er.length) throw bad('Election not found.',404);
  const conn=await pool.getConnection(); const report={total:rows.length,imported:0,errors:[]}; try{await conn.beginTransaction(); for(const row of rows){try{if(!row.full_name||!row.position) throw new Error('Name and position are required.'); const [p]=await conn.query(`SELECT id FROM positions WHERE election_id=? AND name=? LIMIT 1`,[electionId,cleanText(row.position)]); if(!p.length) throw new Error(`Position not found: ${row.position}`); const cid=cleanText(row.candidate_id)||`C-${randomToken(3).toUpperCase()}`; await conn.query(`INSERT INTO candidates(institution_id,election_id,position_id,candidate_id,full_name,department,course,year,short_bio,profile_photo,approval_status,eligibility_status) VALUES(?,?,?,?,?,?,?,?,?,?, 'Approved','Eligible')`,[req.admin.institution_id,electionId,p[0].id,cid,cleanText(row.full_name),cleanText(row.department)||null,cleanText(row.department)||null,cleanText(row.year)||null,cleanText(row.bio)||null,cleanText(row.photo)||null]); report.imported++;}catch(e){report.errors.push({row,error:e.message});}}await conn.commit();}catch(e){await conn.rollback();throw e;}finally{conn.release();} await audit(req,'CANDIDATES_IMPORTED','IMPORT',null,report);res.json({message:'Candidate import completed.',report});
}));

// Voters and import
app.get('/api/admin/voters', requireAdmin, asyncRoute(async (req, res) => {
  const [rows] = await pool.query(`SELECT v.*,i.name AS institution_name FROM voters v LEFT JOIN institutions i ON i.id=v.institution_id WHERE v.institution_id=? ORDER BY v.full_name`, [req.admin.institution_id]);
  res.json({ voters: rows.map(publicVoter) });
}));

app.post('/api/admin/voters', requireAdmin, moduleGuard('Voters', 'MANAGE'), asyncRoute(async (req, res) => {
  const v = req.body || {};
  if (!v.fullName || !v.department || !(v.voterId || v.rollNumber)) throw bad('Full name, department/course and a voter identifier are required.');
  const p = v.initialPassword || crypto.randomBytes(6).toString('base64url').slice(0,10) + '!A1';
  const pErr = passwordError(p); if (pErr) throw bad(`Generated password failed validation: ${pErr}`);
  const studentStatus = normalizeStudentStatus(v.studentStatus);
  const eligibility = v.eligibilityStatus || eligibilityFromStudentStatus(studentStatus, v.suspensionEnd);
  const loginType = v.loginIdentifierType || (v.voterId ? 'Voter ID' : 'Roll Number');
  const [r] = await pool.query(
    `INSERT INTO voters(institution_id,full_name,voter_id,roll_number,department,year,email,mobile,password_hash,password_change_required,status,student_status,eligibility_status,suspension_reason,suspension_start,suspension_end,login_identifier_type)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [req.admin.institution_id, cleanText(v.fullName), cleanText(v.voterId) || null, cleanText(v.rollNumber) || null, cleanText(v.department), cleanText(v.year) || null, cleanText(v.email) || null, cleanText(v.mobile) || null, await hashPassword(p), 1, eligibility === 'Eligible' ? 'Eligible' : studentStatus === 'Suspended' ? 'Suspended' : 'Not Eligible', studentStatus, eligibility, cleanText(v.suspensionReason) || null, v.suspensionStart || null, v.suspensionEnd || null, loginType]
  );
  await audit(req, 'VOTER_CREATED', 'VOTER', r.insertId);
  res.status(201).json({ voterId: r.insertId, temporaryPassword: p, message: 'Voter created. Require password change on first login.' });
}));

app.patch('/api/admin/voters/:id', requireAdmin, moduleGuard('Voters', 'MANAGE'), asyncRoute(async (req, res) => {
  const allowed = ['full_name','voter_id','roll_number','department','year','email','mobile','status','student_status','eligibility_status','suspension_reason','suspension_start','suspension_end','login_identifier_type'];
  const updates = {}; for (const f of allowed) if (req.body[f] !== undefined) updates[f] = req.body[f];
  if (req.body.student_status) updates.eligibility_status = req.body.eligibility_status || eligibilityFromStudentStatus(req.body.student_status, req.body.suspension_end);
  if (!Object.keys(updates).length) throw bad('No voter changes supplied.');
  const sql = Object.keys(updates).map(k => `\`${k}\`=?`).join(',');
  await pool.query(`UPDATE voters SET ${sql},updated_at=NOW() WHERE id=? AND institution_id=?`, [...Object.values(updates), req.params.id, req.admin.institution_id]);
  await audit(req, 'VOTER_UPDATED', 'VOTER', req.params.id, updates);
  res.json({ message: 'Voter updated.' });
}));
app.post('/api/admin/voters/:id/reset-password', requireAdmin, moduleGuard('Voters', 'MANAGE'), asyncRoute(async (req, res) => {
  const p = req.body.password || crypto.randomBytes(6).toString('base64url').slice(0,10) + '!A1';
  const pErr = passwordError(p); if (pErr) throw bad(pErr);
  await pool.query(`UPDATE voters SET password_hash=?,password_change_required=1,updated_at=NOW() WHERE id=? AND institution_id=?`, [await hashPassword(p), req.params.id, req.admin.institution_id]);
  await audit(req, 'VOTER_PASSWORD_RESET', 'VOTER', req.params.id);
  res.json({ temporaryPassword: p, message: 'Password reset. Voter must change it on first login.' });
}));
app.get('/api/admin/voters/:id', requireAdmin, asyncRoute(async (req, res) => {
  const [rows] = await pool.query(`SELECT v.*,i.name AS institution_name FROM voters v LEFT JOIN institutions i ON i.id=v.institution_id WHERE v.id=? AND v.institution_id=? LIMIT 1`, [req.params.id, req.admin.institution_id]);
  if (!rows[0]) throw bad('Voter not found.', 404);
  const voter = publicVoter(rows[0]);
  res.json({ voter });
}));
app.patch('/api/admin/voters/:id/eligibility', requireAdmin, moduleGuard('Eligibility', 'MANAGE'), asyncRoute(async (req, res) => {
  const status = ['Eligible','Not Eligible','Needs Review'].includes(req.body.status) ? req.body.status : 'Needs Review';
  if (!req.body.reason) throw bad('A reason is required when manually changing eligibility.');
  await pool.query(`UPDATE voters SET eligibility_status=?,status=?,updated_at=NOW() WHERE id=? AND institution_id=?`, [status, status === 'Eligible' ? 'Eligible' : 'Not Eligible', req.params.id, req.admin.institution_id]);
  await audit(req, 'VOTER_ELIGIBILITY_CHANGED', 'VOTER', req.params.id, { status, reason: req.body.reason });
  res.json({ message: 'Eligibility updated.' });
}));

app.post('/api/admin/voters/import/parse', requireAdmin, moduleGuard('Voter Import', 'MANAGE'), importUpload.single('file'), asyncRoute(async (req, res) => {
  if (!req.file) throw bad('Please upload a CSV, XLSX or PDF file.');
  try {
    const raw = await parseImportFile({ path: req.file.path, originalname: req.file.originalname });
    const rows = raw.map(mapColumns);
    const headers = rows.length ? Object.keys(rows[0]) : [];
    const preview = rows.slice(0, 100).map((r, i) => ({ row: i + 2, ...r }));
    res.json({ fileName: req.file.originalname, totalRows: rows.length, detectedColumns: headers, preview, rawRows: rows });
  } finally { fs.rmSync(req.file.path, { force: true }); }
}));

app.post('/api/admin/voters/import/confirm', requireAdmin, moduleGuard('Voter Import', 'MANAGE'), asyncRoute(async (req, res) => {
  const rows = Array.isArray(req.body.rows) ? req.body.rows : [];
  const loginIdentifierType = req.body.loginIdentifierType || 'Roll Number';
  const passwordMode = req.body.passwordMode || 'generated';
  const sharedPassword = req.body.sharedPassword || '';
  if (!rows.length) throw bad('No rows were supplied.');
  if (passwordMode === 'shared') { const e = passwordError(sharedPassword); if (e) throw bad(e); }
  const conn = await pool.getConnection();
  const report = { total: rows.length, imported: 0, duplicates: 0, missing: 0, suspended: 0, notEligible: 0, errors: [] };
  try {
    await conn.beginTransaction();
    for (const row of rows) {
      try {
        if (!row.full_name || !row.department || !(row.voter_id || row.roll_number || row.full_name)) { report.missing++; continue; }
        const [dup] = await conn.query(`SELECT id FROM voters WHERE institution_id=? AND ((voter_id IS NOT NULL AND voter_id<>'') AND voter_id=?) OR ((roll_number IS NOT NULL AND roll_number<>'') AND roll_number=?) LIMIT 1`, [req.admin.institution_id, row.voter_id || '', row.roll_number || '']);
        if (dup.length) { report.duplicates++; continue; }
        const studentStatus = normalizeStudentStatus(row.student_status);
        const eligibility = eligibilityFromStudentStatus(studentStatus, row.suspension_end);
        if (studentStatus === 'Suspended') report.suspended++;
        if (eligibility !== 'Eligible') report.notEligible++;
        const initialPassword = passwordMode === 'shared' ? sharedPassword : crypto.randomBytes(7).toString('base64url').slice(0,11) + '!Aa1';
        await conn.query(
          `INSERT INTO voters(institution_id,full_name,voter_id,roll_number,department,year,email,mobile,password_hash,password_change_required,status,student_status,eligibility_status,suspension_reason,suspension_start,suspension_end,login_identifier_type)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [req.admin.institution_id, cleanText(row.full_name), cleanText(row.voter_id) || null, cleanText(row.roll_number) || null, cleanText(row.department), cleanText(row.year) || null, cleanText(row.email) || null, cleanText(row.mobile) || null, await hashPassword(initialPassword), 1, eligibility === 'Eligible' ? 'Eligible' : studentStatus === 'Suspended' ? 'Suspended' : 'Not Eligible', studentStatus, eligibility, cleanText(row.suspension_reason) || null, row.suspension_start || null, row.suspension_end || null, loginIdentifierType]
        );
        report.imported++;
      } catch (e) { report.errors.push({ row, error: e.message }); }
    }
    await conn.commit();
  } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
  await audit(req, 'VOTERS_IMPORTED', 'IMPORT', null, report);
  res.json({ message: 'Voter import completed.', report, credentialsAvailable: passwordMode === 'generated' });
}));

// Staff accounts and permissions
const DEFAULT_MODULES = ['Dashboard','Elections','Events','Positions','Candidates','Voters','Voter Import','Eligibility','Results','Reports','Downloads','Notifications','Support','Audit Logs','Settings','Profile'];
app.get('/api/admin/staff', requireAdmin, requirePrimary, asyncRoute(async (req, res) => {
  const [staff] = await pool.query(`SELECT id,full_name,username,email,phone,status,created_at,last_login FROM staff_accounts WHERE institution_id=? ORDER BY created_at DESC`, [req.admin.institution_id]);
  const enriched = [];
  for (const s of staff) {
    const [perms] = await pool.query(`SELECT module_name,permission_level FROM staff_permissions WHERE staff_id=? ORDER BY module_name`, [s.id]);
    enriched.push({ ...s, permissions: perms });
  }
  res.json({ staff: enriched, modules: DEFAULT_MODULES });
}));
app.post('/api/admin/staff', requireAdmin, requirePrimary, asyncRoute(async (req, res) => {
  const { fullName, username, email, phone, passwordMode='admin', password, permissions={} } = req.body || {};
  if (!fullName || !username || !email) throw bad('Full name, username and email are required.');
  const initial = passwordMode === 'generated' ? crypto.randomBytes(7).toString('base64url').slice(0,11) + '!Aa1' : password;
  const pErr = passwordError(initial); if (pErr) throw bad(pErr);
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [r] = await conn.query(`INSERT INTO staff_accounts(institution_id,full_name,username,email,phone,password_hash,password_change_required,status,created_by) VALUES(?,?,?,?,?,?,1,'Active',?)`, [req.admin.institution_id, cleanText(fullName), cleanText(username), cleanText(email), cleanText(phone) || null, await hashPassword(initial), req.admin.id]);
    for (const moduleName of DEFAULT_MODULES) {
      const level = ['NONE','VIEW','MANAGE'].includes(permissions[moduleName]) ? permissions[moduleName] : 'NONE';
      await conn.query(`INSERT INTO staff_permissions(staff_id,module_name,permission_level) VALUES(?,?,?)`, [r.insertId, moduleName, level]);
    }
    await conn.commit();
    await audit(req, 'STAFF_CREATED', 'STAFF', r.insertId, { permissions });
    res.status(201).json({ message: 'Staff account created.', staffId: r.insertId, temporaryPassword: initial, passwordMode });
  } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
}));
app.patch('/api/admin/staff/:id', requireAdmin, requirePrimary, asyncRoute(async(req,res)=>{
  const allowed=['full_name','username','email','phone']; const updates={}; for(const f of allowed) if(req.body[f]!==undefined) updates[f]=cleanText(req.body[f]);
  if(!Object.keys(updates).length) throw bad('No staff changes supplied.');
  const sql=Object.keys(updates).map(k=>`\`${k}\`=?`).join(',');
  await pool.query(`UPDATE staff_accounts SET ${sql},updated_at=NOW() WHERE id=? AND institution_id=?`,[...Object.values(updates),req.params.id,req.admin.institution_id]);
  await audit(req,'STAFF_UPDATED','STAFF',req.params.id,updates); res.json({message:'Staff account updated.'});
}));
app.delete('/api/admin/staff/:id', requireAdmin, requirePrimary, asyncRoute(async(req,res)=>{
  await pool.query(`DELETE FROM staff_permissions WHERE staff_id=?`,[req.params.id]); await pool.query(`DELETE FROM staff_sessions WHERE staff_id=?`,[req.params.id]);
  await pool.query(`DELETE FROM staff_accounts WHERE id=? AND institution_id=?`,[req.params.id,req.admin.institution_id]); await audit(req,'STAFF_DELETED','STAFF',req.params.id); res.json({message:'Staff account removed.'});
}));

app.patch('/api/admin/staff/:id/permissions', requireAdmin, requirePrimary, asyncRoute(async (req, res) => {
  const permissions = req.body.permissions || {};
  for (const moduleName of DEFAULT_MODULES) {
    const level = ['NONE','VIEW','MANAGE'].includes(permissions[moduleName]) ? permissions[moduleName] : 'NONE';
    await pool.query(`INSERT INTO staff_permissions(staff_id,module_name,permission_level) VALUES(?,?,?) ON DUPLICATE KEY UPDATE permission_level=VALUES(permission_level)`, [req.params.id, moduleName, level]);
  }
  await audit(req, 'STAFF_PERMISSIONS_UPDATED', 'STAFF', req.params.id, permissions);
  res.json({ message: 'Permissions updated.' });
}));
app.patch('/api/admin/staff/:id/status', requireAdmin, requirePrimary, asyncRoute(async (req, res) => {
  const status = req.body.status === 'Active' ? 'Active' : 'Disabled';
  await pool.query(`UPDATE staff_accounts SET status=?,updated_at=NOW() WHERE id=? AND institution_id=?`, [status, req.params.id, req.admin.institution_id]);
  const [sessions] = await pool.query(`SELECT session_id FROM staff_sessions WHERE staff_id=?`, [req.params.id]);
  if (status === 'Disabled') {
    for (const s of sessions) {
      try { req.sessionStore.destroy(s.session_id, () => {}); } catch (_) {}
    }
    await pool.query(`DELETE FROM staff_sessions WHERE staff_id=?`, [req.params.id]);
  }
  await audit(req, status === 'Disabled' ? 'STAFF_DISABLED' : 'STAFF_ENABLED', 'STAFF', req.params.id);
  res.json({ message: `Staff account ${status.toLowerCase()}.` });
}));
app.post('/api/admin/staff/:id/reset-password', requireAdmin, requirePrimary, asyncRoute(async (req, res) => {
  const p = req.body.password || crypto.randomBytes(7).toString('base64url').slice(0,11) + '!Aa1'; const e = passwordError(p); if (e) throw bad(e);
  await pool.query(`UPDATE staff_accounts SET password_hash=?,password_change_required=1,updated_at=NOW() WHERE id=? AND institution_id=?`, [await hashPassword(p), req.params.id, req.admin.institution_id]);
  res.json({ temporaryPassword: p });
}));

// Results / exports
app.get('/api/admin/results', requireAdmin, moduleGuard('Results', 'VIEW'), asyncRoute(async (req, res) => {
  const [elections] = await pool.query(`SELECT id,name,type,status,result_published,start_time,end_time FROM elections WHERE institution_id=? ORDER BY end_time DESC,start_time DESC`, [req.admin.institution_id]);
  const resultRows = [];
  for (const election of elections) {
    if (election.type === 'Event Poll') {
      const [rows] = await pool.query(`SELECT q.id question_id,q.question_text,o.option_text,COUNT(pv.id) votes FROM poll_questions q JOIN poll_options o ON o.question_id=q.id LEFT JOIN poll_votes pv ON pv.option_id=o.id WHERE q.election_id=? GROUP BY q.id,o.id ORDER BY q.display_order,o.display_order`, [election.id]);
      resultRows.push({ election, poll: rows });
    } else {
      const [rows] = await pool.query(`SELECT p.id position_id,p.name position_name,c.id candidate_id,c.full_name candidate_name,COUNT(vs.id) votes FROM positions p JOIN candidates c ON c.position_id=p.id LEFT JOIN vote_selections vs ON vs.candidate_id=c.id WHERE p.election_id=? GROUP BY p.id,c.id ORDER BY p.display_order,votes DESC,c.full_name`, [election.id]);
      resultRows.push({ election, candidates: rows });
    }
  }
  res.json({ results: resultRows });
}));

function sendPdf(res, title, rows) {
  const doc = new PDFDocument({ margin: 36 });
  const safe = title.toLowerCase().replace(/[^a-z0-9]+/g,'-');
  res.setHeader('Content-Type','application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="votexa-${safe}.pdf"`);
  doc.pipe(res); doc.fontSize(18).fillColor('#0B1736').text(`VOTEXA — ${title}`); doc.moveDown(0.5);
  const columns = rows.length ? Object.keys(rows[0]) : [];
  rows.slice(0,250).forEach((row,i)=>{
    if (doc.y > 720) doc.addPage();
    const line = `${i+1}. ${columns.map(k=>`${k}: ${String(row[k] ?? '').replace(/\s+/g,' ').slice(0,120)}`).join(' | ')}`;
    doc.fontSize(8).fillColor('#172033').text(line, { width: 530 }); doc.moveDown(0.25);
  });
  doc.end();
}

function rowsToCsv(rows){ const headers=rows.length?Object.keys(rows[0]):[]; return '\uFEFF'+[headers.join(','),...rows.map(r=>headers.map(h=>`"${String(r[h]??'').replace(/"/g,'""')}"`).join(','))].join('\r\n'); }

app.post('/api/admin/export', requireAdmin, moduleGuard('Downloads', 'VIEW'), asyncRoute(async (req, res) => {
  const { dataset='voters', format='csv', columns=[], electionId=null } = req.body || {};
  const inst=req.admin.institution_id; let rows=[]; let title='VOTEXA Export';
  if(dataset==='voters'){
    let sql=`SELECT voter_id,roll_number,full_name,department,year,student_status,eligibility_status,email,mobile,suspension_reason,suspension_start,suspension_end,status FROM voters WHERE institution_id=?`;
    const params=[inst]; if(electionId){sql=`SELECT v.voter_id,v.roll_number,v.full_name,v.department,v.year,v.student_status,v.eligibility_status,ev.eligibility_status AS election_eligibility,ev.reason AS election_reason,v.email,v.mobile,v.suspension_reason,v.suspension_start,v.suspension_end,v.status FROM voters v LEFT JOIN eligible_voters ev ON ev.voter_id=v.id AND ev.election_id=? WHERE v.institution_id=?`;params.unshift(Number(electionId),);}
    const [data]=await pool.query(sql,params); rows=data; title='Voter Data';
  } else if(dataset==='elections'){
    const [data]=await pool.query(`SELECT name,type,status,academic_year,start_time,end_time,result_published,access_token FROM elections WHERE institution_id=? ${electionId?'AND id=?':''} ORDER BY start_time DESC`,electionId?[inst,Number(electionId)]:[inst]); rows=data; title='Election Data';
  } else if(dataset==='candidates'){
    const [data]=await pool.query(`SELECT e.name AS election,p.name AS position,c.candidate_id,c.full_name,c.department,c.year,c.short_bio,c.approval_status,c.eligibility_status FROM candidates c JOIN elections e ON e.id=c.election_id JOIN positions p ON p.id=c.position_id WHERE e.institution_id=? ${electionId?'AND e.id=?':''} ORDER BY e.name,p.display_order,c.full_name`,electionId?[inst,Number(electionId)]:[inst]); rows=data; title='Candidate Data';
  } else if(dataset==='positions'){
    const [data]=await pool.query(`SELECT e.name AS election,p.name AS position,p.selection_rule,p.selection_limit,p.required,p.display_order FROM positions p JOIN elections e ON e.id=p.election_id WHERE e.institution_id=? ${electionId?'AND e.id=?':''} ORDER BY e.name,p.display_order`,electionId?[inst,Number(electionId)]:[inst]); rows=data; title='Position Data';
  } else if(dataset==='polls'){
    const [data]=await pool.query(`SELECT e.name AS event,q.question_text,o.option_text,q.required,o.display_order FROM poll_questions q JOIN elections e ON e.id=q.election_id LEFT JOIN poll_options o ON o.question_id=q.id WHERE e.institution_id=? ${electionId?'AND e.id=?':''} ORDER BY e.name,q.display_order,o.display_order`,electionId?[inst,Number(electionId)]:[inst]); rows=data; title='Event Poll Data';
  } else if(dataset==='eligibility'){
    const [data]=await pool.query(`SELECT e.name AS election,v.voter_id,v.roll_number,v.full_name,v.department,v.year,v.student_status,ev.eligibility_status,ev.reason FROM eligible_voters ev JOIN elections e ON e.id=ev.election_id JOIN voters v ON v.id=ev.voter_id WHERE e.institution_id=? ${electionId?'AND e.id=?':''} ORDER BY e.name,v.full_name`,electionId?[inst,Number(electionId)]:[inst]); rows=data; title='Eligibility Data';
  } else if(dataset==='voting-activity'){
    const [data]=await pool.query(`SELECT e.name AS election,DATE(v.created_at) AS vote_date,HOUR(v.created_at) AS vote_hour,COUNT(*) AS votes FROM votes v JOIN elections e ON e.id=v.election_id WHERE e.institution_id=? ${electionId?'AND e.id=?':''} GROUP BY e.id,DATE(v.created_at),HOUR(v.created_at) ORDER BY vote_date DESC,vote_hour DESC`,electionId?[inst,Number(electionId)]:[inst]); rows=data; title='Voting Activity';
  } else if(dataset==='results'){
    const [data]=await pool.query(`SELECT e.name election,p.name position,c.full_name candidate,COUNT(vs.id) votes FROM vote_selections vs JOIN candidates c ON c.id=vs.candidate_id JOIN positions p ON p.id=c.position_id JOIN elections e ON e.id=vs.election_id WHERE e.institution_id=? ${electionId?'AND e.id=?':''} GROUP BY e.id,p.id,c.id ORDER BY e.name,p.display_order,votes DESC`,electionId?[inst,Number(electionId)]:[inst]); rows=data; title='Results';
  } else if(dataset==='audit'){
    const [data]=await pool.query(`SELECT actor_type,actor_id,action,entity_type,entity_id,details,created_at FROM audit_logs WHERE actor_id IN (SELECT id FROM admins WHERE institution_id=? UNION SELECT id FROM staff_accounts WHERE institution_id=?) ORDER BY created_at DESC LIMIT 2000`,[inst,inst]); rows=data; title='Audit Logs';
  } else if(dataset==='complete'){
    const [e]=await pool.query(`SELECT id,name,type,status,academic_year,start_time,end_time,result_published FROM elections WHERE institution_id=? ORDER BY start_time DESC`,[inst]); rows=e; title='Complete Election Index';
  } else throw bad('Unknown export dataset.');
  if(Array.isArray(columns)&&columns.length) rows=rows.map(r=>Object.fromEntries(columns.filter(c=>Object.prototype.hasOwnProperty.call(r,c)).map(c=>[c,r[c]])));
  if(format==='json'){res.setHeader('Content-Type','application/json');res.setHeader('Content-Disposition',`attachment; filename="votexa-${dataset}.json"`);return res.send(JSON.stringify(rows,null,2));}
  if(format==='xlsx'){const wb=XLSX.utils.book_new();const ws=XLSX.utils.json_to_sheet(rows);XLSX.utils.book_append_sheet(wb,ws,'VOTEXA');const buf=XLSX.write(wb,{type:'buffer',bookType:'xlsx'});res.setHeader('Content-Type','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');res.setHeader('Content-Disposition',`attachment; filename="votexa-${dataset}.xlsx"`);return res.send(buf);}
  if(format==='pdf') return sendPdf(res,title,rows);
  res.setHeader('Content-Type','text/csv; charset=utf-8');res.setHeader('Content-Disposition',`attachment; filename="votexa-${dataset}.csv"`);res.send(rowsToCsv(rows));
}));

// Notifications
app.get('/api/notifications', asyncRoute(async (req, res) => {
  if (!req.session.user) return res.status(401).json({ error: 'Login required.' });
  const userType = req.session.user.type === 'voter' ? 'VOTER' : req.session.user.accountType === 'STAFF' ? 'STAFF' : 'PRIMARY_ADMIN';
  const [rows] = await pool.query(`SELECT * FROM notifications WHERE (user_type=? AND user_id=?) OR (user_type='GLOBAL' AND institution_id=?) ORDER BY created_at DESC LIMIT 100`, [userType, req.session.user.id, req.session.user.institutionId || req.session.user.institution_id]);
  res.json({ notifications: rows });
}));
app.post('/api/notifications/:id/read', asyncRoute(async (req,res)=>{ if(!req.session.user) return res.status(401).json({error:'Login required.'}); const type=req.session.user.type==='voter'?'VOTER':req.session.user.accountType==='STAFF'?'STAFF':'PRIMARY_ADMIN'; const inst=req.session.user.institutionId||null; await pool.query(`UPDATE notifications SET read_at=NOW() WHERE id=? AND user_type=? AND user_id=? AND (institution_id=? OR institution_id IS NULL)`, [req.params.id,type,req.session.user.id,inst]); res.json({message:'Marked as read.'}); }));
app.post('/api/notifications/read-all', asyncRoute(async (req,res)=>{ if(!req.session.user) return res.status(401).json({error:'Login required.'}); const type=req.session.user.type==='voter'?'VOTER':req.session.user.accountType==='STAFF'?'STAFF':'PRIMARY_ADMIN'; const inst=req.session.user.institutionId||null; await pool.query(`UPDATE notifications SET read_at=NOW() WHERE user_type=? AND user_id=? AND read_at IS NULL AND (institution_id=? OR institution_id IS NULL)`,[type,req.session.user.id,inst]); res.json({message:'All notifications marked as read.'}); }));
app.post('/api/admin/notifications', requireAdmin, moduleGuard('Notifications', 'MANAGE'), asyncRoute(async (req,res)=>{
  const { title,message,audience='all',channels=['in-app'],scheduledFor=null,electionId=null }=req.body||{};
  if(!title||!message) throw bad('Title and message are required.');
  const normalizedChannels = Array.isArray(channels) ? channels : String(channels).split(',').map(x=>x.trim()).filter(Boolean);
  let voterIds=[];
  if(audience==='all') { const [v]=await pool.query(`SELECT id FROM voters WHERE institution_id=? AND eligibility_status='Eligible' AND status='Eligible'`,[req.admin.institution_id]); voterIds=v.map(x=>x.id); }
  else if(audience==='election' && electionId) { const [v]=await pool.query(`SELECT ev.voter_id FROM eligible_voters ev JOIN elections e ON e.id=ev.election_id WHERE ev.election_id=? AND e.institution_id=? AND ev.eligibility_status='Eligible'`,[electionId,req.admin.institution_id]); voterIds=v.map(x=>x.voter_id); }
  else if(audience==='selected') voterIds=(req.body.voterIds||[]).map(Number);
  else if(audience==='department') { const [v]=await pool.query(`SELECT id FROM voters WHERE institution_id=? AND department=? AND status='Eligible'`,[req.admin.institution_id,req.body.department]); voterIds=v.map(x=>x.id); }
  if(!voterIds.length) throw bad('No recipients matched this audience.');
  const campaignId = await createCampaignAndNotify({ req, title, message, audience, channels: normalizedChannels, scheduledFor, electionId, voterIds });
  await audit(req,'NOTIFICATION_SENT','NOTIFICATION_CAMPAIGN',campaignId,{recipientCount:voterIds.length,channels:normalizedChannels,scheduledFor});
  res.status(201).json({message:scheduledFor?'Notification scheduled.':'Notification created.',recipients:voterIds.length,campaignId});
}));
app.get('/api/admin/notifications/campaigns', requireAdmin, moduleGuard('Notifications','VIEW'), asyncRoute(async(req,res)=>{
  const [rows]=await pool.query(`SELECT c.id,c.title,c.message,c.audience,c.channels,c.scheduled_for,c.created_at,COUNT(n.id) recipients,SUM(n.delivery_status='Delivered') delivered,SUM(n.read_at IS NOT NULL) read_count,SUM(n.delivery_status='Failed') failed FROM notification_campaigns c LEFT JOIN notifications n ON n.campaign_id=c.id WHERE c.institution_id=? GROUP BY c.id ORDER BY c.created_at DESC LIMIT 100`,[req.admin.institution_id]);
  res.json({campaigns:rows});
}));
app.post('/api/push/subscribe', asyncRoute(async(req,res)=>{
  if(!req.session.user) return res.status(401).json({error:'Login required.'});
  const sub=req.body?.subscription; if(!sub?.endpoint) throw bad('Push subscription is required.');
  const type=req.session.user.type==='voter'?'VOTER':req.session.user.accountType==='STAFF'?'STAFF':'PRIMARY_ADMIN';
  const inst=req.session.user.institutionId||null;
  await pool.query(`INSERT INTO push_subscriptions(institution_id,user_type,user_id,endpoint,p256dh,auth_key) VALUES(?,?,?,?,?,?) ON DUPLICATE KEY UPDATE user_type=VALUES(user_type),user_id=VALUES(user_id),institution_id=VALUES(institution_id),p256dh=VALUES(p256dh),auth_key=VALUES(auth_key),updated_at=NOW()`,[inst,type,req.session.user.id,sub.endpoint,sub.keys?.p256dh||null,sub.keys?.auth||null]);
  res.json({message:'Push notifications enabled.'});
}));

// Support
app.get('/api/support', asyncRoute(async(req,res)=>{
  if(!req.session.user) return res.status(401).json({error:'Login required.'});
  if(req.session.user.type==='voter') {
    const [tickets]=await pool.query(`SELECT * FROM support_tickets WHERE voter_id=? ORDER BY created_at DESC`,[req.session.user.id]); return res.json({tickets});
  }
  const admin=await getAdmin(req); const condition=admin.account_type==='PRIMARY'?'institution_id=?':'institution_id=? AND assigned_staff_id=?'; const params=admin.account_type==='PRIMARY'?[admin.institution_id]:[admin.institution_id,admin.id]; const [tickets]=await pool.query(`SELECT * FROM support_tickets WHERE ${condition} ORDER BY FIELD(status,'Open','In Progress','Waiting for Voter','Resolved','Closed'),created_at DESC`,params); res.json({tickets});
}));
app.post('/api/support',requireVoter,asyncRoute(async(req,res)=>{ const {issueType,electionId,message}=req.body||{}; if(!issueType||!message) throw bad('Issue type and message are required.'); const voter=await getVoter(req); const [r]=await pool.query(`INSERT INTO support_tickets(institution_id,voter_id,election_id,issue_type,message,status) VALUES(?,?,?,?,?,'Open')`,[voter.institution_id,voter.id,electionId||null,issueType,cleanText(message)]); res.status(201).json({ticketId:r.insertId,message:'Support request submitted.'}); }));
app.patch('/api/support/:id',requireAdmin,moduleGuard('Support','MANAGE'),asyncRoute(async(req,res)=>{
  const {status,assignedStaffId}=req.body||{}; const fields=[]; const vals=[];
  const allowedStatus=['Open','In Progress','Waiting for Voter','Resolved','Closed'];
  if(status && !allowedStatus.includes(status)) throw bad('Invalid support status.');
  const [tickets]=await pool.query(`SELECT * FROM support_tickets WHERE id=? AND institution_id=? LIMIT 1`,[req.params.id,req.admin.institution_id]); const ticket=tickets[0];
  if(!ticket) throw bad('Support request not found.',404);
  if(status){fields.push('status=?');vals.push(status);}
  if(assignedStaffId!==undefined){
    let sid=assignedStaffId?Number(assignedStaffId):null;
    if(sid){ const [staff]=await pool.query(`SELECT id FROM staff_accounts WHERE id=? AND institution_id=? AND status='Active' LIMIT 1`,[sid,req.admin.institution_id]); if(!staff.length) throw bad('Assigned staff account is not active or does not belong to this college.'); }
    if(!isPrimary(req) && sid && sid!==req.admin.id) throw bad('Only the Primary Admin can reassign support issues.',403);
    fields.push('assigned_staff_id=?'); vals.push(sid);
  }
  if(!fields.length) throw bad('No support changes supplied.');
  vals.push(req.params.id,req.admin.institution_id); await pool.query(`UPDATE support_tickets SET ${fields.join(',')},updated_at=NOW() WHERE id=? AND institution_id=?`,vals);
  if(assignedStaffId){ await createNotification({institutionId:req.admin.institution_id,userType:'STAFF',userId:Number(assignedStaffId),title:'Support Issue Assigned',message:`Support request #${req.params.id} has been assigned to you.`,category:'Support',relatedEntityType:'SUPPORT',relatedEntityId:req.params.id,channels:['in-app','push','email']}); }
  if(status==='Resolved' && req.admin.account_type==='STAFF'){ const [admins]=await pool.query(`SELECT id FROM admins WHERE institution_id=? AND account_type='PRIMARY' AND status='Active' LIMIT 1`,[req.admin.institution_id]); if(admins[0]) await createNotification({institutionId:req.admin.institution_id,userType:'PRIMARY_ADMIN',userId:admins[0].id,title:'Support Issue Resolved',message:`${req.admin.full_name} resolved support request #${req.params.id}.`,category:'Support',relatedEntityType:'SUPPORT',relatedEntityId:req.params.id,channels:['in-app','push','email']}); }
  await audit(req,'SUPPORT_UPDATED','SUPPORT',req.params.id,{status,assignedStaffId}); res.json({message:'Support request updated.'});
}));
app.post('/api/support/:id/reply',requireAdmin,moduleGuard('Support','MANAGE'),asyncRoute(async(req,res)=>{
  if(!req.body.message) throw bad('Reply message is required.');
  const [tickets]=await pool.query(`SELECT voter_id,institution_id FROM support_tickets WHERE id=? AND institution_id=? LIMIT 1`,[req.params.id,req.admin.institution_id]); if(!tickets[0]) throw bad('Support request not found.',404);
  await pool.query(`INSERT INTO support_messages(ticket_id,sender_type,sender_id,message) VALUES(?,?,?,?)`,[req.params.id,req.admin.account_type,req.admin.id,cleanText(req.body.message)]);
  await createNotification({institutionId:req.admin.institution_id,userType:'VOTER',userId:tickets[0].voter_id,title:'Support Response',message:cleanText(req.body.message),category:'Support',relatedEntityType:'SUPPORT',relatedEntityId:req.params.id,channels:['in-app','push','email']});
  res.json({message:'Reply sent.'});
}));
app.post('/api/support/:id/internal-note',requireAdmin,moduleGuard('Support','MANAGE'),asyncRoute(async(req,res)=>{ if(!req.body.message) throw bad('Note is required.'); const [t]=await pool.query(`SELECT id FROM support_tickets WHERE id=? AND institution_id=?`,[req.params.id,req.admin.institution_id]); if(!t.length) throw bad('Support request not found.',404); await pool.query(`INSERT INTO support_messages(ticket_id,sender_type,sender_id,message,is_internal) VALUES(?,?,?,?,1)`,[req.params.id,req.admin.account_type,req.admin.id,cleanText(req.body.message)]); await audit(req,'SUPPORT_INTERNAL_NOTE','SUPPORT',req.params.id); res.json({message:'Internal note added.'}); }));

// Audit
app.get('/api/admin/audit',requireAdmin,moduleGuard('Audit Logs','VIEW'),asyncRoute(async(req,res)=>{ const [rows]=await pool.query(`SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT 1000`); res.json({logs:rows}); }));

// Settings / profile
app.get('/api/admin/profile',requireAdmin,moduleGuard('Profile','VIEW'),asyncRoute(async(req,res)=>{ const a=await getAdmin(req); res.json({admin:a}); }));
app.put('/api/admin/profile',requireAdmin,moduleGuard('Profile','MANAGE'),imageUpload.single('profile_photo'),asyncRoute(async(req,res)=>{ const a=await getAdmin(req); const isStaff=a.account_type==='STAFF'; const table=isStaff?'staff_accounts':'admins'; const fields=isStaff?['full_name','email','phone']:['full_name','email','phone']; const updates={}; fields.forEach(f=>{if(req.body[f]!==undefined) updates[f]=cleanText(req.body[f]);}); if(req.file) updates.profile_photo=`/uploads/profiles/${req.file.filename}`; if(Object.keys(updates).length){const sql=Object.keys(updates).map(k=>`\`${k}\`=?`).join(',');await pool.query(`UPDATE ${table} SET ${sql},updated_at=NOW() WHERE id=?`,[...Object.values(updates),a.id]);} res.json({message:'Profile updated.'}); }));
app.put('/api/admin/profile/password',requireAdmin,asyncRoute(async(req,res)=>{ const {currentPassword,newPassword,confirmPassword}=req.body||{}; if(!currentPassword||!newPassword||newPassword!==confirmPassword) throw bad('Password fields are invalid.'); const a=await getAdmin(req); if(!(await bcrypt.compare(currentPassword,a.password_hash))) throw bad('Current password is incorrect.',401); const e=passwordError(newPassword);if(e)throw bad(e); const table=a.account_type==='STAFF'?'staff_accounts':'admins'; await pool.query(`UPDATE ${table} SET password_hash=?,password_change_required=0,updated_at=NOW() WHERE id=?`,[await hashPassword(newPassword),a.id]); res.json({message:'Password updated successfully.'}); }));
app.put('/api/admin/profile/security-pin',requireAdmin,requirePrimary,asyncRoute(async(req,res)=>{ const {currentPassword,currentPin,newPin}=req.body||{}; if(!/^\d{4}$/.test(String(newPin))) throw bad('New PIN must be 4 digits.'); const a=await getAdmin(req); if(!(await bcrypt.compare(currentPassword,a.password_hash)) || !(await bcrypt.compare(String(currentPin),a.security_pin_hash||''))) throw bad('Security verification failed.',401); await pool.query(`UPDATE admins SET security_pin_hash=?,updated_at=NOW() WHERE id=?`,[await hashPassword(String(newPin)),a.id]); res.json({message:'Security PIN updated.'}); }));
app.put('/api/admin/profile/college',requireAdmin,requirePrimary,asyncRoute(async(req,res)=>{ const {currentPassword,currentPin,collegeName}=req.body||{}; if(!collegeName) throw bad('College name is required.'); const a=await getAdmin(req); if(!(await bcrypt.compare(currentPassword,a.password_hash)) || !(await bcrypt.compare(String(currentPin),a.security_pin_hash||''))) throw bad('Security verification failed.',401); await pool.query(`UPDATE institutions SET name=?,updated_at=NOW() WHERE id=?`,[cleanText(collegeName),a.institution_id]); res.json({message:'College name updated successfully.'}); }));
app.post('/api/profile/photo', asyncRoute(async(req,res,next)=>{ next(); }));

app.get('/api/admin/settings',requireAdmin,requirePrimary,asyncRoute(async(req,res)=>{ res.json({settings:{timezone:process.env.APP_TIMEZONE||'Asia/Kolkata',notificationChannels:['in-app','push','email','sms'],passwordPolicy:'8+ chars; uppercase; lowercase; number; special character',backup:'Available through deployment/database tooling'}}); }));
app.get('/api/voter/profile',requireVoter,asyncRoute(async(req,res)=>{const v=await getVoter(req);res.json({voter:publicVoter(v)});}));
app.put('/api/voter/profile',requireVoter,imageUpload.single('profile_photo'),asyncRoute(async(req,res)=>{ const v=await getVoter(req); const updates={}; ['full_name','email','mobile'].forEach(f=>{if(req.body[f]!==undefined)updates[f]=cleanText(req.body[f]);}); if(req.file)updates.profile_photo=`/uploads/profiles/${req.file.filename}`; if(Object.keys(updates).length){const sql=Object.keys(updates).map(k=>`\`${k}\`=?`).join(',');await pool.query(`UPDATE voters SET ${sql},updated_at=NOW() WHERE id=?`,[...Object.values(updates),v.id]);} res.json({message:'Profile updated.'}); }));
app.put('/api/voter/password',requireVoter,asyncRoute(async(req,res)=>{ const {currentPassword,newPassword,confirmPassword}=req.body||{}; const v=await getVoter(req); if(!currentPassword||newPassword!==confirmPassword)throw bad('Password fields are invalid.'); if(!(await bcrypt.compare(currentPassword,v.password_hash)))throw bad('Current password is incorrect.',401); const e=passwordError(newPassword);if(e)throw bad(e); await pool.query(`UPDATE voters SET password_hash=?,password_change_required=0,updated_at=NOW() WHERE id=?`,[await hashPassword(newPassword),v.id]); res.json({message:'Password updated successfully.'}); }));

app.get('/api/voter/results/:id', requireVoter, asyncRoute(async (req,res)=>{
  const voter=await getVoter(req); const election=await getElectionForVoter(voter,req.params.id);
  if(!election) throw bad('Election not found.',404);
  if(!election.result_published) throw bad('Results are not published yet.',403);
  const [candidates]=await pool.query(`SELECT p.name position_name,c.full_name candidate_name,COUNT(vs.id) votes FROM positions p JOIN candidates c ON c.position_id=p.id LEFT JOIN vote_selections vs ON vs.candidate_id=c.id AND vs.election_id=? WHERE p.election_id=? GROUP BY p.id,c.id ORDER BY p.display_order,votes DESC,c.full_name`, [election.id,election.id]);
  const [poll]=await pool.query(`SELECT q.id question_id,q.question_text,o.option_text,COUNT(pv.id) votes FROM poll_questions q JOIN poll_options o ON o.question_id=q.id LEFT JOIN poll_votes pv ON pv.option_id=o.id AND pv.election_id=? WHERE q.election_id=? GROUP BY q.id,o.id ORDER BY q.display_order,o.display_order`, [election.id,election.id]);
  res.json({election,candidates:election.type==='Event Poll'?null:candidates,poll:election.type==='Event Poll'?poll:null});
}));

// ---------------- Voter dashboard / voting ----------------
app.get('/api/voter/dashboard',requireVoter,asyncRoute(async(req,res)=>{
  const voter=await getVoter(req); if(!voter)throw bad('Voter account not found.',404);
  const [elections]=await pool.query(`SELECT e.*,ev.eligibility_status,ev.reason FROM elections e LEFT JOIN eligible_voters ev ON ev.election_id=e.id AND ev.voter_id=? WHERE e.institution_id=? AND e.status IN ('Upcoming','Active','Ended','Paused') ORDER BY e.start_time DESC`,[voter.id,voter.institution_id]);
  const output=elections.map(e=>({ ...e, eligible:e.eligibility_status==='Eligible', reason:e.reason|| (e.eligibility_status==='Not Eligible'?'You are not in the eligible voter list.':null), result_published:Boolean(e.result_published)}));
  res.json({voter:publicVoter(voter),elections:output});
}));
app.get('/api/voter/election/:id',requireVoter,asyncRoute(async(req,res)=>{
  const voter=await getVoter(req); const election=await getElectionForVoter(voter,req.params.id); if(!election)throw bad('Election not found.',404);
  const eligible=await voterElectionEligibility(voter.id,election.id);
  const [positions]=await pool.query(`SELECT p.*,CASE WHEN EXISTS(SELECT 1 FROM votes v WHERE v.election_id=p.election_id AND v.position_id=p.id AND v.voter_id=?) THEN 1 ELSE 0 END voted FROM positions p WHERE p.election_id=? ORDER BY p.display_order,p.id`,[voter.id,election.id]);
  const [questions]=await pool.query(`SELECT q.*,CASE WHEN EXISTS(SELECT 1 FROM poll_votes pv JOIN poll_options po ON po.id=pv.option_id WHERE po.question_id=q.id AND pv.voter_id=?) THEN 1 ELSE 0 END voted FROM poll_questions q WHERE q.election_id=? ORDER BY q.display_order,q.id`,[voter.id,election.id]);
  res.json({election,eligible:eligible?.eligibility_status==='Eligible',reason:eligible?.reason,positions,questions});
}));
app.get('/api/voter/election/:electionId/position/:positionId',requireVoter,asyncRoute(async(req,res)=>{
  const voter=await getVoter(req); const election=await getElectionForVoter(voter,req.params.electionId); await validateCurrentEligibility(voter,election); if(election.status!=='Active')throw bad('This election is not active.',403);
  const [p]=await pool.query(`SELECT * FROM positions WHERE id=? AND election_id=? LIMIT 1`,[req.params.positionId,election.id]); if(!p[0])throw bad('Position not found.',404);
  const [voted]=await pool.query(`SELECT id FROM votes WHERE election_id=? AND position_id=? AND voter_id=? LIMIT 1`,[election.id,p[0].id,voter.id]); if(voted.length)throw bad('You have already voted for this position.',409);
  const [candidates]=await pool.query(`SELECT id,candidate_id,full_name,department,year,short_bio,profile_photo FROM candidates WHERE election_id=? AND position_id=? AND approval_status='Approved' AND eligibility_status='Eligible' ORDER BY full_name`,[election.id,p[0].id]);
  res.json({position:p[0],candidates});
}));
app.get('/api/voter/election/:electionId/question/:questionId',requireVoter,asyncRoute(async(req,res)=>{ const voter=await getVoter(req);const election=await getElectionForVoter(voter,req.params.electionId);await validateCurrentEligibility(voter,election);if(election.status!=='Active')throw bad('This poll is not active.',403);const [q]=await pool.query(`SELECT * FROM poll_questions WHERE id=? AND election_id=? LIMIT 1`,[req.params.questionId,election.id]);if(!q[0])throw bad('Question not found.',404);const [options]=await pool.query(`SELECT * FROM poll_options WHERE question_id=? ORDER BY display_order`,[q[0].id]);res.json({election,question:q[0],options}); }));

app.post('/api/voter/election/:electionId/submit',requireVoter,asyncRoute(async(req,res)=>{
  const voter=await getVoter(req);const election=await getElectionForVoter(voter,req.params.electionId);await validateCurrentEligibility(voter,election);if(election.status!=='Active')throw bad('This election is not active.',403);if(election.end_time&&new Date()>new Date(election.end_time))throw bad('Voting has ended.',403);
  const selections=req.body.selections||{}; const conn=await pool.getConnection();
  try{
    await conn.beginTransaction();
    if(election.type==='Event Poll'){
      for(const [questionId,optionIds] of Object.entries(selections)){
        const ids=Array.isArray(optionIds)?optionIds:[optionIds]; const [qRows]=await conn.query(`SELECT * FROM poll_questions WHERE id=? AND election_id=? LIMIT 1`,[questionId,election.id]);const q=qRows[0];if(!q)throw bad('Invalid poll question.');if(q.required&&!ids.length&&!election.allow_skip)throw bad(`Question "${q.question_text}" is required.`);
        const [[existing]] = await conn.query(`SELECT COUNT(*) c FROM poll_votes pv JOIN poll_options po ON po.id=pv.option_id WHERE pv.voter_id=? AND po.question_id=?`,[voter.id,questionId]);if(existing.c)throw bad('You have already answered this question.',409);
        const max = selectionLimitFor(election.selection_rule); if(max && ids.length>max)throw bad(`Select no more than ${max} option(s).`);
        for(const optionId of ids){const [valid]=await conn.query(`SELECT id FROM poll_options WHERE id=? AND question_id=?`,[optionId,questionId]);if(!valid.length)throw bad('Invalid poll option.');await conn.query(`INSERT INTO poll_votes(election_id,question_id,option_id,voter_id) VALUES(?,?,?,?)`,[election.id,questionId,optionId,voter.id]);}
      }
    } else {
      for(const [positionId,candidateIds] of Object.entries(selections)){
        const ids=Array.isArray(candidateIds)?candidateIds:[candidateIds];const [pRows]=await conn.query(`SELECT * FROM positions WHERE id=? AND election_id=? LIMIT 1`,[positionId,election.id]);const p=pRows[0];if(!p)throw bad('Invalid position.');
        if(p.required&&!ids.length&&!election.allow_skip)throw bad(`Position "${p.name}" is required.`);
        const [[existing]]=await conn.query(`SELECT COUNT(*) c FROM votes WHERE election_id=? AND position_id=? AND voter_id=?`,[election.id,positionId,voter.id]);if(existing.c)throw bad(`You have already voted for ${p.name}.`,409);
        const max=selectionLimitFor(p.selection_rule||election.selection_rule,p.selection_limit);if(max&&ids.length>max)throw bad(`Select no more than ${max} candidate(s).`);if(!ids.length)continue;
        for(let i=0;i<ids.length;i++){const candidateId=Number(ids[i]);const [valid]=await conn.query(`SELECT id FROM candidates WHERE id=? AND election_id=? AND position_id=? AND approval_status='Approved' AND eligibility_status='Eligible' LIMIT 1`,[candidateId,election.id,positionId]);if(!valid.length)throw bad('Invalid candidate.');if(i===0)await conn.query(`INSERT INTO votes(election_id,voter_id,position_id,candidate_id) VALUES(?,?,?,?)`,[election.id,voter.id,positionId,candidateId]);await conn.query(`INSERT INTO vote_selections(election_id,voter_id,position_id,candidate_id) VALUES(?,?,?,?)`,[election.id,voter.id,positionId,candidateId]);}
      }
    }
    await conn.commit();
    await createNotification({institutionId:voter.institution_id,userType:'VOTER',userId:voter.id,title:'Vote Submitted Successfully',message:`Your participation in ${election.name} has been recorded.`,category:'Voting',relatedEntityType:'ELECTION',relatedEntityId:election.id,channels:['in-app','push','email','sms']});
    res.json({message:'Vote submitted successfully.',electionId:election.id});
  }catch(e){await conn.rollback();if(e.code==='ER_DUP_ENTRY')throw bad('You have already voted for this position.',409);throw e;}finally{conn.release();}
}));
function selectionLimitFor(rule, explicit){ if(explicit) return Number(explicit); if(rule==='ONE')return 1;if(rule==='TWO')return 2;if(rule==='THREE')return 3;return null; }
app.get('/api/voter/election/:id/status',requireVoter,asyncRoute(async(req,res)=>{const voter=await getVoter(req);const election=await getElectionForVoter(voter,req.params.id);if(!election)throw bad('Election not found.',404);if(election.type==='Event Poll'){const [q]=await pool.query(`SELECT q.id,q.question_text,CASE WHEN EXISTS(SELECT 1 FROM poll_votes pv JOIN poll_options po ON po.id=pv.option_id WHERE po.question_id=q.id AND pv.voter_id=?) THEN 1 ELSE 0 END voted FROM poll_questions q WHERE q.election_id=? ORDER BY q.display_order`,[voter.id,election.id]);return res.json({election,items:q});}const [p]=await pool.query(`SELECT p.id,p.name,CASE WHEN EXISTS(SELECT 1 FROM votes v WHERE v.position_id=p.id AND v.voter_id=? AND v.election_id=?) THEN 1 ELSE 0 END voted FROM positions p WHERE p.election_id=? ORDER BY p.display_order`,[voter.id,election.id,election.id]);res.json({election,items:p});}));

// Error handler + SPA fallback
app.use((err, _req, res, _next) => {
  console.error(err);
  const status = Number(err.status || 500);
  res.status(status).json({ error: status === 500 ? 'Server error. Check the terminal for details.' : err.message });
});
app.get('*', (_req, res) => res.sendFile(path.join(publicDir, 'index.html')));

bootstrap().then(async () => {
  await syncElectionStatuses();
  setInterval(syncElectionStatuses, 60 * 1000).unref();
  setInterval(dispatchScheduledNotifications, 30 * 1000).unref();
  dispatchScheduledNotifications().catch(() => {});
  app.listen(PORT, () => console.log(`VOTEXA running at http://localhost:${PORT}`));
}).catch(error => {
  console.error('Database bootstrap failed:', error);
  process.exit(1);
});
