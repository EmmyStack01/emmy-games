// Runs the D1 contract scenarios against the node:sqlite stand-in. The SAME scenarios run against real
// local D1 with `npm run test:d1-compat` (Wrangler, pinned). If this passes but that does not, the
// stand-in differs from D1 and the stand-in must be fixed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createD1 } from './helpers/d1.mjs';
import { runScenarios } from '../../scripts/d1-compat/scenarios.mjs';

test('D1 contract scenarios (stand-in): every behaviour the backend relies on holds', async () => {
  const results = await runScenarios(createD1());
  assert.ok(results.length >= 8);
  const failed = results.filter((r) => !r.ok);
  assert.deepEqual(failed, [], failed.map((f) => `${f.name}: ${f.error}`).join('\n'));
});
