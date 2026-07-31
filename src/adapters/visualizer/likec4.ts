import { LikeC4 } from 'likec4';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { VisualizerPort, DiffView } from '../../core/ports/ports.js';
import type { BoundaryModel, Module, AllowedEdge } from '../../core/model/boundary-model.js';
import type { ScopeStates } from '../../core/model/changeset.js';

interface TextRange {
  start: number;
  end: number;
}

/** The generated, derived file holding Boundry's per-layer diff views. */
const DIFF_FILE = 'boundry.diff.likec4';

/** The generated, derived file holding Boundry's change-scope review view. */
const REVIEW_FILE = 'boundry.review.likec4';

/** The generated, derived file holding the declared change-scope view (pre-approve). */
const SCOPE_FILE = 'boundry.scope.likec4';

/**
 * Every view file Boundry generates itself. These are derived artifacts — never
 * approved (splicing their tag-referencing rules would corrupt them), always
 * regenerated, and cleared by `approve`. Excluded from every source-walking pass.
 */
const DERIVED_FILES = [DIFF_FILE, REVIEW_FILE, SCOPE_FILE];
const isDerived = (filePath: string): boolean => DERIVED_FILES.some((f) => filePath.endsWith(f));

/** The intrinsic colour each scope state paints in the review view. */
const STATE_COLOR = { inScope: 'green', untouched: 'muted', outOfScope: 'red' } as const;

/** A model-root scope (undefined) or the fqn of the element a view is scoped to. */
type Scope = string | undefined;

/** The generated view id for a scope — `boundry_diff_root` or `boundry_diff_<fqn>`. */
function scopeViewId(scope: Scope): string {
  return scope ? `boundry_diff_${scope.replace(/\./g, '_')}` : 'boundry_diff_root';
}

/**
 * The tightest layer that draws an edge between two elements: the deepest
 * element that contains both, i.e. the common prefix of their fqns (undefined =
 * the model root). An edge nested inside a box shows there, not at a wider scope
 * where the box has collapsed — which is exactly why each layer needs its own view.
 */
function commonScope(from: string, to: string): Scope {
  const a = from.split('.');
  const b = to.split('.');
  const shared: string[] = [];
  for (let i = 0; i < Math.min(a.length, b.length) && a[i] === b[i]; i++) {
    shared.push(a[i]);
  }
  return shared.length ? shared.join('.') : undefined;
}

/** The layer that draws a box: its parent element (undefined = the model root). */
function parentScope(fqn: string): Scope {
  const parts = fqn.split('.');
  parts.pop();
  return parts.length ? parts.join('.') : undefined;
}

/**
 * Every layer that actually *draws* the edge `from -> to`, so a reviewer can open
 * the change at whatever altitude matters — the whole system, a specific
 * container, or the endpoint's immediate parent — not only the auto-picked common
 * ancestor (issue #7). The set is derived from how LikeC4's `include *` renders a
 * scoped view, verified against 1.58:
 *
 *   - The tightest common ancestor draws it nested (both endpoints inside).
 *   - Every proper ancestor of an endpoint *below* that common ancestor draws it
 *     too: that side's subtree is expanded and the far endpoint is pulled in as a
 *     boundary node (e.g. `of s1` → `s1.c1 -> s2`).
 *   - Ancestors *above* the common ancestor are deliberately excluded: both
 *     endpoints collapse into the same child there, so the edge becomes a
 *     self-loop and LikeC4 draws nothing. The common ancestor is the widest layer
 *     that still draws it.
 *
 * So the scopes are the common ancestor plus each endpoint's ancestor chain from
 * just below it down to the endpoint's parent — never the endpoints themselves
 * (a view scoped *to* a leaf endpoint has an empty subtree).
 */
function edgeScopes(from: string, to: string): Scope[] {
  const common = commonScope(from, to);
  const depthOf = (scope: Scope): number => (scope ? scope.split('.').length : 0);
  const commonDepth = depthOf(common);

  const byId = new Map<string, Scope>();
  const add = (scope: Scope): void => {
    byId.set(scopeViewId(scope), scope);
  };
  add(common);
  for (const endpoint of [from, to]) {
    const parts = endpoint.split('.');
    // Proper ancestors of the endpoint strictly below the common ancestor: prefix
    // lengths (commonDepth + 1) .. (parts.length - 1). The last is the endpoint's
    // parent; the endpoint itself (full length) is never a scope.
    for (let len = commonDepth + 1; len <= parts.length - 1; len++) {
      add(parts.slice(0, len).join('.'));
    }
  }
  return [...byId.values()];
}

/**
 * Deterministic highlight rules for the marker tags actually in use. Referencing
 * an undeclared tag is a hard LikeC4 error, and a tag can only be *used* if it is
 * declared — so emitting rules only for seen tags is always safe.
 *
 * Boxes use a style-only `style element.tag` rule: a tagged box is coloured where
 * it already sits and never force-included into a wider view (which would drag a
 * nested proposal out of its collapsed parent, defeating the per-layer framing).
 * Edges use `include … where … with`, coloured and made *solid* so they stand out
 * against LikeC4's dashed default. Amber = addition, red = removal. Verified
 * against LikeC4 1.58.
 */
function highlightLines(usedTags: Set<string>): string[] {
  const lines: string[] = [];
  if (usedTags.has('proposed')) {
    lines.push('    style element.tag = #proposed { color amber }');
  }
  if (usedTags.has('proposal-delete')) {
    lines.push('    style element.tag = #proposal-delete { color red }');
  }
  if (usedTags.has('proposed')) {
    lines.push('    include * -> * where tag is #proposed with { color amber; line solid }');
  }
  if (usedTags.has('proposal-delete')) {
    lines.push('    include * -> * where tag is #proposal-delete with { color red; line solid }');
  }
  return lines;
}

