#!/usr/bin/env node
'use strict';

/** Standalone Node test for the JSONL app-server client. */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const childProcess = require('child_process');
const crypto = require('crypto');
const ownedMocks = createOwnedMockTracker();
const grandchildReleases = [];
let activeMockFile = null, activeRegistryFile = null;
const {
  startAppServerTurn, encodeMessage, decodeLine, INTERRUPT_OUTCOMES, INTERRUPT_GRACE_MS,
  RETENTION_LIMITS, TURN_STATUS_SUCCESS, STDERR_TAIL_BYTES, tailBytes,
  isContextNotification, APPSERVER_LIVENESS_CODES, LIVENESS_INTERVAL_MS, LOCAL_PROOF_INTERVAL_MS,
  DEFAULT_PROGRESS_INTERVAL_MS, APPSERVER_TERMINAL_CODES, APPSERVER_TERMINAL_MESSAGES, CODEX_TERMINAL_ERROR_INFO,
  INBOUND_REQUEST_CLASSES, APPSERVER_INPUT_CODES, APPSERVER_INPUT_MESSAGES,
} = loadTrackedAppServerClient();
const { classifyError, isTransient } = require('./forge-classify-error');
const { observation, progressLine, readProgressLine } = require('./forge-sidecar-diagnostic');

assert.strictEqual(isContextNotification({ method: 'item/started', params: { item: { id: 'cmp-1', type: 'contextCompaction' } } }), true);
assert.strictEqual(isContextNotification({ method: 'item/completed', params: { item: { id: 'cmp-1', type: 'contextCompaction' } } }), true);
assert.strictEqual(isContextNotification({ method: 'item/completed', params: { item: { id: 'm-1', type: 'agentMessage' } } }), false);
assert.strictEqual(isContextNotification({ method: 'thread/compacted', params: { item: { id: 'cmp-1', type: 'contextCompaction' } } }), false);

// Capture only this fixture's actual ChildProcess objects. The temporary wrapper
// is installed before the original module destructures spawn, then restored.
function createOwnedMockTracker() {
  const children = new Set();
  return {
    track(child) {
      children.add(child);
      const retire = () => children.delete(child);
      child.once('exit', retire); child.once('close', retire);
      return child;
    },
    has: child => children.has(child),
    live: () => [...children],
  };
}
function loadTrackedAppServerClient(transformSource) {
  const filename = require.resolve('./forge-appserver-client');
  if (!transformSource) assert.strictEqual(require.cache[filename], undefined, 'fixture spawn tracking must precede the original client import');
  const originalSpawn = childProcess.spawn;
  childProcess.spawn = function(command, args, options) {
    const child = originalSpawn.call(childProcess, command, args, options);
    if (command === process.execPath && activeMockFile && Array.isArray(args)
        && args.length === 2 && args[0] === activeMockFile && args[1] === 'app-server'
        && options?.env?.FORGE_APPSERVER_REGISTRY_FILE === activeRegistryFile) ownedMocks.track(child);
    return child;
  };
  try {
    if (!transformSource) return require(filename);
    const Module = require('module'), copy = new Module(filename + '#ready-ceiling-fixture', module);
    copy.filename = filename; copy.paths = Module._nodeModulePaths(path.dirname(filename));
    copy._compile(transformSource(fs.readFileSync(filename, 'utf8').replace(/^\uFEFF/, '').replace(/^#![^\n]*(?:\n|$)/, ''), copy), filename);
    return copy.exports;
  } finally { childProcess.spawn = originalSpawn; }
}

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'forge-appserver-client-test-'));
}

// Keep this mock dependency-free: it runs under process.execPath, exactly like
// the real app-server process would. It also refuses any post-initialize request
// before the initialized notification, catching an ordering regression.
function writeMockAppServer(dir) {
  const mock = String.raw`
'use strict';
const fs = require('fs');
const mode = process.env.FORGE_APPSERVER_MOCK_MODE || 'happy';
const custodyFeatures = ['apps', 'plugins', 'hooks', 'multi_agent', 'multi_agent_v2'];
const pidFile = process.env.FORGE_APPSERVER_PID_FILE;
if (pidFile) fs.writeFileSync(pidFile, String(process.pid));
// Historical registrations are diagnostic counts only. The outer test retains
// actual owned ChildProcess handles; it must never treat a cached numeric PID
// as authority to terminate a process. Scenario waitForDeath assertions remain
// separate from teardown cleanup.
const registryFile = process.env.FORGE_APPSERVER_REGISTRY_FILE;
if (registryFile) fs.appendFileSync(registryFile, String(process.pid) + '\n');
// A grandchild in the same process group, spawned before the first reply so it is
// guaranteed to exist by the time any timeout fires. killProcessTree's whole reason
// to exist is this process: child.kill() alone leaves it running. It is NOT detached,
// so it belongs to the group the client created and dies with process.kill(-pid).
const grandchildPidFile = process.env.FORGE_APPSERVER_GRANDCHILD_PID_FILE;
if (grandchildPidFile) {
  // A teardown request is private to this fixture and is sent only AFTER the
  // original process-group assertions. It cannot make a broken product kill pass.
  const releaseFile = process.env.FORGE_APPSERVER_GRANDCHILD_RELEASE_FILE;
  const releaseNonce = process.env.FORGE_APPSERVER_GRANDCHILD_RELEASE_NONCE;
  if (!releaseFile || !releaseNonce) process.exit(94);
  const grandchildCode = "const fs=require('fs');const [file,nonce]=process.argv.slice(1);setInterval(()=>{try{if(fs.readFileSync(file,'utf8')===nonce)process.exit(0);}catch{}},10);";
  const grandchild = require('child_process').spawn(process.execPath,
    ['-e', grandchildCode, releaseFile, releaseNonce], { stdio: 'ignore' });
  fs.writeFileSync(grandchildPidFile, String(grandchild.pid));
  if (registryFile) fs.appendFileSync(registryFile, String(grandchild.pid) + '\n');
}
let initialized = false;
let sawInboundReply = false;
let finishInboundReply = null;
// S07 liveness modes: an acknowledged interrupt stops the stream, like a real server.
const LIVENESS_MODES = ['active-stream', 'silent-after-started', 'silent-after-events', 'tool-open', 'tool-loop'];
// S07/T03: tool items carry a sentinel command so leaks into liveness are detectable.
const TOOL_SENTINEL = 'FORGE_T03_PRIVATE_COMMAND_SENTINEL';
const toolItem = (id, command) => ({ id, type: 'commandExecution', command, cwd: '/private/tool/cwd' });
// S01/T04: typed turn failures with provider and stderr sentinels.
const TYPED_FAILURE_MODES = ['model-not-found', 'failed-other-info', 'failed-object-info', 'failed-null-info',
  'interrupted-model-not-found', 'model-not-found-foreign'];
const PROVIDER_SENTINEL = 'FORGE_T04_PROVIDER_SENTINEL';
const STDERR_SENTINEL = 'FORGE_T04_STDERR_SENTINEL';
let streamStopped = false;
const delta = () => ({ method: 'item/agentMessage/delta', params: { itemId: 'msg-1', delta: 'x' } });
// The SERVER stamps what it received, so ordering is proved by the peer's own record
// rather than by reading the client's source and believing it.
const logFile = process.env.FORGE_APPSERVER_LOG_FILE;
function logMethod(message) {
  if (!logFile) return;
  // S04/T02: refusals are logged too (id, code and the refusal text), so the order
  // "-32601 first, then turn/interrupt" is proved by the peer's own record.
  const refusal = message.error ? { id: message.id, error_code: message.error.code, error_message: message.error.message } : {};
  fs.appendFileSync(logFile, JSON.stringify({ method: message.method, params: message.params, at: Date.now(), ...refusal }) + '\n');
}
// S04/T02: inbound requests from the server. Every hostile field carries a provider
// sentinel (params, a forged thread/turn, an unknown method, malformed ids) that must
// never reach a record, error, diagnostic or census.
const INPUT_MODES = ['request-user-input', 'elicitation', 'approval-then-input', 'input-with-completion'];
const INBOUND_SENTINEL = 'FORGE_S04_PROVIDER_SENTINEL';
const hostileParams = () => ({ threadId: INBOUND_SENTINEL + '-thread', turnId: INBOUND_SENTINEL + '-turn',
  itemId: INBOUND_SENTINEL, questions: [{ id: 'q-1', question: INBOUND_SENTINEL + ' token=private /private/path' }] });
process.stdout.write('mock app-server banner (not JSON)\n');
function send(value) { process.stdout.write(JSON.stringify(value) + '\n'); }
function reject(message) { send({ id: message.id, error: { code: -32001, message: 'request before initialized' } }); }
let pending = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  pending += chunk;
  let index;
  while ((index = pending.indexOf('\n')) >= 0) {
    const raw = pending.slice(0, index); pending = pending.slice(index + 1);
    if (!raw) continue;
    let message; try { message = JSON.parse(raw); } catch { process.exit(91); }
    if (Object.prototype.hasOwnProperty.call(message, 'jsonrpc')) process.exit(92);
    if (message.id === 77 && message.error && message.error.code === -32601) sawInboundReply = true;
    logMethod(message);
    if (sawInboundReply && finishInboundReply) {
      const finish = finishInboundReply; finishInboundReply = null; finish();
    }
    if (message.method === 'turn/interrupt') {
      // interrupt-ignored deliberately never answers: that is what makes the grace
      // expire instead of being acknowledged.
      if (mode === 'interrupt-acked') { send({ id: message.id, result: {} }); }
      else if (LIVENESS_MODES.includes(mode) || INPUT_MODES.includes(mode)) { streamStopped = true; send({ id: message.id, result: {} }); }
      else if (mode === 'interrupt-then-completed') {
        // Order matters and is deliberate. turn/completed {status:'interrupted'} is what
        // a real server emits in response to an interrupt (measured: TurnStatus includes
        // 'interrupted'), and it is emitted FIRST, with the RPC ack delayed. If the ack
        // came in the same chunk, the client's ack-handling microtask would beat the 5ms
        // completion watcher and the session would reject on ORDERING alone — the test
        // would pass with the latch deleted. Delaying the ack hands the watcher several
        // ticks in which an unlatched client resolves the timeout as a SUCCESS.
        send({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'interrupted' } } });
        setTimeout(() => { send({ id: message.id, result: {} }); }, 40);
      }
      continue;
    }
    if (message.method === 'initialize') {
      if (mode === 'busy') { send({ id: message.id, error: { code: -32001, message: 'app-server busy' } }); continue; }
      send({ id: message.id, result: { serverInfo: { name: 'mock' } } });
    } else if (message.method === 'initialized') {
      initialized = true;
    } else if (message.method === 'config/read' && mode.startsWith('windows-custody-')) {
      send({ id: message.id, result: { config: {
        windows: { sandbox: mode === 'windows-custody-config-backend' ? 'unelevated' : 'mxc' },
        web_search: 'disabled', agents: { enabled: false },
        features: Object.fromEntries(custodyFeatures.map(name => [name, false])),
        mcp_servers: mode === 'windows-custody-config-mcp' ? { fixture: { enabled: true } } : {},
      }, layers: [{ name: { type: 'sessionFlags' } },
        { name: { type: 'user', file: require('node:path').join(process.cwd(), '.codex', 'config.toml') } }] } });
    } else if (message.method === 'configRequirements/read' && mode.startsWith('windows-custody-')) {
      send({ id: message.id, result: { requirements: mode === 'windows-custody-managed-rules' ? {} : null } });
    } else if (message.method === 'thread/start') {
      if (!initialized) { reject(message); continue; }
      const custody = mode.startsWith('windows-custody-');
      send({ id: message.id, result: { thread: { id: 'thread-1' }, ...(custody ? {
        activePermissionProfile: mode === 'windows-custody-missing' ? undefined : {
          id: 'forge-custody-' + 'a'.repeat(32), extends: ':workspace',
        },
        cwd: mode === 'windows-custody-other-cwd' ? process.cwd() + '/other' : process.cwd(),
        sandbox: { type: 'workspaceWrite', networkAccess: mode === 'windows-custody-network-enabled' },
      } : {}) } });
    } else if (message.method === 'windowsSandbox/readiness' && mode.startsWith('windows-custody-')) {
      send({ id: message.id, result: { status: mode === 'windows-custody-not-ready' ? 'notConfigured' : 'ready' } });
    } else if (message.method === 'experimentalFeature/list' && mode.startsWith('windows-custody-')) {
      const names = mode === 'windows-custody-missing-features' ? custodyFeatures.slice(0, -1) : custodyFeatures;
      send({ id: message.id, result: { data: names.map(name => ({ name, enabled: name === 'hooks'
        && mode === 'windows-custody-effective-hooks' })), nextCursor: null } });
    } else if (message.method === 'turn/start') {
      if (!initialized) { reject(message); continue; }
      // The turn never starts, so the client never observes a turnId and must not
      // fabricate one: both TurnInterruptParams fields are required.
      if (mode === 'no-turn-start-reply') continue;
      // R15. A completion naming SOMEBODY ELSE'S turn, followed by ours. Sent in this
      // order on purpose: a client that latches on the first turn/completed it sees
      // resolves on the foreign one.
      if (mode === 'foreign-completion') {
        send({ id: message.id, result: { turn: { id: 'turn-1' } } });
        send({ method: 'turn/completed', params: { turn: { id: 'turn-OTHER', status: 'completed' } } });
        setTimeout(() => { send({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } }); }, 15);
        continue;
      }
      // R15. ONLY completions that are not ours: one for another turn, one that names
      // no turn at all. Neither may end this session; it must time out.
      if (mode === 'foreign-only') {
        send({ id: message.id, result: { turn: { id: 'turn-1' } } });
        send({ method: 'turn/completed', params: { turn: { id: 'turn-OTHER', status: 'completed' } } });
        send({ method: 'turn/completed', params: { turn: { status: 'completed' } } });
        continue;
      }
      // R15. Our turn, ended by the model failing rather than by success.
      if (mode === 'completed-failed') {
        send({ id: message.id, result: { turn: { id: 'turn-1' } } });
        send({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'failed' } } });
        continue;
      }
      // S01/T04. Our turn fails with a typed TurnError. The provider message, its
      // details and a transient-looking stderr carry sentinels that must never reach
      // the message, code, diagnostic or census. stderr goes out first and the turn
      // after a short delay, so the tail is already held when the session fails.
      if (mode.startsWith('client-upgrade-')) {
        const sentence = "The 'fixture-model-any' model requires a newer version of Codex. Please upgrade to the latest app or CLI and try again. " + PROVIDER_SENTINEL;
        const text = mode.includes('-json') ? JSON.stringify({error:{message:sentence,type:'invalid_request_error',code:null}}) : sentence;
        if (mode === 'client-upgrade-rpc' || mode === 'client-upgrade-json-rpc') {
          send({ id: message.id, error: { code: 400, message: text, data: { privatePayload: PROVIDER_SENTINEL } } });
          continue;
        }
        send({ id: message.id, result: { turn: { id: 'turn-1' } } });
        const error = mode === 'client-upgrade-details'
          ? { message: PROVIDER_SENTINEL, additionalDetails: text }
          : { message: text, additionalDetails: PROVIDER_SENTINEL };
        const id = mode === 'client-upgrade-foreign' ? 'turn-OTHER' : 'turn-1';
        const status = mode === 'client-upgrade-interrupted' ? 'interrupted' : 'failed';
        send({ method: 'turn/completed', params: { turn: { id, status, items: [], error } } });
        if (mode === 'client-upgrade-foreign') send({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'failed', items: [] } } });
        continue;
      }

      if (TYPED_FAILURE_MODES.includes(mode)) {
        process.stderr.write('mock: network connection terminated 503 ' + STDERR_SENTINEL + '\n');
        const turnError = info => ({ message: PROVIDER_SENTINEL + ' model gpt-missing does not exist (network timeout)',
          codexErrorInfo: info, additionalDetails: PROVIDER_SENTINEL + ' details' });
        const failed = (id, info) => ({ method: 'turn/completed',
          params: { turn: { id, status: 'failed', items: [], error: turnError(info) } } });
        setTimeout(() => {
          send({ id: message.id, result: { turn: { id: 'turn-1' } } });
          if (mode === 'model-not-found') send(failed('turn-1', 'modelNotFound'));
          else if (mode === 'failed-other-info') send(failed('turn-1', 'serverOverloaded'));
          else if (mode === 'failed-object-info') send(failed('turn-1', { httpConnectionFailed: { httpStatusCode: 404 } }));
          else if (mode === 'failed-null-info') send(failed('turn-1', null));
          else if (mode === 'interrupted-model-not-found') {
            send({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'interrupted', items: [],
              error: turnError('modelNotFound') } } });
          } else {
            // model-not-found-foreign: the marker rides ANOTHER turn's completion.
            send(failed('turn-OTHER', 'modelNotFound'));
            send({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'failed', items: [] } } });
          }
        }, 30);
        continue;
      }
      // S04/T02. The turn starts, then the server sends inbound requests. Input modes
      // keep streaming after the request (a turn that would otherwise decide alone)
      // until the client's turn/interrupt stops the stream.
      if (INPUT_MODES.includes(mode) || mode === 'unknown-request') {
        send({ id: message.id, result: { turn: { id: 'turn-1' } } });
        send({ method: 'turn/started', params: { turn: { id: 'turn-1' } } });
        if (mode === 'input-with-completion') {
          // Our completion and the input request in ONE stdout chunk: the completion
          // is matched but not yet settled when the request is handled.
          process.stdout.write([
            { method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } },
            { id: 'req-same-chunk', method: 'item/tool/requestUserInput', params: hostileParams() },
          ].map(value => JSON.stringify(value)).join('\n') + '\n');
          continue;
        }
        if (mode === 'unknown-request') {
          send({ id: { nested: INBOUND_SENTINEL }, method: 'x/' + INBOUND_SENTINEL, params: hostileParams() });
          send({ id: 'bad id ' + INBOUND_SENTINEL, method: 'item/tool/call', params: hostileParams() });
          send({ id: 903, method: 'item/fileChange/requestApproval', params: hostileParams() });
          setTimeout(() => {
            send({ method: 'item/completed', params: { item: { id: 'item-1', type: 'message' } } });
            send({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
          }, 30);
          continue;
        }
        if (mode === 'approval-then-input') {
          for (let i = 0; i < 3; i += 1) send({ id: 600 + i, method: 'execCommandApproval', params: hostileParams() });
        }
        const inputMethod = mode === 'elicitation' ? 'mcpServer/elicitation/request' : 'item/tool/requestUserInput';
        send({ id: mode === 'elicitation' ? 901 : 'req-1', method: inputMethod, params: hostileParams() });
        const tick = setInterval(() => {
          if (streamStopped) { clearInterval(tick); return; }
          send(delta());
        }, 20);
        continue;
      }
      // S07 R1. Exit immediately after a successful completion. The setTimeout is 0ms
      // (not a delay that would hide the window) and exists only so the pipe writes
      // flush before process.exit truncates them.
      if (mode === 'exit-after-completed') {
        send({ id: message.id, result: { turn: { id: 'turn-1' } } });
        send({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
        setTimeout(() => process.exit(0), 0);
        continue;
      }
      // R16. A long newline-free run, then a normal turn: the client must drop the
      // unterminated line AND resynchronise on the next one.
      if (mode === 'oversized-line') {
        send({ id: message.id, result: { turn: { id: 'turn-1' } } });
        // The terminating newline goes out in a LATER chunk on purpose: written back to
        // back, both land in one read and the client sees a complete (if unparseable)
        // line, never an unterminated one. The overflow only exists while the line is
        // still open.
        process.stdout.write('x'.repeat(3000));
        setTimeout(() => {
          process.stdout.write('\n');
          send({ method: 'item/completed', params: { item: { id: 'item-1' } } });
          send({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
        }, 15);
        continue;
      }
      // R16. More of everything the session retains than the caps allow.
      if (mode === 'flood') {
        send({ id: message.id, result: { turn: { id: 'turn-1' } } });
        for (let i = 0; i < 20; i += 1) send({ method: 'item/completed', params: { item: { id: 'item-' + i } } });
        for (let i = 0; i < 3; i += 1) send({ id: 500 + i, method: 'execCommandApproval', params: { command: 'nope' } });
        send({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
        continue;
      }
      // R3. Accented stderr: every char is 2 bytes, so the code-unit cap held roughly
      // twice the bytes the constant names.
      if (mode === 'accented-stderr') {
        process.stderr.write('çãéõ'.repeat(4000));
        send({ id: message.id, result: { turn: { id: 'turn-1' } } });
        setTimeout(() => { send({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } }); }, 15);
        continue;
      }
      // S07 R1. A matching completion arrives but the turn/start response is withheld:
      // settlement is not imminent, so the silence watchdog must still fire.
      if (mode === 'completed-unanswered') {
        send({ method: 'turn/started', params: { turn: { id: 'turn-1' } } });
        send({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
        continue;
      }
      // S07. turn/started is local lifecycle: only what follows it is remote evidence.
      if (LIVENESS_MODES.includes(mode)) {
        send({ id: message.id, result: { turn: { id: 'turn-1' } } });
        send({ method: 'turn/started', params: { turn: { id: 'turn-1' } } });
        if (mode === 'silent-after-events') {
          const count = Number(process.env.FORGE_APPSERVER_MOCK_EVENTS || 3);
          for (let i = 0; i < count; i += 1) send(delta());
        }
        // A commandExecution that starts (remote evidence) and never completes; the
        // optional hold completes the tool and the turn after that many real ms.
        if (mode === 'tool-open') {
          send({ method: 'item/started', params: { item: toolItem('cmd-1', 'echo ' + TOOL_SENTINEL) } });
          const hold = Number(process.env.FORGE_APPSERVER_MOCK_TOOL_HOLD_MS || 0);
          if (hold > 0) {
            setTimeout(() => {
              if (streamStopped) return;
              send({ method: 'item/completed', params: { item: toolItem('cmd-1', 'echo ' + TOOL_SENTINEL) } });
              send({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
            }, hold);
          }
        }
        // Five tool calls with distinct ids; identical {command, cwd} unless DISTINCT.
        // Each completes (a provider report, not a local write), then the turn ends.
        if (mode === 'tool-loop') {
          const distinct = process.env.FORGE_APPSERVER_MOCK_LOOP_DISTINCT === '1';
          for (let i = 0; i < 5; i += 1) {
            const item = toolItem('loop-' + i, 'echo ' + TOOL_SENTINEL + (distinct ? ' ' + i : ''));
            send({ method: 'item/started', params: { item } });
            send({ method: 'item/completed', params: { item } });
          }
          setTimeout(() => {
            send({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
          }, Number(process.env.FORGE_APPSERVER_MOCK_LOOP_HOLD_MS || 300));
        }
        if (mode === 'active-stream') {
          const total = Number(process.env.FORGE_APPSERVER_MOCK_ACTIVE_MS || 1000);
          const startedAt = Date.now();
          const tick = setInterval(() => {
            if (streamStopped) { clearInterval(tick); return; }
            send(delta());
            if (Date.now() - startedAt >= total) {
              clearInterval(tick);
              send({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
            }
          }, 20);
        }
        continue;
      }
      if (mode === 'interrupt-ignored' || mode === 'interrupt-acked' || mode === 'interrupt-then-completed') {
        send({ id: message.id, result: { turn: { id: 'turn-1' }, echoParams: message.params } });
        send({ method: 'turn/started', params: { turn: { id: 'turn-1' } } });
        continue;
      }
      // Echo the params back verbatim: the late-threadId contract is about what the
      // SERVER received, and asserting on the object the caller handed in would prove
      // only that the test can build a literal.
      send({ id: message.id, result: { turn: { id: 'turn-1' }, echoParams: message.params } });
      if (mode === 'timeout') continue;
      if (mode === 'split-multibyte') {
        // Write one JSONL line as raw bytes cut THROUGH a multibyte character, so the
        // client receives the two halves in separate chunks. Decoding each chunk on its
        // own yields U+FFFD; only a decoder that carries state across chunks recovers it.
        const line = Buffer.from(JSON.stringify({ method: 'item/completed', params: { item: { id: 'item-1', type: 'message', text: 'çãé — resumo' } } }) + '\n', 'utf8');
        const cut = line.indexOf(Buffer.from('ã', 'utf8')) + 1;
        process.stdout.write(line.subarray(0, cut));
        setTimeout(() => {
          process.stdout.write(line.subarray(cut));
          send({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
        }, 10);
        continue;
      }
      send({ id: 77, method: 'execCommandApproval', params: { command: 'nope' } });
      // Two shapes a real server can emit that route to nothing (R10): a bare object,
      // and a response to an id the client never issued.
      send({ note: 'neither id nor method' });
      send({ id: 4242, result: { stray: true } });
      // Completion follows the actual refusal, not a scheduler-dependent 12ms race.
      // Missing replies still fail within the existing 1500ms caller budget.
      const inboundReplyTimeout = setTimeout(() => {
        process.stderr.write('client silently ignored inbound request'); process.exit(93);
      }, 1500);
      finishInboundReply = () => {
        clearTimeout(inboundReplyTimeout);
        if (mode === 'formal-compaction') {
          send({ method: 'item/started', params: { item: { id: 'compact-1', type: 'contextCompaction' } } });
          send({ method: 'item/completed', params: { item: { id: 'compact-1', type: 'contextCompaction' } } });
        }
        send({ method: 'item/completed', params: { item: { id: 'item-1', type: 'message' } } });
        send({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
      };
      if (sawInboundReply) {
        const finish = finishInboundReply; finishInboundReply = null; finish();
      }
    }
  }
});
setInterval(() => {}, 1000);
`;
  const file = path.join(dir, 'mock-app-server.js');
  fs.writeFileSync(file, mock, 'utf8');
  activeMockFile = file;
  return file;
}

