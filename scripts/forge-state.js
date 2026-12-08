#!/usr/bin/env node
// forge-state — Per-milestone state file reader/writer
//
// Parses and writes .gsd/milestones/M###/M###-STATE.md per shared/forge-state.md §1.
// Also reads pre-M004 legacy .gsd/STATE.md format for migration.
//
// Library exports:
//   read(cwd, milestoneId) → State | null
//   write(cwd, state) → string (file path)
//   updateFields(cwd, milestoneId, patch) → State
//   pushRecentUnit(cwd, milestoneId, entry) → State
//   readLegacyStateFile(cwd) → LegacyState | null
//
// CLI usage:
//   node forge-state.js --read M065 [--cwd <path>]
//   node forge-state.js --create M065 --phase plan-milestone --next-action "..."
//   node forge-state.js --update M065 --json '{"phase":"execute-task","task":"T03"}'

'use strict';

const fs   = require('fs');
const crypto = require('crypto');
const path = require('path');
const lock = require('./forge-lock.js');
const { normalizeHostRuntime } = require('./forge-runtime.js');

const VALID_PHASES = new Set([
  'idle',
  'estimate-milestone', 'plan-milestone', 'discuss-milestone', 'research-milestone',
  'plan-slice', 'research-slice', 'execute-task',
  'complete-slice', 'complete-milestone',
  'resume', 'blocked',
]);

function statePath(cwd, milestoneId) {
  return path.join(cwd, '.gsd', 'milestones', milestoneId, `${milestoneId}-STATE.md`);
}

// ── YAML frontmatter helpers (tiny — handle only key:value lines) ───────────
function parseFrontmatter(text) {
  const m = text.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!m) return { frontmatter: {}, body: text };
  const lines = m[1].split('\n');
  const fm = {};
  for (const line of lines) {
    const kv = line.match(/^([\w_-]+):\s*(.*)$/);
    if (kv) fm[kv[1]] = kv[2].trim();
  }
  return { frontmatter: fm, body: text.slice(m[0].length) };
}

function serializeFrontmatter(fm) {
  const lines = Object.entries(fm)
    .filter(([_, v]) => v !== undefined && v !== null)
    .map(([k, v]) => `${k}: ${v}`);
  return `---\n${lines.join('\n')}\n---\n`;
}

// ── Body field extractors ───────────────────────────────────────────────────
function extractBoldField(body, label) {
  const re = new RegExp(`^\\*\\*${label}:\\*\\*\\s*(.+)$`, 'mi');
  const m = body.match(re);
  return m ? m[1].trim() : null;
}

function extractSection(body, heading) {
  // Match "## heading" followed by content until next ## or end.
  // The lookahead ends on end-of-STRING — `$` would end on end-of-LINE under the
  // `m` flag (needed by `^##`), truncating the section to its first line.
  const re = new RegExp(`^##\\s+${heading.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\$&')}\\s*\\n([\\s\\S]*?)(?=\\n##\\s|(?![\\s\\S]))`, 'mi');
  const m = body.match(re);
  return m ? m[1].trim() : null;
}

// ── Public API ──────────────────────────────────────────────────────────────
function read(cwd, milestoneId) {
  const file = statePath(cwd, milestoneId);
  if (!fs.existsSync(file)) return null;
  return parseState(file, milestoneId, fs.readFileSync(file, 'utf8'));
}
function readFromBytes(cwd, milestoneId, bytes) {
  return Buffer.isBuffer(bytes) ? parseState(statePath(cwd, milestoneId), milestoneId, bytes.toString('utf8')) : null;
}
function parseState(file, milestoneId, raw) {
  const { frontmatter, body } = parseFrontmatter(raw);

  return {
    file,
    milestone: frontmatter.milestone || milestoneId,
    kind: frontmatter.kind || 'milestone',
    created: frontmatter.created,
    last_updated: frontmatter.last_updated,
    isolation_mode: frontmatter.isolation_mode || 'shared',
    owner: frontmatter.owner,
    host_runtime: frontmatter.host_runtime,
    worker_engine: frontmatter.worker_engine,
    session: frontmatter.session,
    heartbeat: frontmatter.heartbeat,
    expires_at: frontmatter.expires_at,

    active_slice: extractBoldField(body, 'Active Slice') || '—',
    active_task:  extractBoldField(body, 'Active Task')  || '—',
    phase:        extractBoldField(body, 'Phase')        || 'idle',
    auto_mode:    extractBoldField(body, 'Auto-mode')    || 'off',
    next_action:  extractBoldField(body, 'Next Action')  || '',

    recent_units: extractSection(body, 'Recent units \\(last 10\\)'),
    notes:        extractSection(body, 'Notes'),

    _raw: raw,
    _frontmatter: frontmatter,
  };
}

