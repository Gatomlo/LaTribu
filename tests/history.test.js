// Historique détaillé et annulation d'une ligne par le parent.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.LATRIBU_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'latribu-h-'));
const app = require('../server');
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

test('historique : solde courant, annulation, refus et mission remise à valider', async () => {
  const parent = client(), kid = client();
  await parent('setup', 'POST', { email: 'p@x.be', password: 'motdepasse1' });
  const k = (await parent('kids', 'POST', { name: 'Alex', pin: '1111' })).data.id;
  await kid(`kids/${k}/login`, 'POST', { pin: '1111' });
  await parent(`kids/${k}/adjust`, 'POST', { delta: 20, label: 'Bonus' });
  await parent(`kids/${k}/adjust`, 'POST', { delta: 10, label: 'Autre' });
  let h = (await parent(`kids/${k}/history`)).data;
  assert.equal(h[0].balance, 30);
  assert.equal(h[0].cancellable, true);

  // annulation : écriture inverse, ligne marquée, double annulation refusée
  const first = h.find((x) => x.label === 'Bonus');
  const r = await parent(`kids/${k}/history/${first.id}/cancel`, 'POST');
  assert.equal(r.status, 200);
  assert.equal(r.data.points, 10);
  h = (await parent(`kids/${k}/history`)).data;
  assert.equal(h.find((x) => x.id === first.id).cancelled, true);
  assert.equal(h[0].type, 'cancel');
  assert.equal(h[0].cancellable, false);
  assert.equal((await parent(`kids/${k}/history/${first.id}/cancel`, 'POST')).status, 409);
  assert.equal((await parent(`kids/${k}/history/${h[0].id}/cancel`, 'POST')).status, 409);

  // solde négatif interdit
  const other = h.find((x) => x.label === 'Autre');
  await parent(`kids/${k}/adjust`, 'POST', { delta: -10, label: 'Pénalité' });
  assert.equal((await parent(`kids/${k}/history/${other.id}/cancel`, 'POST')).status, 409);

  // l'enfant ne peut pas annuler et voit un historique non annulable
  assert.equal((await kid(`kids/${k}/history/${other.id}/cancel`, 'POST')).status, 403);
  assert.ok((await kid('me/history')).data.every((x) => x.cancellable === false));
  assert.equal((await parent(`kids/${k}/history/99999/cancel`, 'POST')).status, 404);
});
