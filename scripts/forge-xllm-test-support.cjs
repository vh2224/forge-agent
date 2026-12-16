'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');

// Authenticate the live source before reversing the exact prompt-only hunks
// added by #653 and #638 for the historical #440 consumers.
const CURRENT_SHA256 = 'a88cf7bb4547b59f374b8bee3f487f21118219ae0eb3c8206c17efc10e259ba1';
const HUNKS = [
  {
    current: [
      "    ' Never deploy or publish. Sidecar delivery never authorizes release, commit or deployment.',",
      "    ' Application database migrations require owner execution. When the required owner step is pending or its completion evidence is missing, record available pre-migration evidence and return blocked.',",
      "    ' After an approved continuation supplies owner completion evidence, proceed with the permitted verification and distinguish retained evidence from checks you ran.',",
    ].join('\n'),
    historical: "    ' Never deploy or publish. Sidecar delivery never authorizes release, commit or deployment.',",
  },
  {
    current: [
      "  const text = prompt.join('\\n');",
      '  return extras?.executionQuestions === undefined ? text',
      "    : require('./forge-prompt').appendExecutionQuestionContext(text, extras.executionQuestions);",
    ].join('\n'),
    historical: "  return prompt.join('\\n');",
  },
  {
    current: [
      '      return buildExecutePrompt(planText, { ...extras, contextText, capability: cap.capability, procedure,',
      '        executionQuestions: opts.executionQuestions });',
    ].join('\n'),
    historical: '      return buildExecutePrompt(planText, { ...extras, contextText, capability: cap.capability, procedure });',
  },
];

function xllmBeforeScopedPrompt(bytes) {
  assert.equal(createHash('sha256').update(bytes).digest('hex'), CURRENT_SHA256, 'measured current XLLM bytes changed');
  let historical = bytes.toString('utf8');
  for (const { current, historical: before } of HUNKS) {
    assert.equal(historical.split(current).length, 2, 'exact measured prompt hunk must occur once');
    historical = historical.replace(current, before);
  }
  return Buffer.from(historical, 'utf8');
}

module.exports = { xllmBeforeScopedPrompt };
