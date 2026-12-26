-- قاعدة بيانات تطبيق مدرستي
-- الصفوف والمواد تُخزَّن بالاسم، لأن التطبيق الحالي يستخدم الاسم معرّفاً.

CREATE TABLE IF NOT EXISTS schools (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  principal TEXT DEFAULT '',
  year TEXT DEFAULT '',
  next_student_number INTEGER DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  school_id TEXT NOT NULL,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  phone TEXT DEFAULT '',
  role TEXT NOT NULL,
  pass_hash TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  code TEXT DEFAULT '',
  all_subjects INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS classes (
  school_id TEXT NOT NULL,
  name TEXT NOT NULL,
  sort INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (school_id, name)
);

CREATE TABLE IF NOT EXISTS subjects (
  school_id TEXT NOT NULL,
  name TEXT NOT NULL,
  sort INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (school_id, name)
);

CREATE TABLE IF NOT EXISTS class_subjects (
  school_id TEXT NOT NULL,
  class_id TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  PRIMARY KEY (school_id, class_id, subject_id)
);

CREATE TABLE IF NOT EXISTS user_classes (
  user_id TEXT NOT NULL,
  school_id TEXT NOT NULL,
  class_id TEXT NOT NULL,
  PRIMARY KEY (user_id, class_id)
);

CREATE TABLE IF NOT EXISTS user_subjects (
  user_id TEXT NOT NULL,
  school_id TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  PRIMARY KEY (user_id, subject_id)
);

CREATE TABLE IF NOT EXISTS students (
  id TEXT PRIMARY KEY,
  school_id TEXT NOT NULL,
  class_id TEXT NOT NULL,
  number TEXT NOT NULL,
  name TEXT NOT NULL,
  gender TEXT DEFAULT '',
  guardian TEXT DEFAULT '',
  phone TEXT DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS attendance (
  school_id TEXT NOT NULL,
  class_id TEXT NOT NULL,
  date TEXT NOT NULL,
  student_id TEXT NOT NULL,
  status TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (class_id, date, student_id)
);

CREATE TABLE IF NOT EXISTS grades (
  school_id TEXT NOT NULL,
  class_id TEXT NOT NULL,
  term TEXT NOT NULL,
  student_id TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  value REAL NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (class_id, term, student_id, subject_id)
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  school_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_students_class ON students (school_id, class_id);
CREATE INDEX IF NOT EXISTS idx_att_date ON attendance (school_id, class_id, date);
CREATE INDEX IF NOT EXISTS idx_grades_class ON grades (school_id, class_id, term);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions (user_id);