/** One `view … { include * }` block, scoped with `of <element>` unless it is root. */
function renderDiffView(scope: Scope, highlight: string[]): string {
  const opener = scope
    ? `  view ${scopeViewId(scope)} of ${scope} {`
    : `  view ${scopeViewId(scope)} {`;
  const lines = [`    title 'Boundry diff · ${scope ?? 'root'}'`, '    include *', ...highlight];
  return `${opener}\n${lines.join('\n')}\n  }`;
}

/** A marked edge or box lifted from the diagram, tagged with its marker token. */
interface MarkedEdge {
  from: string;
  to: string;
  marker: string;
}
interface MarkedBox {
  fqn: string;
  marker: string;
}

/** Every proper ancestor of an element, shallowest first — its parent chain up to (not including) the root. */
function ancestorFqns(fqn: string): string[] {
  const parts = fqn.split('.');
  const out: string[] = [];
  for (let len = 1; len <= parts.length - 1; len++) out.push(parts.slice(0, len).join('.'));
  return out;
}

/**
 * The single `boundry_diff` view: one landing that draws *every* pending change at
 * once, with uniform highlighting and no empty views. It sidesteps the per-layer
 * shape's two failure modes (issue #8):
 *
 *   - **No collapse.** `include * -> * where tag is #proposed` (with NO bare
 *     `include *`) pulls in exactly the proposed edges and the leaf modules they
 *     touch — so a deeply-nested proposed leaf renders as its own amber node
 *     instead of collapsing into a grey ancestor, as it does under `include *`.
 *   - **Standalone boxes.** A `#proposed` box with no edge is included by fqn, so
 *     a proposed-but-unwired module still shows (and is coloured by the style rule).
 *
 * Every endpoint's and box's full ancestor chain is included too, so each change
 * nests under its layer/system for context (verified against LikeC4 1.58). Rules
 * are emitted only for marker tags actually in use — referencing an undeclared tag
 * is a hard LikeC4 error.
 */
function renderSingleView(edges: MarkedEdge[], boxes: MarkedBox[], usedTags: Set<string>): string {
  const lines: string[] = [`    title 'Boundry diff — proposed changes'`];

  // Edge includes: one per marker that appears on an edge. These pull the proposed
  // edges and their endpoint leaves in at leaf level, uncollapsed.
  if (edges.some((e) => e.marker === '#proposed')) {
    lines.push('    include * -> * where tag is #proposed with { color amber; line solid }');
  }
  if (edges.some((e) => e.marker === '#proposal-delete')) {
    lines.push('    include * -> * where tag is #proposal-delete with { color red; line solid }');
  }

  // Element includes: the proposed/proposal-delete boxes themselves (so a standalone
  // one shows), plus the full ancestor chain of every endpoint and box (so each
  // change nests under its containers). Deterministic: sorted, de-duplicated.
  const includeFqns = new Set<string>();
  for (const box of boxes) includeFqns.add(box.fqn);
  const anchors = [...edges.flatMap((e) => [e.from, e.to]), ...boxes.map((b) => b.fqn)];
  for (const fqn of anchors) for (const ancestor of ancestorFqns(fqn)) includeFqns.add(ancestor);
  if (includeFqns.size) {
    lines.push(`    include ${[...includeFqns].sort().join(', ')}`);
  }

  // Style rules colour the tagged boxes (edges are coloured by their include above).
  if (usedTags.has('proposed')) lines.push('    style element.tag = #proposed { color amber }');
  if (usedTags.has('proposal-delete')) lines.push('    style element.tag = #proposal-delete { color red }');

  return `  view boundry_diff {\n${lines.join('\n')}\n  }`;
}

/**
 * An exemption pattern has to be a usable regex before it reaches the linter. A
 * broken or empty one would otherwise be a silent hole: it exempts files from
 * every rule, so failing to compile it must be loud, never shrugged off.
 *
 * Note LikeC4 string literals process escapes, so `'\.d\.ts$'` arrives here as
 * `.d.ts$` — a regex where `.` is a wildcard. Patterns must be written
 * `'\\.d\\.ts$'` in the diagram. That silent widening is why an exemption that
 * matches nothing is reported at check time.
 */
function assertUsableRegex(pattern: string, elementId: string): string {
  if (pattern.trim() === '') {
    throw new Error(
      `element '${elementId}' declares an empty exemption pattern, which would exempt every file`,
    );
  }
  try {
    new RegExp(pattern);
  } catch (cause) {
    throw new Error(
      `element '${elementId}' declares an exemption pattern that is not a valid regex: ` +
        `'${pattern}' (${(cause as Error).message}). Remember LikeC4 eats backslashes — ` +
        'write \\\\. to mean a literal dot.',
    );
  }
  return pattern;
}

/**
 * Walk the AST through CONTAINMENT only — descending into a property solely when
 * the child names this node as its `$container`. That skips cross-references (a
 * relation's endpoint links to the element it names), so a node is never reached
 * through another's reference to it, and traversal never leaves this document.
 */
function walkContained(root: any, visit: (node: any) => void): void {
  const go = (node: any): void => {
    if (!node || typeof node !== 'object') return;
    visit(node);
    for (const key of Object.keys(node)) {
      if (key.startsWith('$')) continue;
      const child = node[key];
      for (const kid of Array.isArray(child) ? child : [child]) {
        if (kid && typeof kid === 'object' && kid.$container === node) go(kid);
      }
    }
  };
  go(root);
}

/**
 * The fully-qualified id of an element AST node — its own name and every
 * enclosing element's, joined by '.'. Matches the id the computed model assigns,
 * for nested elements as well as flat ones.
 */
function fqnOf(astElement: any): string | undefined {
  if (!astElement) return undefined;
  const parts: string[] = [];
  for (let n = astElement; n; n = n.$container) {
    if (n.$type === 'Element' && n.name) parts.unshift(n.name);
  }
  return parts.length ? parts.join('.') : undefined;
}