function testMockInboundReplyHandshake(mock) {
  // Run the exact generated mock with virtual time and IO; no process or sleep.
  const source = fs.readFileSync(mock, 'utf8');
  function peer(mode = 'happy') {
    let now = 0;
    const timers = [], handlers = {}, output = [], exits = [], errors = [];
    const schedule = (fn, ms) => { const timer = { at: now + ms, fn, cancelled: false }; timers.push(timer); return timer; };
    require('vm').runInNewContext(source, {
      require(name) { assert.strictEqual(name, 'fs'); return {}; }, Buffer,
      setTimeout: schedule, clearTimeout(timer) { timer.cancelled = true; }, setInterval() {},
      process: { env: { FORGE_APPSERVER_MOCK_MODE: mode },
        stdin: { setEncoding() {}, on(event, fn) { handlers[event] = fn; } },
        stdout: { write(value) { output.push(String(value)); } },
        stderr: { write(value) { errors.push(String(value)); } },
        exit(code) { exits.push(code); } },
    }, { filename: mock });
    const input = value => handlers.data(JSON.stringify(value) + '\n');
    input({ id: 1, method: 'initialize' }); input({ method: 'initialized' });
    input({ id: 2, method: 'thread/start', params: {} });
    input({ id: 3, method: 'turn/start', params: { input: [] } });
    const messages = () => output.join('').split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line));
    const completed = () => messages().filter(row => row.method === 'turn/completed');
    return { input, messages, completed, exits, errors,
      advance(ms) {
        const until = now + ms;
        for (;;) {
          const timer = timers.filter(row => !row.cancelled && row.at <= until).sort((a, b) => a.at - b.at)[0];
          if (!timer) break;
          timer.cancelled = true; now = timer.at; timer.fn();
        }
        now = until;
      } };
  }
  for (const mode of ['happy', 'formal-compaction']) {
    const p = peer(mode);
    assert(p.messages().some(row => row.id === 77 && row.method === 'execCommandApproval'));
    p.advance(25); // This deterministically fails with the original 12ms timer.
    assert.deepStrictEqual(p.exits, []); assert.strictEqual(p.completed().length, 0);
    p.input({ id: 76, error: { code: -32601 } });
    p.input({ id: 77, error: { code: -32001 } }); p.advance(25);
    assert.deepStrictEqual(p.exits, []); assert.strictEqual(p.completed().length, 0);
    p.input({ id: 77, error: { code: -32601 } });
    assert.strictEqual(p.completed().length, 1);
    if (mode === 'formal-compaction') assert.deepStrictEqual(
      p.messages().filter(row => row.params?.item?.type === 'contextCompaction').map(row => row.method),
      ['item/started', 'item/completed']);
    p.input({ id: 77, error: { code: -32601 } }); p.advance(2000);
    assert.strictEqual(p.completed().length, 1); assert.deepStrictEqual(p.exits, []);
  }
  const absent = peer();
  absent.advance(1499); assert.deepStrictEqual(absent.exits, []);
  absent.advance(1); assert.deepStrictEqual(absent.exits, [93]);
  assert.strictEqual(absent.completed().length, 0);
  assert.deepStrictEqual(absent.errors, ['client silently ignored inbound request']);
}

async function testFormalCompactionNotifications(mock, dir) {
  const result = await startAppServerTurn({
    cmd: process.execPath, args: [mock], cwd: dir, timeoutMs: 1500,
    env: { ...process.env, FORGE_APPSERVER_MOCK_MODE: 'formal-compaction' },
    threadParams: { cwd: dir }, turnParams: { input: [] },
  });
  assert.deepStrictEqual(result.contextNotifications.map(n => [n.method, n.params.item.id]),
    [['item/started', 'compact-1'], ['item/completed', 'compact-1']]);
}

