import test from 'node:test';
import assert from 'node:assert/strict';
import { isSafePushEndpoint } from '../src/push.js';

test('push endpoints require HTTPS public hostnames without URL credentials', () => {
  assert.equal(isSafePushEndpoint('https://push.example.com/send/abc'), true);
  for (const endpoint of [
    'http://push.example.com/send/abc',
    'https://user:password@push.example.com/send/abc',
    'https://127.0.0.1/send/abc',
    'https://[::1]/send/abc',
    'https://[2606:4700:4700::1111]/send/abc',
    'https://push.local/send/abc',
    'https://push.internal/send/abc',
    'https://push.example.com:444/send/abc'
  ]) {
    assert.equal(isSafePushEndpoint(endpoint), false, endpoint);
  }
});
