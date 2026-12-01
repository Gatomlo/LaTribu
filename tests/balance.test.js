// Équilibrer les points : aperçu, application proportionnelle au point, tâches partagées, historique des 3 derniers, retour en arrière.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.LATRIBU_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'latribu-b-'));
const app = require('../server');
const { db } = require('../lib/db');
let base;
const server = app.listen(0);
test.before(() => { base = `http://127.0.0.1:${server.address().port}/api/`; });
test.after(() => server.close());

const client = () => {
  let cookie = '';
  const jar = {};
  return async (p, method = 'GET', body) => {
    const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', cookie }, body: body && JSON.stringify(body) });
    for (const c of res.headers.getSetCookie()) { const [kv] = c.split(';'); jar[kv.split('=')[0]] = kv; cookie = Object.values(jar).join('; '); }
    return { status: res.status, data: await res.json() };
  };
};

test('équilibre : proportionnel au point, tâche partagée, historique et retour en arrière', async () => {
  const parent = client();
  await parent('setup', 'POST', { email: 'b@x.be', password: 'motdepasse1' });
  await parent('login', 'POST', { email: 'b@x.be', password: 'motdepasse1' });
  const a = (await parent('kids', 'POST', { name: 'Ana', pin: '1111' })).data.id;
  const b = (await parent('kids', 'POST', { name: 'Ben', pin: '2222' })).data.id;
  const mk = async (title, points, kids, extra = {}) => (await parent('tasks', 'POST', { title, points, kind: 'plan', repeat: 'daily', kids, ...extra })).data.id;
  const lit = await mk('Lit', 5, [a]);                 // 5 × 7 = 35 : au minimum, reste à 5
  const sac = await mk('Sac', 10, [a]);                // 70
  const rangement = await mk('Rangement', 40, [a]);    // 280
  const cuisine = await mk('Cuisine', 50, [a, b]);     // partagée : 350 pour chacun
  const bonus = await mk('Rituel', 0, [a], { stepsMode: 'each', steps: [{ label: 'a', points: 3 }, { label: 'b', points: 3 }], stepsBonus: 4 }); // 10 × 7 = 70
  const o = (await parent('balance')).data;
  assert.equal(o.kids.find((k) => k.id === a).weekly, 35 + 70 + 280 + 350 + 70);
  assert.equal(o.kids.find((k) => k.id === b).weekly, 350);

  assert.equal((await parent(`balance/preview?kid=${a}&target=5`)).status, 400);
  const p = (await parent(`balance/preview?kid=${a}&target=650`)).data;
  assert.ok(p.changed);
  assert.ok(Math.abs(p.total - 650) <= 7, `écart ${p.gap}`);
  assert.equal(p.items.find((x) => x.taskId === lit).to, 5, 'une tâche à 5 points ne baisse pas');
  assert.ok(p.items.every((x) => Number.isInteger(x.to)), 'jamais de décimales');
  const imp = p.impact.find((e) => e.kidId === b);
  assert.ok(imp && imp.items[0].title === 'Cuisine' && imp.after < imp.before, 'la tâche partagée touche Ben');

  const todayOcc = db.prepare("SELECT id, points FROM occurrences WHERE task_id = ? AND kid_id = ?").get(rangement, a);
  assert.equal(todayOcc.points, 40);
  assert.equal((await parent('balance/apply', 'POST', { kidId: a, target: 650 })).status, 200);
  const after = (await parent('tasks')).data;
  const newCuisine = after.find((t) => t.id === cuisine).points;
  assert.equal(newCuisine, p.items.find((x) => x.taskId === cuisine).to);
  assert.equal(db.prepare('SELECT points FROM occurrences WHERE id = ?').get(todayOcc.id).points, after.find((t) => t.id === rangement).points, 'missions à faire mises à jour');
  const rit = after.find((t) => t.id === bonus);
  assert.equal(rit.steps.reduce((n, s) => n + s.points, 0) + rit.stepsBonus, rit.points, 'sous-tâches et bonus restent cohérents');
  const h1 = (await parent('balance')).data.history;
  assert.equal(h1.length, 1);
  assert.ok(h1[0].lines.some((l) => l.name === 'Ben'), 'l\'historique mentionne Ben');

  // trois ajustements de plus : seuls les 3 derniers sont gardés
  for (const t of [600, 560, 520]) await parent('balance/apply', 'POST', { kidId: a, target: t });
  const h = (await parent('balance')).data.history;
  assert.equal(h.length, 3);
  // revenir à avant le deuxième plus récent : annule aussi le plus récent
  const mid = h[1];
  assert.equal((await parent(`balance/revert/${mid.id}`, 'POST', {})).status, 200);
  const hh = (await parent('balance')).data.history;
  assert.equal(hh.length, 1);
  assert.equal((await parent('balance')).data.kids.find((k) => k.id === a).weekly, mid.lines.find((l) => l.name === 'Ana').before, 'retour à l\'état d\'avant cet ajustement');
  assert.equal((await parent('balance/revert/999999', 'POST', {})).status, 404);
});
