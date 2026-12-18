---- MODULE Spec ----
(*
 * Formal model of Loupe's rebase-immune git patch-id incremental skip
 * protocol (`packages/core/src/patch-id.ts`, `packages/core/src/index.ts`).
 *
 * On push #2+, candidate delta files are evaluated against persisted prior
 * patch-ids, merge-base delta conflicts, open Loupe review threads, and
 * verifyCommand (type-check) results.
 *
 * Configuration toggles compare the fixed fail-open protocol against broken
 * variants:
 *   GuardSemanticConflict     - fail open when baseSha moved and merge-base
 *                               delta failed, truncated, or conflicted
 *   GuardOpenThreads          - fail open when open Loupe threads exist or
 *                               open-thread lookup failed
 *   GuardTypeCheck            - always run typeCheck and fail open on error
 *   GuardShadowNoSkip         - shadow mode records telemetry without skipping
 *   PruneSkippedRefresh       - exclude skipped files from refreshPaths so
 *                               reconcilePriorThreads never ghost-resolves them
 *)
EXTENDS Naturals

CONSTANTS
  GuardSemanticConflict,
  GuardOpenThreads,
  GuardTypeCheck,
  GuardShadowNoSkip,
  PruneSkippedRefresh

Files == {"f1", "f2"}
Modes == {"off", "shadow", "on"}
DeltaStatuses == {"ok", "failed", "truncated"}

VARIABLES
  phase,                  \* "init" | "done"
  mode,                   \* "off" | "shadow" | "on"
  killSwitchOff,          \* BOOLEAN (LOUPE_PATCH_ID_SKIP=off)
  patchMatch,             \* [Files -> BOOLEAN]
  baseMoved,              \* BOOLEAN
  mergeBaseDeltaStatus,   \* "ok" | "failed" | "truncated"
  semanticConflict,       \* [Files -> BOOLEAN]
  openThread,             \* [Files -> BOOLEAN]
  openThreadLookupFailed, \* BOOLEAN
  typeCheckFailed,        \* BOOLEAN
  typeCheckRan,           \* BOOLEAN
  skippedFiles,           \* subset of Files skipped from LLM reassessment
  reviewedFiles,          \* subset of Files reassessed by LLM
  refreshFiles            \* subset of Files eligible for prior-thread refresh

vars == <<phase, mode, killSwitchOff, patchMatch, baseMoved,
          mergeBaseDeltaStatus, semanticConflict, openThread,
          openThreadLookupFailed, typeCheckFailed, typeCheckRan,
          skippedFiles, reviewedFiles, refreshFiles>>

TypeOK ==
  /\ phase \in {"init", "done"}
  /\ mode \in Modes
  /\ killSwitchOff \in BOOLEAN
  /\ patchMatch \in [Files -> BOOLEAN]
  /\ baseMoved \in BOOLEAN
  /\ mergeBaseDeltaStatus \in DeltaStatuses
  /\ semanticConflict \in [Files -> BOOLEAN]
  /\ openThread \in [Files -> BOOLEAN]
  /\ openThreadLookupFailed \in BOOLEAN
  /\ typeCheckFailed \in BOOLEAN
  /\ typeCheckRan \in BOOLEAN
  /\ skippedFiles \subseteq Files
  /\ reviewedFiles \subseteq Files
  /\ refreshFiles \subseteq Files

Init ==
  /\ phase = "init"
  /\ mode \in Modes
  /\ killSwitchOff \in BOOLEAN
  /\ patchMatch \in [Files -> BOOLEAN]
  /\ baseMoved \in BOOLEAN
  /\ mergeBaseDeltaStatus \in DeltaStatuses
  /\ semanticConflict \in [Files -> BOOLEAN]
  /\ openThread \in [Files -> BOOLEAN]
  /\ openThreadLookupFailed \in BOOLEAN
  /\ typeCheckFailed \in BOOLEAN
  /\ typeCheckRan = FALSE
  /\ skippedFiles = {}
  /\ reviewedFiles = {}
  /\ refreshFiles = {}

EffectiveMode ==
  IF killSwitchOff THEN "off" ELSE mode

HasSemanticHazard(f) ==
  /\ baseMoved
  /\ (mergeBaseDeltaStatus # "ok" \/ semanticConflict[f])

HasOpenThreadHazard(f) ==
  openThreadLookupFailed \/ openThread[f]

FileTrulySafeToSkip(f) ==
  /\ patchMatch[f]
  /\ ~HasSemanticHazard(f)
  /\ ~HasOpenThreadHazard(f)
  /\ ~typeCheckFailed

FileEligibleToSkip(f) ==
  /\ patchMatch[f]
  /\ (GuardSemanticConflict => ~HasSemanticHazard(f))
  /\ (GuardOpenThreads => ~HasOpenThreadHazard(f))
  /\ (GuardTypeCheck => ~typeCheckFailed)

Evaluate ==
  /\ phase = "init"
  /\ LET effMode == EffectiveMode
         canSkip ==
           \/ effMode = "on"
           \/ (~GuardShadowNoSkip /\ effMode = "shadow")
         wouldSkip == IF canSkip THEN {f \in Files : FileEligibleToSkip(f)} ELSE {}
         kept == Files \ wouldSkip
         refresh == IF PruneSkippedRefresh THEN kept ELSE Files
     IN /\ phase' = "done"
        /\ typeCheckRan' = IF GuardTypeCheck THEN TRUE ELSE (kept # {})
        /\ skippedFiles' = wouldSkip
        /\ reviewedFiles' = kept
        /\ refreshFiles' = refresh
        /\ UNCHANGED <<mode, killSwitchOff, patchMatch, baseMoved,
                       mergeBaseDeltaStatus, semanticConflict, openThread,
                       openThreadLookupFailed, typeCheckFailed>>

Next == Evaluate

Spec == Init /\ [][Next]_vars

\* Safety 1: Never skip a file that is not genuinely safe to skip.
NoUnsafeSkip ==
  phase = "done" => (\A f \in skippedFiles : FileTrulySafeToSkip(f))

\* Safety 2: Shadow mode, off mode, and kill switch must never skip any file.
ShadowAndKillSwitchNeverSkip ==
  (phase = "done" /\ (killSwitchOff \/ mode \in {"off", "shadow"})) =>
    skippedFiles = {}

\* Safety 3: Skipped files must never be included in refreshPaths (prevents
\* ghost-resolving prior comments on skipped files).
NoGhostResolutionOfSkipped ==
  phase = "done" => (refreshFiles \cap skippedFiles = {})

\* Safety 4: verifyCommand (typeCheck) always runs regardless of skips.
TypeCheckAlwaysRuns ==
  phase = "done" => typeCheckRan

====
