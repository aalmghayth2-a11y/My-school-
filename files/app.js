/* =======================================================================
   مدرستي — تطبيق إدارة المدارس
   البيانات تُحفظ داخل هذا المتصفح (localStorage).
   ======================================================================= */

const DB_KEY  = 'madrasati.v3';
const REG_KEY = 'madrasati.registry';   // بريد -> معرّف المدرسة (منع بريد واحد لأكثر من مدرسة)
const SES_KEY = 'madrasati.session';    // الجلسة الحالية
const CACHE_KEY = 'madrasati.cache';    // نسخة محلية من بيانات الخادم

const TERMS = ['الفصل الأول', 'الفصل الثاني', 'الفصل الثالث'];
const STATUS = { present:'حاضر', absent:'غائب', late:'متأخر', excused:'بعذر' };
const ROLES = {
  owner:      { label:'مدير النظام',   tabs:['home','students','attendance','grades','reports','users','settings'] },
  vice:       { label:'وكيل المدرسة',  tabs:['home','students','attendance','grades','reports','settings'] },
  supervisor: { label:'مسؤول التحضير', tabs:['home','attendance','reports'] },
  teacher:    { label:'معلم',          tabs:['home','grades','reports'] }
};
const DEFAULT_CLASSES  = ['الصف الأول','الصف الثاني','الصف الثالث','الصف الرابع','الصف الخامس','الصف السادس'];
const DEFAULT_SUBJECTS = ['اللغة العربية','الرياضيات','العلوم','اللغة الإنجليزية','التربية الإسلامية','الاجتماعيات'];

/* ================= أدوات مساعدة ================= */
function uid(){ return Math.random().toString(36).slice(2,10); }
function esc(s){ return String(s==null?'':s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
function today(){
  const d = new Date(), p = n => String(n).padStart(2,'0');
  return d.getFullYear() + '-' + p(d.getMonth()+1) + '-' + p(d.getDate());
}
function shiftDate(days){
  const d = new Date(); d.setDate(d.getDate() + days);
  const p = n => String(n).padStart(2,'0');
  return d.getFullYear() + '-' + p(d.getMonth()+1) + '-' + p(d.getDate());
}
function shortDate(iso){ const p = iso.split('-'); return p[2] + '/' + p[1]; }
function opt(value, label, selected){ return '<option value="'+esc(value)+'"'+(selected?' selected':'')+'>'+esc(label)+'</option>'; }
async function hashPass(p){
  try{
    if (window.crypto && window.crypto.subtle){
      const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('madrasati:' + p));
      return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2,'0')).join('');
    }
  }catch(e){}
  let h = 5381; const s = 'madrasati:' + p;
  for (let i=0;i<s.length;i++) h = ((h*33) ^ s.charCodeAt(i)) >>> 0;
  return 'x' + h.toString(16);
}
function code4(){ return String(Math.floor(1000 + Math.random()*9000)); }
function tempPass(){ return 'ms' + Math.random().toString(36).slice(2,8); }
function toast(msg){
  const t = document.getElementById('toast');
  if (!t) return;
  t.textContent = msg; t.classList.add('show');
  clearTimeout(toast._t); toast._t = setTimeout(()=>t.classList.remove('show'), 2400);
}

/* ================= التخزين ================= */
let db = null;
let session = { userId:null };
let authError = '';
let authMode = 'login';       // login | verify | setup
let pendingUser = null;       // المستخدم الذي ينتظر رمز التحقق

const ui = {
  tab:'home', classId:null, date: today(), term: TERMS[0],
  q:'', classFilter:'', roleFilter:'', editingId:null,
  reportClass:'', reportStudentId:'', subjectClass:''
};

function loadJSON(key){ try{ const raw = localStorage.getItem(key); return raw ? JSON.parse(raw) : null; }catch(e){ return null; } }
function saveJSON(key, v){ try{ localStorage.setItem(key, JSON.stringify(v)); }catch(e){ toast('تعذر حفظ البيانات في هذا المتصفح'); } }

function ensureClassSubjects(){
  if (!db) return;
  if (!db.classSubjects) db.classSubjects = {};
  (db.classes || []).forEach(c => { if (!Array.isArray(db.classSubjects[c])) db.classSubjects[c] = (db.subjects || []).slice(); });
}
function saveDB(){
  ensureClassSubjects();
  saveJSON(CACHE_KEY, db);
  if (window.SYNC) SYNC.afterSave(db);
}
function loadAll(){
  db = loadJSON(CACHE_KEY) || loadJSON(DB_KEY);
  const s = loadJSON(SES_KEY);
  session = s && s.userId ? s : { userId:null };
  if (db && !db.users) db.users = [];
  if (db && !db.attendance) db.attendance = {};
  if (db && !db.grades) db.grades = {};
  if (db && !db.subjects) db.subjects = DEFAULT_SUBJECTS.slice();
  if (db && !db.classes) db.classes = DEFAULT_CLASSES.slice();
  if (db) ensureClassSubjects();
  if (db && Array.isArray(db.students)){
    let seq = maxStudentNumber();
    db.students.forEach(s => { if (!String(s.number||'').trim()) s.number = String(++seq); });
    db.nextStudentNumber = Math.max(Number(db.nextStudentNumber)||0, seq + 1);
  }
}

/* ================= المستخدم الحالي والصلاحيات ================= */
function me(){
  if (!db) return null;
  if (db.me) return db.me;
  if (!db.users) return null;
  return db.users.find(u => u.id === session.userId) || null;
}
function can(tab){ const u = me(); return !!u && ROLES[u.role].tabs.includes(tab); }
function myClasses(){
  const u = me();
  if (!u) return [];
  if (u.role === 'owner' || u.role === 'vice') return db.classes.slice();
  return (u.classes || []).filter(c => db.classes.includes(c));
}
/* مواد كل صف — تُضبط من الإعدادات */
function classSubjects(classId){
  const list = db.classSubjects && db.classSubjects[classId];
  if (!Array.isArray(list)) return db.subjects.slice();
  return list.filter(s => db.subjects.includes(s));
}
/* المواد التي يستطيع المستخدم إدخال درجاتها. إن لم يُحدَّد صف، تُرجع كل مواده. */
function mySubjects(classId){
  const u = me();
  if (!u) return [];
  const base = classId ? classSubjects(classId) : db.subjects.slice();
  if (u.role !== 'teacher') return base;
  const mine = (Array.isArray(u.subjects) && u.subjects.length) ? u.subjects : (u.subject ? [u.subject] : []);
  if (u.allSubjects || !mine.length) return base;
  return base.filter(s => mine.includes(s));
}
function className(id){ const i = db.classes.indexOf(id); return i === -1 ? 'بدون صف' : db.classes[i]; }
function studentsOf(classId){ return db.students.filter(s => s.classId === classId); }

/* أرقام الطلاب — توليد تسلسلي تلقائي */
function maxStudentNumber(){
  let max = 0;
  (db && db.students ? db.students : []).forEach(s => {
    const v = parseInt(String(s.number||'').replace(/\D/g,''), 10);
    if (!isNaN(v) && v > max) max = v;
  });
  return max;
}
function peekStudentNumber(){ return String(Math.max(maxStudentNumber() + 1, Number(db.nextStudentNumber) || 1)); }
function takeStudentNumber(){ const n = peekStudentNumber(); db.nextStudentNumber = Number(n) + 1; return n; }

/* ================= التشغيل ================= */
function applySnapshot(snap){
  if (!snap) return;
  db = snap;
  ensureClassSubjects();
  saveJSON(CACHE_KEY, db);
  if (ui.classId && !(db.classes || []).includes(ui.classId)) ui.classId = null;
}

async function boot(){
  loadAll();
  if (window.SYNC){
    SYNC.load();
    SYNC.applySnapshot = snap => {
      applySnapshot(snap);
      if (me()){
        if (!ui.classId) ui.classId = (myClasses()[0] || (db.classes || [])[0] || null);
        renderApp();
      } else {
        authMode = 'login'; renderAuth();
      }
    };
    SYNC.onError = err => toast(err.message);
    if (SYNC.ready()){
      try { applySnapshot(await SYNC.pull()); }
      catch (err){
        toast(err.message);
        if (err.status === 401) SYNC.clearToken();
      }
    }
  }
  const u = me();
  if (!u){ authMode = 'login'; renderAuth(); return; }
  if (!ui.classId) ui.classId = (myClasses()[0] || (db.classes || [])[0] || null);
  if (!ROLES[u.role].tabs.includes(ui.tab)) ui.tab = ROLES[u.role].tabs[0];
  renderApp();
}

