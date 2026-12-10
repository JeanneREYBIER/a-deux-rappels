// Vérifie les rappels de l'appli « À deux » et envoie les notifications push.
// Lancé toutes les 15 minutes par GitHub Actions (fichier .github/workflows/rappels.yml).
import admin from 'firebase-admin';
import webpush from 'web-push';

admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
const db = admin.firestore();
webpush.setVapidDetails('https://a-deux-max-jeanne.netlify.app', process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY);

const parseD = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };

// Même calcul que dans l'appli : dernier moment où le rappel aurait dû sonner.
function trig(t, now) {
  if (!t.notify || !t.due || !t.time || t.done) return null;
  const [h, m] = t.time.split(':').map(Number), base = parseD(t.due); base.setHours(h, m, 0, 0);
  if (now < base) return null;
  if (!t.repeat) return base;
  let d = new Date(now); d.setHours(h, m, 0, 0); if (d > now) d = addDays(d, -1);
  if (t.repeat === 'weekly') { while (d.getDay() !== base.getDay()) d = addDays(d, -1); }
  return d < base ? null : d;
}
const ringing = (t, now) => { const d = trig(t, now); return d && (!t.repeat || now - d < 20 * 3600e3); };

const now = new Date();
const households = {};
const users = await db.collection('users').get();
let sent = 0;
for (const u of users.docs) {
  const uid = u.id, { hid } = u.data();
  const subs = await db.collection(`users/${uid}/push`).get();
  if (subs.empty) continue;
  const mine = (await db.collection(`users/${uid}/tasks`).where('done', '==', false).get()).docs.map(d => d.data());
  if (hid && !households[hid]) households[hid] = (await db.collection(`households/${hid}/tasks`).where('done', '==', false).get()).docs.map(d => ({ ...d.data(), shared: true }));
  const tasks = [...mine, ...(hid ? households[hid] : [])];
  const badge = tasks.filter(t => ringing(t, now)).length;
  for (const t of tasks) {
    const d = trig(t, now);
    if (!d || now - d > 2 * 3600e3) continue; // rappels de plus de 2 h : trop tard, on ne réveille pas
    const key = `${t.id}@${d.getTime()}`.replace(/\//g, '_');
    const mark = db.doc(`users/${uid}/sent/${key}`);
    if ((await mark.get()).exists) continue;
    const payload = JSON.stringify({ title: t.shared ? 'Rappel · To-do à deux' : 'Rappel', body: t.title, tag: t.id, badge });
    for (const s of subs.docs) {
      try { await webpush.sendNotification(s.data().sub, payload, { TTL: 3600 }); sent++; }
      catch (e) { if (e.statusCode === 404 || e.statusCode === 410) await s.ref.delete(); else console.error(uid, e.statusCode, e.body); }
    }
    await mark.set({ at: now.getTime() });
  }
}
console.log(`${now.toLocaleString('fr-FR')} : ${sent} notification(s) envoyée(s).`);
process.exit(0);
