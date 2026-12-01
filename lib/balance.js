// Équilibrer les points : l'objectif est un nombre de points par semaine PAR ENFANT. Seuls les points des tâches baissent (ou montent),
// toutes dans la même proportion, arrondies au point ; les prix ne changent pas. Une tâche partagée n'a qu'une valeur : la changer
// la change pour tous les enfants concernés (l'aperçu le signale). Les 3 derniers ajustements sont gardés pour pouvoir revenir en arrière.
const { db, tx, backupNow } = require('./db');
const { httpError } = require('./util');

const KEEP = 3, MIN = 5;

// Combien de fois par semaine une tâche rapporte (0 : ponctuelle, hors équilibre).
function perWeek(t) {
  const every = Math.max(1, t.week_every || 1);
  if (t.kind === 'open') return t.reopen === 'day' ? 7 : t.reopen === 'week' ? 1 : 0;
  const days = t.days ? JSON.parse(t.days) : [];
  switch (t.repeat) {
    case 'daily': return 7;
    case 'days': return days.length / every;
    case 'weekly': return 1 / every;
    case 'monthly': return 12 / 52;
    default: return 0;
  }
}
const tasksOf = (kidId) => db.prepare('SELECT t.* FROM tasks t JOIN task_kids k ON k.task_id = t.id WHERE k.kid_id = ? ORDER BY t.id').all(kidId)
  .map((t) => ({ ...t, pw: perWeek(t) }));
const weekly = (kidId) => Math.round(tasksOf(kidId).reduce((n, t) => n + t.points * t.pw, 0));

function overview() {
  return db.prepare('SELECT id, name, palette FROM kids ORDER BY created_at, id').all().map((k) => ({ ...k, weekly: weekly(k.id), tasks: tasksOf(k.id).filter((t) => t.pw > 0).length }));
}

function plan(kidId, targetRaw) {
  const kid = db.prepare('SELECT id, name FROM kids WHERE id = ?').get(kidId);
  if (!kid) throw httpError(404, 'Enfant introuvable.');
  const target = Math.floor(Number(targetRaw));
  if (!Number.isFinite(target) || target < 20 || target > 100000) throw httpError(400, 'Objectif : de 20 à 100000 points par semaine.');
  const rows = tasksOf(kidId), live = rows.filter((t) => t.pw > 0);
  const cur = live.reduce((n, t) => n + t.points * t.pw, 0);
  if (!live.length) throw httpError(409, 'Aucune tâche récurrente pour cet enfant : rien à équilibrer.');
  // Une tâche ne descend pas sous 5 points (ni ne remonte si elle est plus basse) : celles-là sont figées, le reste compense.
  const min = (t) => Math.min(MIN, t.points), frozen = new Set(); let f = 1;
  for (let it = 0; it < 8; it++) {
    const free = live.filter((t) => !frozen.has(t)), left = target - live.filter((t) => frozen.has(t)).reduce((n, t) => n + min(t) * t.pw, 0);
    const freeCur = free.reduce((n, t) => n + t.points * t.pw, 0);
    f = freeCur ? Math.max(left, 0) / freeCur : 1;
    const add = free.filter((t) => t.points * f < min(t)); if (!add.length) break; add.forEach((t) => frozen.add(t));
  }
  const r = new Map(live.map((t) => [t, frozen.has(t) ? { ideal: min(t), v: min(t) } : { ideal: t.points * f, v: Math.max(min(t), Math.round(t.points * f)) }]));
  let week = [...r].reduce((n, [t, x]) => n + x.v * t.pw, 0);
  for (let g = 0; g < 400; g++) {  // rattrape l'arrondi d'un point à la fois, sans s'écarter de plus d'un point de la valeur idéale
    let best = null, gap = Math.abs(week - target);
    r.forEach((x, t) => [-1, 1].forEach((d) => { const c = x.v + d, w = week + d * t.pw;
      if (c >= min(t) && Math.abs(c - x.ideal) <= 1 && Math.abs(w - target) < gap) { gap = Math.abs(w - target); best = [x, d, w]; } }));
    if (!best) break; best[0].v += best[1]; week = best[2];
  }
  const shared = (taskId) => db.prepare('SELECT kid_id FROM task_kids WHERE task_id = ? AND kid_id <> ?').all(taskId, kidId).map((x) => x.kid_id);
  const items = live.map((t) => ({ taskId: t.id, title: t.title, icon: t.icon, from: t.points, to: r.get(t).v, perWeek: Math.round(t.pw * 100) / 100, sharedWith: shared(t.id) }));
  const changed = items.filter((x) => x.from !== x.to);
  const impact = new Map();
  for (const x of changed) for (const o of x.sharedWith) {
    const e = impact.get(o) || { kidId: o, name: db.prepare('SELECT name FROM kids WHERE id = ?').get(o).name, items: [], delta: 0, before: weekly(o) };
    e.items.push({ title: x.title, from: x.from, to: x.to }); e.delta += (x.to - x.from) * live.find((t) => t.id === x.taskId).pw; impact.set(o, e);
  }
  const total = Math.round(week);
  return { kidId, name: kid.name, current: Math.round(cur), target, total, gap: total - target, items, changed: changed.length > 0,
    max: Math.max(0, ...items.map((x) => Math.abs(Math.round((x.to / x.from - 1) * 100)))),
    impact: [...impact.values()].map((e) => ({ ...e, delta: Math.round(e.delta), after: e.before + Math.round(e.delta) })) };
}