/* ================= شاشات الدخول ================= */
function renderAuth(){
  const root = document.getElementById('root');
  let body = '';

  if (authMode === 'setup'){
    body = `
      <form id="setupForm">
        <div class="brand-big"><div class="logo">🏫</div>
          <div><h2 style="font-size:19px">إنشاء مدرسة جديدة</h2>
          <div class="lead" style="margin:0">الحساب الأول هو مدير النظام.</div></div>
        </div>
        ${authError ? '<div class="err">'+esc(authError)+'</div>' : ''}
        <div style="margin-bottom:12px"><label>اسم المدرسة *</label><input name="schoolName" required placeholder="مثال: مدرسة الأمل الابتدائية"></div>
        <div class="row" style="margin-bottom:12px">
          <div><label>اسم مدير المدرسة</label><input name="principal" placeholder="اختياري"></div>
          <div><label>العام الدراسي</label><input name="year" placeholder="1447 / 2026"></div>
        </div>
        <hr style="border:0; border-top:1px solid var(--line); margin:16px 0">
        <p class="hint" style="margin:0 0 10px">حساب مدير النظام</p>
        <div style="margin-bottom:12px"><label>الاسم *</label><input name="ownerName" required placeholder="الاسم الكامل"></div>
        <div style="margin-bottom:12px"><label>البريد الإلكتروني *</label><input name="email" type="email" required placeholder="name@school.com" dir="ltr"></div>
        <div class="row" style="margin-bottom:16px">
          <div><label>كلمة المرور *</label><input name="pass" type="password" required minlength="6" placeholder="6 أحرف على الأقل"></div>
          <div><label>تأكيد كلمة المرور *</label><input name="pass2" type="password" required minlength="6"></div>
        </div>
        <button class="btn block" type="submit">إنشاء المدرسة والدخول</button>
        <button class="btn gray block" type="button" data-act="backLogin" style="margin-top:8px">رجوع</button>
        <p class="note" style="margin-top:14px">يُسمح ببريد واحد لمدرسة واحدة. هذا الحساب يضيف بقية المستخدمين (وكيل، معلمون، مسؤولو تحضير).</p>
      </form>`;
  }

  else if (authMode === 'verify'){
    body = `
      <form id="verifyForm">
        <div class="brand-big"><div class="logo">✉️</div>
          <div><h2 style="font-size:19px">تأكيد البريد</h2>
          <div class="lead" style="margin:0">${esc(pendingUser ? pendingUser.email : '')}</div></div>
        </div>
        ${authError ? '<div class="err">'+esc(authError)+'</div>' : ''}
        <p class="hint">هذا الحساب جديد. اطلب رمز التحقق من مدير النظام، ثم اكتبه هنا واختر كلمة مرور خاصة بك.</p>
        <div style="margin-bottom:12px"><label>رمز التحقق *</label><input name="code" required inputmode="numeric" maxlength="4" placeholder="4 أرقام" dir="ltr"></div>
        <div class="row" style="margin-bottom:16px">
          <div><label>كلمة المرور الجديدة *</label><input name="pass" type="password" required minlength="6"></div>
          <div><label>تأكيد كلمة المرور *</label><input name="pass2" type="password" required minlength="6"></div>
        </div>
        <button class="btn block" type="submit">تأكيد الدخول</button>
        <button class="btn gray block" type="button" data-act="backLogin" style="margin-top:8px">رجوع</button>
      </form>`;
  }

  else {
    body = `
      <form id="loginForm">
        <div class="brand-big"><div class="logo">🏫</div>
          <div><h2 style="font-size:19px">${esc(db && db.school && db.school.name ? db.school.name : 'مدرستي')}</h2>
          <div class="lead" style="margin:0">تسجيل الدخول إلى حسابك</div></div>
        </div>
        ${authError ? '<div class="err">'+esc(authError)+'</div>' : ''}
        <div style="margin-bottom:12px"><label>البريد الإلكتروني</label><input name="email" type="email" required dir="ltr" placeholder="name@school.com"></div>
        <div style="margin-bottom:16px"><label>كلمة المرور</label><input name="pass" type="password" required placeholder="••••••"></div>
        <button class="btn block" type="submit">دخول</button>
        <button class="btn gray block" type="button" data-act="newSchool" style="margin-top:8px">إنشاء مدرسة جديدة</button>
        <p class="note" style="margin-top:14px">الحساب الأول لمدرستك هو مدير النظام. بقية الحسابات يضيفها مدير النظام من صفحة «المستخدمون».</p>
      </form>`;
  }

  root.innerHTML = `<div class="auth-wrap"><div class="auth-card">${body}</div></div><div class="toast" id="toast"></div>`;
}

/* ================= واجهة التطبيق ================= */
function renderApp(){
  const u = me();
  if (!u){ authMode = 'login'; renderAuth(); return; }
  if (!can(ui.tab)) ui.tab = ROLES[u.role].tabs[0];

  const root = document.getElementById('root');
  const tabs = ROLES[u.role].tabs.map(t => {
    const label = {
      home:'🏠 الرئيسية', students:'👨‍🎓 الطلاب', attendance:'📋 التحضير',
      grades:'📊 الدرجات', reports:'📈 التقارير', users:'👥 المستخدمون', settings:'⚙️ الإعدادات'
    }[t];
    return `<button data-act="tab" data-tab="${t}" class="${ui.tab===t?'active':''}">${label}</button>`;
  }).join('');

  const subParts = [];
  if (db.school.principal) subParts.push('المدير: ' + db.school.principal);
  if (db.school.year) subParts.push('العام: ' + db.school.year);

  root.innerHTML = `
    <header class="top">
      <div class="top-row">
        <div class="brand">
          <div class="logo">🏫</div>
          <div style="min-width:0">
            <h1>${esc(db.school.name)}</h1>
            <p class="sub">${esc(subParts.join(' • ') || 'لوحة إدارة المدرسة')}</p>
          </div>
        </div>
        <div class="top-actions">
          <div class="user-chip">
            <span class="av">${esc((u.name||'؟').trim().charAt(0))}</span>
            <span>${esc(u.name)} · ${ROLES[u.role].label}</span>
          </div>
          <button class="btn-ghost" data-act="signout">خروج</button>
        </div>
      </div>
    </header>
    <nav class="tabs">${tabs}</nav>
    <main id="view"></main>
    <div class="toast" id="toast"></div>`;

  const view = document.getElementById('view');
  if (ui.tab === 'home') view.innerHTML = homeView();
  else if (ui.tab === 'students') view.innerHTML = studentsView();
  else if (ui.tab === 'attendance') view.innerHTML = attendanceView();
  else if (ui.tab === 'grades') view.innerHTML = gradesView();
  else if (ui.tab === 'reports') view.innerHTML = reportsView();
  else if (ui.tab === 'users') view.innerHTML = usersView();
  else view.innerHTML = settingsView();

  if (ui.tab === 'students') renderStudentsTable();
  if (ui.tab === 'attendance') renderAttendanceRows();
  if (ui.tab === 'grades') renderGradesTable();
  if (ui.tab === 'reports') afterReportRender();
  if (ui.tab === 'settings') renderClassSubjects();
}

/* ---------- الرئيسية ---------- */
function attendanceStats(dateISO, classList){
  let present = 0, absent = 0, late = 0, excused = 0, total = 0, classesRecorded = 0;
  const perClass = {};
  const scope = classList || db.classes;
  scope.forEach(c => {
    const rec = db.attendance[c + '|' + dateISO];
    const out = { present:0, absent:0, late:0, excused:0, total:0 };
    if (rec){
      Object.keys(rec).forEach(sid => {
        const st = rec[sid];
        if (out[st] !== undefined) out[st]++;
        out.total++;
      });
      if (out.total) classesRecorded++;
    }
    perClass[c] = out;
    present += out.present; absent += out.absent; late += out.late; excused += out.excused; total += out.total;
  });
  const rate = total ? Math.round(((present + late) / total) * 100) : 0;
  return { present, absent, late, excused, total, classesRecorded, rate, perClass };
}

