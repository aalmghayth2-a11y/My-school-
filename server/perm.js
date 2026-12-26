/* الصلاحيات — تُفحص هنا في الخادم، لا في الواجهة فقط. */

export const ROLES = {
  owner:      { label: 'مدير النظام',   tabs: ['home', 'students', 'attendance', 'grades', 'reports', 'users', 'settings'] },
  vice:       { label: 'وكيل المدرسة',  tabs: ['home', 'students', 'attendance', 'grades', 'reports', 'settings'] },
  supervisor: { label: 'مسؤول التحضير', tabs: ['home', 'attendance', 'reports'] },
  teacher:    { label: 'معلم',          tabs: ['home', 'grades', 'reports'] }
};

export const STATUSES = ['present', 'absent', 'late', 'excused'];

export function can(user, tab) {
  if (!user || !ROLES[user.role]) return false;
  return ROLES[user.role].tabs.includes(tab);
}

export function isAdmin(user) {
  return !!user && (user.role === 'owner' || user.role === 'vice');
}

/* نطاق الصفوف: المدير والوكيل كل الصفوف، غيرهما ما أُسند إليه. */
export function scopeClasses(user, allClasses, assigned) {
  if (!user) return [];
  if (isAdmin(user)) return allClasses.slice();
  return assigned.filter(c => allClasses.includes(c));
}

/* المواد التي يجوز للمستخدم قراءة درجاتها أو كتابتها. */
export function scopeSubjects(user, classSubjects, mySubjectList) {
  if (!user) return [];
  if (user.role !== 'teacher') return classSubjects.slice();
  const mine = mySubjectList.filter(Boolean);
  if (user.all_subjects || !mine.length) return classSubjects.slice();
  return classSubjects.filter(s => mine.includes(s));
}
