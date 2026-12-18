import { spawn } from "node:child_process";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { createRequire } from "node:module";
import {
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";

import {
  parseSync,
  visitorKeys,
  type BindingPattern,
  type BindingRestElement,
  type ExportAllDeclaration,
  type ExportDefaultDeclaration,
  type ExportNamedDeclaration,
  type Function as OxcFunction,
  type ImportDeclaration,
  type Program,
  type VariableDeclarator,
} from "oxc-parser";

import type { DiffFile } from "./diff";
import { minimalToolEnv } from "./env";
import {
  collectNonTsJsFunctions,
  nonTsJsFunctionDeclaration,
  type SourceFunctionSpan,
} from "./source-functions";

/** An exported value the diff touches. Class members use `Class.method` names. */
export type ChangedExport = {
  readonly name: string;
  readonly file: string;
  readonly defaultClass?: true;
};

/**
 * Exported value declarations across TS/JS, Elixir, Rust, Python, and Go.
 * Intentionally skips TS type/interface declarations (handled by the compiler).
 */
const VALUE_DECL =
  /export\s+(?:default\s+)?(?:async\s+)?(?:function\*?|const|let|var|class|enum)\s+([A-Za-z_$][\w$]*)|^\s*def(?:macro)?\s+([a-z][\w?!]*)|^\s*pub(?:\([^)]*\))?\s+(?:async\s+)?fn\s+([a-z_][\w]*)|^\s*func\s+(?:\([^)]*\)\s*)?([A-Z][\w]*)\s*\(/;

const REEXPORT_DECL = /^\s*export\s+(?!type\b)\{([^}]+)\}/;

const SKIP_REEXPORT = new Set(["default", "type"]);
const SKIP_EXPORTS = new Set([
  "setUp",
  "tearDown",
  "setUpClass",
  "tearDownClass",
]);
const GENERIC_METHODS = new Set(
  (
    "get set has add run map init open read next done stop call bind keys size push pop load save " +
    "send trim sort find fill copy test exec emit join free drop hash into from clone close write " +
    "reset clear start flush parse build apply fetch check match count slice split merge print " +
    "debug error render toString valueOf toJSON equals dispose destroy constructor"
  ).split(" "),
);

const TS_JS_EXT = /\.(?:[cm]?[jt]sx?)$/i;

function isGenericMethod(name: string): boolean {
  return name.length < 4 || GENERIC_METHODS.has(name);
}

function isTsJsFile(filePath: string): boolean {
  return TS_JS_EXT.test(filePath);
}

type AstNode = {
  readonly type: string;
  readonly start?: number;
  readonly end?: number;
  readonly [key: string]: unknown;
};

function isAstNode(value: unknown): value is AstNode {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { type?: unknown }).type === "string"
  );
}

function buildLineStarts(source: string): number[] {
  const starts: number[] = [0];
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 0x0a) {
      starts.push(i + 1);
    }
  }
  return starts;
}

/** Convert a 0-based UTF-16 offset into a 1-based line number. */
function offsetToLine(lineStarts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((lineStarts[mid] ?? 0) <= offset) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return lo + 1;
}

function collectPatternNames(
  pattern: BindingPattern | BindingRestElement,
  out: string[],
): void {
  switch (pattern.type) {
    case "Identifier":
      out.push(pattern.name);
      break;
    case "ObjectPattern":
      for (const prop of pattern.properties) {
        if (prop.type === "RestElement") {
          collectPatternNames(prop.argument, out);
        } else {
          collectPatternNames(prop.value, out);
        }
      }
      break;
    case "ArrayPattern":
      for (const elem of pattern.elements) {
        if (elem) collectPatternNames(elem, out);
      }
      break;
    case "AssignmentPattern":
      collectPatternNames(pattern.left, out);
      break;
    case "RestElement":
      collectPatternNames(pattern.argument, out);
      break;
  }
}

function moduleExportName(node: {
  readonly type: string;
  readonly name?: string;
  readonly value?: unknown;
}): string | undefined {
  if (node.type === "Identifier" && typeof node.name === "string") {
    return node.name;
  }
  if (node.type === "Literal" && typeof node.value === "string") {
    return node.value;
  }
  return undefined;
}

function collectExportsFromBody(
  body: readonly AstNode[],
  includeTypes: boolean,
  out: string[],
): void {
  for (const stmt of body) {
    if (stmt.type === "ExportNamedDeclaration") {
      const declaration = stmt["declaration"];
      if (
        isAstNode(declaration) &&
        declaration.type === "TSModuleDeclaration"
      ) {
        const id = declaration["id"];
        if (
          declaration["global"] !== true &&
          declaration["kind"] !== "global" &&
          isAstNode(id) &&
          id.type === "Identifier" &&
          typeof id["name"] === "string"
        ) {
          out.push(id["name"]);
        }
        collectModuleDeclExports(declaration, includeTypes, out);
      } else {
        collectNamedExport(
          stmt as unknown as ExportNamedDeclaration,
          includeTypes,
          out,
        );
      }
    } else if (stmt.type === "ExportDefaultDeclaration") {
      collectDefaultExport(stmt as unknown as ExportDefaultDeclaration, out);
    } else if (stmt.type === "ExportAllDeclaration") {
      collectAllExport(
        stmt as unknown as ExportAllDeclaration,
        includeTypes,
        out,
      );
    } else if (stmt.type === "TSModuleDeclaration") {
      collectModuleDeclExports(stmt, includeTypes, out);
    }
  }
}

function collectModuleDeclExports(
  mod: AstNode,
  includeTypes: boolean,
  out: string[],
): void {
  const nested = mod["body"];
  if (!isAstNode(nested)) return;
  if (nested.type === "TSModuleBlock") {
    const childBody = nested["body"];
    if (Array.isArray(childBody)) {
      collectExportsFromBody(childBody.filter(isAstNode), includeTypes, out);
    }
  } else if (nested.type === "TSModuleDeclaration") {
    collectModuleDeclExports(nested, includeTypes, out);
  }
}

function collectExportsFromProgram(
  program: Program,
  includeTypes: boolean,
): string[] {
  const names: string[] = [];
  collectExportsFromBody(
    program.body as unknown as AstNode[],
    includeTypes,
    names,
  );
  return names;
}

function collectNamedExport(
  node: ExportNamedDeclaration,
  includeTypes: boolean,
  out: string[],
): void {
  const decl = node.declaration;
  if (decl) {
    if (
      node.exportKind === "type" &&
      !includeTypes &&
      (decl.type === "TSTypeAliasDeclaration" ||
        decl.type === "TSInterfaceDeclaration")
    ) {
      return;
    }
    switch (decl.type) {
      case "FunctionDeclaration":
      case "TSDeclareFunction":
      case "ClassDeclaration":
      case "TSEnumDeclaration":
        if (decl.id?.name) out.push(decl.id.name);
        break;
      case "TSTypeAliasDeclaration":
      case "TSInterfaceDeclaration":
        if (includeTypes && decl.id.name) out.push(decl.id.name);
        break;
      case "VariableDeclaration":
        for (const declarator of decl.declarations) {
          collectPatternNames(declarator.id, out);
        }
        break;
      default:
        break;
    }
    return;
  }
  if (node.exportKind === "type" && !includeTypes) return;
  for (const spec of node.specifiers) {
    if (spec.exportKind === "type" && !includeTypes) continue;
    const exported = moduleExportName(spec.exported);
    if (exported && !SKIP_REEXPORT.has(exported)) {
      out.push(exported);
    }
  }
}

function collectDefaultExport(
  node: ExportDefaultDeclaration,
  out: string[],
): void {
  const decl = node.declaration;
  if (
    (decl.type === "FunctionDeclaration" || decl.type === "ClassDeclaration") &&
    decl.id?.name
  ) {
    out.push(decl.id.name);
  } else if (decl.type === "Identifier") {
    out.push(decl.name);
  }
}

function collectAllExport(
  node: ExportAllDeclaration,
  includeTypes: boolean,
  out: string[],
): void {
  if (node.exportKind === "type" && !includeTypes) return;
  if (node.exported) {
    const exported = moduleExportName(node.exported);
    if (exported && !SKIP_REEXPORT.has(exported)) {
      out.push(exported);
    }
  }
}

/**
 * Append closing delimiters for any unclosed `()`, `[]`, or `{}` in a diff
 * fragment while skipping string literals and comments.
 */
function closeOpenDelimiters(code: string): string {
  const stack: string[] = [];
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    const next = code[i + 1];
    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "\\") i += 1;
      else if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === "\\") i += 1;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inTemplate) {
      if (ch === "\\") i += 1;
      else if (ch === "`") inTemplate = false;
      continue;
    }
    if (ch === "/" && next === "/") {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "`") {
      inTemplate = true;
      continue;
    }
    if (ch === "{") stack.push("}");
    else if (ch === "(") stack.push(")");
    else if (ch === "[") stack.push("]");
    else if (ch === "}" || ch === ")" || ch === "]") {
      if (stack[stack.length - 1] === ch) {
        stack.pop();
      }
    }
  }

  if (stack.length === 0) return code;
  return `${code}\n${stack.reverse().join("")}`;
}

/**
 * Split a diff fragment into candidate `export ...` chunks starting at lines
 * that begin with `export` outside of block comments and template literals.
 */
function splitExportChunks(code: string): string[] {
  const lines = code.split("\n");
  const startIndices: number[] = [];
  let inBlockComment = false;
  let inTemplate = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (!inBlockComment && !inTemplate && /^\s*export\b/.test(line)) {
      startIndices.push(i);
    }
    let inSingle = false;
    let inDouble = false;
    for (let j = 0; j < line.length; j++) {
      const ch = line[j];
      const next = line[j + 1];
      if (inBlockComment) {
        if (ch === "*" && next === "/") {
          inBlockComment = false;
          j += 1;
        }
        continue;
      }
      if (inSingle) {
        if (ch === "\\") j += 1;
        else if (ch === "'") inSingle = false;
        continue;
      }
      if (inDouble) {
        if (ch === "\\") j += 1;
        else if (ch === '"') inDouble = false;
        continue;
      }
      if (inTemplate) {
        if (ch === "\\") j += 1;
        else if (ch === "`") inTemplate = false;
        continue;
      }
      if (ch === "/" && next === "/") break;
      if (ch === "/" && next === "*") {
        inBlockComment = true;
        j += 1;
        continue;
      }
      if (ch === "'") inSingle = true;
      else if (ch === '"') inDouble = true;
      else if (ch === "`") inTemplate = true;
    }
  }

  if (startIndices.length === 0) return [];
  const chunks: string[] = [];
  for (let idx = 0; idx < startIndices.length; idx++) {
    const start = startIndices[idx] ?? 0;
    const end = startIndices[idx + 1] ?? lines.length;
    chunks.push(lines.slice(start, end).join("\n"));
  }
  return chunks;
}

function tryParseTsJsExports(
  filePath: string,
  code: string,
  includeTypes: boolean,
): string[] | null {
  const direct = parseSync(filePath, code, { sourceType: "unambiguous" });
  if (direct.errors.length === 0) {
    return collectExportsFromProgram(direct.program, includeTypes);
  }
  const balanced = closeOpenDelimiters(code);
  if (balanced !== code) {
    const closed = parseSync(filePath, balanced, { sourceType: "unambiguous" });
    if (closed.errors.length === 0) {
      return collectExportsFromProgram(closed.program, includeTypes);
    }
  }
  return null;
}

/**
 * Extract exported declaration names from a TS/JS/JSX/TSX source string using
 * `oxc-parser`. Returns `null` when the source cannot be parsed cleanly.
 */
export function extractTsJsExports(
  filePath: string,
  source: string,
  options?: { readonly includeTypes?: boolean },
): string[] | null {
  return tryParseTsJsExports(filePath, source, options?.includeTypes ?? false);
}

