---- MODULE Spec ----
(*
 * Formal model of loupe's Phase 1 supersession-aware graceful early termination
 * with useful output capture (`packages/action/src/pr-watcher.ts`,
 * `packages/action/src/orchestrate.ts`, `packages/core/src/check-run.ts`).
 *
 * Run A reviews PR head H1 with two concurrent reviewers (r1, r2) and an owned
 * H1 Check Run under either Mode A (`serializedLock = FALSE`) or Mode B
 * (`serializedLock = TRUE`, both explored in SpecFixed.cfg). External events:
 *   - A new commit pushes PR head H1 -> H2 (and may force-push back H2 -> H1)
 *   - The PR closes or merges
 *   - A transient 1-read eventual-consistency glitch reports H2 while prHead = H1
 *   - A transient error interrupts the 2nd confirmation read (testing ETag safety)
 *   - GitHub Actions sends SIGINT/SIGTERM (Mode A cancellation)
 *   - An in-flight publish/summary write or check-run write hangs independently
 *   - Run B starts to review H2 (serialized behind Run A in Mode B, or
 *     concurrently in Mode A)
 *
 * Configuration toggles (all TRUE in SpecFixed.cfg; each SpecBroken*.cfg flips
 * exactly one toggle to FALSE to produce an independent exit-12 counterexample):
 *   EnforceSerializedPrLock      - Gate Class 1 post-supersession summary flush
 *                                  strictly on serializedLock = TRUE (Mode B).
 *   DrainBeforeExit              - Wait for in-flight writes before Run A exits.
 *   StrictAdmissionGate          - Option 1C: zero new createReview publishes
 *                                  admitted once terminatedReason latches.
 *   CancelSupersededCheckRun     - Owned H1 Check Run concludes "cancelled"
 *                                  (never "neutral") on supersession or signal.
 *   PreserveAbortedWatermark     - Render aborted reviewers as "skipped" without
 *                                  advancing their sha watermark to H1.
 *   RequireTwoReadStreak         - Require 2 consecutive head-mismatch reads
 *                                  before latching head-moved.
 *   IrreversibleTerminationLatch - Keep termination latch irreversible on
 *                                  H1 -> H2 -> H1 bounce-back.
 *   ClearEtagOnMismatch          - Never cache ETag from an H2 mismatch read
 *                                  (prevents 304 on retry falsely reading fresh).
 *   SuppressSummaryOnPrClosed    - Never write a summary PATCH after pr-closed.
 *   BoundedDrainTimeout          - Shared writeController drain deadline aborts
 *                                  hung writes instead of wedging forever.
 *)
EXTENDS Naturals

CONSTANTS
  EnforceSerializedPrLock,
  DrainBeforeExit,
  StrictAdmissionGate,
  CancelSupersededCheckRun,
  PreserveAbortedWatermark,
  RequireTwoReadStreak,
  IrreversibleTerminationLatch,
  ClearEtagOnMismatch,
  SuppressSummaryOnPrClosed,
  BoundedDrainTimeout

Reviewers == {"r1", "r2"}

VARIABLES
  serializedLock,             \* BOOLEAN: Mode B (TRUE) vs Mode A (FALSE)
  prHead,                     \* "H1" | "H2"
  prOpen,                     \* BOOLEAN
  cachedEtag,                 \* "none" | "H1" | "H2"
  mismatchStreak,             \* 0..2 consecutive head !== H1 watcher reads
  stale304MissedSupersession, \* TRUE if cached H2 ETag caused 304 -> missed head-moved
  terminatedReason,           \* "none" | "head-moved" | "pr-closed" | "signal"
  everLatched,                \* TRUE once terminatedReason became # "none"
  spuriousSupersession,       \* TRUE if head-moved latched from a 1-read glitch while prHead = "H1"
  runAState,                  \* "running" | "draining" | "exited"
  rState,                     \* [Reviewers -> "running" | "produced" | "publishing" | "posted" | "aborted"]
  inFlightWrite,              \* "none" | "publish" | "summary"
  inFlightReviewer,           \* "none" | "r1" | "r2"
  checkWriteInFlight,         \* BOOLEAN: check-run finalize runs in parallel with publish/summary drain
  publishWriteHung,           \* BOOLEAN: in-flight publish/summary write stalled (does NOT block check finalize)
  checkWriteHung,             \* BOOLEAN: in-flight check-run update stalled
  drainTimedOut,              \* BOOLEAN: bounded writeController drain timer aborted a hung write
  drainWedged,                \* BOOLEAN: draining with hung write and no drain timeout
  postExitWriteOccurred,      \* BOOLEAN: delayed Run A write landed after Run A exited
  latePostOccurred,           \* BOOLEAN: new createReview admitted after terminatedReason latched
  postCloseSummaryWrite,      \* BOOLEAN: new summary PATCH started after pr-closed latched
  summaryOwner,               \* "none" | "A_H1" | "B_H2"
  summaryClobbered,           \* BOOLEAN: Run A overwrote Run B's newer H2 summary
  summaryIsClass1Flush,       \* BOOLEAN: in-flight summary write is a post-supersession Class 1 flush
  class1SummaryClobbered,     \* BOOLEAN: post-supersession Class 1 flush overwrote Run B's newer H2 summary
  summaryR1Flushed,           \* BOOLEAN: r1's completed review recorded in combined summary
  summaryR2Status,            \* "none" | "running" | "skipped" | "H1"
  inFlightSummaryR2,          \* "none" | "running" | "skipped" | "H1": r2 row snapshotted when summary write starts
  checkRunA,                  \* "in_progress" | "success" | "cancelled" | "neutral"
  runBState                   \* "idle" | "running" | "done"