// Répartit un nouveau total sur la tâche : « tout ou rien » = ses points ; « par sous-tâche » = sous-tâches et bonus dans la même proportion.
function split(parts, total) {
  const sum = parts.reduce((n, p) => n + p.v, 0), r = total / sum;
  const out = parts.map((p) => ({ ...p, v: p.v === 0 ? 0 : Math.max(p.min, Math.round(p.v * r)) }));
  let diff = total - out.reduce((n, p) => n + p.v, 0);
  for (let g = 0; diff !== 0 && g < 500; g++) {
    const i = out.map((p, j) => [j, p]).filter(([, p]) => p.v > 0 && (diff > 0 || p.v > p.min)).sort((a, b) => b[1].v - a[1].v)[0];
    if (!i) break; out[i[0]].v += Math.sign(diff); diff -= Math.sign(diff);
  }
  return out;
}

function applyTask(t, to, snap) {
  const steps = db.prepare('SELECT id, points FROM task_steps WHERE task_id = ? ORDER BY position, id').all(t.id);
  const occ = db.prepare("SELECT id, points FROM occurrences WHERE task_id = ? AND status IN ('todo', 'refused')").all(t.id);
  snap.push({ taskId: t.id, points: t.points, stepsBonus: t.steps_bonus, goalBonus: t.goal_bonus, teamBonus: t.team_bonus, steps: steps.map((s) => ({ ...s })), occ });
  const ratio = to / t.points, scale = (v) => (v > 0 ? Math.max(1, Math.round(v * ratio)) : 0);
  let stepsBonus = t.steps_bonus;
  if (t.steps_mode === 'each' && steps.length) {
    const parts = split([...steps.map((s) => ({ v: s.points, min: 1 })), { v: t.steps_bonus, min: 0 }], to);
    steps.forEach((s, i) => db.prepare('UPDATE task_steps SET points = ? WHERE id = ?').run(parts[i].v, s.id));
    stepsBonus = parts[parts.length - 1].v;
  }
  db.prepare('UPDATE tasks SET points = ?, steps_bonus = ?, goal_bonus = ?, team_bonus = ? WHERE id = ?').run(to, stepsBonus, scale(t.goal_bonus), scale(t.team_bonus), t.id);
  db.prepare("UPDATE occurrences SET points = ? WHERE task_id = ? AND status IN ('todo', 'refused')").run(to, t.id);
}

function apply(kidId, target) {
  const p = plan(kidId, target);
  if (!p.changed) throw httpError(409, 'Rien à changer : l\'objectif est déjà atteint.');
  const touched = new Set([kidId, ...p.impact.map((e) => e.kidId)]);
  const before = new Map([...touched].map((id) => [id, weekly(id)]));
  backupNow('equilibre');
  return tx(() => {
    const snap = [];
    for (const x of p.items.filter((i) => i.from !== i.to)) applyTask(db.prepare('SELECT * FROM tasks WHERE id = ?').get(x.taskId), x.to, snap);
    const lines = [...touched].map((id) => ({ kidId: id, name: db.prepare('SELECT name FROM kids WHERE id = ?').get(id).name, before: before.get(id), after: weekly(id) }))
      .filter((l) => l.before !== l.after);
    db.prepare('INSERT INTO balance_adjustments (created_at, summary, snapshot) VALUES (?, ?, ?)').run(Date.now(), JSON.stringify(lines), JSON.stringify(snap));
    db.prepare(`DELETE FROM balance_adjustments WHERE id NOT IN (SELECT id FROM balance_adjustments ORDER BY id DESC LIMIT ${KEEP})`).run();
    return { ok: true, lines };
  });
}

const history = () => db.prepare('SELECT id, created_at AS at, summary FROM balance_adjustments ORDER BY id DESC').all().map((h) => ({ id: h.id, at: h.at, lines: JSON.parse(h.summary) }));

// Revenir à l'état d'avant l'ajustement `id` : les plus récents sont défaits d'abord, du plus récent au plus ancien.
function revert(id) {
  if (!db.prepare('SELECT 1 FROM balance_adjustments WHERE id = ?').get(id)) throw httpError(404, 'Ajustement introuvable.');
  backupNow('equilibre');
  return tx(() => {
    for (const e of db.prepare('SELECT snapshot FROM balance_adjustments WHERE id >= ? ORDER BY id DESC').all(id)) {
      for (const s of JSON.parse(e.snapshot)) {
        db.prepare('UPDATE tasks SET points = ?, steps_bonus = ?, goal_bonus = ?, team_bonus = ? WHERE id = ?').run(s.points, s.stepsBonus, s.goalBonus, s.teamBonus, s.taskId);
        for (const st of s.steps) db.prepare('UPDATE task_steps SET points = ? WHERE id = ?').run(st.points, st.id);
        for (const o of s.occ) db.prepare("UPDATE occurrences SET points = ? WHERE id = ? AND status IN ('todo', 'refused')").run(o.points, o.id);
      }
    }
    db.prepare('DELETE FROM balance_adjustments WHERE id >= ?').run(id);
    return { ok: true };
  });
}

module.exports = { perWeek, overview, plan, apply, history, revert };