function extractRegexExportsFromLine(text: string): string[] {
  const m = VALUE_DECL.exec(text);
  const name = m ? (m[1] ?? m[2] ?? m[3] ?? m[4]) : undefined;
  if (name) return [name];
  const reexport = REEXPORT_DECL.exec(text);
  if (!reexport?.[1]) return [];
  const out: string[] = [];
  for (const item of reexport[1].split(",")) {
    const trimmed = item.trim();
    if (!trimmed || trimmed.startsWith("type ")) continue;
    const parts = trimmed.split(/\s+as\s+/);
    const exported = (parts[1] ?? parts[0] ?? "").trim();
    if (/^[A-Za-z_$][\w$]*$/.test(exported) && !SKIP_REEXPORT.has(exported)) {
      out.push(exported);
    }
  }
  return out;
}

function extractTsJsExportsFromSnippet(
  filePath: string,
  snippet: string,
  includeTypes: boolean,
): string[] {
  if (!snippet.trim()) return [];
  const whole = tryParseTsJsExports(filePath, snippet, includeTypes);
  if (whole !== null) return whole;

  const out: string[] = [];
  for (const chunk of splitExportChunks(snippet)) {
    const parsed = tryParseTsJsExports(filePath, chunk, includeTypes);
    if (parsed !== null) {
      out.push(...parsed);
      continue;
    }
    // Fall back to line-based regex only for genuinely unparseable syntax fragments.
    for (const line of chunk.split("\n")) {
      out.push(...extractRegexExportsFromLine(line));
    }
  }
  return out;
}

type DiffHunk = {
  readonly headerText: string;
  readonly leftLines: string[];
  readonly rightLines: string[];
  readonly rightStart: number | undefined;
  readonly changedRightLines: number[];
  readonly deletions: { afterLine: number; firstContent: string }[];
};

function splitPatchHunks(patch: string): DiffHunk[] {
  const hunks: DiffHunk[] = [];
  let current: DiffHunk | undefined;
  let firstDeletedContent: string | undefined;
  let deletionAfterLine: number | undefined;
  const finishChange = (): void => {
    if (
      current?.rightStart !== undefined &&
      deletionAfterLine !== undefined &&
      firstDeletedContent !== undefined
    ) {
      current.deletions.push({
        afterLine: deletionAfterLine,
        firstContent: firstDeletedContent,
      });
    }
    firstDeletedContent = undefined;
    deletionAfterLine = undefined;
  };

  for (const line of patch.split("\n")) {
    if (line.startsWith("@@")) {
      finishChange();
      const header = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
      current = {
        headerText: line.replace(/^@@[^@]*@@\s*/, ""),
        leftLines: [],
        rightLines: [],
        rightStart: header
          ? Number(header[1]) + Number(header[2] === "0")
          : undefined,
        changedRightLines: [],
        deletions: [],
      };
      hunks.push(current);
      continue;
    }
    if (!current) {
      if (/^[+\- ]/.test(line)) {
        current = {
          headerText: "",
          leftLines: [],
          rightLines: [],
          rightStart: undefined,
          changedRightLines: [],
          deletions: [],
        };
        hunks.push(current);
      } else {
        continue;
      }
    }
    if (line.startsWith("+")) {
      if (current.rightStart !== undefined) {
        current.changedRightLines.push(
          current.rightStart + current.rightLines.length,
        );
      }
      current.rightLines.push(line.slice(1));
    } else if (line.startsWith("-")) {
      const content = line.slice(1);
      if (deletionAfterLine === undefined && current.rightStart !== undefined) {
        deletionAfterLine = current.rightStart + current.rightLines.length;
      }
      if (!firstDeletedContent) firstDeletedContent = content.trim();
      current.leftLines.push(content);
    } else if (line === "" || line.startsWith(" ")) {
      finishChange();
      const content = line.slice(1);
      current.leftLines.push(content);
      current.rightLines.push(content);
    }
  }
  finishChange();

  return hunks;
}

function collectChangedTsJsExports(
  parsed: ParsedTsJsFile,
  changedLines: ReadonlySet<number>,
  deletions: ReadonlyMap<number, string>,
  push: (name: string, defaultClass?: true) => void,
): void {
  const overlaps = (
    node: { readonly start: number; readonly end: number },
    allowTrailingDeletion = false,
  ): boolean => {
    const start = offsetToLine(parsed.lineStarts, node.start);
    const end = offsetToLine(
      parsed.lineStarts,
      Math.max(node.start, node.end - 1),
    );
    for (let line = start; line <= end; line++) {
      if (changedLines.has(line) || (line > start && deletions.has(line))) {
        return true;
      }
    }
    const trailingDeletion = allowTrailingDeletion && deletions.get(end + 1);
    if (
      !trailingDeletion ||
      /^(?:export|import|(?:async\s+)?function|class|const|let|var)\b/.test(
        trailingDeletion,
      )
    )
      return false;
    // An expression can end at the last surviving token before a deletion.
    // Braces and semicolons already terminate the declaration at this boundary.
    const lastLine = parsed.lines[end - 1] ?? "";
    const endColumn = node.end - (parsed.lineStarts[end - 1] ?? 0);
    return (
      !/[};]/.test(lastLine[endColumn - 1] ?? "") &&
      !lastLine.slice(endColumn).trimStart().startsWith(";")
    );
  };

  const exportedLocals = new Map<string, Set<string>>();
  const defaultLocals = new Set<string>();
  const addLocalExport = (local: string, exported: string): void => {
    const aliases = exportedLocals.get(local) ?? new Set<string>();
    if (exported === "default") defaultLocals.add(local);
    aliases.add(exported === "default" ? local : exported);
    exportedLocals.set(local, aliases);
  };
  for (const stmt of parsed.program.body) {
    if (
      stmt.type === "ExportNamedDeclaration" &&
      !stmt.source &&
      stmt.exportKind !== "type"
    ) {
      for (const spec of stmt.specifiers) {
        const local = moduleExportName(spec.local);
        const exported = moduleExportName(spec.exported);
        if (local && exported && spec.exportKind !== "type") {
          addLocalExport(local, exported);
        }
      }
    } else if (
      stmt.type === "ExportDefaultDeclaration" &&
      stmt.declaration.type === "Identifier"
    ) {
      addLocalExport(stmt.declaration.name, "default");
    }
  }

  for (const stmt of parsed.program.body) {
    const direct =
      stmt.type === "ExportNamedDeclaration" ||
      stmt.type === "ExportDefaultDeclaration";
    const decl = direct ? stmt.declaration : stmt;
    const exportedNames = (name: string): Iterable<string> =>
      direct ? [name] : (exportedLocals.get(name) ?? []);
    if (
      decl?.type === "FunctionDeclaration" ||
      decl?.type === "ClassDeclaration"
    ) {
      const names = new Set(decl.id ? exportedNames(decl.id.name) : []);
      if (names.size === 0 && !direct) continue;
      if (!overlaps(stmt)) continue;
      if (direct && decl.type === "ClassDeclaration" && decl.id) {
        for (const alias of exportedLocals.get(decl.id.name) ?? [])
          names.add(alias);
      }
      for (const name of names) push(name);
      if (decl.type === "ClassDeclaration") {
        for (const member of decl.body.body) {
          if (
            member.type !== "MethodDefinition" ||
            member.kind === "constructor" ||
            member.computed ||
            member.accessibility === "private" ||
            member.accessibility === "protected" ||
            !overlaps(member)
          )
            continue;
          const key = member.key;
          const name =
            key.type === "Identifier" || key.type === "Literal"
              ? moduleExportName(key)
              : undefined;
          if (
            name &&
            (names.size > 1 || !isGenericMethod(name)) &&
            !SKIP_EXPORTS.has(name) &&
            /^[$_\p{ID_Start}][$\u200C\u200D\p{ID_Continue}]*$/u.test(name)
          ) {
            for (const owner of names.size > 0 ? names : ["default"]) {
              const defaultClass =
                !decl.id ||
                (owner === decl.id.name &&
                  (stmt.type === "ExportDefaultDeclaration" ||
                    defaultLocals.has(owner)));
              push(`${owner}.${name}`, defaultClass ? true : undefined);
            }
          }
        }
      }
    } else if (decl?.type === "VariableDeclaration") {
      for (const binding of decl.declarations) {
        if (!overlaps(binding, true)) continue;
        const names: string[] = [];
        collectPatternNames(binding.id, names);
        for (const name of names) {
          for (const exported of exportedNames(name)) push(exported);
        }
      }
    } else if (
      (direct ||
        stmt.type === "ExportAllDeclaration" ||
        stmt.type === "TSModuleDeclaration") &&
      overlaps(stmt)
    ) {
      const names: string[] = [];
      collectExportsFromBody([stmt as unknown as AstNode], false, names);
      for (const name of names) push(name);
    }
  }
}

function extractFileExports(
  f: DiffFile,
  parsed?: ParsedTsJsFile | null,
): ChangedExport[] {
  if (TEST_PATH.test(f.path) || !f.patch) return [];
  const out: ChangedExport[] = [];
  const seen = new Set<string>();
  const push = (name: string, defaultClass?: true): void => {
    if (SKIP_EXPORTS.has(name) || seen.has(name)) return;
    seen.add(name);
    out.push(
      defaultClass
        ? { name, file: f.path, defaultClass }
        : { name, file: f.path },
    );
  };

  if (isTsJsFile(f.path)) {
    const hunks = splitPatchHunks(f.patch);
    for (const hunk of hunks) {
      const rightExports = extractTsJsExportsFromSnippet(
        f.path,
        hunk.rightLines.join("\n"),
        false,
      );
      const leftExports = extractTsJsExportsFromSnippet(
        f.path,
        hunk.leftLines.join("\n"),
        false,
      );
      if (parsed && hunk.deletions.length > 0) {
        // The HEAD AST handles surviving declarations. The old side still
        // identifies removed or renamed exports without tagging hunk context.
        const surviving = new Set(rightExports);
        for (const name of leftExports) {
          if (!surviving.has(name)) push(name);
        }
        continue;
      }
      if (hunk.headerText) {
        for (const name of extractTsJsExportsFromSnippet(
          f.path,
          hunk.headerText,
          false,
        )) {
          push(name);
        }
      }
      for (const name of rightExports) push(name);
      for (const name of leftExports) push(name);
    }
    if (parsed) {
      const changedLines = new Set(
        hunks.flatMap((hunk) => hunk.changedRightLines),
      );
      const deletions = new Map<number, string>();
      for (const hunk of hunks) {
        for (const { afterLine, firstContent } of hunk.deletions) {
          if (firstContent) deletions.set(afterLine, firstContent);
        }
      }
      if (changedLines.size > 0 || deletions.size > 0)
        collectChangedTsJsExports(parsed, changedLines, deletions, push);
    }
    return out;
  }

  for (const line of f.patch.split("\n")) {
    let text: string | undefined;
    if (line.startsWith("@@")) text = line.replace(/^@@[^@]*@@\s*/, "");
    else if (/^[+\- ]/.test(line)) text = line.slice(1);
    if (!text) continue;
    for (const name of extractRegexExportsFromLine(text)) {
      push(name);
    }
  }
  return out;
}

/**
 * Exported values the diff touches, including TS/JS function and class spans
 * when the head checkout is available. Inspect both sides of the patch to
 * retain deleted and renamed exports.
 */