/** The element an `a -> b` endpoint (FqnRef) resolves to, or undefined. */
function endpointElement(fqnRef: any): any {
  return fqnRef?.value?.ref;
}

/** The literal source text of a TagRef node, or undefined if it is not one. */
function tagRefText(node: any, text: string): string | undefined {
  if (node.$type !== 'TagRef' || !node.$cstNode) return undefined;
  return text.slice(node.$cstNode.offset, node.$cstNode.end);
}

/**
 * The source to remove for a `#proposed` marker. A marker alone on its line takes
 * the whole line (so approving leaves no blank gap); an inline one takes just the
 * token and the space before it. The `tag proposed` declaration in the
 * specification is untouched — the vocabulary stays for the next proposal.
 */
function proposedRemovalRange(tag: any, text: string): TextRange {
  const { offset, end } = tag.$cstNode;
  const lineStart = text.lastIndexOf('\n', offset - 1) + 1;
  const lineEnd = text.indexOf('\n', end);
  const beforeOnLine = text.slice(lineStart, offset);
  const afterOnLine = text.slice(end, lineEnd === -1 ? text.length : lineEnd);

  if (beforeOnLine.trim() === '' && afterOnLine.trim() === '') {
    return { start: lineStart, end: lineEnd === -1 ? end : lineEnd + 1 };
  }

  let start = offset;
  while (start > lineStart && (text[start - 1] === ' ' || text[start - 1] === '\t')) start--;
  return { start, end };
}

/**
 * The nearest relationship or element the marker sits in, found via the AST
 * `$container` chain — the true syntactic parent. A plain object-graph walk would
 * follow the cross-reference from a relation's endpoint into the element it names
 * and mis-attribute an element's marker to a relation; `$container` never does.
 */
function enclosingStatement(tagRef: any): any {
  for (let n = tagRef.$container; n; n = n.$container) {
    if (n.$type === 'Relation' || n.$type === 'Element') return n;
  }
  return undefined;
}

/**
 * The whole-statement range for a `#proposal-delete` marker: the entire relation
 * or element block, from the start of its first line through its trailing
 * newline, so approving the deletion removes the edge/box and leaves no gap.
 */
function statementRemovalRange(statement: any, text: string): TextRange {
  const { offset, end } = statement.$cstNode;
  const lineStart = text.lastIndexOf('\n', offset - 1) + 1;
  const nl = text.indexOf('\n', end);
  return { start: lineStart, end: nl === -1 ? text.length : nl + 1 };
}

/**
 * The intrinsic colour each marker paints: amber for a proposed addition, red for
 * a proposed removal, green for a `#touch` change-scope declaration. `#touch` is
 * enacted like `#proposed` (stripped on approve — its scope is sealed into the
 * changeset), so it shares the addition-style handling; only the colour differs.
 */
const MARKER_COLOR: Record<string, string> = {
  '#proposed': 'amber',
  '#proposal-delete': 'red',
  '#touch': 'green',
};

/** Markers enacted by stripping the token and keeping the statement (vs. removing it). */
const STRIP_MARKERS = new Set(['#proposed', '#touch']);

/** The canonical intrinsic style annotate injects for a colour. */
function canonicalStyle(color: string): string {
  return `style { color ${color} }`;
}

/** The direct `*Body` child (ElementBody / RelationBody) of a statement, if any. */
function statementBody(stmt: any): any {
  for (const key of Object.keys(stmt)) {
    if (key.startsWith('$')) continue;
    const child = stmt[key];
    for (const kid of Array.isArray(child) ? child : [child]) {
      if (
        kid && typeof kid === 'object' && kid.$container === stmt &&
        typeof kid.$type === 'string' && kid.$type.endsWith('Body')
      ) {
        return kid;
      }
    }
  }
  return undefined;
}

/** The direct `*StyleProperty` children of a body. */
function styleProperties(body: any): any[] {
  const out: any[] = [];
  for (const key of Object.keys(body)) {
    if (key.startsWith('$')) continue;
    const child = body[key];
    for (const kid of Array.isArray(child) ? child : [child]) {
      if (
        kid && typeof kid === 'object' && kid.$container === body &&
        typeof kid.$type === 'string' && kid.$type.endsWith('StyleProperty')
      ) {
        out.push(kid);
      }
    }
  }
  return out;
}

/**
 * The style node in `body` whose source is EXACTLY the canonical `style { color
 * <c> }` annotate writes — matched by whitespace-normalised text, so a richer
 * user-authored style (`style { color amber; icon none }`) is never mistaken for
 * ours and never stripped.
 */
function canonicalStyleNode(body: any, color: string, text: string): any {
  const want = canonicalStyle(color);
  return styleProperties(body).find(
    (s) =>
      s.$cstNode &&
      text.slice(s.$cstNode.offset, s.$cstNode.end).replace(/\s+/g, ' ').trim() === want,
  );
}

/** True when `node` is the body's only property — nothing else would survive removing it. */
function bodyHasOnly(body: any, node: any): boolean {
  for (const key of Object.keys(body)) {
    if (key.startsWith('$')) continue;
    const child = body[key];
    for (const kid of Array.isArray(child) ? child : [child]) {
      if (kid && typeof kid === 'object' && kid.$container === body && kid !== node) return false;
    }
  }
  return true;
}

/** A node's whole line, trailing newline included — for stripping a box's style line. */
function lineRemovalRange(node: any, text: string): TextRange {
  const { offset, end } = node.$cstNode;
  const lineStart = text.lastIndexOf('\n', offset - 1) + 1;
  const nl = text.indexOf('\n', end);
  return { start: lineStart, end: nl === -1 ? text.length : nl + 1 };
}

/** A relation body in full, plus the whitespace before its `{` — turns `a -> b { … }` back into `a -> b`. */
function bodyRemovalRange(body: any, text: string): TextRange {
  let start = body.$cstNode.offset;
  while (start > 0 && (text[start - 1] === ' ' || text[start - 1] === '\t')) start--;
  return { start, end: body.$cstNode.end };
}

