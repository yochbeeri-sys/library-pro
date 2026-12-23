// Sends two kinds of emails for LibraryPro, run on a schedule by
// .github/workflows/overdue-reminders.yml:
//   1. Overdue-loan reminders, batched per student, at most once every
//      REMINDER_COOLDOWN_DAYS (unless FORCE_OVERDUE=true) - mirrors the
//      in-app "תזכורת באיחור" feature but actually delivers the email
//      instead of just opening a mailto: link.
//   2. "Your reserved book is ready" notifications, sent once per
//      reservation as soon as it is seen with status 'ready'.
//
// Firebase apiKey/databaseURL below are the same public client config
// already embedded in index.html - not a secret. Gmail credentials come
// from GMAIL_USER / GMAIL_APP_PASSWORD repo secrets.
import nodemailer from 'nodemailer';

const FIREBASE_URL = 'https://orot-library-default-rtdb.firebaseio.com';
const API_KEY = 'AIzaSyAB-FR1ZJ-ODh1U-kEd8UqNKvxA_Vr92Cs';
const REMINDER_COOLDOWN_DAYS = 14;

const GMAIL_USER = process.env.GMAIL_USER;
const GMAIL_APP_PASSWORD = process.env.GMAIL_APP_PASSWORD;
const LIBRARY_ID = process.env.LIBRARY_ID || '';
const FORCE_OVERDUE = process.env.FORCE_OVERDUE === 'true';

if (!GMAIL_USER || !GMAIL_APP_PASSWORD) {
  console.error('Missing GMAIL_USER / GMAIL_APP_PASSWORD secrets - see repo settings.');
  process.exit(1);
}

let cachedAuthToken = null;
async function getAnonToken() {
  if (cachedAuthToken) return cachedAuthToken;
  const res = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=${API_KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ returnSecureToken: true }),
  });
  if (!res.ok) throw new Error('Anonymous Firebase sign-in failed: ' + res.status);
  const body = await res.json();
  cachedAuthToken = body.idToken;
  return cachedAuthToken;
}

async function fbGet(path) {
  const plainRes = await fetch(`${FIREBASE_URL}${path}.json`);
  if (plainRes.ok) return plainRes.json();
  if (plainRes.status !== 401 && plainRes.status !== 403) {
    throw new Error(`Firebase GET ${path} failed: ${plainRes.status}`);
  }
  const token = await getAnonToken();
  const authRes = await fetch(`${FIREBASE_URL}${path}.json?auth=${token}`);
  if (!authRes.ok) throw new Error(`Firebase GET ${path} failed even with auth: ${authRes.status}`);
  return authRes.json();
}

