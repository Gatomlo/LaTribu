// Historique détaillé des points d'un enfant : type, heure, solde après chaque ligne, détail des missions (sous-tâches
// validées) et annulation par le parent. Le registre `movements` n'est jamais modifié : annuler = ajouter une écriture inverse.
const { db, tx } = require('./db');
const { httpError } = require('./util');
const points = require('./points');

// Seules les lignes décidées par un parent ou gagnées sur un événement peuvent être annulées ici (les achats ont leur propre circuit).
const CANCELLABLE = ['adjust', 'kudos', 'streak', 'goal', 'task', 'team', 'focus'];

function detailOf(m) {
  if ((m.refType === 'task' || m.refType === 'goal' || m.refType === 'team' || m.refType === 'focus') && m.refId) {
    const o = db.prepare(`SELECT o.due_date AS dueDate, t.id AS taskId, t.title, t.steps_mode AS mode, t.steps_bonus AS bonus
      FROM occurrences o JOIN tasks t ON t.id = o.task_id WHERE o.id = ?`).get(m.refId);
    if (!o) return null;
    const steps = db.prepare(`SELECT s.label, s.points, COALESCE(os.approved, 0) AS approved FROM task_steps s
      LEFT JOIN occurrence_steps os ON os.step_id = s.id AND os.occurrence_id = ? WHERE s.task_id = ? ORDER BY s.position, s.id`).all(m.refId, o.taskId)
      .map((x) => ({ label: x.label, points: x.points, approved: !!x.approved }));
    return { title: o.title, dueDate: o.dueDate, mode: o.mode, bonus: o.bonus, steps };
  }
  if ((m.refType === 'purchase' || m.refType === 'refund') && m.refId) {
    const p = db.prepare('SELECT title, status, created_at AS at, decided_at AS decidedAt FROM purchases WHERE id = ?').get(m.refId);
    return p ? { title: p.title, status: p.status, at: p.at, decidedAt: p.decidedAt } : null;
  }
  return null;
}

function list(kidId, limit = 150) {
  const cancelled = new Set(db.prepare('SELECT c.movement_id AS id FROM movement_cancels c JOIN movements m ON m.id = c.movement_id WHERE m.kid_id = ?').all(kidId).map((r) => r.id));
  return db.prepare(`SELECT * FROM (SELECT id, delta, xp, label, ref_type AS refType, ref_id AS refId, created_at AS at,
      SUM(delta) OVER (ORDER BY id) AS balance FROM movements WHERE kid_id = ?) ORDER BY id DESC LIMIT ?`).all(kidId, limit)
    .map((m) => ({ id: m.id, delta: m.delta, xp: m.xp, label: m.label, type: m.refType || 'other', at: m.at, balance: m.balance,
      cancelled: cancelled.has(m.id), cancellable: !cancelled.has(m.id) && CANCELLABLE.includes(m.refType), detail: detailOf(m) }));
}

// Annule une ligne : écriture inverse (points et XP) ; une mission validée repasse « à valider » pour être décidée à nouveau.
function cancel(kidId, movementId) {
  return tx(() => {
    const m = db.prepare('SELECT * FROM movements WHERE id = ? AND kid_id = ?').get(movementId, kidId);
    if (!m) throw httpError(404, 'Ligne introuvable.');
    if (db.prepare('SELECT 1 FROM movement_cancels WHERE movement_id = ?').get(m.id)) throw httpError(409, 'Cette ligne est déjà annulée.');
    if (!CANCELLABLE.includes(m.ref_type)) throw httpError(409, 'Cette ligne ne peut pas être annulée ici.');
    if (points.summary(kidId).points - m.delta < 0) throw httpError(409, 'Impossible : l\'enfant a déjà dépensé ces points (le solde deviendrait négatif).');
    const info = db.prepare('INSERT INTO movements (kid_id, delta, xp, label, ref_type, ref_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(kidId, -m.delta, -m.xp, `Annulation : ${m.label}`, 'cancel', m.id, Date.now());
    db.prepare('INSERT INTO movement_cancels (movement_id, reversal_id, created_at) VALUES (?, ?, ?)').run(m.id, Number(info.lastInsertRowid), Date.now());
    if (m.ref_type === 'task' && m.ref_id) {
      db.prepare("UPDATE occurrences SET status = 'wait', decided_at = NULL WHERE id = ? AND kid_id = ? AND status = 'done'").run(m.ref_id, kidId);
      db.prepare('UPDATE occurrence_steps SET approved = 0 WHERE occurrence_id = ?').run(m.ref_id);
    }
    // le niveau peut baisser : la fête déjà vue ne doit pas dépasser le niveau actuel
    const level = points.summary(kidId).level;
    db.prepare('UPDATE kids SET level_seen = MIN(level_seen, ?) WHERE id = ?').run(level, kidId);
    return { ok: true, ...points.summary(kidId) };
  });
}

module.exports = { list, cancel, CANCELLABLE };