/**
 * Every source range to splice out to approve a diagram. A `#proposed` marker
 * strips to its token (the edge/box stays and becomes permanent) AND takes with
 * it any intrinsic `style { color amber }` annotate painted on — for a box, that
 * style's line; for an edge, its whole (now-empty) body, so the edge goes back to
 * bare. A `#proposal-delete` marker takes its whole enclosing statement (the
 * edge/box, and any style on it, are removed outright). Ranges are collected via
 * a containment-only walk — descending solely into true children
 * (`child.$container === node`), never cross-references — so one marker is never
 * counted through another element's reference to it, and no range ever escapes
 * into a different document's text.
 */
function collectApprovalRanges(root: any, text: string): TextRange[] {
  const ranges: TextRange[] = [];
  walkContained(root, (node) => {
    const marker = tagRefText(node, text);
    if (marker && STRIP_MARKERS.has(marker)) {
      ranges.push(proposedRemovalRange(node, text));
      // Strip the intrinsic style annotate paints, so an approved box does not
      // stay coloured forever and an approved edge goes back to bare. `#touch`
      // shares this path — its scope is sealed into the changeset, then cleared.
      const statement = enclosingStatement(node);
      const body = statement && statementBody(statement);
      const style = body && canonicalStyleNode(body, MARKER_COLOR[marker], text);
      if (style) {
        if (statement.$type === 'Relation' && bodyHasOnly(body, style)) {
          ranges.push(bodyRemovalRange(body, text));
        } else {
          ranges.push(lineRemovalRange(style, text));
        }
      }
    } else if (marker === '#proposal-delete') {
      const statement = enclosingStatement(node);
      if (statement?.$cstNode) ranges.push(statementRemovalRange(statement, text));
    }
  });
  // A whole-statement removal can contain a `#proposed` token range inside it
  // (a box being deleted that also carried a proposed edge). Drop any range that
  // another wholly contains, so back-to-front splicing never double-cuts.
  return ranges.filter(
    (r) => !ranges.some((o) => o !== r && o.start <= r.start && o.end >= r.end && o.end - o.start > r.end - r.start),
  );
}

/**
 * First visualizer adapter. Reads a LikeC4 workspace and lifts it into the
 * boundary model: any element carrying a `folder` metadata key becomes a
 * module, and any relationship between two such elements becomes an allowed
 * edge.
 */
export class LikeC4Visualizer implements VisualizerPort {
  constructor(private readonly workspaceDir: string) {}

  async read(): Promise<BoundaryModel> {
    const likec4 = await LikeC4.fromWorkspace(this.workspaceDir);
    const model = await likec4.computedModel();

    const modules: Module[] = [];
    const moduleIds = new Set<string>();
    const wildcardIds = new Set<string>();
    const exemptImporters = new Set<string>();
    const touchedIds = new Set<string>();
    let governRoot: string | undefined;
    for (const el of model.elements()) {
      // A `#touch` tag declares the element in this task's change scope — the
      // plan-agent's blast-radius assertion. Transient: `approve` seals it into
      // the changeset and strips the tag; it never enters the lock.
      if (el.tags.some((tag) => String(tag) === 'touch')) touchedIds.add(String(el.id));

      // Any element may exempt importers; the patterns union across the
      // diagram. LikeC4 forbids a repeated metadata key, so several patterns
      // means either a `|` alternation or one per element.
      const exemptMeta = el.getMetadata('exemptImporters');
      for (const raw of Array.isArray(exemptMeta) ? exemptMeta : exemptMeta ? [exemptMeta] : []) {
        exemptImporters.add(assertUsableRegex(raw, String(el.id)));
      }

      // Opt-in: any element may declare the code root as fully governed. It
      // needs no `folder` of its own — it is a declaration, not a module.
      const rootMeta = el.getMetadata('governRoot');
      const declaredRoot = Array.isArray(rootMeta) ? rootMeta[0] : rootMeta;
      if (declaredRoot && !governRoot) governRoot = declaredRoot;

      // A box tagged `#anything` is a wildcard, not a module: it maps to no
      // folder and stands for the rest of the code. An edge into it exempts the
      // source from every rule.
      if (el.tags.some((tag) => String(tag) === 'anything')) {
        wildcardIds.add(String(el.id));
        continue;
      }

      // An element maps to a folder (owns its subtree) or a single file (owns
      // exactly itself). A file leaf keeps a guarded contract sitting beside its
      // sibling sub-folders, so a deep nested diagram stays legal AND enforceable.
      const folderMeta = el.getMetadata('folder');
      const fileMeta = el.getMetadata('file');
      const folder = Array.isArray(folderMeta) ? folderMeta[0] : folderMeta;
      const file = Array.isArray(fileMeta) ? fileMeta[0] : fileMeta;
      if (folder && file) {
        throw new Error(
          `element '${String(el.id)}' declares both 'folder' and 'file' — a module maps to one path`,
        );
      }
      if (folder || file) {
        const id = String(el.id);
        modules.push({
          id,
          title: el.title,
          path: (folder ?? file)!,
          kind: folder ? 'folder' : 'file',
        });
        moduleIds.add(id);
      }
    }

    const allowed: AllowedEdge[] = [];
    for (const rel of model.relationships()) {
      // A `#proposed` edge is an intent, not yet approved — it is NOT enforced
      // as allowed until the marker is stripped (see `approve`).
      if (rel.tags.some((tag) => String(tag) === 'proposed')) continue;
      const from = String(rel.source.id);
      const to = String(rel.target.id);
      // An edge into a wildcard is kept like any other grant, so `verify` sees a
      // self-granted `#anything` exemption as the newly-allowed edge it is.
      const targetGoverned = moduleIds.has(to) || wildcardIds.has(to);
      if (from !== to && moduleIds.has(from) && targetGoverned) {
        allowed.push({ from, to });
      }
    }

    return {
      modules,
      allowed,
      governRoot,
      wildcards: [...wildcardIds],
      exemptImporters: [...exemptImporters],
      touched: [...touchedIds],
    };
  }

