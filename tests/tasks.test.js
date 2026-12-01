// Étape 2 : tâches, occurrences, validation et registre de points.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.LATRIBU_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'latribu-t-'));
const app = require('../server');
const tasks = require('../lib/tasks');
const dates = require('../lib/dates');

let base;
const server = app.listen(0);
test.before(() => { base = `http://127.0.0.1:${server.address().port}/api/`; });
test.after(() => server.close());

const client = () => {
  let cookie = '';
  const jar = {};
  const call = async (p, method = 'GET', body) => {
    const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', cookie }, body: body && JSON.stringify(body) });
    for (const c of res.headers.getSetCookie()) { const [kv] = c.split(';'); jar[kv.split('=')[0]] = kv; cookie = Object.values(jar).join('; '); } // session + appareil
    return { status: res.status, data: await res.json() };
  };
  call.cookie = () => cookie;
  return call;
};

test('une semaine sur deux', () => {
  const t = { repeat: 'days', days: [1, 3], week_every: 2, week_anchor: '2026-11-16' };
  assert.ok(tasks.occursOn(t, '2026-11-16'), 'semaine d\'ancrage');
  assert.ok(!tasks.occursOn(t, '2026-11-23'), 'semaine suivante : non');
  assert.ok(tasks.occursOn(t, '2026-11-30'), 'deux semaines plus tard : oui');
  assert.ok(tasks.occursOn(t, '2026-11-18'));
  assert.ok(tasks.occursOn(t, '2026-11-02'), 'avant l\'ancrage aussi');
  assert.ok(!tasks.occursOn(t, '2026-11-09'));
  assert.ok(tasks.occursOn({ repeat: 'weekly', days: [2], week_every: 1 }, '2026-11-24'));
  assert.equal(tasks.repeatLabel({ kind: 'plan', repeat: 'weekly', days: '[2]', week_every: 2 }), 'Une semaine sur deux · Mar');
});

test('récurrences : jours, semaine, mois, date', () => {
  const lundi = '2026-11-16', mardi = '2026-11-17';
  assert.equal(dates.weekday(lundi), 1);
  assert.ok(tasks.occursOn({ repeat: 'daily' }, lundi));
  assert.ok(tasks.occursOn({ repeat: 'days', days: [1, 3, 5] }, lundi));
  assert.ok(!tasks.occursOn({ repeat: 'days', days: [1, 3, 5] }, mardi));
  assert.ok(tasks.occursOn({ repeat: 'weekly', days: [2] }, mardi));
  assert.ok(tasks.occursOn({ repeat: 'monthly', month_day: 16 }, lundi));
  assert.ok(tasks.occursOn({ repeat: 'monthly', month_day: 31 }, '2026-02-28'), 'mois court : dernier jour');
  assert.ok(!tasks.occursOn({ repeat: 'date', date: lundi }, mardi));
  assert.ok(tasks.occursOn({ repeat: 'date', date: lundi }, lundi));
});

