import test from 'node:test';
import assert from 'node:assert/strict';
import { callGeminiWithFailover, parseGeminiJson, resolveGeminiKeys, resolveGeminiModels } from '../src/gemini.js';

test('resolveGeminiKeys splits comma-separated keys and includes GEMINI_API_KEY_2..4', () => {
  const env = {
    GEMINI_API_KEY: 'k1, k2',
    GEMINI_API_KEY_2: 'k2',
    GEMINI_API_KEY_3: 'k3'
  };
  assert.deepEqual(resolveGeminiKeys(undefined, env), ['k1', 'k2', 'k3']);
  assert.deepEqual(resolveGeminiKeys('mock-only', env), ['mock-only']);
});

test('resolveGeminiModels includes fallback model', () => {
  const env = { GEMINI_MODEL: 'gemini-2.5-flash', GEMINI_MODEL_2: 'gemini-2.0-flash-lite' };
  const models = resolveGeminiModels(undefined, env);
  assert.equal(models[0], 'gemini-2.5-flash');
  assert.ok(models.includes('gemini-2.0-flash-lite'));
});

test('parseGeminiJson strips markdown code fences safely', () => {
  assert.deepEqual(parseGeminiJson('```json\n{"flagged": false}\n```'), { flagged: false });
  assert.deepEqual(parseGeminiJson('{"answer": "ok"}'), { answer: 'ok' });
  assert.equal(parseGeminiJson('not json'), null);
});

test('callGeminiWithFailover switches automatically to second key on 429', async () => {
  const seen = [];
  const fetcher = async (_url, init) => {
    const auth = init.headers.authorization;
    const body = JSON.parse(init.body);
    seen.push({ auth, model: body.model });
    if (auth === 'Bearer key-1') return { ok: false, status: 429 };
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '{"flagged":false}' } }] }) };
  };
  const { response } = await callGeminiWithFailover({
    keys: ['key-1', 'key-2'],
    models: ['gemini-2.5-flash'],
    messages: [{ role: 'user', content: 'hello' }],
    fetcher
  });
  assert.equal(response.ok, true);
  assert.deepEqual(seen, [
    { auth: 'Bearer key-1', model: 'gemini-2.5-flash' },
    { auth: 'Bearer key-2', model: 'gemini-2.5-flash' }
  ]);
});
