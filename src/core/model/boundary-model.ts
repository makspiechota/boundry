/**
 * The single, source-agnostic representation everything in Boundry compiles
 * from. A visualizer adapter produces it; an enforcer adapter renders it.
 */

/** A unit of architecture that maps to a folder or a single file of source. */
export interface Module {
  /** Stable id, taken from the diagram element. */
  id: string;
  /** Human-readable name for messages. */
  title: string;
  /**
   * Source path the module owns — a folder prefix (e.g. "src/core") or a single
   * file (e.g. "src/ports/contract.ts"), per `kind`.
   */
  path: string;
  /**
   * Whether `path` is a folder (owns everything under it) or a single file
   * (owns exactly that file). A file leaf lets a guarded contract or port sit
   * beside its sibling sub-folders in a nested diagram, so its edges stay
   * sibling-to-sibling — which is what keeps a deep C4 tree legal in LikeC4
   * (ancestor↔descendant relationships are rejected) *and* enforceable.
   */
  kind: 'folder' | 'file';
}

/** A permitted dependency: modules in `from` may import modules in `to`. */
export interface AllowedEdge {
  from: string;
  to: string;
}

export interface BoundaryModel {
  modules: Module[];
  allowed: AllowedEdge[];
  /**
   * Ids of wildcard elements — diagram boxes tagged `#anything`. They map to no
   * folder and are not modules; they stand for "the rest of the code". A module
   * with an allowed edge to one is exempt from every boundary rule.
   *
   * This is the explicit way to say "deliberately unconstrained", for the
   * composition root that must wire everything together. It is a drawn,
   * reviewable grant — unlike opting out by staying unmapped, where the mere
   * ABSENCE of a box would hand out the same power silently.
   */
  wildcards: string[];
  /**
   * Regex patterns for files that are analysed but never held to a boundary as
   * an *importer*. Matched files are dropped from every rule's `from` side, so
   * they may import anything; they are still governed as import *targets*.
   *
   * For test files and ambient `.d.ts` declarations: an integration test wiring
   * real adapters across layers is doing its job, not breaking the
   * architecture. From-side only — production importing a test helper stays as
   * forbidden as it ever was.
   */
  exemptImporters: string[];
  /**
   * Optional code root declared fully governed. Every folder under it is
   * expected to be modelled, so importing territory no module claims is
   * forbidden rather than free. Omitted (the default) = unmapped folders are
   * ignored, which keeps a communication diagram usable as an enforcement one.
   */
  governRoot?: string;
  /**
   * Ids of modules tagged `#touch` — a plan-agent's declared change scope for the
   * current task (see {@link ./changeset}). Transient and task-scoped: the
   * visualizer reads it, `approve` seals it into `boundry.changeset` and strips
   * the tags, and it is deliberately NOT part of the serialized lock (the lock is
   * the standing architecture, not one task's blast radius).
   */
  touched: string[];
}

/**
 * Modules holding an approved edge to a wildcard element, i.e. free to import
 * anything. A `#proposed` edge to a wildcard is excluded from `allowed` like any
 * other proposal, so the exemption only takes effect once a human approves it.
 */
export function unconstrainedModules(model: BoundaryModel): Set<string> {
  const wildcards = new Set(model.wildcards);
  return new Set(
    model.allowed.filter((edge) => wildcards.has(edge.to)).map((edge) => edge.from),
  );
}

/**
 * Exemption patterns present at `head` but not at `base`.
 *
 * An exemption is a grant — it lifts whole files out of every rule — so a new
 * one has to face the same gate as a new edge. Without this, an agent blocked by
 * a boundary could add `exemptImporters '/src/'` and walk straight through.
 */
export function newlyExemptedImporters(
  base: BoundaryModel,
  head: BoundaryModel,
): string[] {
  const exemptAtBase = new Set(base.exemptImporters);
  return head.exemptImporters.filter((pattern) => !exemptAtBase.has(pattern));
}