  /**
   * Deterministically enact a diagram's pending proposals. Source-preserving,
   * never an LLM edit — it walks the LikeC4 CST and splices ranges directly:
   *   - `#proposed` markers are stripped, promoting their intent edges to
   *     approved (the edge/box stays, permanently allowed);
   *   - `#proposal-delete` markers take their whole edge or box with them, so
   *     approving a proposed removal actually removes it.
   * All other formatting is left intact.
   *
   * The derived `boundry.diff.likec4` is skipped, not approved: it holds no real
   * markers, only view rules that *reference* the marker tags (`style element.tag
   * = #proposed`, `include … where tag is #proposed`). Splicing those `#proposed`
   * tokens out would corrupt the rules into invalid LikeC4. And it is stale the
   * moment the last proposal is enacted — it describes changes that are now
   * approved — so approve deletes it, leaving a workspace `likec4 validate` accepts.
   */
  async approve(): Promise<void> {
    const likec4: any = await LikeC4.fromWorkspace(this.workspaceDir);
    for (const doc of likec4.LangiumDocuments.all) {
      const filePath: string = doc.uri.fsPath;
      if (isDerived(filePath)) continue;
      const text: string = doc.textDocument?.getText?.() ?? readFileSync(filePath, 'utf8');
      const ranges = collectApprovalRanges(doc.parseResult?.value, text);
      if (ranges.length === 0) continue;

      let next = text;
      for (const { start, end } of ranges.sort((a, b) => b.start - a.start)) {
        next = next.slice(0, start) + next.slice(end);
      }
      writeFileSync(filePath, next);
    }

    // Enacting the last proposal makes the derived views stale — they frame
    // changes/scope that are now approved. Remove them so the post-approve
    // workspace validates and never renders an approved-away change.
    for (const derived of DERIVED_FILES) {
      const path = join(this.workspaceDir, derived);
      if (existsSync(path)) rmSync(path);
    }
  }

  /**
   * Deterministically mark the given edges and elements `#proposed`. The inverse
   * of `approve` for additions: an undeclared new edge (a self-grant) or box is
   * rewritten into an explicit, colourable proposal. It locates each target's
   * relation/element in the CST by its resolved ids and injects the marker,
   * skipping anything already marked, so it is idempotent.
   */
  async propose(edges: AllowedEdge[], moduleIds: string[]): Promise<void> {
    if (edges.length === 0 && moduleIds.length === 0) return;
    const wantEdge = new Set(edges.map((e) => `${e.from} -> ${e.to}`));
    const wantModule = new Set(moduleIds);

    const likec4: any = await LikeC4.fromWorkspace(this.workspaceDir);
    for (const doc of likec4.LangiumDocuments.all) {
      const filePath: string = doc.uri.fsPath;
      if (!filePath.endsWith('.likec4') || isDerived(filePath)) continue;
      const text: string = doc.textDocument?.getText?.() ?? readFileSync(filePath, 'utf8');

      const inserts: { at: number; text: string }[] = [];
      walkContained(doc.parseResult?.value, (node) => {
        if (node.$type === 'Relation' && node.$cstNode) {
          const from = fqnOf(endpointElement(node.source));
          const to = fqnOf(endpointElement(node.target));
          if (from && to && wantEdge.has(`${from} -> ${to}`)) {
            const { offset, end } = node.$cstNode;
            if (!text.slice(offset, end).includes('#proposed')) {
              inserts.push({ at: end, text: ' #proposed' });
            }
          }
        } else if (node.$type === 'Element' && node.$cstNode) {
          const id = fqnOf(node);
          const body = node.body;
          if (id && wantModule.has(id) && body?.$cstNode) {
            const braceStart = body.$cstNode.offset;
            const bodyText = text.slice(braceStart, body.$cstNode.end);
            if (!bodyText.includes('#proposed')) {
              // Insert as the body's first line, matching the indentation of the
              // line that already follows the opening brace.
              const afterBrace = text.indexOf('{', braceStart) + 1;
              const nextLine = text.indexOf('\n', afterBrace) + 1;
              const indent = (text.slice(nextLine).match(/^[ \t]*/) ?? [''])[0];
              inserts.push({ at: afterBrace, text: `\n${indent}#proposed` });
            }
          }
        }
      });
      if (inserts.length === 0) continue;

      let next = text;
      for (const { at, text: fragment } of inserts.sort((a, b) => b.at - a.at)) {
        next = next.slice(0, at) + fragment + next.slice(at);
      }
      writeFileSync(filePath, next);
    }
  }

