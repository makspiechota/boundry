import {
  testE2E,
  parityAgainstLock,
  annotatingRestoresParity,
  parityHolds,
  reportsRemovals,
  type AnnotateGiven,
  type Scenario,
  type VerifyResult,
} from "./e2e-framework.js";

const FIXTURES = "src/__tests__/e2e/fixtures/parity";

// Issue #10: `check` enforces the lock, so the diagram may differ from it ONLY
// through markers. A box or edge deleted OUTRIGHT (no #proposal-delete) is
// un-annotated drift — the parity gate flags it, symmetric to a bare added edge.
const silentRemovalBreaksParity: Scenario<AnnotateGiven, VerifyResult> = {
  name: "parity · a box/edge deleted without #proposal-delete is caught as silent drift",
  given: { archPath: `${FIXTURES}/removed` },
  when: parityAgainstLock(),
  then: reportsRemovals(["app.inner"], ["app.inner -> infra"]),
};

testE2E([silentRemovalBreaksParity]);

// A removal staged with #proposal-delete stays present in the enforced model
// (a pending deletion changes nothing until approved), so parity holds — the
// diagram and lock agree, the removal is just marked for review.
const markedRemovalKeepsParity: Scenario<AnnotateGiven, VerifyResult> = {
  name: "parity · a #proposal-delete removal keeps the diagram in parity with the lock",
  given: { archPath: `${FIXTURES}/marked-delete` },
  when: parityAgainstLock(),
  then: parityHolds,
};

testE2E([markedRemovalKeepsParity]);

// Issue #9: annotate is symmetric — it re-materialises a silently-deleted element
// back into the source (nested, correctly) tagged #proposal-delete, so the
// deletion becomes a reviewable red proposal and parity is restored.
const annotateReMaterialisesDeletions: Scenario<
  AnnotateGiven,
  { source: string; parity: VerifyResult }
> = {
  name: "parity · annotate re-materialises a deleted nested box as #proposal-delete and restores parity",
  given: { archPath: `${FIXTURES}/removed` },
  when: annotatingRestoresParity(),
  then: ({ source, parity }) => {
    // The deleted nested module is back, inside its parent, tagged for removal.
    if (!/module inner 'Inner Service' \{\s*#proposal-delete/.test(source)) {
      throw new Error(`expected inner re-materialised with #proposal-delete, got:\n${source}`);
    }
    // And the deleted edge is re-declared with the marker.
    if (!/app\.inner -> infra #proposal-delete/.test(source)) {
      throw new Error(`expected the deleted edge re-declared #proposal-delete, got:\n${source}`);
    }
    // Parity is restored — the removal is now marked, not silent.
    parityHolds(parity);
  },
};

testE2E([annotateReMaterialisesDeletions]);