const edgeKey = (edge: AllowedEdge): string => `${edge.from} -> ${edge.to}`;

/**
 * Edges allowed at `head` that were not allowed at `base`.
 *
 * A `#proposed` edge is deliberately excluded from a model's allow-list, so a
 * proposal never appears here. That makes this delta exactly the set of
 * dependencies granted WITHOUT going through a proposal — i.e. self-approvals.
 */
export function newlyAllowedEdges(
  base: BoundaryModel,
  head: BoundaryModel,
): AllowedEdge[] {
  const allowedAtBase = new Set(base.allowed.map(edgeKey));
  return head.allowed.filter((edge) => !allowedAtBase.has(edgeKey(edge)));
}

/**
 * Modules present at `head` but not at `base`, keyed by id. A `#proposed` element
 * stays a module (the marker is visual-only), so this reports both bare-added and
 * already-proposed new boxes — the annotator makes marking idempotent.
 */
export function newlyAddedModules(base: BoundaryModel, head: BoundaryModel): Module[] {
  const atBase = new Set(base.modules.map((m) => m.id));
  return head.modules.filter((m) => !atBase.has(m.id));
}

/**
 * Edges allowed at `base` but no longer at `head` — a dependency that was
 * *removed*. A `#proposal-delete` edge stays in the model's allow-list (a pending
 * deletion changes nothing until approved), so it is still present at `head` and
 * never appears here. This delta is therefore exactly the set of edges deleted
 * *without* going through a `#proposal-delete` proposal — silent removals, the
 * mirror of {@link newlyAllowedEdges}.
 */
export function removedEdges(base: BoundaryModel, head: BoundaryModel): AllowedEdge[] {
  const allowedAtHead = new Set(head.allowed.map(edgeKey));
  return base.allowed.filter((edge) => !allowedAtHead.has(edgeKey(edge)));
}

/**
 * Modules present at `base` but no longer at `head` — a box that was *removed*. A
 * `#proposal-delete` box stays a module until approved, so it is still present at
 * `head`; only a box deleted outright appears here. The mirror of
 * {@link newlyAddedModules}, and — unlike a new box, which grants nothing — a
 * removed box drops enforcement of its folder, so it must go through a proposal.
 */
export function removedModules(base: BoundaryModel, head: BoundaryModel): Module[] {
  const atHead = new Set(head.modules.map((m) => m.id));
  return base.modules.filter((m) => !atHead.has(m.id));
}

/**
 * The accepted state, written as a canonical string — the lock. `approve` records
 * it so change detection has a baseline it OWNS, rather than trusting whatever git
 * happens to hold. Deterministic: fields and lists are sorted, so the same model
 * always serializes byte-for-byte the same.
 */
export function serializeModel(model: BoundaryModel): string {
  const canonical = {
    modules: [...model.modules]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((m) => ({ id: m.id, title: m.title, path: m.path, kind: m.kind })),
    allowed: [...model.allowed]
      .sort((a, b) => edgeKey(a).localeCompare(edgeKey(b)))
      .map((e) => ({ from: e.from, to: e.to })),
    wildcards: [...model.wildcards].sort(),
    exemptImporters: [...model.exemptImporters].sort(),
    ...(model.governRoot ? { governRoot: model.governRoot } : {}),
  };
  return `${JSON.stringify(canonical, null, 2)}\n`;
}

/** Read a lock back into a model. Inverse of {@link serializeModel}. */
export function parseModel(text: string): BoundaryModel {
  const raw = JSON.parse(text);
  return {
    modules: raw.modules ?? [],
    allowed: raw.allowed ?? [],
    wildcards: raw.wildcards ?? [],
    exemptImporters: raw.exemptImporters ?? [],
    governRoot: raw.governRoot,
    // The lock never records a task's touch set — a parsed lock has none.
    touched: [],
  };
}
