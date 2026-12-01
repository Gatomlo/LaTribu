// Tâche en avant : pour chaque enfant, une tâche mise en valeur (difficulté, bonnes habitudes) avec un mot d'objectif,
// des encouragements personnalisables et un bonus de points toutes les N réussites de suite.
const { db } = require('./db');
const { httpError, text } = require('./util');
const dates = require('./dates');
const points = require('./points');

const DEFAULT_CHEERS = [
  'Bravo, tu as réussi !',
  'Tu progresses, continue comme ça !',
  'Une bonne habitude de plus.',
  'Tu l\'as fait, et ça compte vraiment.',
  'Les parents sont fiers de toi.',
];

const parseCheers = (raw) => { try { const a = JSON.parse(raw || '[]'); return Array.isArray(a) ? a : []; } catch { return []; } };

// Réussites de suite : occurrences validées consécutives, de la plus récente vers la plus ancienne. Celles du jour pas encore
// décidées et celles en attente de validation ne cassent pas la série ; une mission manquée ou refusée la casse.
function streak(kidId, taskId) {
  const today = dates.today();
  let n = 0;
  for (const o of db.prepare('SELECT status, due_date AS d FROM occurrences WHERE task_id = ? AND kid_id = ? ORDER BY due_date DESC, id DESC').all(taskId, kidId)) {
    if (o.status === 'done') n++;
    else if (o.status === 'wait' || (o.d >= today && (o.status === 'todo' || o.status === 'refused'))) continue;
    else break;
  }
  return n;
}

function get(kidId) {
  const f = db.prepare(`SELECT f.*, t.title, t.icon FROM kid_focus f JOIN tasks t ON t.id = f.task_id WHERE f.kid_id = ?`).get(kidId);
  if (!f) return null;
  const mine = parseCheers(f.cheers);
  return { kidId, taskId: f.task_id, title: f.title, icon: f.icon, goal: f.goal || '', cheers: mine, defaultCheers: DEFAULT_CHEERS,
    bonusEvery: f.bonus_every, bonusPoints: f.bonus_points, streak: streak(kidId, f.task_id) };
}

function set(kidId, b) {
  const taskId = Number(b.taskId);
  if (!db.prepare("SELECT 1 FROM tasks t JOIN task_kids k ON k.task_id = t.id WHERE t.id = ? AND t.kind = 'plan' AND k.kid_id = ?").get(taskId, kidId)) {
    throw httpError(400, 'Choisis une tâche planifiée attribuée à cet enfant.');
  }
  const goal = text(b.goal || '', 'Objectif', { max: 140 });
  const lines = (Array.isArray(b.cheers) ? b.cheers : String(b.cheers || '').split('\n')).map((x) => String(x).trim()).filter(Boolean);
  if (lines.length > 6) throw httpError(400, '6 encouragements au maximum.');
  const cheers = lines.map((x) => text(x, 'Encouragement', { max: 100 }));
  const every = Math.floor(Number(b.bonusEvery) || 0), pts = Math.floor(Number(b.bonusPoints) || 0);
  if (every < 0 || every > 30 || pts < 0 || pts > 1000) throw httpError(400, 'Bonus : tous les 1 à 30 jours, 0 à 1000 points.');
  if ((every > 0) !== (pts > 0)) throw httpError(400, 'Bonus : indique le nombre de réussites de suite ET les points (ou laisse les deux vides).');
  db.prepare(`INSERT INTO kid_focus (kid_id, task_id, goal, cheers, bonus_every, bonus_points, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(kid_id) DO UPDATE SET task_id = excluded.task_id, goal = excluded.goal, cheers = excluded.cheers, bonus_every = excluded.bonus_every, bonus_points = excluded.bonus_points`)
    .run(kidId, taskId, goal || null, JSON.stringify(cheers), every, pts, Date.now());
  return get(kidId);
}

const remove = (kidId) => { db.prepare('DELETE FROM kid_focus WHERE kid_id = ?').run(kidId); };

// À la validation d'une mission : si c'est la tâche en avant de l'enfant, un encouragement est choisi (gardé sur la mission pour
// que l'enfant le relise) et le bonus est versé toutes les N réussites de suite.
function onApproved(o, occId) {
  const f = get(o.kid_id);
  if (!f || f.taskId !== o.task_id) return null;
  const n = streak(o.kid_id, o.task_id);
  const pool = f.cheers.length ? f.cheers : DEFAULT_CHEERS;
  let cheer = pool[Math.floor(Math.random() * pool.length)];
  let bonus = 0;
  if (f.bonusEvery > 0 && f.bonusPoints > 0 && n > 0 && n % f.bonusEvery === 0) {
    bonus = f.bonusPoints;
    points.add(o.kid_id, bonus, `Défi : ${o.title} · ${n} de suite`, { gain: true, refType: 'focus', refId: occId });
    cheer = `${n} de suite ! ${cheer}`;
  } else if (n > 1) cheer = `${n} de suite. ${cheer}`;
  db.prepare('UPDATE occurrences SET cheer = ? WHERE id = ?').run(cheer, occId);
  return { streak: n, bonus, cheer };
}

// Habillage des missions du jour d'un enfant : la tâche en avant porte son objectif, sa série et le prochain bonus ; elle passe en tête.
function decorate(kidId, list) {
  const f = get(kidId);
  if (!f) return list;
  const toBonus = f.bonusEvery > 0 ? f.bonusEvery - (f.streak % f.bonusEvery) : 0;
  const out = list.map((o) => (o.taskId === f.taskId ? { ...o, focus: { goal: f.goal, streak: f.streak, bonusEvery: f.bonusEvery, bonusPoints: f.bonusPoints, toBonus } } : o));
  return [...out.filter((o) => o.focus), ...out.filter((o) => !o.focus)];
}

const summaries = () => Object.fromEntries(db.prepare('SELECT kid_id FROM kid_focus').all().map((r) => [r.kid_id, (({ taskId, title, icon, streak: s }) => ({ taskId, title, icon, streak: s }))(get(r.kid_id))]));

module.exports = { DEFAULT_CHEERS, streak, get, set, remove, onApproved, decorate, summaries };
