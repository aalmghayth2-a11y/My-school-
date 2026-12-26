/* خادم تطبيق مدرستي
   - حساب مشترك بين كل الأجهزة
   - الصلاحيات تُفحص هنا في الخادم
   - يعمل محلياً بملف SQLite، وعلى الإنترنت بقاعدة Supabase (Postgres)
*/
import express from 'express';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { all, one, run, migrate, isPostgres } from './db.js';
import { ROLES, STATUSES, can, isAdmin, scopeClasses, scopeSubjects } from './perm.js';

const here = dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.json({ limit: '2mb' }));

const DEFAULT_CLASSES = ['الصف الأول', 'الصف الثاني', 'الصف الثالث', 'الصف الرابع', 'الصف الخامس', 'الصف السادس'];
const DEFAULT_SUBJECTS = ['اللغة العربية', 'الرياضيات', 'العلوم', 'اللغة الإنجليزية', 'التربية الإسلامية', 'الاجتماعيات'];
const DAY = 30 * 24 * 60 * 60 * 1000;

/* ---------- أدوات ---------- */
const uid = () => crypto.randomBytes(6).toString('hex');
const nowISO = () => new Date().toISOString();

function hashPassword(pass) {
  const salt = crypto.randomBytes(16).toString('hex');
  const key = crypto.scryptSync(String(pass), salt, 32).toString('hex');
  return `scrypt$${salt}$${key}`;
}

function checkPassword(pass, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const key = crypto.scryptSync(String(pass), parts[1], 32);
  const expected = Buffer.from(parts[2], 'hex');
  return key.length === expected.length && crypto.timingSafeEqual(key, expected);
}

const fail = (res, code, msg) => res.status(code).json({ error: msg });
const placeholders = n => Array(n).fill('?').join(',');

/* ---------- الجلسة ---------- */
async function auth(req, res, next) {
  const header = String(req.headers.authorization || '');
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) return fail(res, 401, 'الرجاء تسجيل الدخول.');
  const row = await one(
    `SELECT s.token, s.expires_at, u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?`,
    [token]
  );
  if (!row) return fail(res, 401, 'الجلسة غير صالحة. سجّل الدخول من جديد.');
  if (new Date(row.expires_at).getTime() < Date.now()) {
    await run('DELETE FROM sessions WHERE token = ?', [token]);
    return fail(res, 401, 'انتهت الجلسة. سجّل الدخول من جديد.');
  }
  if (row.status !== 'active') return fail(res, 403, 'هذا الحساب غير مفعّل بعد.');
  req.user = row;
  req.token = token;
  next();
}

async function newSession(user) {
  const token = crypto.randomBytes(24).toString('hex');
  const created = nowISO();
  const expires = new Date(Date.now() + DAY).toISOString();
  await run('INSERT INTO sessions (token, user_id, school_id, created_at, expires_at) VALUES (?,?,?,?,?)',
    [token, user.id, user.school_id, created, expires]);
  return { token, expiresAt: expires };
}

/* ---------- نطاق المستخدم ---------- */
async function loadScope(user) {
  const schoolId = user.school_id;
  const classes = (await all('SELECT name FROM classes WHERE school_id=? ORDER BY sort, name', [schoolId])).map(r => r.name);
  const subjects = (await all('SELECT name FROM subjects WHERE school_id=? ORDER BY sort, name', [schoolId])).map(r => r.name);
  const assigned = (await all('SELECT class_id FROM user_classes WHERE user_id=?', [user.id])).map(r => r.class_id);
  const mine = (await all('SELECT subject_id FROM user_subjects WHERE user_id=?', [user.id])).map(r => r.subject_id);

  const rows = await all('SELECT class_id, subject_id FROM class_subjects WHERE school_id=?', [schoolId]);
  const byClass = {};
  classes.forEach(c => { byClass[c] = []; });
  rows.forEach(r => {
    if (byClass[r.class_id] && subjects.includes(r.subject_id)) byClass[r.class_id].push(r.subject_id);
  });
  classes.forEach(c => {
    byClass[c] = subjects.filter(s => byClass[c].includes(s));
    if (!rows.some(r => r.class_id === c)) byClass[c] = subjects.slice();
  });

  const myClasses = scopeClasses(user, classes, assigned);
  return { schoolId, classes, subjects, classSubjects: byClass, myClasses, mySubjectList: mine };
}