export function changedExports(
  files: readonly DiffFile[],
  cache?: CallSitesCache,
  opts?: { readonly workdir?: string },
): ChangedExport[] {
  const out: ChangedExport[] = [];
  const seen = new Set<string>();
  const root = canonicalCheckout(opts?.workdir);
  const parsedFiles = cache?.parsedFiles ?? new Map<string, CachedFile>();
  for (const f of files) {
    if (TEST_PATH.test(f.path) || !f.patch) continue;
    const cacheKey = `${root ?? ""}\0${f.path}\0${f.patch}`;
    let fileExports = cache?.changedExportsByFile.get(cacheKey);
    if (!fileExports) {
      const parsed =
        root && isTsJsFile(f.path)
          ? checkoutFile(parsedFiles, root, f.path)?.parsed
          : undefined;
      fileExports = extractFileExports(f, parsed);
      cache?.changedExportsByFile.set(cacheKey, fileExports);
    }
    for (const exp of fileExports) {
      const key = `${exp.file}\0${exp.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(exp);
    }
  }
  return out;
}

export type CallSite = {
  readonly path: string;
  readonly line: number;
  readonly text: string;
  /** Up to four non-blank source lines before `line`, so a wrapper call such as `withProgress(` is visible without opening the file. */
  readonly context?: readonly string[];
};

const SOURCE_GLOBS = [
  "*.ts",
  "*.tsx",
  "*.mts",
  "*.cts",
  "*.js",
  "*.jsx",
  "*.mjs",
  "*.cjs",
  "*.ex",
  "*.exs",
  "*.rs",
  "*.py",
  "*.go",
];
/** Files that mark a package root; callers of a package's exports live inside it. */
const PACKAGE_MARKERS = [
  "package.json",
  "mix.exs",
  "go.mod",
  "Cargo.toml",
  "pyproject.toml",
];
const EXCLUDE_DIRS = [
  "node_modules",
  "dist",
  "build",
  ".git",
  "coverage",
  "target",
  "_build",
  "deps",
  ".next",
  ".venv",
  "vendor",
  ".turbo",
  "out",
  ".worktrees",
];
/** Test code calls everything and breaks nothing at runtime; it only crowds out real callers. */
const TEST_PATH =
  /(^|\/)(tests?|__tests__|e2e)\/|\.(test|spec|e2e)\.[cm]?[jt]sx?$|_(test|tests)\.(exs|go|py|rs)$|(^|\/)test[_-][^/]*\.py$/;

/**
 * The nearest ancestor of `file` (relative to `cwd`) that holds a
 * package.json, or "" for the whole checkout. Callers of a package's exports
 * live in that package; grepping wider drags in same-named functions from
 * unrelated packages.
 */
export function packageRoot(cwd: string, file: string): string {
  let dir = dirname(file);
  while (dir !== "." && dir !== "/" && dir !== "") {
    if (PACKAGE_MARKERS.some((m) => existsSync(join(cwd, dir, m)))) return dir;
    dir = dirname(dir);
  }
  return "";
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function symbolRe(name: string): RegExp {
  const escaped = escapeRe(name);
  const tail = /[?!]$/.test(name) ? "(?![\\w?!])" : "\\b";
  return new RegExp(`\\b${escaped}${tail}`);
}

function matchesCode(text: string, pattern: RegExp): boolean {
  if (!pattern.test(text)) return false;
  const trimmed = text.trimStart();
  if (/^(\/\/|\*|\/\*|#)/.test(trimmed)) return false;
  const stripped = text.replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '""');
  return pattern.test(stripped);
}

type EnclosingSpan = {
  readonly name: string;
  readonly startLine: number;
  readonly endLine: number;
};

type ParsedTsJsFile = {
  readonly program: Program;
  readonly lines: readonly string[];
  readonly lineStarts: readonly number[];
  readonly importLines: ReadonlySet<number>;
  readonly importedNames: ReadonlySet<string>;
  readonly topLevelAliases: ReadonlyMap<string, ReadonlySet<string>>;
  readonly namespaceBindings: ReadonlySet<string>;
  readonly enclosingFns: readonly EnclosingSpan[];
};

function isRequireExpression(node: unknown): boolean {
  if (!isAstNode(node)) return false;
  if (node.type === "CallExpression") {
    const callee = node["callee"];
    return (
      isAstNode(callee) &&
      callee.type === "Identifier" &&
      callee["name"] === "require"
    );
  }
  if (node.type === "MemberExpression") {
    return isRequireExpression(node["object"]);
  }
  return false;
}

function isDynamicImportExpression(node: unknown): boolean {
  if (!isAstNode(node)) return false;
  if (node.type === "ImportExpression") return true;
  if (node.type === "AwaitExpression") {
    return isDynamicImportExpression(node["argument"]);
  }
  if (node.type === "ParenthesizedExpression") {
    return isDynamicImportExpression(node["expression"]);
  }
  if (node.type === "MemberExpression") {
    return isDynamicImportExpression(node["object"]);
  }
  return false;
}

function addLocalAlias(
  map: Map<string, Set<string>>,
  localName: string,
  exportedName: string,
): void {
  if (!localName || !exportedName || localName === exportedName) return;
  let set = map.get(localName);
  if (!set) {
    set = new Set<string>();
    map.set(localName, set);
  }
  set.add(exportedName);
}

function collectObjectPatternAliases(
  pattern: VariableDeclarator["id"],
  outNames: Set<string>,
  localToExported: Map<string, Set<string>>,
): void {
  if (pattern.type !== "ObjectPattern") return;
  for (const prop of pattern.properties) {
    if (
      prop.type === "Property" &&
      !prop.computed &&
      (prop.key.type === "Identifier" || prop.key.type === "Literal")
    ) {
      const keyName = moduleExportName(prop.key);
      if (!keyName) continue;
      outNames.add(keyName);
      if (prop.value.type === "Identifier") {
        addLocalAlias(localToExported, prop.value.name, keyName);
      } else if (
        prop.value.type === "AssignmentPattern" &&
        prop.value.left.type === "Identifier"
      ) {
        addLocalAlias(localToExported, prop.value.left.name, keyName);
      }
    }
  }
}

function collectNamespaceMembers(
  node: AstNode,
  namespaces: ReadonlySet<string>,
  outNames: Set<string>,
): void {
  if (namespaces.size === 0) return;
  if (
    node.type === "MemberExpression" &&
    !node["computed"] &&
    isAstNode(node["object"]) &&
    node["object"].type === "Identifier" &&
    typeof node["object"]["name"] === "string" &&
    namespaces.has(node["object"]["name"]) &&
    isAstNode(node["property"]) &&
    node["property"].type === "Identifier" &&
    typeof node["property"]["name"] === "string"
  ) {
    outNames.add(node["property"]["name"]);
  } else if (
    node.type === "JSXMemberExpression" &&
    isAstNode(node["object"]) &&
    node["object"].type === "JSXIdentifier" &&
    typeof node["object"]["name"] === "string" &&
    namespaces.has(node["object"]["name"]) &&
    isAstNode(node["property"]) &&
    node["property"].type === "JSXIdentifier" &&
    typeof node["property"]["name"] === "string"
  ) {
    outNames.add(node["property"]["name"]);
  } else if (node.type === "VariableDeclarator") {
    const decl = node as unknown as VariableDeclarator;
    if (
      decl.id.type === "ObjectPattern" &&
      decl.init?.type === "Identifier" &&
      namespaces.has(decl.init.name)
    ) {
      collectObjectPatternAliases(decl.id, outNames, new Map());
    }
  }
  const keys = visitorKeys[node.type];
  if (!keys) return;
  for (const key of keys) {
    const child = node[key];
    if (Array.isArray(child)) {
      for (const elem of child) {
        if (isAstNode(elem)) {
          collectNamespaceMembers(elem, namespaces, outNames);
        }
      }
    } else if (isAstNode(child)) {
      collectNamespaceMembers(child, namespaces, outNames);
    }
  }
}

function addLineSpan(
  set: Set<number>,
  lineStarts: readonly number[],
  start: number | undefined,
  end: number | undefined,
): void {
  if (start === undefined || end === undefined) return;
  const first = offsetToLine(lineStarts, start);
  const last = offsetToLine(lineStarts, Math.max(start, end - 1));
  for (let line = first; line <= last; line++) {
    set.add(line);
  }
}

function collectRequireBindingNames(
  decl: VariableDeclarator,
  out: Set<string>,
  localToExported: Map<string, Set<string>>,
): void {
  const bound: string[] = [];
  collectPatternNames(decl.id, bound);
  for (const n of bound) out.add(n);

  collectObjectPatternAliases(decl.id, out, localToExported);

  if (
    decl.init &&
    decl.init.type === "MemberExpression" &&
    !decl.init.computed &&
    decl.init.property.type === "Identifier"
  ) {
    out.add(decl.init.property.name);
    if (decl.id.type === "Identifier") {
      addLocalAlias(localToExported, decl.id.name, decl.init.property.name);
    }
  }
}

function collectImportInfo(
  program: Program,
  lineStarts: readonly number[],
): {
  readonly importLines: Set<number>;
  readonly importedNames: Set<string>;
  readonly topLevelAliases: Map<string, Set<string>>;
  readonly namespaceBindings: Set<string>;
} {
  const importLines = new Set<number>();
  const importedNames = new Set<string>();
  const namespaceBindings = new Set<string>();
  const topLevelAliases = new Map<string, Set<string>>();

  for (const stmt of program.body) {
    if (stmt.type === "ImportDeclaration") {
      addLineSpan(importLines, lineStarts, stmt.start, stmt.end);
      collectImportDeclNames(
        stmt,
        importedNames,
        namespaceBindings,
        topLevelAliases,
      );
    } else if (stmt.type === "TSImportEqualsDeclaration") {
      addLineSpan(importLines, lineStarts, stmt.start, stmt.end);
      const local = (stmt as unknown as AstNode)["id"];
      if (isAstNode(local) && typeof local["name"] === "string") {
        importedNames.add(local["name"]);
        namespaceBindings.add(local["name"]);
      }
    } else if (stmt.type === "ExportNamedDeclaration" && !stmt.declaration) {
      addLineSpan(importLines, lineStarts, stmt.start, stmt.end);
      if (stmt.source) {
        for (const spec of stmt.specifiers) {
          const local = moduleExportName(spec.local);
          const exported = moduleExportName(spec.exported);
          if (local) importedNames.add(local);
          if (exported) importedNames.add(exported);
        }
      }
    } else if (stmt.type === "ExportAllDeclaration") {
      addLineSpan(importLines, lineStarts, stmt.start, stmt.end);
      if (stmt.exported) {
        const exported = moduleExportName(stmt.exported);
        if (exported) importedNames.add(exported);
      }
    }
  }

  // Walk the entire AST so nested CommonJS `require(...)` statements and
  // awaited dynamic `import(...)` bindings record imported names and spans.
  const visitDynamicOrRequireImports = (node: AstNode): void => {
    if (node.type === "VariableDeclaration") {
      const declarations = node["declarations"];
      if (Array.isArray(declarations)) {
        let importCount = 0;
        for (const elem of declarations) {
          if (!isAstNode(elem) || elem.type !== "VariableDeclarator") continue;
          const decl = elem as unknown as VariableDeclarator;
          const isDynamic =
            decl.init !== null &&
            decl.init !== undefined &&
            isDynamicImportExpression(decl.init);
          const isReq =
            decl.init !== null &&
            decl.init !== undefined &&
            isRequireExpression(decl.init);
          if (isReq || isDynamic) {
            importCount += 1;
            collectRequireBindingNames(decl, importedNames, new Map());
            if (
              decl.id.type === "Identifier" &&
              decl.init?.type !== "MemberExpression"
            ) {
              namespaceBindings.add(decl.id.name);
            }
            addLineSpan(importLines, lineStarts, decl.start, decl.end);
          }
        }
        if (importCount > 0 && importCount === declarations.length) {
          addLineSpan(importLines, lineStarts, node.start, node.end);
        }
      }
    } else if (
      node.type === "ExpressionStatement" &&
      (isRequireExpression(node["expression"]) ||
        isDynamicImportExpression(node["expression"]))
    ) {
      addLineSpan(importLines, lineStarts, node.start, node.end);
    }

    const keys = visitorKeys[node.type];
    if (!keys) return;
    for (const key of keys) {
      const child = node[key];
      if (Array.isArray(child)) {
        for (const elem of child) {
          if (isAstNode(elem)) visitDynamicOrRequireImports(elem);
        }
      } else if (isAstNode(child)) {
        visitDynamicOrRequireImports(child);
      }
    }
  };

  visitDynamicOrRequireImports(program as unknown as AstNode);
  collectNamespaceMembers(
    program as unknown as AstNode,
    namespaceBindings,
    importedNames,
  );

  return { importLines, importedNames, topLevelAliases, namespaceBindings };
}

function collectImportDeclNames(
  stmt: ImportDeclaration,
  out: Set<string>,
  namespaceBindings: Set<string>,
  localToExported: Map<string, Set<string>>,
): void {
  for (const spec of stmt.specifiers) {
    if (spec.type === "ImportSpecifier") {
      const imported = moduleExportName(spec.imported);
      if (imported) {
        out.add(imported);
        addLocalAlias(localToExported, spec.local.name, imported);
      }
      out.add(spec.local.name);
    } else if (spec.type === "ImportNamespaceSpecifier") {
      out.add(spec.local.name);
      namespaceBindings.add(spec.local.name);
    } else if (spec.type === "ImportDefaultSpecifier") {
      out.add(spec.local.name);
    }
  }
}

function collectEnclosingFunctions(
  program: Program,
  lineStarts: readonly number[],
): EnclosingSpan[] {
  const spans: EnclosingSpan[] = [];

  const visit = (node: AstNode): void => {
    if (
      node.type === "FunctionDeclaration" &&
      node.start !== undefined &&
      node.end !== undefined
    ) {
      const fn = node as unknown as OxcFunction;
      if (fn.id?.name) {
        spans.push({
          name: fn.id.name,
          startLine: offsetToLine(lineStarts, node.start),
          endLine: offsetToLine(lineStarts, Math.max(node.start, node.end - 1)),
        });
      }
    } else if (
      node.type === "VariableDeclarator" &&
      node.start !== undefined &&
      node.end !== undefined
    ) {
      const decl = node as unknown as VariableDeclarator;
      if (
        decl.id.type === "Identifier" &&
        decl.init &&
        (decl.init.type === "ArrowFunctionExpression" ||
          decl.init.type === "FunctionExpression")
      ) {
        spans.push({
          name: decl.id.name,
          startLine: offsetToLine(lineStarts, node.start),
          endLine: offsetToLine(lineStarts, Math.max(node.start, node.end - 1)),
        });
      }
    } else if (
      node.type === "MethodDefinition" &&
      node.start !== undefined &&
      node.end !== undefined &&
      !node["computed"]
    ) {
      const key = node["key"];
      if (
        isAstNode(key) &&
        key.type === "Identifier" &&
        typeof key["name"] === "string" &&
        key["name"] !== "constructor"
      ) {
        spans.push({
          name: key["name"],
          startLine: offsetToLine(lineStarts, node.start),
          endLine: offsetToLine(lineStarts, Math.max(node.start, node.end - 1)),
        });
      }
    }

    const keys = visitorKeys[node.type];
    if (!keys) return;
    for (const key of keys) {
      const child = node[key];
      if (Array.isArray(child)) {
        for (const elem of child) {
          if (isAstNode(elem)) visit(elem);
        }
      } else if (isAstNode(child)) {
        visit(child);
      }
    }
  };

  visit(program as unknown as AstNode);
  return spans;
}

function parseTsJsSource(
  filePath: string,
  source: string,
): ParsedTsJsFile | null {
  const result = parseSync(filePath, source, { sourceType: "unambiguous" });
  if (result.errors.length > 0) return null;
  const lines = source.split("\n");
  const lineStarts = buildLineStarts(source);
  const { importLines, importedNames, topLevelAliases, namespaceBindings } =
    collectImportInfo(result.program, lineStarts);
  // Only callers selected for another hop or an anchor need function spans.
  let enclosingFns: EnclosingSpan[] | undefined;
  return {
    program: result.program,
    lines,
    lineStarts,
    importLines,
    importedNames,
    topLevelAliases,
    namespaceBindings,
    get enclosingFns() {
      return (enclosingFns ??= collectEnclosingFunctions(
        result.program,
        lineStarts,
      ));
    },
  };
}

const NON_REFERENCE_ID_PARENTS = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ClassDeclaration",
  "ClassExpression",
  "TSEnumDeclaration",
  "TSInterfaceDeclaration",
  "TSTypeAliasDeclaration",
  "TSEnumMember",
  "TSModuleDeclaration",
]);

const NON_REFERENCE_KEY_PARENTS = new Set([
  "PropertyDefinition",
  "MethodDefinition",
  "TSPropertySignature",
  "TSMethodSignature",
  "AccessorProperty",
]);

const LABEL_PARENTS = new Set([
  "LabeledStatement",
  "BreakStatement",
  "ContinueStatement",
]);

type AliasScope = ReadonlyMap<string, ReadonlySet<string> | null>;

function collectParamNames(param: AstNode, out: string[]): void {
  const inner =
    param.type === "TSParameterProperty" && isAstNode(param["parameter"])
      ? param["parameter"]
      : param;
  collectPatternNames(
    inner as unknown as BindingPattern | BindingRestElement,
    out,
  );
}

function shadowNamesInScope(
  scope: AliasScope,
  names: readonly string[],
): AliasScope {
  let next: Map<string, ReadonlySet<string> | null> | undefined;
  for (const name of names) {
    if (scope.get(name)) {
      next ??= new Map(scope);
      next.set(name, null);
    }
  }
  return next ?? scope;
}

function extendScopeFromStatements(
  stmts: readonly AstNode[],
  parentScope: AliasScope,
  namespaceBindings: ReadonlySet<string>,
): AliasScope {
  let next: Map<string, ReadonlySet<string> | null> | undefined;
  const current = (): AliasScope => next ?? parentScope;
  const ensureMutable = (): Map<string, ReadonlySet<string> | null> => {
    next ??= new Map(parentScope);
    return next;
  };

  const applyDecl = (stmt: AstNode): void => {
    if (
      stmt.type === "ExportNamedDeclaration" &&
      isAstNode(stmt["declaration"])
    ) {
      applyDecl(stmt["declaration"]);
      return;
    }
    if (
      stmt.type === "FunctionDeclaration" ||
      stmt.type === "ClassDeclaration"
    ) {
      const id = stmt["id"];
      if (
        isAstNode(id) &&
        id.type === "Identifier" &&
        typeof id["name"] === "string" &&
        current().get(id["name"])
      ) {
        ensureMutable().set(id["name"], null);
      }
      return;
    }
    if (stmt.type !== "VariableDeclaration") return;
    const declarations = stmt["declarations"];
    if (!Array.isArray(declarations)) return;
    for (const elem of declarations) {
      if (!isAstNode(elem) || elem.type !== "VariableDeclarator") continue;
      const decl = elem as unknown as VariableDeclarator;
      const declAliases = new Map<string, Set<string>>();
      const init = decl.init;
      if (init) {
        if (isRequireExpression(init) || isDynamicImportExpression(init)) {
          collectRequireBindingNames(decl, new Set(), declAliases);
        } else if (
          decl.id.type === "ObjectPattern" &&
          init.type === "Identifier" &&
          namespaceBindings.has(init.name)
        ) {
          collectObjectPatternAliases(decl.id, new Set(), declAliases);
        } else if (
          decl.id.type === "Identifier" &&
          init.type === "MemberExpression" &&
          !init.computed &&
          init.object.type === "Identifier" &&
          namespaceBindings.has(init.object.name) &&
          init.property.type === "Identifier"
        ) {
          addLocalAlias(declAliases, decl.id.name, init.property.name);
        }
      }
      const bound: string[] = [];
      collectPatternNames(decl.id, bound);
      for (const name of bound) {
        const mapped = declAliases.get(name);
        if (mapped) {
          ensureMutable().set(name, mapped);
        } else if (current().get(name)) {
          ensureMutable().set(name, null);
        }
      }
    }
  };

  for (const stmt of stmts) {
    applyDecl(stmt);
  }
  return next ?? parentScope;
}

/**
 * Walk a parsed TS/JS/JSX/TSX AST and return exact 1-based line numbers of
 * symbol references/calls for every requested name in `targetNames`.
 * Ignores comments, string/template literals, property declarations, labels,
 * JSX prop names, and local parameter/declaration identifiers.
 */
function findAstReferences(
  parsed: ParsedTsJsFile,
  targetNames: ReadonlySet<string>,
  membersByName: ReadonlyMap<string, readonly string[]>,
): Map<string, number[]> {
  const byName = new Map<string, Set<number>>();

  const record = (name: string, start: number | undefined): void => {
    if (start === undefined || !targetNames.has(name)) return;
    const line = offsetToLine(parsed.lineStarts, start);
    let set = byName.get(name);
    if (!set) {
      set = new Set<number>();
      byName.set(name, set);
    }
    set.add(line);
  };

  const recordAliases = (
    localName: string,
    start: number | undefined,
    parent: AstNode | undefined,
    parentKey: string | undefined,
    scope: AliasScope,
  ): void => {
    const exportedNames = scope.get(localName);
    if (!exportedNames) return;
    if (
      parent?.type === "ImportSpecifier" ||
      parent?.type === "ExportSpecifier"
    ) {
      return;
    }
    if (
      parent?.type === "MemberExpression" &&
      parentKey === "property" &&
      !parent["computed"]
    ) {
      return;
    }
    if (parent?.type === "JSXMemberExpression" && parentKey === "property") {
      return;
    }
    for (const exported of exportedNames) {
      record(exported, start);
    }
  };

  const visit = (
    node: AstNode,
    parent: AstNode | undefined,
    parentKey: string | undefined,
    inBinding: boolean,
    scope: AliasScope,
  ): void => {
    if (node.type === "JSXClosingElement") return;

    if (membersByName.size > 0 && node.type === "CallExpression") {
      const callee = node["callee"];
      if (
        isAstNode(callee) &&
        callee.type === "MemberExpression" &&
        !callee["computed"]
      ) {
        const property = callee["property"];
        if (isAstNode(property) && typeof property["name"] === "string") {
          for (const name of membersByName.get(property["name"]) ?? []) {
            record(name, property.start);
          }
        }
      }
    }

    if (node.type === "Identifier" && typeof node["name"] === "string") {
      if (inBinding) return;
      if (parent && parentKey) {
        if (parentKey === "id" && NON_REFERENCE_ID_PARENTS.has(parent.type)) {
          return;
        }
        if (
          parentKey === "key" &&
          NON_REFERENCE_KEY_PARENTS.has(parent.type) &&
          !parent["computed"]
        ) {
          return;
        }
        if (parentKey === "label" && LABEL_PARENTS.has(parent.type)) {
          return;
        }
        if (
          parent.type === "Property" &&
          parentKey === "key" &&
          !parent["computed"]
        ) {
          return;
        }
        if (
          parent.type === "MemberExpression" &&
          parentKey === "property" &&
          !parent["computed"] &&
          isAstNode(parent["object"]) &&
          parent["object"].type === "ThisExpression"
        ) {
          return;
        }
      }
      record(node["name"], node.start);
      recordAliases(node["name"], node.start, parent, parentKey, scope);
      return;
    }

    if (node.type === "JSXIdentifier" && typeof node["name"] === "string") {
      if (parent?.type === "JSXAttribute" && parentKey === "name") return;
      record(node["name"], node.start);
      recordAliases(node["name"], node.start, parent, parentKey, scope);
      return;
    }

    if (node.type === "Program" || node.type === "BlockStatement") {
      const body = Array.isArray(node["body"])
        ? (node["body"].filter(isAstNode) as AstNode[])
        : [];
      const nextScope = extendScopeFromStatements(
        body,
        scope,
        parsed.namespaceBindings,
      );
      for (const stmt of body) {
        visit(stmt, node, "body", false, nextScope);
      }
      return;
    }

    if (node.type === "SwitchStatement") {
      if (isAstNode(node["discriminant"])) {
        visit(node["discriminant"], node, "discriminant", false, scope);
      }
      const cases = Array.isArray(node["cases"])
        ? (node["cases"].filter(isAstNode) as AstNode[])
        : [];
      const caseStmts: AstNode[] = [];
      for (const c of cases) {
        if (Array.isArray(c["consequent"])) {
          for (const s of c["consequent"]) {
            if (isAstNode(s)) caseStmts.push(s);
          }
        }
      }
      const switchScope = extendScopeFromStatements(
        caseStmts,
        scope,
        parsed.namespaceBindings,
      );
      for (const c of cases) {
        visit(c, node, "cases", false, switchScope);
      }
      return;
    }

    if (
      node.type === "ForStatement" ||
      node.type === "ForInStatement" ||
      node.type === "ForOfStatement"
    ) {
      const headerKey = node.type === "ForStatement" ? "init" : "left";
      const header = node[headerKey];
      const loopScope =
        isAstNode(header) && header.type === "VariableDeclaration"
          ? extendScopeFromStatements([header], scope, parsed.namespaceBindings)
          : scope;
      const keys = visitorKeys[node.type] ?? [];
      for (const key of keys) {
        const child = node[key];
        const childScope = key === "right" ? scope : loopScope;
        if (Array.isArray(child)) {
          for (const elem of child) {
            if (isAstNode(elem)) visit(elem, node, key, false, childScope);
          }
        } else if (isAstNode(child)) {
          visit(child, node, key, false, childScope);
        }
      }
      return;
    }

    if (node.type === "VariableDeclarator") {
      const id = node["id"];
      const init = node["init"];
      const isCjsRequire = init !== undefined && isRequireExpression(init);
      if (isAstNode(id)) {
        visit(id, node, "id", !isCjsRequire, scope);
      }
      if (isAstNode(init)) {
        visit(init, node, "init", false, scope);
      }
      return;
    }

    if (
      node.type === "FunctionDeclaration" ||
      node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression"
    ) {
      let fnScope = scope;
      if (node.type === "FunctionExpression" && isAstNode(node["id"])) {
        const fnId = node["id"];
        if (fnId.type === "Identifier" && typeof fnId["name"] === "string") {
          fnScope = shadowNamesInScope(fnScope, [fnId["name"]]);
        }
      }
      const params = Array.isArray(node["params"])
        ? (node["params"].filter(isAstNode) as AstNode[])
        : [];
      for (const param of params) {
        visit(param, node, "params", true, fnScope);
        const paramNames: string[] = [];
        collectParamNames(param, paramNames);
        fnScope = shadowNamesInScope(fnScope, paramNames);
      }
      const keys = visitorKeys[node.type] ?? [];
      for (const key of keys) {
        if (key === "params") continue;
        const child = node[key];
        const childBinding = key === "id";
        if (Array.isArray(child)) {
          for (const elem of child) {
            if (isAstNode(elem)) {
              visit(elem, node, key, childBinding, fnScope);
            }
          }
        } else if (isAstNode(child)) {
          visit(child, node, key, childBinding, fnScope);
        }
      }
      return;
    }

    if (node.type === "CatchClause") {
      let catchScope = scope;
      if (isAstNode(node["param"])) {
        visit(node["param"], node, "param", true, catchScope);
        const paramNames: string[] = [];
        collectParamNames(node["param"], paramNames);
        catchScope = shadowNamesInScope(catchScope, paramNames);
      }
      if (isAstNode(node["body"])) {
        visit(node["body"], node, "body", false, catchScope);
      }
      return;
    }

    if (node.type === "AssignmentPattern") {
      if (isAstNode(node["left"])) {
        visit(node["left"], node, "left", inBinding, scope);
      }
      if (isAstNode(node["right"])) {
        // Default values are evaluated expressions, never bindings.
        visit(node["right"], node, "right", false, scope);
      }
      return;
    }

    if (node.type === "Property" && inBinding) {
      if (node["computed"] && isAstNode(node["key"])) {
        visit(node["key"], node, "key", false, scope);
      }
      if (isAstNode(node["value"])) {
        visit(node["value"], node, "value", true, scope);
      }
      return;
    }

    const keys = visitorKeys[node.type];
    if (!keys) return;
    for (const key of keys) {
      const child = node[key];
      if (Array.isArray(child)) {
        for (const elem of child) {
          if (isAstNode(elem)) visit(elem, node, key, inBinding, scope);
        }
      } else if (isAstNode(child)) {
        visit(child, node, key, inBinding, scope);
      }
    }
  };

  visit(
    parsed.program as unknown as AstNode,
    undefined,
    undefined,
    false,
    parsed.topLevelAliases,
  );

  const out = new Map<string, number[]>();
  for (const [name, lines] of byName) {
    out.set(
      name,
      [...lines].sort((a, b) => a - b),
    );
  }
  return out;
}

const SEARCH_MAX_BYTES = 16 * 1024 * 1024;
const MAX_CHECKOUT_SOURCE_BYTES = 2 * 1024 * 1024;
const SEARCH_TIMEOUT_MS = 15_000;
const MAX_CACHED_SITES_PER_SYMBOL = 1_000;
const MAX_FRONTIER_PER_HOP = 30;
export const MAX_CALL_SITES_CHARS = 12_000;

/**
 * Shared per-file and per-symbol call-site cache. Keyed by file content and
 * absolute `(searchDir, symbol)` so concurrent or overlapping reviewers with
 * different glob scopes reuse both `changedExports` parsing and async `rg`/AST
 * scans without re-running subprocesses.
 */
export type CallSitesCache = {
  readonly changedExportsByFile: Map<string, readonly ChangedExport[]>;
  /** Raw hits per `${absSearchDir}\0${symbol}` with absolute `site.path`. */
  readonly symbolSites: Map<string, Promise<readonly CallSite[]>>;
  /** Parsed TS/JS file lines and AST keyed by absolute file path. */
  readonly parsedFiles: Map<string, CachedFile>;
};

export function createCallSitesCache(): CallSitesCache {
  return {
    changedExportsByFile: new Map(),
    symbolSites: new Map(),
    parsedFiles: new Map(),
  };
}

let rgAvailablePromise: Promise<boolean> | undefined;

function hasRg(): Promise<boolean> {
  if (!rgAvailablePromise) {
    rgAvailablePromise = new Promise<boolean>((resolvePromise) => {
      const child = spawn("rg", ["--version"], {
        env: minimalToolEnv(),
        stdio: "ignore",
      });
      child.on("error", () => resolvePromise(false));
      child.on("close", (code) => resolvePromise(code === 0));
    });
  }
  return rgAvailablePromise;
}

export function runSearchAsync(
  cmd: string,
  args: readonly string[],
  cwd: string,
  opts?: { readonly timeoutMs?: number; readonly maxBytes?: number },
): Promise<{ readonly ok: boolean; readonly stdout: string }> {
  const timeoutMs = opts?.timeoutMs ?? SEARCH_TIMEOUT_MS;
  const maxBytes = opts?.maxBytes ?? SEARCH_MAX_BYTES;
  return new Promise((resolvePromise) => {
    const child = spawn(cmd, args, {
      cwd,
      env: minimalToolEnv(),
      stdio: ["ignore", "pipe", "ignore"],
    });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    let timedOut = false;
    let truncated = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const stopChild = (): void => {
      try {
        child.kill("SIGTERM");
      } catch {
        // Process may already have exited.
      }
      if (!killTimer) {
        killTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // Process may already have exited.
          }
        }, 1_000);
        killTimer.unref();
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stopChild();
    }, timeoutMs);
    timer.unref();
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      let stdout = ok ? Buffer.concat(chunks).toString("utf8") : "";
      if (ok && truncated) {
        const lastNewline = stdout.lastIndexOf("\n");
        if (lastNewline >= 0) stdout = stdout.slice(0, lastNewline + 1);
      }
      resolvePromise({ ok, stdout });
    };
    child.stdout.on("data", (chunk: Buffer) => {
      if (bytes >= maxBytes) return;
      const remaining = maxBytes - bytes;
      const slice =
        chunk.length <= remaining ? chunk : chunk.subarray(0, remaining);
      chunks.push(slice);
      bytes += slice.length;
      if (bytes >= maxBytes && !truncated) {
        truncated = true;
        stopChild();
      }
    });
    child.on("error", () => finish(false));
    child.on("close", (code) =>
      finish(!timedOut && (truncated || code === 0 || code === 1)),
    );
  });
}

async function searchUncachedSymbols(
  absSearchDir: string,
  names: readonly string[],
  parsedFiles: Map<string, CachedFile>,
): Promise<Map<string, readonly CallSite[]>> {
  const out = new Map<string, CallSite[]>();
  if (names.length === 0) return out;
  const membersByName = new Map<string, string[]>();
  const searchNames = new Set<string>();
  const wordRe = new Map<string, RegExp>();
  for (const name of names) {
    const member = name.slice(name.lastIndexOf(".") + 1);
    searchNames.add(member);
    if (member === name) {
      wordRe.set(name, symbolRe(name));
    } else {
      const qualifiedNames = membersByName.get(member) ?? [];
      qualifiedNames.push(name);
      membersByName.set(member, qualifiedNames);
      wordRe.set(
        name,
        new RegExp(`\\.\\s*${escapeRe(member)}\\s*(?:\\?\\.\\s*)?\\(`),
      );
    }
  }
  const pattern = [...searchNames].map(escapeRe).join("|");
  const useRg = await hasRg();
  const res = useRg
    ? await runSearchAsync(
        "rg",
        [
          "--no-heading",
          "--with-filename",
          "--line-number",
          "--no-ignore",
          "--sort",
          "path",
          ...SOURCE_GLOBS.flatMap((g) => ["--glob", g]),
          ...EXCLUDE_DIRS.flatMap((d) => ["--glob", `!**/${d}/**`]),
          "-e",
          pattern,
          ".",
        ],
        absSearchDir,
      )
    : await runSearchAsync(
        "grep",
        [
          "-rnE",
          ...SOURCE_GLOBS.flatMap((g) => ["--include", g]),
          ...EXCLUDE_DIRS.flatMap((d) => ["--exclude-dir", d]),
          "-e",
          pattern,
          ".",
        ],
        absSearchDir,
      );
  if (!res.ok) return out;

  const candidatesByAbsPath = new Map<
    string,
    Array<{ readonly line: number; readonly text: string }>
  >();
  for (const raw of res.stdout.split("\n")) {
    const m = /^(?:\.\/)?(.+?):(\d+):(.*)$/.exec(raw);
    const [, relPath, lineNo, rest] = m ?? [];
    if (!relPath || !lineNo || rest === undefined) continue;
    const normalizedRel = relPath.replace(/\\/g, "/");
    if (TEST_PATH.test(normalizedRel)) continue;
    const absPath = resolve(absSearchDir, normalizedRel);
    let list = candidatesByAbsPath.get(absPath);
    if (!list) {
      list = [];
      candidatesByAbsPath.set(absPath, list);
    }
    list.push({ line: Number(lineNo), text: rest.trim() });
  }

  const targetNameSet = new Set(names);
  // rg also returns substrings like "build" in "rebuild". Require a possible
  // identifier before walking a TS/JS AST. Keep escapes (including imported
  // string names) and non-identifier spellings on the full parser path.
  const candidate = new RegExp(
    [...searchNames]
      .map((name) =>
        /^[A-Za-z_]\w*$/.test(name) ? `\\b${name}\\b` : escapeRe(name),
      )
      .join("|"),
  );

  const pushSite = (name: string, site: CallSite): void => {
    const list = out.get(name) ?? [];
    if (list.length < MAX_CACHED_SITES_PER_SYMBOL) {
      list.push(site);
    }
    out.set(name, list);
  };

  const sortedCandidates = [...candidatesByAbsPath.entries()].sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  for (const [absPath, rawHits] of sortedCandidates) {
    if (isTsJsFile(absPath)) {
      const entry = fileEntryByAbsPath(
        parsedFiles,
        absPath,
        undefined,
        candidate,
      );
      if (entry.parsed) {
        const refs = findAstReferences(
          entry.parsed,
          targetNameSet,
          membersByName,
        );
        for (const name of names) {
          const hitLines = refs.get(name);
          if (!hitLines) continue;
          for (const line of hitLines) {
            const text = (entry.parsed.lines[line - 1] ?? "")
              .trim()
              .slice(0, 160);
            pushSite(name, { path: absPath, line, text });
          }
        }
        continue;
      }
    }

    for (const hit of rawHits) {
      for (const [name, re] of wordRe) {
        if (!matchesCode(hit.text, re)) continue;
        pushSite(name, {
          path: absPath,
          line: hit.line,
          text: hit.text.slice(0, 160),
        });
      }
    }
  }
  return out;
}

/**
 * Whole-word references to `names` under `cwd/searchDir`, excluding the files
 * already in the diff, generated/vendored directories, and matches that occur
 * only inside strings, comments, or property declarations. Uses `oxc-parser`
 * AST traversal for TS/JS/JSX/TSX candidate files and regex fallback for other
 * languages or unparseable syntax fragments. Paths come back relative to `cwd`.
 * Best-effort: no search binary, or a search error, yields an empty map. Capped
 * so a hot identifier cannot flood the prompt.
 */
export async function findCallSites(
  cwd: string,
  names: readonly string[],
  excludePaths: ReadonlySet<string>,
  searchDir = "",
  perNameCap = 12,
  cache?: CallSitesCache,
  accept?: (site: CallSite, name: string) => boolean,
): Promise<Map<string, CallSite[]>> {
  const out = new Map<string, CallSite[]>();
  const uniqueNames = [...new Set(names)];
  if (uniqueNames.length === 0) return out;

  const absCwd = resolve(cwd);
  const absSearchDir = resolve(absCwd, searchDir || ".");
  const parsedFiles = cache?.parsedFiles ?? new Map<string, CachedFile>();

  const promisesByName = new Map<string, Promise<readonly CallSite[]>>();
  const uncachedNames: string[] = [];
  for (const name of uniqueNames) {
    const symKey = `${absSearchDir}\0${name}`;
    const existing = cache?.symbolSites.get(symKey);
    if (existing) {
      promisesByName.set(name, existing);
    } else {
      uncachedNames.push(name);
    }
  }

  if (uncachedNames.length > 0) {
    const batchPromise = searchUncachedSymbols(
      absSearchDir,
      uncachedNames,
      parsedFiles,
    );
    for (const name of uncachedNames) {
      const symKey = `${absSearchDir}\0${name}`;
      const symPromise = batchPromise.then((map) => map.get(name) ?? []);
      if (cache) {
        const tracked: Promise<readonly CallSite[]> = symPromise.catch(
          (err: unknown) => {
            if (cache.symbolSites.get(symKey) === tracked) {
              cache.symbolSites.delete(symKey);
            }
            throw err;
          },
        );
        cache.symbolSites.set(symKey, tracked);
        promisesByName.set(name, tracked);
      } else {
        promisesByName.set(name, symPromise);
      }
    }
  }

  const resolvedEntries = await Promise.all(
    uniqueNames.map(
      async (name) =>
        [
          name,
          await (promisesByName.get(name) ?? Promise.resolve([])),
        ] as const,
    ),
  );

  for (const [name, rawSites] of resolvedEntries) {
    const filtered: CallSite[] = [];
    for (const site of rawSites) {
      const relPath = relative(absCwd, site.path).replace(/\\/g, "/");
      if (excludePaths.has(relPath) || TEST_PATH.test(relPath)) continue;
      const relSite: CallSite = { ...site, path: relPath };
      if (accept && !accept(relSite, name)) continue;
      filtered.push(relSite);
      if (filtered.length >= perNameCap) break;
    }
    if (filtered.length > 0) {
      out.set(name, filtered);
    }
  }
  return out;
}

const FN_DECL =
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)|^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\(|function\b|[A-Za-z_$][\w$]*\s*=>)/;

type CachedFile = {
  readonly lines: readonly string[];
  readonly parsed: ParsedTsJsFile | null;
  readonly importHeader?: ParsedTsJsFile | null;
  readonly nonTsJsFunctions?: readonly SourceFunctionSpan[];
};

function canonicalCheckout(workdir: string | undefined): string | undefined {
  if (!workdir) return undefined;
  try {
    return realpathSync(workdir);
  } catch {
    return undefined;
  }
}

function insideCheckout(root: string, path: string): boolean {
  const rel = relative(root, path);
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  );
}

function readCheckoutSource(
  absPath: string,
  root?: string,
): {
  source: string;
  truncated: boolean;
} {
  const fd = openSync(
    absPath,
    constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0),
  );
  try {
    const opened = fstatSync(fd);
    const truncated = opened.size > MAX_CHECKOUT_SOURCE_BYTES;
    if (
      !opened.isFile() ||
      (truncated && (root !== undefined || !isTsJsFile(absPath)))
    ) {
      throw new Error(
        "Source exceeded the checkout read limit or was not a regular file",
      );
    }
    if (root !== undefined) {
      const currentPath = realpathSync(absPath);
      if (!insideCheckout(root, currentPath))
        throw new Error("Source escaped the checkout");
      const current = statSync(currentPath);
      if (opened.dev !== current.dev || opened.ino !== current.ino) {
        throw new Error("Source changed during checkout read");
      }
    }
    const buffer = Buffer.allocUnsafe(
      truncated ? MAX_CHECKOUT_SOURCE_BYTES : opened.size + 1,
    );
    let length = 0;
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, null);
      if (count === 0) break;
      length += count;
    }
    if (length > opened.size)
      throw new Error("Source grew during checkout read");
    return { source: buffer.toString("utf8", 0, length), truncated };
  } finally {
    closeSync(fd);
  }
}

