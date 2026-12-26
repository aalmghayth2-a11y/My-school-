/* فحص شامل لواجهة الخادم — يشغّل سيناريو مدرسة كاملة. */
const BASE = process.env.BASE || 'http://127.0.0.1:3001';
let failed = 0;

function ok(cond, label, extra) {
  if (cond) console.log('✅ ' + label);
  else { failed++; console.log('❌ ' + label, extra === undefined ? '' : JSON.stringify(extra)); }
}

async function call(path, { method = 'GET', body, token } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {})
    },
    body: body ? JSON.stringify(body) : undefined
  });
  let json = null;
  try { json = await res.json(); } catch (e) { json = null; }
  return { status: res.status, json };
}

const stamp = Date.now();
const ownerEmail = 'owner' + stamp + '@school.test';

const school = await call('/api/schools', {
  method: 'POST',
  body: { schoolName: 'مدرسة الفحص', principal: 'سالم', year: '2026', ownerName: 'المدير', email: ownerEmail, password: 'secret123' }
});
ok(school.status === 201, 'إنشاء مدرسة وحساب مدير', school.json);
const ownerToken = school.json?.token;
ok(school.json?.db?.classes?.length === 6, 'الصفوف الافتراضية ستة');
ok(school.json?.db?.subjects?.length === 6, 'المواد الافتراضية ستة');
ok(school.json?.db?.classSubjects?.['الصف الأول']?.length === 6, 'كل صف مرتبط بمواده');

const st1 = await call('/api/students', { method: 'POST', token: ownerToken, body: { name: 'أحمد علي', classId: 'الصف الأول', gender: 'ذكر' } });
const st2 = await call('/api/students', { method: 'POST', token: ownerToken, body: { name: 'منى سعيد', classId: 'الصف الثاني', gender: 'أنثى' } });
ok(st1.status === 201 && st1.json.student.number === '1', 'رقم الطالب الأول تلقائي 1', st1.json);
ok(st2.status === 201 && st2.json.student.number === '2', 'رقم الطالب الثاني تلقائي 2', st2.json);

const today = new Date().toISOString().slice(0, 10);
const att = await call('/api/attendance', {
  method: 'POST', token: ownerToken,
  body: { classId: 'الصف الأول', date: today, rows: [{ studentId: st1.json.student.id, status: 'present' }] }
});
ok(att.status === 200, 'تسجيل التحضير', att.json);

const grade = await call('/api/grades', {
  method: 'POST', token: ownerToken,
  body: { classId: 'الصف الأول', term: 'الفصل الأول', studentId: st1.json.student.id, subjectId: 'الرياضيات', value: 85 }
});
ok(grade.status === 200, 'تسجيل درجة', grade.json);
const badGrade = await call('/api/grades', {
  method: 'POST', token: ownerToken,
  body: { classId: 'الصف الأول', term: 'الفصل الأول', studentId: st1.json.student.id, subjectId: 'الرياضيات', value: 130 }
});
ok(badGrade.status === 400, 'رفض درجة أكبر من 100');

/* حساب محضر على الصف الأول فقط */
const supEmail = 'sup' + stamp + '@school.test';
const supUser = await call('/api/users', {
  method: 'POST', token: ownerToken,
  body: { name: 'محضر الصف الأول', email: supEmail, role: 'supervisor', classes: ['الصف الأول'] }
});
ok(supUser.status === 201 && /^\d{4}$/.test(supUser.json.code), 'إضافة محضر مع رمز تحقق', supUser.json);

const wrong = await call('/api/activate', { method: 'POST', body: { email: supEmail, code: '0000', password: 'secret123' } });
ok(wrong.status === 400 || supUser.json.code === '0000', 'رفض رمز تحقق خاطئ');
const supAct = await call('/api/activate', { method: 'POST', body: { email: supEmail, code: supUser.json.code, password: 'secret123' } });
ok(supAct.status === 200, 'تفعيل حساب المحضر', supAct.json);
const supToken = supAct.json?.token;