vars == <<serializedLock, prHead, prOpen, cachedEtag, mismatchStreak,
          stale304MissedSupersession, terminatedReason, everLatched,
          spuriousSupersession, runAState, rState, inFlightWrite,
          inFlightReviewer, checkWriteInFlight, publishWriteHung,
          checkWriteHung, drainTimedOut, drainWedged, postExitWriteOccurred,
          latePostOccurred, postCloseSummaryWrite, summaryOwner,
          summaryClobbered, summaryIsClass1Flush, class1SummaryClobbered,
          summaryR1Flushed, summaryR2Status, inFlightSummaryR2,
          checkRunA, runBState>>

hangVars == <<publishWriteHung, checkWriteHung>>
summaryMetaVars == <<summaryOwner, summaryClobbered, summaryIsClass1Flush,
                     class1SummaryClobbered, summaryR1Flushed,
                     summaryR2Status, inFlightSummaryR2>>

TypeOK ==
  /\ serializedLock \in BOOLEAN
  /\ prHead \in {"H1", "H2"}
  /\ prOpen \in BOOLEAN
  /\ cachedEtag \in {"none", "H1", "H2"}
  /\ mismatchStreak \in 0..2
  /\ stale304MissedSupersession \in BOOLEAN
  /\ terminatedReason \in {"none", "head-moved", "pr-closed", "signal"}
  /\ everLatched \in BOOLEAN
  /\ spuriousSupersession \in BOOLEAN
  /\ runAState \in {"running", "draining", "exited"}
  /\ rState \in [Reviewers -> {"running", "produced", "publishing", "posted", "aborted"}]
  /\ inFlightWrite \in {"none", "publish", "summary"}
  /\ inFlightReviewer \in {"none", "r1", "r2"}
  /\ checkWriteInFlight \in BOOLEAN
  /\ publishWriteHung \in BOOLEAN
  /\ checkWriteHung \in BOOLEAN
  /\ drainTimedOut \in BOOLEAN
  /\ drainWedged \in BOOLEAN
  /\ postExitWriteOccurred \in BOOLEAN
  /\ latePostOccurred \in BOOLEAN
  /\ postCloseSummaryWrite \in BOOLEAN
  /\ summaryOwner \in {"none", "A_H1", "B_H2"}
  /\ summaryClobbered \in BOOLEAN
  /\ summaryIsClass1Flush \in BOOLEAN
  /\ class1SummaryClobbered \in BOOLEAN
  /\ summaryR1Flushed \in BOOLEAN
  /\ summaryR2Status \in {"none", "running", "skipped", "H1"}
  /\ inFlightSummaryR2 \in {"none", "running", "skipped", "H1"}
  /\ checkRunA \in {"in_progress", "success", "cancelled", "neutral"}
  /\ runBState \in {"idle", "running", "done"}

