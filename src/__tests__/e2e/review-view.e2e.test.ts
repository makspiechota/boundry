import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve, join } from 'node:path';
import { cpSync, existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { LikeC4 } from 'likec4';
import { LikeC4Visualizer } from '../../adapters/visualizer/likec4.js';
import type { ScopeStates } from '../../core/model/changeset.js';

const FIXTURE = resolve('src/__tests__/e2e/fixtures/change-scope');

function workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'boundry-review-view-'));
  cpSync(FIXTURE, dir, { recursive: true });
  return dir;
}

/** Lay out every view through LikeC4 so we can read each node's resolved colour. */
async function render(dir: string): Promise<{ colors: Record<string, string>; errors: string[] }> {
  const likec4: any = await LikeC4.fromWorkspace(dir);
  const errors: string[] = (likec4.getErrors?.() ?? []).map((e: any) => String(e.message ?? e));
  const colors: Record<string, string> = {};
  for (const d of await likec4.diagrams()) {
    if (d.id !== 'boundry_review') continue;
    for (const n of d.nodes ?? []) colors[n.id] = n.color;
  }
  return { colors, errors };
}

test('review view · colours each module by its scope state and validates clean', async () => {
  const dir = workspace();
  const states: ScopeStates = { inScope: ['a'], untouched: ['b'], outOfScope: ['c'] };
  await new LikeC4Visualizer(dir).emitReviewView(states);

  const { colors, errors } = await render(dir);
  assert.deepEqual(errors, [], `expected the review workspace to validate clean, got: ${errors.join(' | ')}`);
  assert.equal(colors.a, 'green', 'authorized & modified → green');
  assert.equal(colors.b, 'muted', 'authorized & untouched → muted (neutral, not amber)');
  assert.equal(colors.c, 'red', 'modified outside the scope → red');
});

test('scope view · draws the declared #touch elements green and validates clean', async () => {
  const dir = workspace();
  const tagged = await new LikeC4Visualizer(dir).emitScopeView();
  assert.deepEqual(tagged, ['a', 'b'], 'the fixture tags modules a and b');

  const likec4: any = await LikeC4.fromWorkspace(dir);
  const errors: string[] = (likec4.getErrors?.() ?? []).map((e: any) => String(e.message ?? e));
  assert.deepEqual(errors, [], `expected the scope workspace to validate clean, got: ${errors.join(' | ')}`);
  const colors: Record<string, string> = {};
  for (const d of await likec4.diagrams()) {
    if (d.id !== 'boundry_scope') continue;
    for (const n of d.nodes ?? []) colors[n.id] = n.color;
  }
  assert.equal(colors.a, 'green');
  assert.equal(colors.b, 'green');
  assert.equal(colors.c, undefined, 'an untagged module is not drawn in the scope view');
});

test('review view · nothing in scope removes any stale view file', async () => {
  const dir = workspace();
  const visualizer = new LikeC4Visualizer(dir);
  await visualizer.emitReviewView({ inScope: ['a'], untouched: [], outOfScope: [] });
  assert.ok(existsSync(join(dir, 'boundry.review.likec4')), 'expected a review file to be written');

  await visualizer.emitReviewView({ inScope: [], untouched: [], outOfScope: [] });
  assert.ok(
    !existsSync(join(dir, 'boundry.review.likec4')),
    'expected the stale review file to be removed when nothing is in scope',
  );
});

test('review view · a stale planned id that no longer exists is skipped, not a hard error', async () => {
  const dir = workspace();
  // `ghost` is not a module in the diagram — a scope sealed before a rename.
  await new LikeC4Visualizer(dir).emitReviewView({ inScope: ['a', 'ghost'], untouched: [], outOfScope: [] });

  const { colors, errors } = await render(dir);
  assert.deepEqual(errors, [], `expected no reference error for the missing id, got: ${errors.join(' | ')}`);
  assert.equal(colors.a, 'green');
  assert.equal(colors.ghost, undefined, 'the non-existent module is simply not drawn');
});