function pause(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function expectReject(action, check) {
  let error;
  try { await action(); } catch (caught) { error = caught; }
  assert(error, 'expected a rejected session');
  check(error);
}

async function testHelpers() {
  const encoded = encodeMessage({ jsonrpc: '2.0', id: 3, method: 'initialize' });
  assert.strictEqual(encoded, '{"id":3,"method":"initialize"}\n');
  assert.deepStrictEqual(decodeLine('{"method":"turn/completed"}'), { msg: { method: 'turn/completed' } });
  assert.deepStrictEqual(decodeLine('old banner'), { discard: 'old banner' });
  assert.deepStrictEqual(decodeLine(''), { discard: '' });
}

async function testHappyPath(mock, dir) {
  const events = [];
  const result = await startAppServerTurn({
    cmd: process.execPath,
    args: [mock],
    env: { ...process.env, FORGE_APPSERVER_MOCK_MODE: 'happy' },
    cwd: dir,
    timeoutMs: 1500,
    threadParams: { cwd: dir },
    turnParams: { input: [{ type: 'text', text: 'hello' }] },
    onEvent: event => events.push(event.method),
  });
  assert.strictEqual(result.initializeResult.serverInfo.name, 'mock');
  assert.strictEqual(result.threadStartResult.thread.id, 'thread-1');
  assert.strictEqual(result.turnResult.turn.id, 'turn-1');
  assert.strictEqual(result.items.length, 1);
  assert(events.includes('item/completed') && events.includes('turn/completed'));
  assert.strictEqual(result.inboundRequests.length, 1);
  assert.strictEqual(result.inboundRequests[0].method, 'execCommandApproval');
  // S04/T02: a closed record, never the params; an approval keeps the turn going.
  assert.deepStrictEqual(Object.keys(result.inboundRequests[0]).sort(), ['class', 'id', 'method', 'thread_id', 'turn_id']);
  assert.strictEqual(result.inboundRequests[0].id, 77);
  assert.strictEqual(result.inboundRequests[0].class, 'approval');
  assert.strictEqual(result.inboundRequests[0].thread_id, 'thread-1');
  // The census names WHY each drop happened. The banner is unparseable; the mock also
  // emits one routable-by-nothing object and one reply to an id nobody awaits, and both
  // of those used to disappear without incrementing anything (R10).
  assert.strictEqual(result.discarded.count, 3);
  assert.match(result.discarded.sample[0], /not JSON/);
  assert.deepStrictEqual(result.discarded.kinds, {
    unparseable: 1, 'non-object': 0, 'no-id-no-method': 1, 'unmatched-response': 1, 'oversized-line': 0,
  });
  // The status is now READ, not inferred from the notification's arrival (R15).
  assert.strictEqual(result.turnStatus, TURN_STATUS_SUCCESS);
  assert.deepStrictEqual(result.turnCompletions, {
    observed: 1, matched: 1, ignored: 0, dropped: 0, records: [{ id: 'turn-1', status: 'completed' }],
  });
  // Present at zero. A retention census that appeared only when something was dropped
  // would be indistinguishable from a counter that never runs (R16).
  assert.deepStrictEqual(result.retention.dropped,
    { notifications: 0, items: 0, inboundRequests: 0, turnCompletions: 0 });
  assert.deepStrictEqual(result.retention.limits, RETENTION_LIMITS);
}

// Regression (R14): the corruption is invisible to JSON parsing (structural chars are
// ASCII) and shows up only inside string content, so it has to be asserted on the text.
async function testSplitMultibyte(mock, dir) {
  const result = await startAppServerTurn({
    cmd: process.execPath,
    args: [mock],
    env: { ...process.env, FORGE_APPSERVER_MOCK_MODE: 'split-multibyte' },
    cwd: dir,
    timeoutMs: 1500,
    threadParams: { cwd: dir },
    turnParams: { input: [{ type: 'text', text: 'hello' }] },
  });
  assert.strictEqual(result.items.length, 1);
  assert.strictEqual(result.items[0].item.text, 'çãé — resumo');
  assert(!result.items[0].item.text.includes('�'), 'multibyte char split across chunks must not decode to U+FFFD');
}

async function testBusy(mock, dir) {
  await expectReject(() => startAppServerTurn({
    cmd: process.execPath, args: [mock], cwd: dir, timeoutMs: 1000,
    env: { ...process.env, FORGE_APPSERVER_MOCK_MODE: 'busy' },
  }), error => {
    assert.strictEqual(error.code, -32001);
    assert.match(error.message, /^forge-appserver-client: app-server busy$/);
  });
}

// The property under test is that the whole PROCESS GROUP dies, not just app-server.
// Before the grandchild existed, this test passed with process.kill(-child.pid) deleted
// outright, because killProcessTree's child.kill('SIGKILL') fallback satisfied the only
// assertion — the property lived in a comment and nowhere in the test. The grandchild is
// unreachable by child.kill and only dies via the negative-pid group signal.
async function testTimeoutKillsGroup(mock, dir, budget) {
  const run = await runTimedOutTurn({
    mock, dir, mode: 'timeout', label: 'timed-out', budget, graceFactor: 1.35,
    wantPid: true, wantGrandchild: true,
  });
  const error = run.error;
  // Anchored regex, unedited in FORM: the interrupt step must not have perturbed the
  // message by so much as a byte, because its exact text is what classifies this as
  // terminal. Only the numeric value follows the measured window.
  assert.match(error.message, timeoutMessagePattern(run.timeoutMs));
  assert.strictEqual(error.timeoutMs, run.timeoutMs);
  // S07: a ceiling reached while still `starting` keeps the message AND gets no code.
  assert.strictEqual(error.code, undefined, 'a starting-state ceiling carries no new code');
  assert.strictEqual(error.liveness.state, 'starting');
  assert.strictEqual(error.liveness.termination, null);
  // This mode DOES answer turn/start (with turn.id 'turn-1') and then goes silent, so
  // a turnId IS observed and the interrupt IS attempted — it is simply never answered.
  // Measured, against T01-PLAN step 9's assumption that this mode yields no turnId.
  assert.strictEqual(error.interrupt, INTERRUPT_OUTCOMES.GRACE_EXPIRED);
  assert.strictEqual(error.turnId, 'turn-1');
  const pid = await readPidFileWhenWritten(run.pidFile, 'mock must have recorded its pid');
  const grandchildPid = await readPidFileWhenWritten(run.grandchildPidFile,
    'mock must have spawned a grandchild for this test to mean anything');
  await waitForDeath(pid, 'timeout must kill app-server itself');
  if (process.platform !== 'win32') {
    await waitForDeath(grandchildPid,
      'timeout must kill the whole detached process group, not only the app-server process');
  }
}

// S02-PLAN decision 3. The mock answers thread/start with a fixed id and echoes the
// turn/start params it actually received, so each of these asserts on the wire, not on
// the caller's own literal.
async function testTurnParamsFunction(mock, dir) {
  const seen = [];
  const result = await startAppServerTurn({
    cmd: process.execPath, args: [mock], cwd: dir, timeoutMs: 1500,
    env: { ...process.env, FORGE_APPSERVER_MOCK_MODE: 'happy' },
    turnParams: (threadId) => {
      seen.push(threadId);
      return { threadId, input: [{ type: 'text', text: 'hi' }], nested: { echoed: threadId } };
    },
  });
  assert.deepStrictEqual(seen, ['thread-1'], 'turnParams function must be called once with thread.id');
  // The returned object must be what the server got — including the nested placement a
  // static object could never have filled in.
  assert.strictEqual(result.turnResult.echoParams.threadId, 'thread-1');
  assert.strictEqual(result.turnResult.echoParams.nested.echoed, 'thread-1');
}

async function testTurnParamsObjectInjection(mock, dir) {
  const params = { input: [{ type: 'text', text: 'hi' }] };
  const result = await startAppServerTurn({
    cmd: process.execPath, args: [mock], cwd: dir, timeoutMs: 1500,
    env: { ...process.env, FORGE_APPSERVER_MOCK_MODE: 'happy' },
    turnParams: params,
  });
  assert.strictEqual(result.turnResult.echoParams.threadId, 'thread-1', 'threadId must be injected when absent');
  assert.strictEqual(params.threadId, undefined, 'the caller object must not be mutated');

  // An explicit threadId is a fact the caller asserted; injection must not overwrite it.
  const explicit = await startAppServerTurn({
    cmd: process.execPath, args: [mock], cwd: dir, timeoutMs: 1500,
    env: { ...process.env, FORGE_APPSERVER_MOCK_MODE: 'happy' },
    turnParams: { threadId: 'caller-owned', input: [{ type: 'text', text: 'hi' }] },
  });
  assert.strictEqual(explicit.turnResult.echoParams.threadId, 'caller-owned');
}

async function testWindowsCustodyPreflight(mock, dir) {
  if (process.platform !== 'win32') return;
  const cases = [
    { name: 'ready', accepted: true },
    { name: 'config-backend', beforeThread: true },
    { name: 'config-mcp', beforeThread: true },
    { name: 'managed-rules', beforeThread: true },
    { name: 'local-rules', beforeThread: true, localRules: true },
    { name: 'effective-hooks', inventory: true },
    { name: 'missing-features', inventory: true },
    { name: 'missing' },
    { name: 'not-ready' },
    { name: 'network-enabled' },
    { name: 'other-cwd' },
    { name: 'other-profile', profile: 'forge-custody-' + 'b'.repeat(32) },
    { name: 'legacy-policy', turn: { sandboxPolicy: { type: 'dangerFullAccess' } } },
    { name: 'turn-cwd', turn: { cwd: dir } },
    { name: 'foreign-thread', turn: { threadId: 'other-thread' } },
  ];
  for (const row of cases) {
    const log = path.join(dir, 'windows-custody-' + row.name + '.jsonl');
    const cwd = path.join(dir, row.name);
    fs.mkdirSync(cwd);
    if (row.localRules) {
      const rules = path.join(cwd, '.codex', 'rules');
      fs.mkdirSync(rules, { recursive: true });
      fs.writeFileSync(path.join(rules, 'fixture.rules'), '# fixture rules must be preserved\n');
    }
    const attempt = startAppServerTurn({
      cmd: process.execPath, args: [mock], cwd, timeoutMs: 6000,
      env: { ...process.env, FORGE_APPSERVER_MOCK_MODE: 'windows-custody-' + row.name, FORGE_APPSERVER_LOG_FILE: log },
      windowsCustodyProfile: row.profile ?? 'forge-custody-' + 'a'.repeat(32),
      turnParams: { input: [{ type: 'text', text: 'fixture' }], ...row.turn },
    });
    if (row.accepted) assert.equal((await attempt).turnStatus, 'completed');
    else await assert.rejects(attempt, { code: 'appserver-windows-custody-profile-unproved', provider_called: false });
    const wire = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(wire[0].params.capabilities.experimentalApi, true);
    assert.deepEqual(wire.flatMap(({ method }) => method ? [method] : []), ['initialize', 'initialized', 'config/read', 'configRequirements/read',
      ...(row.beforeThread ? [] : ['thread/start', 'windowsSandbox/readiness']),
      ...(row.inventory || row.accepted ? ['experimentalFeature/list'] : []), ...(row.accepted ? ['turn/start'] : [])]);
  }
}

async function testOnSpawn(mock, dir) {
  const pids = [];
  const pidFile = path.join(dir, 'onspawn.pid');
  const result = await startAppServerTurn({
    cmd: process.execPath, args: [mock], cwd: dir, timeoutMs: 1500,
    env: { ...process.env, FORGE_APPSERVER_MOCK_MODE: 'happy', FORGE_APPSERVER_PID_FILE: pidFile },
    onSpawn: pid => pids.push(pid),
  });
  assert.strictEqual(pids.length, 1, 'onSpawn must fire exactly once');
  assert(Number.isInteger(pids[0]) && pids[0] > 0, `onSpawn must receive a numeric pid, got ${pids[0]}`);
  // It must be the app-server's pid, not some other number that happens to be an integer.
  assert.strictEqual(pids[0], Number(fs.readFileSync(pidFile, 'utf8')));
  assert.strictEqual(result.turnResult.turn.id, 'turn-1');

  // Same treatment as onEvent: a throwing observer does not get to kill the session.
  const survived = await startAppServerTurn({
    cmd: process.execPath, args: [mock], cwd: dir, timeoutMs: 1500,
    env: { ...process.env, FORGE_APPSERVER_MOCK_MODE: 'happy' },
    onSpawn: () => { throw new Error('observer exploded'); },
  });
  assert.strictEqual(survived.turnResult.turn.id, 'turn-1');
}

function readLog(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
}

const alive = (target) => { try { process.kill(target, 0); return true; } catch { return false; } };

// A fixed sleep followed by a liveness assert is a bet on the scheduler: SIGKILL
// delivery and reaping (a grandchild is a zombie until its reparented owner reaps
// it) are not bounded by 150ms on a loaded machine. Polling asserts the SAME
// property -- it must die -- but waits for the observable fact instead of a
// guess, and still fails loudly if it never happens.
// Cache only an actual ESRCH observation on this exact fixture/nonce record.
// A later fixture with the same numeric PID starts with a different record.
function observeGrandchildAbsence(rows = grandchildReleases, probe = pid => process.kill(pid, 0)) {
  for (const row of rows) {
    if (row.absent === true) continue;
    if (!Number.isInteger(row.pid) || row.pid < 1) {
      try {
        const pid = Number(fs.readFileSync(row.pidFile, 'utf8'));
        if (Number.isInteger(pid) && pid > 0) row.pid = pid;
      } catch { /* no published identity means unknown */ }
    }
    if (!Number.isInteger(row.pid) || row.pid < 1) continue;
    try { probe(row.pid); }
    catch (error) { if (error.code === 'ESRCH') row.absent = true; }
  }
}

async function waitForDeath(pid, message, deadlineMs = 5000) {
  const until = Date.now() + deadlineMs;
  while (Date.now() < until && alive(pid)) await pause(10);
  assert.strictEqual(alive(pid), false, message);
  observeGrandchildAbsence(); // Read-only, after the original death assertion; never emits teardown requests.
}

async function readPidFileWhenWritten(file, message, deadlineMs = 5000) {
  const until = Date.now() + deadlineMs;
  while (Date.now() < until && !fs.existsSync(file)) await pause(10);
  assert(fs.existsSync(file), message);
  const pid = Number(fs.readFileSync(file, 'utf8'));
  assert(Number.isInteger(pid) && pid > 0, `${message} (got ${pid})`);
  return pid;
}

// The timeout message is load-bearing and stays anchored; only the VALUE moves,
// and it is derived from the same arithmetic the client uses, so a change to the
// format still fails here.
function timeoutMessagePattern(timeoutMs) {
  const seconds = String(Number((timeoutMs / 1000).toFixed(3))).replace('.', '\\.');
  return new RegExp(`^forge-appserver-client: timeout after ${seconds}s$`);
}

// Measured, never assumed. Every timed-out scenario races one thing the test does
// not own: the client arms its timer at spawn, so booting node and completing
// initialize/thread/turn has to fit INSIDE timeoutMs. A hard-coded 90ms fits on an
// idle machine and does not fit under contention -- measured 2026-08-07, 24 busy
// processes on 10 cores: 10 of 12 runs failed, every one collapsing to
// SKIPPED_NO_TURN_ID because the handshake never landed. The window cannot be
// lifted out of the race from the test side (the client owns both the spawn and
// the timer), so it is sized from a measurement taken in THIS process under THIS
// load rather than from a constant chosen on an idle laptop.
async function measureHandshakeMs(mock, dir) {
  const started = Date.now();
  await startAppServerTurn({
    cmd: process.execPath, args: [mock], cwd: dir, timeoutMs: 20000,
    env: { ...process.env, FORGE_APPSERVER_MOCK_MODE: 'happy' },
    threadParams: { cwd: dir },
    turnParams: { input: [{ type: 'text', text: 'probe' }] },
  });
  return Date.now() - started;
}

/**
 * Drives one scenario that is expected to time out.
 *
 * The retry barrier is the PEER'S OWN RECORD, not a hope: if the server logged no
 * `turn/start` the handshake provably never landed inside the window, which is
 * starvation of this machine and not a defect of the client. An attempt whose log
 * DOES show turn/start is never retried, so a genuine regression in turnId capture
 * (the same observable symptom, SKIPPED_NO_TURN_ID) still fails on attempt one.
 * No assertion is relaxed anywhere: every caller asserts exactly what it did before.
 */
// TEST-only deterministic ceiling; existing tracked loader retains child ownership.
async function startReadyTimedOutTurn(options) {
  let now = 0, ready = false, fire;
  const client = loadTrackedAppServerClient((raw, copy) => {
    const anchor = 'timer = setTimeout(() => terminateTurn(() => ceilingError()), timeoutMs);';
    assert.strictEqual(raw.split(anchor).length, 2, 'exact ORIGINAL backstop statement');
    copy.fixtureReadyCeiling = callback => { fire = callback; };
    return raw.replace(anchor, 'timer = null; module.fixtureReadyCeiling(() => terminateTurn(() => ceilingError()));');
  });
  const controller = new AbortController();
  let rejectGuard;
  const hardFailure = new Promise((resolve, reject) => { rejectGuard = reject; });
  const expire = () => {
    rejectGuard(new Error('TEST-only deterministic ceiling guard expired'));
    try { controller.abort(); } catch { /* independent rejection already issued */ }
  };
  let guard = setTimeout(expire, 20000); // Existing startup allowance, failure only.
  try {
    const session = client.startAppServerTurn({ ...options, signal: controller.signal, clock: () => now,
      onEvent(message) {
        if (!ready && message.method === 'turn/started' && message.params?.turn?.id === 'turn-1') {
          assert.strictEqual(typeof fire, 'function');
          ready = true; clearTimeout(guard);
          guard = setTimeout(expire, 20000 + (options.interruptGraceMs ?? INTERRUPT_GRACE_MS));
          now = Math.ceil(options.timeoutMs); fire(); // Tail guard is armed BEFORE fire.
        }
      },
    });
    return await Promise.race([session, hardFailure]);
  } catch (error) {
    assert(ready, 'fixture must consume canonical turn/started before ignored-interrupt grace');
    throw error;
  } finally { clearTimeout(guard); }
}

async function runTimedOutTurn({ mock, dir, mode, label, budget, graceFactor, wantPid = false, wantGrandchild = false, readyCeiling = false }) {
  let timeoutMs = Math.max(90, Math.round(budget));
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    const stem = path.join(dir, `${label}-${attempt}`);
    const logFile = `${stem}.log`;
    const pidFile = `${stem}.pid`;
    const grandchildPidFile = `${stem}.grandchild.pid`;
    const env = { ...process.env, FORGE_APPSERVER_MOCK_MODE: mode, FORGE_APPSERVER_LOG_FILE: logFile };
    if (wantPid) env.FORGE_APPSERVER_PID_FILE = pidFile;
    if (wantGrandchild) {
      const releaseFile = `${stem}.grandchild.release`, nonce = crypto.randomUUID();
      env.FORGE_APPSERVER_GRANDCHILD_PID_FILE = grandchildPidFile;
      env.FORGE_APPSERVER_GRANDCHILD_RELEASE_FILE = releaseFile;
      env.FORGE_APPSERVER_GRANDCHILD_RELEASE_NONCE = nonce;
      grandchildReleases.push({ releaseFile, nonce, pidFile: grandchildPidFile, pid: null, absent: false });
    }
    const interruptGraceMs = Math.max(120, Math.round(timeoutMs * graceFactor));
    let error;
    try {
      await (readyCeiling ? startReadyTimedOutTurn : startAppServerTurn)({ cmd: process.execPath, args: [mock], cwd: dir, timeoutMs, interruptGraceMs, env });
    } catch (caught) { error = caught; }
    assert(error, `${label}: expected a rejected session`);
    const log = readLog(logFile);
    if (!log.some(entry => entry.method === 'turn/start') && attempt < 4) { timeoutMs *= 2; continue; }
    return { error, log, timeoutMs, pidFile, grandchildPidFile, attempts: attempt };
  }
  throw new Error(`${label}: the server never received turn/start inside the window after 4 widening attempts`);
}

// The enum is the contract the tests and smoke Section 98 bind to. Asserting its shape
// here means a rename shows up as a failure instead of as tests quietly comparing
// undefined to undefined.
async function testInterruptOutcomeEnum() {
  assert.deepStrictEqual(INTERRUPT_OUTCOMES, {
    ACKNOWLEDGED: 'acknowledged',
    ERROR: 'error',
    GRACE_EXPIRED: 'grace-expired',
    UNSENT: 'unsent',
    SKIPPED_NO_TURN_ID: 'skipped:no-turn-id',
  });
  assert(Object.isFrozen(INTERRUPT_OUTCOMES), 'the outcome enum must not be mutable at runtime');
  assert.strictEqual(INTERRUPT_GRACE_MS, 2000);
  // Validated only when supplied, like timeoutMs.
  await expectReject(() => startAppServerTurn({ cmd: process.execPath, args: ['x'], interruptGraceMs: 0 }),
    error => assert.match(error.message, /interruptGraceMs must be a positive number/));
}