function homeView(){
  const u = me();
  const classes = myClasses();
  const st = attendanceStats(today(), classes);
  const myStudentCount = db.students.filter(s => classes.includes(s.classId)).length;
  const pending = db.users.filter(x => x.status === 'pending').length;

  const kpis = `
    <div class="grid kpis">
      <div class="kpi"><div class="ico">👨‍🎓</div><div class="n">${myStudentCount}</div><div class="l">الطلاب في نطاقك</div></div>
      <div class="kpi"><div class="ico">👥</div><div class="n">${can('users') ? db.users.length : classes.length}</div><div class="l">${can('users') ? 'المستخدمون' : 'الصفوف المسندة'}</div></div>
      <div class="kpi"><div class="ico">🏫</div><div class="n">${classes.length}</div><div class="l">الصفوف المتاحة لك</div></div>
      <div class="kpi"><div class="ico">✅</div><div class="n">${st.rate}%</div><div class="l">حضور اليوم</div></div>
    </div>`;

  const cards = [];

  if (u.role === 'owner'){
    cards.push(`
      <div class="card">
        <h2>حسابات في انتظار التفعيل</h2>
        <p class="hint">أضف المستخدمين واعطهم رمز التحقق ليتمكنوا من الدخول.</p>
        <div style="display:flex; gap:10px; align-items:center; flex-wrap:wrap">
          <span class="tag ${pending?'late':'ok'}">${pending} حساب pending</span>
          <button class="btn sm" data-act="tab" data-tab="users">إدارة المستخدمين</button>
        </div>
      </div>`);
  }

  cards.push(`
    <div class="card">
      <h2>تحضير اليوم</h2>
      <p class="hint">${esc(new Date().toLocaleDateString('ar',{weekday:'long', year:'numeric', month:'long', day:'numeric'}))} — ${st.classesRecorded} من ${classes.length} صف مسجّل</p>
      <div class="donut-wrap">
        ${donutSvg(st.rate, st.rate >= 90 ? '#16a34a' : st.rate >= 75 ? '#d97706' : '#dc2626', 'الحضور')}
        <div style="flex:1 1 220px">
          <div class="sum" style="display:grid; gap:8px; font-size:13.5px">
            <div>حاضر: <b>${st.present}</b></div>
            <div>غائب: <b>${st.absent}</b></div>
            <div>متأخر: <b>${st.late}</b></div>
            <div>بعذر: <b>${st.excused}</b></div>
          </div>
        </div>
      </div>
      ${can('attendance') ? '<div style="margin-top:12px"><button class="btn" data-act="tab" data-tab="attendance">تسجيل التحضير</button></div>' : ''}
    </div>`);

  cards.push(`
    <div class="card">
      <h2>الصفوف التابعة لك</h2>
      <p class="hint">${classes.length ? 'حالة تحضير اليوم لكل صف' : 'لا صفوف مسندة لحسابك. اطلب من مدير النظام إسناد الصفوف.'}</p>
      ${classes.length ? `<div class="scroll"><table>
        <thead><tr><th>الصف</th><th>الطلاب</th><th>تحضير اليوم</th></tr></thead>
        <tbody>${classes.map(c => {
          const out = st.perClass[c] || { total:0 };
          const total = studentsOf(c).length;
          return `<tr><td>${esc(c)}</td><td>${total}</td>
            <td>${!total ? '<span class="tag none">لا طلاب</span>' : out.total === 0 ? '<span class="tag late">لم يُسجَّل</span>' : `<span class="tag ok">${out.total} / ${total}</span>`}</td></tr>`;
        }).join('')}</tbody></table></div>` : ''}
    </div>`);

  return kpis + (cards.length > 1 ? `<div class="split">${cards.join('')}</div>` : cards.join(''));
}

/* ---------- الطلاب ---------- */
function studentsView(){
  const s = ui.editingId ? db.students.find(x => x.id === ui.editingId) : null;
  const classes = myClasses();
  return `
  <div class="card no-print">
    <h2>${s ? 'تعديل بيانات طالب' : 'إضافة طالب جديد'}</h2>
    <p class="hint">كل البيانات مسجلة باسم ${esc(db.school.name)}. رقم الطالب يتولد تلقائياً بترتيب تسلسلي.</p>
    <form id="studentForm" class="row">
      <div><label>اسم الطالب *</label><input name="studentName" required value="${s?esc(s.name):''}" placeholder="الاسم الكامل"></div>
      <div><label>رقم الطالب (تلقائي)</label><input name="studentNumber" value="${s?esc(s.number):peekStudentNumber()}" readonly style="background:#f4f6f9"></div>
      <div><label>الصف</label><select name="studentClass">${classes.map(c => opt(c, c, s ? s.classId===c : ui.classId===c)).join('')}</select></div>
      <div><label>الجنس</label><select name="studentGender">${opt('ذكر','ذكر', s?s.gender==='ذكر':true)}${opt('أنثى','أنثى', s?s.gender==='أنثى':false)}</select></div>
      <div><label>ولي الأمر</label><input name="studentGuardian" value="${s?esc(s.guardian):''}" placeholder="اسم ولي الأمر"></div>
      <div><label>هاتف ولي الأمر</label><input name="studentPhone" value="${s?esc(s.phone):''}" placeholder="05xxxxxxxx"></div>
      <div style="display:flex; gap:8px; align-items:flex-end">
        <button class="btn" type="submit">${s?'حفظ التعديل':'إضافة الطالب'}</button>
        ${s?'<button class="btn gray" type="button" data-act="cancelEdit">إلغاء</button>':''}
      </div>
    </form>
  </div>

  <div class="card">
    <h2>قائمة الطلاب (${db.students.length})</h2>
    <div class="toolbar">
      <div><label>بحث</label><input id="studentSearch" value="${esc(ui.q)}" placeholder="الاسم أو رقم الطالب"></div>
      <div><label>تصفية حسب الصف</label><select id="studentFilter">
        ${opt('','كل الصفوف', ui.classFilter==='')}${classes.map(c => opt(c,c,ui.classFilter===c)).join('')}
      </select></div>
    </div>
    <div class="scroll"><table>
      <thead><tr><th>الطالب</th><th>الرقم</th><th>الصف</th><th>ولي الأمر</th><th>الهاتف</th><th></th></tr></thead>
      <tbody id="studentsBody"></tbody>
    </table></div>
  </div>`;
}

function renderStudentsTable(){
  const body = document.getElementById('studentsBody');
  if (!body) return;
  const allow = myClasses();
  const q = ui.q.trim().toLowerCase();
  const list = db.students.filter(s => {
    if (!allow.includes(s.classId)) return false;
    if (ui.classFilter && s.classId !== ui.classFilter) return false;
    if (!q) return true;
    return (s.name||'').toLowerCase().includes(q) || String(s.number||'').toLowerCase().includes(q);
  });
  if (!list.length){
    body.innerHTML = '<tr><td colspan="6"><div class="empty">'+(db.students.length?'لا نتائج مطابقة.':'لا يوجد طلاب بعد. أضف أول طالب من النموذج أعلاه.')+'</div></td></tr>';
    return;
  }
  body.innerHTML = list.map(s => `
    <tr>
      <td><span class="avatar">${esc((s.name||'؟').trim().charAt(0))}</span>${esc(s.name)}</td>
      <td>${esc(s.number||'—')}</td>
      <td>${esc(className(s.classId))}</td>
      <td>${esc(s.guardian||'—')}</td>
      <td>${esc(s.phone||'—')}</td>
      <td style="white-space:nowrap">
        <button class="btn sm gray" data-act="editStudent" data-id="${s.id}">تعديل</button>
        <button class="btn sm red" data-act="delStudent" data-id="${s.id}">حذف</button>
      </td>
    </tr>`).join('');
}

/* ---------- التحضير ---------- */
function attendanceView(){
  const classes = myClasses();
  if (!classes.length) return '<div class="card"><div class="empty">لا صفوف مسندة لحسابك. اطلب من مدير النظام إسناد الصفوف.</div></div>';
  if (!ui.classId || !classes.includes(ui.classId)) ui.classId = classes[0];
  return `
  <div class="card">
    <h2>التحضير اليومي</h2>
    <p class="hint">اختر الصف والتاريخ، ثم حالة كل طالب. يُحفظ تلقائياً.</p>
    <div class="toolbar">
      <div><label>الصف</label><select id="attClass">${classes.map(c => opt(c,c,ui.classId===c)).join('')}</select></div>
      <div><label>التاريخ</label><input id="attDate" type="date" value="${esc(ui.date)}"></div>
      <div style="display:flex; gap:8px; flex-wrap:wrap">
        <button class="btn" data-act="allPresent">الجميع حاضرون</button>
        <button class="btn gray" data-act="clearAtt">مسح</button>
      </div>
    </div>
    <div id="attSummary"></div>
    <div class="scroll"><table>
      <thead><tr><th>الطالب</th><th>الحالة</th></tr></thead>
      <tbody id="attBody"></tbody>
    </table></div>
  </div>`;
}

function renderAttendanceRows(){
  const body = document.getElementById('attBody');
  const summary = document.getElementById('attSummary');
  if (!body) return;
  const key = ui.classId + '|' + ui.date;
  const rec = db.attendance[key] || {};
  const list = studentsOf(ui.classId);

  if (!list.length){
    body.innerHTML = '<tr><td colspan="2"><div class="empty">لا يوجد طلاب في هذا الصف.</div></td></tr>';
    if (summary) summary.innerHTML = '';
    return;
  }
  body.innerHTML = list.map(s => {
    const st = rec[s.id];
    const btn = (status, cls) => `<button class="${st===status?'on '+cls:''}" data-act="att" data-sid="${s.id}" data-status="${status}">${STATUS[status]}</button>`;
    return `<tr><td><span class="avatar">${esc((s.name||'؟').trim().charAt(0))}</span>${esc(s.name)}</td>
      <td><div class="seg">${btn('present','')}${btn('absent','bad')}${btn('late','late')}${btn('excused','exc')}</div></td></tr>`;
  }).join('');

  if (summary){
    const c = { present:0, absent:0, late:0, excused:0 };
    Object.keys(rec).forEach(sid => { if (c[rec[sid]] !== undefined) c[rec[sid]]++; });
    const done = Object.keys(rec).length;
    summary.innerHTML = `<div class="legend" style="margin-bottom:12px">
      <span>المسجّل: <b style="color:var(--ink)">${done} / ${list.length}</b></span>
      <span>حاضر: <b style="color:var(--green)">${c.present}</b></span>
      <span>غائب: <b style="color:var(--red)">${c.absent}</b></span>
      <span>متأخر: <b style="color:var(--amber)">${c.late}</b></span>
      <span>بعذر: <b style="color:var(--indigo)">${c.excused}</b></span>
    </div>`;
  }
}