async function fbPatch(path, data) {
  const plainRes = await fetch(`${FIREBASE_URL}${path}.json`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  if (plainRes.ok) return;
  if (plainRes.status !== 401 && plainRes.status !== 403) {
    throw new Error(`Firebase PATCH ${path} failed: ${plainRes.status}`);
  }
  const token = await getAnonToken();
  const authRes = await fetch(`${FIREBASE_URL}${path}.json?auth=${token}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  if (!authRes.ok) throw new Error(`Firebase PATCH ${path} failed even with auth: ${authRes.status}`);
}

// Firebase returns either a dense array or an object keyed by push-ids,
// depending on how the data was written. Normalize to [[key, value], ...]
// so we can write back to the exact same path later either way.
export function entriesOf(obj) {
  if (!obj) return [];
  if (Array.isArray(obj)) return obj.map((v, i) => [String(i), v]).filter(([, v]) => v != null);
  return Object.entries(obj).filter(([, v]) => v != null);
}

export function daysBetween(a, b) {
  return Math.abs(new Date(b) - new Date(a)) / 86400000;
}

export function isOverdueBatchDue(lastSent, now, force, cooldownDays = REMINDER_COOLDOWN_DAYS) {
  return force || !lastSent || daysBetween(lastSent, now) >= cooldownDays;
}

// Mirrors the app's own addAct() — same {text,color,time} shape, newest
// first, capped at 50 — so an automated send shows up in the dashboard's
// "פעילות אחרונה" feed exactly like a librarian's own actions do.
async function appendActLog(libId, text, color) {
  const current = await fbGet(`/libraries/${libId}/data/actLog`);
  const list = entriesOf(current).map(([, v]) => v);
  const entry = {
    text, color,
    time: new Date().toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Jerusalem' }),
  };
  await fbPatch(`/libraries/${libId}/data`, { actLog: [entry, ...list].slice(0, 50) });
}

async function resolveLibraryId() {
  if (LIBRARY_ID) return LIBRARY_ID;
  const libs = await fbGet('/libraries');
  const ids = Object.keys(libs || {});
  if (ids.length === 1) return ids[0];
  if (ids.length === 0) throw new Error('No libraries found under /libraries.');
  throw new Error(`Multiple libraries found (${ids.join(', ')}) - set the LIBRARY_ID repo secret to pick one.`);
}

export async function main() {
  const libId = await resolveLibraryId();
  console.log('Using library:', libId);
  const data = await fbGet(`/libraries/${libId}/data`);

  const books = entriesOf(data.books).map(([k, v]) => ({ _key: k, ...v }));
  const students = entriesOf(data.students).map(([k, v]) => ({ _key: k, ...v }));
  const loans = entriesOf(data.loans).map(([k, v]) => ({ _key: k, ...v }));
  const reservations = entriesOf(data.reservations).map(([k, v]) => ({ _key: k, ...v }));
  const settings = data.settings || {};
  const school = settings.school || 'הספרייה';

  const transporter = nodemailer.createTransport({
    service: 'gmail',
    auth: { user: GMAIL_USER, pass: GMAIL_APP_PASSWORD },
  });

  let sentCount = 0;
  let studentsEmailed = 0;
  let readySent = 0;
  const now = new Date().toISOString();

  // ── Diagnostic: always compute which overdue students have no email on
  // file, regardless of the cooldown below - doesn't send anything, just
  // makes "who's missing an email" answerable from the run log (and from
  // the admin summary email below, when the batch actually goes out). ──
  const overdueNow = loans.filter(l => l.status === 'overdue');
  const byStudentNow = {};
  overdueNow.forEach(l => { (byStudentNow[l.studentId] = byStudentNow[l.studentId] || []).push(l); });
  const noEmail = Object.keys(byStudentNow)
    .map(sid => students.find(s => String(s.id) === String(sid)))
    .filter(s => s && !s.email);
  if (noEmail.length) {
    console.log(`Overdue students with NO email on file (${noEmail.length}):`, noEmail.map(s => `${s.first} ${s.last} (${s.cls || '?'})`).join(', '));
  } else {
    console.log('All overdue students have an email on file.');
  }

  // ── Part 1: overdue-loan reminders, batched per student ──
  if (isOverdueBatchDue(settings.lastOverdueReminderSent, now, FORCE_OVERDUE)) {
    const overdue = loans.filter(l => l.status === 'overdue');
    const byStudent = {};
    overdue.forEach(l => { (byStudent[l.studentId] = byStudent[l.studentId] || []).push(l); });

    for (const [sid, studentLoans] of Object.entries(byStudent)) {
      const student = students.find(s => String(s.id) === String(sid));
      if (!student || !student.email) continue;
      const lines = studentLoans.map(l => {
        const book = books.find(b => b.id === l.bookId);
        const overdueDays = Math.round(daysBetween(l.dueDate, now));
        return `- ${book?.title || '?'} (${overdueDays} ימי איחור)`;
      }).join('\n');
      const subject = `תזכורת: ספרים של ${student.first} ${student.last} שטרם הוחזרו לספריית ${school}`;
      const clsPhrase = student.cls ? ` מ${student.cls}` : '';
      const text = `שלום רב,\n\nלפי רישומי ספריית ${school}, בנכם/בתכם ${student.first} ${student.last}${clsPhrase} טרם החזיר/ה את הספרים הבאים, שמועד ההחזרה שלהם כבר עבר:\n\n${lines}\n\nנשמח אם תוכלו לעזור לו/לה להחזיר את הספרים בהקדם, כדי שגם תלמידים אחרים יוכלו ליהנות מהם.\n\nבתודה רבה,\nצוות ספריית ${school}`;
      try {
        await transporter.sendMail({ from: GMAIL_USER, to: student.email, subject, text });
        sentCount++; studentsEmailed++;
        console.log('Sent overdue reminder to', student.email);
      } catch (e) {
        console.error('Failed to send overdue reminder to', student.email, '-', e.message);
      }
    }
    await fbPatch(`/libraries/${libId}/data/settings`, { lastOverdueReminderSent: now });
    console.log(`Overdue batch: ${Object.keys(byStudent).length} students with overdue books, emailed ${studentsEmailed} (the rest have no email on file).`);
    if (studentsEmailed > 0) {
      const missingPhrase = noEmail.length ? ` (${noEmail.length} ללא אימייל שמור)` : '';
      await appendActLog(libId, `📧 נשלחו תזכורות איחור אוטומטיות ל-${studentsEmailed} תלמידים${missingPhrase}`, '#e67e22');
    }
  } else {
    console.log('Overdue batch skipped - not due yet. Last sent:', settings.lastOverdueReminderSent);
  }

  // ── Part 2: reservation-ready notifications, sent once each ──
  const ready = reservations.filter(r => r.status === 'ready' && !r.notifiedAt);
  for (const res of ready) {
    const student = students.find(s => String(s.id) === String(res.studentId));
    const book = books.find(b => b.id === res.bookId);
    if (!student || !student.email || !book) continue;
    const subject = `הספר שהוזמן עבור ${student.first} ${student.last} מוכן לאיסוף - ${school}`;
    const clsPhrase = student.cls ? ` מ${student.cls}` : '';
    const text = `שלום רב,\n\nהספר "${book.title}" שבנכם/בתכם ${student.first} ${student.last}${clsPhrase} הזמין/ה, חזר לספרייה וממתין לאיסוף.\n\nהספר יישמר עבורו/ה במשך שבוע בלבד מהיום — אנא דאגו לאסוף אותו בהקדם, אחרת ההזמנה תתבטל והספר יחזור למדף.\n\nבתודה רבה,\nצוות ספריית ${school}`;
    try {
      await transporter.sendMail({ from: GMAIL_USER, to: student.email, subject, text });
      sentCount++; readySent++;
      console.log('Sent ready-for-pickup notification to', student.email, 'for', book.title);
      await fbPatch(`/libraries/${libId}/data/reservations/${res._key}`, { notifiedAt: now });
    } catch (e) {
      console.error('Failed to send ready notification to', student.email, '-', e.message);
    }
  }
  console.log(`Reservation check: ${ready.length} ready reservation(s) pending notification this run.`);
  if (readySent > 0) {
    await appendActLog(libId, `📬 נשלחו ${readySent} הודעות "ספר מוכן לאיסוף"`, '#2980b9');
  }

  // ── Admin summary email — only when something actually went out this
  // run, so the inbox doesn't fill up with "nothing happened" emails
  // every few hours. Sent to the same Gmail account that does the
  // sending, which is the one already monitored day to day. ──
  if (studentsEmailed > 0 || readySent > 0) {
    const parts = [];
    if (studentsEmailed > 0) {
      parts.push(`📧 תזכורות איחור: נשלחו ל-${studentsEmailed} תלמידים מתוך ${Object.keys(byStudentNow).length} עם ספרים באיחור.`
        + (noEmail.length ? `\nללא אימייל שמור: ${noEmail.map(s => `${s.first} ${s.last}`).join(', ')}` : ''));
    }
    if (readySent > 0) {
      parts.push(`📬 הודעות "ספר מוכן לאיסוף": נשלחו ${readySent} הודעות.`);
    }
    const summaryText = `שלום,\n\nהרצת התזכורות האוטומטית של ${school} שלחה כעת את ההודעות הבאות:\n\n${parts.join('\n\n')}\n\nהרשומה נוספה גם ליומן הפעילות בתוכנה.`;
    try {
      await transporter.sendMail({
        from: GMAIL_USER, to: GMAIL_USER,
        subject: `סיכום תזכורות אוטומטיות — ${school}`,
        text: summaryText,
      });
      console.log('Sent admin summary email to', GMAIL_USER);
    } catch (e) {
      console.error('Failed to send admin summary email -', e.message);
    }
  }

  console.log(`Done. Total emails sent: ${sentCount}`);
}

// Only run main() when executed directly (not when imported for unit tests).
if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(e => { console.error(e); process.exit(1); });
}
