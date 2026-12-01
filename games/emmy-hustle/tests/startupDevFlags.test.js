// src/startup/devFlags.js: ?skipintro works in development builds and can never work in production.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isSkipIntroEnabled } from '../src/startup/devFlags.js';

const dev = (search) => isSkipIntroEnabled({ search, isDev: true });
const prod = (search) => isSkipIntroEnabled({ search, isDev: false });

test('development: the flag turns it on in its common spellings', () => {
  for (const search of ['?skipintro', '?skipintro=1', '?skipintro=true', '?skipintro=yes', '?a=1&skipintro', '?skipintro&b=2', 'skipintro']) {
    assert.equal(dev(search), true, search);
  }
});

test('development: no flag, or an explicit "off", leaves the intro on', () => {
  for (const search of ['', '?', '?other=1', '?skip', '?skipintros', '?skipintro=0', '?skipintro=false', '?skipintro=off', '?skipintro=NO', '?skipintro=%20FALSE%20']) {
    assert.equal(dev(search), false, JSON.stringify(search));
  }
});

test('PRODUCTION: the flag does nothing, whatever the address says', () => {
  for (const search of ['?skipintro', '?skipintro=1', '?skipintro=true', '?a=1&skipintro', 'skipintro']) {
    assert.equal(prod(search), false, search);
  }
});

test('production is the default: leaving isDev out can never enable it', () => {
  assert.equal(isSkipIntroEnabled({ search: '?skipintro' }), false);
  assert.equal(isSkipIntroEnabled({ search: '?skipintro=1', isDev: undefined }), false);
  assert.equal(isSkipIntroEnabled(), false);
  assert.equal(isSkipIntroEnabled({}), false);
});

test('only a real boolean true counts as a development build', () => {
  for (const notTrue of ['true', 'dev', 1, {}, [], 'DEV', null, undefined, 0, false]) {
    assert.equal(isSkipIntroEnabled({ search: '?skipintro', isDev: notTrue }), false, String(notTrue));
  }
});

test('a search value that is not a string is ignored safely', () => {
  for (const search of [null, 42, {}, ['?skipintro']]) assert.equal(isSkipIntroEnabled({ search, isDev: true }), false);
});
