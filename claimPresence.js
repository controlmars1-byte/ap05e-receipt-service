'use strict';
async function readClaims(pool, freshSeconds) {
  // The append-only event exists only after the authenticated per-worker
  // heartbeat persisted, never after a claim or another lane's clock-on.
  // turn.started is recorded beside that claim and does not by itself renew it.
  const { rows } = await pool.query(`
    SELECT t.task_id, t.claimed_by, EXISTS (
      SELECT 1 FROM hub_events e
      WHERE e.task_id = t.task_id AND e.agent = t.claimed_by
        AND e.type = 'HEARTBEAT_BATCHED' AND e.ts > t.claimed_at
        AND e.ts >= now() - ($1::int * interval '1 second')
    ) AS checked_in,
    (
      SELECT s.thread_id FROM dot_worker_starts s
      WHERE s.task_id = t.task_id AND s.agent = t.claimed_by
        AND s.event_type = 'turn.started' AND s.started_at > t.claimed_at
      ORDER BY s.started_at DESC
      LIMIT 1
    ) AS start_thread_id
    FROM hub_tasks t
    WHERE t.status = 'claimed' AND t.lease_expires_at > now()`, [freshSeconds]);
  return rows;
}
function describe(agent, heartbeat, paused, claims, freshSeconds) {
  const ownClaims = claims.filter(c => c.claimed_by === agent);
  const age = heartbeat?.age_s == null ? NaN : Number(heartbeat.age_s);
  const match = !paused && Number.isFinite(age) && age >= 0 && age <= freshSeconds
    ? ownClaims.find(c => c.checked_in === true && c.task_id === heartbeat?.last_task_id)
    : null;
  const threadId = match && typeof match.start_thread_id === 'string' && match.start_thread_id ? match.start_thread_id : null;
  return {
    active_task: match ? match.task_id : null,
    work_checkin_verified: !!match,
    work_started: !!threadId,
    start_thread_id: threadId,
    claimed_waiting_for_checkin: !paused && ownClaims.length > 0 && !match,
  };
}
module.exports={readClaims,describe};
