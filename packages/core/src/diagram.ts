import type { CallSite, ChangedExport } from "./callsites";
import type { DiffFile } from "./diff";
import type { FileHotspot } from "./hotspots";
import { exportCallSiteKey } from "./prompt";
import type { Finding } from "./types";

export type BlastRadiusInput = {
  readonly files: readonly DiffFile[];
  readonly findings?: readonly Finding[];
  readonly changedExports?: readonly ChangedExport[];
  readonly callSites?: ReadonlyMap<string, readonly CallSite[]>;
  readonly hotspots?: readonly FileHotspot[];
  readonly maxNodes?: number;
};

export type BlastRadiusDiagram = {
  readonly mermaid: string;
  readonly summaryLabel: string;
  readonly fallbackLines: readonly string[];
  readonly shouldAutoOpen: boolean;
  readonly stats: {
    readonly changedFiles: number;
    readonly callerFiles: number;
    readonly highHotspots: number;
    readonly blockerFiles: number;
  };
};

const DEFAULT_MAX_NODES = 14;
const MAX_CALLER_NODES = 5;
const MAX_PACKAGE_SUBGRAPHS = 4;

type FileFindingCounts = {
  blockers: number;
  warnings: number;
  nits: number;
};

type RankedChangedFile = {
  readonly path: string;
  readonly blockers: number;
  readonly warnings: number;
  readonly nits: number;
  readonly hotspot: FileHotspot | undefined;
  readonly hotspotTier: number;
  readonly callerCount: number;
  readonly lineDelta: number;
};

type RankedCallerFile = {
  readonly path: string;
  readonly touchesBlocker: boolean;
  readonly touchesWarningOrHotspot: boolean;
  readonly sourceFileCount: number;
  readonly symbolCount: number;
};

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function patchLineDelta(patch: string | undefined): number {
  if (!patch) return 0;
  let total = 0;
  for (const line of patch.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) total += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) total += 1;
  }
  return total;
}

/**
 * Produce a safe double-quoted Mermaid node or edge label: collapses whitespace,
 * replaces `"` with `'`, strips Mermaid syntax-breaking delimiters, trims, and
 * optionally truncates cleanly.
 */
