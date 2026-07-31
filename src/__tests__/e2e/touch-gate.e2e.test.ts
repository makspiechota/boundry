import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Pipeline, inScope } from '../../core/pipeline/pipeline.js';
import { LikeC4Visualizer } from '../../adapters/visualizer/likec4.js';
import { DepCruiserEnforcer } from '../../adapters/enforcer/depcruiser.js';

// The touch gate is pure: `scopeReport` takes the changed-file list as input (the
// CLI gets it from git), so these exercise it directly with fixture arrays — no
// git repo, no diagram. The ports are unused here but the Pipeline needs them.
const pipeline = new Pipeline(new LikeC4Visualizer('.'), new DepCruiserEnforcer());

// A lock with a nested module (`c.inner` under `c`) so attribution's most-specific
// rule is exercised, and a sealed scope authorizing only `a` and `b`.
const LOCK = JSON.stringify({
  modules: [
    { id: 'a', title: 'A', path: 'src/a', kind: 'folder' },
    { id: 'b', title: 'B', path: 'src/b', kind: 'folder' },
    { id: 'c', title: 'C', path: 'src/c', kind: 'folder' },
    { id: 'c.inner', title: 'Inner', path: 'src/c/inner', kind: 'folder' },
  ],
  allowed: [],
  wildcards: [],
  exemptImporters: [],
});
const SCOPE = JSON.stringify({ touched: ['a', 'b'], base: 'BASE' });

test('touch gate · changes inside the sealed scope pass', () => {
  const report = pipeline.scopeReport(LOCK, SCOPE, ['src/a/x.ts', 'src/b/y.ts']);
  assert.equal(inScope(report), true);
  assert.deepEqual(report.states.inScope, ['a', 'b']);
  assert.deepEqual(report.states.outOfScope, []);
  assert.deepEqual(report.states.untouched, []);
});

test('touch gate · a change outside the scope is a violation (red), reporting its files', () => {
  const report = pipeline.scopeReport(LOCK, SCOPE, ['src/a/x.ts', 'src/c/z.ts', 'src/c/w.ts']);
  assert.equal(inScope(report), false);
  assert.deepEqual(report.states.outOfScope, ['c']);
  assert.deepEqual(report.states.inScope, ['a']);
  // `b` was authorized but never touched — grey, and never a failure.
  assert.deepEqual(report.states.untouched, ['b']);
  const breach = report.touches.find((t) => t.module === 'c');
  assert.deepEqual(breach?.files, ['src/c/w.ts', 'src/c/z.ts']);
});

test('touch gate · attribution picks the most-specific module (nested wins)', () => {
  const scope = JSON.stringify({ touched: ['c'], base: 'BASE' });
  const report = pipeline.scopeReport(LOCK, scope, ['src/c/inner/deep.ts']);
  // The file belongs to `c.inner`, not its ancestor `c`, so it is out of a scope
  // that only authorized `c` — a parent never claims a child's files.
  assert.deepEqual(
    report.touches.map((t) => t.module),
    ['c.inner'],
  );
  assert.equal(inScope(report), false);
  assert.deepEqual(report.states.outOfScope, ['c.inner']);
});

test('touch gate · files owned by no module are unmapped, not violations', () => {
  const report = pipeline.scopeReport(LOCK, SCOPE, ['docs/readme.md', 'package.json', 'src/a/x.ts']);
  assert.equal(inScope(report), true);
  assert.deepEqual(report.unmapped, ['docs/readme.md', 'package.json']);
  assert.deepEqual(report.states.inScope, ['a']);
});

test('touch gate · an authorized-but-untouched component is grey, never blocking', () => {
  const report = pipeline.scopeReport(LOCK, SCOPE, ['src/a/only.ts']);
  assert.equal(inScope(report), true);
  assert.deepEqual(report.states.untouched, ['b']);
});

// Under a govern root the whole tree must be modelled, so a changed file no module
// claims is a violation — the additive-work backstop (#14). `\.spec\.ts$` is exempt.
const GOVERNED = JSON.stringify({
  modules: [{ id: 'a', title: 'A', path: 'src/a', kind: 'folder' }],
  allowed: [],
  wildcards: [],
  exemptImporters: ['\\.spec\\.ts$'],
  governRoot: 'src',
});
const SCOPE_A = JSON.stringify({ touched: ['a'], base: 'BASE' });

test('touch gate · under a govern root, changing code no module claims is a violation', () => {
  const report = pipeline.scopeReport(GOVERNED, SCOPE_A, ['src/a/x.ts', 'src/reporting/new.ts']);
  assert.deepEqual(report.unclaimed, ['src/reporting/new.ts']);
  assert.equal(inScope(report), false);
});

test('touch gate · govern-root violations spare exempt files and code outside the root', () => {
  const report = pipeline.scopeReport(GOVERNED, SCOPE_A, [
    'src/reporting/thing.spec.ts', // exempt
    'docs/readme.md', // outside the root
    'src/a/x.ts', // in scope
  ]);
  assert.deepEqual(report.unclaimed, []);
  assert.equal(inScope(report), true);
});

test('touch gate · without a govern root, unmapped changes stay ignored', () => {
  const report = pipeline.scopeReport(LOCK, SCOPE, ['src/nowhere/x.ts', 'src/a/x.ts']);
  assert.deepEqual(report.unclaimed, []);
  assert.equal(inScope(report), true);
});
