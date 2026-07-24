#!/usr/bin/env node
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { Pipeline, inParity, type VerifyResult } from '../core/pipeline/pipeline.js';
import { LikeC4Visualizer } from '../adapters/visualizer/likec4.js';
import { DepCruiserEnforcer } from '../adapters/enforcer/depcruiser.js';

const USAGE =
  'usage: boundry <generate|check|approve|verify|annotate|diff> [--arch <dir>] [--cwd <dir>] [--out <file>] [--per-layer] [sources...]';

function optValue(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

function positionals(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('--')) {
      i++; // skip the flag's value
      continue;
    }
    out.push(args[i]);
  }
  return out;
}

/** How many un-annotated differences from the lock the parity gate found. */
function countDrift(d: VerifyResult): number {
  return d.edges.length + d.exemptions.length + d.removedEdges.length + d.removedModules.length;
}

/** Report every way the diagram drifted from the lock without a marker. */
function listDrift(d: VerifyResult): void {
  for (const edge of d.edges) console.error(`  + ${edge.from} → ${edge.to}  (added without #proposed)`);
  for (const pattern of d.exemptions) {
    console.error(`  + exemption '${pattern}' — lifts matching files out of every rule`);
  }
  for (const edge of d.removedEdges) console.error(`  − ${edge.from} → ${edge.to}  (deleted without #proposal-delete)`);
  for (const mod of d.removedModules) console.error(`  − [${mod.title}] ${mod.path}  (deleted without #proposal-delete)`);
  if (d.edges.length > 0) {
    console.error('  Mark additions #proposed so the grant is an explicit, reviewable act.');
  }
  if (d.removedEdges.length > 0 || d.removedModules.length > 0) {
    console.error("  Run 'boundry annotate' to stage removals as #proposal-delete, then review.");
  }
  if (d.exemptions.length > 0) {
    console.error('  An exemption cannot be proposed — a human adds it to the diagram, or not at all.');
  }
}