export function sanitizeMermaidLabel(text: string, maxChars?: number): string {
  const cleaned = text
    .replace(/[\r\n\t]+/g, " ")
    .replace(/"/g, "'")
    .replace(/[<>#`{}[\]()|;]/g, "")
    .replace(/\s+/g, " ")
    .trim();

  if (maxChars === undefined || !Number.isFinite(maxChars)) {
    return cleaned;
  }
  const limit = Math.max(0, Math.floor(maxChars));
  if (limit === 0) return "";
  if (cleaned.length <= limit) return cleaned;
  if (limit <= 3) return cleaned.slice(0, limit);
  return `${cleaned.slice(0, limit - 3).trimEnd()}...`;
}

function compactPath(filePath: string, maxLen = 36): string {
  if (filePath.length <= maxLen) return filePath;
  const parts = filePath.split("/").filter((p) => p.length > 0);
  if (parts.length <= 2) return filePath;
  const tail = parts.slice(-2).join("/");
  const head = parts[0] ?? "";
  const withHead = `${head}/.../${tail}`;
  if (withHead.length <= maxLen) return withHead;
  const tailOnly = `.../${tail}`;
  if (tailOnly.length <= maxLen) return tailOnly;
  const file = parts[parts.length - 1] ?? filePath;
  return `.../${file}`;
}

function topLevelGroup(filePath: string): string {
  const normalized = filePath.replace(/^\.?\//, "");
  const parts = normalized.split("/").filter((p) => p.length > 0);
  if (parts.length <= 1) return "root";
  const first = parts[0] ?? "root";
  const second = parts[1];
  if (
    second &&
    parts.length >= 3 &&
    /^(?:packages|apps|services|libs|crates|modules)$/i.test(first)
  ) {
    return `${first}/${second}`;
  }
  return first;
}

function hotspotTier(hotspot: FileHotspot | undefined): number {
  if (!hotspot) return 0;
  if (hotspot.risk === "high") return 2;
  if (hotspot.risk === "elevated") return 1;
  return 0;
}

function plural(count: number, singular: string, pluralWord?: string): string {
  return `${count} ${count === 1 ? singular : (pluralWord ?? `${singular}s`)}`;
}

/**
 * Build a deterministic, syntax-safe Mermaid blast-radius diagram from a PR
 * diff, findings, changed exports + downstream call sites, and churn hotspots.
 * Returns `undefined` for small clean PRs with fewer than 4 files, 0 downstream
 * callers, and 0 elevated/high hotspots.
 */
export function buildBlastRadiusDiagram(
  input: BlastRadiusInput,
): BlastRadiusDiagram | undefined {
  const uniqueFiles: DiffFile[] = [];
  const seenPaths = new Set<string>();
  for (const file of input.files) {
    if (!file.path || seenPaths.has(file.path)) continue;
    seenPaths.add(file.path);
    uniqueFiles.push(file);
  }
  if (uniqueFiles.length === 0) return undefined;

  const findingsByFile = new Map<string, FileFindingCounts>();
  for (const finding of input.findings ?? []) {
    if (!seenPaths.has(finding.path)) continue;
    let counts = findingsByFile.get(finding.path);
    if (!counts) {
      counts = { blockers: 0, warnings: 0, nits: 0 };
      findingsByFile.set(finding.path, counts);
    }
    if (finding.severity === "blocker") counts.blockers += 1;
    else if (finding.severity === "warning") counts.warnings += 1;
    else counts.nits += 1;
  }

  const hotspotByFile = new Map<string, FileHotspot>();
  for (const h of input.hotspots ?? []) {
    if (seenPaths.has(h.path) && !hotspotByFile.has(h.path)) {
      hotspotByFile.set(h.path, h);
    }
  }

  // Build deduplicated edges: changedFile -> callerFile -> ordered symbol names
  const edgesBySource = new Map<string, Map<string, string[]>>();
  const callersBySource = new Map<string, Set<string>>();
  const sourcesByCaller = new Map<string, Set<string>>();
  const symbolsByCaller = new Map<string, Set<string>>();

  if (input.changedExports && input.callSites) {
    for (const exp of input.changedExports) {
      if (!seenPaths.has(exp.file)) continue;
      const sites =
        input.callSites.get(exportCallSiteKey(exp.file, exp.name)) ??
        input.callSites.get(exp.name);
      if (!sites || sites.length === 0) continue;

      let targetMap = edgesBySource.get(exp.file);
      if (!targetMap) {
        targetMap = new Map<string, string[]>();
        edgesBySource.set(exp.file, targetMap);
      }
      let callerSet = callersBySource.get(exp.file);
      if (!callerSet) {
        callerSet = new Set<string>();
        callersBySource.set(exp.file, callerSet);
      }

      for (const site of sites) {
        if (!site.path || seenPaths.has(site.path)) continue;
        callerSet.add(site.path);

        let symList = targetMap.get(site.path);
        if (!symList) {
          symList = [];
          targetMap.set(site.path, symList);
        }
        if (!symList.includes(exp.name)) {
          symList.push(exp.name);
        }

        let srcSet = sourcesByCaller.get(site.path);
        if (!srcSet) {
          srcSet = new Set<string>();
          sourcesByCaller.set(site.path, srcSet);
        }
        srcSet.add(exp.file);

        let callerSyms = symbolsByCaller.get(site.path);
        if (!callerSyms) {
          callerSyms = new Set<string>();
          symbolsByCaller.set(site.path, callerSyms);
        }
        callerSyms.add(exp.name);
      }
    }
  }

  const allCallerPaths = Array.from(sourcesByCaller.keys());
  let highHotspots = 0;
  let blockerFiles = 0;
  let totalBlockers = 0;
  let totalWarnings = 0;
  let totalFindingFiles = 0;

  const rankedChanged: RankedChangedFile[] = uniqueFiles.map((file) => {
    const counts = findingsByFile.get(file.path);
    const blockers = counts?.blockers ?? 0;
    const warnings = counts?.warnings ?? 0;
    const nits = counts?.nits ?? 0;
    const hotspot = hotspotByFile.get(file.path);
    const tier = hotspotTier(hotspot);

    if (tier > 0) highHotspots += 1;
    if (blockers > 0) blockerFiles += 1;
    totalBlockers += blockers;
    totalWarnings += warnings;
    if (blockers > 0 || warnings > 0 || nits > 0) totalFindingFiles += 1;

    return {
      path: file.path,
      blockers,
      warnings,
      nits,
      hotspot,
      hotspotTier: tier,
      callerCount: callersBySource.get(file.path)?.size ?? 0,
      lineDelta: patchLineDelta(file.patch),
    };
  });

  if (
    uniqueFiles.length < 4 &&
    allCallerPaths.length === 0 &&
    highHotspots === 0
  ) {
    return undefined;
  }

  rankedChanged.sort(
    (a, b) =>
      Number(b.blockers > 0) - Number(a.blockers > 0) ||
      b.blockers - a.blockers ||
      Number(b.warnings > 0) - Number(a.warnings > 0) ||
      b.warnings - a.warnings ||
      b.hotspotTier - a.hotspotTier ||
      (b.hotspot?.score ?? 0) - (a.hotspot?.score ?? 0) ||
      Number(b.callerCount > 0) - Number(a.callerCount > 0) ||
      b.callerCount - a.callerCount ||
      b.lineDelta - a.lineDelta ||
      a.path.localeCompare(b.path),
  );

  const maxNodes =
    input.maxNodes !== undefined && Number.isFinite(input.maxNodes)
      ? Math.max(2, Math.floor(input.maxNodes))
      : DEFAULT_MAX_NODES;

  const callerLimit =
    allCallerPaths.length > 0
      ? Math.min(
          allCallerPaths.length,
          Math.max(1, Math.min(MAX_CALLER_NODES, Math.floor(maxNodes * 0.4))),
        )
      : 0;
  const changedBudget = Math.max(1, maxNodes - callerLimit);
  const hasChangedOverflow =
    rankedChanged.length > changedBudget && changedBudget >= 2;
  const shownChangedCount = hasChangedOverflow
    ? changedBudget - 1
    : Math.min(rankedChanged.length, changedBudget);
  const selectedChanged = rankedChanged.slice(0, shownChangedCount);
  const omittedChangedCount = rankedChanged.length - selectedChanged.length;
  const selectedChangedMap = new Map(selectedChanged.map((f) => [f.path, f]));

  const rankedCallers: RankedCallerFile[] = [];
  for (const callerPath of allCallerPaths) {
    const sources = sourcesByCaller.get(callerPath);
    if (!sources) continue;
    let connectedToSelected = 0;
    let touchesBlocker = false;
    let touchesWarningOrHotspot = false;
    for (const srcPath of sources) {
      const src = selectedChangedMap.get(srcPath);
      if (!src) continue;
      connectedToSelected += 1;
      if (src.blockers > 0) touchesBlocker = true;
      if (src.warnings > 0 || src.hotspotTier > 0) {
        touchesWarningOrHotspot = true;
      }
    }
    if (connectedToSelected === 0) continue;
    rankedCallers.push({
      path: callerPath,
      touchesBlocker,
      touchesWarningOrHotspot,
      sourceFileCount: connectedToSelected,
      symbolCount: symbolsByCaller.get(callerPath)?.size ?? 0,
    });
  }

  rankedCallers.sort(
    (a, b) =>
      Number(b.touchesBlocker) - Number(a.touchesBlocker) ||
      Number(b.touchesWarningOrHotspot) - Number(a.touchesWarningOrHotspot) ||
      b.sourceFileCount - a.sourceFileCount ||
      b.symbolCount - a.symbolCount ||
      a.path.localeCompare(b.path),
  );

  const selectedCallers = rankedCallers.slice(0, callerLimit);

  const fileNodeId = new Map<string, string>();
  const callerNodeId = new Map<string, string>();
  const classBuckets: Record<
    "blocker" | "warning" | "hotspot" | "caller" | "clean",
    string[]
  > = {
    blocker: [],
    warning: [],
    hotspot: [],
    caller: [],
    clean: [],
  };

  const renderChangedNode = (item: RankedChangedFile, idx: number): string => {
    const id = `f${idx}`;
    fileNodeId.set(item.path, id);
    const short = compactPath(item.path, 34);
    let prefix = "";
    let cls: "blocker" | "warning" | "hotspot" | "clean" = "clean";
    if (item.blockers > 0) {
      prefix = item.hotspotTier > 0 ? "🔴 🔥 " : "🔴 ";
      cls = "blocker";
    } else if (item.warnings > 0) {
      prefix = item.hotspotTier > 0 ? "🟡 🔥 " : "🟡 ";
      cls = "warning";
    } else if (item.hotspotTier > 0) {
      prefix = "🔥 ";
      cls = "hotspot";
    }
    classBuckets[cls].push(id);
    const label = sanitizeMermaidLabel(`${prefix}${short}`, 48) || id;
    return `    ${id}["${label}"]`;
  };

  const mermaidLines: string[] = ["flowchart LR"];

  if (selectedCallers.length > 0) {
    mermaidLines.push('  subgraph changed["Changed files"]');
    for (let i = 0; i < selectedChanged.length; i++) {
      const item = selectedChanged[i];
      if (!item) continue;
      mermaidLines.push(renderChangedNode(item, i));
    }
    if (omittedChangedCount > 0) {
      classBuckets.clean.push("g0");
      mermaidLines.push(
        `    g0["+${plural(omittedChangedCount, "more file")}"]`,
      );
    }
    mermaidLines.push("  end");

    mermaidLines.push('  subgraph callers["Downstream callers"]');
    for (let i = 0; i < selectedCallers.length; i++) {
      const caller = selectedCallers[i];
      if (!caller) continue;
      const id = `c${i}`;
      callerNodeId.set(caller.path, id);
      classBuckets.caller.push(id);
      const label =
        sanitizeMermaidLabel(compactPath(caller.path, 34), 44) || id;
      mermaidLines.push(`    ${id}["${label}"]`);
    }
    mermaidLines.push("  end");

    for (const item of selectedChanged) {
      const srcId = fileNodeId.get(item.path);
      const targets = edgesBySource.get(item.path);
      if (!srcId || !targets) continue;
      for (const caller of selectedCallers) {
        const dstId = callerNodeId.get(caller.path);
        const syms = targets.get(caller.path);
        if (!dstId || !syms || syms.length === 0) continue;
        const shownSyms = syms.slice(0, 2).join(", ");
        const extra = syms.length > 2 ? ` +${syms.length - 2}` : "";
        const edgeLabel = sanitizeMermaidLabel(`${shownSyms}${extra}`, 36);
        if (edgeLabel) {
          mermaidLines.push(`  ${srcId} -->|"${edgeLabel}"| ${dstId}`);
        } else {
          mermaidLines.push(`  ${srcId} --> ${dstId}`);
        }
      }
    }
  } else {
    const grouped = new Map<
      string,
      Array<{ readonly item: RankedChangedFile; readonly idx: number }>
    >();
    for (let i = 0; i < selectedChanged.length; i++) {
      const item = selectedChanged[i];
      if (!item) continue;
      const group = topLevelGroup(item.path);
      const list = grouped.get(group);
      if (list) list.push({ item, idx: i });
      else grouped.set(group, [{ item, idx: i }]);
    }

    if (grouped.size >= 2) {
      const sortedGroups = Array.from(grouped.entries()).sort(
        ([keyA, listA], [keyB, listB]) =>
          listB.length - listA.length || keyA.localeCompare(keyB),
      );
      const primaryGroups =
        sortedGroups.length > MAX_PACKAGE_SUBGRAPHS
          ? sortedGroups.slice(0, MAX_PACKAGE_SUBGRAPHS - 1)
          : sortedGroups;
      const overflowGroups =
        sortedGroups.length > MAX_PACKAGE_SUBGRAPHS
          ? sortedGroups.slice(MAX_PACKAGE_SUBGRAPHS - 1)
          : [];

      let sgIdx = 0;
      for (const [groupName, entries] of primaryGroups) {
        const sgLabel = sanitizeMermaidLabel(groupName, 36) || `group-${sgIdx}`;
        mermaidLines.push(`  subgraph pkg${sgIdx}["${sgLabel}"]`);
        for (const entry of entries) {
          mermaidLines.push(renderChangedNode(entry.item, entry.idx));
        }
        mermaidLines.push("  end");
        sgIdx += 1;
      }

      if (overflowGroups.length > 0) {
        mermaidLines.push(`  subgraph pkg${sgIdx}["Other files"]`);
        for (const [, entries] of overflowGroups) {
          for (const entry of entries) {
            mermaidLines.push(renderChangedNode(entry.item, entry.idx));
          }
        }
        mermaidLines.push("  end");
      }

      if (omittedChangedCount > 0) {
        classBuckets.clean.push("g0");
        mermaidLines.push(
          `  g0["+${plural(omittedChangedCount, "more file")}"]`,
        );
      }
    } else {
      mermaidLines.push('  subgraph changed["Changed files"]');
      for (let i = 0; i < selectedChanged.length; i++) {
        const item = selectedChanged[i];
        if (!item) continue;
        mermaidLines.push(renderChangedNode(item, i));
      }
      if (omittedChangedCount > 0) {
        classBuckets.clean.push("g0");
        mermaidLines.push(
          `    g0["+${plural(omittedChangedCount, "more file")}"]`,
        );
      }
      mermaidLines.push("  end");
    }
  }

  mermaidLines.push(
    "  classDef blocker fill:#ffebe9,stroke:#cf222e,stroke-width:2px,color:#24292f",
    "  classDef warning fill:#fff8c5,stroke:#9a6700,stroke-width:2px,color:#24292f",
    "  classDef hotspot fill:#fff1e5,stroke:#bc4c00,stroke-width:2px,stroke-dasharray: 4 2,color:#24292f",
    "  classDef caller fill:#ddf4ff,stroke:#0969da,stroke-width:1.5px,color:#24292f",
    "  classDef clean fill:#f6f8fa,stroke:#57606a,stroke-width:1px,color:#24292f",
  );

  for (const cls of [
    "blocker",
    "warning",
    "hotspot",
    "caller",
    "clean",
  ] as const) {
    const ids = classBuckets[cls];
    if (ids.length > 0) {
      mermaidLines.push(`  class ${ids.join(",")} ${cls}`);
    }
  }

  const stats = {
    changedFiles: uniqueFiles.length,
    callerFiles: allCallerPaths.length,
    highHotspots,
    blockerFiles,
  };

  const shouldAutoOpen =
    stats.blockerFiles > 0 && (stats.callerFiles > 0 || stats.highHotspots > 0);

  const summaryParts = ["Blast radius map", plural(stats.changedFiles, "file")];
  if (stats.callerFiles > 0) {
    summaryParts.push(plural(stats.callerFiles, "caller"));
  }
  if (stats.highHotspots > 0) {
    summaryParts.push(plural(stats.highHotspots, "hotspot"));
  }
  const summaryLabel = summaryParts.join(" · ");

  const fallbackLines: string[] = [];

  if (totalBlockers > 0 || totalWarnings > 0) {
    const findingParts: string[] = [];
    if (totalBlockers > 0) {
      findingParts.push(plural(totalBlockers, "blocker"));
    }
    if (totalWarnings > 0) {
      findingParts.push(plural(totalWarnings, "warning"));
    }
    fallbackLines.push(
      `- **Findings**: ${findingParts.join(", ")} across ${plural(totalFindingFiles, "file")}`,
    );
  }

  const flaggedHotspots = rankedChanged
    .filter((f) => f.hotspotTier > 0 && f.hotspot !== undefined)
    .sort(
      (a, b) =>
        b.hotspotTier - a.hotspotTier ||
        (b.hotspot?.score ?? 0) - (a.hotspot?.score ?? 0) ||
        a.path.localeCompare(b.path),
    );
  if (flaggedHotspots.length > 0) {
    const items = flaggedHotspots.slice(0, 3).map((f) => {
      const h = f.hotspot;
      return h
        ? `\`${f.path}\` (${h.risk}, ${h.commits}c/${h.fixCommits}f/${h.revertCommits}r)`
        : `\`${f.path}\``;
    });
    const more =
      flaggedHotspots.length > 3
        ? ` (+${flaggedHotspots.length - 3} more)`
        : "";
    fallbackLines.push(`- **Hotspots**: ${items.join(", ")}${more}`);
  }

  const fallbackEdges: string[] = [];
  for (const item of rankedChanged) {
    const targets = edgesBySource.get(item.path);
    if (!targets) continue;
    for (const [callerPath, syms] of targets) {
      const symText = syms
        .slice(0, 2)
        .map((s) => `\`${s}\``)
        .join(", ");
      const extra = syms.length > 2 ? ` +${syms.length - 2}` : "";
      fallbackEdges.push(
        `\`${item.path}\` -> \`${callerPath}\` (${symText}${extra})`,
      );
    }
  }
  if (fallbackEdges.length > 0) {
    const shown = fallbackEdges.slice(0, 4).join("; ");
    const more =
      fallbackEdges.length > 4 ? ` (+${fallbackEdges.length - 4} more)` : "";
    fallbackLines.push(`- **Downstream callers**: ${shown}${more}`);
  }

  if (fallbackLines.length === 0) {
    const groups = Array.from(
      new Set(uniqueFiles.map((f) => topLevelGroup(f.path))),
    ).sort((a, b) => a.localeCompare(b));
    const shownGroups = groups
      .slice(0, 4)
      .map((g) => `\`${g}\``)
      .join(", ");
    const extraGroups =
      groups.length > 4 ? ` (+${groups.length - 4} more)` : "";
    fallbackLines.push(
      `- **Scope**: ${plural(stats.changedFiles, "changed file")} across ${shownGroups}${extraGroups}`,
    );
  }

  return {
    mermaid: mermaidLines.join("\n"),
    summaryLabel,
    fallbackLines,
    shouldAutoOpen,
    stats,
  };
}

/**
 * Render a `BlastRadiusDiagram` as a collapsible GitHub Markdown `<details>`
 * drawer containing the Mermaid block and plain-text fallback bullets.
 */
export function renderBlastRadiusDrawer(diagram: BlastRadiusDiagram): string {
  const openAttr = diagram.shouldAutoOpen ? " open" : "";
  const lines = [
    `<details${openAttr}>`,
    `<summary>${escapeHtml(diagram.summaryLabel)}</summary>`,
    "",
    "```mermaid",
    diagram.mermaid,
    "```",
  ];
  if (diagram.fallbackLines.length > 0) {
    lines.push("", ...diagram.fallbackLines);
  }
  lines.push("", "</details>");
  return lines.join("\n");
}
