import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve, join } from 'node:path';
import { cpSync, existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { LikeC4 } from 'likec4';
import { Pipeline } from '../../core/pipeline/pipeline.js';
import { LikeC4Visualizer } from '../../adapters/visualizer/likec4.js';
import { DepCruiserEnforcer } from '../../adapters/enforcer/depcruiser.js';

const FIXTURE = resolve('src/__tests__/e2e/fixtures/change-scope');

/** Copy the fixture to a throwaway dir so the source stays pristine. */
function workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'boundry-change-scope-'));
  cpSync(FIXTURE, dir, { recursive: true });
  return dir;
}

test('change scope · seal captures the #touch set and its base', async () => {
  const pipeline = new Pipeline(new LikeC4Visualizer(workspace()), new DepCruiserEnforcer());
  const changeset = await pipeline.sealChangeset('abc123');
  assert.ok(changeset, 'expected a changeset — the diagram tags two modules #touch');
  const parsed = JSON.parse(changeset);
  assert.deepEqual(parsed.touched, ['a', 'b']);
  assert.equal(parsed.base, 'abc123');
});

test('change scope · seal returns null when nothing is tagged (opt-in)', async () => {
  const dir = workspace();
  // Strip the two #touch tags, leaving a diagram with no declared scope.
  const file = join(dir, 'architecture.likec4');
  const cleaned = readFileSync(file, 'utf8').replace(/\n\s*#touch/g, '');
  const { writeFileSync } = await import('node:fs');
  writeFileSync(file, cleaned);
  const pipeline = new Pipeline(new LikeC4Visualizer(dir), new DepCruiserEnforcer());
  assert.equal(await pipeline.sealChangeset('abc123'), null);
});

test('change scope · approve strips the #touch tags, leaving a clean diagram', async () => {
  const dir = workspace();
  const visualizer = new LikeC4Visualizer(dir);
  const pipeline = new Pipeline(visualizer, new DepCruiserEnforcer());

  // Capture the scope first (as the CLI does), then approve.
  const changeset = await pipeline.sealChangeset('abc123');
  assert.ok(changeset);
  await pipeline.approve();

  const source = readFileSync(join(dir, 'architecture.likec4'), 'utf8');
  assert.ok(!source.includes('#touch'), `expected no #touch left, got:\n${source}`);
  // The modules themselves survive — only the task-scoped tag is gone.
  assert.ok(source.includes("module a 'A'"));
  assert.ok(source.includes("module b 'B'"));
});

test('change scope · declareScope reports the scope, painting it and drawing the scope view', async () => {
  const dir = workspace();
  const pipeline = new Pipeline(new LikeC4Visualizer(dir), new DepCruiserEnforcer());
  const { declared, mapsNoFiles } = await pipeline.declareScope();
  assert.deepEqual(declared, ['a', 'b']);
  assert.deepEqual(mapsNoFiles, [], 'both a and b own folders');
  // The declared scope becomes a reviewable artifact BEFORE approve: a painted
  // source and a dedicated view file.
  assert.ok(existsSync(join(dir, 'boundry.scope.likec4')), 'expected boundry.scope.likec4');
  assert.ok(readFileSync(join(dir, 'architecture.likec4'), 'utf8').includes('color green'));
});

test('change scope · a #touch on a component that maps no files is surfaced', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'boundry-grouping-'));
  cpSync(resolve('src/__tests__/e2e/fixtures/change-scope-grouping'), dir, { recursive: true });
  const pipeline = new Pipeline(new LikeC4Visualizer(dir), new DepCruiserEnforcer());
  // `orders` is a metadata-less grouping box — tagged, but it authorizes nothing.
  assert.deepEqual(await pipeline.unmappedTouch(), ['orders']);
});

test('change scope · an element carrying both #proposed and #touch stays valid when painted', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'boundry-dual-'));
  cpSync(resolve('src/__tests__/e2e/fixtures/dual-marker'), dir, { recursive: true });
  const visualizer = new LikeC4Visualizer(dir);
  await visualizer.styleMarkers();

  const source = readFileSync(join(dir, 'architecture.likec4'), 'utf8');
  // Exactly one style, and both tags precede it — LikeC4 forbids a tag after a style.
  assert.equal((source.match(/style \{ color/g) ?? []).length, 1, 'exactly one intrinsic style');
  const block = source.slice(source.indexOf('module reporting'));
  assert.ok(
    block.indexOf('#touch') < block.indexOf('style { color'),
    'the #touch tag must come before the injected style',
  );

  // The whole workspace still parses (the bug produced a syntax error here).
  const likec4: any = await LikeC4.fromWorkspace(dir);
  const errors: string[] = (likec4.getErrors?.() ?? []).map((e: any) => String(e.message ?? e));
  assert.deepEqual(errors, [], `expected clean parse, got: ${errors.join(' | ')}`);

  // approve strips both tags and the style, leaving a bare module.
  await visualizer.approve();
  const approved = readFileSync(join(dir, 'architecture.likec4'), 'utf8');
  assert.ok(!approved.includes('#proposed') && !approved.includes('#touch'));
  assert.ok(!approved.includes('color amber'));
});

test('change scope · styleMarkers paints #touch green, approve strips it back out', async () => {
  const dir = workspace();
  const visualizer = new LikeC4Visualizer(dir);
  await visualizer.styleMarkers();
  const painted = readFileSync(join(dir, 'architecture.likec4'), 'utf8');
  assert.ok(painted.includes('style { color green }'), `expected green style, got:\n${painted}`);

  await visualizer.approve();
  const approved = readFileSync(join(dir, 'architecture.likec4'), 'utf8');
  assert.ok(!approved.includes('#touch'), 'approve should strip the #touch tag');
  assert.ok(!approved.includes('color green'), 'approve should strip the injected green style');
});