// Acceptance criterion 1: the interrupt is ignored, so the grace expires, the message is
// unchanged, the outcome is NAMED, and the SIGKILL fallback still takes the whole group.
async function testInterruptIgnored(mock, dir, budget) {
  const run = await runTimedOutTurn({
    mock, dir, mode: 'interrupt-ignored', label: 'ignored', budget, graceFactor: 1.35, readyCeiling: true,
    wantPid: true, wantGrandchild: true,
  });
  const error = run.error;
  assert.match(error.message, timeoutMessagePattern(run.timeoutMs));
  assert.strictEqual(error.interrupt, INTERRUPT_OUTCOMES.GRACE_EXPIRED);
  assert.strictEqual(error.turnId, 'turn-1');
  const peerStarted = run.log.findIndex(entry => entry.method === 'turn/start');
  const peerInterrupt = run.log.findIndex(entry => entry.method === 'turn/interrupt');
  assert(peerStarted >= 0 && peerInterrupt > peerStarted, 'peer received interrupt after turn/start');
  assert.deepStrictEqual(run.log[peerInterrupt].params, { threadId: 'thread-1', turnId: 'turn-1' });
  const pid = await readPidFileWhenWritten(run.pidFile, 'mock must have recorded its pid');
  const grandchildPid = await readPidFileWhenWritten(run.grandchildPidFile, 'mock must have spawned a grandchild');
  await waitForDeath(pid, 'SIGKILL must remain the fallback after the grace expires');
  if (process.platform !== 'win32') {
    await waitForDeath(grandchildPid, 'the fallback must still take the whole process group');
  }
}

// Acceptance criteria 2 and 5: acknowledged, with the params and the ORDER proved by the
// server's own timestamped record rather than by reading the client.
async function testInterruptAcked(mock, dir, budget) {
  const run = await runTimedOutTurn({
    mock, dir, mode: 'interrupt-acked', label: 'acked', budget, graceFactor: 5.5, wantPid: true,
  });
  const error = run.error;
  assert.match(error.message, timeoutMessagePattern(run.timeoutMs));
  assert.strictEqual(error.interrupt, INTERRUPT_OUTCOMES.ACKNOWLEDGED);
  assert.strictEqual(error.turnId, 'turn-1');
  assert(error.turnIdSource, 'the source of the turnId must be recorded, never undefined');
  const log = run.log;
  const interrupt = log.find(entry => entry.method === 'turn/interrupt');
  assert(interrupt, 'the server must have received turn/interrupt');
  assert.strictEqual(interrupt.params.threadId, 'thread-1');
  assert.strictEqual(interrupt.params.turnId, 'turn-1');
  // Order, from the peer's stamps: the interrupt arrived after the turn started.
  const started = log.find(entry => entry.method === 'turn/start');
  assert(started && started.at <= interrupt.at, 'turn/interrupt must be recorded after turn/start');
  const pid = await readPidFileWhenWritten(run.pidFile, 'mock must have recorded its pid');
  await waitForDeath(pid, 'an acknowledged interrupt does not cancel the SIGKILL fallback');
}

// Acceptance criterion 3 — the one that matters most. The server acknowledges and then
// emits turn/completed {status:"interrupted"}. Without the terminality latch the
// notification handler marks turnComplete and the session RESOLVES: a timed-out unit
// would be reported as `done`. This test is red the moment the latch is removed.
async function testInterruptThenCompleted(mock, dir, budget) {
  const run = await runTimedOutTurn({
    mock, dir, mode: 'interrupt-then-completed', label: 'then-completed', budget, graceFactor: 5.5,
  });
  assert.match(run.error.message, timeoutMessagePattern(run.timeoutMs));
  assert.strictEqual(run.error.interrupt, INTERRUPT_OUTCOMES.ACKNOWLEDGED);
  await pause(120);
}

// Acceptance criterion 4: no turn ever started, so no well-formed interrupt exists to
// send. The skip is named and the kill happens anyway.
async function testInterruptNoTurnId(mock, dir, budget) {
  // The barrier matters most here: this scenario's EXPECTED outcome is the same
  // symptom starvation produces, so without the server's own record of turn/start
  // a starved run would "pass" for the wrong reason. runTimedOutTurn only returns
  // once the peer confirms it received the turn it then refuses to answer.
  const run = await runTimedOutTurn({
    mock, dir, mode: 'no-turn-start-reply', label: 'no-turn', budget, graceFactor: 1.35, wantPid: true,
  });
  const error = run.error;
  assert.match(error.message, timeoutMessagePattern(run.timeoutMs));
  assert.strictEqual(error.interrupt, INTERRUPT_OUTCOMES.SKIPPED_NO_TURN_ID);
  assert.strictEqual(error.turnId, null, 'an unobserved turnId is null, never undefined');
  assert.strictEqual(error.turnIdSource, null);
  assert(run.log.some(entry => entry.method === 'turn/start'),
    'the server must have received turn/start; otherwise the skip proves starvation, not the contract');
  assert(!run.log.some(entry => entry.method === 'turn/interrupt'),
    'no interrupt may be sent without both required params');
  const pid = await readPidFileWhenWritten(run.pidFile, 'mock must have recorded its pid');
  await waitForDeath(pid, 'a skipped interrupt still kills');
}

// R15. A `turn/completed` that names another turn must not end this session. The mock
// sends the foreign one FIRST, so a client that latches on arrival resolves on it and
// never even waits for ours.
async function testForeignCompletionIgnored(mock, dir) {
  const result = await startAppServerTurn({
    cmd: process.execPath, args: [mock], cwd: dir, timeoutMs: 4000,
    env: { ...process.env, FORGE_APPSERVER_MOCK_MODE: 'foreign-completion' },
  });
  assert.strictEqual(result.turnStatus, TURN_STATUS_SUCCESS);
  assert.strictEqual(result.turnCompletions.observed, 2);
  assert.strictEqual(result.turnCompletions.matched, 1);
  assert.strictEqual(result.turnCompletions.ignored, 1, 'the foreign completion must be recorded as ignored, not silently dropped');
  // Proof that it resolved on OURS and not on the foreign one that arrived first: the
  // record it matched carries our turn id.
  assert(result.turnCompletions.records.some(entry => entry.id === 'turn-OTHER'));
}

// R15, the stricter half: with ONLY foreign/anonymous completions the session must NOT
// resolve. It hits the ceiling — which is the honest outcome, since our turn never
// reported.
// MIGRATED (S07/T02): the two foreign turn/completed notifications arrive after
// turn/start, so they are REMOTE evidence and the stream is `working` at the ceiling.
// The ceiling of a live stream is `budget-exceeded-while-active`, not `timeout`; the
// property under test (never resolve on a foreign completion) is unchanged.
async function testForeignOnlyNeverResolves(mock, dir, budget) {
  const run = await runTimedOutTurn({
    mock, dir, mode: 'foreign-only', label: 'foreign-only', budget, graceFactor: 1.35,
  });
  const seconds = String(Number((run.timeoutMs / 1000).toFixed(3))).replace('.', '\\.');
  assert.match(run.error.message, new RegExp(`^forge-appserver-client: budget exceeded while active after ${seconds}s$`));
  assert.strictEqual(run.error.code, APPSERVER_LIVENESS_CODES.BUDGET_EXCEEDED);
  assert.strictEqual(run.error.liveness.termination, 'budget-exceeded-while-active');
  assert.strictEqual(run.error.turnCompletions.matched, 0);
  assert.strictEqual(run.error.turnCompletions.ignored, 2,
    'a completion with a foreign id and one with no id at all must both be visible in the error');
}

// R15. `failed` rides the same notification as `completed` (measured: TurnStatus =
// completed|interrupted|failed|inProgress). Resolving on it reports a failed turn as done.
async function testNonSuccessStatusRejects(mock, dir) {
  await expectReject(() => startAppServerTurn({
    cmd: process.execPath, args: [mock], cwd: dir, timeoutMs: 4000,
    env: { ...process.env, FORGE_APPSERVER_MOCK_MODE: 'completed-failed' },
  }), error => {
    assert.match(error.message, /^forge-appserver-client: turn ended with status failed$/);
    assert.strictEqual(error.turnStatus, 'failed');
    assert.strictEqual(error.turnCompletions.matched, 1);
  });
}

// S01/T04 (issue 279). The pinned TurnError.codexErrorInfo names a missing model; the
// client recognises ONLY that closed marker on the completion matched to its own turn
// and rejects with a fixed message, a closed code and a closed diagnostic. Provider
// text (TurnError.message/additionalDetails) and stderr never cross into any of them.
const PROVIDER_SENTINEL = 'FORGE_T04_PROVIDER_SENTINEL';
const STDERR_SENTINEL = 'FORGE_T04_STDERR_SENTINEL';
const typedFailure = (mock, dir, mode) => rejectionOf(startAppServerTurn({
  cmd: process.execPath, args: [mock], cwd: dir, timeoutMs: 4000,
  env: { ...process.env, FORGE_APPSERVER_MOCK_MODE: mode },
}));
const typedView = error => ({
  message: error.message,
  code: error.code ?? null,
  codexErrorInfo: error.codexErrorInfo ?? null,
  turnStatus: error.turnStatus,
  diagnostic: error.diagnostic ? { version: error.diagnostic.version, stage: error.diagnostic.stage, reason: error.diagnostic.reason } : null,
  records: error.turnCompletions.records,
});
function assertNoProviderText(label, error) {
  const exposed = JSON.stringify({ message: error.message, code: error.code, codexErrorInfo: error.codexErrorInfo,
    diagnostic: error.diagnostic, turnCompletions: error.turnCompletions });
  assert(!exposed.includes(PROVIDER_SENTINEL), `${label} leaked provider TurnError text`);
  assert(!exposed.includes(STDERR_SENTINEL), `${label} leaked provider stderr`);
  assert(!/does not exist/.test(exposed), `${label} leaked the provider message body`);
}

async function testClientUpgradeRequired(mock,dir){
  const {explicitCodexUpgrade,APPSERVER_TERMINAL_CODES,APPSERVER_TERMINAL_MESSAGES}=require('./forge-appserver-client');
  const sentence="The 'arbitrary-model-token' model requires a newer version of Codex. Please upgrade to the latest app or CLI and try again.";
  assert(explicitCodexUpgrade({message:sentence}));assert(explicitCodexUpgrade({additionalDetails:sentence}));
  const envelope=JSON.stringify({error:{message:sentence,type:'invalid_request_error',code:null}});
  assert(explicitCodexUpgrade({message:envelope}));assert(explicitCodexUpgrade({additionalDetails:envelope}));
  for(const message of['{',JSON.stringify([{error:{message:sentence}}]),JSON.stringify({error:{message:7}}),JSON.stringify({error:[]}),JSON.stringify({message:sentence}),JSON.stringify({other:{message:sentence}}),JSON.stringify({error:{message:'Example: '+sentence}}),JSON.stringify({error:{message:'Model metadata unavailable, using default values.'}}),JSON.stringify({error:{message:sentence,padding:'x'.repeat(8192)}}),envelope+' trailing'])assert.strictEqual(explicitCodexUpgrade({message}),false);
  for(const error of[{},null,{message:'Model metadata unavailable, using default values.'},{codexErrorInfo:'modelNotFound'},{message:'Example: '+sentence},{message:{toString(){throw Error('must not coerce');}}},{message:sentence+'x'.repeat(8193)}])assert.strictEqual(explicitCodexUpgrade(error),false);
  let getters=0;const accessor={};Object.defineProperty(accessor,'message',{get(){getters++;return sentence;}});assert.strictEqual(explicitCodexUpgrade(accessor),false);assert.strictEqual(getters,0);
  for(const mode of['client-upgrade-message','client-upgrade-details','client-upgrade-rpc','client-upgrade-json','client-upgrade-json-rpc']){
    const error=await typedFailure(mock,dir,mode);
    assert.strictEqual(error.code,APPSERVER_TERMINAL_CODES.CLIENT_UPGRADE_REQUIRED);assert.strictEqual(error.message,APPSERVER_TERMINAL_MESSAGES.CLIENT_UPGRADE_REQUIRED);
    assert.strictEqual(error.diagnostic.reason,'codex-client-upgrade-required');assertNoProviderText(mode,error);assert(!Object.hasOwn(error,'rpcError'),'typed RPC verdict retains no provider object');
    if(mode!=='client-upgrade-rpc'&&mode!=='client-upgrade-json-rpc')assert(error.turnCompletions.records.some(row=>row.terminalCode==='codex-client-upgrade-required'));
  }
  for(const mode of['client-upgrade-foreign','client-upgrade-interrupted']){
    const error=await typedFailure(mock,dir,mode);assert.strictEqual(error.code,undefined,'only the matching failed turn is classified');assertNoProviderText(mode,error);
  }
}

async function testModelNotFound(mock, dir) {
  // Observed behaviour first, so a regression diff shows the whole projection.
  const error = await typedFailure(mock, dir, 'model-not-found');
  assert.deepStrictEqual(typedView(error), {
    message: 'forge-appserver-client: turn ended with status failed (modelNotFound)',
    code: 'model-not-found',
    codexErrorInfo: 'modelNotFound',
    turnStatus: 'failed',
    diagnostic: { version: 1, stage: 'identity', reason: 'model-not-found' },
    records: [{ id: 'turn-1', status: 'failed', codexErrorInfo: 'modelNotFound' }],
  });
  assert.deepStrictEqual(APPSERVER_TERMINAL_CODES, { MODEL_NOT_FOUND: 'model-not-found', CLIENT_UPGRADE_REQUIRED: 'codex-client-upgrade-required' });
  assert(Object.isFrozen(APPSERVER_TERMINAL_CODES));
  assert.deepStrictEqual(APPSERVER_TERMINAL_MESSAGES,
    { MODEL_NOT_FOUND: 'forge-appserver-client: turn ended with status failed (modelNotFound)', CLIENT_UPGRADE_REQUIRED: 'forge-appserver-client: requested model requires a newer version of Codex; upgrade the app or CLI' });
  assert(Object.isFrozen(APPSERVER_TERMINAL_MESSAGES));
  assert.deepStrictEqual(CODEX_TERMINAL_ERROR_INFO, { modelNotFound: APPSERVER_TERMINAL_CODES.MODEL_NOT_FOUND });
  assert(Object.isFrozen(CODEX_TERMINAL_ERROR_INFO));
  // The literal the client matches belongs to the pinned CodexErrorInfo string enum.
  const pin = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'shared', 'schemas', 'codex-appserver-pin.json'), 'utf8'));
  const info = (pin.referenced && pin.referenced.CodexErrorInfo) || (pin.definitions && pin.definitions.CodexErrorInfo);
  assert(info && Array.isArray(info.anyOf), 'pin must define CodexErrorInfo');
  const stringEnum = info.anyOf.find(branch => branch.type === 'string' && Array.isArray(branch.enum));
  assert(stringEnum, 'CodexErrorInfo must keep its string enum');
  for (const literal of Object.keys(CODEX_TERMINAL_ERROR_INFO)) {
    assert(stringEnum.enum.includes(literal), `${literal} must be a pinned CodexErrorInfo value`);
  }
  // No new message may be read as transient (CONNECTION_RE/NETWORK_RE).
  for (const message of Object.values(APPSERVER_TERMINAL_MESSAGES)) {
    assert(!/terminated|timeout|network/i.test(message), message);
    assert.strictEqual(isTransient(classifyError(message)), false, `${message} must not be transient`);
  }
  assert.strictEqual(error.turnId, 'turn-1');
  assert.strictEqual(error.turnCompletions.matched, 1);
  assert.strictEqual(error.diagnostic.observation.version, 1, 'diagnostic carries the closed observation');
  assert.strictEqual(error.diagnostic.observation.phase, 'failed');
  assert.strictEqual(error.rpcError, undefined, 'never confused with the numeric JSON-RPC path');
  assertNoProviderText('model-not-found', error);
  // The fixture really carried the transient-looking tail: the client keeps it as a
  // property (unchanged contract), only never in the classified fields above.
  assert(String(error.stderrTail).includes(STDERR_SENTINEL), 'fixture must exercise a provider stderr tail');
}

