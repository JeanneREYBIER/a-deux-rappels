// Vérifie les rappels de l'appli « À deux » et envoie les notifications push.
// Lancé toutes les 15 minutes par GitHub Actions (fichier .github/workflows/rappels.yml).
import admin from 'firebase-admin';
import webpush from 'web-push';

admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
const db = admin.firestore();
webpush.setVapidDetails('https://a-deux-max-jeanne.netlify.app', process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY);

const parseD = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };

const pad = n => String(n).padStart(2, '0');
const ymd = d => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());

// Même calcul que dans l'appli : rappels quotidiens (jusqu'à ce que ce soit fait), 10 min avant, 1 jour avant.
function trigs(t, now) {
  const r = t.rem || {}, out = [];
  if (t.done) return out;
  if (r.daily) {
    const [h, m] = (r.dailyTime || '09:00').split(':').map(Number);
    let d = new Date(now); d.setHours(h, m, 0, 0); if (d > now) d = addDays(d, -1);
    if (d.getTime() >= (r.since || 0)) out.push({ k: 'd' + ymd(d), at: d, label: 'Rappel' });
  }
  if (t.due) {
    const base = parseD(t.due);
    if (r.b10 && t.time) {
      const [h, m] = t.time.split(':').map(Number), at = new Date(base); at.setHours(h, m - 10, 0, 0);
      if (at <= now && now - at < 3600e3) out.push({ k: 'b10' + t.due + t.time, at, label: 'Dans 10 min' });
    }
    if (r.b1d) {
      const at = addDays(base, -1);
      if (t.time) { const [h, m] = t.time.split(':').map(Number); at.setHours(h, m, 0, 0); } else at.setHours(9, 0, 0, 0);
      if (at <= now && now - at < 24 * 3600e3) out.push({ k: 'b1d' + t.due + (t.time || ''), at, label: 'Demain' });
    }
  }
  return out;
}
const ringing = (t, now) => trigs(t, now).some(x => x.k[0] !== 'd' || now - x.at < 20 * 3600e3);

const now = new Date();
const households = {}, names = {};
// On part des téléphones abonnés (sous-collections « push »), pour ne rater personne.
const pushes = await db.collectionGroup('push').get();
const uids = [...new Set(pushes.docs.map(d => d.ref.parent.parent.id))];
console.log(`Version diagnostic : ${pushes.size} téléphone(s) abonné(s) au total, ${uids.length} compte(s).`);
let sent = 0;
for (const uid of uids) {
  const u = await db.doc(`users/${uid}`).get();
  const { hid } = u.data() || {};
  const subs = await db.collection(`users/${uid}/push`).get();
  const who = (u.data() || {}).name || uid.slice(0, 6);
  if (subs.empty) { console.log(`${who} : aucun téléphone abonné (Récap > Activer les rappels)`); continue; }
  const mine = (await db.collection(`users/${uid}/tasks`).where('done', '==', false).get()).docs.map(d => d.data());
  if (hid && !households[hid]) households[hid] = (await db.collection(`households/${hid}/tasks`).where('done', '==', false).get()).docs.map(d => ({ ...d.data(), shared: true }));
  const tasks = [...mine, ...(hid ? households[hid] : [])];
  const badge = tasks.filter(t => ringing(t, now)).length;
  console.log(`${who} : ${subs.size} téléphone(s) abonné(s), ${tasks.filter(t => t.rem).length} tâche(s) avec rappel, ${badge} rappel(s) en cours`);
  // Nouvelles tâches ajoutées (ou partagées) par l'autre dans la To-do à deux
  if (hid) {
    if (!names[hid]) names[hid] = ((await db.doc(`households/${hid}`).get()).data() || {}).names || {};
    const fresh = [];
    for (const t of households[hid]) {
      const when = t.sharedAt || t.created;
      if (!t.by || t.by === uid || !when || now - when > 3 * 3600e3) continue;
      const mark = db.doc(`users/${uid}/sent/new@${String(t.id).replace(/\//g, '_')}`);
      if (!(await mark.get()).exists) fresh.push({ t, mark });
    }
    if (fresh.length) {
      const who = names[hid][fresh[0].t.by] || 'Ton copain';
      const body = fresh.length === 1 ? `${who} a ajouté : ${fresh[0].t.title}` : `${who} a ajouté ${fresh.length} tâches : ${fresh.slice(0, 4).map(f => f.t.title).join(', ')}${fresh.length > 4 ? '…' : ''}`;
      const payload = JSON.stringify({ title: 'To-do à deux', body, tag: 'new-' + fresh[0].t.id, badge });
      for (const s of subs.docs) {
        try { await webpush.sendNotification(s.data().sub, payload, { TTL: 3600 }); sent++; }
        catch (e) { if (e.statusCode === 404 || e.statusCode === 410) await s.ref.delete(); else console.error(uid, e.statusCode, e.body); }
      }
      for (const f of fresh) await f.mark.set({ at: now.getTime() });
    }
  }
  for (const t of tasks) {
    for (const x of trigs(t, now)) {
      if (now - x.at > 2 * 3600e3) continue; // plus de 2 h de retard : on ne réveille plus
      const mark = db.doc(`users/${uid}/sent/${(t.id + '@' + x.k).replace(/\//g, '_')}`);
      if ((await mark.get()).exists) continue;
      const payload = JSON.stringify({ title: t.shared ? 'To-do à deux' : 'À deux', body: `${x.label} : ${t.title}`, tag: t.id, badge });
      for (const s of subs.docs) {
        try { await webpush.sendNotification(s.data().sub, payload, { TTL: 3600 }); sent++; }
        catch (e) { if (e.statusCode === 404 || e.statusCode === 410) await s.ref.delete(); else console.error(uid, e.statusCode, e.body); }
      }
      await mark.set({ at: now.getTime() });
    }
  }
}
console.log(`${now.toLocaleString('fr-FR')} : ${sent} notification(s) envoyée(s).`);
process.exit(0);