  /**
   * Re-materialise deleted elements and edges into the source, tagged
   * `#proposal-delete`, so a removal is a reviewable red proposal rather than
   * silent drift. Modules are rebuilt with their folder/file mapping and nesting
   * (a deleted subtree is reconstructed as one nested block, inserted into the
   * surviving parent's body, or the model root for a top-level one); edges are
   * re-declared by fqn at the model root. Idempotent — anything already present in
   * the source (by fqn / by endpoints) is skipped. Never an LLM edit: it splices
   * text at CST anchors, and `styleMarkers`/`diff` then colour it red.
   */
  async proposeDeletions(modules: Module[], edges: AllowedEdge[]): Promise<void> {
    if (modules.length === 0 && edges.length === 0) return;
    const likec4: any = await LikeC4.fromWorkspace(this.workspaceDir);

    interface DocInfo {
      filePath: string;
      text: string;
      elementByFqn: Map<string, any>;
      modelBlock: any;
    }
    const docs: DocInfo[] = [];
    const existingFqns = new Set<string>();
    const existingEdges = new Set<string>();

    for (const doc of likec4.LangiumDocuments.all) {
      const filePath: string = doc.uri.fsPath;
      if (!filePath.endsWith('.likec4') || isDerived(filePath)) continue;
      const text: string = doc.textDocument?.getText?.() ?? readFileSync(filePath, 'utf8');
      const elementByFqn = new Map<string, any>();
      let modelBlock: any;
      walkContained(doc.parseResult?.value, (node) => {
        if (node.$type === 'Element') {
          const fqn = fqnOf(node);
          if (fqn) {
            elementByFqn.set(fqn, node);
            existingFqns.add(fqn);
          }
          if (node.$container?.$type === 'Model' && !modelBlock) modelBlock = node.$container;
        } else if (node.$type === 'Relation') {
          const from = fqnOf(endpointElement(node.source));
          const to = fqnOf(endpointElement(node.target));
          if (from && to) existingEdges.add(`${from} -> ${to}`);
        }
      });
      docs.push({ filePath, text, elementByFqn, modelBlock });
    }
    docs.sort((a, b) => a.filePath.localeCompare(b.filePath));
    const primary = docs.find((d) => d.modelBlock);

    // Idempotency: only re-add what is genuinely absent from the source.
    const addModules = modules.filter((m) => !existingFqns.has(m.id));
    const addEdges = edges.filter((e) => !existingEdges.has(`${e.from} -> ${e.to}`));
    if (addModules.length === 0 && addEdges.length === 0) return;

    const childrenOf = (fqn: string): Module[] =>
      addModules.filter((m) => parentScope(m.id) === fqn);
    const moduleBlock = (m: Module): string => {
      const indent = '  '.repeat(m.id.split('.').length);
      const name = m.id.split('.').pop();
      const mapping = m.kind === 'file' ? `file '${m.path}'` : `folder '${m.path}'`;
      const lines = [
        `${indent}module ${name} '${m.title}' {`,
        `${indent}  #proposal-delete`,
        `${indent}  metadata { ${mapping} }`,
        ...childrenOf(m.id).map(moduleBlock),
        `${indent}}`,
      ];
      return lines.join('\n');
    };

    // Accumulate insertions keyed by an anchor position, so several blocks that
    // land in the same body (or the model root) merge into one splice.
    const inserts: { filePath: string; at: number; text: string }[] = [];
    // The start of the line the block's `{ … }` closes on, so an inserted block
    // sits as whole lines and the closing brace keeps its own indentation.
    const atClosingLine = (text: string, cst: any): number => {
      const brace = text.lastIndexOf('}', cst.end - 1);
      return text.lastIndexOf('\n', brace) + 1;
    };

    // A module is a subtree ROOT when its parent is not itself being re-added — so
    // its parent survives, or it is top-level. Reconstruct each root's whole
    // subtree as one block (deepest-first recursion), then anchor it.
    for (const root of addModules.filter((m) => !addModules.some((p) => p.id === parentScope(m.id)))) {
      const parent = parentScope(root.id);
      const block = `${moduleBlock(root)}\n`;
      if (!parent) {
        if (primary) inserts.push({ filePath: primary.filePath, at: atClosingLine(primary.text, primary.modelBlock.$cstNode), text: block });
      } else {
        const owner = docs.find((d) => d.elementByFqn.has(parent));
        if (owner) inserts.push({ filePath: owner.filePath, at: atClosingLine(owner.text, owner.elementByFqn.get(parent).body.$cstNode), text: block });
      }
    }
    if (addEdges.length && primary) {
      const text = addEdges.map((e) => `  ${e.from} -> ${e.to} #proposal-delete\n`).join('');
      inserts.push({ filePath: primary.filePath, at: atClosingLine(primary.text, primary.modelBlock.$cstNode), text });
    }

    // Apply per file, back-to-front, so earlier offsets stay valid.
    const byFile = new Map<string, { at: number; text: string }[]>();
    for (const ins of inserts) {
      const list = byFile.get(ins.filePath) ?? [];
      list.push({ at: ins.at, text: ins.text });
      byFile.set(ins.filePath, list);
    }
    for (const [filePath, list] of byFile) {
      let next = docs.find((d) => d.filePath === filePath)!.text;
      for (const { at, text } of list.sort((a, b) => b.at - a.at)) {
        next = next.slice(0, at) + text + next.slice(at);
      }
      writeFileSync(filePath, next);
    }
  }