function classSubjectsFor(scope, classId) {
  return scope.classSubjects[classId] || [];
}

function allowedSubjects(user, scope, classId) {
  return scopeSubjects(user, classSubjectsFor(scope, classId), scope.mySubjectList);
}

/* ---------- بناء بيانات الواجهة ---------- */
async function buildSnapshot(user) {
  const scope = await loadScope(user);
  const school = await one('SELECT id, name, principal, year, next_student_number FROM schools WHERE id=?', [scope.schoolId]);
  const cls = scope.myClasses;

  let students = [];
  let attendance = {};
  if (cls.length) {
    const rows = await all(
      `SELECT id, class_id, number, name, gender, guardian, phone FROM students
       WHERE school_id=? AND class_id IN (${placeholders(cls.length)}) ORDER BY CAST(number AS INTEGER), name`,
      [scope.schoolId, ...cls]
    );
    students = rows.map(r => ({
      id: r.id, classId: r.class_id, number: String(r.number), name: r.name,
      gender: r.gender, guardian: r.guardian, phone: r.phone
    }));

    const att = await all(
      `SELECT class_id, date, student_id, status FROM attendance
       WHERE school_id=? AND class_id IN (${placeholders(cls.length)})`,
      [scope.schoolId, ...cls]
    );
    att.forEach(r => {
      const key = r.class_id + '|' + r.date;
      attendance[key] = attendance[key] || {};
      attendance[key][r.student_id] = r.status;
    });
  }

  /* الدرجات: لا تُرسل أبداً لمن لا يملك تبويب الدرجات */
  let grades = {};
  if (can(user, 'grades') && cls.length) {
    const rows = await all(
      `SELECT class_id, term, student_id, subject_id, value FROM grades
       WHERE school_id=? AND class_id IN (${placeholders(cls.length)})`,
      [scope.schoolId, ...cls]
    );
    rows.forEach(r => {
      const allowed = allowedSubjects(user, scope, r.class_id);
      if (!allowed.includes(r.subject_id)) return;
      const key = r.class_id + '|' + r.term;
      grades[key] = grades[key] || {};
      grades[key][r.student_id] = grades[key][r.student_id] || {};
      grades[key][r.student_id][r.subject_id] = r.value;
    });
  }

  /* المستخدمون: للإدارة فقط */
  let users = [];
  if (can(user, 'users')) {
    const rows = await all('SELECT * FROM users WHERE school_id=? ORDER BY created_at', [scope.schoolId]);
    const ucls = await all('SELECT user_id, class_id FROM user_classes WHERE school_id=?', [scope.schoolId]);
    const usub = await all('SELECT user_id, subject_id FROM user_subjects WHERE school_id=?', [scope.schoolId]);
    users = rows.map(u => ({
      id: u.id, name: u.name, email: u.email, phone: u.phone, role: u.role,
      status: u.status, code: u.code, allSubjects: !!u.all_subjects,
      classes: ucls.filter(x => x.user_id === u.id).map(x => x.class_id),
      subjects: usub.filter(x => x.user_id === u.id).map(x => x.subject_id)
    }));
  }

  return {
    school: { id: school.id, name: school.name, principal: school.principal, year: school.year },
    classes: scope.classes,
    subjects: scope.subjects,
    classSubjects: scope.classSubjects,
    nextStudentNumber: Number(school.next_student_number) || 1,
    me: {
      id: user.id, name: user.name, email: user.email, role: user.role,
      allSubjects: !!user.all_subjects,
      classes: isAdmin(user) ? scope.classes.slice() : scope.myClasses.slice(),
      subjects: scope.mySubjectList
    },
    tabs: (ROLES[user.role] || {}).tabs || [],
    students, attendance, grades, users
  };
}