function checkoutFile(
  cache: Map<string, CachedFile>,
  root: string,
  filePath: string,
): CachedFile | undefined {
  if (isAbsolute(filePath)) return undefined;
  const absPath = resolve(root, filePath);
  if (!insideCheckout(root, absPath)) return undefined;
  try {
    const canonicalPath = realpathSync(absPath);
    if (!insideCheckout(root, canonicalPath)) return undefined;
    const stat = statSync(canonicalPath);
    if (!stat.isFile() || stat.size > MAX_CHECKOUT_SOURCE_BYTES)
      return undefined;
    return fileEntryByAbsPath(cache, canonicalPath, root);
  } catch {
    return undefined;
  }
}

const UNICODE_ESCAPE_RE = /\\u(?:[0-9a-fA-F]{4}|\{[0-9a-fA-F]+\})/;

function hasUnicodeIdentifierEscape(source: string): boolean {
  return source.includes("\\u") && UNICODE_ESCAPE_RE.test(source);
}

function fileEntryByAbsPath(
  cache: Map<string, CachedFile>,
  absPath: string,
  checkoutRoot?: string,
  candidate?: RegExp,
): CachedFile {
  let entry = cache.get(absPath);
  if (!entry) {
    try {
      const { source, truncated } = readCheckoutSource(absPath, checkoutRoot);
      if (
        candidate &&
        !truncated &&
        !hasUnicodeIdentifierEscape(source) &&
        !candidate.test(source)
      ) {
        // This miss is specific to this search. Never cache it for other symbols.
        return { lines: [], parsed: null };
      }
      if (truncated) {
        // A prefix can end mid-expression. Parse through the last import only
        // and leave parsed null so raw hits beyond the prefix still count.
        const lines = source.split("\n");
        let lastImport = 0;
        for (const line of importLineNumbersRegex(lines)) lastImport = line;
        lines.length = lastImport;
        entry = {
          lines,
          parsed: null,
          importHeader: parseTsJsSource(absPath, lines.join("\n")),
        };
      } else {
        const parsed = isTsJsFile(absPath)
          ? parseTsJsSource(absPath, source)
          : null;
        const lines = parsed ? parsed.lines : source.split("\n");
        entry = {
          lines,
          parsed,
          nonTsJsFunctions: collectNonTsJsFunctions(absPath, lines),
        };
      }
    } catch {
      entry = { lines: [], parsed: null };
    }
    cache.set(absPath, entry);
  }
  return entry;
}

