import { extname } from "node:path";

export type SourceFunctionSpan = {
  readonly name: string;
  readonly qualifier?: string;
  readonly startLine: number;
  readonly endLine: number;
};

const PYTHON_FUNCTION = /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\b/;
const PYTHON_CLASS = /^\s*class\s+([A-Za-z_]\w*)\b/;
const GO_FUNCTION = /^\s*func\s+(?:\(([^)]*)\)\s*)?([A-Za-z_]\w*)\s*(?=[([])/;
const GO_TOP_LEVEL_DECLARATION = /^\s*(?:func|type|var|const|import|package)\b/;
const RUST_FUNCTION =
  /^\s*(?:#\[[^\]]*\]\s*)*(?:pub(?:\([^)]*\))?\s+)?(?:(?:const|async|unsafe|default)\s+|extern(?:\s+"[^"]*")?\s+)*fn\s+([A-Za-z_]\w*)\b/;
const ELIXIR_FUNCTION = /^\s*def(?:macro)?p?\s+([a-z_][\w?!]*)/;
const ELIXIR_MODULE = /^\s*defmodule\s+([A-Z][\w.]*)/;
const ELIXIR_HEADER_CONTINUATION = /^(?:(?:when|and|or|in|do)\b(?![?!])|,)/;
const ELIXIR_INCOMPLETE_HEADER =
  /(?:[,+*/<>=|&^\\-]|\b(?:when|and|or|not|in))$/;

const HASH_NOISE =
  /"""(?:\\[\s\S]|(?!""")[^\\])*"""|'''(?:\\[\s\S]|(?!''')[^\\])*'''|"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'|#[^\n]*/g;
const ELIXIR_NOISE =
  /~[a-zA-Z](?:\/(?:\\.|[^/\\])*\/|\((?:\\.|[^)\\])*\)|\[(?:\\.|[^\]\\])*\]|\{(?:\\.|[^}\\])*\}|<(?:\\.|[^>\\])*>|\|(?:\\.|[^|\\])*\|)[a-zA-Z]*|(?<!\w)\?(?:\\.|[^\n])|(?:~[a-zA-Z])?(?:"""(?:\\[\s\S]|(?!""")[^\\])*"""|'''(?:\\[\s\S]|(?!''')[^\\])*'''|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*')[a-zA-Z]*|#[^\n]*/g;
const BRACED_NOISE =
  /\b[bc]?r(#{0,255})"[\s\S]*?"\1|`[^`]*`|\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\.|[^'\\\n])'/g;

function codeLines(lines: readonly string[], noise: RegExp): string[] {
  return lines
    .join("\n")
    .replace(noise, (match) => match.replace(/[^\n]/g, " "))
    .split("\n");
}

export function nonTsJsFunctionDeclaration(
  path: string,
  line: string,
): string | undefined {
  switch (extname(path)) {
    case ".py":
      return PYTHON_FUNCTION.exec(line)?.[1];
    case ".go":
      return GO_FUNCTION.exec(line)?.[2];
    case ".rs":
      return RUST_FUNCTION.exec(line)?.[1];
    case ".ex":
    case ".exs":
      return ELIXIR_FUNCTION.exec(line)?.[1];
  }
  return undefined;
}

export function collectNonTsJsFunctions(
  path: string,
  lines: readonly string[],
): readonly SourceFunctionSpan[] | undefined {
  const extension = extname(path);
  switch (extension) {
    case ".py":
      return pythonFunctions(codeLines(lines, HASH_NOISE));
    case ".go":
    case ".rs":
      return bracedFunctions(codeLines(lines, BRACED_NOISE), extension);
    case ".ex":
    case ".exs":
      return elixirFunctions(codeLines(lines, ELIXIR_NOISE));
  }
  return undefined;
}

type FunctionStart = Omit<SourceFunctionSpan, "endLine">;

function indentWidth(line: string): number {
  let width = 0;
  for (const char of line) {
    if (char === " ") width++;
    else if (char === "\t") width += 8 - (width % 8);
    else break;
  }
  return width;
}

function pythonFunctions(lines: readonly string[]): SourceFunctionSpan[] {
  const spans: SourceFunctionSpan[] = [];
  const scopes: { indent: number; className?: string; fn?: FunctionStart }[] =
    [];
  let nesting = 0;
  let continued = false;
  for (const [index, line] of lines.entries()) {
    const code = line.trimEnd();
    if (!code) continue;
    const lineNo = index + 1;
    if (/^(?:(?:async\s+)?def|class)\s/.test(code)) {
      nesting = 0;
      continued = false;
    }
    if (nesting === 0 && !continued) {
      const indent = indentWidth(code);
      while ((scopes.at(-1)?.indent ?? -1) >= indent) {
        const fn = scopes.pop()?.fn;
        if (fn) spans.push({ ...fn, endLine: lineNo - 1 });
      }
      const name = PYTHON_FUNCTION.exec(code)?.[1];
      const className = PYTHON_CLASS.exec(code)?.[1];
      if (name) {
        const qualifier = scopes
          .flatMap((scope) => scope.className ?? [])
          .join(".");
        scopes.push({ indent, fn: { name, qualifier, startLine: lineNo } });
      } else if (className) {
        scopes.push({ indent, className });
      }
    }
    for (const [token] of code.matchAll(/[()[\]{}]/g)) {
      nesting = Math.max(0, nesting + ("([{".includes(token) ? 1 : -1));
    }
    continued = code.endsWith("\\");
  }
  for (const { fn } of scopes.reverse()) {
    if (fn) spans.push({ ...fn, endLine: lines.length });
  }
  return spans;
}

function bracedFunctions(
  lines: readonly string[],
  extension: ".go" | ".rs",
): SourceFunctionSpan[] {
  const spans: SourceFunctionSpan[] = [];
  const scopes: { fn: FunctionStart; depth: number }[] = [];
  let depth = 0;
  let pending:
    | {
        fn: FunctionStart;
        depth: number;
        nesting: number;
        angles: number;
        parametersClosed: boolean;
      }
    | undefined;
  for (const [index, line] of lines.entries()) {
    const lineNo = index + 1;
    const go = extension === ".go" ? GO_FUNCTION.exec(line) : null;
    const rust = extension === ".rs" ? RUST_FUNCTION.exec(line) : null;
    const name = go?.[2] ?? rust?.[1];
    if (name) {
      const qualifier = go?.[1]?.match(
        /(?:^|\s)\*?([A-Za-z_]\w*)(?:\[.*\])?\s*$/,
      )?.[1];
      pending = {
        fn: { name, qualifier, startLine: lineNo },
        depth,
        nesting: 0,
        angles: 0,
        parametersClosed: extension === ".go",
      };
    } else if (
      extension === ".go" &&
      depth === 0 &&
      pending?.nesting === 0 &&
      GO_TOP_LEVEL_DECLARATION.test(line)
    ) {
      // Go permits assembly-backed declarations without a body.
      pending = undefined;
    }
    const signature = rust ? line.slice(rust[0].length) : line;
    for (const match of signature.matchAll(/<<|<=|>=|->|=>|[()[\]{};<>]/g)) {
      const token = match[0];
      const column = match.index;
      // Skip multi-char operators (shifts, comparisons, arrows) so they do not
      // corrupt Rust generic angle depth; keep single '>' so 'Vec<Vec<T>>' works.
      if (token.length > 1) continue;
      if (token === "{") {
        // Go struct and interface literals can occur in a function signature.
        const typeLiteral =
          extension === ".go" &&
          /\b(?:struct|interface)\s*$/.test(line.slice(0, column));
        if (
          pending?.depth === depth &&
          pending.parametersClosed &&
          pending.nesting === 0 &&
          pending.angles === 0 &&
          !typeLiteral
        ) {
          scopes.push({ fn: pending.fn, depth: depth + 1 });
          pending = undefined;
        }
        depth++;
      } else if (token === "}") {
        const active = scopes.at(-1);
        if (active?.depth === depth) {
          spans.push({ ...active.fn, endLine: lineNo });
          scopes.pop();
        }
        depth--;
        if (pending && pending.depth > depth) pending = undefined;
      } else if (pending?.depth === depth) {
        if ("([".includes(token)) pending.nesting++;
        else if (")]".includes(token)) {
          pending.nesting--;
          if (token === ")" && pending.nesting === 0 && pending.angles === 0)
            pending.parametersClosed = true;
        } else if (pending.nesting === 0) {
          // Inside arrays and const blocks, < and > can be operators.
          if (token === ";" && pending.angles === 0) pending = undefined;
          else if (extension === ".rs" && token === "<") pending.angles++;
          else if (
            token === ">" &&
            signature[column - 1] !== "-" &&
            pending.angles > 0
          )
            pending.angles--;
        }
      }
    }
  }
  return spans;
}

type ElixirBlock = { module?: string; fn?: FunctionStart };

function elixirFunctions(lines: readonly string[]): SourceFunctionSpan[] {
  const scopes: ElixirBlock[] = [];
  const spans: SourceFunctionSpan[] = [];
  let pending: ElixirBlock | undefined;
  let nesting = 0;
  let continued = false;
  for (const [index, line] of lines.entries()) {
    const code = line.trim();
    if (!code) continue;
    const lineNo = index + 1;
    const name = ELIXIR_FUNCTION.exec(line)?.[1];
    const module = ELIXIR_MODULE.exec(line)?.[1];
    if ((name || module) && !/^\s/.test(line)) nesting = 0;
    if (name) {
      const qualifier = scopes.flatMap((scope) => scope.module ?? []).join(".");
      pending = { fn: { name, qualifier, startLine: lineNo } };
    } else if (module) {
      pending = { module };
    } else if (
      pending &&
      nesting === 0 &&
      !continued &&
      !ELIXIR_HEADER_CONTINUATION.test(code)
    ) {
      // A bodyless head must not claim a subsequent expression's do block.
      pending = undefined;
    }
    const tokens = line.matchAll(
      /(?<![\w.:@])(?:do:|(?:do|fn|end)\b(?![\w?!:]))|[()[\]{}]/g,
    );
    for (const [token] of tokens) {
      if (token === "end") {
        const fn = scopes.pop()?.fn;
        if (fn) spans.push({ ...fn, endLine: lineNo });
        if (nesting === 0) pending = undefined;
      } else if (token === "fn") {
        scopes.push({});
      } else if (token === "do") {
        scopes.push((nesting === 0 && pending) || {});
        if (nesting === 0) pending = undefined;
      } else if (token === "do:") {
        if (nesting === 0) {
          if (pending?.fn) spans.push({ ...pending.fn, endLine: lineNo });
          pending = undefined;
        }
      } else {
        nesting = Math.max(0, nesting + ("([{".includes(token) ? 1 : -1));
      }
    }
    continued = ELIXIR_INCOMPLETE_HEADER.test(code);
  }
  return spans;
}
