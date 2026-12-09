# Legacy decomposition recovery

This is a separately authorized maintenance path, not normal decomposition
admission or routing fallback. `forge-unit-controller.createLegacyDecompositionRecovery`
requires live `attestAuthorization` and `inspectRecovery` callbacks from the
trusted host. Imported approved flags do not replace either callback.

The adapter measures the exact admitted mutation and unchanged parent contract,
every genuine child completion and its historical delivery, and the physical
owner/code roots. The owner publication fence and transaction mutex exclude
canonical writers. The host must independently reconcile every possible writer
and physical root, check pending questions and retain the specific authorization
reference. Unknown writers or unreconciled roots refuse admission.

The current parent execution contract and all its roots are included even when
absent from a child's contract. Exact parent write files are pinned at admission;
the verification must preserve those implementation bytes. Glob/directory write
claims are conservatively unsupported by this legacy path. Source or root drift
refuses selection/replay; code repair needs separate reconciliation.
Pins are enforced through the new parent's successful commit. After its genuine
begin-bound delivery/completion, successor tasks may change code without revoking
that historical completion; an old delivery still never proves a new begin.

Only the legacy case with no original parent transactions and no child
decomposition entries is eligible. Current normal decompositions keep their
strict pause/entry admission. Recovery publishes one new exclusive record under
`.gsd/forge/legacy-decomposition-recoveries/`; it never writes old begins, pauses,
child entries, results, reservations or events. The record binds its actor,
physical owner, admitted mutation, original parent plan and child evidence.
Replay requires the same evidence, actor and live host checks.

This record permits selection of a new serial parent verification unit only.
The controller requires its verification binding even when a caller names the
parent explicitly. A changed parent plan must have both records and the bound
child evidence.
It neither accepts the original parent nor closes the slice. The configured
execution route, genuine workflow begin, claims, verification, independent review
and canonical delivery/completion remain required. The verifying worker checks
the original parent contract against the preserved child implementation. Missing
or changed evidence, another actor, or an absent parent delivery fails closed.
The public controller completion API independently requires a current delivery
captured after the new begin. Aggregate closure checks that committed proof
against the exact begin and historical capture, rejecting an old parent delivery.

No cryptographic attestation of arbitrary host filesystem writes is claimed.
The host remains responsible for the truth of its live callbacks and for not
modifying owner metadata outside the canonical fence.

## Correction after a partial verification

The owner may admit one correction for an unfinished legacy parent through
`createLegacyDecompositionRecovery(...).correct`. It requires the actual
settled parent begin and pause, a distinct live correction authorization, the
original plan and reconciled roots, writers and questions. If the correction
needs other files, a canonical writes amendment admits only the added paths
and preserves the parent's other plan bytes. A decomposition checkbox is a
container marker when the legacy parent has only a settled pause.

The correction record preserves the original and binds the paused lineage,
the amended plan and the exact reviewed before and after bytes. Selection and
resumption accept only one of those complete source states. A new, normally
claimed and routed begin carries the correction's digest. Completion requires
the after bytes and a delivery captured under that begin. A mixed file set,
unrelated drift or the retained old delivery cannot complete verification.
The resume adapter may forward the original begin's exact binding. The
controller resolves the corrected binding under the owner lock and returns it
in the new begin for dispatch.