function writeAtomic(file, content) {
  const dir = path.dirname(file);
  const temp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`);
  fs.writeFileSync(temp, content, 'utf8');
  fs.renameSync(temp, file);
}

function render(cwd, state, options = {}) {
  if (!state.milestone) throw new Error('forge-state.write: state.milestone required');
  const milestoneId = state.milestone;
  const dir = path.dirname(statePath(cwd, milestoneId));
  if (!fs.existsSync(dir)) throw new Error(`forge-state.write: milestone dir missing: ${dir}`);

  if (state.phase && !VALID_PHASES.has(state.phase)) {
    throw new Error(`forge-state.write: invalid phase "${state.phase}"`);
  }

  const nowIso = options.at === undefined ? new Date().toISOString() : options.at;
  if (typeof nowIso !== 'string' || !Number.isFinite(Date.parse(nowIso)) || new Date(Date.parse(nowIso)).toISOString() !== nowIso) {
    throw new Error('forge-state.render: explicit at must be canonical ISO');
  }
  const fm = Object.assign({}, state._frontmatter || {}, {
    milestone: milestoneId,
    kind: state.kind || 'milestone',
    created: state.created || nowIso,
    last_updated: nowIso,
    isolation_mode: state.isolation_mode || 'shared',
  });
  // Metadata is additive. Omitted legacy values are neither inferred nor
  // backfilled; supplied hosts validate at this persistence boundary.
  for (const key of ['owner', 'worker_engine', 'session', 'heartbeat', 'expires_at']) {
    if (Object.prototype.hasOwnProperty.call(state, key)) fm[key] = state[key];
  }
  if (Object.prototype.hasOwnProperty.call(state, 'host_runtime')) {
    fm.host_runtime = state.host_runtime === undefined || state.host_runtime === null || state.host_runtime === ''
      ? state.host_runtime : normalizeHostRuntime(state.host_runtime);
  }

  const lines = [];
  lines.push(`# ${milestoneId} State`);
  lines.push('');
  lines.push(`**Active Slice:** ${state.active_slice || '—'}`);
  lines.push(`**Active Task:** ${state.active_task || '—'}`);
  lines.push(`**Phase:** ${state.phase || 'idle'}`);
  lines.push(`**Auto-mode:** ${state.auto_mode || 'off'}`);
  lines.push(`**Next Action:** ${state.next_action || ''}`);
  lines.push('');

  if (state.recent_units && state.recent_units.trim()) {
    lines.push('## Recent units (last 10)');
    lines.push('');
    lines.push(state.recent_units.trim());
    lines.push('');
  }

  if (state.notes && state.notes.trim()) {
    lines.push('## Notes');
    lines.push('');
    lines.push(state.notes.trim());
    lines.push('');
  }

  const content = serializeFrontmatter(fm) + '\n' + lines.join('\n');
  return { file: statePath(cwd, milestoneId), content };
}

function write(cwd, state) {
  const handle = lock.acquireSync(cwd, `state-${state.milestone}`, { holderRunId: state.milestone, retries: 80 });
  try {
    const current = read(cwd, state.milestone);
    const merged = current ? Object.assign({}, current, state) : state;
    const rendered = render(cwd, merged);
    writeAtomic(rendered.file, rendered.content);
    return rendered.file;
  } finally { handle.release(); }
}

function updateFields(cwd, milestoneId, patch) {
  const handle = lock.acquireSync(cwd, `state-${milestoneId}`, { holderRunId: milestoneId, retries: 80 });
  try {
    const current = read(cwd, milestoneId);
    if (!current) throw new Error(`forge-state.updateFields: ${milestoneId} not found`);
    const next = Object.assign({}, current, patch);
    const rendered = render(cwd, next);
    writeAtomic(rendered.file, rendered.content);
    return read(cwd, milestoneId);
  } finally { handle.release(); }
}

