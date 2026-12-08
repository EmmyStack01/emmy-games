// The migration is applied through a dashboard SQL console or Wrangler. Quotes and semicolons inside
// comments are what naive statement splitters trip over, so comments must not contain them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { MIGRATION_SQL } from './helpers/d1.mjs';

const lines = MIGRATION_SQL.split(/\r?\n/);
const commentOf = (line) => {
  const i = line.indexOf('--');
  return i === -1 ? null : line.slice(i + 2);
};

test('no comment in the migration contains an apostrophe, a double quote, a backtick or a semicolon', () => {
  let comments = 0;
  lines.forEach((line, n) => {
    const text = commentOf(line);
    if (text === null) return;
    comments += 1;
    assert.ok(!/['"`;]/.test(text), `line ${n + 1} has a quote or semicolon in its comment: ${line.trim()}`);
  });
  assert.ok(comments >= 8, 'the migration is still commented');
});

test('the SQL outside comments is exactly six statements, each ending in a semicolon', () => {
  const code = lines.map((l) => (l.includes('--') ? l.slice(0, l.indexOf('--')) : l)).join('\n');
  const statements = code.split(';');
  assert.equal(statements.pop().trim(), '', 'nothing after the last semicolon');
  assert.equal(statements.length, 6);
  assert.deepEqual(statements.map((s) => s.trim().split(/\s+/).slice(0, 2).join(' ')), ['CREATE TABLE', 'CREATE UNIQUE', 'CREATE INDEX', 'CREATE INDEX', 'CREATE TABLE', 'CREATE UNIQUE']);
  assert.ok(!/--/.test(code), 'no comment marker left in code');
});

test('no string literal in the SQL contains a comment marker or a semicolon', () => {
  const code = lines.map((l) => (l.includes('--') ? l.slice(0, l.indexOf('--')) : l)).join('\n');
  for (const literal of code.match(/'[^']*'/g) ?? []) assert.ok(!/--|;/.test(literal), literal);
});