/** Resolve finding anchors to their innermost function in the HEAD checkout. */
export function createEnclosingSymbolResolver(
  workdir: string,
  files: readonly DiffFile[],
  cache?: CallSitesCache,
): (path: string, line: number) => string | undefined {
  const root = canonicalCheckout(workdir);
  const parsedFiles = cache?.parsedFiles ?? new Map<string, CachedFile>();
  const changedPaths = new Set(files.map((file) => file.path));
  const entries = new Map<string, CachedFile | undefined>();
  return (path, line) => {
    if (!root || !changedPaths.has(path)) return undefined;
    if (!entries.has(path))
      entries.set(path, checkoutFile(parsedFiles, root, path));
    const entry = entries.get(path);
    const span = entry && innermostFunction(entry, line);
    // The declaration line distinguishes same-named methods, nested functions
    // and Elixir clauses in the same file.
    return (
      span &&
      `${span.qualifier ? `${span.qualifier}.` : ""}${span.name}:${span.startLine}`
    );
  };
}

/** Source lines and optional parsed AST of `path` under `cwd`. Cached per call tree. */
function fileEntryOf(
  cache: Map<string, CachedFile>,
  cwd: string,
  path: string,
): CachedFile {
  return fileEntryByAbsPath(cache, resolve(cwd, path));
}