// Exact canonical STATE postimages for a prepared controller transaction. These
// records are data, not authorization: the controller still validates begin/lease/owner.
const stateDigest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
function preparedShape(prepared) {
  if (!prepared || typeof prepared !== 'object' || Array.isArray(prepared)
      || Object.keys(prepared).sort().join(',') !== 'after_sha256,before_sha256,content'
      || !/^[a-f0-9]{64}$/.test(prepared.before_sha256) || !/^[a-f0-9]{64}$/.test(prepared.after_sha256)
      || typeof prepared.content !== 'string' || stateDigest(Buffer.from(prepared.content, 'utf8')) !== prepared.after_sha256) {
    throw new Error('forge-state: invalid prepared postimage');
  }
  return prepared;
}
function withStateMutex(cwd, milestoneId, callback) {
  const handle = lock.acquireSync(cwd, 'state-' + milestoneId, { holderRunId: milestoneId, retries: 80 });
  try { return callback(); } finally { handle.release(); }
}
function prepareUpdateFields(cwd, milestoneId, patch, options = {}) {
  return withStateMutex(cwd, milestoneId, () => {
    const file = statePath(cwd, milestoneId);
    if (!fs.existsSync(file)) throw new Error('forge-state.prepareUpdateFields: ' + milestoneId + ' not found');
    return prepareUpdateFieldsFromBytes(cwd, milestoneId, patch, fs.readFileSync(file), options);
  });
}
// A controller fenced by verified workspace custody can derive a proposed
// postimage from its observed STATE bytes without acquiring a new state lock.
// The canonical commit still checks the prepared bytes under the state mutex.
function prepareUpdateFieldsFromBytes(cwd, milestoneId, patch, before, options) {
  const file = statePath(cwd, milestoneId);
  const current = readFromBytes(cwd, milestoneId, before);
  if (!current) throw new Error('forge-state: prepared STATE missing');
  const rendered = render(cwd, Object.assign({}, current, patch), options);
  if (rendered.file !== file) throw new Error('forge-state: prepared path mismatch');
  return { before_sha256: stateDigest(before), after_sha256: stateDigest(Buffer.from(rendered.content, 'utf8')), content: rendered.content };
}
function inspectPreparedUpdate(cwd, milestoneId, patch, prepared, options) {
  preparedShape(prepared);
  const file = statePath(cwd, milestoneId), bytes = fs.readFileSync(file), currentSha = stateDigest(bytes);
  if (currentSha !== prepared.before_sha256 && currentSha !== prepared.after_sha256) throw new Error('forge-state: prepared preimage mismatch');
  const current = read(cwd, milestoneId);
  if (!current) throw new Error('forge-state: prepared STATE missing');
  const rendered = render(cwd, Object.assign({}, current, patch), options);
  if (rendered.file !== file || rendered.content !== prepared.content) throw new Error('forge-state: prepared canonical postimage mismatch');
  return { file, currentSha };
}
function assertPreparedUpdate(cwd, milestoneId, patch, prepared, options = {}) {
  return withStateMutex(cwd, milestoneId, () => { inspectPreparedUpdate(cwd, milestoneId, patch, prepared, options); return true; });
}
function commitPreparedUpdate(cwd, milestoneId, patch, prepared, options = {}, publish = writeAtomic) {
  return withStateMutex(cwd, milestoneId, () => {
    const checked = inspectPreparedUpdate(cwd, milestoneId, patch, prepared, options);
    if (checked.currentSha !== prepared.after_sha256) {
      publish(checked.file, prepared.content);
      if (publish !== writeAtomic && stateDigest(fs.readFileSync(checked.file)) !== prepared.after_sha256) {
        throw new Error('forge-state: prepared postimage differs after publication');
      }
    }
    return read(cwd, milestoneId);
  });
}

// Push a one-line entry to "Recent units" section, keep last 10
function pushRecentUnit(cwd, milestoneId, entry) {
  const handle = lock.acquireSync(cwd, `state-${milestoneId}`, { holderRunId: milestoneId, retries: 80 });
  try {
    const current = read(cwd, milestoneId);
    if (!current) throw new Error(`forge-state.pushRecentUnit: ${milestoneId} not found`);
    const existing = (current.recent_units || '').split('\n').map(l => l.trim()).filter(Boolean);
    existing.push(entry);
    const next = Object.assign({}, current, { recent_units: existing.slice(-10).join('\n') });
    const rendered = render(cwd, next);
    writeAtomic(rendered.file, rendered.content);
    return read(cwd, milestoneId);
  } finally { handle.release(); }
}