test('cycle complet : création, déclaration, validation, points, niveau', async () => {
  const parent = client(), a = client(), b = client();
  await parent('setup', 'POST', { email: 'p@x.be', password: 'motdepasse1' });
  const ka = (await parent('kids', 'POST', { name: 'Alex', pin: '1111' })).data.id;
  const kb = (await parent('kids', 'POST', { name: 'Sam', pin: '2222' })).data.id;
  await a(`kids/${ka}/login`, 'POST', { pin: '1111' });
  await b(`kids/${kb}/login`, 'POST', { pin: '2222' });

  // validations
  assert.equal((await parent('tasks', 'POST', { title: '', points: 5, kids: [ka], repeat: 'daily' })).status, 400);
  assert.equal((await parent('tasks', 'POST', { title: 'X', points: 0, kids: [ka], repeat: 'daily' })).status, 400);
  assert.equal((await parent('tasks', 'POST', { title: 'X', points: 5, kids: [ka], repeat: 'date', date: '2020-01-01' })).status, 400);
  assert.equal((await parent('tasks', 'POST', { title: 'X', points: 5, kids: [ka], repeat: 'weekly', days: [1, 2] })).status, 400);

  // tâche libre à 250 points pour les deux enfants
  const t = await parent('tasks', 'POST', { title: 'Grand ménage', points: 250, kids: [ka, kb], repeat: 'daily', moment: 'soir', remindAt: '18:30', description: 'Tout le salon' });
  assert.equal(t.status, 201);
  const mine = (await a('me/missions')).data;
  assert.equal(mine.today.length, 1);
  assert.equal(mine.today[0].moment, 'soir');
  assert.equal(mine.today[0].label, 'Tous les jours');
  const occA = mine.today[0].id, occB = (await b('me/missions')).data.today[0].id;

  // un enfant ne peut pas déclarer la mission d'un autre, ni valider
  assert.equal((await a(`occurrences/${occB}/done`, 'POST', {})).status, 409);
  assert.equal((await a(`occurrences/${occA}/approve`, 'POST', {})).status, 403);
  assert.equal((await parent('review')).data.length, 0);

  assert.equal((await a(`occurrences/${occA}/done`, 'POST', {})).status, 200);
  assert.equal((await a(`occurrences/${occA}/done`, 'POST', {})).status, 409, 'déjà déclarée');
  const review = (await parent('review')).data;
  assert.equal(review.length, 1);
  assert.equal(review[0].kidName, 'Alex');

  // refus puis nouvelle déclaration
  assert.equal((await parent(`occurrences/${occA}/refuse`, 'POST', { note: 'Pas rangé' })).status, 200);
  const refused = (await a('me/missions')).data.today[0];
  assert.equal(refused.status, 'refused');
  assert.equal(refused.note, 'Pas rangé');
  await a(`occurrences/${occA}/done`, 'POST', {});

  const ok = await parent(`occurrences/${occA}/approve`, 'POST', {});
  assert.equal(ok.status, 200);
  assert.equal(ok.data.points, 250);
  assert.equal(ok.data.level, 3, '250 XP = niveau 3');
  assert.equal((await parent(`occurrences/${occA}/approve`, 'POST', {})).status, 409, 'pas de double validation');

  const me = (await a('me')).data;
  assert.deepEqual([me.points, me.xp, me.level, me.xpInLevel], [250, 250, 3, 50]);

  // pénalité plafonnée au solde, XP intacte ; bonus libre
  const pen = await parent(`kids/${ka}/adjust`, 'POST', { delta: -1000, label: 'Écran en cachette' });
  assert.equal(pen.data.applied, -250);
  assert.equal(pen.data.points, 0);
  assert.equal(pen.data.xp, 250);
  assert.equal((await parent(`kids/${ka}/adjust`, 'POST', { delta: 0 })).status, 400);
  assert.equal((await parent(`kids/${ka}/adjust`, 'POST', { delta: 7 })).data.points, 7);

  const hist = (await a('me/history')).data;
  assert.deepEqual(hist.map((h) => h.delta), [7, -250, 250]);
  assert.equal((await parent(`kids/${ka}/history`)).data.length, 3);
  assert.equal((await b('kids')).status, 403);

  // annulation de la validation : points repris, mission à nouveau « à valider »
  const hp = (await parent(`kids/${ka}/history`)).data;
  const taskLine = hp.find((x) => x.type === 'task');
  assert.equal(taskLine.detail.title.length > 0, true);
  assert.equal((await parent(`kids/${ka}/history/${taskLine.id}/cancel`, 'POST')).status, 409, 'solde actuel 7 < 250');
  await parent(`kids/${ka}/adjust`, 'POST', { delta: 300, label: 'Remise à niveau' });
  const rc = await parent(`kids/${ka}/history/${taskLine.id}/cancel`, 'POST');
  assert.equal(rc.status, 200);
  assert.equal(rc.data.points, 57);
  assert.equal((await parent(`occurrences/${occA}/approve`, 'POST', {})).status, 200, 'revalidable après annulation');

  // modification : points changés, occurrence du jour régénérée
  assert.equal((await parent(`tasks/${t.data.id}`, 'PUT', { title: 'Grand ménage', points: 40, kids: [kb], repeat: 'daily' })).status, 200);
  assert.equal((await b('me/missions')).data.today[0].points, 40);
  assert.equal((await a('me/missions')).data.today.length, 1, 'la validée de Alex reste visible');
  assert.equal((await parent(`tasks/${t.data.id}`, 'DELETE')).status, 200);
  assert.equal((await b('me/missions')).data.today.length, 0);
});

test('mission ouverte : le premier arrivé la verrouille ; date précise à venir', async () => {
  const parent = client(), a = client(), b = client();
  await parent('login', 'POST', { email: 'p@x.be', password: 'motdepasse1' });
  const ks = (await parent('kids')).data;
  await a(`kids/${ks[0].id}/login`, 'POST', { pin: '1111' });
  await b(`kids/${ks[1].id}/login`, 'POST', { pin: '2222' });
  await parent('tasks', 'POST', { title: 'Laver la voiture', points: 25, kind: 'open' });
  const open = (await a('me/missions')).data.open;
  assert.equal(open.length, 1);
  assert.equal((await a(`occurrences/${open[0].id}/claim`, 'POST', {})).status, 200);
  assert.equal((await b(`occurrences/${open[0].id}/claim`, 'POST', {})).status, 409);
  assert.equal((await b('me/missions')).data.open.length, 0);
  assert.equal((await a('me/missions')).data.today.length, 1);

  const future = new Date(Date.now() + 5 * 864e5).toISOString().slice(0, 10);
  assert.equal((await parent('tasks', 'POST', { title: 'Garder', points: 15, kids: [ks[1].id], repeat: 'date', date: future })).status, 201);
  const up = (await b('me/missions')).data.upcoming;
  assert.equal(up.length, 1);
  assert.equal(up[0].dueDate, future);
});