function innermostFunction(
  entry: CachedFile,
  line: number,
): SourceFunctionSpan | undefined {
  let best: SourceFunctionSpan | undefined;
  let bestSize = Number.POSITIVE_INFINITY;
  const spans = entry.parsed?.enclosingFns ?? entry.nonTsJsFunctions ?? [];
  for (const fn of spans) {
    if (fn.startLine <= line && line <= fn.endLine) {
      const size = fn.endLine - fn.startLine;
      if (size <= bestSize) {
        best = fn;
        bestSize = size;
      }
    }
  }
  return best;
}

/** Name of the nearest enclosing function declaration for a 1-based line. */
function enclosingFunction(
  entry: CachedFile,
  line: number,
): string | undefined {
  if (entry.parsed || entry.nonTsJsFunctions || "importHeader" in entry) {
    return innermostFunction(entry, line)?.name;
  }
  const { lines } = entry;
  for (let i = Math.min(line, lines.length) - 1; i >= 0; i--) {
    const m = FN_DECL.exec(lines[i] ?? "");
    if (m) return m[1] ?? m[2];
  }
  return undefined;
}

/**
 * Set of 1-based line numbers belonging to import/re-export/require statements
 * in `lines`, including multi-line `import {\n  foo,\n} from "..."` blocks.
 */