/* ---------- إنشاء مدرسة ---------- */
app.post('/api/schools', async (req, res) => {
  const b = req.body || {};
  const schoolName = String(b.schoolName || '').trim();
  const ownerName = String(b.ownerName || '').trim();
  const email = String(b.email || '').trim().toLowerCase();
  const password = String(b.password || '');

  if (!schoolName) return fail(res, 400, 'اسم المدرسة مطلوب.');
  if (!ownerName) return fail(res, 400, 'اسم مدير النظام مطلوب.');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return fail(res, 400, 'البريد الإلكتروني غير صحيح.');
  if (password.length < 6) return fail(res, 400, 'كلمة المرور 6 أحرف على الأقل.');
  if (await one('SELECT id FROM users WHERE email=?', [email])) return fail(res, 409, 'هذا البريد مستخدم في مدرسة أخرى.');

  const schoolId = uid();
  const createdAt = nowISO();
  await run('INSERT INTO schools (id, name, principal, year, next_student_number, created_at) VALUES (?,?,?,?,?,?)',
    [schoolId, schoolName, String(b.principal || '').trim(), String(b.year || '').trim(), 1, createdAt]);
  await run('UPDATE schools SET next_student_number=1 WHERE id=?', [schoolId]);

  for (let i = 0; i < DEFAULT_CLASSES.length; i++) {
    await run('INSERT INTO classes (school_id, name, sort) VALUES (?,?,?)', [schoolId, DEFAULT_CLASSES[i], i]);
  }
  for (let i = 0; i < DEFAULT_SUBJECTS.length; i++) {
    await run('INSERT INTO subjects (school_id, name, sort) VALUES (?,?,?)', [schoolId, DEFAULT_SUBJECTS[i], i]);
  }
  for (const c of DEFAULT_CLASSES) {
    for (const s of DEFAULT_SUBJECTS) {
      await run('INSERT INTO class_subjects (school_id, class_id, subject_id) VALUES (?,?,?)', [schoolId, c, s]);
    }
  }

  const ownerId = uid();
  await run(
    `INSERT INTO users (id, school_id, name, email, phone, role, pass_hash, status, code, all_subjects, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    [ownerId, schoolId, ownerName, email, '', 'owner', hashPassword(password), 'active', '', 0, createdAt]
  );

  const owner = await one('SELECT * FROM users WHERE id=?', [ownerId]);
  const session = await newSession(owner);
  res.status(201).json({ token: session.token, expiresAt: session.expiresAt, db: await buildSnapshot(owner) });
});

/* ---------- الدخول ---------- */
app.post('/api/login', async (req, res) => {
  const email = String((req.body || {}).email || '').trim().toLowerCase();
  const password = String((req.body || {}).password || '');
  if (!email || !password) return fail(res, 400, 'اكتب البريد وكلمة المرور.');

  const user = await one('SELECT * FROM users WHERE email=?', [email]);
  if (!user) return fail(res, 401, 'البريد أو كلمة المرور غير صحيحة.');
  if (user.status === 'pending') return res.status(403).json({ error: 'هذا الحساب ينتظر رمز التحقق.', pending: true });
  if (!checkPassword(password, user.pass_hash)) return fail(res, 401, 'البريد أو كلمة المرور غير صحيحة.');

  const session = await newSession(user);
  res.json({ token: session.token, expiresAt: session.expiresAt, db: await buildSnapshot(user) });
});

/* ---------- تفعيل حساب جديد برمز المدير ---------- */
app.post('/api/activate', async (req, res) => {
  const email = String((req.body || {}).email || '').trim().toLowerCase();
  const code = String((req.body || {}).code || '').trim();
  const password = String((req.body || {}).password || '');
  const user = await one('SELECT * FROM users WHERE email=?', [email]);
  if (!user) return fail(res, 404, 'لا يوجد حساب بهذا البريد.');
  if (user.status !== 'pending') return fail(res, 400, 'هذا الحساب مفعّل مسبقاً. سجّل الدخول.');
  if (String(user.code) !== code) return fail(res, 400, 'رمز التحقق غير صحيح.');
  if (password.length < 6) return fail(res, 400, 'كلمة المرور 6 أحرف على الأقل.');

  await run('UPDATE users SET pass_hash=?, status=?, code=? WHERE id=?', [hashPassword(password), 'active', '', user.id]);
  const fresh = await one('SELECT * FROM users WHERE id=?', [user.id]);
  const session = await newSession(fresh);
  res.json({ token: session.token, expiresAt: session.expiresAt, db: await buildSnapshot(fresh) });
});

app.post('/api/logout', auth, async (req, res) => {
  await run('DELETE FROM sessions WHERE token=?', [req.token]);
  res.json({ ok: true });
});

app.get('/api/snapshot', auth, async (req, res) => {
  res.json({ db: await buildSnapshot(req.user) });
});

/* ---------- الطلاب ---------- */
app.post('/api/students', auth, async (req, res) => {
  const user = req.user;
  if (!can(user, 'students')) return fail(res, 403, 'لا تملك صلاحية إضافة طلاب.');
  const scope = await loadScope(user);
  const b = req.body || {};
  const name = String(b.name || '').trim();
  const classId = String(b.classId || '').trim();
  if (!name) return fail(res, 400, 'اسم الطالب مطلوب.');
  if (!scope.myClasses.includes(classId)) return fail(res, 403, 'هذا الصف ليس في نطاقك.');

  const school = await one('SELECT next_student_number FROM schools WHERE id=?', [scope.schoolId]);
  const number = String(Number(school.next_student_number) || 1);
  await run('UPDATE schools SET next_student_number=? WHERE id=?', [Number(number) + 1, scope.schoolId]);

  const id = uid();
  await run(
    `INSERT INTO students (id, school_id, class_id, number, name, gender, guardian, phone, created_at)
     VALUES (?,?,?,?,?,?,?,?,?)`,
    [id, scope.schoolId, classId, number, name, String(b.gender || ''), String(b.guardian || ''), String(b.phone || ''), nowISO()]
  );
  res.status(201).json({ student: { id, classId, number, name, gender: b.gender || '', guardian: b.guardian || '', phone: b.phone || '' } });
});

app.patch('/api/students/:id', auth, async (req, res) => {
  const user = req.user;
  if (!can(user, 'students')) return fail(res, 403, 'لا تملك صلاحية تعديل الطلاب.');
  const scope = await loadScope(user);
  const st = await one('SELECT * FROM students WHERE id=? AND school_id=?', [req.params.id, scope.schoolId]);
  if (!st) return fail(res, 404, 'الطالب غير موجود.');
  if (!scope.myClasses.includes(st.class_id)) return fail(res, 403, 'هذا الطالب خارج نطاقك.');

  const b = req.body || {};
  const classId = b.classId ? String(b.classId) : st.class_id;
  if (!scope.myClasses.includes(classId)) return fail(res, 403, 'هذا الصف ليس في نطاقك.');

  await run('UPDATE students SET name=?, class_id=?, gender=?, guardian=?, phone=? WHERE id=?', [
    b.name !== undefined ? String(b.name).trim() : st.name,
    classId,
    b.gender !== undefined ? String(b.gender) : st.gender,
    b.guardian !== undefined ? String(b.guardian) : st.guardian,
    b.phone !== undefined ? String(b.phone) : st.phone,
    st.id
  ]);
  res.json({ ok: true });
});

app.delete('/api/students/:id', auth, async (req, res) => {
  const user = req.user;
  if (!can(user, 'students')) return fail(res, 403, 'لا تملك صلاحية حذف الطلاب.');
  const scope = await loadScope(user);
  const st = await one('SELECT * FROM students WHERE id=? AND school_id=?', [req.params.id, scope.schoolId]);
  if (!st) return fail(res, 404, 'الطالب غير موجود.');
  if (!scope.myClasses.includes(st.class_id)) return fail(res, 403, 'هذا الطالب خارج نطاقك.');

  await run('DELETE FROM students WHERE id=?', [st.id]);
  await run('DELETE FROM attendance WHERE student_id=?', [st.id]);
  await run('DELETE FROM grades WHERE student_id=?', [st.id]);
  res.json({ ok: true });
});

/* ---------- التحضير ---------- */
app.post('/api/attendance', auth, async (req, res) => {
  const user = req.user;
  if (!can(user, 'attendance')) return fail(res, 403, 'لا تملك صلاحية التحضير.');
  const scope = await loadScope(user);
  const b = req.body || {};
  const classId = String(b.classId || '');
  const date = String(b.date || '');
  const rows = Array.isArray(b.rows) ? b.rows : [];
  if (!scope.myClasses.includes(classId)) return fail(res, 403, 'هذا الصف ليس في نطاقك.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return fail(res, 400, 'التاريخ غير صحيح.');

  const students = await all('SELECT id FROM students WHERE school_id=? AND class_id=?', [scope.schoolId, classId]);
  const valid = new Set(students.map(s => s.id));
  const at = nowISO();

  for (const row of rows) {
    const sid = String(row.studentId || '');
    if (!valid.has(sid)) continue;
    if (row.status === null || row.status === undefined || row.status === '') {
      await run('DELETE FROM attendance WHERE class_id=? AND date=? AND student_id=?', [classId, date, sid]);
      continue;
    }
    const status = String(row.status);
    if (!STATUSES.includes(status)) continue;
    await run(
      `INSERT INTO attendance (school_id, class_id, date, student_id, status, updated_at)
       VALUES (?,?,?,?,?,?)
       ON CONFLICT (class_id, date, student_id) DO UPDATE SET status=excluded.status, updated_at=excluded.updated_at`,
      [scope.schoolId, classId, date, sid, status, at]
    );
  }
  res.json({ ok: true, saved: rows.length });
});

/* ---------- الدرجات ---------- */
app.post('/api/grades', auth, async (req, res) => {
  const user = req.user;
  if (!can(user, 'grades')) return fail(res, 403, 'لا تملك صلاحية الدرجات.');
  const scope = await loadScope(user);
  const b = req.body || {};
  const classId = String(b.classId || '');
  const term = String(b.term || '');
  const studentId = String(b.studentId || '');
  const subjectId = String(b.subjectId || '');

  if (!scope.myClasses.includes(classId)) return fail(res, 403, 'هذا الصف ليس في نطاقك.');
  if (!allowedSubjects(user, scope, classId).includes(subjectId)) return fail(res, 403, 'هذه المادة ليست من موادك.');
  const st = await one('SELECT id FROM students WHERE id=? AND class_id=? AND school_id=?', [studentId, classId, scope.schoolId]);
  if (!st) return fail(res, 404, 'الطالب غير موجود في هذا الصف.');
  if (!term) return fail(res, 400, 'الفصل الدراسي مطلوب.');

  const raw = b.value;
  if (raw === null || raw === '' || raw === undefined) {
    await run('DELETE FROM grades WHERE class_id=? AND term=? AND student_id=? AND subject_id=?',
      [classId, term, studentId, subjectId]);
    return res.json({ ok: true, removed: true });
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || value > 100) return fail(res, 400, 'الدرجة من 0 إلى 100.');

  await run(
    `INSERT INTO grades (school_id, class_id, term, student_id, subject_id, value, updated_at)
     VALUES (?,?,?,?,?,?,?)
     ON CONFLICT (class_id, term, student_id, subject_id) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
    [scope.schoolId, classId, term, studentId, subjectId, value, nowISO()]
  );
  res.json({ ok: true });
});