// Read legacy .gsd/STATE.md (pre-M004 single-run format) — for migration support
function readLegacyStateFile(cwd) {
  const file = path.join(cwd, '.gsd', 'STATE.md');
  if (!fs.existsSync(file)) return null;
  const raw = fs.readFileSync(file, 'utf8');
  if (raw.startsWith('<!-- AUTO-GENERATED')) return null;  // already dashboard

  const milestoneText = (raw.match(/\*\*Active Milestone:\*\*\s*([^\n]+)/i) || [])[1];
  if (!milestoneText) return null;

  return {
    file,
    raw,
    active_milestone: milestoneText.trim(),
    active_slice:     (raw.match(/\*\*Active Slice:\*\*\s*([^\n]+)/i) || [, '—'])[1].trim(),
    active_task:      (raw.match(/\*\*Active Task:\*\*\s*([^\n]+)/i)  || [, '—'])[1].trim(),
    phase:            (raw.match(/\*\*Phase:\*\*\s*([^\n]+)/i)        || [, 'idle'])[1].trim(),
    auto_mode:        (raw.match(/\*\*Auto-mode:\*\*\s*([^\n]+)/i)    || [, 'off'])[1].trim(),
  };
}

// ── CLI ─────────────────────────────────────────────────────────────────────
function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) { args[key] = next; i++; }
    else { args[key] = true; }
  }
  return args;
}

function cliMain() {
  const args = parseArgs(process.argv.slice(2));
  const cwd  = args.cwd || process.cwd();

  if (args.help) {
    process.stdout.write(`forge-state — per-milestone STATE reader/writer

Flags:
  --read <M###>             print parsed state (null if missing)
  --create <M###>           initialize new state file
    --phase <phase>           required
    --next-action <text>      required
    --auto-mode <on|off>      default off
    --isolation-mode <m>      default shared
    --slice <S##>             optional active_slice
    --task <T##>              optional active_task
  --update <M###>           update fields (accepts convenience flags OR --json)
    --phase <phase>           shortcut for {phase: ...}
    --slice <S##>             shortcut for {active_slice: ...}
    --task <T##>              shortcut for {active_task: ...}
    --next-action <text>      shortcut for {next_action: ...}
    --auto-mode <on|off>      shortcut for {auto_mode: ...}
    --json '{"phase":"...","active_task":"T03"}'  (overrides above on key collision)
  --push-recent <M###>      push to Recent units
    --entry '<text>'
  --read-legacy             print parsed legacy .gsd/STATE.md
  --cwd <path>              override working directory
`);
    return;
  }

  try {
    if (args.read) {
      const r = read(cwd, args.read);
      process.stdout.write(JSON.stringify(r, null, 2) + '\n');
      if (!r) process.exit(1);
    } else if (args.create) {
      const state = {
        milestone: args.create,
        phase: args.phase || 'idle',
        next_action: args['next-action'] || '',
        auto_mode: args['auto-mode'] || 'off',
        isolation_mode: args['isolation-mode'] || 'shared',
      };
      // M005.2+: convenience flags also work on --create
      if (args.slice) state.active_slice = args.slice;
      if (args.task)  state.active_task  = args.task;
      const file = write(cwd, state);
      process.stdout.write(file + '\n');
    } else if (args.update) {
      // M005.2+: build patch from convenience flags AND --json (json takes precedence on collision)
      const patch = {};
      if (args.phase)        patch.phase        = args.phase;
      if (args.slice)        patch.active_slice = args.slice;
      if (args.task)         patch.active_task  = args.task;
      if (args['next-action']) patch.next_action = args['next-action'];
      if (args['auto-mode']) patch.auto_mode    = args['auto-mode'];
      if (args.json) Object.assign(patch, JSON.parse(args.json));
      const r = updateFields(cwd, args.update, patch);
      process.stdout.write(JSON.stringify(r, null, 2) + '\n');
    } else if (args['push-recent']) {
      const r = pushRecentUnit(cwd, args['push-recent'], args.entry || '');
      process.stdout.write(JSON.stringify(r, null, 2) + '\n');
    } else if (args['read-legacy']) {
      const r = readLegacyStateFile(cwd);
      process.stdout.write(JSON.stringify(r, null, 2) + '\n');
      if (!r) process.exit(1);
    } else {
      process.stderr.write('forge-state: unknown command. Use --help.\n');
      process.exit(2);
    }
  } catch (e) {
    process.stderr.write(`forge-state error: ${e.message}\n`);
    process.exit(1);
  }
}

if (require.main === module) cliMain();

module.exports = {
  read, write, updateFields, prepareUpdateFields, assertPreparedUpdate, commitPreparedUpdate, pushRecentUnit, readLegacyStateFile,
  statePath, VALID_PHASES, writeAtomic,
};
Object.defineProperties(module.exports, {
  readFromBytes: { value: readFromBytes },
  prepareUpdateFieldsFromBytes: { value: prepareUpdateFieldsFromBytes },
});