/* ---------- الدرجات ---------- */
function gradesView(){
  const classes = myClasses();
  if (!classes.length) return '<div class="card"><div class="empty">لا صفوف مسندة لحسابك.</div></div>';
  if (!ui.classId || !classes.includes(ui.classId)) ui.classId = classes[0];
  const u = me();
  return `
  <div class="card">
    <h2>دفتر الدرجات</h2>
    <p class="hint">${u.role==='teacher' ? (u.allSubjects ? 'كل مواد صفوفك. ' : ((u.subjects&&u.subjects.length) ? 'موادك: '+esc(u.subjects.join('، '))+'. ' : '')) : ''}تظهر مواد كل صف حسب ما حُدِّد له في الإعدادات. أدخل الدرجة من 100، وتُحفظ تلقائياً.</p>
    <div class="toolbar">
      <div><label>الصف</label><select id="gradeClass">${classes.map(c => opt(c,c,ui.classId===c)).join('')}</select></div>
      <div><label>الفصل الدراسي</label><select id="gradeTerm">${TERMS.map(t => opt(t,t,ui.term===t)).join('')}</select></div>
    </div>
    <div id="gradeBodyWrap" class="scroll"></div>
  </div>`;
}

function renderGradesTable(){
  const wrap = document.getElementById('gradeBodyWrap');
  if (!wrap) return;
  const subs = mySubjects(ui.classId);
  if (!subs.length){ wrap.innerHTML = '<div class="empty">لا مواد لهذا الصف. اطلب من مدير النظام ضبط مواد الصف من الإعدادات.</div>'; return; }
  const list = studentsOf(ui.classId);
  if (!list.length){ wrap.innerHTML = '<div class="empty">لا يوجد طلاب في هذا الصف.</div>'; return; }
  const key = ui.classId + '|' + ui.term;
  const map = db.grades[key] || {};
  wrap.innerHTML = `<table>
    <thead><tr><th>الطالب</th>${subs.map(s => '<th>'+esc(s)+'</th>').join('')}<th>المعدل</th><th>النتيجة</th></tr></thead>
    <tbody>${list.map(st => {
      const g = map[st.id] || {};
      return `<tr>
        <td style="white-space:nowrap">${esc(st.name)}</td>
        ${subs.map(sub => `<td><input class="mark" type="number" min="0" max="100" step="0.5" data-sid="${st.id}" data-subject="${esc(sub)}" value="${g[sub]!==undefined?g[sub]:''}"></td>`).join('')}
        <td class="avg" style="font-weight:700">—</td>
        <td class="res">—</td>
      </tr>`;
    }).join('')}</tbody></table>`;
  wrap.querySelectorAll('tbody tr').forEach(tr => updateRowAvg(tr));
}

function updateRowAvg(tr){
  if (!tr) return;
  let sum = 0, n = 0;
  tr.querySelectorAll('input.mark').forEach(inp => {
    const v = inp.value.trim();
    if (v !== '' && !isNaN(Number(v))){ sum += Number(v); n++; }
  });
  const avgCell = tr.querySelector('.avg'), resCell = tr.querySelector('.res');
  if (!avgCell || !resCell) return;
  if (!n){ avgCell.textContent = '—'; resCell.innerHTML = '<span class="tag none">لا درجات</span>'; return; }
  const avg = sum / n;
  avgCell.textContent = avg.toFixed(1);
  resCell.innerHTML = avg >= 50 ? '<span class="tag ok">ناجح</span>' : '<span class="tag bad">راسب</span>';
}

/* ================= الرسوم البيانية ================= */
function donutSvg(percent, color, caption){
  const p = Math.max(0, Math.min(100, Math.round(percent)));
  const r = 52, c = 2 * Math.PI * r, dash = (p/100) * c;
  return `<div style="flex:0 0 auto">
    <svg viewBox="0 0 140 140" width="140" height="140" role="img" aria-label="${esc(caption||'')} ${p}%">
      <defs><linearGradient id="dg" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="${color}" stop-opacity="0.75"/>
        <stop offset="100%" stop-color="${color}"/>
      </linearGradient></defs>
      <circle cx="70" cy="70" r="${r}" fill="none" stroke="#eef2f7" stroke-width="14"/>
      <circle cx="70" cy="70" r="${r}" fill="none" stroke="url(#dg)" stroke-width="14" stroke-linecap="round"
        stroke-dasharray="${dash.toFixed(1)} ${(c-dash).toFixed(1)}" transform="rotate(-90 70 70)"/>
      <text x="70" y="68" text-anchor="middle" class="donut-center" fill="${color}">${p}%</text>
      <text x="70" y="90" text-anchor="middle" font-size="11" fill="#6b7787">${esc(caption||'')}</text>
    </svg></div>`;
}

function barsHtml(items){
  if (!items.length) return '<div class="empty">لا بيانات.</div>';
  return '<div class="bars">' + items.map(it => {
    const v = Math.max(0, Math.min(100, Math.round(it.value)));
    const tone = it.tone || (v >= 85 ? '' : v >= 70 ? 'warn' : 'bad');
    return `<div class="bar-row">
      <div title="${esc(it.label)}" style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap">${esc(it.label)}</div>
      <div class="bar-track"><div class="bar-fill ${tone}" style="width:${v}%"></div></div>
      <div class="bar-val">${it.text || (v + '%')}</div>
    </div>`;
  }).join('') + '</div>';
}

