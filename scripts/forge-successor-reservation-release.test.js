'use strict';
// An admitted successor refused before its own started receipt (e.g. the unit
// lease expired and the protected lease window was refused) left its reservation
// pending forever: every restart stopped with recovery-reservation-pending.
// The session releases exactly that reservation (marked, kept in history) and
// nothing else; a consumed, foreign or already released one is refused.
const assert = require('assert');
const api = require('./forge-attempt-recovery');
const { digest } = require('./forge-code-roots');

const successor = 'execute-task-M001-S01-T01-parent-recovery-successor-0123456789abcdef0123456789abcdef01234567';
function reserved(extra = {}) {
  return { schema_version: 2, budget: 'tier-ceiling', unit: 'execute-task/T01', roots_sha256: 'roots',
    purpose: 'sidecar-recovery', started_at: 1, attempts: [], pending_questions: [], phase: 'reserved',
    reservations: [{ route_key: 'route', corrected: false, request_sha256: 'request', destination_key: 'destination',
      correction: null, abandonment: { record_sha256: 'record', successor_record_sha256: 'admitted', successor_dispatch_id: successor },
      reserved_at: 2, reason: 'resolved-next-destination', provenance: null, provider_called: 'unknown' }], ...extra };
}
function session(state) {
  let saved = null;
  const recovery = api.createRecovery({ unit: state.unit, roots_sha256: state.roots_sha256, state, clock: () => 10,
    persist: value => { saved = value; } });
  return { recovery, saved: () => saved };
}

// Release: the reservation stays in history, marked, and the phase returns to ready.
{
  const state = reserved(), { recovery, saved } = session(state);
  const sha = digest(state.reservations[0]);
  const next = recovery.releaseUninvokedSuccessorReservation(sha, 'successor-receipt-absent');
  assert.strictEqual(next.phase, 'ready');
  assert.strictEqual(next.reservations.length, 1, 'history kept');
  assert.deepStrictEqual(next.reservations[0].released, { reason: 'successor-receipt-absent', released_at: 10 });
  assert.strictEqual(next.reservations[0].abandonment.successor_dispatch_id, successor);
  assert.deepStrictEqual(saved(), next, 'persisted');
  assert.throws(() => api.createRecovery({ unit: next.unit, roots_sha256: next.roots_sha256, state: next })
    .releaseUninvokedSuccessorReservation(digest(next.reservations[0]), 'again'), /recovery-reservation-invalid/,
    'a released reservation is never released again');
}
// A consumed reservation (an attempt bound to it) is never released.
{
  const base = reserved();
  const state = { ...base, attempts: [{ failure_class: 'service', reason_code: 'quota', reservation: base.reservations[0] }] };
  const { recovery, saved } = session(state);
  assert.throws(() => recovery.releaseUninvokedSuccessorReservation(digest(base.reservations[0]), 'successor-receipt-absent'),
    /recovery-reservation-invalid/);
  assert.strictEqual(saved(), null, 'nothing persisted');
}
// Only an abandonment successor reservation qualifies.
{
  const base = reserved(); delete base.reservations[0].abandonment;
  const { recovery } = session(base);
  assert.throws(() => recovery.releaseUninvokedSuccessorReservation(digest(base.reservations[0]), 'successor-receipt-absent'),
    /recovery-reservation-invalid/);
}
// Another hash, another phase or a missing reason is refused.
{
  const base = reserved(), { recovery } = session(base);
  assert.throws(() => recovery.releaseUninvokedSuccessorReservation('0'.repeat(64), 'successor-receipt-absent'), /recovery-reservation-invalid/);
  assert.throws(() => recovery.releaseUninvokedSuccessorReservation(digest(base.reservations[0])), /recovery-reservation-invalid/);
  const ready = reserved({ phase: 'ready' });
  assert.throws(() => session(ready).recovery.releaseUninvokedSuccessorReservation(digest(ready.reservations[0]), 'successor-receipt-absent'),
    /recovery-reservation-invalid/);
}
console.log('PASS successor reservation release: uninvoked only, history kept, consumed/foreign/released refused');