// Everything that is NOT exactly the closed marker on our own completion keeps the
// generic message with no code: other enum values, the object variants, null, a
// non-failed status and a marker carried by another turn's completion.
async function testTypedFailureRegressions(mock, dir) {
  for (const mode of ['failed-other-info', 'failed-object-info', 'failed-null-info', 'model-not-found-foreign']) {
    const error = await typedFailure(mock, dir, mode);
    assert.strictEqual(error.message, 'forge-appserver-client: turn ended with status failed', mode);
    assert.strictEqual(error.code, undefined, `${mode} carries no code`);
    assert.strictEqual(error.codexErrorInfo, undefined, `${mode} carries no marker`);
    assert.strictEqual(error.diagnostic, undefined, `${mode} carries no diagnostic`);
    assert.strictEqual(error.turnStatus, 'failed');
    assertNoProviderText(mode, error);
    const ours = error.turnCompletions.records.filter(entry => entry.id === 'turn-1');
    assert.deepStrictEqual(ours, [{ id: 'turn-1', status: 'failed' }], `${mode}: no marker recorded for our turn`);
  }
  const foreign = await typedFailure(mock, dir, 'model-not-found-foreign');
  assert.deepStrictEqual(foreign.turnCompletions.records.find(entry => entry.id === 'turn-OTHER'),
    { id: 'turn-OTHER', status: 'failed', codexErrorInfo: 'modelNotFound' }, 'the foreign marker is censused, never applied');
  assert.strictEqual(foreign.turnCompletions.ignored, 1);
  const interrupted = await typedFailure(mock, dir, 'interrupted-model-not-found');
  assert.strictEqual(interrupted.message, 'forge-appserver-client: turn ended with status interrupted');
  assert.strictEqual(interrupted.code, undefined, 'only a failed turn is classified as model-not-found');
  assert.strictEqual(interrupted.diagnostic, undefined);
  assertNoProviderText('interrupted-model-not-found', interrupted);
}

// S07 R1. The child exits right after a successful turn/completed, before settlement.
// Measured as a REAL window: settlement waits on a 5ms poll, the exit lands inside it.
async function testExitAfterCompleted(mock, dir) {
  const result = await startAppServerTurn({
    cmd: process.execPath, args: [mock], cwd: dir, timeoutMs: 4000,
    env: { ...process.env, FORGE_APPSERVER_MOCK_MODE: 'exit-after-completed' },
  });
  assert.strictEqual(result.turnStatus, TURN_STATUS_SUCCESS);
  assert.strictEqual(result.turnResult.turn.id, 'turn-1');
}

// R16. Caps bite AND say so. The limits are overridden rather than flooded past their
// production values: what is under test is that the cap truncates and records, and
// 5000 real notifications would prove the same thing far more slowly.
async function testRetentionCaps(mock, dir) {
  const result = await startAppServerTurn({
    cmd: process.execPath, args: [mock], cwd: dir, timeoutMs: 4000,
    env: { ...process.env, FORGE_APPSERVER_MOCK_MODE: 'flood' },
    retentionLimits: { notifications: 4, items: 3, inboundRequests: 1 },
  });
  assert.strictEqual(result.items.length, 3, 'items must stop at the cap');
  assert.strictEqual(result.notifications.length, 4, 'notifications must stop at the cap');
  assert.strictEqual(result.inboundRequests.length, 1, 'inbound request retention must stop at the cap');
  assert(result.retention.dropped.items >= 17, `dropped items must be counted, got ${result.retention.dropped.items}`);
  assert(result.retention.dropped.notifications >= 17, 'dropped notifications must be counted');
  assert.strictEqual(result.retention.dropped.inboundRequests, 2);
  assert.deepStrictEqual(result.retention.limits.items, 3, 'the census must report the limits actually in force');
  // Capping RETENTION must not cap the protocol duty: every inbound request is still
  // answered, or the server waits forever on the ones we chose not to remember.
  assert.strictEqual(result.turnStatus, TURN_STATUS_SUCCESS);
  // S04/T02: the kept approval is a closed record without params.
  assert.deepStrictEqual(result.inboundRequests, [{ id: 500, method: 'execCommandApproval', class: 'approval',
    thread_id: 'thread-1', turn_id: result.inboundRequests[0].turn_id }]);
  assert(!JSON.stringify(result.inboundRequests).includes('nope'), 'approval params are never retained');
}

// ── S04/T02: inbound requests classified, refused, and input stops the turn ──────
const INBOUND_SENTINEL = 'FORGE_S04_PROVIDER_SENTINEL';
const INPUT_RECORD = (id, method) => ({ id, method, class: 'input', thread_id: 'thread-1', turn_id: 'turn-1' });