test('deux axes : planifiée/ouverte x enfants choisis/non attribuée', async () => {
  const parent = client(), a = client(), b = client();
  await parent('login', 'POST', { email: 'p@x.be', password: 'motdepasse1' });
  const ks = (await parent('kids')).data;
  await a(`kids/${ks[0].id}/login`, 'POST', { pin: '1111' });
  await b(`kids/${ks[1].id}/login`, 'POST', { pin: '2222' });
  const mine = async (c, title) => { const m = (await c('me/missions')).data; return { today: m.today.filter((o) => o.title === title), open: m.open.filter((o) => o.title === title) }; };

  // planifiée + non attribuée : une occurrence libre aujourd'hui, un seul enfant la prend, une seule occurrence par jour
  assert.equal((await parent('tasks', 'POST', { title: 'Sortir les poubelles', points: 10, kids: [], repeat: 'daily', moment: 'soir' })).status, 201);
  tasks.invalidate();
  const free = (await mine(a, 'Sortir les poubelles')).open;
  assert.equal(free.length, 1, 'visible par les deux enfants, une seule occurrence');
  assert.equal((await mine(b, 'Sortir les poubelles')).open.length, 1);
  assert.equal((await b(`occurrences/${free[0].id}/claim`, 'POST', {})).status, 200);
  assert.equal((await mine(a, 'Sortir les poubelles')).open.length, 0, 'prise par l\'autre');
  assert.equal((await mine(b, 'Sortir les poubelles')).today.length, 1);
  tasks.invalidate(); tasks.generate();
  assert.equal((await mine(a, 'Sortir les poubelles')).open.length, 0, 'pas recréée après la prise');

  // ouverte + enfants choisis : sans date, une occurrence par enfant, jamais manquée
  assert.equal((await parent('tasks', 'POST', { title: 'Ranger le garage', points: 30, kind: 'open', kids: [ks[0].id, ks[1].id] })).status, 201);
  assert.equal((await mine(a, 'Ranger le garage')).today.length, 1);
  assert.equal((await mine(b, 'Ranger le garage')).today.length, 1);
  assert.equal((await mine(a, 'Ranger le garage')).open.length, 0, 'attribuée : pas à prendre');
  const t = (await parent('tasks')).data.find((x) => x.title === 'Ranger le garage');
  assert.equal(t.kind, 'open'); assert.equal(t.repeat, null); assert.equal(t.moment, null); assert.equal(t.unassigned, false);

  // ouverte + enfant retiré à la modification : seule l'occurrence encore à faire disparaît
  assert.equal((await parent(`tasks/${t.id}`, 'PUT', { title: 'Ranger le garage', points: 30, kids: [ks[0].id] })).status, 200);
  assert.equal((await mine(b, 'Ranger le garage')).today.length, 0);
  assert.equal((await mine(a, 'Ranger le garage')).today.length, 1);

  // enfant inconnu refusé
  assert.equal((await parent('tasks', 'POST', { title: 'X', points: 5, kids: [9999], repeat: 'daily' })).status, 400);
});

test('sous-tâches : cochées par l\'enfant, exigées avant « fait », visibles à la validation', async () => {
  const stepsApp = tasks.clean({ title: 'Cuisine', points: 5, kids: [], repeat: 'daily', steps: ['A', ' ', 'B'] });
  assert.deepEqual(stepsApp.steps.map((s) => s.label), ['A', 'B']);
  assert.throws(() => tasks.clean({ title: 'X', points: 1, repeat: 'daily', steps: 'a' }));
  assert.throws(() => tasks.clean({ title: 'X', points: 1, repeat: 'daily', steps: Array(13).fill('a') }));

  const kidA = require('../lib/db').db.prepare("INSERT INTO kids (name, age, pin_hash, palette, created_at) VALUES ('Zoé', 8, 'x', 0, 1)").run().lastInsertRowid;
  const id = tasks.create({ title: 'Ranger la cuisine', points: 5, kind: 'open', kids: [Number(kidA)], steps: ['Lave-vaisselle', 'Plan de travail'] });
  const mission = tasks.forKid(Number(kidA)).today.find((o) => o.taskId === id);
  assert.equal(mission.steps.length, 2);
  assert.throws(() => tasks.declare(Number(kidA), mission.id), /sous-tâches/);
  tasks.toggleStep(Number(kidA), mission.id, mission.steps[0].id, true);
  assert.throws(() => tasks.declare(Number(kidA), mission.id), /sous-tâches/);
  tasks.toggleStep(Number(kidA), mission.id, mission.steps[1].id, true);
  tasks.toggleStep(Number(kidA), mission.id, mission.steps[1].id, false);
  tasks.toggleStep(Number(kidA), mission.id, mission.steps[1].id, true);
  // une étape d'une autre tâche est refusée
  assert.throws(() => tasks.toggleStep(Number(kidA), mission.id, 999999, true), /introuvable/);
  tasks.declare(Number(kidA), mission.id);
  assert.deepEqual(tasks.review().find((o) => o.id === mission.id).steps.map((s) => s.checked), [true, true]);
  // modification : l'id d'une étape conservée garde sa case cochée
  const t = tasks.list().find((x) => x.id === id);
  tasks.update(id, { ...t, steps: [{ id: t.steps[0].id, label: 'Lave-vaisselle vidé' }] });
  const after = tasks.review().find((o) => o.id === mission.id);
  assert.deepEqual(after.steps.map((s) => [s.label, s.checked]), [['Lave-vaisselle vidé', true]]);
});