  /**
   * Paint intrinsic style on every marked edge and box, so a proposal is
   * highlighted on *every* LikeC4 surface — base views and the "relationships of
   * X" panel, not just the generated diff views (which only carry view-scoped
   * rules). A `#proposed` edge/box gets `style { color amber }`, a
   * `#proposal-delete` `style { color red }`. Source-preserving and idempotent —
   * anything already carrying the canonical style is left alone. `approve` strips
   * this styling back out when it enacts the marker.
   */
  async styleMarkers(): Promise<void> {
    const likec4: any = await LikeC4.fromWorkspace(this.workspaceDir);
    for (const doc of likec4.LangiumDocuments.all) {
      const filePath: string = doc.uri.fsPath;
      if (!filePath.endsWith('.likec4') || isDerived(filePath)) continue;
      const text: string = doc.textDocument?.getText?.() ?? readFileSync(filePath, 'utf8');

      // Group every tag by the statement it sits on, so an element carrying more
      // than one marker (e.g. #proposed AND #touch on a newly-drawn, in-scope
      // module) is painted ONCE, after ALL its tags. LikeC4 requires every tag to
      // precede any style property, so a style inserted between two tags — as it
      // would be right after the first marker — is a parse error.
      const byStatement = new Map<any, { markers: any[]; tags: any[] }>();
      walkContained(doc.parseResult?.value, (node) => {
        if (node.$type !== 'TagRef' || !node.$cstNode) return;
        const statement = enclosingStatement(node);
        if (!statement) return;
        const entry = byStatement.get(statement) ?? { markers: [], tags: [] };
        entry.tags.push(node);
        const marker = tagRefText(node, text);
        if (marker && marker in MARKER_COLOR) entry.markers.push(node);
        byStatement.set(statement, entry);
      });

      const inserts: { at: number; text: string }[] = [];
      for (const [statement, { markers, tags }] of byStatement) {
        if (markers.length === 0) continue;
        // One intrinsic colour per element: the first marker in document order
        // wins (a proposal prepends itself, so #proposed outranks a later #touch).
        const first = markers.reduce((a, b) => (a.$cstNode.offset <= b.$cstNode.offset ? a : b));
        const color = MARKER_COLOR[tagRefText(first, text)!];

        const body = statementBody(statement);
        if (body?.$cstNode) {
          // Idempotent: skip if ANY marker-colour style is already present, so a
          // second marker (or a second pass) never adds a duplicate style block.
          if (Object.values(MARKER_COLOR).some((c) => canonicalStyleNode(body, c, text))) continue;
          // Anchor after the LAST tag on the statement — all tags stay grouped
          // ahead of the style, whichever marker triggered the paint.
          const lastTag = tags.reduce((a, b) => (a.$cstNode.end >= b.$cstNode.end ? a : b));
          const tagEnd = lastTag.$cstNode.end;
          const lineStart = text.lastIndexOf('\n', tagEnd - 1) + 1;
          const indent = (text.slice(lineStart).match(/^[ \t]*/) ?? [''])[0];
          const nl = text.indexOf('\n', tagEnd);
          inserts.push({ at: nl === -1 ? tagEnd : nl, text: `\n${indent}${canonicalStyle(color)}` });
        } else {
          // An inline-marked edge (`a -> b #proposed`) has no body — give it one,
          // indented one level past the relation's own line.
          const lineStart = text.lastIndexOf('\n', statement.$cstNode.offset - 1) + 1;
          const indent = (text.slice(lineStart).match(/^[ \t]*/) ?? [''])[0];
          inserts.push({
            at: statement.$cstNode.end,
            text: ` {\n${indent}  ${canonicalStyle(color)}\n${indent}}`,
          });
        }
      }
      if (inserts.length === 0) continue;

      let next = text;
      for (const { at, text: fragment } of inserts.sort((a, b) => b.at - a.at)) {
        next = next.slice(0, at) + fragment + next.slice(at);
      }
      writeFileSync(filePath, next);
    }
  }

  /**
   * Generate the review views for the diagram's pending changes, into a derived
   * `boundry.diff.likec4`. Walks the diagram's own `#proposed` / `#proposal-delete`
   * markers (never the lock — a `#proposal-delete` has no lock delta).
   *
   * By default it emits a **single `boundry_diff` view** that draws every change at
   * once, uncollapsed and uniformly highlighted (see `renderSingleView`) — the diff
   * landing. With `perLayer`, it instead emits one focused `view … of <scope>` for
   * every layer that draws a change (a box in its parent layer; an edge in every
   * layer that draws it, per `edgeScopes`) — useful for a small change, but it
   * multiplies views and collapses deeply-nested proposals into grey ancestors on
   * a broad `include *`, which is why the single view is the default (issue #8).
   *
   * The file is overwritten each run and removed when nothing is proposed, so it
   * always reflects the current diagram.
   */
  async emitDiffViews(perLayer = false): Promise<DiffView[]> {
    const likec4: any = await LikeC4.fromWorkspace(this.workspaceDir);

    // Lift every marked edge and box once; both view shapes are built from this.
    const edges: MarkedEdge[] = [];
    const boxes: MarkedBox[] = [];
    // Which marker tags actually appear — so the emitted rules only ever reference
    // declared tags (an undeclared tag reference is a hard LikeC4 error).
    const usedTags = new Set<string>();

    for (const doc of likec4.LangiumDocuments.all) {
      const filePath: string = doc.uri.fsPath;
      if (!filePath.endsWith('.likec4') || isDerived(filePath)) continue;
      const text: string = doc.textDocument?.getText?.() ?? readFileSync(filePath, 'utf8');
      walkContained(doc.parseResult?.value, (node) => {
        const marker = tagRefText(node, text);
        if (marker !== '#proposed' && marker !== '#proposal-delete') return;
        usedTags.add(marker.slice(1)); // drop the leading '#'
        const statement = enclosingStatement(node);
        if (statement?.$type === 'Relation') {
          const from = fqnOf(endpointElement(statement.source));
          const to = fqnOf(endpointElement(statement.target));
          if (from && to) edges.push({ from, to, marker });
        } else if (statement?.$type === 'Element') {
          const fqn = fqnOf(statement);
          if (fqn) boxes.push({ fqn, marker });
        }
      });
    }

    const diffPath = join(this.workspaceDir, DIFF_FILE);
    if (edges.length === 0 && boxes.length === 0) {
      // Nothing proposed — clear any stale views so `serve` never renders a diff
      // that no longer exists (and never dangles a reference to an approved-away box).
      if (existsSync(diffPath)) rmSync(diffPath);
      return [];
    }

    const { header, body, views } = perLayer
      ? this.perLayerViews(edges, boxes, usedTags)
      : {
          header: 'a single landing view of every pending change',
          body: renderSingleView(edges, boxes, usedTags),
          views: [{ id: 'boundry_diff', changes: edges.length + boxes.length }],
        };

    writeFileSync(
      diffPath,
      `// Generated by \`boundry diff\` — ${header}.\n` +
        `// Derived artifact: regenerate after approve; do not hand-edit.\n` +
        `views {\n${body}\n}\n`,
    );
    return views;
  }