// The inventory is read from the reviewed document (S01), never retyped here: the
// table rows of "## Requests de entrada do app-server" name exactly the ten methods.
function documentedInboundMethods() {
  const doc = fs.readFileSync(path.join(__dirname, '..', 'docs', 'codex-schema-0.165.0.md'), 'utf8');
  const methods = [];
  let inSection = false;
  for (const line of doc.split('\n')) {
    if (line.startsWith('## ')) { inSection = line.trim() === '## Requests de entrada do app-server'; continue; }
    const row = inSection && line.match(/^\| `([^`]+)` \| `[A-Za-z]+Params` \|/);
    if (row) methods.push(row[1]);
  }
  return methods;
}

function assertNoInboundLeak(label, value) {
  const json = JSON.stringify(value);
  assert(!json.includes(INBOUND_SENTINEL), `${label} leaked provider request text`);
  assert(!/private\/path|token=private|"params"|"questions"/.test(json), `${label} leaked request params`);
}

// Everything the caller can see on a rejection: own fields plus the message.
const errorView = error => ({ ...error, message: error.message });

async function testInboundInventory() {
  const documented = documentedInboundMethods();
  assert.strictEqual(documented.length, 10, `the document inventories ten methods, got ${documented.length}`);
  assert.deepStrictEqual(Object.keys(INBOUND_REQUEST_CLASSES).sort(), documented.slice().sort(),
    'the client classes exactly the documented methods');
  assert(Object.isFrozen(INBOUND_REQUEST_CLASSES));
  assert.deepStrictEqual(INBOUND_REQUEST_CLASSES, {
    'item/tool/requestUserInput': 'input',
    'mcpServer/elicitation/request': 'input',
    'item/commandExecution/requestApproval': 'approval',
    'item/fileChange/requestApproval': 'approval',
    'item/permissions/requestApproval': 'approval',
    applyPatchApproval: 'approval',
    execCommandApproval: 'approval',
    'item/tool/call': 'other',
    'account/chatgptAuthTokens/refresh': 'other',
    'attestation/generate': 'other',
  });
  assert.deepStrictEqual(APPSERVER_INPUT_CODES, { INPUT_REQUIRED: 'appserver-input-required' });
  assert(Object.isFrozen(APPSERVER_INPUT_CODES));
  assert.deepStrictEqual(APPSERVER_INPUT_MESSAGES,
    { INPUT_REQUIRED: 'forge-appserver-client: inbound input request refused; owner decision required' });
  assert(Object.isFrozen(APPSERVER_INPUT_MESSAGES));
  for (const message of Object.values(APPSERVER_INPUT_MESSAGES)) {
    assert(!/terminated|timeout|network/i.test(message), message);
    assert.strictEqual(isTransient(classifyError(message)), false, `${message} must not be transient`);
  }
}

async function runInputStop(mock, dir, mode, extra = {}) {
  const logFile = path.join(dir, `${mode}.log`);
  const pidFile = path.join(dir, `${mode}.pid`);
  const snapshots = [];
  const error = await rejectionOf(startAppServerTurn({
    cmd: process.execPath, args: [mock], cwd: dir, timeoutMs: 8000, interruptGraceMs: 1500,
    env: { ...process.env, FORGE_APPSERVER_MOCK_MODE: mode, FORGE_APPSERVER_LOG_FILE: logFile, FORGE_APPSERVER_PID_FILE: pidFile },
    onProgress: snapshot => snapshots.push(snapshot), ...extra,
  }));
  return { error, log: readLog(logFile), pidFile, snapshots };
}

function assertInputStop(label, run, records) {
  const { error, log } = run;
  assert.strictEqual(error.message, APPSERVER_INPUT_MESSAGES.INPUT_REQUIRED, `${label}: ${error.message}`);
  assert.strictEqual(error.code, APPSERVER_INPUT_CODES.INPUT_REQUIRED);
  assert.strictEqual(error.rpcError, undefined, 'never confused with the numeric JSON-RPC path');
  assert.deepStrictEqual(error.inboundRequests, records, `${label}: input-class closed records only`);
  assert.strictEqual(error.interrupt, INTERRUPT_OUTCOMES.ACKNOWLEDGED, `${label}: stopped through turn/interrupt`);
  assert.strictEqual(error.turnId, 'turn-1');
  assert(error.turnCompletions && Array.isArray(error.turnCompletions.records), `${label}: completion census present`);
  assert(error.retention && error.retention.dropped, `${label}: retention census present`);
  assert(error.discarded && error.discarded.kinds, `${label}: discard census present`);
  assert.deepStrictEqual({ version: error.diagnostic.version, stage: error.diagnostic.stage, reason: error.diagnostic.reason },
    { version: 1, stage: 'transport', reason: 'appserver-input-required' });
  assert.strictEqual(error.diagnostic.observation.phase, 'failed');
  assert.strictEqual(error.liveness, undefined, 'an input stop is not a liveness termination');
  assertNoInboundLeak(label, errorView(error));
  assertNoInboundLeak(`${label} progress`, run.snapshots);
  // Refused first, then interrupted, on the peer's own record.
  const refusal = log.findIndex(entry => entry.error_code === -32601 && entry.id === records[0].id);
  const interrupt = log.findIndex(entry => entry.method === 'turn/interrupt');
  assert(refusal >= 0, `${label}: the input request was answered with -32601`);
  assert(interrupt > refusal, `${label}: turn/interrupt after the refusal`);
  assert.deepStrictEqual(log[interrupt].params, { threadId: 'thread-1', turnId: 'turn-1' });
  assert.strictEqual(log.filter(entry => entry.method === 'turn/start').length, 1, `${label}: no second turn`);
  assert(!log.some(entry => typeof entry.error_message === 'string' && entry.error_message.includes(INBOUND_SENTINEL)),
    `${label}: the refusal never echoes provider text`);
}

async function testRequestUserInputStopsTurn(mock, dir) {
  const run = await runInputStop(mock, dir, 'request-user-input');
  assertInputStop('requestUserInput', run, [INPUT_RECORD('req-1', 'item/tool/requestUserInput')]);
  await waitForDeath(await readPidFileWhenWritten(run.pidFile, 'mock must record its pid'), 'the input stop kills the app-server');
}

async function testElicitationStopsTurn(mock, dir) {
  const run = await runInputStop(mock, dir, 'elicitation');
  assertInputStop('elicitation', run, [INPUT_RECORD(901, 'mcpServer/elicitation/request')]);
  await waitForDeath(await readPidFileWhenWritten(run.pidFile, 'mock must record its pid'), 'the input stop kills the app-server');
}

// Retention already at its cap (approvals first): the input still stops the turn and
// its record is still reported; the approvals stay refused, censused and closed.
async function testApprovalThenInputAtCap(mock, dir) {
  const run = await runInputStop(mock, dir, 'approval-then-input', { retentionLimits: { inboundRequests: 1 } });
  assertInputStop('approval-then-input', run, [INPUT_RECORD('req-1', 'item/tool/requestUserInput')]);
  assert.strictEqual(run.error.retention.limits.inboundRequests, 1);
  assert.strictEqual(run.error.retention.dropped.inboundRequests, 3, 'two approvals and the input past the cap of one');
  for (const id of [600, 601, 602]) {
    assert(run.log.some(entry => entry.error_code === -32601 && entry.id === id), `approval ${id} still answered at the cap`);
  }
}

// A matched completion that has not settled yet does not become a success.
async function testInputWithConcurrentCompletion(mock, dir) {
  const run = await runInputStop(mock, dir, 'input-with-completion');
  assertInputStop('input-with-completion', run, [INPUT_RECORD('req-same-chunk', 'item/tool/requestUserInput')]);
  assert.strictEqual(run.error.turnCompletions.matched, 1, 'the completion was matched and still lost to the input stop');
  assert.strictEqual(run.error.turnStatus, undefined);
}

// approval/other/unknown keep today's behaviour: refused, the turn goes on and
// completes. Unknown methods and malformed ids reach the record only as closed values.
async function testOtherInboundClassesContinue(mock, dir) {
  const logFile = path.join(dir, 'unknown-request.log');
  const result = await startAppServerTurn({
    cmd: process.execPath, args: [mock], cwd: dir, timeoutMs: 4000,
    env: { ...process.env, FORGE_APPSERVER_MOCK_MODE: 'unknown-request', FORGE_APPSERVER_LOG_FILE: logFile },
  });
  assert.strictEqual(result.turnStatus, TURN_STATUS_SUCCESS);
  assert.deepStrictEqual(result.inboundRequests, [
    { id: null, method: 'unknown', class: 'unknown', thread_id: 'thread-1', turn_id: 'turn-1' },
    { id: null, method: 'item/tool/call', class: 'other', thread_id: 'thread-1', turn_id: 'turn-1' },
    { id: 903, method: 'item/fileChange/requestApproval', class: 'approval', thread_id: 'thread-1', turn_id: 'turn-1' },
  ]);
  assertNoInboundLeak('unknown/other/approval records', { inboundRequests: result.inboundRequests,
    retention: result.retention, discarded: result.discarded, turnCompletions: result.turnCompletions });
  const log = readLog(logFile);
  assert.strictEqual(log.filter(entry => entry.error_code === -32601).length, 3, 'every inbound request is refused');
  assert(!log.some(entry => entry.method === 'turn/interrupt'), 'approval, other and unknown never stop the turn');
  assert(!log.some(entry => typeof entry.error_message === 'string' && entry.error_message.includes(INBOUND_SENTINEL)),
    'the refusal of an unknown method never echoes it');
}

// R16. An unterminated line is dropped once past the cap, named in the same census as
// every other stream discard, and the parser resynchronises on the next newline.
async function testOversizedLine(mock, dir) {
  const result = await startAppServerTurn({
    cmd: process.execPath, args: [mock], cwd: dir, timeoutMs: 4000,
    env: { ...process.env, FORGE_APPSERVER_MOCK_MODE: 'oversized-line' },
    retentionLimits: { stdoutLineChars: 1000 },
  });
  assert.strictEqual(result.discarded.kinds['oversized-line'], 1, 'the dropped line must be named, not silently forgotten');
  assert(result.discarded.sample.some(entry => /^x+$/.test(entry)), 'the census must carry a readable prefix of what it dropped');
  // Resynchronisation: the item AFTER the oversized line was parsed normally.
  assert.strictEqual(result.items.length, 1);
  assert.strictEqual(result.items[0].item.id, 'item-1');
  assert.strictEqual(result.turnStatus, TURN_STATUS_SUCCESS);
}

// R3. The constant says BYTES; it used to slice UTF-16 code units.
async function testStderrTailIsBytes(mock, dir) {
  assert.strictEqual(tailBytes('abc', 10), 'abc');
  assert.strictEqual(tailBytes('abcdef', 3), 'def');
  // 4 chars, 8 bytes. A code-unit cap of 4 would return all of it; a byte cap must not.
  assert.strictEqual(Buffer.byteLength(tailBytes('çãéõ', 4), 'utf8'), 4);
  // Cutting mid-character must drop the partial one, never emit U+FFFD (the R14 defect).
  assert(!tailBytes('çãéõ', 5).includes('�'), 'a byte cut inside a character must not decode to U+FFFD');
  assert.strictEqual(tailBytes('çãéõ', 5), 'éõ');

  const result = await startAppServerTurn({
    cmd: process.execPath, args: [mock], cwd: dir, timeoutMs: 4000,
    env: { ...process.env, FORGE_APPSERVER_MOCK_MODE: 'accented-stderr' },
  });
  const bytes = Buffer.byteLength(result.stderrTail, 'utf8');
  assert(bytes <= STDERR_TAIL_BYTES, `stderrTail must be capped in BYTES, got ${bytes} for cap ${STDERR_TAIL_BYTES}`);
  assert(bytes > STDERR_TAIL_BYTES - 8, `the cap must still keep a full tail, got ${bytes}`);
  assert(!result.stderrTail.includes('�'), 'the byte-accurate tail must not corrupt the first character');
}

// ── S07/T02: liveness watchdog ───────────────────────────────────────────────
// Every scenario below runs on an injected clock, so 60/120/240 s of policy time
// pass in well under a second of real time. Acceleration starts only at a trigger
// the test chooses (turn/started or the first remote event), never at spawn: a slow
// CI spawn read through an accelerated clock looks exactly like a dead start (S01).
function acceleratedClock(factor) {
  let anchor = null;
  const clock = () => {
    const real = performance.now();
    return anchor === null ? real : anchor + (real - anchor) * factor;
  };
  return { clock, accelerate() { if (anchor === null) anchor = performance.now(); },
    // Injected ms since the trigger (0 before it): drives scripted fake proofs.
    since() { return anchor === null ? 0 : (performance.now() - anchor) * factor; } };
}

const REAL_BUDGET_MS = 5000;
const isRemoteDelta = message => message.method === 'item/agentMessage/delta';
const outcomeValues = Object.values(INTERRUPT_OUTCOMES);

async function timed(label, action) {
  const started = Date.now();
  const value = await action();
  const took = Date.now() - started;
  assert(took < REAL_BUDGET_MS, `${label} must take < ${REAL_BUDGET_MS}ms real, took ${took}ms`);
  return value;
}

async function rejectionOf(promise) {
  try { await promise; } catch (error) { return error; }
  throw new Error('expected a rejected session');
}

async function testLivenessContract() {
  assert.deepStrictEqual(APPSERVER_LIVENESS_CODES,
    { SILENCE: 'appserver-anomalous-silence', BUDGET_EXCEEDED: 'budget-exceeded-while-active' });
  assert(Object.isFrozen(APPSERVER_LIVENESS_CODES));
  assert.strictEqual(LIVENESS_INTERVAL_MS, 1000);
  // Neither new message may be read as transient (CONNECTION_RE/NETWORK_RE would
  // retry a dead turn in place).
  for (const message of [
    'forge-appserver-client: anomalous silence (dead-start) after 60.01s',
    'forge-appserver-client: anomalous silence (dead-silence) after 240.5s',
    'forge-appserver-client: budget exceeded while active after 3600s',
  ]) {
    assert(!/terminated|timeout|network/i.test(message), message);
    assert.strictEqual(isTransient(classifyError(message)), false, `${message} must not be transient`);
  }
}

async function testLivenessOptionValidation() {
  const base = { cmd: process.execPath, args: ['never-spawned'] };
  const cases = [
    [{ clock: 5 }, /clock must be a function/],
    [{ livenessIntervalMs: 0 }, /livenessIntervalMs must be a positive number/],
    [{ livenessIntervalMs: Number.NaN }, /livenessIntervalMs must be a positive number/],
    [{ onLiveness: 'x' }, /onLiveness must be a function/],
    [{ livenessPolicy: [] }, /livenessPolicy must be an object/],
    [{ livenessPolicy: { bogus: 1 } }, /unknown livenessPolicy key: bogus/],
    [{ livenessPolicy: { startMs: -1 } }, /livenessPolicy\.startMs must be a positive integer/],
  ];
  for (const [extra, pattern] of cases) {
    const spawned = [];
    await expectReject(() => startAppServerTurn({ ...base, ...extra, onSpawn: pid => spawned.push(pid) }),
      error => assert.match(error.message, pattern));
    assert.deepStrictEqual(spawned, [], 'invalid liveness options must reject before the spawn');
  }
}

// A live stream past the old 300 s budget, with a tier ceiling of 3600 s, succeeds.
async function testActiveStreamOutlivesSilenceWindows(mock, dir) {
  const accelerated = acceleratedClock(250);
  const transitions = [];
  let elapsedAtEnd = null;
  let startedAt = null;
  const result = await timed('active-stream', () => startAppServerTurn({
    cmd: process.execPath, args: [mock], cwd: dir, timeoutMs: 3600000, livenessIntervalMs: 10,
    env: { ...process.env, FORGE_APPSERVER_MOCK_MODE: 'active-stream', FORGE_APPSERVER_MOCK_ACTIVE_MS: '1800' },
    clock: () => { const now = accelerated.clock(); if (startedAt === null) startedAt = now; return now; },
    onEvent: message => {
      if (isRemoteDelta(message)) accelerated.accelerate();
      if (message.method === 'turn/completed') elapsedAtEnd = accelerated.clock() - startedAt;
    },
    onLiveness: transition => transitions.push(transition),
  }));
  assert.strictEqual(result.turnStatus, TURN_STATUS_SUCCESS);
  assert(elapsedAtEnd > 300000, `the injected clock must pass 300000 ms, got ${elapsedAtEnd}`);
  assert(!transitions.some(t => t.to === 'dead'), 'a live stream never dies');
  assert(transitions.some(t => t.to === 'working'), 'the first remote event moves starting -> working');
}

// Only turn/started (local lifecycle), then silence: dead-start at ~60000 injected ms.
async function testDeadStart(mock, dir) {
  const accelerated = acceleratedClock(150);
  const pidFile = path.join(dir, 'dead-start.pid');
  const logFile = path.join(dir, 'dead-start.log');
  const transitions = [];
  const error = await timed('dead-start', () => rejectionOf(startAppServerTurn({
    cmd: process.execPath, args: [mock], cwd: dir, timeoutMs: 3600000, livenessIntervalMs: 10,
    interruptGraceMs: 1000,
    env: { ...process.env, FORGE_APPSERVER_MOCK_MODE: 'silent-after-started',
      FORGE_APPSERVER_PID_FILE: pidFile, FORGE_APPSERVER_LOG_FILE: logFile },
    clock: accelerated.clock,
    // The handshake has landed (turnId known) before policy time starts racing.
    onEvent: message => { if (message.method === 'turn/started') accelerated.accelerate(); },
    onLiveness: transition => transitions.push(transition),
  })));
  assert.match(error.message, /^forge-appserver-client: anomalous silence \(dead-start\) after \d+(\.\d+)?s$/);
  assert.strictEqual(error.code, APPSERVER_LIVENESS_CODES.SILENCE);
  assert.strictEqual(error.liveness.version, 1);
  assert.strictEqual(error.liveness.termination, 'dead-start');
  assert.strictEqual(error.liveness.state, 'dead');
  assert(outcomeValues.includes(error.interrupt), `interrupt must be a named outcome, got ${error.interrupt}`);
  assert.notStrictEqual(error.interrupt, INTERRUPT_OUTCOMES.SKIPPED_NO_TURN_ID);
  assert.strictEqual(error.turnId, 'turn-1');
  assert(readLog(logFile).some(entry => entry.method === 'turn/interrupt'), 'the kill goes through turn/interrupt');
  const silence = error.diagnostic.observation.silence;
  assert(silence, 'observation() must keep the silence block');
  assert.strictEqual(error.diagnostic.reason, 'anomalous-silence');
  assert.deepStrictEqual({ ...silence, window_ms: 0 }, { dimension: 'initial', window_ms: 0, threshold_ms: 60000,
    policy: 'forge-liveness-v1', source: 'locked-default', cause: 'indeterminate' });
  assert(silence.window_ms > 60000 && silence.window_ms < 75000, `dead-start at ~60000, got ${silence.window_ms}`);
  // Re-reading the published observation keeps it (the recovery path does exactly this).
  assert.deepStrictEqual(observation(error.diagnostic.observation).silence, silence);
  assert.strictEqual(error.diagnostic.observation.liveness.termination, 'dead-start');
  assert(!transitions.some(t => t.to === 'working'), 'no remote event was ever seen');
  assert.strictEqual(isTransient(classifyError(error.message)), false);
  await waitForDeath(await readPidFileWhenWritten(pidFile, 'mock must record its pid'), 'dead-start must kill the app-server');
}

// R1: matching completion with the turn/start response withheld still dies by silence.
async function testCompletionWithUnansweredStart(mock, dir) {
  const accelerated = acceleratedClock(150);
  const error = await timed('completed-unanswered', () => rejectionOf(startAppServerTurn({
    cmd: process.execPath, args: [mock], cwd: dir, timeoutMs: 3600000, livenessIntervalMs: 10,
    interruptGraceMs: 1000,
    env: { ...process.env, FORGE_APPSERVER_MOCK_MODE: 'completed-unanswered' },
    clock: accelerated.clock,
    onEvent: message => { if (message.method === 'turn/started') accelerated.accelerate(); },
  })));
  assert.strictEqual(error.code, APPSERVER_LIVENESS_CODES.SILENCE);
  assert.strictEqual(error.liveness.state, 'dead');
}

// N remote events, then silence: slow-suspect at >= 120000, dead-silence past 240000.
async function testDeadSilence(mock, dir) {
  const accelerated = acceleratedClock(1000);
  const pidFile = path.join(dir, 'dead-silence.pid');
  const transitions = [];
  const error = await timed('dead-silence', () => rejectionOf(startAppServerTurn({
    cmd: process.execPath, args: [mock], cwd: dir, timeoutMs: 3600000, livenessIntervalMs: 10,
    interruptGraceMs: 1000,
    env: { ...process.env, FORGE_APPSERVER_MOCK_MODE: 'silent-after-events', FORGE_APPSERVER_MOCK_EVENTS: '4',
      FORGE_APPSERVER_PID_FILE: pidFile },
    clock: accelerated.clock,
    onEvent: message => { if (isRemoteDelta(message)) accelerated.accelerate(); },
    onLiveness: transition => transitions.push(transition),
  })));
  const suspect = transitions.find(t => t.to === 'slow-suspect');
  assert(suspect, `expected a slow-suspect transition, got ${JSON.stringify(transitions)}`);
  assert(suspect.at_ms >= 120000, `slow-suspect at >= 120000, got ${suspect.at_ms}`);
  assert.strictEqual(suspect.reason, 'silence');
  assert.match(error.message, /^forge-appserver-client: anomalous silence \(dead-silence\) after \d+(\.\d+)?s$/);
  assert.strictEqual(error.code, APPSERVER_LIVENESS_CODES.SILENCE);
  assert.strictEqual(error.liveness.termination, 'dead-silence');
  assert.strictEqual(error.liveness.reason, 'silence');
  const silence = error.diagnostic.observation.silence;
  assert.strictEqual(silence.dimension, 'gap');
  assert.strictEqual(silence.threshold_ms, 240000);
  assert(silence.window_ms > 240000, `dead-silence window > 240000, got ${silence.window_ms}`);
  assert(error.diagnostic.observation.remote_event_count >= 4);
  assert(outcomeValues.includes(error.interrupt) && error.interrupt !== INTERRUPT_OUTCOMES.SKIPPED_NO_TURN_ID);
  await waitForDeath(await readPidFileWhenWritten(pidFile, 'mock must record its pid'), 'dead-silence must kill the app-server');
}

// A live stream reaching a (reduced) ceiling is budget-exceeded-while-active; a
// throwing onLiveness observer cannot take the session down.
async function testBudgetExceededWhileActive(mock, dir) {
  const accelerated = acceleratedClock(250);
  const pidFile = path.join(dir, 'budget.pid');
  const error = await timed('budget-exceeded', () => rejectionOf(startAppServerTurn({
    cmd: process.execPath, args: [mock], cwd: dir, timeoutMs: 200000, livenessIntervalMs: 10,
    interruptGraceMs: 1000,
    env: { ...process.env, FORGE_APPSERVER_MOCK_MODE: 'active-stream', FORGE_APPSERVER_MOCK_ACTIVE_MS: '20000',
      FORGE_APPSERVER_PID_FILE: pidFile },
    clock: accelerated.clock,
    onEvent: message => { if (isRemoteDelta(message)) accelerated.accelerate(); },
    onLiveness: () => { throw new Error('observer exploded'); },
  })));
  assert.match(error.message, /^forge-appserver-client: budget exceeded while active after 200s$/);
  assert.strictEqual(error.code, APPSERVER_LIVENESS_CODES.BUDGET_EXCEEDED);
  assert.strictEqual(error.liveness.termination, 'budget-exceeded-while-active');
  assert(['working', 'slow-suspect'].includes(error.liveness.state));
  assert.strictEqual(error.diagnostic.reason, 'budget-exceeded-while-active');
  assert.strictEqual(error.timeoutMs, 200000);
  assert.strictEqual(error.interrupt, INTERRUPT_OUTCOMES.ACKNOWLEDGED);
  assert.strictEqual(isTransient(classifyError(error.message)), false);
  await waitForDeath(await readPidFileWhenWritten(pidFile, 'mock must record its pid'), 'the ceiling must kill the app-server');
}

// ── S07/T03: local proof over the app-server pid and the loop detector ──────
// Same literal as the mock's TOOL_SENTINEL: it must never reach onLiveness/errors.
const TOOL_SENTINEL = 'FORGE_T03_PRIVATE_COMMAND_SENTINEL';
const isToolStarted = message => message.method === 'item/started'
  && message.params && message.params.item && message.params.item.type === 'commandExecution';

// Programmable fake provider (pattern of forge-claude-sidecar.test.js): current()
// returns the injected proof, sample()/stop() are counted, and the options the
// client passed (pid, roots, ignore, onWrite) are kept for assertions. Each sample()
// records options.clock() as its identity (sampled_at_ms); an optional script()
// chooses the proof of that sample. `last` is the proof the latest current() returned.
function fakeProof(initial, { script } = {}) {
  const state = { proof: initial, samples: 0, stops: 0, options: null, sampledAt: null, last: null };
  state.factory = (options) => {
    state.options = options;
    return {
      sample() {
        state.samples += 1;
        if (typeof options.clock === 'function') state.sampledAt = options.clock();
        if (script) state.proof = script();
        return Promise.resolve();
      },
      current() {
        state.last = state.proof;
        return state.sampledAt === null ? state.proof : { ...state.proof, sampled_at_ms: state.sampledAt };
      },
      stop() { state.stops += 1; },
    };
  };
  return state;
}

function assertNoSentinel(label, value) {
  assert(!JSON.stringify(value === undefined ? null : value).includes(TOOL_SENTINEL), `${label} leaked tool command text`);
}

// One open commandExecution on an accelerated clock (from the tool's item/started).
async function runOpenTool(mock, dir, { label, factor, factory, timeoutMs, holdMs, pidFile,
  accelerated = acceleratedClock(factor), livenessPolicy, proofIntervalMs = 50, onProgress }) {
  const transitions = [];
  let spawnedPid = null;
  const env = { ...process.env, FORGE_APPSERVER_MOCK_MODE: 'tool-open' };
  if (holdMs) env.FORGE_APPSERVER_MOCK_TOOL_HOLD_MS = String(holdMs);
  if (pidFile) env.FORGE_APPSERVER_PID_FILE = pidFile;
  const started = Date.now();
  let result = null;
  let error = null;
  try {
    result = await startAppServerTurn({
      cmd: process.execPath, args: [mock], cwd: dir, timeoutMs, livenessIntervalMs: 10, interruptGraceMs: 1000,
      env, clock: accelerated.clock, localProofFactory: factory, localProofIntervalMs: proofIntervalMs,
      proofRoots: [dir], localProofIgnore: [path.join(dir, 'ignored')],
      ...(livenessPolicy ? { livenessPolicy } : {}), ...(onProgress ? { onProgress } : {}),
      onSpawn: pid => { spawnedPid = pid; },
      onEvent: message => { if (isToolStarted(message)) accelerated.accelerate(); },
      onLiveness: transition => transitions.push(transition),
    });
  } catch (caught) { error = caught; }
  const realMs = Date.now() - started;
  assert(realMs < REAL_BUDGET_MS, `${label} must take < ${REAL_BUDGET_MS}ms real, took ${realMs}ms`);
  assertNoSentinel(`${label} transitions`, transitions);
  if (error) {
    assertNoSentinel(`${label} error.liveness`, error.liveness);
    assertNoSentinel(`${label} error.diagnostic`, error.diagnostic);
    assert(!String(error.message).includes(TOOL_SENTINEL), `${label} error message leaked tool text`);
  }
  return { result, error, transitions, spawnedPid, realMs };
}

function assertToolKill(error, reason, extension) {
  assert(error, `expected a ${reason} kill`);
  assert.match(error.message, /^forge-appserver-client: anomalous silence \(dead-silence\) after \d+(\.\d+)?s$/);
  assert.strictEqual(error.code, APPSERVER_LIVENESS_CODES.SILENCE);
  assert.strictEqual(error.liveness.termination, 'dead-silence');
  assert.strictEqual(error.liveness.state, 'dead');
  assert.strictEqual(error.liveness.reason, reason);
  assert.strictEqual(error.liveness.extension_ms, extension);
  const silence = error.diagnostic.observation.silence;
  assert(silence, 'observation() must keep the silence block');
  assert.strictEqual(silence.dimension, 'gap');
  assert.strictEqual(silence.threshold_ms, 240000);
  assert.strictEqual(silence.cause, 'indeterminate');
  assert(outcomeValues.includes(error.interrupt) && error.interrupt !== INTERRUPT_OUTCOMES.SKIPPED_NO_TURN_ID);
  return silence;
}

async function testLocalProofOptionValidation() {
  const base = { cmd: process.execPath, args: ['never-spawned'] };
  const cases = [
    [{ proofRoots: 'x' }, /proofRoots must be an array of non-empty strings/],
    [{ proofRoots: [''] }, /proofRoots must be an array of non-empty strings/],
    [{ localProofIgnore: [5] }, /localProofIgnore must be an array of non-empty strings/],
    [{ localProofFactory: 'x' }, /localProofFactory must be a function/],
    [{ localProofIntervalMs: 0 }, /localProofIntervalMs must be a positive number/],
    [{ localProofIntervalMs: Number.NaN }, /localProofIntervalMs must be a positive number/],
  ];
  for (const [extra, pattern] of cases) {
    const spawned = [];
    await expectReject(() => startAppServerTurn({ ...base, ...extra, onSpawn: pid => spawned.push(pid) }),
      error => assert.match(error.message, pattern));
    assert.deepStrictEqual(spawned, [], 'invalid local proof options must reject before the spawn');
  }
  assert.strictEqual(LOCAL_PROOF_INTERVAL_MS, 15000);
}

// Windows without CPU (and any provider without proof): unavailable/none survives
// 240000 as slow-suspect/proof-unavailable and dies only after 660000.
async function testOpenToolProofUnavailable(mock, dir) {
  const fake = fakeProof({ capability: 'unavailable', proof: 'none' });
  const pidFile = path.join(dir, 'tool-unavailable.pid');
  const run = await runOpenTool(mock, dir, { label: 'tool-unavailable', factor: 400, factory: fake.factory,
    timeoutMs: 905000, pidFile });
  const silence = assertToolKill(run.error, 'tool-proof-unavailable-expired', 420000);
  assert(silence.window_ms > 660000, `dies after 660000, window ${silence.window_ms}`);
  assert.deepStrictEqual(run.error.liveness.proof, { capability: 'unavailable', proof: 'none' });
  const suspect = run.transitions.find(t => t.to === 'slow-suspect');
  assert(suspect && suspect.reason === 'proof-unavailable' && suspect.at_ms > 120000 && suspect.at_ms <= 240001,
    `slow-suspect/proof-unavailable expected: ${JSON.stringify(run.transitions)}`);
  const dead = run.transitions.find(t => t.to === 'dead');
  assert(dead && dead.at_ms > 660000, `dead after 660000, got ${dead && dead.at_ms}`);
  // Alive past 240000: nothing between slow-suspect and dead.
  assert.strictEqual(run.transitions.indexOf(dead), run.transitions.indexOf(suspect) + 1);
  // The provider received the app-server pid, roots, ignore prefixes and cadence,
  // was sampled and was stopped on cleanup.
  assert.strictEqual(fake.options.pid, run.spawnedPid);
  assert.deepStrictEqual(fake.options.roots, [dir]);
  assert.deepStrictEqual(fake.options.ignore, { prefixes: [path.join(dir, 'ignored')] });
  assert.strictEqual(fake.options.intervalMs, 50);
  assert.strictEqual(typeof fake.options.onWrite, 'function');
  assert.strictEqual(typeof fake.options.clock, 'function');
  assert(fake.samples >= 1, 'the proof is sampled');
  assert.strictEqual(fake.stops, 1, 'cleanup stops the proof exactly once');
  await waitForDeath(await readPidFileWhenWritten(pidFile, 'mock must record its pid'), 'the tool kill must kill the app-server');
}

// Positive proof: working (local-proof) up to 240000, then slow-suspect/tool-extended,
// never killed before 660000; the tool completes and the turn succeeds.
async function testOpenToolProofPositive(mock, dir) {
  const fake = fakeProof({ capability: 'available', proof: 'positive' });
  const run = await runOpenTool(mock, dir, { label: 'tool-positive', factor: 400, factory: fake.factory,
    timeoutMs: 905000, holdMs: 1100 });
  assert.strictEqual(run.error, null, run.error && `${run.error.code} ${JSON.stringify(run.error.liveness)}`);
  assert.strictEqual(run.result.turnStatus, TURN_STATUS_SUCCESS);
  const extended = run.transitions.find(t => t.to === 'slow-suspect');
  assert(extended && extended.reason === 'tool-extended' && extended.at_ms > 240000,
    `slow-suspect/tool-extended past 240000 expected: ${JSON.stringify(run.transitions)}`);
  // Before 240000 the state held at working (the local proof keeps it out of suspect).
  const before = run.transitions.slice(0, run.transitions.indexOf(extended));
  assert(before.length > 0 && before[before.length - 1].to === 'working', JSON.stringify(run.transitions));
  assert(!run.transitions.some(t => t.to === 'slow-suspect' && t.at_ms <= 240000));
  assert(!run.transitions.some(t => t.to === 'dead'), 'positive proof is never killed before 660000');
  assert.strictEqual(fake.stops, 1);
}

// Negative proof (the measured pid is gone): ordinary 240000 deadline.
async function testOpenToolProofNegative(mock, dir) {
  const fake = fakeProof({ capability: 'available', proof: 'negative' });
  const run = await runOpenTool(mock, dir, { label: 'tool-negative', factor: 400, factory: fake.factory,
    timeoutMs: 905000 });
  const silence = assertToolKill(run.error, 'tool-proof-negative', null);
  assert(silence.window_ms > 240000 && silence.window_ms < 660000, `dies at ~240000, window ${silence.window_ms}`);
  assert.deepStrictEqual(run.error.liveness.proof, { capability: 'available', proof: 'negative' });
}

// A provider that throws or answers malformed never fabricates proof: unavailable.
async function testBrokenProviderIsUnavailable(mock, dir) {
  const factories = [
    ['throws', () => { throw new Error('provider exploded'); }],
    ['invalid', () => ({ current: () => ({ capability: 'bogus' }), sample: () => Promise.resolve() })],
    ['not-a-provider', () => 42],
  ];
  for (const [label, factory] of factories) {
    // A reduced ceiling past 240000 ends the turn cheaply as an active budget overrun.
    const run = await runOpenTool(mock, dir, { label: `tool-${label}`, factor: 400, factory, timeoutMs: 300000 });
    assert(run.error, `${label}: expected the ceiling`);
    assert.strictEqual(run.error.code, APPSERVER_LIVENESS_CODES.BUDGET_EXCEEDED, `${label}: ${run.error.message}`);
    const suspect = run.transitions.find(t => t.to === 'slow-suspect');
    assert(suspect && suspect.reason === 'proof-unavailable', `${label}: ${JSON.stringify(run.transitions)}`);
    assert(!run.transitions.some(t => t.to === 'dead'), `${label}: unavailable survives 240000`);
  }
}

// #205: positive CPU measured inside the window, then idle samples of the same tool.
// The earned extension is kept up to 660000 and reported with the real proof.
const AVAILABLE_POSITIVE = Object.freeze({ capability: 'available', proof: 'positive' });
const AVAILABLE_NONE = Object.freeze({ capability: 'available', proof: 'none' });

async function testOpenToolEarnedExtension(mock, dir) {
  const accelerated = acceleratedClock(400);
  const fake = fakeProof(AVAILABLE_NONE,
    { script: () => (accelerated.since() < 260000 ? AVAILABLE_POSITIVE : AVAILABLE_NONE) });
  const snapshots = [];
  const run = await runOpenTool(mock, dir, { label: 'tool-intermittent', accelerated, factory: fake.factory,
    timeoutMs: 905000, proofIntervalMs: 20, onProgress: snapshot => { snapshots.push(snapshot); } });
  const silence = assertToolKill(run.error, 'tool-extension-exhausted', 420000);
  assert(silence.window_ms > 660000, `dies after 660000, window ${silence.window_ms}`);
  assert.deepStrictEqual(run.error.liveness.proof, { capability: 'available', proof: 'none' });
  assert.deepStrictEqual(fake.last, AVAILABLE_NONE, 'the last read before the kill was idle');
  const extended = run.transitions.find(t => t.to === 'slow-suspect');
  assert(extended && extended.reason === 'tool-extended' && extended.at_ms > 240000,
    `slow-suspect/tool-extended past 240000 expected: ${JSON.stringify(run.transitions)}`);
  const dead = run.transitions.filter(t => t.to === 'dead');
  assert.strictEqual(dead.length, 1);
  assert(dead[0].at_ms > 660000, `no death before 660000: ${JSON.stringify(run.transitions)}`);
  assert(snapshots.length > 0, 'progress snapshots were published');
  const published = JSON.stringify([snapshots, run.transitions, run.error.liveness, run.error.diagnostic]);
  assert(!published.includes('suspension_epoch') && !published.includes('sampled_at_ms'), published);
}

// #205: the real backstop sees the same earned extension as the watchdog. Injected
// time runs at half speed after item/started, so the injected 2000 ms ceiling is
// never reached before the real 2000 ms backstop fires.
async function testBackstopAgreesWithWatchdog(mock, dir) {
  const livenessPolicy = { suspectMs: 50, deadMs: 100 };
  const accelerated = acceleratedClock(0.5);
  const fake = fakeProof(AVAILABLE_NONE,
    { script: () => (accelerated.since() < 120 ? AVAILABLE_POSITIVE : AVAILABLE_NONE) });
  const run = await runOpenTool(mock, dir, { label: 'tool-backstop', accelerated, factory: fake.factory,
    timeoutMs: 2000, proofIntervalMs: 20, livenessPolicy });
  assert(run.error, 'expected the real backstop');
  assert.match(run.error.message, /^forge-appserver-client: budget exceeded while active after 2s$/,
    `${run.error.message} ${JSON.stringify(run.error.liveness)}`);
  assert.strictEqual(run.error.code, APPSERVER_LIVENESS_CODES.BUDGET_EXCEEDED);
  assert.deepStrictEqual(run.error.liveness,
    { version: 1, termination: 'budget-exceeded-while-active', state: 'slow-suspect', reason: 'tool-extended' });
  assert.deepStrictEqual(fake.last, AVAILABLE_NONE, 'the last read before the backstop was idle');
  assert(run.realMs >= 1900, `the real backstop ended the turn after ${run.realMs} ms`);
  assert(!run.transitions.some(t => t.to === 'dead'), JSON.stringify(run.transitions));

  // Control: no positive inside the window, the watchdog kills before the backstop.
  const control = await runOpenTool(mock, dir, { label: 'tool-backstop-control', accelerated: acceleratedClock(0.5),
    factory: fakeProof(AVAILABLE_NONE).factory, timeoutMs: 2000, proofIntervalMs: 20, livenessPolicy });
  assert(control.error, 'expected the watchdog');
  assert.match(control.error.message, /^forge-appserver-client: anomalous silence \(dead-silence\) after \d+(\.\d+)?s$/);
  assert.strictEqual(control.error.code, APPSERVER_LIVENESS_CODES.SILENCE);
  assert.strictEqual(control.error.liveness.reason, 'tool-unproven');
  assert.deepStrictEqual(control.error.liveness.proof, { capability: 'available', proof: 'none' });
  assert(control.realMs < 1900, `the watchdog won before the backstop: ${control.realMs} ms`);
}

// Five identical tool calls without a write: slow-suspect/no-progress, no kill, the
// turn still completes. Distinct calls, or a write in between, never flag a loop.
async function runToolLoop(mock, dir, { distinct = false, writeAfter = null } = {}) {
  const fake = fakeProof({ capability: 'available', proof: 'positive' });
  const transitions = [];
  let started = 0;
  const env = { ...process.env, FORGE_APPSERVER_MOCK_MODE: 'tool-loop' };
  if (distinct) env.FORGE_APPSERVER_MOCK_LOOP_DISTINCT = '1';
  const result = await timed('tool-loop', () => startAppServerTurn({
    cmd: process.execPath, args: [mock], cwd: dir, timeoutMs: 3600000, livenessIntervalMs: 10,
    env, localProofFactory: fake.factory,
    onEvent: message => {
      if (!isToolStarted(message)) return;
      started += 1;
      // A local write (proof onWrite) resets the detector; item/completed never does.
      if (writeAfter !== null && started === writeAfter) fake.options.onWrite();
    },
    onLiveness: transition => transitions.push(transition),
  }));
  assert.strictEqual(started, 5);
  assertNoSentinel('tool-loop transitions', transitions);
  return { result, transitions };
}

async function testToolLoopDetector(mock, dir) {
  const looped = await runToolLoop(mock, dir);
  assert.strictEqual(looped.result.turnStatus, TURN_STATUS_SUCCESS, 'a loop is advisory: no kill');
  const loop = looped.transitions.find(t => t.to === 'slow-suspect' && t.reason === 'no-progress');
  assert(loop, `slow-suspect/no-progress expected: ${JSON.stringify(looped.transitions)}`);
  assert.strictEqual(loop.progress.repeats, 5);
  assert.match(loop.progress.fingerprint_sha256, /^[0-9a-f]{16}$/);
  assert.deepStrictEqual(Object.keys(loop.progress).sort(), ['fingerprint_sha256', 'repeats']);
  assert(!looped.transitions.some(t => t.to === 'dead'));

  const distinct = await runToolLoop(mock, dir, { distinct: true });
  assert.strictEqual(distinct.result.turnStatus, TURN_STATUS_SUCCESS);
  assert(!distinct.transitions.some(t => t.reason === 'no-progress'),
    `distinct commands are not a loop: ${JSON.stringify(distinct.transitions)}`);

  const written = await runToolLoop(mock, dir, { writeAfter: 4 });
  assert.strictEqual(written.result.turnStatus, TURN_STATUS_SUCCESS);
  assert(!written.transitions.some(t => t.reason === 'no-progress'),
    `a write resets the count: ${JSON.stringify(written.transitions)}`);
}

// ── S07/T04: liveness heartbeat on the onProgress channel ────────────────────
const HEX_RUN = /\b[0-9a-f]{16,64}\b/;

// Every snapshot goes through the real host path: progressLine -> readProgressLine.
function hostRead(snapshots) {
  return snapshots.map(snapshot => {
    const read = readProgressLine(progressLine(snapshot));
    assert(read, 'a snapshot must survive progressLine -> readProgressLine');
    return read;
  });
}

function assertNoLeak(label, value) {
  const json = JSON.stringify(value);
  assert(!json.includes(TOOL_SENTINEL), `${label} must not carry tool text`);
  assert(!HEX_RUN.test(json), `${label} must not carry a fingerprint`);
  assert(!/"(command|arguments|query|text|fingerprint\w*)"/.test(json), `${label} must not carry raw item fields`);
}

async function testProgressOptionValidation() {
  const base = { cmd: process.execPath, args: ['never-spawned'] };
  const cases = [
    [{ onProgress: 'x' }, /onProgress must be a function/],
    [{ progressIntervalMs: 0 }, /progressIntervalMs must be a positive number/],
    [{ progressIntervalMs: -5 }, /progressIntervalMs must be a positive number/],
    [{ progressIntervalMs: Number.NaN }, /progressIntervalMs must be a positive number/],
    [{ progressIntervalMs: '30000' }, /progressIntervalMs must be a positive number/],
  ];
  for (const [extra, pattern] of cases) {
    const spawned = [];
    await expectReject(() => startAppServerTurn({ ...base, ...extra, onSpawn: pid => spawned.push(pid) }),
      error => assert.match(error.message, pattern));
    assert.deepStrictEqual(spawned, [], 'invalid progress options must reject before the spawn');
  }
  assert.strictEqual(DEFAULT_PROGRESS_INTERVAL_MS, 30000);
  // The local constant must not drift from the Claude adapter's cadence.
  assert.strictEqual(DEFAULT_PROGRESS_INTERVAL_MS, require('./forge-claude-sidecar').DEFAULT_PROGRESS_INTERVAL_MS);
}

// Host contract: starting -> working -> slow-suspect -> dead, last one with termination.
async function testProgressHostContract(mock, dir) {
  const accelerated = acceleratedClock(1000);
  const snapshots = [];
  const error = await timed('progress-host-contract', () => rejectionOf(startAppServerTurn({
    cmd: process.execPath, args: [mock], cwd: dir, timeoutMs: 3600000, livenessIntervalMs: 10,
    interruptGraceMs: 1000, progressIntervalMs: 20,
    env: { ...process.env, FORGE_APPSERVER_MOCK_MODE: 'silent-after-events', FORGE_APPSERVER_MOCK_EVENTS: '4' },
    clock: accelerated.clock,
    onEvent: message => { if (isRemoteDelta(message)) accelerated.accelerate(); },
    onProgress: snapshot => snapshots.push(snapshot),
  })));
  assert.strictEqual(error.code, APPSERVER_LIVENESS_CODES.SILENCE);
  const read = hostRead(snapshots);
  const sequence = read.map(snapshot => snapshot.liveness.state).filter((state, index, all) => index === 0 || state !== all[index - 1]);
  assert.deepStrictEqual(sequence, ['starting', 'working', 'slow-suspect', 'dead']);
  assert.deepStrictEqual(read[0].liveness, { version: 1, state: 'starting', since_ms: 0, reason: null });
  const last = read[read.length - 1];
  assert.strictEqual(last.liveness.termination, 'dead-silence');
  assert.strictEqual(last.liveness.state, 'dead');
  assert(read.slice(0, -1).every(snapshot => snapshot.liveness.termination === undefined),
    'only the final snapshot carries a termination');
  assert.strictEqual(last.phase, 'failed');
  // The diagnostic of the error carries the same block as the last snapshot.
  assert.deepStrictEqual(error.diagnostic.observation.liveness, last.liveness);
  assertNoLeak('progress snapshots', snapshots);
}

// Cadence: periodic snapshots outnumber transitions; each transition is published at once.
async function testProgressCadenceAndSuccess(mock, dir) {
  const accelerated = acceleratedClock(250);
  const snapshots = [];
  const transitions = [];
  const result = await timed('progress-cadence', () => startAppServerTurn({
    cmd: process.execPath, args: [mock], cwd: dir, timeoutMs: 3600000, livenessIntervalMs: 10,
    progressIntervalMs: 15,
    env: { ...process.env, FORGE_APPSERVER_MOCK_MODE: 'active-stream', FORGE_APPSERVER_MOCK_ACTIVE_MS: '1500' },
    clock: accelerated.clock,
    onEvent: message => { if (isRemoteDelta(message)) accelerated.accelerate(); },
    onLiveness: transition => transitions.push(transition),
    onProgress: snapshot => snapshots.push(snapshot),
  }));
  assert.strictEqual(result.turnStatus, TURN_STATUS_SUCCESS);
  const read = hostRead(snapshots);
  assert(transitions.length >= 1, 'the first remote event is a transition');
  assert(read.length > transitions.length + 1, `periodic snapshots (${read.length}) must outnumber transitions (${transitions.length})`);
  for (const transition of transitions) {
    if (transition.from === null && transition.to === 'starting') continue;
    assert(read.some(snapshot => snapshot.liveness.state === transition.to && snapshot.liveness.since_ms === transition.at_ms),
      `transition to ${transition.to} must be published at once: ${JSON.stringify(transition)}`);
  }
  const last = read[read.length - 1];
  assert.strictEqual(last.liveness.state, 'working');
  assert.strictEqual(last.liveness.termination, undefined);
  assert(read.every(snapshot => snapshot.version === 1 && snapshot.liveness));
  assertNoLeak('success snapshots', snapshots);
}

// Dead-start and ceiling-while-active: the final snapshot names the termination.
async function testProgressFinalSnapshots(mock, dir) {
  const startClock = acceleratedClock(150);
  const startSnapshots = [];
  const startError = await timed('progress-dead-start', () => rejectionOf(startAppServerTurn({
    cmd: process.execPath, args: [mock], cwd: dir, timeoutMs: 3600000, livenessIntervalMs: 10,
    interruptGraceMs: 1000, progressIntervalMs: 20,
    env: { ...process.env, FORGE_APPSERVER_MOCK_MODE: 'silent-after-started' },
    clock: startClock.clock,
    onEvent: message => { if (message.method === 'turn/started') startClock.accelerate(); },
    onProgress: snapshot => startSnapshots.push(snapshot),
  })));
  const startLast = hostRead(startSnapshots).pop();
  assert.strictEqual(startLast.liveness.state, 'dead');
  assert.strictEqual(startLast.liveness.termination, 'dead-start');
  assert.deepStrictEqual(startError.diagnostic.observation.liveness, startLast.liveness);

  const budgetClock = acceleratedClock(250);
  const budgetSnapshots = [];
  const budgetError = await timed('progress-budget', () => rejectionOf(startAppServerTurn({
    cmd: process.execPath, args: [mock], cwd: dir, timeoutMs: 200000, livenessIntervalMs: 10,
    interruptGraceMs: 1000, progressIntervalMs: 20,
    env: { ...process.env, FORGE_APPSERVER_MOCK_MODE: 'active-stream', FORGE_APPSERVER_MOCK_ACTIVE_MS: '20000' },
    clock: budgetClock.clock,
    onEvent: message => { if (isRemoteDelta(message)) budgetClock.accelerate(); },
    onProgress: snapshot => budgetSnapshots.push(snapshot),
  })));
  assert.strictEqual(budgetError.code, APPSERVER_LIVENESS_CODES.BUDGET_EXCEEDED);
  const budgetRead = hostRead(budgetSnapshots);
  const budgetLast = budgetRead[budgetRead.length - 1];
  assert.strictEqual(budgetLast.liveness.termination, 'budget-exceeded-while-active');
  assert(['working', 'slow-suspect'].includes(budgetLast.liveness.state), `never dead at the ceiling, got ${budgetLast.liveness.state}`);
  assert(!budgetRead.some(snapshot => snapshot.liveness.state === 'dead'));
  assert.deepStrictEqual(budgetError.diagnostic.observation.liveness, budgetLast.liveness);
}

// A throwing onProgress never touches the turn (best-effort).
async function testProgressObserverIsBestEffort(mock, dir) {
  let calls = 0;
  const result = await timed('progress-throwing', () => startAppServerTurn({
    cmd: process.execPath, args: [mock], cwd: dir, timeoutMs: 3600000, livenessIntervalMs: 10, progressIntervalMs: 10,
    env: { ...process.env, FORGE_APPSERVER_MOCK_MODE: 'tool-open', FORGE_APPSERVER_MOCK_TOOL_HOLD_MS: '200' },
    onProgress: () => { calls += 1; throw new Error('observer exploded'); },
  }));
  assert.strictEqual(result.turnStatus, TURN_STATUS_SUCCESS);
  assert(calls >= 2, 'the observer kept being called after it threw');
  const asyncResult = await timed('progress-rejecting', () => startAppServerTurn({
    cmd: process.execPath, args: [mock], cwd: dir, timeoutMs: 3600000, livenessIntervalMs: 10,
    env: { ...process.env, FORGE_APPSERVER_MOCK_MODE: 'tool-open', FORGE_APPSERVER_MOCK_TOOL_HOLD_MS: '100' },
    onProgress: () => Promise.reject(new Error('async observer exploded')),
  }));
  assert.strictEqual(asyncResult.turnStatus, TURN_STATUS_SUCCESS);
}

// Only original live ChildProcess handles are termination authority. Historical
// numeric registry entries are counts, never kill targets or identity proofs.
async function sweepSurvivors(registryFile, { tracker = ownedMocks, grandchildren = grandchildReleases,
  now = Date.now, pauseFor = pause, deadlineMs = 3000, probe = pid => process.kill(pid, 0) } = {}) {
  const pids = fs.existsSync(registryFile) ? [...new Set(
    fs.readFileSync(registryFile, 'utf8').split('\n').filter(Boolean).map(Number),
  )] : [];
  let requested = 0;
  for (const child of tracker.live()) {
    if (!tracker.has(child)) continue;
    requested++;
    try { child.kill('SIGKILL'); } catch { /* keep unjoined ownership visible */ }
  }
  const descendants = grandchildren.map(row => ({ ...row, pid: row.pid ?? null, absent: row.absent === true, requestWritten: false }));
  for (const row of descendants) {
    if (row.absent) continue; // This fixture was already observed absent before any later PID reuse.
    try {
      try { fs.writeFileSync(row.releaseFile, row.nonce, { flag: 'wx', mode: 0o600 }); }
      catch (error) {
        if (error.code !== 'EEXIST' || fs.readFileSync(row.releaseFile, 'utf8') !== row.nonce) throw error;
      }
      row.requestWritten = true;
      const pid = Number(fs.readFileSync(row.pidFile, 'utf8'));
      if (Number.isInteger(pid) && pid > 0) row.pid = pid;
    } catch { /* missing/foreign/partial identity is unknown; preserve the laboratory */ }
  }
  const unconfirmed = () => descendants.filter(row => {
    if (row.absent) return false;
    if (row.requestWritten && row.pid !== null) {
      try { probe(row.pid); }
      catch (error) { if (error.code === 'ESRCH') { row.absent = true; return false; } }
    }
    return true; // Alive, reused PID, EPERM and every other error remain unproved.
  });
  const until = now() + deadlineMs;
  while ((tracker.live().length || unconfirmed().length) && now() < until) await pauseFor(10);
  return { registered: pids.length, swept: requested,
    stillAlive: tracker.live().map(child => child.pid), unconfirmedGrandchildren: unconfirmed().length };
}

async function testCleanupRetiresOriginalChildren(dir) {
  const EventEmitter = require('events'), tracker = createOwnedMockTracker();
  const registry = path.join(dir, 'reused-pid-registry.log'), pid = 424242;
  fs.writeFileSync(registry, String(pid) + '\n');
  let staleStops = 0, replacementStops = 0, numericLookups = 0, clock = 0;
  const old = new EventEmitter(); old.pid = pid; old.kill = () => { staleStops++; return true; };
  tracker.track(old); old.emit('exit', 0, null);
  const replacement = new EventEmitter(); replacement.pid = pid;
  replacement.kill = () => { replacementStops++; return true; };
  const originalKill = process.kill;
  try {
    process.kill = () => { numericLookups++; return true; }; // Never touches the OS, even under a bad regression.
    const options = { tracker, grandchildren: [], now: () => clock, pauseFor: async ms => { clock += ms; }, deadlineMs: 30 };
    const retired = await sweepSurvivors(registry, options);
    assert.strictEqual(retired.swept, 0); assert.deepStrictEqual(retired.stillAlive, []);
    assert.strictEqual(staleStops, 0); assert.strictEqual(replacementStops, 0); assert.strictEqual(numericLookups, 0);
    let ownedStops = 0;
    const live = new EventEmitter(); live.pid = pid;
    live.kill = () => { ownedStops++; live.killed = true; return true; };
    tracker.track(live);
    const notJoined = await sweepSurvivors(registry, options);
    assert.strictEqual(ownedStops, 1); assert.strictEqual(notJoined.stillAlive.length, 1, 'killed=true is not an exit/close join');
    live.emit('close', 0, 'SIGKILL');
    const joined = await sweepSurvivors(registry, options);
    assert.strictEqual(joined.swept, 0); assert.deepStrictEqual(joined.stillAlive, []);
    assert.strictEqual(replacementStops, 0); assert.strictEqual(numericLookups, 0);
    const record = { releaseFile: path.join(dir, 'old-grandchild.release'), nonce: 'fixture-old',
      pidFile: path.join(dir, 'old-grandchild.pid'), pid, absent: false };
    observeGrandchildAbsence([record], () => { throw Object.assign(Error('inaccessible'), { code: 'EPERM' }); });
    assert.strictEqual(record.absent, false);
    observeGrandchildAbsence([record], () => { throw Object.assign(Error('gone'), { code: 'ESRCH' }); });
    assert.strictEqual(record.absent, true);
    const newFixture = { releaseFile: path.join(dir, 'new-grandchild.release'), nonce: 'fixture-new',
      pidFile: path.join(dir, 'new-grandchild.pid'), pid, absent: false };
    let observations = 0;
    observeGrandchildAbsence([record, newFixture], () => { observations++; });
    assert.strictEqual(observations, 1); assert.strictEqual(newFixture.absent, false, 'reused PID cannot inherit another fixture absence');
    const cached = await sweepSurvivors(registry, { ...options, grandchildren: [record],
      probe() { throw Error('historically absent fixture must not look up a reused PID'); } });
    assert.strictEqual(cached.unconfirmedGrandchildren, 0);
    assert.strictEqual(fs.existsSync(record.releaseFile), false, 'no teardown request was needed for an absent fixture');
  } finally { process.kill = originalKill; fs.rmSync(registry, { force: true }); }
}

async function main() {
  const dir = makeTempDir();
  const registryFile = path.join(dir, 'pid-registry.log');
  // Every call site below builds its env by spreading `...process.env` (verified by
  // inspection, not assumed), so setting this once here reaches every mock instance
  // this run spawns without editing any of those call sites individually.
  process.env.FORGE_APPSERVER_REGISTRY_FILE = registryFile;
  activeRegistryFile = registryFile;
  const mock = writeMockAppServer(dir);
  try {
    if(process.argv[2]==='--client-upgrade-only'){await testClientUpgradeRequired(mock,dir);await testModelNotFound(mock,dir);console.log('PASS explicit Codex upgrade: message/details/RPC, foreign/interrupted negatives, retained modelNotFound; mock transport only');return;}
    if (process.argv[2] === '--windows-custody-only') {
      if (process.platform !== 'win32') {
        process.stdout.write('SKIP Windows custody profile preflight requires Windows\n');
        return;
      }
      await testWindowsCustodyPreflight(mock, dir);
      process.stdout.write('PASS Windows custody profile and readiness preflight\n');
      return;
    }
    await testHelpers();
    await testCleanupRetiresOriginalChildren(dir);
    testMockInboundReplyHandshake(mock);
    await testHappyPath(mock, dir);
    await testFormalCompactionNotifications(mock, dir);
    await testTurnParamsFunction(mock, dir);
    await testTurnParamsObjectInjection(mock, dir);
    await testWindowsCustodyPreflight(mock, dir);
    await testOnSpawn(mock, dir);
    await testSplitMultibyte(mock, dir);
    await testBusy(mock, dir);
    await testForeignCompletionIgnored(mock, dir);
    await testNonSuccessStatusRejects(mock, dir);
    await testClientUpgradeRequired(mock, dir);
    await testModelNotFound(mock, dir);
    process.stdout.write('PASS C02 modelNotFound client: matched failed turn, fixed closed error, sanitized census and pin vocabulary\n');
    await testTypedFailureRegressions(mock, dir);
    process.stdout.write('PASS C02 modelNotFound regressions: other null object foreign and interrupted completions stay generic\n');
    await testExitAfterCompleted(mock, dir);
    await testRetentionCaps(mock, dir);
    await testInboundInventory();
    process.stdout.write('PASS C10 inbound inventory: ten documented methods, closed classes and fixed non-transient input verdict\n');
    await testRequestUserInputStopsTurn(mock, dir);
    await testElicitationStopsTurn(mock, dir);
    process.stdout.write('PASS C10 inbound input: refused with -32601, turn interrupted and killed, closed records without params\n');
    await testApprovalThenInputAtCap(mock, dir);
    await testInputWithConcurrentCompletion(mock, dir);
    process.stdout.write('PASS C10 inbound input negatives: retention at cap and a matched unsettled completion still stop the turn\n');
    await testOtherInboundClassesContinue(mock, dir);
    process.stdout.write('PASS C10 inbound approval/other/unknown: refused, turn continues, malformed ids and methods closed\n');
    await testOversizedLine(mock, dir);
    await testStderrTailIsBytes(mock, dir);
    // Sized from a live measurement rather than a constant: see measureHandshakeMs.
    // The floor keeps an idle machine fast; the multiplier is what survives a suite
    // running alongside 110 siblings.
    const budget = Math.max(90, (await measureHandshakeMs(mock, dir)) * 3);
    await testTimeoutKillsGroup(mock, dir, budget);
    await testInterruptOutcomeEnum();
    await testInterruptIgnored(mock, dir, budget);
    await testInterruptAcked(mock, dir, budget);
    await testInterruptThenCompleted(mock, dir, budget);
    await testInterruptNoTurnId(mock, dir, budget);
    await testForeignOnlyNeverResolves(mock, dir, budget);
    await testLivenessContract();
    await testLivenessOptionValidation();
    await testActiveStreamOutlivesSilenceWindows(mock, dir);
    await testDeadStart(mock, dir);
    await testCompletionWithUnansweredStart(mock, dir);
    await testDeadSilence(mock, dir);
    await testBudgetExceededWhileActive(mock, dir);
    await testLocalProofOptionValidation();
    await testOpenToolProofUnavailable(mock, dir);
    await testOpenToolProofPositive(mock, dir);
    await testOpenToolProofNegative(mock, dir);
    await testBrokenProviderIsUnavailable(mock, dir);
    await testOpenToolEarnedExtension(mock, dir);
    await testBackstopAgreesWithWatchdog(mock, dir);
    await testToolLoopDetector(mock, dir);
    await testProgressOptionValidation();
    await testProgressHostContract(mock, dir);
    await testProgressCadenceAndSuccess(mock, dir);
    await testProgressFinalSnapshots(mock, dir);
    await testProgressObserverIsBestEffort(mock, dir);
    process.stdout.write('forge-appserver-client.test.js: ok\n');
  } finally {
    // Runs whether the try block above threw or not, so a broken kill path still
    // fails its OWN assertion first (waitForDeath, above) -- this only prevents
    // whatever it left behind from surviving the process.
    const sweep = await sweepSurvivors(registryFile);
    if (sweep.swept > 0) process.stderr.write(
      `forge-appserver-client.test.js: cleanup requested for ${sweep.swept} original owned mock child(ren); ` +
      `${sweep.registered} historical PID registrations are diagnostic only.\n`);
    const unproved = sweep.stillAlive.length || sweep.unconfirmedGrandchildren;
    delete process.env.FORGE_APPSERVER_REGISTRY_FILE;
    if (unproved) {
      process.stderr.write('forge-appserver-client.test.js: owned-mock-cleanup-unproved; laboratory preserved.\n');
      process.exitCode = 1;
    } else fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().catch(error => {
  process.stderr.write(`${error.stack || error.message}\n`);
  process.exitCode = 1;
});
