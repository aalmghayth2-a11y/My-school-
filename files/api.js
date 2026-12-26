/* ربط التطبيق بالخادم.
   كل حفظ يذهب إلى الخادم، وكل جهاز يقرأ نفس البيانات.
   عند انقطاع الشبكة تبقى النسخة المحلية للعرض، وتُرسل التغييرات عند عودة الاتصال. */
const SYNC = (function () {
  const TOKEN_KEY = 'madrasati.token';
  const API_KEY = 'madrasati.api';
  const QUEUE_KEY = 'madrasati.queue';

  let token = '';
  let baseline = null;
  let refreshing = null;
  let pending = false;

  function base() {
    return localStorage.getItem(API_KEY) || '';
  }

  function load() {
    token = localStorage.getItem(TOKEN_KEY) || '';
  }

  function saveToken(t) {
    token = t || '';
    if (t) localStorage.setItem(TOKEN_KEY, t);
    else localStorage.removeItem(TOKEN_KEY);
  }

  function ready() { return !!token; }

  function clone(v) { try { return JSON.parse(JSON.stringify(v)); } catch (e) { return null; } }

  async function req(path, method, body) {
    let res;
    try {
      res = await fetch(base() + path, {
        method: method || 'GET',
        headers: Object.assign(
          { 'Content-Type': 'application/json' },
          token ? { Authorization: 'Bearer ' + token } : {}
        ),
        body: body === undefined ? undefined : JSON.stringify(body)
      });
    } catch (e) {
      const err = new Error('لا يوجد اتصال بالخادم. تحقق من الشبكة.');
      err.offline = true;
      throw err;
    }
    let json = null;
    try { json = await res.json(); } catch (e) { json = null; }
    if (!res.ok) {
      const err = new Error((json && json.error) || 'رفض الخادم الطلب.');
      err.status = res.status;
      err.body = json;
      throw err;
    }
    return json;
  }

  /* ---------- الدخول ---------- */
  async function createSchool(data) {
    const out = await req('/api/schools', 'POST', data);
    baseline = clone(out.db);
    return out;
  }
  async function login(email, password) {
    const out = await req('/api/login', 'POST', { email, password });
    baseline = clone(out.db);
    return out;
  }
  async function activate(email, code, password) {
    const out = await req('/api/activate', 'POST', { email, code, password });
    baseline = clone(out.db);
    return out;
  }
  async function logout() {
    try { await req('/api/logout', 'POST'); } catch (e) {}
    saveToken('');
    baseline = null;
    localStorage.removeItem('madrasati.queue');
  }
  async function pull() {
    const out = await req('/api/snapshot');
    baseline = clone(out.db);
    return out.db;
  }

  /* ---------- إدارة المستخدمين (المدير) ---------- */
  async function createUser(data) {
    const out = await req('/api/users', 'POST', data);
    await refresh();
    return out;
  }
  async function userAction(id, action) {
    const out = await req('/api/users/' + encodeURIComponent(id), 'PATCH', { action });
    await refresh();
    return out;
  }
  async function deleteUser(id) {
    await req('/api/users/' + encodeURIComponent(id), 'DELETE');
    await refresh();
  }

  /* ---------- تحديث الشاشة من الخادم ---------- */
  function onSnapshot(snap) {
    if (typeof SYNC.applySnapshot === 'function') SYNC.applySnapshot(snap);
  }

  async function refresh() {
    if (!token) return;
    if (refreshing) return refreshing;
    refreshing = (async () => {
      try {
        const snap = await pull();
        onSnapshot(snap);
      } catch (e) {
        if (e.status === 401) saveToken('');
      } finally {
        refreshing = null;
      }
    })();
    return refreshing;
  }

  /* ---------- مقارنة النسخة السابقة بالحالية ---------- */
  function diff(prev, next) {
    const ops = [];
    if (!prev || !next || !prev.school || !next.school) return ops;

    if (prev.school.name !== next.school.name ||
        (prev.school.principal || '') !== (next.school.principal || '') ||
        (prev.school.year || '') !== (next.school.year || '')) {
      ops.push({ path: '/api/school', method: 'PATCH', body: { schoolName: next.school.name, principal: next.school.principal || '', year: next.school.year || '' } });
    }

    const prevClasses = prev.classes || [], nextClasses = next.classes || [];
    nextClasses.filter(c => !prevClasses.includes(c)).forEach(c =>
      ops.push({ path: '/api/classes', method: 'POST', body: { name: c } }));

    const prevSubs = prev.subjects || [], nextSubs = next.subjects || [];
    nextSubs.filter(s => !prevSubs.includes(s)).forEach(s =>
      ops.push({ path: '/api/subjects', method: 'POST', body: { name: s } }));

    nextClasses.forEach(c => {
      const a = (prev.classSubjects && prev.classSubjects[c]) || [];
      const b = (next.classSubjects && next.classSubjects[c]) || [];
      if (a.length !== b.length || a.some((x, i) => x !== b[i])) {
        ops.push({ path: '/api/class-subjects', method: 'PUT', body: { classId: c, subjects: b } });
      }
    });

    const prevUsers = prev.users || [], nextUsers = next.users || [];
    nextUsers.filter(u => !prevUsers.some(p => p.id === u.id)).forEach(u =>
      ops.push({ path: '/api/users', method: 'POST', body: { name: u.name, email: u.email, phone: u.phone || '', role: u.role, classes: u.classes || [], subjects: u.subjects || [], allSubjects: !!u.allSubjects } }));

    const prevSt = prev.students || [], nextSt = next.students || [];
    nextSt.forEach(s => {
      const old = prevSt.find(x => x.id === s.id);
      if (!old) {
        ops.push({ path: '/api/students', method: 'POST', body: { name: s.name, classId: s.classId, gender: s.gender || '', guardian: s.guardian || '', phone: s.phone || '' } });
        return;
      }
      if (old.name !== s.name || old.classId !== s.classId || (old.gender || '') !== (s.gender || '') ||
          (old.guardian || '') !== (s.guardian || '') || (old.phone || '') !== (s.phone || '')) {
        ops.push({ path: '/api/students/' + encodeURIComponent(s.id), method: 'PATCH', body: { name: s.name, classId: s.classId, gender: s.gender || '', guardian: s.guardian || '', phone: s.phone || '' } });
      }
    });

    /* التحضير */
    const prevAtt = prev.attendance || {}, nextAtt = next.attendance || {};
    const attKeys = new Set(Object.keys(prevAtt).concat(Object.keys(nextAtt)));
    attKeys.forEach(key => {
      const a = prevAtt[key] || {}, b = nextAtt[key] || {};
      const ids = new Set(Object.keys(a).concat(Object.keys(b)));
      const rows = [];
      ids.forEach(sid => {
        if (a[sid] === b[sid]) return;
        if (!b[sid] && !a[sid]) return;
        rows.push({ studentId: sid, status: b[sid] || null });
      });
      if (!rows.length) return;
      const parts = key.split('|');
      ops.push({ path: '/api/attendance', method: 'POST', body: { classId: parts[0], date: parts[1], rows: rows } });
    });

    /* الدرجات */
    const prevGr = prev.grades || {}, nextGr = next.grades || {};
    const gKeys = new Set(Object.keys(prevGr).concat(Object.keys(nextGr)));
    gKeys.forEach(key => {
      const a = prevGr[key] || {}, b = nextGr[key] || {};
      const sids = new Set(Object.keys(a).concat(Object.keys(b)));
      sids.forEach(sid => {
        const ga = a[sid] || {}, gb = b[sid] || {};
        const subs = new Set(Object.keys(ga).concat(Object.keys(gb)));
        subs.forEach(sub => {
          if (ga[sub] === gb[sub]) return;
          const parts = key.split('|');
          ops.push({
            path: '/api/grades', method: 'POST',
            body: { classId: parts[0], term: parts[1], studentId: sid, subjectId: sub, value: gb[sub] === undefined ? null : gb[sub] }
          });
        });
      });
    });

    /* الحذف بعد الإضافة والتعديل */
    prevSt.filter(s => !nextSt.some(n => n.id === s.id)).forEach(s =>
      ops.push({ path: '/api/students/' + encodeURIComponent(s.id), method: 'DELETE' }));
    prevUsers.filter(u => !nextUsers.some(n => n.id === u.id)).forEach(u =>
      ops.push({ path: '/api/users/' + encodeURIComponent(u.id), method: 'DELETE' }));
    prevClasses.filter(c => !nextClasses.includes(c)).forEach(c =>
      ops.push({ path: '/api/classes/' + encodeURIComponent(c), method: 'DELETE' }));
    prevSubs.filter(s => !nextSubs.includes(s)).forEach(s =>
      ops.push({ path: '/api/subjects/' + encodeURIComponent(s), method: 'DELETE' }));

    return ops;
  }

  /* يُستدعى بعد كل حفظ */
  async function afterSave(nextDb) {
    if (!token) { baseline = clone(nextDb); return; }
    if (!baseline) { baseline = clone(nextDb); return; }
    const ops = diff(baseline, nextDb);
    baseline = clone(nextDb);
    if (!ops.length) return;

    for (const op of ops) {
      try {
        await req(op.path, op.method, op.body);
      } catch (err) {
        if (typeof SYNC.onError === 'function') SYNC.onError(err);
        if (err.offline) {
          pending = true;
          try { localStorage.setItem(QUEUE_KEY, '1'); } catch (e) {}
          return;
        }
        break;
      }
    }
    if (pending) {
      pending = false;
      try { localStorage.removeItem(QUEUE_KEY); } catch (e) {}
    }
    refresh();
  }

  return {
    load, ready, saveToken, clearToken: () => saveToken(''),
    createSchool, login, activate, logout, pull, refresh,
    createUser, userAction, deleteUser,
    afterSave, diff,
    applySnapshot: null, onError: null
  };
})();

window.SYNC = SYNC;