test('sous-tâches avec points par sous-tâche : seules les validées rapportent', () => {
  const { db } = require('../lib/db');
  const points = require('../lib/points');
  const kid = Number(db.prepare("INSERT INTO kids (name, age, pin_hash, palette, created_at) VALUES ('Léo', 9, 'x', 0, 1)").run().lastInsertRowid);
  assert.throws(() => tasks.clean({ title: 'X', repeat: 'daily', stepsMode: 'each', steps: [{ label: 'a' }] }), /Points de chaque/);
  assert.throws(() => tasks.clean({ title: 'X', repeat: 'daily', stepsMode: 'each', steps: [] }), /au moins une/);
  const id = tasks.create({ title: 'Cuisine', kind: 'open', kids: [kid], stepsMode: 'each', points: 999,
    steps: [{ label: 'A', points: 2 }, { label: 'B', points: 3 }, { label: 'C', points: 5 }] });
  assert.equal(tasks.list().find((t) => t.id === id).points, 10, 'total = somme des sous-tâches');
  const m = tasks.forKid(kid).today.find((o) => o.taskId === id);
  assert.equal(m.stepsMode, 'each');
  assert.throws(() => tasks.declare(kid, m.id), /au moins une/);
  tasks.toggleStep(kid, m.id, m.steps[0].id, true);
  tasks.toggleStep(kid, m.id, m.steps[1].id, true);
  tasks.declare(kid, m.id); // pas besoin de tout cocher
  assert.throws(() => tasks.approve(m.id, []), /Aucune/, 'rien de validé : il faut refuser'); // la liste vide ne valide rien
  const before = points.summary(kid).points;
  const out = tasks.approve(m.id, [m.steps[1].id]); // le parent ne valide que B
  assert.equal(out.earned, 3);
  assert.equal(points.summary(kid).points - before, 3);
  const done = tasks.forKid(kid).today.find((o) => o.id === m.id);
  assert.deepEqual(done.steps.map((s) => s.approved), [false, true, false]);
  assert.equal(done.points, 3);

  // Bonus si toutes les sous-tâches sont validées.
  const id2 = tasks.create({ title: 'Cuisine+', kind: 'open', kids: [kid], stepsMode: 'each', stepsBonus: 4, steps: [{ label: 'A', points: 2 }, { label: 'B', points: 3 }] });
  assert.equal(tasks.list().find((t) => t.id === id2).points, 9, 'total possible = sous-tâches + bonus');
  const m2 = tasks.forKid(kid).today.find((o) => o.taskId === id2);
  m2.steps.forEach((s) => tasks.toggleStep(kid, m2.id, s.id, true));
  tasks.declare(kid, m2.id);
  assert.equal(tasks.approve(m2.id).earned, 9);
  const id3 = tasks.create({ title: 'Cuisine++', kind: 'open', kids: [kid], stepsMode: 'each', stepsBonus: 4, steps: [{ label: 'A', points: 2 }, { label: 'B', points: 3 }] });
  const m3 = tasks.forKid(kid).today.find((o) => o.taskId === id3);
  m3.steps.forEach((s) => tasks.toggleStep(kid, m3.id, s.id, true));
  tasks.declare(kid, m3.id);
  assert.equal(tasks.approve(m3.id, [m3.steps[0].id]).earned, 2, 'une sous-tâche écartée : pas de bonus');
});

test('tâche ouverte renouvelable : de retour le lendemain ou le lundi suivant', () => {
  const { db } = require('../lib/db');
  const kid = Number(db.prepare("INSERT INTO kids (name, age, pin_hash, palette, created_at) VALUES ('Nao', 9, 'x', 0, 1)").run().lastInsertRowid);
  const day = tasks.create({ title: 'Cuisiner', kind: 'open', kids: [], reopen: 'week', points: 50 });
  const open = () => tasks.forKid(kid).open.find((o) => o.taskId === day);
  const occ = open();
  assert.match(occ.label, /renouvelée chaque semaine/);
  tasks.claim(kid, occ.id); tasks.declare(kid, occ.id); tasks.approve(occ.id);
  assert.equal(open(), undefined, 'pas redisponible le jour même');
  const next = db.prepare("SELECT * FROM occurrences WHERE task_id = ? AND status = 'todo'").get(day);
  assert.equal(next.kid_id, null);
  assert.equal(dates.weekday(next.due_date), 1, 'le lundi suivant');
  assert.ok(next.due_date > dates.today());

  const daily = tasks.create({ title: 'Plat du jour', kind: 'open', kids: [], reopen: 'day', points: 20 });
  const o2 = tasks.forKid(kid).open.find((o) => o.taskId === daily);
  tasks.claim(kid, o2.id); tasks.declare(kid, o2.id); tasks.approve(o2.id);
  assert.equal(db.prepare("SELECT due_date FROM occurrences WHERE task_id = ? AND status = 'todo'").get(daily).due_date, dates.addDays(dates.today(), 1));
  // sans renouvellement : rien de nouveau
  const once = tasks.create({ title: 'Une fois', kind: 'open', kids: [], points: 5 });
  const o3 = tasks.forKid(kid).open.find((o) => o.taskId === once);
  tasks.claim(kid, o3.id); tasks.declare(kid, o3.id); tasks.approve(o3.id);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM occurrences WHERE task_id = ? AND status = 'todo'").get(once).n, 0);
  assert.throws(() => tasks.clean({ title: 'X', points: 1, repeat: 'daily', goalCount: 9, goalBonus: 5 }), /de 1 à 7/);
});