/** Whether the workspace has an authored diagram (any .likec4 but the derived diff). */
function hasDiagram(archDir: string): boolean {
  return existsSync(archDir) &&
    readdirSync(archDir).some((f) => f.endsWith('.likec4') && !f.endsWith('boundry.diff.likec4'));
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);

  // Resolve paths against the *original* cwd before we optionally move into the
  // target repo, so `--arch` and `--out` are unaffected by `--cwd`.
  const archDir = resolve(optValue(rest, '--arch') ?? '.');
  const outArg = optValue(rest, '--out');
  const outFile = outArg ? resolve(outArg) : undefined;

  // `--cwd` lets you check a repo without cd-ing into it. `folder` metadata is
  // relative to the target repo root, so the enforcer runs from there.
  const cwd = optValue(rest, '--cwd');
  if (cwd) process.chdir(resolve(cwd));

  // The accepted-state lock lives beside the diagram it locks. `approve` writes
  // it; `verify` and `annotate` read it — the baseline Boundry owns, decoupled
  // from git, so "accepted" never means merely "committed".
  const lockFile = join(archDir, 'boundry.lock');
  const readLock = (): string | undefined =>
    existsSync(lockFile) ? readFileSync(lockFile, 'utf8') : undefined;

  const pipeline = new Pipeline(new LikeC4Visualizer(archDir), new DepCruiserEnforcer());

  // Enforcement runs against the accepted lock — the engine-independent contract —
  // not the working diagram, so a lock is required for `generate` and `check`.
  const requireLock = (): string | undefined => {
    const lock = readLock();
    if (!lock) {
      console.error(
        `Boundry: no ${relative(process.cwd(), lockFile)} — run 'boundry approve' first to record the accepted state`,
      );
      process.exitCode = 2;
    }
    return lock;
  };

  if (command === 'generate') {
    const lock = requireLock();
    if (!lock) return;
    const config = await pipeline.generate(lock);
    const out = outFile ?? resolve(config.filename);
    writeFileSync(out, config.content);
    console.log(`Boundry: wrote ${out}`);
    return;
  }

  if (command === 'check') {
    const lock = requireLock();
    if (!lock) return;

    // Parity gate: reject un-annotated drift before enforcing, so the diagram can
    // never silently disagree with what the lock enforces. Skipped when there is
    // no diagram — the lock alone drives enforcement (engine-independent).
    if (hasDiagram(archDir)) {
      const drift = await pipeline.verify(lock);
      if (!inParity(drift)) {
        console.error(
          `Boundry: ✗ ${countDrift(drift)} un-annotated change(s) between the diagram and the accepted lock`,
        );
        listDrift(drift);
        console.error('  Enforcement is against the lock; annotate → review → approve to accept these.');
        process.exitCode = 1;
        return;
      }
    }

    const sources = positionals(rest);
    const result = await pipeline.check(lock, sources.length ? sources : ['src']);
    for (const warning of result.warnings) {
      console.error(`Boundry: ⚠ ${warning}`);
    }
    if (result.ok) {
      console.log('Boundry: ✓ no boundary violations');
      return;
    }
    console.error(`Boundry: ✗ ${result.violations.length} boundary violation(s)`);
    for (const v of result.violations) {
      console.error(`  ${v.from} → ${v.to}  [${v.rule}]`);
    }
    process.exitCode = 1;
    return;
  }

  if (command === 'verify') {
    const lock = requireLock();
    if (!lock) return;
    const drift = await pipeline.verify(lock);
    if (inParity(drift)) {
      console.log('Boundry: ✓ the diagram is in parity with the accepted lock (no un-annotated drift)');
      return;
    }
    console.error(
      `Boundry: ✗ ${countDrift(drift)} un-annotated change(s) between the diagram and the accepted lock`,
    );
    listDrift(drift);
    process.exitCode = 1;
    return;
  }

  if (command === 'approve') {
    // Approve folds the diagram into the lock — the only op that changes what is
    // enforced. It refuses to accept un-annotated drift: every change must have
    // gone through a marker (#proposed / #proposal-delete) so it was reviewable.
    // The first approve has no lock yet — it establishes the initial accepted state.
    const lock = readLock();
    if (lock) {
      const drift = await pipeline.verify(lock);
      if (!inParity(drift)) {
        console.error(
          `Boundry: ✗ refusing to approve — ${countDrift(drift)} un-annotated change(s) vs the accepted lock`,
        );
        listDrift(drift);
        process.exitCode = 1;
        return;
      }
    } else {
      console.error('Boundry: ⚠ no boundry.lock yet — approving to record the initial accepted state');
    }
    const nextLock = await pipeline.approve();
    writeFileSync(lockFile, nextLock);
    console.log('Boundry: ✓ approved — enacted the diagram and wrote', relative(process.cwd(), lockFile));
    return;
  }

  if (command === 'annotate') {
    if (!existsSync(lockFile)) {
      console.error(
        `Boundry: no ${relative(process.cwd(), lockFile)} — run 'boundry approve' first to record an accepted state`,
      );
      process.exitCode = 2;
      return;
    }
    const { edges, modules, removedEdges, removedModules } = await pipeline.annotate(
      readFileSync(lockFile, 'utf8'),
    );
    const total = edges.length + modules.length + removedEdges.length + removedModules.length;
    if (total === 0) {
      console.log('Boundry: ✓ nothing to annotate — the diagram matches the accepted lock');
      return;
    }
    console.log(
      `Boundry: ✎ staged ${edges.length + modules.length} addition(s) as #proposed, ` +
        `${removedEdges.length + removedModules.length} removal(s) as #proposal-delete:`,
    );
    for (const edge of edges) console.log(`  + ${edge.from} → ${edge.to}`);
    for (const mod of modules) console.log(`  + [${mod.title}]`);
    for (const edge of removedEdges) console.log(`  − ${edge.from} → ${edge.to}`);
    for (const mod of removedModules) console.log(`  − [${mod.title}]`);
    console.log('  Review the highlighted diagram (boundry diff), then approve or revert.');
    return;
  }

  if (command === 'diff') {
    const perLayer = rest.includes('--per-layer');
    const views = await pipeline.diffViews(perLayer);
    const diffFile = join(archDir, 'boundry.diff.likec4');
    if (views.length === 0) {
      console.log('Boundry: ✓ nothing proposed — no diff views to draw');
      return;
    }
    console.log(
      `Boundry: ✎ wrote ${views.length} diff view(s) to ${relative(process.cwd(), diffFile)}:`,
    );
    for (const view of views) {
      const where = perLayer ? `layer ${view.scope ?? 'root'}, ` : '';
      console.log(`  ${view.id}  (${where}${view.changes} change(s))`);
    }
    console.log('  Open the diagram in `likec4 serve` to review.');
    return;
  }

  console.error(USAGE);
  process.exitCode = 2;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