Init ==
  /\ serializedLock \in BOOLEAN
  /\ prHead = "H1"
  /\ prOpen = TRUE
  /\ cachedEtag = "H1"
  /\ mismatchStreak = 0
  /\ stale304MissedSupersession = FALSE
  /\ terminatedReason = "none"
  /\ everLatched = FALSE
  /\ spuriousSupersession = FALSE
  /\ runAState = "running"
  /\ rState = [r \in Reviewers |-> "running"]
  /\ inFlightWrite = "none"
  /\ inFlightReviewer = "none"
  /\ checkWriteInFlight = FALSE
  /\ publishWriteHung = FALSE
  /\ checkWriteHung = FALSE
  /\ drainTimedOut = FALSE
  /\ drainWedged = FALSE
  /\ postExitWriteOccurred = FALSE
  /\ latePostOccurred = FALSE
  /\ postCloseSummaryWrite = FALSE
  /\ summaryOwner = "none"
  /\ summaryClobbered = FALSE
  /\ summaryIsClass1Flush = FALSE
  /\ class1SummaryClobbered = FALSE
  /\ summaryR1Flushed = FALSE
  /\ summaryR2Status = "none"
  /\ inFlightSummaryR2 = "none"
  /\ checkRunA = "in_progress"
  /\ runBState = "idle"

\* --- External PR and runner events ---

PushH2 ==
  /\ prOpen = TRUE
  /\ prHead = "H1"
  /\ prHead' = "H2"
  /\ UNCHANGED <<serializedLock, prOpen, cachedEtag, mismatchStreak,
                 stale304MissedSupersession, terminatedReason, everLatched,
                 spuriousSupersession, runAState, rState, inFlightWrite,
                 inFlightReviewer, checkWriteInFlight, hangVars, drainTimedOut,
                 drainWedged, postExitWriteOccurred, latePostOccurred,
                 postCloseSummaryWrite, summaryMetaVars, checkRunA, runBState>>

ForcePushBackH1 ==
  /\ prOpen = TRUE
  /\ prHead = "H2"
  /\ prHead' = "H1"
  /\ IF ~IrreversibleTerminationLatch /\ terminatedReason = "head-moved" /\ runAState = "draining"
     THEN /\ terminatedReason' = "none"
          /\ mismatchStreak' = 0
          /\ runAState' = "running"
     ELSE UNCHANGED <<terminatedReason, mismatchStreak, runAState>>
  /\ UNCHANGED <<serializedLock, prOpen, cachedEtag, stale304MissedSupersession,
                 everLatched, spuriousSupersession, rState, inFlightWrite,
                 inFlightReviewer, checkWriteInFlight, hangVars, drainTimedOut,
                 drainWedged, postExitWriteOccurred, latePostOccurred,
                 postCloseSummaryWrite, summaryMetaVars, checkRunA, runBState>>

ClosePr ==
  /\ prOpen = TRUE
  /\ prOpen' = FALSE
  /\ UNCHANGED <<serializedLock, prHead, cachedEtag, mismatchStreak,
                 stale304MissedSupersession, terminatedReason, everLatched,
                 spuriousSupersession, runAState, rState, inFlightWrite,
                 inFlightReviewer, checkWriteInFlight, hangVars, drainTimedOut,
                 drainWedged, postExitWriteOccurred, latePostOccurred,
                 postCloseSummaryWrite, summaryMetaVars, checkRunA, runBState>>

\* --- Proactive ETag PR Watcher & OS Signal ---

WatcherGlitchRead ==
  /\ runAState = "running"
  /\ terminatedReason = "none"
  /\ prOpen = TRUE
  /\ prHead = "H1"
  /\ mismatchStreak = 0
  /\ IF RequireTwoReadStreak
     THEN /\ mismatchStreak' = 1
          /\ cachedEtag' = IF ClearEtagOnMismatch THEN "none" ELSE "H2"
          /\ UNCHANGED <<terminatedReason, everLatched, spuriousSupersession, runAState>>
     ELSE /\ mismatchStreak' = 1
          /\ cachedEtag' = "none"
          /\ terminatedReason' = "head-moved"
          /\ everLatched' = TRUE
          /\ spuriousSupersession' = TRUE
          /\ runAState' = "draining"
  /\ UNCHANGED <<serializedLock, prHead, prOpen, stale304MissedSupersession,
                 rState, inFlightWrite, inFlightReviewer, checkWriteInFlight,
                 hangVars, drainTimedOut, drainWedged, postExitWriteOccurred,
                 latePostOccurred, postCloseSummaryWrite, summaryMetaVars,
                 checkRunA, runBState>>