test('objectif de la semaine : bonus une seule fois quand N validations sont atteintes', () => {
  const { db } = require('../lib/db');
  const points = require('../lib/points');
  const kid = Number(db.prepare("INSERT INTO kids (name, age, pin_hash, palette, created_at) VALUES ('Ari', 14, 'x', 0, 1)").run().lastInsertRowid);
  const id = tasks.create({ title: 'Douche', kids: [kid], repeat: 'daily', points: 10, goalCount: 4, goalBonus: 25 });
  const today = dates.today(), ws = dates.weekStart(today);
  const others = [0, 1, 2, 3, 4, 5, 6].map((i) => dates.addDays(ws, i)).filter((d) => d !== today);
  for (const d of others.slice(0, 3)) db.prepare("INSERT OR REPLACE INTO occurrences (task_id, kid_id, due_date, status, points) VALUES (?, ?, ?, 'done', 10)").run(id, kid, d);
  const occ = tasks.forKid(kid).today.find((o) => o.taskId === id);
  tasks.declare(kid, occ.id);
  const before = points.summary(kid).points;
  const r = tasks.approve(occ.id);
  assert.equal(r.goalBonus, 25);
  assert.equal(points.summary(kid).points - before, 10 + 25 + r.awarded.reduce((n, a) => n + a.points, 0), 'tâche + objectif (+ bonus de série éventuel)');
  // pas de second bonus la même semaine
  db.prepare("INSERT OR REPLACE INTO occurrences (task_id, kid_id, due_date, status, points) VALUES (?, ?, ?, 'done', 10)").run(id, kid, others[3]);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM goal_awards WHERE kid_id = ?').get(kid).n, 1);
});

test('envoi tardif : la mission d\'hier reste envoyable le lendemain ; relances aux enfants', async () => {
  const { db } = require('../lib/db');
  const push = require('../lib/push');
  const kid = Number(db.prepare("INSERT INTO kids (name, age, pin_hash, palette, created_at) VALUES ('Tard', 9, 'x', 0, 1)").run().lastInsertRowid);
  const id = tasks.create({ title: 'Rituel tardif', kids: [kid], repeat: 'daily', stepsMode: 'each', points: 1, steps: [{ label: 'a', points: 5 }, { label: 'b', points: 5 }] });
  const yesterday = dates.addDays(dates.today(), -1);
  const occ = Number(db.prepare("INSERT INTO occurrences (task_id, kid_id, due_date, status, points) VALUES (?, ?, ?, 'todo', 10)").run(id, kid, yesterday).lastInsertRowid);
  const step = db.prepare('SELECT id FROM task_steps WHERE task_id = ? ORDER BY id').get(id).id;
  db.prepare('INSERT INTO occurrence_steps (occurrence_id, step_id, checked_at) VALUES (?, ?, ?)').run(occ, step, Date.now());
  const status = () => db.prepare('SELECT status FROM occurrences WHERE id = ?').get(occ).status;
  const late = () => tasks.forKid(kid).late.map((o) => o.id);

  tasks.setLateMode('day');
  assert.deepEqual(late(), [occ], 'toute la journée du lendemain : encore à envoyer');
  assert.equal(status(), 'todo');
  // relances : le soir (aujourd'hui, rien de commencé) et le lendemain matin (hier commencé)
  const sent = await push.tick({ date: dates.today(), minutes: 8 * 60 });
  assert.ok(sent.some((s) => s.title === 'Hier à envoyer' && s.to === `kid:${kid}`));
  assert.deepEqual((await push.tick({ date: dates.today(), minutes: 8 * 60 })).filter((s) => s.title === 'Hier à envoyer'), [], 'une seule fois');
  tasks.declare(kid, occ); // envoyée le lendemain : acceptée
  assert.equal(status(), 'wait');
  assert.equal(tasks.approve(occ).earned, 5, 'validée normalement');

  db.prepare("UPDATE occurrences SET status = 'todo' WHERE id = ?").run(occ);
  tasks.setLateMode('none');
  assert.deepEqual(late(), [], 'sans envoi tardif : plus rien d\'hier');
  assert.equal(status(), 'missed');
  db.prepare("UPDATE occurrences SET status = 'todo' WHERE id = ?").run(occ);
  tasks.setLateMode('noon');
  const noonPassed = dates.nowMinutes() >= 12 * 60;
  assert.equal(late().length, noonPassed ? 0 : 1, 'jusqu\'à midi : fermée à midi');
  assert.throws(() => tasks.setLateMode('jamais'));

  // relance du soir : mission du jour commencée mais pas envoyée
  const today = dates.today();
  const occT = Number(db.prepare("INSERT OR REPLACE INTO occurrences (task_id, kid_id, due_date, status, points) VALUES (?, ?, ?, 'todo', 10)").run(id, kid, today).lastInsertRowid);
  db.prepare('INSERT INTO occurrence_steps (occurrence_id, step_id, checked_at) VALUES (?, ?, ?)').run(occT, step, Date.now());
  const evening = await push.tick({ date: today, minutes: 19 * 60 + 30 });
  assert.ok(evening.some((s) => s.title === 'Missions commencées' && s.to === `kid:${kid}`));
  tasks.setLateMode('noon');
});

