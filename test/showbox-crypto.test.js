'use strict';
// Verify the pure-JS MD5 + 3DES in showbox.js against Node's built-in crypto.
// Run: node --test test/showbox-crypto.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const nodeCrypto = require('crypto');
const sb = require('../providers/showbox.js');

const KEY = '123d6cedf626dy54233aa1w6';
const IV = 'wEiphTn!';

function nodeMd5(s) { return nodeCrypto.createHash('md5').update(s, 'utf8').digest('hex'); }
function node3desB64(plaintext) {
  const c = nodeCrypto.createCipheriv('des-ede3-cbc', Buffer.from(KEY, 'utf8'), Buffer.from(IV, 'utf8'));
  c.setAutoPadding(true);
  return Buffer.concat([c.update(plaintext, 'utf8'), c.final()]).toString('base64');
}

test('MD5 matches Node for ASCII inputs', () => {
  const cases = ['', 'abc', 'moviebox', 'hello world', 'The quick brown fox jumps over the lazy dog'];
  for (const s of cases) {
    assert.equal(sb.md5Hex(s), nodeMd5(s), 'MD5 mismatch for: ' + JSON.stringify(s));
  }
});

test('MD5 matches Node for unicode input', () => {
  const s = 'Mật Mã Sống 2026 — test';
  assert.equal(sb.md5Hex(s), nodeMd5(s));
});

test('3DES-CBC base64 matches Node des-ede3-cbc (PKCS7)', () => {
  const cases = ['a', 'abc', 'hello world', '{"module":"Search5"}', 'x'.repeat(31), 'x'.repeat(32)];
  for (const p of cases) {
    assert.equal(sb.showboxTripleDesEncryptBase64(p, KEY, IV), node3desB64(p), '3DES mismatch for len ' + p.length);
  }
});

test('3DES matches Node for unicode plaintext', () => {
  const p = 'keyword=Mật Mã Sống&type=movie';
  assert.equal(sb.showboxTripleDesEncryptBase64(p, KEY, IV), node3desB64(p));
});

test('base64 encode round-trips with Node buffer', () => {
  const bytes = sb.utf8Encode('hello base64 test 你好');
  const enc = sb.b64EncodeBytes(bytes);
  // decode with Node to verify correctness
  const decoded = Buffer.from(enc, 'base64').toString('utf8');
  assert.equal(decoded, 'hello base64 test 你好');
});