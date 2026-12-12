'use strict';

// This is deliberately a data module.  The companion test owns filesystem
// discovery, so loading this registry never reads a project or spawns a tool.

// Object.freeze over a Set does not stop .add(); this criterion gates a
// destructive opt-in, so the vocabulary is a frozen array with a has() view.
const VERDICT_NAMES = Object.freeze(['learned', 'breaks', 'safe-by-construction']);
const VERDICTS = Object.freeze({
  has: value => VERDICT_NAMES.includes(value),
  values: () => VERDICT_NAMES,
});

// Freezing the array alone leaves every entry mutable: WRAPPER_DIR_READERS[1]
// .verdict = 'learned' silently shrinks unlearnedReaders().  Freeze each one.
const WRAPPER_DIR_READERS = Object.freeze([
  {
    file: 'forge-attempt-recovery.js',
    dirs: Object.freeze(['.gsd/milestones']),
    evidence: 'forge-attempt-recovery.js:1084 — successorUninvoked runs fs.readdirSync(path.dirname(resultFile)) on the directory of the caller-supplied unit result file, only to test whether the successor receipt exists; line 277 joins .gsd/milestones/<milestoneId> to one selected ROADMAP path.',
    verdict: 'safe-by-construction',
    why: 'The enumeration targets the specific result-file directory chosen by the unit sidecar, never the .gsd/milestones or .gsd/tasks root, and only compares names against one derived receipt basename.',
  },
  {
    file: 'forge-dashboard.js',
    dirs: Object.freeze(['.gsd/milestones']),
    evidence: 'forge-dashboard.js:54 — fs.readdirSync(forgeDir), where forgeDir is .gsd/forge; line 255 only prints the milestone path.',
    verdict: 'safe-by-construction',
    why: 'The named forgeDir target at line 53 is the .gsd/forge filter, so its enumeration cannot consume milestone wrapper entries.',
  },
  {
    file: 'forge-decisions-migrate.js',
    dirs: Object.freeze(['.gsd/milestones']),
    evidence: 'forge-decisions-migrate.js:247-261 — milestonesDir is path.join(effectiveCwd, \'.gsd\', \'milestones\') and fs.readdirSync(milestonesDir) feeds milestoneDirs.',
    verdict: 'breaks',
    why: 'The loop expects every top-level name to be a milestone directory and probes it for *-DECISIONS.md; an epoch.md container therefore hides its member milestones.',
  },
  {
    file: 'forge-doctor.js',
    dirs: Object.freeze(['.gsd/milestones', '.gsd/tasks']),
    evidence: 'forge-doctor.js:172,208-213 — collectPlanFiles uses fs.readdirSync and is invoked with both .gsd/milestones and .gsd/tasks.',
    verdict: 'breaks',
    why: 'collectPlanFiles only descends through directory entries and reads loose PLAN files; it does not parse an epoch.md container.',
  },
  {
    file: 'forge-dispatch-resolve.js',
    dirs: Object.freeze(['.gsd/milestones', '.gsd/tasks']),
    evidence: 'forge-dispatch-resolve.js:53-55: resolutionInputs enumerates __dirname and filters runtime .js/.json sources; plan and roadmap paths are caller-selected, not enumerated.',
    verdict: 'safe-by-construction',
    why: 'The specific __dirname target and runtime source extension filter never enumerate milestone or task wrapper directories; selected plan and roadmap files are fingerprinted directly.',
  },
  {
    file: 'forge-distill.js',
    dirs: Object.freeze(['.gsd/milestones']),
    evidence: 'forge-distill.js:35,48-50 — checkEligibility and sourceFiles both join .gsd/milestones/<milestoneId> from a caller-supplied milestoneId, and the only fs.readdirSync call is on path.join(root, \'slices\'), filtered to /^S\\d+$/ directory entries.',
    verdict: 'safe-by-construction',
    why: 'The specific caller-selected milestoneId is joined before any enumeration and readdirSync never targets the .gsd/milestones root itself; distillation only reads loose slice-summary source files below the selected milestone, never a grouped container.',
  },
  {
    file: 'forge-evidence-path.js',
    dirs: Object.freeze(['.gsd/milestones']),
    evidence: 'forge-evidence-path.js:176-177 — msDir is path.join(cwd, \'.gsd\', \'milestones\') and every name from fs.readdirSync(msDir) is added straight into the known-milestone-id set.',
    verdict: 'breaks',
    why: 'Each top-level name is taken to BE a milestone id with no shape check, so a container enters the set as a bogus id while the real ids of its members never do; the longest-prefix match that this set exists to serve then fails for every grouped milestone.',
  },
  {
    file: 'forge-write-coverage.js',
    dirs: Object.freeze(['.gsd/milestones', '.gsd/tasks']),
    evidence: 'forge-write-coverage.js:156-162 — listDir over path.join(cwd, \'.gsd\', bucket) for both \'milestones\' and \'archive\', gated by entityKind(ownerId) !== \'milestone\'; the same shape at :209-215 over .gsd/tasks gated by entityKind(taskId) !== \'task\'.',
    verdict: 'breaks',
    why: 'The entityKind guard stops a container from being MISREAD as a milestone, but it does not descend into one, so every member milestone below it is skipped and the coverage denominator silently shrinks — the same failure shape as forge-decisions-migrate.js, minus the bogus entry.',
  },
  {
    file: 'forge-epoch-group.js',
    dirs: Object.freeze(['.gsd/milestones', '.gsd/tasks']),
    evidence: 'forge-epoch-group.js:202-205 — listWrapperDirs(parent) then entries(parent), followed by if (!entry.isDirectory()) continue.',
    verdict: 'safe-by-construction',
    why: 'The explicit entry.isDirectory() filter intentionally limits this writer to loose wrapper directories; existing epoch.md containers are skipped rather than misread as wrappers.',
  },
  {
    file: 'forge-gsd-census.js',
    dirs: Object.freeze(['.gsd/milestones', '.gsd/tasks']),
    evidence: 'forge-gsd-census.js:333-334 — census() calls walkTreeDirs(cwd, \'.gsd/milestones\') and walkTreeDirs(cwd, \'.gsd/tasks\'); walkTreeDirs:281 fs.readdirSync(parentAbs) and :287 if (!entry.isDirectory()) continue.',
    verdict: 'breaks',
    why: 'Both wrapper roots are enumerated directly (not below a caller-selected unit) and every non-directory entry is discarded, so an epoch.md container is dropped rather than parsed — the same shape as forge-status.js. The consequence is specific to this module: the census exists to prove no bytes were lost, so grouped milestone/task mass would silently vanish from trees.totals and a post-sweep compare would read as a shrink instead of a relocation.',
  },
  {
    file: 'forge-ids.js',
    dirs: Object.freeze(['.gsd/milestones', '.gsd/tasks']),
    evidence: 'forge-ids.js:249-280 — listExistingIds readdirSync(d) then reads grouped .md files with forge-grouped-file.readGroupedUnits().',
    verdict: 'learned',
    why: 'After listing the roots, listExistingIds explicitly recognizes grouped containers and adds each parsed unit id (or wrapper marker left side).',
  },
  {
    file: 'forge-smoke.js',
    dirs: Object.freeze(['.gsd/milestones']),
    evidence: 'forge-smoke.js:278,306,323,356,364,370 â€” fs.mkdirSync/fs.writeFileSync create deterministic fixture paths; :5043 enumerates only walk(path.join(gsd, \'forge\')).',
    verdict: 'safe-by-construction',
    why: 'The specific snapshotForge filter walks only path.join(gsd, \'forge\'); milestone occurrences are deterministic fixture construction, so no third-party wrapper root is enumerated.',
  },
  {
    file: 'forge-panel-probe.js',
    dirs: Object.freeze(['.gsd/milestones', '.gsd/tasks']),
    evidence: 'forge-panel-probe.js:sourceSnapshot fingerprints explicit personal bound-work STATE/PLAN paths; readdirSync locates Code resources and opendirSync lists only .gsd/forge/questions.',
    verdict: 'safe-by-construction',
    why: 'Specific bound-work IDs select terminal files directly; the probe never enumerates milestone or task wrapper roots. Question and Code-resource enumeration cannot consume wrapper entries; uncertain source stability remains unknown.',
  },
  {
    file: 'forge-memory-migrate.js',
    dirs: Object.freeze(['.gsd/milestones']),
    evidence: 'forge-memory-migrate.js:184-204 — fs.readdirSync(milestonesDir) and stat.isDirectory() select milestone directories.',
    verdict: 'breaks',
    why: 'resolveViaFilesystem searches only loose milestone directories and their slices; it has no grouped-file reader for epoch.md.',
  },
  {
    file: 'forge-runs.js',
    dirs: Object.freeze(['.gsd/milestones']),
    evidence: 'forge-runs.js:49 — listAll enumerates only runsDir; line 200 constructs a milestone path without listing it.',
    verdict: 'safe-by-construction',
    why: 'The specific f.endsWith(\'.json\') filter is applied to .gsd/forge/runs, not to .gsd/milestones, so wrapper containers are never inputs to this enumeration.',
  },
  {
    file: 'forge-parallelism.js',
    dirs: Object.freeze(['.gsd/tasks']),
    evidence: 'forge-parallelism.js:165-172 — discoverTasks joins path.join(sliceDir, \'tasks\') and fs.readdirSync(tasksRoot), then filters entries with /^T\\d+(\\.\\d+)?$/.',
    verdict: 'safe-by-construction',
    why: 'The specific caller-supplied sliceDir plus the /^T\\d+/ name filter confine this enumeration to a slice-local tasks directory; it never enumerates the .gsd/tasks or .gsd/milestones wrapper roots.',
  },
  {
    file: 'forge-route-audit.js',
    dirs: Object.freeze(['.gsd/milestones']),
    evidence: 'forge-route-audit.js:20,31 — milestone mentions are route-identity documentation; the module has no fs.readdirSync call.',
    verdict: 'safe-by-construction',
    why: 'The absence of fs.readdirSync is the specific filter: this audit consumes recorded route data rather than enumerating wrapper directories.',
  },
  {
    file: 'forge-state.js',
    dirs: Object.freeze(['.gsd/milestones']),
    evidence: 'forge-state.js:33 — stateFile constructs one .gsd/milestones/<id>/<id>-STATE.md path; it has no fs.readdirSync call.',
    verdict: 'safe-by-construction',
    why: 'The caller-supplied milestoneId path construction is the specific filter; forge-state never enumerates the milestone root.',
  },
  {
    file: 'forge-status.js',
    dirs: Object.freeze(['.gsd/milestones', '.gsd/tasks']),
    evidence: 'forge-status.js:127 and 268 — readdirSync(tasksDir) and readdirSync(milestonesDir) filter entries with isDirectory().',
    verdict: 'breaks',
    why: 'Both root scans discard epoch.md containers via entry.isDirectory(), so grouped task and milestone units disappear from the status model.',
  },
  {
    file: 'forge-statusline.js',
    dirs: Object.freeze(['.gsd/milestones']),
    evidence: 'forge-statusline.js:182 reads one milestone ROADMAP; lines 209,213,580 enumerate only .gsd/forge paths.',
    verdict: 'safe-by-construction',
    why: 'The concrete .json, evidence-*.jsonl, and pause-* filters operate below .gsd/forge, never on the milestone root.',
  },
  {
    file: 'forge-sweep-delete.js',
    dirs: Object.freeze(['.gsd/milestones', '.gsd/tasks']),
    evidence: 'forge-sweep-delete.js:137-148 — enumerateWrappers walks WRAPPER_ROOTS directly with fs.readdirSync(root, { withFileTypes: true }) and the specific if (!entry.isDirectory()) continue filter before treating an entry as a candidate.',
    verdict: 'safe-by-construction',
    why: 'The specific entry.isDirectory() filter accepts only directory entries as deletion candidates, matching forge-epoch-group.js\'s shape; a grouped epoch.md container is a file, so it is skipped rather than misread as a wrapper unit, and this module never groups or parses container bytes — D11\'s container prohibition is intact.',
  },
  {
    file: 'forge-surgical-reset.js',
    dirs: Object.freeze(['.gsd/milestones']),
    evidence: 'forge-surgical-reset.js:9 is a documentation example of a milestone path; the module has no fs.readdirSync call.',
    verdict: 'safe-by-construction',
    why: 'No directory enumeration exists in this script, so an epoch container cannot be selected by it.',
  },
  {
    file: 'forge-unit-controller.js',
    dirs: Object.freeze(['.gsd/milestones']),
    evidence: 'forge-unit-controller.js:227-232 — discoverInventory receives one milestone id, builds .gsd/milestones/<id>, and enumerates only inside that selected milestone and its slices/tasks.',
    verdict: 'safe-by-construction',
    why: 'The specific caller-selected milestone id is joined before firstExisting enumerates; the controller never lists the .gsd/milestones wrapper root, so an epoch.md container cannot be consumed as a milestone directory.',
  },
  {
    file: 'forge-verifier.js',
    dirs: Object.freeze(['.gsd/milestones']),
    evidence: 'forge-verifier.js:922-935 — discoverTaskPlans uses fs.readdirSync(sliceDir/tasks), below a caller-selected milestone and slice.',
    verdict: 'safe-by-construction',
    why: 'The specific /^T\\d{2}$/ task-name filter applies only after the selected slice/tasks path; it never enumerates .gsd/milestones or .gsd/tasks roots.',
  },
  {
    file: 'forge-workspace.js',
    dirs: Object.freeze(['.gsd/milestones', '.gsd/tasks']),
    evidence: 'forge-workspace.js:113 — fs.readdirSync(gsd), where gsd is path.join(dir, \'.gsd\') (line 106); \'milestones\' and \'tasks\' appear at line 51 only as names inside the WORK_ENTRIES presence list. The second enumeration, line 965, walks repository directories and prunes every dotted name (including .gsd).',
    verdict: 'safe-by-construction',
    why: 'Both enumerations stop above the wrapper roots: the classify() readdir lists .gsd itself and only tests membership of the specific names \'milestones\'/\'tasks\', and the discovery walk filters out dotted directories before descending, so neither ever consumes a milestone or task wrapper entry.',
  },
  {
    file: 'forge-linked-task.js',
    dirs: Object.freeze(['.gsd/tasks']),
    evidence: 'forge-linked-task.js:briefState enumerates only .gsd/tasks/<selected validated task>; noLinks checks its ancestors before the exact BRIEF ownership/collision check.',
    verdict: 'safe-by-construction',
    why: 'The specific validated task id selects the directory before readdirSync; it never enumerates the .gsd/tasks wrapper root or treats a grouped container as a task.',
  },
  {
    file: 'forge-native-recovery-delivery.js',
    dirs: Object.freeze(['.gsd/milestones']),
    evidence: 'forge-native-recovery-delivery.js:687 enumerates the validated TEMP receipt parent, filtered by the selected receipt basename prefix and .json; milestone paths select explicit research files.',
    verdict: 'safe-by-construction',
    why: 'The specific receipt directory and basename/.json filter never enumerate .gsd/milestones; wrapper entries cannot become returned receipt candidates.',
  },
  {
    file: 'forge-orchestrate.js',
    dirs: Object.freeze(['.gsd/milestones']),
    evidence: 'forge-orchestrate.js:652 enumerates leases.leasesDir(cwd), which is .gsd/forge/leases, and filters SHA256 .json filenames; milestone paths select one explicit id.',
    verdict: 'safe-by-construction',
    why: 'The specific lease directory and hash.json filename filter never enumerate the milestone wrapper root; invalid or symlinked lease records still refuse.',
  },
  {
    file: 'forge-review-policy.js',
    dirs: Object.freeze(['.gsd/milestones']),
    evidence: 'forge-review-policy.js:slicesOf joins .gsd/milestones/<validated caller milestone>/slices before its only readdirSync; names pass SLICE_ID_RE, with recorded slice events as the other source.',
    verdict: 'safe-by-construction',
    why: 'The specific validated milestone selects its slices directory before enumeration; the SLICE_ID_RE filter never enumerates the .gsd/milestones or .gsd/tasks wrapper roots or consumes grouped containers as units.',
  },
  {
    file: 'forge-execution-batch.js',
    dirs: Object.freeze(['.gsd/milestones']),
    evidence: 'forge-execution-batch.js:87,357-379,538-545 — BATCH_SEGMENTS is .gsd/forge/batches; the only readdirSync calls inspect one selected batch/progress/mN directory and that batch-metadata root filtered by BATCH_ID. Milestone/slice/task plan paths are explicitly selected.',
    verdict: 'safe-by-construction',
    why: 'The specific .gsd/forge/batches metadata targets and closed batch-id/contiguous-progress filters never enumerate .gsd/milestones or .gsd/tasks wrapper roots. Selected loose-plan paths remain individually validated; this is not a claim of grouped-container reading support.',
  },
  {
    file: 'forge-plan-validation.js',
    dirs: Object.freeze(['.gsd/milestones']),
    evidence: 'forge-plan-validation.js:914,1188,1379,1443 — enumeration is confined to .gsd/forge/transactions filtered by .json, .gsd/forge/plan-validations/<milestone>/<slice>, the selected milestone mutation directory, and plan-validations/.staging. The plan walk at658 uses lstat on explicitly selected .gsd/milestones/<id>/slices/<id>/tasks/<id> paths.',
    verdict: 'safe-by-construction',
    why: 'The specific controller-record and mutation-chain/staging directories never enumerate milestone/task wrapper roots; selected plan components use exact safe ids and no-follow lstat rather than directory discovery. Missing or grouped loose-plan paths still refuse; grouped-container compatibility is not asserted.',
  },
].map(Object.freeze));

function unlearnedReaders() {
  return WRAPPER_DIR_READERS.filter(reader => reader.verdict === 'breaks');
}

module.exports = { VERDICTS, VERDICT_NAMES, WRAPPER_DIR_READERS, unlearnedReaders };