test('validation : le parent peut valider une sous-tâche faite mais oubliée par l\'enfant', () => {
  const { db } = require('../lib/db');
  const kid = Number(db.prepare("INSERT INTO kids (name, age, pin_hash, palette, created_at) VALUES ('Oubli', 9, 'x', 0, 1)").run().lastInsertRowid);
  const id = tasks.create({ title: 'Oubli', kind: 'open', kids: [kid], stepsMode: 'each', stepsBonus: 4, steps: [{ label: 'A', points: 5 }, { label: 'B', points: 5 }, { label: 'C', points: 5 }] });
  const m = tasks.forKid(kid).today.find((o) => o.taskId === id);
  tasks.toggleStep(kid, m.id, m.steps[0].id, true);
  tasks.declare(kid, m.id); // l'enfant n'a coché que A
  const r = tasks.approve(m.id, m.steps.map((s) => s.id)); // le parent ajoute B et C : tout est fait, bonus compris
  assert.equal(r.earned, 15 + 4);
  const done = tasks.forKid(kid).today.find((o) => o.id === m.id);
  assert.deepEqual(done.steps.map((s) => s.approved), [true, true, true]);
});

test('mission non attribuée : prise, visible par le parent, rendue ou libérée', async () => {
  const parent = client(), a = client(), b = client();
  await parent('login', 'POST', { email: 'p@x.be', password: 'motdepasse1' });
  const ka = (await parent('kids', 'POST', { name: 'Rel A', pin: '1111' })).data.id;
  const kb = (await parent('kids', 'POST', { name: 'Rel B', pin: '2222' })).data.id;
  await a(`kids/${ka}/login`, 'POST', { pin: '1111' });
  await b(`kids/${kb}/login`, 'POST', { pin: '2222' });
  await parent('tasks', 'POST', { title: 'Sortir les poubelles', points: 10, kind: 'open', kids: [] });
  const mm = await a('me/missions'); assert.equal(mm.status, 200, JSON.stringify(mm.data));
  const open = mm.data.open;
  const id = open.find((o) => o.title === 'Sortir les poubelles').id;
  assert.equal((await a(`occurrences/${id}/claim`, 'POST', {})).status, 200);
  const c = (await parent('claimed')).data.find((x) => x.id === id);
  assert.equal(c.kidId, ka);
  assert.equal((await b(`occurrences/${id}/release`, 'POST', {})).status, 409, 'un autre enfant ne peut pas la rendre');
  assert.equal((await a(`occurrences/${id}/release`, 'POST', {})).status, 200);
  assert.ok((await b('me/missions')).data.open.some((o) => o.id === id), 'de nouveau à prendre');
  await b(`occurrences/${id}/claim`, 'POST', {});
  assert.equal((await parent(`occurrences/${id}/free`, 'POST', {})).status, 200);
  assert.equal((await parent('claimed')).data.some((x) => x.id === id), false);
  // une fois envoyée, plus de libération
  await a(`occurrences/${id}/claim`, 'POST', {});
  await a(`occurrences/${id}/done`, 'POST', {});
  assert.equal((await parent(`occurrences/${id}/free`, 'POST', {})).status, 409);
});

test('mission non attribuée « pour tous » : chacun a sa copie, le parent voit tout le monde', async () => {
  const parent = client(), a = client(), b = client();
  await parent('login', 'POST', { email: 'p@x.be', password: 'motdepasse1' });
  const ka = (await parent('kids', 'POST', { name: 'All A', pin: '1111' })).data.id;
  const kb = (await parent('kids', 'POST', { name: 'All B', pin: '2222' })).data.id;
  await a(`kids/${ka}/login`, 'POST', { pin: '1111' });
  await b(`kids/${kb}/login`, 'POST', { pin: '2222' });
  const t = await parent('tasks', 'POST', { title: 'Ranger le garage', points: 20, kind: 'open', kids: [], claimMode: 'all' });
  assert.equal(t.status, 201);
  const find = async (c) => (await c('me/missions')).data.open.find((o) => o.title === 'Ranger le garage');
  const id = (await find(a)).id;
  assert.equal((await a(`occurrences/${id}/claim`, 'POST', {})).status, 200);
  assert.equal(await find(a), undefined, 'masquée pour qui l\'a prise');
  const forB = await find(b);
  assert.ok(forB, 'toujours disponible pour l\'autre');
  assert.deepEqual(forB.takenBy, ['All A']);
  assert.equal((await b(`occurrences/${forB.id}/claim`, 'POST', {})).status, 200);
  assert.equal((await a(`occurrences/${id}/claim`, 'POST', {})).status, 409);
  const mine = (await a('me/missions')).data.today.find((o) => o.title === 'Ranger le garage');
  assert.equal(mine.points, 20);
  assert.equal((await parent('claimed')).data.filter((x) => x.title === 'Ranger le garage').length, 2);
  // rendre = supprimer sa copie, la mission reste pour l'autre et redevient disponible pour soi
  assert.equal((await a(`occurrences/${mine.id}/release`, 'POST', {})).status, 200);
  assert.ok(await find(a));
  assert.equal((await parent('claimed')).data.filter((x) => x.title === 'Ranger le garage').length, 1);
});