function trendChart(points){
  const W = 620, H = 210, padL = 34, padR = 14, padT = 16, padB = 28;
  const iw = W - padL - padR, ih = H - padT - padB;
  const n = points.length;
  const x = i => n === 1 ? padL + iw/2 : padL + i * iw / (n - 1);
  const y = v => padT + ih * (1 - v/100);
  let line = '', started = false;
  points.forEach((p, i) => {
    if (p.value === null){ started = false; return; }
    line += (started ? ' L' : ' M') + x(i).toFixed(1) + ' ' + y(p.value).toFixed(1);
    started = true;
  });
  const area = line ? line + ` L${x(n-1).toFixed(1)} ${(padT+ih).toFixed(1)} L${x(0).toFixed(1)} ${(padT+ih).toFixed(1)} Z` : '';
  const grid = [0,25,50,75,100].map(v =>
    `<line x1="${padL}" y1="${y(v).toFixed(1)}" x2="${W-padR}" y2="${y(v).toFixed(1)}" stroke="#eef2f7" stroke-width="1"/>
     <text x="${padL-8}" y="${(y(v)+4).toFixed(1)}" text-anchor="end" font-size="10" fill="#94a3b8">${v}</text>`).join('');
  const dots = points.map((p,i) => p.value === null ? '' :
    `<circle cx="${x(i).toFixed(1)}" cy="${y(p.value).toFixed(1)}" r="4" fill="#fff" stroke="#0f766e" stroke-width="2.5">
       <title>${esc(p.label)}: ${p.value}%</title></circle>`).join('');
  const labels = points.map((p,i) =>
    `<text x="${x(i).toFixed(1)}" y="${H-8}" text-anchor="middle" font-size="10" fill="#94a3b8">${esc(p.label)}</text>`).join('');
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="مخطط الحضور">
    <defs><linearGradient id="ag" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#0f766e" stop-opacity="0.28"/>
      <stop offset="100%" stop-color="#0f766e" stop-opacity="0.02"/>
    </linearGradient></defs>
    ${grid}
    ${area ? `<path d="${area}" fill="url(#ag)"/>` : ''}
    ${line ? `<path d="${line}" fill="none" stroke="#0f766e" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>` : ''}
    ${dots}${labels}
  </svg>`;
}

/* ================= التقارير ================= */
function reportsView(){
  const classes = myClasses();
  if (!classes.length) return '<div class="card"><div class="empty">لا صفوف مسندة لحسابك.</div></div>';
  if (!ui.reportClass || !classes.includes(ui.reportClass)) ui.reportClass = classes[0];
  return `
  <div class="card no-print">
    <h2>مركز التقارير</h2>
    <p class="hint">${can('grades') ? 'نظرة بصرية على الحضور والأداء الدراسي في ' : 'نظرة بصرية على الحضور فقط في '}${esc(db.school.name)}</p>
    <div class="toolbar">
      <div><label>الصف</label><select id="repClass">${classes.map(c => opt(c,c,ui.reportClass===c)).join('')}</select></div>
      <div><label>الفصل الدراسي</label><select id="repTerm">${TERMS.map(t => opt(t,t,ui.term===t)).join('')}</select></div>
      <div style="flex:0 0 auto"><button class="btn gray" data-act="print">🖨️ طباعة</button></div>
    </div>
  </div>
  <div id="reportArea"></div>`;
}

function afterReportRender(){ renderReports(); }

function renderReports(){
  const area = document.getElementById('reportArea');
  if (!area) return;
  const classId = ui.reportClass;
  const term = ui.term;
  /* من لا يملك صلاحية الدرجات لا يرى أي بيانات درجات في التقارير */
  const showGrades = can('grades');

  /* 1) اتجاه الحضور — 7 أيام */
  const trend = [];
  for (let i = 6; i >= 0; i--){
    const d = shiftDate(-i);
    const rec = db.attendance[classId + '|' + d];
    let p = 0, t = 0;
    if (rec) Object.keys(rec).forEach(sid => { t++; if (rec[sid] !== 'absent') p++; });
    trend.push({ label: shortDate(d), value: t ? Math.round(p/t*100) : null });
  }
  const trendDays = trend.filter(p => p.value !== null).length;

  /* 2) الحضور لكل صف اليوم — في نطاق صفوف المستخدم فقط */
  const repClasses = myClasses();
  const todayStats = attendanceStats(today(), repClasses);
  const classBars = repClasses.map(c => {
    const o = todayStats.perClass[c] || { total:0 };
    const rate = o.total ? Math.round(((o.present + o.late) / o.total) * 100) : 0;
    return { label: c, value: rate, text: o.total ? rate + '%' : '—', tone: o.total ? undefined : 'warn' };
  });

  /* 3) معدل المواد لهذا الصف */
  const key = classId + '|' + term;
  const map = db.grades[key] || {};
  const subs = mySubjects(classId);
  const subjAvg = subs.map(sub => {
    let sum = 0, n = 0;
    Object.keys(map).forEach(sid => { const v = map[sid] && map[sid][sub]; if (typeof v === 'number'){ sum += v; n++; } });
    return { label: sub, value: n ? (sum/n/100)*100 : 0, text: n ? (sum/n).toFixed(1) : '—', tone: n ? undefined : 'warn' };
  });

  /* 4) النجاح والرسوب */
  const list = studentsOf(classId);
  let passed = 0, failed = 0, noMarks = 0;
  const rows = list.map(st => {
    const g = map[st.id] || {};
    let sum = 0, n = 0;
    subs.forEach(sub => { if (typeof g[sub] === 'number'){ sum += g[sub]; n++; } });
    const avg = n ? sum/n : null;
    if (avg === null) noMarks++; else if (avg >= 50) passed++; else failed++;
    return { st, avg };
  });
  const passRate = (passed + failed) ? Math.round(passed / (passed + failed) * 100) : 0;

  const clsToday = todayStats.perClass[classId] || { present:0, absent:0, late:0, excused:0, total:0 };

  const topClass = repClasses.map(c => {
    const o = todayStats.perClass[c] || { total:0 };
    return { c, rate: o.total ? ((o.present + o.late) / o.total) * 100 : -1, total:o.total };
  }).sort((a,b) => b.rate - a.rate)[0];

  /* 5) كشف طالب — داخل الصف المختار فقط */
  if (!list.some(s => s.id === ui.reportStudentId)) ui.reportStudentId = list.length ? list[0].id : '';
  const studentOptions = list.map(s => opt(s.id, s.name, ui.reportStudentId === s.id)).join('');

  area.innerHTML = `
    <div class="grid kpis">
      <div class="kpi"><div class="ico">📈</div><div class="n">${todayStats.rate}%</div><div class="l">حضور صفوفك اليوم</div></div>
      ${showGrades
        ? `<div class="kpi"><div class="ico">🎯</div><div class="n">${(passed + failed) ? passRate + '%' : '—'}</div><div class="l">نسبة النجاح — ${esc(className(classId))} / ${esc(term)}</div></div>`
        : `<div class="kpi"><div class="ico">🙋</div><div class="n">${clsToday.present || 0}</div><div class="l">حاضرون اليوم — ${esc(className(classId))}</div></div>`}
      <div class="kpi"><div class="ico">🏆</div><div class="n">${topClass && topClass.total > -1 && topClass.rate >= 0 ? esc(topClass.c) : '—'}</div><div class="l">أعلى حضور اليوم</div></div>
      <div class="kpi"><div class="ico">👥</div><div class="n">${list.length}</div><div class="l">طلاب الصف</div></div>
    </div>

    <div class="card">
      <h2>اتجاه الحضور — آخر 7 أيام</h2>
      <p class="hint">${esc(className(classId))} — النسبة اليومية للحاضرين والمتأخرين ${trendDays ? '(' + trendDays + ' يوم مسجّل)' : ''}</p>
      ${trendDays ? trendChart(trend) : '<div class="empty">لا يوجد تحضير مسجّل لهذا الصف في آخر 7 أيام. سجّل التحضير ثم عد إلى هنا.</div>'}
      <div class="legend"><span><i style="background:#0f766e"></i>نسبة الحضور</span><span>النقاط الفارغة = لا تحضير مسجّل</span></div>
    </div>

    <div class="split">
      <div class="card">
        <h2>الحضور حسب الصف — اليوم</h2>
        <p class="hint">النسبة لكل صف مسند إليك من إجمالي المسجّل اليوم</p>
        ${barsHtml(classBars)}
        <div class="legend"><span><i style="background:#16a34a"></i>ممتاز</span><span><i style="background:#d97706"></i>متوسط</span><span><i style="background:#dc2626"></i>منخفض</span></div>
      </div>
      ${showGrades ? `
      <div class="card">
        <h2>النتيجة العامة</h2>
        <p class="hint">${esc(className(classId))} — ${esc(term)}</p>
        <div class="donut-wrap">
          ${donutSvg((passed + failed) ? passRate : 0, '#4f46e5', 'نجاح')}
          ${(passed + failed) ? '' : '<div class="hint" style="flex:1 1 100%">لم تُدخل درجات لهذا الصف في هذا الفصل بعد.</div>'}
          <div style="flex:1 1 180px; display:grid; gap:8px; font-size:13.5px">
            <div><span class="tag ok">ناجح ${passed}</span></div>
            <div><span class="tag bad">راسب ${failed}</span></div>
            <div><span class="tag none">بلا درجات ${noMarks}</span></div>
          </div>
        </div>
      </div>` : `
      <div class="card">
        <h2>حالات الحضور — ${esc(className(classId))} اليوم</h2>
        <p class="hint">${clsToday.total ? 'عدد الحالات المسجّلة اليوم لهذا الصف' : 'لم يُسجَّل تحضير لهذا الصف اليوم.'}</p>
        <div class="legend" style="display:grid; gap:8px; font-size:13.5px">
          <span>المسجّل: <b style="color:var(--ink)">${clsToday.total || 0}</b></span>
          <span>حاضر: <b style="color:var(--green)">${clsToday.present || 0}</b></span>
          <span>غائب: <b style="color:var(--red)">${clsToday.absent || 0}</b></span>
          <span>متأخر: <b style="color:var(--amber)">${clsToday.late || 0}</b></span>
          <span>بعذر: <b style="color:var(--indigo)">${clsToday.excused || 0}</b></span>
        </div>
      </div>`}
    </div>

    ${showGrades ? `
    <div class="card">
      <h2>معدل المواد</h2>
      <p class="hint">متوسط الدرجات من 100 — ${esc(className(classId))} / ${esc(term)} (${subs.length} مادة)</p>
      ${subs.length ? barsHtml(subjAvg) : '<div class="empty">لا مواد مرتبطة بهذا الصف. اضبطها من الإعدادات.</div>'}
    </div>

    <div class="card">
      <h2>كشف درجات طالب</h2>
      <div class="toolbar no-print">
        <div><label>الطالب</label><select id="repStudent">${studentOptions || '<option>لا طلاب</option>'}</select></div>
      </div>
      ${list.length ? studentCard(ui.reportStudentId) : '<div class="empty">لا يوجد طلاب في هذا الصف.</div>'}
    </div>` : ''}`;
}

function studentCard(sid){
  const st = db.students.find(s => s.id === sid);
  if (!st || st.classId !== ui.reportClass) return '';
  const map = db.grades[ui.reportClass + '|' + ui.term] || {};
  const g = map[st.id] || {};
  const subs = mySubjects(ui.reportClass);
  let sum = 0, n = 0;
  subs.forEach(sub => { if (typeof g[sub] === 'number'){ sum += g[sub]; n++; } });
  const avg = n ? sum/n : null;

  // حضور الطالب من كل السجلات
  const att = { present:0, absent:0, late:0, excused:0 };
  Object.keys(db.attendance).forEach(k => {
    if (k.split('|')[0] !== ui.reportClass) return;
    const rec = db.attendance[k] || {};
    if (rec[st.id] && att[rec[st.id]] !== undefined) att[rec[st.id]]++;
  });
  const totalAtt = att.present + att.absent + att.late + att.excused;
  const attRate = totalAtt ? Math.round(((att.present + att.late) / totalAtt) * 100) : 0;

  const pillClass = avg === null ? 'd' : avg >= 90 ? 'a' : avg >= 75 ? 'b' : avg >= 50 ? 'c' : 'd';

  return `
    <div class="report-head" style="margin-bottom:12px">
      <div>
        <div style="font-size:16px; font-weight:800">${esc(st.name)}</div>
        <div class="hint" style="margin:2px 0 0">${esc(db.school.name)} • ${esc(className(st.classId))} • ${esc(ui.term)}${st.number ? ' • رقم ' + esc(st.number) : ''}</div>
      </div>
      <div style="text-align:center">
        <div class="grade-pill ${pillClass}" style="font-size:18px; padding:6px 14px">${avg === null ? '—' : avg.toFixed(1)}</div>
        <div class="hint" style="margin:2px 0 0">المعدل</div>
      </div>
    </div>
    <div class="scroll"><table>
      <thead><tr><th>المادة</th><th>الدرجة</th><th>التقدير</th></tr></thead>
      <tbody>${subs.map(sub => {
        const v = g[sub];
        const rate = typeof v === 'number' ? (v >= 90 ? 'ممتاز' : v >= 75 ? 'جيد جداً' : v >= 50 ? 'مقبول' : 'ضعيف') : '—';
        return `<tr><td>${esc(sub)}</td><td>${typeof v === 'number' ? v : '—'}</td><td>${rate}</td></tr>`;
      }).join('')}</tbody>
    </table></div>
    <div class="legend" style="margin-top:12px">
      <span>الحضور: <b style="color:var(--ink)">${attRate}%</b></span>
      <span>حاضر ${att.present}</span><span>غائب ${att.absent}</span><span>متأخر ${att.late}</span><span>بعذر ${att.excused}</span>
    </div>`;
}

/* ---------- المستخدمون ---------- */
function usersView(){
  const my = me();
  const rows = db.users.filter(u => !ui.roleFilter || u.role === ui.roleFilter);
  return `
  <div class="card">
    <h2>إضافة مستخدم</h2>
    <p class="hint">حدّد الدور والصفوف. سيعطيك التطبيق رمز تحقق وكلمة مرور مؤقتة لتسليمهما للمستخدم.</p>
    <form id="userForm" class="row">
      <div><label>الاسم *</label><input name="userName" required placeholder="الاسم الكامل"></div>
      <div><label>البريد الإلكتروني *</label><input name="userEmail" type="email" required dir="ltr" placeholder="name@school.com"></div>
      <div><label>الهاتف</label><input name="userPhone" placeholder="05xxxxxxxx"></div>
      <div><label>الدور *</label><select name="userRole">
        ${Object.keys(ROLES).filter(r => r !== 'owner').map(r => opt(r, ROLES[r].label, false)).join('')}
      </select></div>
      <div><label>المواد (للمعلم)</label>
        <select name="userSubjects" multiple size="4">${db.subjects.map(s => opt(s,s,false)).join('')}</select>
        <label style="font-weight:500; margin-top:6px; display:flex; gap:6px; align-items:center"><input type="checkbox" name="userAllSubjects" style="width:auto"> يشمل جميع مواد صفوفه</label>
      </div>
      <div><label>الصفوف المسندة</label>
        <select name="userClasses" multiple size="4">${db.classes.map(c => opt(c,c,false)).join('')}</select>
      </div>
      <div style="display:flex; align-items:flex-end"><button class="btn" type="submit">➕ إضافة المستخدم</button></div>
    </form>
    <div id="newUserBox"></div>
  </div>

  <div class="card">
    <h2>المستخدمون (${db.users.length})</h2>
    <div class="toolbar">
      <div><label>تصفية حسب الدور</label><select id="roleFilter">
        ${opt('','كل الأدوار', ui.roleFilter==='')}${Object.keys(ROLES).map(r => opt(r, ROLES[r].label, ui.roleFilter===r)).join('')}
      </select></div>
    </div>
    <div class="scroll"><table>
      <thead><tr><th>المستخدم</th><th>البريد</th><th>الدور</th><th>الصفوف</th><th>الحالة</th><th>رمز التحقق</th><th></th></tr></thead>
      <tbody>${rows.map(u => `
        <tr>
          <td><span class="avatar">${esc((u.name||'؟').trim().charAt(0))}</span>${esc(u.name)}${u.id === my.id ? ' <span class="tag role">أنت</span>' : ''}<div class="hint" style="margin:0">${esc(u.phone||'')}</div></td>
          <td dir="ltr" style="font-size:13px">${esc(u.email)}</td>
          <td><span class="tag role">${ROLES[u.role].label}</span></td>
          <td style="font-size:12.5px">${(u.classes && u.classes.length) ? esc(u.classes.join('، ')) : (u.role === 'owner' || u.role === 'vice' ? 'كل الصفوف' : 'غير مسند')}
            ${u.role === 'teacher' ? '<div class="hint" style="margin:2px 0 0">'+esc(u.allSubjects ? 'جميع مواد صفوفه' : ((u.subjects||[]).length ? u.subjects.join('، ') : 'بلا مواد'))+'</div>' : ''}</td>
          <td>${u.status === 'pending' ? '<span class="tag late">بانتظار التحقق</span>' : '<span class="tag ok">مفعّل</span>'}</td>
          <td>${u.status === 'pending' ? '<b style="letter-spacing:2px">'+esc(u.code||'—')+'</b>' : '<span class="hint" style="margin:0">—</span>'}</td>
          <td style="white-space:nowrap">
            ${u.status === 'pending' ? `<button class="btn sm gray" data-act="activateUser" data-id="${u.id}">تفعيل</button>` : ''}
            <button class="btn sm gray" data-act="resetUser" data-id="${u.id}">كلمة مرور جديدة</button>
            ${u.id !== my.id ? `<button class="btn sm red" data-act="delUser" data-id="${u.id}">حذف</button>` : ''}
          </td>
        </tr>`).join('') || '<tr><td colspan="7"><div class="empty">لا مستخدمين.</div></td></tr>'}
      </tbody></table></div>
    <p class="note" style="margin-top:12px">البريد الواحد يُستخدم لمدرسة واحدة فقط. كلمات المرور محفوظة مشفرة داخل هذا المتصفح.</p>
  </div>`;
}

/* ---------- الإعدادات ---------- */
function settingsView(){
  const my = me();
  const isOwner = my.role === 'owner';
  return `
  <div class="card">
    <h2>بيانات المدرسة</h2>
    <p class="hint">تظهر في كل الصفحات والتقارير.</p>
    <form id="schoolForm" class="row">
      <div><label>اسم المدرسة *</label><input name="schoolName" required value="${esc(db.school.name)}"></div>
      <div><label>المدير</label><input name="principal" value="${esc(db.school.principal||'')}"></div>
      <div><label>العام الدراسي</label><input name="year" value="${esc(db.school.year||'')}"></div>
      <div style="display:flex; align-items:flex-end"><button class="btn" type="submit">حفظ</button></div>
    </form>
    <p class="note" style="margin-top:10px">بريد مدير النظام: <b dir="ltr">${esc((db.users.find(u=>u.role==='owner')||{}).email || '—')}</b></p>
  </div>

  <div class="card">
    <h2>الصفوف (${db.classes.length})</h2>
    <div class="toolbar">
      <div><label>صف جديد</label><input id="newClass" placeholder="مثال: الصف الثاني أ"></div>
      <div style="flex:0 0 auto"><button class="btn" data-act="addClass">إضافة</button></div>
    </div>
    <div class="chips">${db.classes.map(c => `<span class="chip">${esc(c)} <button data-act="delClass" data-name="${esc(c)}" title="حذف">×</button></span>`).join('') || '<span class="empty">لا صفوف.</span>'}</div>
  </div>

  <div class="card">
    <h2>المواد (${db.subjects.length})</h2>
    <div class="toolbar">
      <div><label>مادة جديدة</label><input id="newSubject" placeholder="مثال: الحاسوب"></div>
      <div style="flex:0 0 auto"><button class="btn" data-act="addSubject">إضافة</button></div>
    </div>
    <div class="chips">${db.subjects.map(s => `<span class="chip">${esc(s)} <button data-act="delSubject" data-name="${esc(s)}" title="حذف">×</button></span>`).join('') || '<span class="empty">لا مواد.</span>'}</div>
  </div>

  <div class="card">
    <h2>مواد كل صف</h2>
    <p class="hint">اضغط المادة لتشغيلها أو إيقافها لهذا الصف. تظهر في الدرجات والتقارير، ولا يراها المعلم إلا إذا كانت من مواده.</p>
    <div class="toolbar">
      <div><label>الصف</label><select id="clsSubjClass">${db.classes.map(c => opt(c,c,ui.subjectClass===c)).join('')}</select></div>
    </div>
    <div id="clsSubjBox"></div>
  </div>

  <div class="card">
    <h2>التطبيق على الجوال</h2>
    <p class="hint">ثبّت التطبيق على أندرويد أو الجوال عبر «إضافة إلى الشاشة الرئيسية»، ليعمل كتطبيق مستقل.</p>
    <div style="display:flex; gap:8px; flex-wrap:wrap">
      <button class="btn" data-act="install" id="installBtn">📱 تثبيت التطبيق</button>
      <span class="hint" style="margin:0">من كروم على أندرويد: القائمة ⋮ ← تثبيت التطبيق / إضافة إلى الشاشة الرئيسية.</span>
    </div>
  </div>

  <div class="card">
    <h2>النسخ الاحتياطي</h2>
    <p class="hint">البيانات محفوظة في هذا المتصفح فقط. نزّل نسخة لنقلها أو للاحتفاظ بها.</p>
    <div style="display:flex; gap:8px; flex-wrap:wrap">
      <button class="btn" data-act="export">⬇️ تنزيل نسخة (JSON)</button>
      <label class="btn gray" style="margin:0; cursor:pointer">⬆️ استيراد نسخة
        <input id="importFile" type="file" accept="application/json,.json" style="display:none">
      </label>
    </div>
  </div>

  ${isOwner ? `
  <div class="card">
    <h2>مدرسة أخرى</h2>
    <p class="hint">احفظ نسخة احتياطية أولاً. سيُحذف هذا الحساب وهذا البريد من هذا المتصفح.</p>
    <button class="btn red" data-act="reset">حذف بيانات المدرسة والبدء من جديد</button>
  </div>` : ''}`;
}

function renderClassSubjects(){
  const box = document.getElementById('clsSubjBox');
  const sel = document.getElementById('clsSubjClass');
  if (!box || !sel) return;
  if (!db.classes.includes(ui.subjectClass)) ui.subjectClass = db.classes[0] || '';
  if (!ui.subjectClass){ box.innerHTML = '<div class="empty">أضف صفوفاً أولاً.</div>'; return; }
  sel.value = ui.subjectClass;
  const on = classSubjects(ui.subjectClass);
  box.innerHTML = `<div class="chips">${db.subjects.map(s => {
    const active = on.includes(s);
    return `<button class="btn sm ${active?'':'gray'}" data-act="toggleClassSubject" data-name="${esc(s)}">${active?'✓ ':''}${esc(s)}</button>`;
  }).join('') || '<span class="empty">لا مواد. أضف مواد أولاً.</span>'}</div>`;
}

/* ================= الأحداث ================= */
document.addEventListener('click', async function(e){
  const el = e.target.closest('[data-act]');
  if (!el) return;
  const act = el.dataset.act;

  /* --- الدخول --- */
  if (act === 'signout'){
    session = { userId:null }; saveJSON(SES_KEY, session);
    if (window.SYNC) await SYNC.logout();
    localStorage.removeItem(CACHE_KEY);
    db = null; pendingUser = null;
    authMode = 'login'; authError = ''; renderAuth(); return;
  }
  if (act === 'newSchool'){
    pendingUser = null; authMode = 'setup'; authError = ''; renderAuth(); return;
  }
  if (act === 'backLogin'){
    pendingUser = null; authMode = 'login'; authError = ''; renderAuth(); return;
  }

  if (act === 'tab'){ ui.tab = el.dataset.tab; ui.editingId = null; renderApp(); window.scrollTo({top:0, behavior:'smooth'}); return; }

  /* --- الطلاب --- */
  if (act === 'editStudent'){ ui.editingId = el.dataset.id; ui.tab = 'students'; renderApp(); return; }
  if (act === 'cancelEdit'){ ui.editingId = null; renderApp(); return; }
  if (act === 'delStudent'){
    const s = db.students.find(x => x.id === el.dataset.id);
    if (!s || !confirm('حذف الطالب «'+s.name+'» نهائياً؟')) return;
    db.students = db.students.filter(x => x.id !== s.id);
    Object.keys(db.attendance).forEach(k => { if (db.attendance[k]) delete db.attendance[k][s.id]; });
    Object.keys(db.grades).forEach(k => { if (db.grades[k]) delete db.grades[k][s.id]; });
    if (ui.editingId === s.id) ui.editingId = null;
    saveDB(); renderApp(); toast('تم حذف الطالب'); return;
  }

  /* --- التحضير --- */
  if (act === 'att'){
    const key = ui.classId + '|' + ui.date;
    if (!db.attendance[key]) db.attendance[key] = {};
    db.attendance[key][el.dataset.sid] = el.dataset.status;
    saveDB(); renderAttendanceRows(); return;
  }
  if (act === 'allPresent'){
    const key = ui.classId + '|' + ui.date;
    db.attendance[key] = db.attendance[key] || {};
    studentsOf(ui.classId).forEach(s => db.attendance[key][s.id] = 'present');
    saveDB(); renderAttendanceRows(); toast('تم تسجيل الجميع حاضرين'); return;
  }
  if (act === 'clearAtt'){
    const key = ui.classId + '|' + ui.date;
    if (db.attendance[key] && !confirm('مسح تحضير هذا اليوم لهذا الصف؟')) return;
    delete db.attendance[key]; saveDB(); renderAttendanceRows(); toast('تم المسح'); return;
  }

  /* --- التقارير --- */
  if (act === 'print'){ window.print(); return; }

  /* --- الإعدادات --- */
  if (act === 'addClass'){
    const input = document.getElementById('newClass'); const v = input.value.trim();
    if (!v) return;
    if (db.classes.includes(v)){ toast('الصف موجود'); return; }
    db.classes.push(v); db.classSubjects[v] = db.subjects.slice(); saveDB(); renderApp(); toast('تمت إضافة الصف'); return;
  }
  if (act === 'delClass'){
    const v = el.dataset.name, n = studentsOf(v).length;
    if (!confirm('حذف الصف «'+v+'»؟'+(n?' سيصبح '+n+' طالباً بدون صف.':''))) return;
    db.classes = db.classes.filter(c => c !== v);
    if (db.classSubjects) delete db.classSubjects[v];
    db.students.forEach(s => { if (s.classId === v) s.classId = ''; });
    db.users.forEach(u => { u.classes = (u.classes||[]).filter(c => c !== v); });
    if (ui.classId === v) ui.classId = db.classes[0] || null;
    saveDB(); renderApp(); toast('تم حذف الصف'); return;
  }
  if (act === 'addSubject'){
    const input = document.getElementById('newSubject'); const v = input.value.trim();
    if (!v) return;
    if (db.subjects.includes(v)){ toast('المادة موجودة'); return; }
    db.subjects.push(v);
    db.classes.forEach(c => { if (!Array.isArray(db.classSubjects[c])) db.classSubjects[c] = []; if (!db.classSubjects[c].includes(v)) db.classSubjects[c].push(v); });
    saveDB(); renderApp(); toast('تمت إضافة المادة لكل الصفوف'); return;
  }
  if (act === 'toggleClassSubject'){
    if (!ui.subjectClass) return;
    const v = el.dataset.name;
    if (!Array.isArray(db.classSubjects[ui.subjectClass])) db.classSubjects[ui.subjectClass] = db.subjects.slice();
    const list = db.classSubjects[ui.subjectClass];
    db.classSubjects[ui.subjectClass] = list.includes(v) ? list.filter(s => s !== v) : list.concat([v]);
    saveDB(); renderClassSubjects(); toast('تم تحديث مواد الصف'); return;
  }
  if (act === 'delSubject'){
    const v = el.dataset.name;
    if (!confirm('حذف المادة «'+v+'»؟ ستُحذف درجاتها.')) return;
    db.subjects = db.subjects.filter(s => s !== v);
    Object.keys(db.classSubjects||{}).forEach(c => { db.classSubjects[c] = (db.classSubjects[c]||[]).filter(s => s !== v); });
    Object.keys(db.grades).forEach(k => {
      const m = db.grades[k] || {};
      Object.keys(m).forEach(sid => { if (m[sid]) delete m[sid][v]; });
    });
    saveDB(); renderApp(); toast('تم حذف المادة'); return;
  }
  if (act === 'export'){
    const blob = new Blob([JSON.stringify(db, null, 2)], { type:'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'madrasati-' + (db.school.name || 'school') + '.json';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1500);
    toast('تم تنزيل النسخة'); return;
  }
  if (act === 'reset'){
    if (!confirm('حذف بيانات هذه المدرسة وكل مستخدميها من هذا المتصفح؟')) return;
    const reg = loadJSON(REG_KEY) || {};
    db.users.forEach(u => { delete reg[u.email]; });
    saveJSON(REG_KEY, reg);
    localStorage.removeItem(DB_KEY);
    session = { userId:null }; saveJSON(SES_KEY, session);
    db = null; pendingUser = null; authError = ''; authMode = 'setup';
    renderAuth(); return;
  }
  if (act === 'install'){
    if (deferredPrompt){
      deferredPrompt.prompt();
      const r = await deferredPrompt.userChoice.catch(() => null);
      deferredPrompt = null;
      el.classList.add('hidden');
      if (r && r.outcome === 'accepted') toast('جارٍ تثبيت التطبيق');
    } else {
      toast('افتح قائمة المتصفح ثم «تثبيت التطبيق»');
    }
    return;
  }

  /* --- المستخدمون --- */
  if (act === 'activateUser' || act === 'resetUser'){
    const u = db.users.find(x => x.id === el.dataset.id);
    if (!u) return;
    if (!confirm('إصدار رمز تحقق جديد لحساب «'+u.name+'»؟')) return;
    try {
      const out = await SYNC.userAction(u.id, 'newCode');
      const box = document.getElementById('newUserBox');
      if (box) box.innerHTML = '<div class="okmsg" style="margin-top:14px"><div><b>رمز تحقق جديد لحساب «'+esc(u.name)+'»</b></div>'
        + '<div>الرمز: <b style="letter-spacing:2px">'+esc(out.code)+'</b></div>'
        + '<div class="hint" style="margin:6px 0 0">سلّمه للمستخدم. لا يظهر مرة أخرى.</div></div>';
      toast('رمز تحقق جديد: ' + out.code);
    } catch (err){ toast(err.message); }
    return;
  }
  if (act === 'delUser'){
    const u = db.users.find(x => x.id === el.dataset.id);
    if (!u || u.role === 'owner'){ toast('لا يمكن حذف مدير النظام'); return; }
    if (!confirm('حذف حساب «'+u.name+'»؟')) return;
    try { await SYNC.deleteUser(u.id); toast('تم حذف الحساب'); }
    catch (err){ toast(err.message); }
    return;
  }
});

document.addEventListener('change', function(e){
  const t = e.target;

  if (t.id === 'attClass'){ ui.classId = t.value; renderAttendanceRows(); }
  if (t.id === 'attDate'){ ui.date = t.value || today(); renderAttendanceRows(); }
  if (t.id === 'gradeClass'){ ui.classId = t.value; renderGradesTable(); }
  if (t.id === 'gradeTerm'){ ui.term = t.value; renderGradesTable(); }
  if (t.id === 'studentFilter'){ ui.classFilter = t.value; renderStudentsTable(); }
  if (t.id === 'roleFilter'){ ui.roleFilter = t.value; renderApp(); }
  if (t.id === 'clsSubjClass'){ ui.subjectClass = t.value; renderClassSubjects(); }
  if (t.id === 'repClass'){ ui.reportClass = t.value; ui.reportStudentId = ''; renderReports(); }
  if (t.id === 'repTerm'){ ui.term = t.value; renderReports(); }
  if (t.id === 'repStudent'){ ui.reportStudentId = t.value; renderReports(); }

  if (t.classList.contains('mark')){
    const key = ui.classId + '|' + ui.term;
    db.grades[key] = db.grades[key] || {};
    db.grades[key][t.dataset.sid] = db.grades[key][t.dataset.sid] || {};
    const v = t.value.trim();
    if (v === '') delete db.grades[key][t.dataset.sid][t.dataset.subject];
    else db.grades[key][t.dataset.sid][t.dataset.subject] = Math.max(0, Math.min(100, Number(v)));
    saveDB(); updateRowAvg(t.closest('tr'));
  }

  if (t.id === 'importFile' && t.files && t.files[0]){
    const reader = new FileReader();
    reader.onload = () => {
      try{
        const data = JSON.parse(reader.result);
        if (!data || !data.school || !data.school.name || !Array.isArray(data.users)) throw new Error('bad');
        if (!confirm('استبدال البيانات الحالية ببيانات الملف؟')) return;
        db = data;
        if (!db.attendance) db.attendance = {};
        if (!db.grades) db.grades = {};
        if (!db.classSubjects) db.classSubjects = {};
        db.classes.forEach(c => { if (!Array.isArray(db.classSubjects[c])) db.classSubjects[c] = db.subjects.slice(); });
        const reg = loadJSON(REG_KEY) || {};
        reg[db.users.find(u => u.role === 'owner').email] = db.school.id || 'school';
        saveJSON(REG_KEY, reg);
        saveDB();
        const u = me();
        if (!u){ authMode = 'login'; renderAuth(); } else { ui.classId = db.classes[0] || null; renderApp(); }
        toast('تم استيراد البيانات');
      }catch(err){ toast('الملف غير صالح'); }
    };
    reader.readAsText(t.files[0]);
  }
});

document.addEventListener('input', function(e){
  const t = e.target;
  if (t.id === 'studentSearch'){ ui.q = t.value; renderStudentsTable(); }
  if (t.classList.contains('mark')) updateRowAvg(t.closest('tr'));
});

document.addEventListener('submit', async function(e){
  e.preventDefault();
  const form = e.target;

  /* ---------- إنشاء مدرسة ---------- */
  if (form.id === 'setupForm'){
    const name = form.schoolName.value.trim();
    const email = form.email.value.trim().toLowerCase();
    const p1 = form.pass.value, p2 = form.pass2.value;
    if (!name) return;
    if (p1 !== p2){ authError = 'كلمتا المرور غير متطابقتين.'; renderAuth(); return; }
    if (p1.length < 6){ authError = 'كلمة المرور قصيرة (6 أحرف على الأقل).'; renderAuth(); return; }

    try {
      const out = await SYNC.createSchool({
        schoolName: name,
        principal: form.principal.value.trim(),
        year: form.year.value.trim(),
        ownerName: form.ownerName.value.trim() || 'مدير النظام',
        email: email,
        password: p1
      });
      SYNC.saveToken(out.token);
      applySnapshot(out.db);
      ui.classId = db.classes[0]; ui.tab = 'home'; authError = '';
      renderApp();
      toast('تم إنشاء المدرسة');
    } catch (err){
      authError = err.message; renderAuth();
    }
    return;
  }

  /* ---------- تسجيل الدخول ---------- */
  if (form.id === 'loginForm'){
    const email = form.email.value.trim().toLowerCase();
    const pass = form.pass.value;
    try {
      const out = await SYNC.login(email, pass);
      SYNC.saveToken(out.token);
      applySnapshot(out.db);
      authError = ''; pendingUser = null;
      ui.classId = null; ui.tab = 'home';
      renderApp();
      toast('مرحباً ' + (out.db.me ? out.db.me.name : ''));
    } catch (err){
      if (err.status === 403 && err.body && err.body.pending){
        pendingUser = { email: email };
        authMode = 'verify'; authError = '';
        renderAuth(); toast('هذا الحساب يحتاج رمز التحقق');
        return;
      }
      authError = err.message; renderAuth();
    }
    return;
  }

  /* ---------- التحقق ---------- */
  if (form.id === 'verifyForm'){
    if (!pendingUser || !pendingUser.email){ authMode = 'login'; renderAuth(); return; }
    const code = form.code.value.trim();
    const p1 = form.pass.value, p2 = form.pass2.value;
    if (p1 !== p2){ authError = 'كلمتا المرور غير متطابقتين.'; renderAuth(); return; }
    if (p1.length < 6){ authError = 'كلمة المرور قصيرة (6 أحرف على الأقل).'; renderAuth(); return; }
    try {
      const out = await SYNC.activate(pendingUser.email, code, p1);
      SYNC.saveToken(out.token);
      applySnapshot(out.db);
      pendingUser = null; authError = '';
      ui.classId = null; ui.tab = 'home';
      renderApp();
      toast('تم تأكيد الحساب');
    } catch (err){
      authError = err.message; renderAuth();
    }
    return;
  }

  /* ---------- طالب ---------- */
  if (form.id === 'studentForm'){
    const name = form.studentName.value.trim();
    if (!name) return;
    const data = {
      name: name, number: form.studentNumber.value.trim(), classId: form.studentClass.value,
      gender: form.studentGender.value, guardian: form.studentGuardian.value.trim(), phone: form.studentPhone.value.trim()
    };
    if (ui.editingId){
      const s = db.students.find(x => x.id === ui.editingId);
      if (s) Object.assign(s, data);
      ui.editingId = null; toast('تم تحديث الطالب');
    } else {
      data.id = uid(); data.number = takeStudentNumber(); db.students.push(data); toast('تمت إضافة الطالب برقم ' + data.number);
    }
    saveDB(); renderApp(); return;
  }

  /* ---------- مستخدم جديد ---------- */
  if (form.id === 'userForm'){
    const name = form.userName.value.trim();
    const email = form.userEmail.value.trim().toLowerCase();
    const role = form.userRole.value;
    if (!name || !email) return;
    if (db.users.some(u => String(u.email).toLowerCase() === email)){ toast('هذا البريد مستخدم في هذه المدرسة'); return; }
    try {
      const out = await SYNC.createUser({
        name: name,
        email: email,
        phone: form.userPhone.value.trim(),
        role: role,
        subjects: role === 'teacher' ? Array.from(form.userSubjects.selectedOptions).map(o => o.value) : [],
        allSubjects: role === 'teacher' ? !!form.userAllSubjects.checked : false,
        classes: Array.from(form.userClasses.selectedOptions).map(o => o.value)
      });
      const box = document.getElementById('newUserBox');
      if (box) box.innerHTML = credentialsBox({ name: name, email: email, code: out.code }, out.password);
      toast('تمت إضافة المستخدم');
    } catch (err){ toast(err.message); }
    return;
  }

  /* ---------- بيانات المدرسة ---------- */
  if (form.id === 'schoolForm'){
    db.school.name = form.schoolName.value.trim() || db.school.name;
    db.school.principal = form.principal.value.trim();
    db.school.year = form.year.value.trim();
    saveDB(); renderApp(); toast('تم الحفظ');
    return;
  }
});

function credentialsBox(u, pass){
  return `<div class="okmsg" style="margin-top:14px">
    <div style="margin-bottom:6px"><b>بيانات دخول «${esc(u.name)}»</b> — سلّمها له مرة واحدة:</div>
    <div>البريد: <b dir="ltr">${esc(u.email)}</b></div>
    <div>كلمة المرور المؤقتة: <b dir="ltr">${esc(pass)}</b></div>
    <div>رمز التحقق: <b style="letter-spacing:2px">${esc(u.code || '—')}</b></div>
    <div class="hint" style="margin:6px 0 0">يدخل بكلمة المرور المؤقتة، ثم يكتب الرمز ويختار كلمة مرور خاصة به.</div>
  </div>`;
}

/* ================= التثبيت كتطبيق (PWA) ================= */
let deferredPrompt = null;
window.addEventListener('beforeinstallprompt', e => {
  e.preventDefault(); deferredPrompt = e;
  const b = document.getElementById('installBtn');
  if (b) b.classList.remove('hidden');
});
window.addEventListener('appinstalled', () => toast('تم تثبيت التطبيق'));
if ('serviceWorker' in navigator){
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  });
}

/* ================= بدء ================= */
boot();