/* ---------- المستخدمون ---------- */
app.post('/api/users', auth, async (req, res) => {
  const user = req.user;
  if (user.role !== 'owner') return fail(res, 403, 'إضافة المستخدمين لمدير النظام فقط.');
  const b = req.body || {};
  const name = String(b.name || '').trim();
  const email = String(b.email || '').trim().toLowerCase();
  const role = String(b.role || '');
  if (!name) return fail(res, 400, 'اسم المستخدم مطلوب.');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return fail(res, 400, 'البريد الإلكتروني غير صحيح.');
  if (!ROLES[role] || role === 'owner') return fail(res, 400, 'الدور غير صحيح.');
  if (await one('SELECT id FROM users WHERE email=?', [email])) return fail(res, 409, 'هذا البريد مستخدم مسبقاً.');

  const scope = await loadScope(user);
  const id = uid();
  const code = String(Math.floor(1000 + Math.random() * 9000));
  const temp = 'ms' + crypto.randomBytes(3).toString('hex');
  const classes = (Array.isArray(b.classes) ? b.classes : []).filter(c => scope.classes.includes(c));
  const subjects = (Array.isArray(b.subjects) ? b.subjects : []).filter(s => scope.subjects.includes(s));

  await run(
    `INSERT INTO users (id, school_id, name, email, phone, role, pass_hash, status, code, all_subjects, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    [id, scope.schoolId, name, email, String(b.phone || ''), role, hashPassword(temp), 'pending', code, b.allSubjects ? 1 : 0, nowISO()]
  );
  for (const c of classes) await run('INSERT INTO user_classes (user_id, school_id, class_id) VALUES (?,?,?)', [id, scope.schoolId, c]);
  for (const s of subjects) await run('INSERT INTO user_subjects (user_id, school_id, subject_id) VALUES (?,?,?)', [id, scope.schoolId, s]);

  res.status(201).json({ id, code, password: temp, classes, subjects, allSubjects: !!b.allSubjects });
});

app.patch('/api/users/:id', auth, async (req, res) => {
  const user = req.user;
  if (user.role !== 'owner') return fail(res, 403, 'تعديل المستخدمين لمدير النظام فقط.');
  const scope = await loadScope(user);
  const target = await one('SELECT * FROM users WHERE id=? AND school_id=?', [req.params.id, scope.schoolId]);
  if (!target) return fail(res, 404, 'المستخدم غير موجود.');
  const b = req.body || {};

  if (b.action === 'newCode') {
    const code = String(Math.floor(1000 + Math.random() * 9000));
    await run('UPDATE users SET code=?, status=? WHERE id=?', [code, 'pending', target.id]);
    return res.json({ code });
  }
  if (b.action === 'activate') {
    if (target.id === user.id) return fail(res, 400, 'لا يمكنك تغيير حسابك أنت.');
    const code = String(Math.floor(1000 + Math.random() * 9000));
    await run('UPDATE users SET code=?, status=? WHERE id=?', [code, 'pending', target.id]);
    return res.json({ code, status: 'pending' });
  }
  if (b.action === 'resetPassword') {
    const temp = 'ms' + crypto.randomBytes(3).toString('hex');
    await run('UPDATE users SET pass_hash=?, status=?, code=? WHERE id=?', [hashPassword(temp), 'active', '', target.id]);
    return res.json({ password: temp });
  }

  if (b.classes !== undefined) {
    await run('DELETE FROM user_classes WHERE user_id=?', [target.id]);
    for (const c of (Array.isArray(b.classes) ? b.classes : []).filter(x => scope.classes.includes(x))) {
      await run('INSERT INTO user_classes (user_id, school_id, class_id) VALUES (?,?,?)', [target.id, scope.schoolId, c]);
    }
  }
  if (b.subjects !== undefined) {
    await run('DELETE FROM user_subjects WHERE user_id=?', [target.id]);
    for (const s of (Array.isArray(b.subjects) ? b.subjects : []).filter(x => scope.subjects.includes(x))) {
      await run('INSERT INTO user_subjects (user_id, school_id, subject_id) VALUES (?,?,?)', [target.id, scope.schoolId, s]);
    }
  }
  if (b.allSubjects !== undefined) {
    await run('UPDATE users SET all_subjects=? WHERE id=?', [b.allSubjects ? 1 : 0, target.id]);
  }
  res.json({ ok: true });
});

app.delete('/api/users/:id', auth, async (req, res) => {
  const user = req.user;
  if (user.role !== 'owner') return fail(res, 403, 'حذف المستخدمين لمدير النظام فقط.');
  if (req.params.id === user.id) return fail(res, 400, 'لا يمكنك حذف حسابك.');
  const scope = await loadScope(user);
  const target = await one('SELECT id FROM users WHERE id=? AND school_id=?', [req.params.id, scope.schoolId]);
  if (!target) return fail(res, 404, 'المستخدم غير موجود.');
  await run('DELETE FROM user_classes WHERE user_id=?', [target.id]);
  await run('DELETE FROM user_subjects WHERE user_id=?', [target.id]);
  await run('DELETE FROM sessions WHERE user_id=?', [target.id]);
  await run('DELETE FROM users WHERE id=?', [target.id]);
  res.json({ ok: true });
});

/* ---------- المدرسة والصفوف والمواد ---------- */
app.patch('/api/school', auth, async (req, res) => {
  const user = req.user;
  if (!can(user, 'settings')) return fail(res, 403, 'لا تملك صلاحية الإعدادات.');
  const scope = await loadScope(user);
  const b = req.body || {};
  const school = await one('SELECT * FROM schools WHERE id=?', [scope.schoolId]);
  const name = b.schoolName !== undefined ? String(b.schoolName).trim() : school.name;
  if (!name) return fail(res, 400, 'اسم المدرسة مطلوب.');
  await run('UPDATE schools SET name=?, principal=?, year=? WHERE id=?', [
    name,
    b.principal !== undefined ? String(b.principal) : school.principal,
    b.year !== undefined ? String(b.year) : school.year,
    scope.schoolId
  ]);
  res.json({ ok: true });
});

app.post('/api/classes', auth, async (req, res) => {
  if (!can(req.user, 'settings')) return fail(res, 403, 'لا تملك صلاحية الإعدادات.');
  const scope = await loadScope(req.user);
  const name = String((req.body || {}).name || '').trim();
  if (!name) return fail(res, 400, 'اسم الصف مطلوب.');
  if (scope.classes.includes(name)) return fail(res, 409, 'هذا الصف موجود.');
  await run('INSERT INTO classes (school_id, name, sort) VALUES (?,?,?)', [scope.schoolId, name, scope.classes.length]);
  for (const s of scope.subjects) {
    await run('INSERT INTO class_subjects (school_id, class_id, subject_id) VALUES (?,?,?)', [scope.schoolId, name, s]);
  }
  res.status(201).json({ ok: true });
});

app.delete('/api/classes/:name', auth, async (req, res) => {
  if (!can(req.user, 'settings')) return fail(res, 403, 'لا تملك صلاحية الإعدادات.');
  const scope = await loadScope(req.user);
  const name = decodeURIComponent(req.params.name);
  if (!scope.classes.includes(name)) return fail(res, 404, 'الصف غير موجود.');
  const st = await all('SELECT id FROM students WHERE school_id=? AND class_id=?', [scope.schoolId, name]);
  if (st.length) return fail(res, 409, 'لا يمكن حذف صف فيه طلاب. انقل الطلاب أولاً.');
  await run('DELETE FROM class_subjects WHERE school_id=? AND class_id=?', [scope.schoolId, name]);
  await run('DELETE FROM user_classes WHERE school_id=? AND class_id=?', [scope.schoolId, name]);
  await run('DELETE FROM attendance WHERE school_id=? AND class_id=?', [scope.schoolId, name]);
  await run('DELETE FROM grades WHERE school_id=? AND class_id=?', [scope.schoolId, name]);
  await run('DELETE FROM classes WHERE school_id=? AND name=?', [scope.schoolId, name]);
  res.json({ ok: true });
});

app.post('/api/subjects', auth, async (req, res) => {
  if (!can(req.user, 'settings')) return fail(res, 403, 'لا تملك صلاحية الإعدادات.');
  const scope = await loadScope(req.user);
  const name = String((req.body || {}).name || '').trim();
  if (!name) return fail(res, 400, 'اسم المادة مطلوب.');
  if (scope.subjects.includes(name)) return fail(res, 409, 'هذه المادة موجودة.');
  await run('INSERT INTO subjects (school_id, name, sort) VALUES (?,?,?)', [scope.schoolId, name, scope.subjects.length]);
  for (const c of scope.classes) {
    await run('INSERT INTO class_subjects (school_id, class_id, subject_id) VALUES (?,?,?)', [scope.schoolId, c, name]);
  }
  res.status(201).json({ ok: true });
});

app.delete('/api/subjects/:name', auth, async (req, res) => {
  if (!can(req.user, 'settings')) return fail(res, 403, 'لا تملك صلاحية الإعدادات.');
  const scope = await loadScope(req.user);
  const name = decodeURIComponent(req.params.name);
  if (!scope.subjects.includes(name)) return fail(res, 404, 'المادة غير موجودة.');
  await run('DELETE FROM class_subjects WHERE school_id=? AND subject_id=?', [scope.schoolId, name]);
  await run('DELETE FROM user_subjects WHERE school_id=? AND subject_id=?', [scope.schoolId, name]);
  await run('DELETE FROM grades WHERE school_id=? AND subject_id=?', [scope.schoolId, name]);
  await run('DELETE FROM subjects WHERE school_id=? AND name=?', [scope.schoolId, name]);
  res.json({ ok: true });
});

app.put('/api/class-subjects', auth, async (req, res) => {
  if (!can(req.user, 'settings')) return fail(res, 403, 'لا تملك صلاحية الإعدادات.');
  const scope = await loadScope(req.user);
  const b = req.body || {};
  const classId = String(b.classId || '');
  if (!scope.classes.includes(classId)) return fail(res, 404, 'الصف غير موجود.');
  const list = (Array.isArray(b.subjects) ? b.subjects : []).filter(s => scope.subjects.includes(s));
  await run('DELETE FROM class_subjects WHERE school_id=? AND class_id=?', [scope.schoolId, classId]);
  for (const s of list) {
    await run('INSERT INTO class_subjects (school_id, class_id, subject_id) VALUES (?,?,?)', [scope.schoolId, classId, s]);
  }
  res.json({ ok: true, subjects: list });
});

/* ---------- الصحة والملفات ---------- */
/* فحص بسيط للاستضافة: يرد 200 دائماً كي لا يفشل النشر بسبب القاعدة. */
app.get('/api/ping', (req, res) => res.json({ ok: true }));

app.get('/api/health', async (req, res) => {
  const base = { db: isPostgres ? 'supabase' : 'local', ready: dbReady };
  if (dbError) base.lastError = dbError;
  try {
    const row = await one('SELECT COUNT(*) AS n FROM schools');
    res.json({ ...base, ok: dbReady, schools: Number(row.n) });
  } catch (err) {
    base.lastError = String(err.message || err);
    res.status(500).json({ ...base, ok: false });
  }
});

/* ---------- التحقق من ملكية النطاق لـ Google Play (TWA) ----------
   serves /.well-known/assetlinks.json so Google can verify the app owns this domain.
   Set env vars ASSETLINKS_PACKAGE and ASSETLINKS_SHA256 (comma-separated) in Render. */
/* صفحة سياسة الخصوصية (URL نظيف لـ Play Store) */
app.get('/privacy', (req, res) => res.redirect(302, '/privacy.html'));

app.get('/.well-known/assetlinks.json', (req, res) => {
  const pkg = String(process.env.ASSETLINKS_PACKAGE || '').trim();
  const fps = String(process.env.ASSETLINKS_SHA256 || '').split(',').map(s => s.trim()).filter(Boolean);
  const body = (pkg && fps.length)
    ? [{ relation: ['delegate_permission/common.handle_all_urls'], target: { namespace: 'android_app', package_name: pkg, sha256_cert_fingerprints: fps } }]
    : [];
  res.type('application/json');
  res.json(body);
});

app.use(express.static(join(here, '..', 'files')));

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: 'حدث خطأ في الخادم.' });
});

const port = Number(process.env.PORT) || 3001;

/* نبدأ الاستماع أولاً، ثم نجهّز الجداول. إن فشل الاتصال بالقاعدة نُعيد المحاولة
   كل 10 ثوانٍ. هكذا لا يتوقف الخادم بصمت، ويظهر سبب المشكلة في /api/health. */
let dbReady = false;
let dbError = '';
async function setupDatabase(tries = 0) {
  try {
    await migrate();
    dbReady = true;
    dbError = '';
    console.log('قاعدة البيانات جاهزة.');
  } catch (err) {
    dbReady = false;
    dbError = String(err.message || err);
    if (/ENETUNREACH|EHOSTUNREACH|ETIMEDOUT|getaddrinfo/i.test(dbError)) {
      dbError += ' — استخدم رابط الاتصال من Supabase بمنفذ 5432 (Session pooler) لا الرابط المباشر لأنه لا يعمل على Render.';
    }
    console.error('فشل تهيئة قاعدة البيانات (محاولة ' + (tries + 1) + '):', dbError);
    if (tries < 30) setTimeout(() => setupDatabase(tries + 1), 10000);
  }
}

app.listen(port, '0.0.0.0', () => {
  console.log('Madrasati server on port ' + port + ' (' + (isPostgres ? 'supabase' : 'local') + ')');
  setupDatabase();
});
