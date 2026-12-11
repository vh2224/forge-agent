# Forge slice and milestone completion

## Verification and aggregation

Read full child DELIVERY.json files. Record missing children and open review
findings. SUMMARY proves no criterion. Verify in actual CODE_DIR.
Verification Gate lists commands, exits, discovery source and duration.
Nonzero unskipped checks block with tooling_failure. no-stack and
disabled-by-pref run no checks. Lint and fix changed files when available.
Capture gate and artifact evidence at execution with unit, plan hash, physical
workspace/revision, environment and timestamp. Read
{FORGE_SCRIPTS_DIR}/../shared/forge-delivery.md. Bind criteria/aspects to concrete
checks or artifact rows. Global passes and empty check lists prove nothing.

## Delivery and publication

In DELIVERY-INPUT.json, record the exact plan/roadmap fingerprint, unit-owned
bindings and every expected child delivery, including absent children.
Slice identity uses `type: slice`, `id` and `milestone`. Child task identities
carry the `slice` field. For a legacy prose S-PLAN use schema 1 and aggregate
planned child deliveries. Bind formal slice criteria only with contemporaneous
physical workspace proof. Keep advisory checks in SUMMARY/UAT. Structured plans
require schema 2.
Use forge-delivery.js with --input, --owner-root "{WORKING_DIR}", actual --code-dir
and --json for DELIVERY.json. Repeat with --markdown, the unit's table limit and
--detail-reference to that JSON. Upsert ## Entrega por critério, keeping gap
counts and the detail pointer within SUMMARY limits.
Track implementation, CI, review, merge, installation and human acceptance
separately. Synthetic checks prove no UAT or efficacy.
Workers return scoped artifacts for owner validation, publication and checkpoint.

## Slice guard — owner responsibility

Immediately before dispatching the complete-slice completer, the owner runs
node "{FORGE_SCRIPTS_DIR}/forge-slice-git-guard.js" --snapshot --cwd CODE_DIR
--unit complete-slice/SLICE_ID --gsd-dir "{WORKING_DIR}/.gsd" --run RUN_ID.
Immediately after the completer, run the same command with --verify instead of
--snapshot, using the same real run ID, unit, owner/gsd-dir and physical CODE_DIR.
The pre-dispatch snapshot is consumed exactly once. Never take another snapshot
after the completer to conceal divergence or manufacture a historical baseline.
snapshot-missing/inconclusive is a real advisory, never a clean verification;
exit zero alone does not prove clean. Preserve violations as failures.
Preserve any earlier inconclusive/snapshot-missing guard result; do not
retroactively declare it valid or infer absence of changes. The current slice
requires its own fresh pre-dispatch snapshot.

## Git boundary

Never integrate; the OPERATOR owns integration. Preserve template-specific Git
restrictions and auto_commit behavior. A successful completer does not prove
merge, installation or human acceptance. Return ---GSD-WORKER-RESULT---.