test('bonus d\'équipe : versé une fois, quand tous les enfants ont validé', async () => {
  const parent = client(), a = client(), b = client();
  await parent('login', 'POST', { email: 'p@x.be', password: 'motdepasse1' });
  const all = (await parent('kids')).data;
  // les autres enfants des tests précédents sont retirés pour ne garder que deux participants
  for (const k of all) await parent(`kids/${k.id}`, 'DELETE');
  const ka = (await parent('kids', 'POST', { name: 'Eq A', pin: '1111' })).data.id;
  const kb = (await parent('kids', 'POST', { name: 'Eq B', pin: '2222' })).data.id;
  await a(`kids/${ka}/login`, 'POST', { pin: '1111' });
  await b(`kids/${kb}/login`, 'POST', { pin: '2222' });
  await parent('tasks', 'POST', { title: 'Grand rangement', points: 10, kind: 'open', kids: [], claimMode: 'all', teamBonus: 15 });
  const find = async (c) => (await c('me/missions')).data.open.find((o) => o.title === 'Grand rangement');
  await a(`occurrences/${(await find(a)).id}/claim`, 'POST', {});
  await b(`occurrences/${(await find(b)).id}/claim`, 'POST', {});
  const mine = async (c) => (await c('me/missions')).data.today.find((o) => o.title === 'Grand rangement').id;
  const ia = await mine(a), ib = await mine(b);
  await a(`occurrences/${ia}/done`, 'POST', {});
  await b(`occurrences/${ib}/done`, 'POST', {});
  const r1 = await parent(`occurrences/${ia}/approve`, 'POST', {});
  assert.equal(r1.data.team, null, 'pas encore : l\'autre n\'est pas validé');
  assert.equal((await a('me')).data.points, 10);
  const r2 = await parent(`occurrences/${ib}/approve`, 'POST', {});
  assert.equal(r2.data.team.points, 15);
  assert.equal((await a('me')).data.points, 25);
  assert.equal((await b('me')).data.points, 25);
  assert.ok((await parent(`kids/${ka}/history`)).data.some((h) => h.type === 'team' && h.delta === 15));
}); 

test('missions disponibles (vue parent)', async () => {
  const parent = client();
  await parent('login', 'POST', { email: 'p@x.be', password: 'motdepasse1' });
  await parent('tasks', 'POST', { title: 'Arroser les plantes', points: 5, kind: 'open', kids: [], claimMode: 'one' });
  const av = (await parent('available')).data;
  assert.ok(av.some((o) => o.title === 'Arroser les plantes' && o.takenBy.length === 0));
});

test('une semaine sur deux : création par l\'API, libellé et ancrage', async () => {
  const parent = client();
  await parent('login', 'POST', { email: 'p@x.be', password: 'motdepasse1' });
  const bad = await parent('tasks', 'POST', { title: 'X', points: 5, kind: 'plan', repeat: 'weekly', days: [3], weekEvery: 9, kids: [] });
  assert.equal(bad.status, 400);
  const ok = await parent('tasks', 'POST', { title: 'Poubelles vertes', points: 5, kind: 'plan', repeat: 'weekly', days: [3], weekEvery: 2, weekAnchor: '2026-11-18', kids: [] });
  assert.equal(ok.status, 201);
  const t = (await parent('tasks')).data.find((x) => x.title === 'Poubelles vertes');
  assert.equal(t.weekEvery, 2);
  assert.equal(t.weekAnchor, '2026-11-16', 'ramené au lundi');
  assert.equal(t.label, 'Une semaine sur deux · Mer');
});

test('mission non attribuée planifiée : plus à prendre le lendemain de son jour', async () => {
  const { db } = require('../lib/db');
  const parent = client();
  await parent('login', 'POST', { email: 'p@x.be', password: 'motdepasse1' });
  const t = (await parent('tasks', 'POST', { title: 'Poubelles d\'hier', points: 5, kind: 'plan', repeat: 'daily', kids: [] })).data;
  await parent('available');
  const today = dates.today();
  db.prepare("UPDATE occurrences SET due_date = ? WHERE task_id = ?").run(dates.addDays(today, -1), t.id);
  assert.equal((await parent('available')).data.some((o) => o.title === 'Poubelles d\'hier' && o.dueDate < today), false);
});