WatcherConfirmH1 ==
  /\ runAState = "running"
  /\ terminatedReason = "none"
  /\ prOpen = TRUE
  /\ prHead = "H1"
  /\ mismatchStreak = 1
  /\ mismatchStreak' = 0
  /\ cachedEtag' = "H1"
  /\ UNCHANGED <<serializedLock, prHead, prOpen, stale304MissedSupersession,
                 terminatedReason, everLatched, spuriousSupersession, runAState,
                 rState, inFlightWrite, inFlightReviewer, checkWriteInFlight,
                 hangVars, drainTimedOut, drainWedged, postExitWriteOccurred,
                 latePostOccurred, postCloseSummaryWrite, summaryMetaVars,
                 checkRunA, runBState>>

WatcherPollH2 ==
  /\ runAState = "running"
  /\ terminatedReason = "none"
  /\ prOpen = TRUE
  /\ prHead = "H2"
  /\ IF RequireTwoReadStreak /\ mismatchStreak = 0
     THEN /\ mismatchStreak' = 1
          /\ cachedEtag' = IF ClearEtagOnMismatch THEN "none" ELSE "H2"
          /\ UNCHANGED <<terminatedReason, everLatched, runAState>>
     ELSE /\ mismatchStreak' = 2
          /\ cachedEtag' = "none"
          /\ terminatedReason' = "head-moved"
          /\ everLatched' = TRUE
          /\ runAState' = "draining"
  /\ UNCHANGED <<serializedLock, prHead, prOpen, stale304MissedSupersession,
                 spuriousSupersession, rState, inFlightWrite, inFlightReviewer,
                 checkWriteInFlight, hangVars, drainTimedOut, drainWedged,
                 postExitWriteOccurred, latePostOccurred, postCloseSummaryWrite,
                 summaryMetaVars, checkRunA, runBState>>

WatcherConfirmError ==
  /\ runAState = "running"
  /\ terminatedReason = "none"
  /\ mismatchStreak = 1
  /\ mismatchStreak' = 0
  /\ UNCHANGED <<serializedLock, prHead, prOpen, cachedEtag,
                 stale304MissedSupersession, terminatedReason, everLatched,
                 spuriousSupersession, runAState, rState, inFlightWrite,
                 inFlightReviewer, checkWriteInFlight, hangVars, drainTimedOut,
                 drainWedged, postExitWriteOccurred, latePostOccurred,
                 postCloseSummaryWrite, summaryMetaVars, checkRunA, runBState>>

WatcherPollStale304 ==
  /\ runAState = "running"
  /\ terminatedReason = "none"
  /\ prOpen = TRUE
  /\ prHead = "H2"
  /\ cachedEtag = "H2"
  /\ mismatchStreak = 0
  /\ ~stale304MissedSupersession
  /\ stale304MissedSupersession' = TRUE
  /\ UNCHANGED <<serializedLock, prHead, prOpen, cachedEtag, mismatchStreak,
                 terminatedReason, everLatched, spuriousSupersession, runAState,
                 rState, inFlightWrite, inFlightReviewer, checkWriteInFlight,
                 hangVars, drainTimedOut, drainWedged, postExitWriteOccurred,
                 latePostOccurred, postCloseSummaryWrite, summaryMetaVars,
                 checkRunA, runBState>>

WatcherPollClosed ==
  /\ runAState = "running"
  /\ terminatedReason = "none"
  /\ prOpen = FALSE
  /\ cachedEtag' = "none"
  /\ terminatedReason' = "pr-closed"
  /\ everLatched' = TRUE
  /\ runAState' = "draining"
  /\ UNCHANGED <<serializedLock, prHead, prOpen, mismatchStreak,
                 stale304MissedSupersession, spuriousSupersession, rState,
                 inFlightWrite, inFlightReviewer, checkWriteInFlight, hangVars,
                 drainTimedOut, drainWedged, postExitWriteOccurred,
                 latePostOccurred, postCloseSummaryWrite, summaryMetaVars,
                 checkRunA, runBState>>

ReceiveSignal ==
  /\ runAState = "running"
  /\ terminatedReason = "none"
  /\ terminatedReason' = "signal"
  /\ everLatched' = TRUE
  /\ runAState' = "draining"
  /\ UNCHANGED <<serializedLock, prHead, prOpen, cachedEtag, mismatchStreak,
                 stale304MissedSupersession, spuriousSupersession, rState,
                 inFlightWrite, inFlightReviewer, checkWriteInFlight, hangVars,
                 drainTimedOut, drainWedged, postExitWriteOccurred,
                 latePostOccurred, postCloseSummaryWrite, summaryMetaVars,
                 checkRunA, runBState>>

