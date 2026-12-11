'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');

// #638 adds only two prompt-assembly hunks. Authenticate the live source
// before reversing those exact hunks for the historical #440 consumers.
const CURRENT_SHA256 = '92ca29eba28e167f2feadb7358e265cffeb135a5e4a701ae1a187f42c0474257';
const HUNKS = [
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
  assert.equal(createHash('sha256').update(bytes).digest('hex'), CURRENT_SHA256, 'measured #638 XLLM bytes changed');
  let historical = bytes.toString('utf8');
  for (const { current, historical: before } of HUNKS) {
    assert.equal(historical.split(current).length, 2, 'exact #638 XLLM hunk must occur once');
    historical = historical.replace(current, before);
  }
  return Buffer.from(historical, 'utf8');
}

module.exports = { xllmBeforeScopedPrompt };