function importLineNumbersRegex(lines: readonly string[]): Set<number> {
  const set = new Set<number>();
  let inBlock: false | "import" | "export" | "paren" = false;
  for (let i = 0; i < lines.length; i++) {
    const l = (lines[i] ?? "").trim();
    if (!inBlock) {
      if (
        /^(?:import|export)\b/.test(l) &&
        (/\bfrom\s+["']/.test(l) ||
          /^import\b/.test(l) ||
          /^export\s+(?:type\s+)?\{/.test(l))
      ) {
        set.add(i + 1);
        const isExport = /^export\b/.test(l);
        const opensBrace = /\{/.test(l) && !/\}/.test(l);
        const opensParen = /\(/.test(l) && !/\)/.test(l);
        const trailingFrom = /\bfrom\s*$/.test(l);
        if (opensParen) {
          inBlock = "paren";
        } else if (opensBrace || trailingFrom) {
          inBlock = isExport ? "export" : "import";
        }
      } else if (/\brequire\s*\(/.test(l)) {
        set.add(i + 1);
      }
    } else {
      set.add(i + 1);
      if (inBlock === "paren") {
        if (/\)/.test(l)) inBlock = false;
      } else if (
        /\bfrom\s+["']/.test(l) ||
        l.endsWith(";") ||
        (inBlock === "export" && /\}/.test(l)) ||
        (inBlock === "import" && /^["'][^"']+["'];?$/.test(l))
      ) {
        inBlock = false;
      }
    }
  }
  return set;
}

function importLinesOf(entry: CachedFile): ReadonlySet<number> {
  return (
    (entry.parsed ?? entry.importHeader)?.importLines ??
    importLineNumbersRegex(entry.lines)
  );
}

/**
 * True when `lines` contains a single- or multi-line import/require/re-export
 * statement that pulls in `name`. A sibling package that imports a symbol of
 * the same name as a changed export is almost certainly consuming that export;
 * an unrelated same-named function defined locally has no such import.
 */
export function importsSymbol(lines: readonly string[], name: string): boolean {
  const parsed = parseTsJsSource("module.tsx", lines.join("\n"));
  if (parsed) {
    return parsed.importedNames.has(name);
  }
  const re = symbolRe(name);
  for (const lineNo of importLineNumbersRegex(lines)) {
    const l = lines[lineNo - 1] ?? "";
    if (matchesCode(l, re)) return true;
  }
  return false;
}

function entryImportsSymbol(entry: CachedFile, name: string): boolean {
  const parsed = entry.parsed ?? entry.importHeader;
  if (parsed) return parsed.importedNames.has(name);
  const re = symbolRe(name);
  for (const lineNo of importLineNumbersRegex(entry.lines)) {
    const l = entry.lines[lineNo - 1] ?? "";
    if (matchesCode(l, re)) return true;
  }
  return false;
}

type DefaultImportModules = {
  files: Set<string>;
  namedExports: Set<string>;
  packages: Set<string>;
};

function recordModuleExport(
  modules: DefaultImportModules,
  stem: string,
  exportName: string | undefined,
): void {
  if (exportName === "default") {
    modules.files.add(stem);
  } else if (exportName) {
    modules.namedExports.add(`${stem}\0${exportName}`);
  }
}

function moduleStem(path: string): string {
  return path.replace(/(?:\.d)?\.[cm]?[jt]sx?$/i, "");
}

function isPackageEntrySpecifier(specifier: string): boolean {
  return /^(@[^/]+\/[^/]+|[^@/#][^/]*)$/.test(specifier);
}

function existingModuleFile(
  base: string,
  checkout: string,
): string | undefined {
  let candidates: string[];
  if (/\.js$/i.test(base)) {
    const stem = base.slice(0, -3);
    candidates = [
      base,
      `${stem}.ts`,
      `${stem}.tsx`,
      `${stem}.mts`,
      `${stem}.cts`,
    ];
  } else if (/\.mjs$/i.test(base)) {
    const stem = base.slice(0, -4);
    candidates = [base, `${stem}.mts`, `${stem}.ts`, `${stem}.tsx`];
  } else if (/\.cjs$/i.test(base)) {
    const stem = base.slice(0, -4);
    candidates = [base, `${stem}.cts`, `${stem}.ts`];
  } else if (/\.jsx$/i.test(base)) {
    const stem = base.slice(0, -4);
    candidates = [base, `${stem}.tsx`, `${stem}.ts`];
  } else if (/\.[cm]?tsx?$/i.test(base)) {
    candidates = [base];
  } else {
    candidates = [
      base,
      `${base}.ts`,
      `${base}.tsx`,
      `${base}.mts`,
      `${base}.cts`,
      `${base}.js`,
      `${base}.jsx`,
      `${base}.mjs`,
      `${base}.cjs`,
      join(base, "index.ts"),
      join(base, "index.tsx"),
      join(base, "index.mts"),
      join(base, "index.js"),
      join(base, "index.mjs"),
    ];
  }
  for (const candidate of candidates) {
    if (!insideCheckout(checkout, candidate) || !existsSync(candidate)) {
      continue;
    }
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      continue;
    }
  }
  return undefined;
}

function addResolvedModuleFile(
  modules: DefaultImportModules,
  checkout: string,
  filePath: string,
  exportName: string | undefined = "default",
): { root: string; walkFiles: string[] } | undefined {
  if (!isAbsolute(filePath) || !insideCheckout(checkout, filePath)) {
    return undefined;
  }
  recordModuleExport(modules, moduleStem(filePath), exportName);
  const walkFiles = [filePath];
  const root = packageRoot(checkout, relative(checkout, filePath));
  const dir = resolve(checkout, root);
  const output = relative(dir, filePath).replace(/\\/g, "/");
  if (/^(dist|build)\//.test(output)) {
    const stem = moduleStem(output.slice(output.indexOf("/") + 1));
    const rootSrc = join(dir, stem);
    const nestedSrc = join(dir, "src", stem);
    recordModuleExport(modules, rootSrc, exportName);
    recordModuleExport(modules, nestedSrc, exportName);
    for (const candidateBase of [nestedSrc, rootSrc]) {
      const existing = existingModuleFile(candidateBase, checkout);
      if (existing && !walkFiles.includes(existing)) {
        walkFiles.push(existing);
      }
    }
  }
  return { root, walkFiles };
}

function resolveLocalModulePath(
  fromFile: string,
  specifier: string,
  checkout: string,
): string | undefined {
  try {
    const resolved = createRequire(fromFile).resolve(specifier);
    if (isAbsolute(resolved) && insideCheckout(checkout, resolved)) {
      return resolved;
    }
  } catch {
    // Fall back to direct TS/JS source probing when exports or extensions omit the file suffix.
  }
  if (!/^\.\.?\//.test(specifier)) return undefined;
  return existingModuleFile(resolve(dirname(fromFile), specifier), checkout);
}

const MAX_REEXPORT_VISITED = 16;

function declarationExportsName(
  decl: NonNullable<ExportNamedDeclaration["declaration"]>,
  name: string,
): boolean {
  if (
    (decl.type === "FunctionDeclaration" || decl.type === "ClassDeclaration") &&
    decl.id?.name === name
  ) {
    return true;
  }
  if (decl.type === "VariableDeclaration") {
    for (const d of decl.declarations) {
      if (d.id.type === "Identifier" && d.id.name === name) return true;
    }
  }
  return false;
}

function sourceMayExportName(
  filePath: string,
  checkout: string,
  exportName: string,
): boolean {
  if (!isTsJsFile(filePath)) return false;
  try {
    const { source } = readCheckoutSource(filePath, checkout);
    return source.includes(exportName) || /\bexport\s*\*/.test(source);
  } catch {
    return false;
  }
}

function collectDefaultReexportTargets(
  checkout: string,
  startFiles: readonly string[],
  modules: DefaultImportModules,
): void {
  const visited = new Set<string>();
  const queue: Array<{ file: string; exportName: string }> = startFiles.map(
    (file) => ({ file, exportName: "default" }),
  );
  while (queue.length > 0 && visited.size < MAX_REEXPORT_VISITED) {
    const current = queue.shift();
    if (!current) break;
    const visitKey = `${current.file}\0${current.exportName}`;
    if (visited.has(visitKey)) continue;
    visited.add(visitKey);
    if (!isTsJsFile(current.file)) continue;
    let source: string;
    try {
      source = readCheckoutSource(current.file, checkout).source;
    } catch {
      continue;
    }
    const parsed = parseTsJsSource(current.file, source);
    if (!parsed) continue;

    // Pass 1: collect all hoisted import bindings before evaluating exports.
    const importedFrom = new Map<
      string,
      { specifier: string; importedName: string }
    >();
    for (const stmt of parsed.program.body) {
      if (stmt.type !== "ImportDeclaration" || stmt.importKind === "type") {
        continue;
      }
      for (const spec of stmt.specifiers) {
        if (spec.type === "ImportDefaultSpecifier") {
          importedFrom.set(spec.local.name, {
            specifier: stmt.source.value,
            importedName: "default",
          });
        } else if (
          spec.type === "ImportSpecifier" &&
          spec.importKind !== "type"
        ) {
          const importedName = moduleExportName(spec.imported);
          if (importedName) {
            importedFrom.set(spec.local.name, {
              specifier: stmt.source.value,
              importedName,
            });
          }
        }
      }
    }

    // Pass 2: resolve direct re-exports, local declarations, and star re-exports.
    const directTargets: Array<{ specifier: string; exportName: string }> = [];
    const starSpecifiers: string[] = [];
    let locallyDeclared = false;
    for (const stmt of parsed.program.body) {
      if (
        stmt.type === "ExportNamedDeclaration" &&
        stmt.exportKind !== "type" &&
        stmt.source
      ) {
        for (const spec of stmt.specifiers) {
          if (
            spec.exportKind !== "type" &&
            moduleExportName(spec.exported) === current.exportName
          ) {
            const orig = moduleExportName(spec.local);
            if (orig) {
              directTargets.push({
                specifier: stmt.source.value,
                exportName: orig,
              });
            }
          }
        }
      } else if (
        stmt.type === "ExportAllDeclaration" &&
        stmt.exportKind !== "type" &&
        current.exportName !== "default"
      ) {
        starSpecifiers.push(stmt.source.value);
      } else if (
        stmt.type === "ExportNamedDeclaration" &&
        stmt.exportKind !== "type" &&
        !stmt.source
      ) {
        if (
          stmt.declaration &&
          declarationExportsName(stmt.declaration, current.exportName)
        ) {
          locallyDeclared = true;
        }
        for (const spec of stmt.specifiers) {
          if (
            spec.exportKind !== "type" &&
            moduleExportName(spec.exported) === current.exportName
          ) {
            const localName = moduleExportName(spec.local);
            const imp = localName ? importedFrom.get(localName) : undefined;
            if (imp) {
              directTargets.push({
                specifier: imp.specifier,
                exportName: imp.importedName,
              });
            } else {
              locallyDeclared = true;
            }
          }
        }
      } else if (
        current.exportName === "default" &&
        stmt.type === "ExportDefaultDeclaration"
      ) {
        if (stmt.declaration.type === "Identifier") {
          const imp = importedFrom.get(stmt.declaration.name);
          if (imp) {
            directTargets.push({
              specifier: imp.specifier,
              exportName: imp.importedName,
            });
          } else {
            locallyDeclared = true;
          }
        } else {
          locallyDeclared = true;
        }
      }
    }

    if (locallyDeclared && current.exportName !== "default") {
      addResolvedModuleFile(
        modules,
        checkout,
        current.file,
        current.exportName,
      );
    }

    for (const target of directTargets) {
      if (/^\.\.?\//.test(target.specifier)) {
        const rawTarget = resolve(dirname(current.file), target.specifier);
        if (insideCheckout(checkout, rawTarget)) {
          recordModuleExport(modules, moduleStem(rawTarget), target.exportName);
          if (!extname(target.specifier)) {
            recordModuleExport(
              modules,
              join(rawTarget, "index"),
              target.exportName,
            );
          }
        }
      }
      const nextFile = resolveLocalModulePath(
        current.file,
        target.specifier,
        checkout,
      );
      if (nextFile) {
        const resolved = addResolvedModuleFile(
          modules,
          checkout,
          nextFile,
          target.exportName,
        );
        if (resolved) {
          for (const wf of resolved.walkFiles) {
            queue.push({ file: wf, exportName: target.exportName });
          }
        }
      }
    }

    if (
      directTargets.length === 0 &&
      !locallyDeclared &&
      current.exportName !== "default"
    ) {
      for (const specifier of starSpecifiers) {
        const nextFile = resolveLocalModulePath(
          current.file,
          specifier,
          checkout,
        );
        if (!nextFile) continue;
        const resolved = addResolvedModuleFile(
          modules,
          checkout,
          nextFile,
          undefined,
        );
        if (!resolved) continue;
        for (const wf of resolved.walkFiles) {
          if (sourceMayExportName(wf, checkout, current.exportName)) {
            queue.push({ file: wf, exportName: current.exportName });
          }
        }
      }
    }
  }
}

function defaultImportModules(
  entry: CachedFile,
  caller: string,
  checkout: string,
): DefaultImportModules {
  const modules: DefaultImportModules = {
    files: new Set(),
    namedExports: new Set(),
    packages: new Set(),
  };
  const parsed = entry.parsed ?? entry.importHeader;
  if (!parsed) return modules;
  const resolver = createRequire(caller);
  for (const stmt of parsed.program.body) {
    if (
      stmt.type !== "ImportDeclaration" ||
      stmt.importKind === "type" ||
      !stmt.specifiers.some(
        (spec) =>
          spec.type === "ImportDefaultSpecifier" ||
          (spec.type === "ImportSpecifier" &&
            spec.importKind !== "type" &&
            moduleExportName(spec.imported) === "default"),
      )
    )
      continue;

    const source = stmt.source.value;
    // Keep source candidates even when Node finds a compiled sibling first.
    const local = /^\.\.?\//.test(source);
    if (local) {
      const path = resolve(dirname(caller), source);
      modules.files.add(moduleStem(path));
      if (!extname(source)) modules.files.add(join(path, "index"));
    }
    try {
      const path = resolver.resolve(source);
      const resolved = addResolvedModuleFile(modules, checkout, path);
      if (resolved === undefined) continue;
      const dir = resolve(checkout, resolved.root);
      // Only a package-entry import (or a local import targeting the package root)
      // grants package-wide matching; subpath and `#` imports follow their actual
      // default re-export chain so unrelated subpaths never cross-match.
      if (
        (!local && isPackageEntrySpecifier(source)) ||
        (local && resolve(dirname(caller), source) === dir)
      ) {
        modules.packages.add(resolved.root);
      } else {
        collectDefaultReexportTargets(checkout, resolved.walkFiles, modules);
      }
    } catch {
      if (local) {
        const localFile = resolveLocalModulePath(caller, source, checkout);
        if (localFile) {
          const resolved = addResolvedModuleFile(modules, checkout, localFile);
          if (resolved) {
            collectDefaultReexportTargets(
              checkout,
              resolved.walkFiles,
              modules,
            );
          }
        }
      }
    }
  }
  return modules;
}

function withContext(lines: readonly string[], site: CallSite): CallSite {
  if (site.line > lines.length) return site;
  const ctx: string[] = [];
  for (let i = site.line - 2; i >= 0 && ctx.length < 4; i--) {
    const t = (lines[i] ?? "").trim();
    if (t) ctx.unshift(t.slice(0, 120));
  }
  return ctx.length ? { ...site, context: ctx } : site;
}

export type CallSiteGroup = {
  readonly name: string;
  /** The changed export this call-site group originates from (preserves file attribution when two files export the same symbol name). */
  readonly root?: ChangedExport;
  /** For a later hop: the file that defines this function and the changed-or-derived function it calls. */
  readonly via?: { readonly file: string; readonly uses: string };
  readonly sites: readonly CallSite[];
};

/** How many caller hops to follow from a changed export. */
const MAX_HOPS = 3;

/**
 * Callers of the changed exports, followed up to MAX_HOPS through the
 * functions that enclose each call site (exported or not), each hop scoped to
 * the package of the file being searched. A changed function behind a thin
 * wrapper (a `login()` that calls the changed selector, itself called from an
 * `ensureSession()` that a spinner wraps) breaks the outermost caller just the
 * same, and that is exactly where an agent stops looking when it runs out of
 * turns. Every site carries a few lines of preceding context so the wrapper is
 * visible in the prompt.
 */
export async function transitiveCallSites(
  cwd: string,
  changed: readonly ChangedExport[],
  excludePaths: ReadonlySet<string>,
  sharedCache?: CallSitesCache,
): Promise<CallSiteGroup[]> {
  const groups: CallSiteGroup[] = [];
  const fileCache = sharedCache?.parsedFiles ?? new Map<string, CachedFile>();
  const checkout = canonicalCheckout(cwd) ?? resolve(cwd);
  const defaultModulesByFile = new Map<string, DefaultImportModules>();
  const importsExport = (site: CallSite, exported: ChangedExport): boolean => {
    const entry = fileEntryOf(fileCache, cwd, site.path);
    const memberSeparator = exported.name.lastIndexOf(".");
    const importedName =
      memberSeparator < 0
        ? exported.name
        : exported.name.slice(0, memberSeparator);
    if (
      (!exported.defaultClass || importedName !== "default") &&
      entryImportsSymbol(entry, importedName)
    )
      return true;
    let modules = defaultModulesByFile.get(site.path);
    if (!modules) {
      modules = defaultImportModules(
        entry,
        resolve(checkout, site.path),
        checkout,
      );
      defaultModulesByFile.set(site.path, modules);
    }
    const stem = moduleStem(resolve(checkout, exported.file));
    if (
      importedName !== "default" &&
      modules.namedExports.has(`${stem}\0${importedName}`)
    ) {
      return true;
    }
    if (!exported.defaultClass) return false;
    return (
      modules.files.has(stem) ||
      modules.packages.has(packageRoot(checkout, exported.file))
    );
  };
  const rootKey = (exp: ChangedExport): string => `${exp.file}\0${exp.name}`;
  const seen = new Set(changed.map((c) => rootKey(c)));
  // Functions to look up next: name -> where it is defined, what it calls, and which changed export it belongs to.
  let frontier = changed.slice(0, MAX_FRONTIER_PER_HOP).map((c) => ({
    name: c.name,
    file: c.file,
    uses: "",
    root: c,
  }));

  for (let hop = 1; hop <= MAX_HOPS && frontier.length > 0; hop++) {
    const hopFrontier = frontier.slice(0, MAX_FRONTIER_PER_HOP);
    const next: typeof frontier = [];
    const byRoot = new Map<string, typeof frontier>();
    for (const f of hopFrontier) {
      const root = packageRoot(cwd, f.file);
      byRoot.set(root, [...(byRoot.get(root) ?? []), f]);
    }
    const perRootResults = await Promise.all(
      [...byRoot.entries()].map(async ([root, fns]) => {
        // Diff files are excluded (the agent reads those hunks anyway), but a
        // later hop's own file is not: a private helper's callers usually sit
        // in the same file. Filter declaration and import lines before capping
        // so import statements cannot starve real call sites.
        const found = await findCallSites(
          cwd,
          fns.map((f) => f.name),
          excludePaths,
          root,
          hop === 1 ? 12 : 6,
          sharedCache,
          (s, name) => {
            if (isDeclarationOrImport(s, name)) return false;
            const entry = fileEntryOf(fileCache, cwd, s.path);
            // Common methods on re-exported classes need import evidence
            // even inside the defining package (including aliased default imports).
            const dot = name.lastIndexOf(".");
            if (dot >= 0 && isGenericMethod(name.slice(dot + 1))) {
              const matching = fns.filter((f) => f.name === name);
              const hasImport = matching.some((f) =>
                f.root.name === name
                  ? importsExport(s, f.root)
                  : entryImportsSymbol(entry, name.slice(0, dot)),
              );
              if (!hasImport) return false;
            }
            return !importLinesOf(entry).has(s.line);
          },
        );
        return { fns, found };
      }),
    );
    for (const { fns, found } of perRootResults) {
      for (const fn of fns) {
        const sites = (found.get(fn.name) ?? []).map((s) =>
          withContext(fileEntryOf(fileCache, cwd, s.path).lines, s),
        );
        if (sites.length === 0) continue;
        groups.push({
          name: fn.name,
          root: fn.root,
          via: fn.uses ? { file: fn.file, uses: fn.uses } : undefined,
          sites,
        });
        for (const s of sites) {
          if (next.length >= MAX_FRONTIER_PER_HOP) break;
          const enclosing = enclosingFunction(
            fileEntryOf(fileCache, cwd, s.path),
            s.line,
          );
          const enclosingKey = `${fn.root.file}\0${enclosing ?? ""}`;
          if (!enclosing || seen.has(enclosingKey)) continue;
          seen.add(enclosingKey);
          next.push({
            name: enclosing,
            file: s.path,
            uses: fn.name,
            root: fn.root,
          });
        }
      }
    }
    frontier = next;
  }

  // Cross-package callers. The per-package search above deliberately scopes each
  // export to its own package to avoid same-named functions in unrelated
  // packages, but that hides the one caller a monorepo change most often
  // breaks: a sibling package that imports the changed export. Search the whole
  // checkout for the changed exports and keep a site only when its file is in a
  // different package AND imports the symbol: the import gate separates a real
  // consumer from an unrelated same-named definition.
  const declarations = new Map<
    string,
    { roots: Set<string>; exports: ChangedExport[] }
  >();
  for (const c of changed) {
    const decl = declarations.get(c.name) ?? {
      roots: new Set<string>(),
      exports: [],
    };
    decl.roots.add(packageRoot(cwd, c.file));
    decl.exports.push(c);
    declarations.set(c.name, decl);
  }
  const wide = await findCallSites(
    cwd,
    changed.map((c) => c.name),
    excludePaths,
    "",
    12,
    sharedCache,
    (s, name) => {
      const decl = declarations.get(name);
      if (
        !decl ||
        decl.roots.has(packageRoot(cwd, s.path)) ||
        isDeclarationOrImport(s, name)
      ) {
        return false;
      }
      const entry = fileEntryOf(fileCache, cwd, s.path);
      return (
        !importLinesOf(entry).has(s.line) &&
        decl.exports.some((exp) => importsExport(s, exp))
      );
    },
  );
  const crossByExport = new Map<string, CallSite[]>();
  for (const c of changed) {
    const key = rootKey(c);
    if (crossByExport.has(key)) continue;
    const extra = (wide.get(c.name) ?? [])
      .filter((site) => importsExport(site, c))
      .map((site) =>
        withContext(fileEntryOf(fileCache, cwd, site.path).lines, site),
      );
    if (extra.length > 0) crossByExport.set(key, extra);
  }
  if (crossByExport.size === 0) return groups;

  // Merge cross-package sites into each changed export's existing group (or add
  // a group when its only callers are cross-package), deduped by path:line.
  const merged: CallSiteGroup[] = [];
  const done = new Set<string>();
  for (const g of groups) {
    const gKey = !g.via && g.root ? rootKey(g.root) : undefined;
    const extra = gKey ? crossByExport.get(gKey) : undefined;
    if (!extra || !gKey) {
      merged.push(g);
      continue;
    }
    const seenSite = new Set(g.sites.map((s) => `${s.path}:${s.line}`));
    const add = extra.filter((s) => !seenSite.has(`${s.path}:${s.line}`));
    merged.push(add.length ? { ...g, sites: [...g.sites, ...add] } : g);
    done.add(gKey);
  }
  for (const c of changed) {
    const key = rootKey(c);
    const extra = crossByExport.get(key);
    if (!extra || done.has(key)) continue;
    merged.push({ name: c.name, root: c, sites: extra });
    done.add(key);
  }
  return merged;
}

function isDeclarationOrImport(site: CallSite, name: string): boolean {
  return (
    /^import\b/.test(site.text) ||
    (isTsJsFile(site.path)
      ? !name.includes(".") && FN_DECL.test(site.text)
      : nonTsJsFunctionDeclaration(site.path, site.text) === name)
  );
}

/**
 * Render call-site blocks bounded to `maxChars`, returning both the rendered
 * string and how many leading groups fit in full without truncation.
 */
export function renderCallSitesSelection(
  groups: readonly CallSiteGroup[],
  pathPrefix = "",
  maxChars = MAX_CALL_SITES_CHARS,
): { readonly text: string; readonly includedCount: number } {
  const blocks = groups.map((g) => {
    const head = g.via
      ? `\`${g.name}\` (${pathPrefix}${g.via.file}) calls \`${g.via.uses}\`, so its callers inherit the change:`
      : `\`${g.name}\` (changed in this diff) is called from:`;
    return `${head}\n${g.sites
      .map((s) => {
        const ctx = (s.context ?? []).map((c) => `      | ${c}`).join("\n");
        return `${ctx ? `${ctx}\n` : ""}- ${pathPrefix}${s.path}:${s.line}  ${s.text}`;
      })
      .join("\n")}`;
  });
  if (blocks.length === 0 || maxChars <= 0) {
    return { text: "", includedCount: 0 };
  }
  const full = blocks.join("\n\n");
  if (full.length <= maxChars) {
    return { text: full, includedCount: blocks.length };
  }

  const kept: string[] = [];
  let length = 0;
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i] ?? "";
    const remaining = blocks.length - i;
    const omitSuffix = `\n\n... (${remaining} more call-site ${remaining === 1 ? "group" : "groups"} omitted)`;
    const sepLen = kept.length > 0 ? 2 : 0;
    const nextRemaining = blocks.length - (i + 1);
    const nextSuffixLen =
      nextRemaining > 0
        ? `\n\n... (${nextRemaining} more call-site ${nextRemaining === 1 ? "group" : "groups"} omitted)`
            .length
        : 0;
    if (length + sepLen + block.length + nextSuffixLen <= maxChars) {
      kept.push(block);
      length += sepLen + block.length;
      continue;
    }
    if (kept.length === 0) {
      const truncSuffix = "\n... (call sites truncated)";
      const budget = Math.max(0, maxChars - truncSuffix.length);
      if (budget === 0) {
        return { text: block.slice(0, maxChars), includedCount: 0 };
      }
      const cut = block.slice(0, budget);
      const lastNl = cut.lastIndexOf("\n");
      const trimmed = lastNl > 0 ? cut.slice(0, lastNl) : cut;
      return {
        text: `${trimmed}${truncSuffix}`.slice(0, maxChars),
        includedCount: 0,
      };
    }
    const base = kept.join("\n\n");
    return {
      text:
        base.length + omitSuffix.length <= maxChars
          ? `${base}${omitSuffix}`
          : base.slice(0, maxChars),
      includedCount: kept.length,
    };
  }
  return {
    text: kept.join("\n\n").slice(0, maxChars),
    includedCount: kept.length,
  };
}

/** Prompt section: one block per export with its callers outside the diff, capped at `maxChars`. */
export function renderCallSites(
  groups: readonly CallSiteGroup[],
  pathPrefix = "",
  maxChars = MAX_CALL_SITES_CHARS,
): string {
  return renderCallSitesSelection(groups, pathPrefix, maxChars).text;
}
