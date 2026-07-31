/**
 * The change-scope guardrail's model. Where {@link ./boundary-model} governs a
 * project's *standing* structure (which modules may import which), a changeset
 * governs a single task's *blast radius*: the modules a coding agent is
 * pre-authorized to modify at all. It is asserted by a plan-agent (`#touch`),
 * sealed by a human at `approve`, and enforced deterministically while the agent
 * works. Unlike the lock, a changeset is per-task and ephemeral — sealed for the
 * task and deleted at merge.
 */

import type { BoundaryModel, Module } from './boundary-model.js';

/** A sealed change-scope envelope: the modules a task is authorized to touch. */
export interface Changeset {
  /**
   * Module ids the task may modify — the sanctioned touch set, taken from the
   * plan-agent's `#touch` tags. Actual changes outside this set are violations.
   */
  touched: string[];
  /**
   * The git ref the envelope was cut from (a commit the coding agent started
   * from). `check` diffs the working tree against it to learn what was actually
   * touched. Kept in the changeset so `check`/`review` need no `--base` in the
   * common case.
   */
  base: string;
}

/**
 * Write a changeset as a canonical string — the `boundry.changeset` file.
 * Deterministic: the touch set is sorted, so the same envelope serializes
 * byte-for-byte the same, exactly as the lock does.
 */
export function serializeChangeset(changeset: Changeset): string {
  const canonical = {
    touched: [...changeset.touched].sort(),
    base: changeset.base,
  };
  return `${JSON.stringify(canonical, null, 2)}\n`;
}

/** Read a `boundry.changeset` back into a changeset. Inverse of {@link serializeChangeset}. */
export function parseChangeset(text: string): Changeset {
  const raw = JSON.parse(text);
  return { touched: raw.touched ?? [], base: raw.base ?? 'HEAD' };
}

/** The path a module owns, without a trailing slash. */
function modulePath(m: Module): string {
  return m.path.replace(/\/+$/, '');
}

/** True if `file` belongs to module `m` — a folder owns its subtree, a file owns itself. */
function owns(m: Module, file: string): boolean {
  const p = modulePath(m);
  return m.kind === 'file' ? file === p : file.startsWith(`${p}/`);
}

/**
 * The module that owns a source file, or undefined for unmapped code. The
 * most-specific owner wins: a file under both `src/core` and `src/core/model`
 * belongs to `model`, so attribution matches how the import enforcer scopes a
 * nested module — a parent never claims a child's files.
 */
export function moduleOwning(modules: Module[], file: string): Module | undefined {
  let best: Module | undefined;
  for (const m of modules) {
    if (!owns(m, file)) continue;
    if (!best || modulePath(m).length > modulePath(best).length) best = m;
  }
  return best;
}

/** The files touching one module, grouped for reporting. */
export interface ModuleTouch {
  module: string;
  files: string[];
}

/** How a set of changed files maps onto the architecture. */
export interface Attribution {
  /** Changed files grouped by the module that owns them, module id sorted. */
  touches: ModuleTouch[];
  /** Changed files owned by no module — ignored by the touch gate by default. */
  unmapped: string[];
}

/**
 * Attribute changed files to the modules that own them. Unmapped files (owned by
 * no module) are separated out, not dropped, so a caller can surface them under a
 * govern-root policy. Pure: git supplies the file list, this does the mapping.
 */
export function attributeTouches(modules: Module[], files: string[]): Attribution {
  const byModule = new Map<string, string[]>();
  const unmapped: string[] = [];
  for (const file of files) {
    const owner = moduleOwning(modules, file);
    if (!owner) {
      unmapped.push(file);
      continue;
    }
    (byModule.get(owner.id) ?? byModule.set(owner.id, []).get(owner.id)!).push(file);
  }
  const touches = [...byModule.entries()]
    .map(([module, fs]) => ({ module, files: fs.sort() }))
    .sort((a, b) => a.module.localeCompare(b.module));
  return { touches, unmapped: unmapped.sort() };
}

/**
 * The four scope states of a task, comparing the sealed plan against what was
 * actually touched. Precedence-free set algebra — the caller decides severity
 * (out-of-scope blocks; untouched is fully approved, a neutral no-op).
 */
export interface ScopeStates {
  /** Planned and touched — did what it was authorized to (green). */
  inScope: string[];
  /** Touched but never authorized — scope creep, the only blocking state (red). */
  outOfScope: string[];
  /** Authorized but never touched — 100% approved, informational only (grey). */
  untouched: string[];
}

/**
 * Changed files a govern root turns into scope violations: code beneath a declared
 * `governRoot` that no module claims. Under a govern root the whole tree is meant to
 * be modelled, so modifying territory no module maps is out of bounds — exactly as
 * importing it is (this mirrors the import enforcer's unmapped-under-root rule). It
 * closes the additive-work hole: a new folder left un-modelled can't slip the gate.
 * Exempt importers are deliberately outside the architecture, so they are skipped.
 * Without a govern root, none — unmapped changes stay ignored, the permissive default.
 */
export function unclaimedTouches(model: BoundaryModel, unmapped: string[]): string[] {
  if (!model.governRoot) return [];
  const rootPrefix = `${model.governRoot.replace(/\/+$/, '')}/`;
  const isExempt = (file: string): boolean =>
    model.exemptImporters.some((pattern) => new RegExp(pattern).test(file));
  return unmapped.filter((file) => file.startsWith(rootPrefix) && !isExempt(file)).sort();
}

/** Compare the sealed touch set against the modules actually touched. */
export function scopeStates(planned: string[], actual: string[]): ScopeStates {
  const plan = new Set(planned);
  const touched = new Set(actual);
  return {
    inScope: [...touched].filter((m) => plan.has(m)).sort(),
    outOfScope: [...touched].filter((m) => !plan.has(m)).sort(),
    untouched: [...plan].filter((m) => !touched.has(m)).sort(),
  };
}
