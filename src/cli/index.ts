#!/usr/bin/env node
import { execSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { Pipeline, inParity, inScope, type VerifyResult } from '../core/pipeline/pipeline.js';
import { LikeC4Visualizer } from '../adapters/visualizer/likec4.js';
import { DepCruiserEnforcer } from '../adapters/enforcer/depcruiser.js';

const USAGE =
  'usage: boundry <generate|check|approve|verify|annotate|diff|scope|review|seal> [--arch <dir>] [--cwd <dir>] [--out <file>] [--base <ref>] [--per-layer] [--strict-plan] [sources...]';

/** Run a git command from the current cwd, or undefined if git/the repo is unavailable. */
function tryGit(args: string): string | undefined {
  try {
    return execSync(`git ${args}`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return undefined;
  }
}

/** True when the cwd is inside a git work tree — the touch gate needs one to diff. */
function inGitWorkTree(): boolean {
  return tryGit('rev-parse --is-inside-work-tree') === 'true';
}

/**
 * Every file changed since `base`: tracked edits/renames plus new untracked files
 * (an agent adds files as readily as it edits them). Repo-root-relative paths, so
 * they line up with the modules' folder mappings. Composition-root I/O — the
 * pipeline stays git-free and takes this list as input.
 */
function changedFilesSince(base: string): string[] {
  const tracked = tryGit(`diff --name-only ${base} --`) ?? '';
  const untracked = tryGit('ls-files --others --exclude-standard') ?? '';
  const all = [...tracked.split('\n'), ...untracked.split('\n')].map((s) => s.trim()).filter(Boolean);
  return [...new Set(all)];
}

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

/** Whether the workspace has an authored diagram (any .likec4 but the derived ones). */
function hasDiagram(archDir: string): boolean {
  return existsSync(archDir) &&
    readdirSync(archDir).some(
      (f) =>
        f.endsWith('.likec4') &&
        !f.endsWith('boundry.diff.likec4') &&
        !f.endsWith('boundry.review.likec4') &&
        !f.endsWith('boundry.scope.likec4'),
    );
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

  // The change-scope envelope for the current task lives beside the lock. Unlike
  // the lock it is ephemeral: `approve` seals it, `seal` deletes it pre-merge.
  const changesetFile = join(archDir, 'boundry.changeset');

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
    } else {
      console.error(`Boundry: ✗ ${result.violations.length} boundary violation(s)`);
      for (const v of result.violations) {
        console.error(`  ${v.from} → ${v.to}  [${v.rule}]`);
      }
      process.exitCode = 1;
    }

    // The change-scope gate, additive to the import check: a sealed changeset
    // means this task's blast radius was pre-authorized, so any component modified
    // outside it is a violation. Opt-in — no changeset, no gate.
    if (existsSync(changesetFile)) {
      if (!inGitWorkTree()) {
        console.error(
          'Boundry: ✗ a boundry.changeset is present but this is not a git repository — cannot enforce change scope',
        );
        process.exitCode = 1;
        return;
      }
      const changeset = readFileSync(changesetFile, 'utf8');
      const base = optValue(rest, '--base') ?? pipeline.changesetBase(changeset);
      const report = pipeline.scopeReport(lock, changeset, changedFilesSince(base));

      if (rest.includes('--strict-plan')) {
        for (const mod of report.states.untouched) {
          console.error(`Boundry: ⚠ planned but never touched: ${mod}`);
        }
      }
      if (inScope(report)) {
        console.log(`Boundry: ✓ every change is inside the approved scope (base ${base})`);
      } else {
        if (report.states.outOfScope.length > 0) {
          const breached = new Set(report.states.outOfScope);
          console.error(
            `Boundry: ✗ ${report.states.outOfScope.length} component(s) modified outside the approved change scope`,
          );
          for (const touch of report.touches.filter((t) => breached.has(t.module))) {
            console.error(`  ✗ ${touch.module}  (${touch.files.join(', ')})`);
          }
        }
        if (report.unclaimed.length > 0) {
          console.error(
            `Boundry: ✗ ${report.unclaimed.length} file(s) changed under the govern root that no module claims`,
          );
          for (const file of report.unclaimed) {
            console.error(`  ✗ ${file}  (model it as a module and #touch it, or exempt it)`);
          }
        }
        console.error('  Widen the scope (declare #touch and re-approve) or revert these changes.');
        process.exitCode = 1;
      }
    }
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

    // Seal the declared change scope BEFORE approve strips the `#touch` tags. The
    // envelope is cut from the ref the coding agent will start from — `--base`, or
    // the current HEAD. Nothing tagged → no changeset (the gate is opt-in).
    const base = optValue(rest, '--base') ?? tryGit('rev-parse HEAD') ?? 'HEAD';
    const mapsNoFiles = await pipeline.unmappedTouch();
    for (const id of mapsNoFiles) {
      console.error(`Boundry: ⚠ #touch on '${id}', which maps no files — it authorizes nothing`);
    }
    const changeset = await pipeline.sealChangeset(base);

    const nextLock = await pipeline.approve();
    writeFileSync(lockFile, nextLock);
    console.log('Boundry: ✓ approved — enacted the diagram and wrote', relative(process.cwd(), lockFile));
    if (changeset) {
      writeFileSync(changesetFile, changeset);
      console.log(
        `Boundry: ✓ sealed the change scope (from ${base}) → ${relative(process.cwd(), changesetFile)}`,
      );
    }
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

  if (command === 'scope') {
    // The plan-agent's reviewable artifact, BEFORE approve seals anything: paint the
    // declared `#touch` scope green (on every surface) and draw boundry.scope.likec4.
    // Changes no enforced state, so it is a command an agent is allowed to run.
    if (!hasDiagram(archDir)) {
      console.error(`Boundry: no diagram in ${relative(process.cwd(), archDir)} to read #touch from`);
      process.exitCode = 2;
      return;
    }
    const { declared, mapsNoFiles } = await pipeline.declareScope();
    if (declared.length === 0) {
      console.log('Boundry: ✓ no #touch tags — no change scope declared');
      return;
    }
    console.log(`Boundry: ✎ declared change scope — ${declared.length} component(s):`);
    for (const id of declared) console.log(`  ● ${id}${mapsNoFiles.includes(id) ? '  ⚠ maps no files — authorizes nothing' : ''}`);
    console.log(
      `  Painted them green and drew ${relative(process.cwd(), join(archDir, 'boundry.scope.likec4'))} — ` +
        'review in `likec4 serve`, then a human runs `boundry approve` to seal it.',
    );
    return;
  }

  if (command === 'review') {
    // Colour-back the sealed envelope against what actually changed, for the
    // developer at end-of-work and (in CI) for a reviewer. Read-only: it never
    // mutates the diagram, and shares `scopeReport` with the gate so the picture
    // and the verdict always agree.
    const lock = requireLock();
    if (!lock) return;
    if (!existsSync(changesetFile)) {
      console.error(
        `Boundry: no ${relative(process.cwd(), changesetFile)} — nothing to review; run 'boundry approve' with #touch tags to seal a scope`,
      );
      process.exitCode = 2;
      return;
    }
    if (!inGitWorkTree()) {
      console.error('Boundry: ✗ review needs a git repository to compare against the sealed base');
      process.exitCode = 1;
      return;
    }
    const changeset = readFileSync(changesetFile, 'utf8');
    const base = optValue(rest, '--base') ?? pipeline.changesetBase(changeset);
    const report = await pipeline.reviewScope(lock, changeset, changedFilesSince(base));

    console.log(`Boundry: change scope vs. actual changes (base ${base}):`);
    for (const mod of report.states.inScope) console.log(`  ● green  ${mod}  — authorized and modified`);
    for (const mod of report.states.untouched) console.log(`  ○ grey   ${mod}  — authorized, untouched`);
    for (const mod of report.states.outOfScope) {
      const files = report.touches.find((t) => t.module === mod)?.files ?? [];
      console.log(`  ● red    ${mod}  — modified OUTSIDE the scope  (${files.join(', ')})`);
    }
    for (const file of report.unclaimed) {
      console.log(`  ● red    ${file}  — changed under the govern root, no module claims it`);
    }
    const inPlay =
      report.states.inScope.length +
      report.states.untouched.length +
      report.states.outOfScope.length +
      report.unclaimed.length;
    if (inPlay === 0) {
      console.log('  (no components in scope or touched)');
    } else {
      console.log(
        `  Drew ${relative(process.cwd(), join(archDir, 'boundry.review.likec4'))} — open the diagram in \`likec4 serve\` to traverse it.`,
      );
    }
    if (!inScope(report)) process.exitCode = 1;
    return;
  }

  if (command === 'seal') {
    // Strip the ephemeral changeset pre-merge, so only the permanent lock reaches
    // main. Idempotent — sealing when there is none is a no-op success. A CI check
    // 'no changeset on main' makes this a required step.
    if (existsSync(changesetFile)) {
      rmSync(changesetFile);
      console.log('Boundry: ✓ sealed — removed', relative(process.cwd(), changesetFile));
    } else {
      console.log('Boundry: ✓ nothing to seal — no change scope is open');
    }
    return;
  }

  console.error(USAGE);
  process.exitCode = 2;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