\* --- Reviewer LLM execution and publishChain ---

FinishLlm(r) ==
  /\ runAState = "running"
  /\ terminatedReason = "none"
  /\ rState[r] = "running"
  /\ rState' = [rState EXCEPT ![r] = "produced"]
  /\ UNCHANGED <<serializedLock, prHead, prOpen, cachedEtag, mismatchStreak,
                 stale304MissedSupersession, terminatedReason, everLatched,
                 spuriousSupersession, runAState, inFlightWrite,
                 inFlightReviewer, checkWriteInFlight, hangVars, drainTimedOut,
                 drainWedged, postExitWriteOccurred, latePostOccurred,
                 postCloseSummaryWrite, summaryMetaVars, checkRunA, runBState>>

AbortUnpublishedReviewer(r) ==
  /\ runAState = "draining"
  /\ terminatedReason # "none"
  /\ rState[r] \in {"running", "produced"}
  /\ rState' = [rState EXCEPT ![r] = "aborted"]
  /\ UNCHANGED <<serializedLock, prHead, prOpen, cachedEtag, mismatchStreak,
                 stale304MissedSupersession, terminatedReason, everLatched,
                 spuriousSupersession, runAState, inFlightWrite,
                 inFlightReviewer, checkWriteInFlight, hangVars, drainTimedOut,
                 drainWedged, postExitWriteOccurred, latePostOccurred,
                 postCloseSummaryWrite, summaryMetaVars, checkRunA, runBState>>

AdmitPublish(r) ==
  /\ runAState \in {"running", "draining"}
  /\ rState[r] = "produced"
  /\ inFlightWrite = "none"
  /\ IF StrictAdmissionGate THEN terminatedReason = "none" ELSE TRUE
  /\ rState' = [rState EXCEPT ![r] = "publishing"]
  /\ inFlightWrite' = "publish"
  /\ inFlightReviewer' = r
  /\ latePostOccurred' = (latePostOccurred \/ (terminatedReason # "none"))
  /\ UNCHANGED <<serializedLock, prHead, prOpen, cachedEtag, mismatchStreak,
                 stale304MissedSupersession, terminatedReason, everLatched,
                 spuriousSupersession, runAState, checkWriteInFlight, hangVars,
                 drainTimedOut, drainWedged, postExitWriteOccurred,
                 postCloseSummaryWrite, summaryMetaVars, checkRunA, runBState>>

CompletePublish ==
  /\ inFlightWrite = "publish"
  /\ ~publishWriteHung
  /\ inFlightReviewer \in Reviewers
  /\ rState' = [rState EXCEPT ![inFlightReviewer] = "posted"]
  /\ inFlightWrite' = "none"
  /\ inFlightReviewer' = "none"
  /\ postExitWriteOccurred' = (postExitWriteOccurred \/ (runAState = "exited"))
  /\ UNCHANGED <<serializedLock, prHead, prOpen, cachedEtag, mismatchStreak,
                 stale304MissedSupersession, terminatedReason, everLatched,
                 spuriousSupersession, runAState, checkWriteInFlight, hangVars,
                 drainTimedOut, drainWedged, latePostOccurred,
                 postCloseSummaryWrite, summaryMetaVars, checkRunA, runBState>>

EagerUpsertSummaryR1 ==
  /\ runAState = "running"
  /\ terminatedReason = "none"
  /\ rState["r1"] = "posted"
  /\ ~summaryR1Flushed
  /\ inFlightWrite = "none"
  /\ prOpen = TRUE
  /\ prHead = "H1"
  /\ inFlightWrite' = "summary"
  /\ summaryIsClass1Flush' = FALSE
  /\ inFlightSummaryR2' = IF rState["r2"] = "posted" THEN "H1" ELSE "running"
  /\ UNCHANGED <<serializedLock, prHead, prOpen, cachedEtag, mismatchStreak,
                 stale304MissedSupersession, terminatedReason, everLatched,
                 spuriousSupersession, runAState, rState, inFlightReviewer,
                 checkWriteInFlight, hangVars, drainTimedOut, drainWedged,
                 postExitWriteOccurred, latePostOccurred, postCloseSummaryWrite,
                 summaryOwner, summaryClobbered, class1SummaryClobbered,
                 summaryR1Flushed, summaryR2Status, checkRunA, runBState>>

