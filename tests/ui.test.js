// Test de fumée de l'interface dans un vrai navigateur (ignoré si Playwright n'est pas installé) :
// parcourt les écrans parent et enfant avec des données réelles et échoue à la moindre erreur JavaScript.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

let chromium = null;
try { ({ chromium } = require('playwright')); } catch { /* Playwright absent : test ignoré */ }

process.env.LATRIBU_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'latribu-ui-'));
process.env.LATRIBU_PUSH = 'off';
const app = require('../server');
const server = app.listen(0);
test.after(() => server.close());

test('interface : tous les écrans parent et enfant se chargent sans erreur JavaScript', { skip: !chromium && 'Playwright non installé' }, async () => {
  const base = `http://127.0.0.1:${server.address().port}/`;
  const call = async (p, method, body, cookie) => {
    const res = await fetch(`${base}api/${p}`, { method, headers: { 'Content-Type': 'application/json', cookie: cookie || '' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { res, data: await res.json().catch(() => ({})), cookie: res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ') };
  };
  const parent = (await call('setup', 'POST', { email: 'ui@x.be', password: 'motdepasse1' })).cookie;
  const kid = (await call('kids', 'POST', { name: 'Zed', age: 9, pin: '1234', palette: 3 }, parent)).data.id;
  const kidCookie = (await call(`kids/${kid}/login`, 'POST', { pin: '1234' })).cookie;
  await call('tasks', 'POST', { title: 'Routine', points: 1, kids: [kid], repeat: 'daily', stepsMode: 'each', steps: [{ label: 'a', points: 5 }, { label: 'b', points: 5 }], stepsBonus: 3 }, parent);
  await call('tasks', 'POST', { title: 'Simple', points: 7, kids: [kid], repeat: 'daily' }, parent);
  await call('rewards', 'POST', { title: 'Écran', price: 10, kids: [kid], limit: 'day' }, parent);
  const missions = (await call('me/missions', 'GET', undefined, kidCookie)).data.today;
  const routine = missions.find((o) => o.title === 'Routine');
  await call(`occurrences/${routine.id}/steps/${routine.steps[0].id}`, 'PUT', { checked: true }, kidCookie);
  await call(`occurrences/${routine.id}/done`, 'POST', {}, kidCookie); // mission déclarée à valider côté parent
  await call('kudos', 'GET', undefined, parent);

  const browser = await chromium.launch();
  try {
    const errors = [];
    const watch = (page) => { page.on('pageerror', (e) => errors.push(e.message)); page.on('console', (m) => m.type() === 'error' && errors.push(m.text())); };
    const cookiesFor = (cookie) => cookie.split('; ').map((c) => { const [name, ...v] = c.split('='); return { name, value: v.join('='), url: base }; });

    // parent : tous les onglets, la validation sous-tâche par sous-tâche et les panneaux
    const pctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await pctx.addCookies(cookiesFor(parent));
    const pp = await pctx.newPage(); watch(pp);
    await pp.goto(base); await pp.waitForSelector('.tabs');
    assert.ok(await pp.locator('[data-a="approve"]').count() >= 1, 'une mission à valider est affichée');
    for (const t of ['tasks', 'shops', 'kids', 'set', 'home']) { await pp.click(`.tabs [data-t="${t}"]`); await pp.waitForTimeout(250); }
    await pp.click('.tabs [data-t="tasks"]'); await pp.click('[data-a="openfilters"]'); await pp.waitForTimeout(200);

    // enfant : accueil, missions, boutique (4 onglets), profil
    const kctx = await browser.newContext({ viewport: { width: 390, height: 860 } });
    await kctx.addCookies(cookiesFor(kidCookie));
    const kp = await kctx.newPage(); watch(kp);
    await kp.goto(base); await kp.waitForSelector('.hero');
    await kp.click('[data-a="celebrated"]').catch(() => {});
    for (const t of ['missions', 'shop', 'me', 'home']) { await kp.click(`.tabs [data-t="${t}"]`); await kp.waitForTimeout(250); }
    await kp.click('.tabs [data-t="shop"]');
    for (const seg of ['acc', 'ava', 'sce', 'rew']) { await kp.click(`[data-a="shopseg"][data-v="${seg}"]`); await kp.waitForTimeout(150); }
    assert.deepEqual(errors, [], `erreurs JavaScript : ${errors.join(' | ')}`);
  } finally { await browser.close(); }
});