test('voir comme : les actions de l\'enfant sont simulées (vraies règles) mais jamais enregistrées', async () => {
  const parent = client();
  await parent('login', 'POST', { email: 'p@x.be', password: 'motdepasse1' });
  const kid = (await parent('kids', 'POST', { name: 'Simu', pin: '4242' })).data.id;
  await parent('tasks', 'POST', { title: 'Mission simulée', points: 30, kind: 'plan', repeat: 'daily', kids: [kid] });
  const view = async (p, method = 'GET', body) => {
    const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', cookie: parent.cookie(), 'X-View-As': String(kid) }, body: body && JSON.stringify(body) });
    return { status: res.status, data: await res.json() };
  };
  const m = (await view('me/missions')).data.today.find((o) => o.title === 'Mission simulée');
  const r = await view(`occurrences/${m.id}/done`, 'POST', {});
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const after = (await view('me/missions')).data.today.find((o) => o.title === 'Mission simulée');
  assert.equal(after.status, 'todo', 'rien n\'est enregistré');
  assert.equal((await parent('review')).data.some((o) => o.title === 'Mission simulée'), false);
  // les règles s'appliquent : mission d'un autre enfant, action non simulable
  assert.equal((await view(`occurrences/999999/done`, 'POST', {})).status, 409);
  assert.equal((await view('kids', 'POST', { name: 'X', pin: '1234' })).status, 403);
  assert.equal((await view('push/test', 'POST', {})).status, 403);
  assert.equal((await parent('kids')).data.some((k) => k.name === 'X'), false);
});

test('tâche en avant : objectif, série, bonus tous les N de suite et encouragement', async () => {
  const { db } = require('../lib/db');
  const parent = client(), a = client();
  await parent('login', 'POST', { email: 'p@x.be', password: 'motdepasse1' });
  const k = (await parent('kids', 'POST', { name: 'Focus', pin: '5151' })).data.id;
  await a(`kids/${k}/login`, 'POST', { pin: '5151' });
  const t = (await parent('tasks', 'POST', { title: 'Ranger son cartable', points: 10, kind: 'plan', repeat: 'daily', kids: [k] })).data.id;
  const other = (await parent('tasks', 'POST', { title: 'Autre tâche', points: 5, kind: 'plan', repeat: 'daily', kids: [] })).data.id;
  assert.equal((await parent(`kids/${k}/focus`, 'PUT', { taskId: other })).status, 400, 'tâche non attribuée à l\'enfant');
  assert.equal((await parent(`kids/${k}/focus`, 'PUT', { taskId: t, bonusEvery: 2 })).status, 400, 'bonus incomplet');
  const f = await parent(`kids/${k}/focus`, 'PUT', { taskId: t, goal: 'Le faire seul, sans rappel', cheers: 'Top !\nChampion', bonusEvery: 2, bonusPoints: 7 });
  assert.equal(f.status, 200);
  assert.deepEqual(f.data.cheers, ['Top !', 'Champion']);
  const mine = (await a('me/missions')).data.today;
  assert.equal(mine[0].title, 'Ranger son cartable', 'en tête de liste');
  assert.equal(mine[0].focus.goal, 'Le faire seul, sans rappel');
  // jour 1 (hier) validé, jour 2 (aujourd'hui) validé => 2 de suite => bonus
  const today = dates.today();
  const occ = mine[0].id;
  db.prepare("INSERT INTO occurrences (task_id, kid_id, due_date, points, status) VALUES (?, ?, ?, 10, 'done')").run(t, k, dates.addDays(today, -1));
  await a(`occurrences/${occ}/done`, 'POST', {});
  const r = await parent(`occurrences/${occ}/approve`, 'POST', {});
  assert.equal(r.data.focus.streak, 2);
  assert.equal(r.data.focus.bonus, 7);
  assert.equal((await a('me')).data.points, 17);
  const done = (await a('me/missions')).data.today.find((o) => o.id === occ);
  assert.ok(['Top !', 'Champion'].some((c) => done.cheer.endsWith(c)), done.cheer);
  assert.ok((await parent(`kids/${k}/history`)).data.some((h) => h.type === 'focus' && h.delta === 7));
  assert.equal((await parent('kids')).data.find((x) => x.id === k).focus.streak, 2);
  assert.equal((await parent(`kids/${k}/focus`, 'DELETE')).status, 200);
});

test('validation avec commentaire : l\'enfant le relit sur sa mission', async () => {
  const parent = client(), a = client();
  await parent('login', 'POST', { email: 'p@x.be', password: 'motdepasse1' });
  const k = (await parent('kids', 'POST', { name: 'Com', pin: '7373' })).data.id;
  await a(`kids/${k}/login`, 'POST', { pin: '7373' });
  await parent('tasks', 'POST', { title: 'Ranger la salle de bain', points: 0, kind: 'plan', repeat: 'daily', kids: [k], stepsMode: 'each', steps: [{ label: 'Serviettes', points: 5 }, { label: 'Lavabo', points: 5 }] });
  const m = (await a('me/missions')).data.today.find((o) => o.title === 'Ranger la salle de bain');
  await a(`occurrences/${m.id}/steps/${m.steps[0].id}`, 'PUT', { checked: true });
  await a(`occurrences/${m.id}/done`, 'POST', {});
  const r = await parent(`occurrences/${m.id}/approve`, 'POST', { steps: [m.steps[0].id], note: 'Le lavabo n\'était pas nettoyé' });
  assert.equal(r.status, 200);
  assert.equal(r.data.note, 'Le lavabo n\'était pas nettoyé');
  const done = (await a('me/missions')).data.today.find((o) => o.id === m.id);
  assert.equal(done.status, 'done');
  assert.equal(done.note, 'Le lavabo n\'était pas nettoyé');
});