StartClass1SummaryFlush ==
  /\ runAState = "draining"
  /\ rState["r1"] = "posted"
  /\ rState["r2"] \in {"aborted", "posted"}
  /\ (~summaryR1Flushed
        \/ summaryR2Status = "running"
        \/ (rState["r2"] = "posted" /\ summaryR2Status # "H1"))
  /\ inFlightWrite = "none"
  /\ IF EnforceSerializedPrLock THEN serializedLock = TRUE ELSE TRUE
  /\ IF SuppressSummaryOnPrClosed
     THEN terminatedReason = "head-moved" /\ prOpen = TRUE
     ELSE terminatedReason \in {"head-moved", "pr-closed"}
  /\ inFlightWrite' = "summary"
  /\ summaryIsClass1Flush' = TRUE
  /\ inFlightSummaryR2' =
       IF rState["r2"] = "posted" THEN "H1"
       ELSE IF PreserveAbortedWatermark THEN "skipped"
       ELSE "H1"
  /\ postCloseSummaryWrite' = (postCloseSummaryWrite \/ (terminatedReason = "pr-closed"))
  /\ UNCHANGED <<serializedLock, prHead, prOpen, cachedEtag, mismatchStreak,
                 stale304MissedSupersession, terminatedReason, everLatched,
                 spuriousSupersession, runAState, rState, inFlightReviewer,
                 checkWriteInFlight, hangVars, drainTimedOut, drainWedged,
                 postExitWriteOccurred, latePostOccurred, summaryOwner,
                 summaryClobbered, class1SummaryClobbered, summaryR1Flushed,
                 summaryR2Status, checkRunA, runBState>>

CompleteSummaryWrite ==
  /\ inFlightWrite = "summary"
  /\ ~publishWriteHung
  /\ inFlightWrite' = "none"
  /\ summaryOwner' = "A_H1"
  /\ summaryClobbered' = (summaryClobbered \/ (summaryOwner = "B_H2"))
  /\ class1SummaryClobbered' =
       (class1SummaryClobbered \/ (summaryIsClass1Flush /\ summaryOwner = "B_H2"))
  /\ summaryIsClass1Flush' = FALSE
  /\ summaryR1Flushed' = TRUE
  /\ postExitWriteOccurred' = (postExitWriteOccurred \/ (runAState = "exited"))
  /\ summaryR2Status' = inFlightSummaryR2
  /\ inFlightSummaryR2' = "none"
  /\ UNCHANGED <<serializedLock, prHead, prOpen, cachedEtag, mismatchStreak,
                 stale304MissedSupersession, terminatedReason, everLatched,
                 spuriousSupersession, runAState, rState, inFlightReviewer,
                 checkWriteInFlight, hangVars, drainTimedOut, drainWedged,
                 latePostOccurred, postCloseSummaryWrite, checkRunA, runBState>>

\* --- Parallel Check Run finalization and independent hang/timeout ---

\* Runs in parallel with publish/summary drain; a hung publish (publishWriteHung)
\* never blocks CompleteCheckFinalize.
StartCheckFinalize ==
  /\ checkRunA = "in_progress"
  /\ ~checkWriteInFlight
  /\ \/ (runAState = "running" /\ inFlightWrite = "none" /\ \A r \in Reviewers : rState[r] = "posted")
     \/ (runAState = "draining")
  /\ checkWriteInFlight' = TRUE
  /\ UNCHANGED <<serializedLock, prHead, prOpen, cachedEtag, mismatchStreak,
                 stale304MissedSupersession, terminatedReason, everLatched,
                 spuriousSupersession, runAState, rState, inFlightWrite,
                 inFlightReviewer, hangVars, drainTimedOut, drainWedged,
                 postExitWriteOccurred, latePostOccurred, postCloseSummaryWrite,
                 summaryMetaVars, checkRunA, runBState>>

CompleteCheckFinalize ==
  /\ checkWriteInFlight = TRUE
  /\ ~checkWriteHung
  /\ checkWriteInFlight' = FALSE
  /\ checkRunA' =
       IF terminatedReason = "none" THEN "success"
       ELSE IF CancelSupersededCheckRun THEN "cancelled"
       ELSE "neutral"
  /\ postExitWriteOccurred' = (postExitWriteOccurred \/ (runAState = "exited"))
  /\ UNCHANGED <<serializedLock, prHead, prOpen, cachedEtag, mismatchStreak,
                 stale304MissedSupersession, terminatedReason, everLatched,
                 spuriousSupersession, runAState, rState, inFlightWrite,
                 inFlightReviewer, hangVars, drainTimedOut, drainWedged,
                 latePostOccurred, postCloseSummaryWrite, summaryMetaVars,
                 runBState>>

HangPublishWrite ==
  /\ runAState = "draining"
  /\ inFlightWrite # "none"
  /\ ~publishWriteHung
  /\ publishWriteHung' = TRUE
  /\ UNCHANGED <<serializedLock, prHead, prOpen, cachedEtag, mismatchStreak,
                 stale304MissedSupersession, terminatedReason, everLatched,
                 spuriousSupersession, runAState, rState, inFlightWrite,
                 inFlightReviewer, checkWriteInFlight, checkWriteHung,
                 drainTimedOut, drainWedged, postExitWriteOccurred,
                 latePostOccurred, postCloseSummaryWrite, summaryMetaVars,
                 checkRunA, runBState>>

HangCheckWrite ==
  /\ runAState = "draining"
  /\ checkWriteInFlight = TRUE
  /\ ~checkWriteHung
  /\ checkWriteHung' = TRUE
  /\ UNCHANGED <<serializedLock, prHead, prOpen, cachedEtag, mismatchStreak,
                 stale304MissedSupersession, terminatedReason, everLatched,
                 spuriousSupersession, runAState, rState, inFlightWrite,
                 inFlightReviewer, checkWriteInFlight, publishWriteHung,
                 drainTimedOut, drainWedged, postExitWriteOccurred,
                 latePostOccurred, postCloseSummaryWrite, summaryMetaVars,
                 checkRunA, runBState>>

DrainTimeoutOrWedge ==
  /\ runAState = "draining"
  /\ (publishWriteHung \/ checkWriteHung)
  /\ IF BoundedDrainTimeout
     THEN /\ inFlightWrite' = "none"
          /\ inFlightReviewer' = "none"
          /\ checkWriteInFlight' = FALSE
          /\ summaryIsClass1Flush' = FALSE
          /\ inFlightSummaryR2' = "none"
          /\ publishWriteHung' = FALSE
          /\ checkWriteHung' = FALSE
          /\ drainTimedOut' = TRUE
          /\ rState' = [r \in Reviewers |->
               IF rState[r] = "publishing" THEN "aborted" ELSE rState[r]]
          /\ runAState' = "exited"
          /\ UNCHANGED drainWedged
     ELSE /\ ~drainWedged
          /\ drainWedged' = TRUE
          /\ UNCHANGED <<inFlightWrite, inFlightReviewer, checkWriteInFlight,
                         summaryIsClass1Flush, inFlightSummaryR2, hangVars,
                         drainTimedOut, rState, runAState>>
  /\ UNCHANGED <<serializedLock, prHead, prOpen, cachedEtag, mismatchStreak,
                 stale304MissedSupersession, terminatedReason, everLatched,
                 spuriousSupersession, postExitWriteOccurred, latePostOccurred,
                 postCloseSummaryWrite, summaryOwner, summaryClobbered,
                 class1SummaryClobbered, summaryR1Flushed, summaryR2Status,
                 checkRunA, runBState>>

RunAExit ==
  /\ runAState \in {"running", "draining"}
  /\ ~drainWedged
  /\ IF DrainBeforeExit
     THEN /\ inFlightWrite = "none"
          /\ ~checkWriteInFlight
          /\ checkRunA # "in_progress"
          /\ \A r \in Reviewers : rState[r] \in {"posted", "aborted"}
          /\ (serializedLock /\ terminatedReason = "head-moved" /\ rState["r1"] = "posted" /\ prOpen)
               => (summaryR1Flushed /\ summaryR2Status # "running" /\ (rState["r2"] = "posted" => summaryR2Status = "H1"))
     ELSE
          /\ runAState = "draining"
          /\ (inFlightWrite \in {"publish", "summary"} \/ checkWriteInFlight)
          /\ ~publishWriteHung
          /\ ~checkWriteHung
  /\ runAState' = "exited"
  /\ UNCHANGED <<serializedLock, prHead, prOpen, cachedEtag, mismatchStreak,
                 stale304MissedSupersession, terminatedReason, everLatched,
                 spuriousSupersession, rState, inFlightWrite, inFlightReviewer,
                 checkWriteInFlight, hangVars, drainTimedOut, drainWedged,
                 postExitWriteOccurred, latePostOccurred, postCloseSummaryWrite,
                 summaryMetaVars, checkRunA, runBState>>

\* --- Run B (H2) under Mode B serialized PR lock vs concurrent Mode A ---

RunBStart ==
  /\ runBState = "idle"
  /\ prOpen = TRUE
  /\ prHead = "H2"
  /\ IF serializedLock THEN runAState = "exited" ELSE TRUE
  /\ runBState' = "running"
  /\ UNCHANGED <<serializedLock, prHead, prOpen, cachedEtag, mismatchStreak,
                 stale304MissedSupersession, terminatedReason, everLatched,
                 spuriousSupersession, runAState, rState, inFlightWrite,
                 inFlightReviewer, checkWriteInFlight, hangVars, drainTimedOut,
                 drainWedged, postExitWriteOccurred, latePostOccurred,
                 postCloseSummaryWrite, summaryMetaVars, checkRunA>>

RunBWriteSummary ==
  /\ runBState = "running"
  /\ prOpen = TRUE
  /\ prHead = "H2"
  /\ runBState' = "done"
  /\ summaryOwner' = "B_H2"
  /\ UNCHANGED <<serializedLock, prHead, prOpen, cachedEtag, mismatchStreak,
                 stale304MissedSupersession, terminatedReason, everLatched,
                 spuriousSupersession, runAState, rState, inFlightWrite,
                 inFlightReviewer, checkWriteInFlight, hangVars, drainTimedOut,
                 drainWedged, postExitWriteOccurred, latePostOccurred,
                 postCloseSummaryWrite, summaryClobbered, summaryIsClass1Flush,
                 class1SummaryClobbered, summaryR1Flushed, summaryR2Status,
                 inFlightSummaryR2, checkRunA>>

Done ==
  /\ (runAState = "exited" \/ drainWedged)
  /\ ((inFlightWrite = "none" /\ ~checkWriteInFlight) \/ publishWriteHung \/ checkWriteHung)
  /\ UNCHANGED vars

Next ==
  \/ PushH2
  \/ ForcePushBackH1
  \/ ClosePr
  \/ WatcherGlitchRead
  \/ WatcherConfirmH1
  \/ WatcherPollH2
  \/ WatcherConfirmError
  \/ WatcherPollStale304
  \/ WatcherPollClosed
  \/ ReceiveSignal
  \/ \E r \in Reviewers : FinishLlm(r)
  \/ \E r \in Reviewers : AbortUnpublishedReviewer(r)
  \/ \E r \in Reviewers : AdmitPublish(r)
  \/ CompletePublish
  \/ EagerUpsertSummaryR1
  \/ StartClass1SummaryFlush
  \/ CompleteSummaryWrite
  \/ StartCheckFinalize
  \/ CompleteCheckFinalize
  \/ HangPublishWrite
  \/ HangCheckWrite
  \/ DrainTimeoutOrWedge
  \/ RunAExit
  \/ RunBStart
  \/ RunBWriteSummary
  \/ Done

Spec == Init /\ [][Next]_vars

(*
 * Safety Invariants
 *)

NoSummaryClobber ==
  /\ (serializedLock => ~summaryClobbered)
  /\ ~class1SummaryClobbered

NoPostExitWrite == ~postExitWriteOccurred

NoLatePostAfterSupersession == ~latePostOccurred

NoNeutralOnSupersededCheckRun ==
  (terminatedReason # "none") => (checkRunA # "neutral")

NoAbortedWatermarkAdvance ==
  /\ (summaryR2Status = "H1" => rState["r2"] = "posted")
  /\ ((serializedLock /\ runAState = "exited" /\ ~drainTimedOut /\ terminatedReason = "head-moved" /\ prOpen /\ rState["r2"] = "aborted")
        => summaryR2Status \notin {"H1", "running"})

NoSpuriousGlitchSupersession == ~spuriousSupersession

IrreversibleLatch == everLatched => (terminatedReason # "none")

NoStaleEtag304Miss == ~stale304MissedSupersession

NoUnboundedDrainHang == ~drainWedged

NoSummaryWriteOnPrClosed == ~postCloseSummaryWrite

NoOrphanedCheckRunOnCleanExit ==
  (runAState = "exited" /\ ~drainTimedOut) => (checkRunA # "in_progress")

====
