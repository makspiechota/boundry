import type {
  VisualizerPort,
  EnforcerPort,
  EnforcerConfig,
  CheckResult,
  DiffView,
} from "../ports/ports.js";
import type { AllowedEdge, Module } from "../model/boundary-model.js";
import {
  newlyAddedModules,
  newlyAllowedEdges,
  newlyExemptedImporters,
  parseModel,
  removedEdges,
  removedModules,
  serializeModel,
} from "../model/boundary-model.js";

/** What the annotator turned into explicit proposals. */
export interface AnnotateResult {
  /** Additions marked `#proposed`. */
  edges: AllowedEdge[];
  modules: Module[];
  /** Removals re-materialised as `#proposal-delete`. */
  removedEdges: AllowedEdge[];
  removedModules: Module[];
}

/**
 * How the working diagram differs from the accepted `lock` — the parity gate. The
 * diagram may differ from the lock *only* through marked proposals; anything here
 * is un-annotated drift that would change enforcement without going through
 * review. Additions (grants) must be `#proposed`; removals must be
 * `#proposal-delete`. Parity holds when all four are empty.
 *
 * This lives with the pipeline rather than the ports: no driven port deals in it.
 */
export interface VerifyResult {
  /** Dependencies added without a `#proposed` marker (a self-grant). */
  edges: AllowedEdge[];
  /** Importer exemptions added, lifting files out of every rule. */
  exemptions: string[];
  /** Edges deleted without a `#proposal-delete` marker (a silent removal). */
  removedEdges: AllowedEdge[];
  /** Modules deleted without a `#proposal-delete` marker — drops enforcement. */
  removedModules: Module[];
}

/** True when the diagram is in parity with the lock — no un-annotated drift. */
export function inParity(result: VerifyResult): boolean {
  return (
    result.edges.length === 0 &&
    result.exemptions.length === 0 &&
    result.removedEdges.length === 0 &&
    result.removedModules.length === 0
  );
}

/**
 * The SDK's public surface. Orchestrates the two driven ports and stays blind
 * to any concrete diagram source or linter — swap adapters, this is untouched.
 */
export class Pipeline {
  constructor(
    private readonly visualizer: VisualizerPort,
    private readonly enforcer: EnforcerPort
  ) {}

  /**
   * Render the enforced contract — the accepted `lock` — into the linter config,
   * so the emitted config matches exactly what `check` enforces. The lock is a
   * serialized boundary model, engine-independent: no diagram is read here.
   */
  async generate(lock: string): Promise<EnforcerConfig> {
    return this.enforcer.render(parseModel(lock));
  }

  /**
   * Run the linter over `sources` against the enforced contract — the accepted
   * `lock`, not the working diagram. Enforcement is engine-independent (no diagram
   * needed) and changes only when `approve` folds the diagram into the lock, so
   * drawing or deleting in the diagram never moves enforcement on its own. The
   * caller runs the parity gate (`verify`) first to reject un-annotated drift.
   */
  async check(lock: string, sources: string[]): Promise<CheckResult> {
    return this.enforcer.check(parseModel(lock), sources);
  }

  /**
   * The parity gate: how the working diagram differs from the accepted `lock`.
   * The diagram may differ only through marked proposals — a `#proposed` edge is
   * excluded from the allow-list, a `#proposal-delete` element stays present until
   * approved — so anything reported here is un-annotated drift: a self-granted
   * addition (bare edge / exemption) or a silent removal (an edge or box deleted
   * without `#proposal-delete`). `check` runs this before enforcing, so the
   * diagram can never silently disagree with what the lock enforces.
   *
   * The baseline is the lock — the accepted state `approve` records — not a git
   * ref: the lock exists precisely to decouple "accepted" from "committed", so
   * verify reads from it, exactly as `annotate` does.
   */
  async verify(lock: string): Promise<VerifyResult> {
    const base = parseModel(lock);
    const head = await this.visualizer.read();
    return {
      edges: newlyAllowedEdges(base, head),
      exemptions: newlyExemptedImporters(base, head),
      removedEdges: removedEdges(base, head),
      removedModules: removedModules(base, head),
    };
  }

  /**
   * Enact the diagram's pending proposals (strip `#proposed`, remove
   * `#proposal-delete`), then return the resulting accepted model as a lock
   * string. The caller persists it: that lock — written by approve, not inferred
   * from git — is the baseline change detection compares against.
   */
  async approve(): Promise<string> {
    await this.visualizer.approve();
    const accepted = await this.visualizer.read();
    return serializeModel(accepted);
  }

  /**
   * Compare the diagram against a previously accepted lock and rewrite every
   * undeclared *change* into an explicit proposal in the source — symmetrically:
   *   - an addition (a bare new edge / box) becomes `#proposed`;
   *   - a removal (an edge or box in the lock but deleted from the diagram) is
   *     re-materialised, tagged `#proposal-delete`, so the deletion becomes a
   *     reviewable red proposal rather than silent drift.
   * Then it paints intrinsic styling on every marker so the proposal is
   * highlighted on every LikeC4 surface. Turns drift in either direction into a
   * reviewable, colourable proposal — the input to `diff` and `approve`.
   */
  async annotate(lock: string): Promise<AnnotateResult> {
    const accepted = parseModel(lock);
    const head = await this.visualizer.read();
    const edges = newlyAllowedEdges(accepted, head);
    const modules = newlyAddedModules(accepted, head);
    const removedEs = removedEdges(accepted, head);
    const removedMs = removedModules(accepted, head);
    await this.visualizer.propose(edges, modules.map((m) => m.id));
    await this.visualizer.proposeDeletions(removedMs, removedEs);
    await this.visualizer.styleMarkers();
    return { edges, modules, removedEdges: removedEs, removedModules: removedMs };
  }

  /**
   * (Re)generate the review views for the diagram's pending changes. By default a
   * single `boundry_diff` landing view draws every `#proposed` / `#proposal-delete`
   * change at once; with `perLayer`, one focused view per layer that draws a change.
   * Reads the diagram's own markers, so it composes with `annotate` (annotate marks
   * drift, this frames it).
   */
  async diffViews(perLayer = false): Promise<DiffView[]> {
    return this.visualizer.emitDiffViews(perLayer);
  }
}
