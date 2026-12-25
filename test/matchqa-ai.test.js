import test from 'node:test';
import assert from 'node:assert/strict';
import { answerMatchQuestion, createMatchAnswerService, validateGeneratedMatchAnswer } from '../src/matchqa.js';

const match = {
  innings: [{ number: 1, team: 'North', runs: 100, wickets: 2, overs: '12.0', runRate: 8.33 }],
  batting: [{ innings: 1, player: 'Asha Patel', runs: 50 }],
  bowling: [{ innings: 1, player: 'Ravi Singh', wickets: 2 }],
  balls: [{ innings: 1, over: '11.6', batter: 'Asha Patel', bowler: 'Ravi Singh', totalRuns: 4 }]
};

function response(answer) {
  return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ answer }) } }] }) };
}

test('Ask Match calls configured LLM with stored scorecard facts and accepts a grounded answer', async () => {
  let request;
  const service = createMatchAnswerService({ apiKey: 'test-key', fetcher: async (url, init) => {
    request = { url, init };
    return response('Asha Patel scored 50 runs in the highest recorded innings.');
  } });
  const result = await service.answer(match, 'Who is the top scorer?');
  assert.equal(result.source, 'ai-generated');
  assert.match(result.answer, /Asha Patel scored 50 runs/);
  assert.match(request.url, /generativelanguage\.googleapis\.com\/v1beta\/openai\/chat\/completions/);
  assert.match(request.init.body, /Ravi Singh/);
  assert.match(request.init.body, /supportedAnswer/);
});

test('unsupported Ask Match questions are refused without calling the model', async () => {
  let calls = 0;
  const service = createMatchAnswerService({ apiKey: 'test-key', fetcher: async () => { calls++; return response('North won yesterday.'); } });
  assert.match((await service.answer(match, 'Who won yesterday?')).answer, /cannot answer/);
  assert.equal(calls, 0);
});

test('fabricated numbers and unsupported player names are rejected in favor of the factual fallback', async () => {
  for (const generated of ['Asha Patel scored 500 runs in the highest recorded innings.', 'Other Player scored 50 runs in the highest recorded innings.']) {
    const service = createMatchAnswerService({ apiKey: 'test-key', fetcher: async () => response(generated) });
    const result = await service.answer(match, 'Who is the top scorer?');
    assert.deepEqual(result, answerMatchQuestion(match, 'Who is the top scorer?'));
  }
});

test('provider errors and malformed responses use deterministic factual fallback', async () => {
  const fail = createMatchAnswerService({ apiKey: 'test-key', fetcher: async () => { throw new Error('offline'); } });
  const malformed = createMatchAnswerService({ apiKey: 'test-key', fetcher: async () => ({ ok: true, json: async () => ({ choices: [] }) }) });
  const expected = answerMatchQuestion(match, 'What is the current score?');
  assert.deepEqual(await fail.answer(match, 'What is the current score?'), expected);
  assert.deepEqual(await malformed.answer(match, 'What is the current score?'), expected);
});

test('Ask Match logs provider success, fallback and timeout without question or secret contents', async () => {
  const events = [];
  const logger = { info: line => events.push(JSON.parse(line)), warn: line => events.push(JSON.parse(line)) };
  const question = 'Who is the top scorer?';
  const key = 'private-test-key';
  const success = createMatchAnswerService({ apiKey: key, logger, fetcher: async () => response('Asha Patel scored 50 runs in the highest recorded innings.') });
  assert.equal((await success.answer(match, question)).source, 'ai-generated');
  const fallback = createMatchAnswerService({ apiKey: '', logger, fetcher: async () => { throw new Error('must not call'); } });
  assert.equal((await fallback.answer(match, question)).answer, answerMatchQuestion(match, question).answer);
  const timeout = Object.assign(new Error('private provider detail'), { name: 'TimeoutError' });
  const failing = createMatchAnswerService({ apiKey: key, logger, fetcher: async () => { throw timeout; } });
  await failing.answer(match, question);
  const rejected = createMatchAnswerService({ apiKey: key, logger, fetcher: async () => ({ ok: false, status: 429 }) });
  await rejected.answer(match, question);
  const malformed = createMatchAnswerService({ apiKey: key, logger, fetcher: async () => ({ ok: true, json: async () => ({ choices: [] }) }) });
  await malformed.answer(match, question);
  const output = JSON.stringify(events);
  assert.match(output, /"source":"openai"/);
  assert.match(output, /"reason":"provider_not_configured"/);
  assert.match(output, /"reason":"timeout"/);
  assert.match(output, /"reason":"http_error","providerStatus":429/);
  assert.match(output, /"reason":"invalid_or_ungrounded_response"/);
  assert.doesNotMatch(output, /private-test-key|Who is the top scorer|private provider detail|Asha Patel/);
});

test('Ask Match classifies safe provider HTTP diagnostics and never logs provider error details', async () => {
  const events = [];
  const logger = { info: line => events.push(JSON.parse(line)), warn: line => events.push(JSON.parse(line)) };
  const privateDetail = 'Do not log this raw provider message or private credential';
  const makeResponse = (status, code, type) => ({
    ok: false,
    status,
    json: async () => ({ error: { code, type, message: privateDetail } })
  });
  for (const [status, code, type, expected] of [
    [404, 'model_not_found', 'invalid_request_error', 'model_not_found'],
    [400, 'unsupported_parameter', 'invalid_request_error', 'request_configuration'],
    [429, 'insufficient_quota', 'rate_limit_error', 'quota_exhausted']
  ]) {
    const service = createMatchAnswerService({
      apiKey: 'private-test-key', logger,
      fetcher: async () => makeResponse(status, code, type)
    });
    assert.deepEqual(await service.answer(match, 'What is the current score?'),
      answerMatchQuestion(match, 'What is the current score?'));
    const diagnostic = events.findLast(event => event.event === 'provider_failure');
    assert.equal(diagnostic.providerStatus, status);
    assert.equal(diagnostic.errorCategory, expected);
  }
  const output = JSON.stringify(events);
  assert.doesNotMatch(output, /private-test-key|private credential|raw provider message|current score|North/);
});

test('generated answer validator rejects invented facts and unsupported description terms', () => {
  const expected = answerMatchQuestion(match, 'Who is the top scorer?').answer;
  assert.equal(validateGeneratedMatchAnswer('Asha Patel scored 50 runs in the highest recorded innings.', expected) != null, true);
  assert.equal(validateGeneratedMatchAnswer('Asha Patel scored 51 runs in the highest recorded innings.', expected), null);
  assert.equal(validateGeneratedMatchAnswer('Asha Patel smashed 50 runs in the highest recorded innings.', expected), null);
  assert.equal(validateGeneratedMatchAnswer('Asha Patel scored 50 wickets in the highest recorded innings.', expected), null);
  assert.equal(validateGeneratedMatchAnswer('In the highest recorded innings Asha Patel scored 50 runs.', expected), null);
});