const supSnap = await call('/api/snapshot', { token: supToken });
const supDb = supSnap.json?.db;
ok(supSnap.status === 200, 'المحضر يقرأ بياناته', supSnap.json);
ok(supDb && Object.keys(supDb.grades || {}).length === 0, 'المحضر لا يستقبل أي درجة', supDb?.grades);
ok(supDb && Array.isArray(supDb.users) && supDb.users.length === 0, 'المحضر لا يرى قائمة المستخدمين');
ok(supDb && supDb.students.length === 1 && supDb.students[0].classId === 'الصف الأول', 'المحضر يرى طلاب صفه فقط', supDb?.students);
ok(supDb && supDb.attendance[('الصف الأول|' + today)], 'المحضر يرى تحضير صفه');
ok(supDb && supDb.tabs.length === 3, 'تبويبات المحضر ثلاثة', supDb?.tabs);

const supWrite = await call('/api/grades', { method: 'POST', token: supToken, body: { classId: 'الصف الأول', term: 'الفصل الأول', studentId: st1.json.student.id, subjectId: 'الرياضيات', value: 50 } });
ok(supWrite.status === 403, 'المحضر لا يستطيع كتابة درجة');
const supOther = await call('/api/attendance', { method: 'POST', token: supToken, body: { classId: 'الصف الثاني', date: today, rows: [] } });
ok(supOther.status === 403, 'المحضر لا يكتب تحضير صف خارج نطاقه');

/* معلم بمادة واحدة */
const tEmail = 'teacher' + stamp + '@school.test';
const tUser = await call('/api/users', {
  method: 'POST', token: ownerToken,
  body: { name: 'معلم الرياضيات', email: tEmail, role: 'teacher', classes: ['الصف الأول'], subjects: ['الرياضيات'] }
});
await call('/api/activate', { method: 'POST', body: { email: tEmail, code: tUser.json.code, password: 'secret123' } });
const tLogin = await call('/api/login', { method: 'POST', body: { email: tEmail, password: 'secret123' } });
const tToken = tLogin.json?.token;
ok(tLogin.status === 200, 'دخول المعلم', tLogin.json);
const tSnap = await call('/api/snapshot', { token: tToken });
ok(tSnap.json?.db?.grades?.['الصف الأول|الفصل الأول']?.[st1.json.student.id]?.['الرياضيات'] === 85, 'المعلم يرى درجة مادته', tSnap.json?.db?.grades);
ok(!tSnap.json?.db?.grades?.['الصف الأول|الفصل الأول']?.[st1.json.student.id]?.['العلوم'], 'المعلم لا يرى درجة مادة أخرى');
const tWriteOther = await call('/api/grades', { method: 'POST', token: tToken, body: { classId: 'الصف الأول', term: 'الفصل الأول', studentId: st1.json.student.id, subjectId: 'العلوم', value: 70 } });
ok(tWriteOther.status === 403, 'المعلم لا يكتب درجة مادة ليست له');

/* إدارة الصفوف والمواد */
const addSub = await call('/api/subjects', { method: 'POST', token: ownerToken, body: { name: 'الحاسوب' } });
ok(addSub.status === 201, 'إضافة مادة');
const cs = await call('/api/class-subjects', { method: 'PUT', token: ownerToken, body: { classId: 'الصف الأول', subjects: ['الرياضيات', 'العلوم'] } });
ok(cs.status === 200 && cs.json.subjects.length === 2, 'ضبط مواد صف', cs.json);

/* الدخول والخروج */
const badLogin = await call('/api/login', { method: 'POST', body: { email: ownerEmail, password: 'wrong' } });
ok(badLogin.status === 401, 'رفض كلمة مرور خاطئة');
const logout = await call('/api/logout', { method: 'POST', token: supToken });
ok(logout.status === 200, 'تسجيل الخروج');
const afterLogout = await call('/api/snapshot', { token: supToken });
ok(afterLogout.status === 401, 'الجلسة انتهت بعد الخروج');

const noAuth = await call('/api/snapshot');
ok(noAuth.status === 401, 'الخادم يمنع القراءة بلا دخول');

console.log(failed ? '\nفشل ' + failed + ' فحصاً' : '\nكل الفحوصات ناجحة');
process.exit(failed ? 1 : 0);