  /**
   * Generate the change-scope review view into a derived `boundry.review.likec4`.
   * Where the diff views colour by markers already in the source, this colours each
   * module by its *computed* scope state — green (authorized & modified), muted
   * (authorized, untouched), red (modified outside the envelope) — via per-element
   * `style` rules over `include *`, so a reviewer sees the whole diagram with the
   * change picked out in context. Only elements that still exist are styled (a stale
   * planned id is skipped, never a hard reference error). Overwritten each run and
   * removed when nothing is in scope, exactly like the diff artifact.
   */
  async emitReviewView(states: ScopeStates): Promise<void> {
    const reviewPath = join(this.workspaceDir, REVIEW_FILE);
    const total = states.inScope.length + states.untouched.length + states.outOfScope.length;
    if (total === 0) {
      if (existsSync(reviewPath)) rmSync(reviewPath);
      return;
    }

    // Style only ids that resolve to a real element — an unresolved reference is a
    // hard LikeC4 error, and a sealed scope can outlive a renamed module.
    const likec4: any = await LikeC4.fromWorkspace(this.workspaceDir);
    const model = await likec4.computedModel();
    const existing = new Set([...model.elements()].map((el: any) => String(el.id)));

    const rules: string[] = [];
    for (const state of ['inScope', 'untouched', 'outOfScope'] as const) {
      for (const id of states[state]) {
        if (existing.has(id)) rules.push(`    style ${id} { color ${STATE_COLOR[state]} }`);
      }
    }

    const body = [
      '  view boundry_review {',
      "    title 'Boundry review — change scope'",
      '    include *',
      ...rules,
      '  }',
    ].join('\n');
    writeFileSync(
      reviewPath,
      '// Generated by `boundry review` — the sealed change scope vs. what actually changed.\n' +
        '// Derived artifact: regenerated each run; do not hand-edit. green = authorized &\n' +
        '// modified, muted = authorized & untouched, red = modified OUTSIDE the scope.\n' +
        `views {\n${body}\n}\n`,
    );
  }

  /**
   * Generate the declared-change-scope view into a derived `boundry.scope.likec4`,
   * so the plan-agent leaves the human a reviewable artifact *before* `approve`
   * seals anything. It draws only the `#touch`-tagged elements plus the ancestors
   * they nest under, and colours them green with a tag-based `style` rule — the same
   * shape as the diff view, but keyed on `#touch` rather than the proposal markers.
   * A tag's specification colour only tints its chip, so without this (and the green
   * `styleMarkers` paints on the elements themselves) the diagram looks untouched.
   * Overwritten each run, removed when nothing is tagged, and cleared by `approve`.
   * Returns the tagged element fqns, for the CLI to report. Never an LLM edit.
   */
  async emitScopeView(): Promise<string[]> {
    const likec4: any = await LikeC4.fromWorkspace(this.workspaceDir);
    const tagged: string[] = [];
    for (const doc of likec4.LangiumDocuments.all) {
      const filePath: string = doc.uri.fsPath;
      if (!filePath.endsWith('.likec4') || isDerived(filePath)) continue;
      const text: string = doc.textDocument?.getText?.() ?? readFileSync(filePath, 'utf8');
      walkContained(doc.parseResult?.value, (node) => {
        if (tagRefText(node, text) !== '#touch') return;
        const statement = enclosingStatement(node);
        if (statement?.$type === 'Element') {
          const fqn = fqnOf(statement);
          if (fqn) tagged.push(fqn);
        }
      });
    }

    const scopePath = join(this.workspaceDir, SCOPE_FILE);
    if (tagged.length === 0) {
      if (existsSync(scopePath)) rmSync(scopePath);
      return [];
    }

    // Include each tagged element and its full ancestor chain, so the scope nests
    // under its layer/system for context — deterministic: sorted, de-duplicated.
    const includeFqns = new Set<string>();
    for (const fqn of tagged) {
      includeFqns.add(fqn);
      for (const ancestor of ancestorFqns(fqn)) includeFqns.add(ancestor);
    }
    const body = [
      '  view boundry_scope {',
      "    title 'Boundry scope — declared change scope (#touch)'",
      `    include ${[...includeFqns].sort().join(', ')}`,
      '    style element.tag = #touch { color green }',
      '  }',
    ].join('\n');
    writeFileSync(
      scopePath,
      '// Generated by `boundry scope` — the change scope a plan-agent declared (#touch),\n' +
        '// for a human to review before `approve` seals it. Derived: regenerated each run,\n' +
        '// do not hand-edit; `approve` clears it.\n' +
        `views {\n${body}\n}\n`,
    );
    return [...tagged].sort();
  }

  /**
   * The `--per-layer` shape: buckets each change into every layer that draws it and
   * renders one scoped `view … of <scope>` per layer. Kept as an opt-in to the
   * single-view default.
   */
  private perLayerViews(
    edges: MarkedEdge[],
    boxes: MarkedBox[],
    usedTags: Set<string>,
  ): { header: string; body: string; views: DiffView[] } {
    const layers = new Map<string, { scope: Scope; changes: number }>();
    const record = (scope: Scope): void => {
      const key = scopeViewId(scope);
      const layer = layers.get(key) ?? { scope, changes: 0 };
      layer.changes += 1;
      layers.set(key, layer);
    };
    for (const edge of edges) for (const scope of edgeScopes(edge.from, edge.to)) record(scope);
    for (const box of boxes) record(parentScope(box.fqn));

    // Root first, then by fqn, so the output is stable across runs.
    const ordered = [...layers.values()].sort((a, b) => {
      if (!a.scope) return -1;
      if (!b.scope) return 1;
      return a.scope.localeCompare(b.scope);
    });
    const highlight = highlightLines(usedTags);
    return {
      header: 'one focused view per layer with a pending change',
      body: ordered.map((layer) => renderDiffView(layer.scope, highlight)).join('\n'),
      views: ordered.map((layer) => ({
        id: scopeViewId(layer.scope),
        scope: layer.scope,
        changes: layer.changes,
      })),
    };
  }
}
