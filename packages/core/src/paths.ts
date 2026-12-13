import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, parse, relative, resolve, sep } from "node:path";

const MAX_SYMLINK_HOPS = 40;

function isWithin(parent: string, child: string): boolean {
  const prefix = parent.endsWith(sep) ? parent : parent + sep;
  return child === parent || child.startsWith(prefix);
}

function splitPathSegments(p: string): string[] {
  const { root } = parse(p);
  const rest = root ? p.slice(root.length) : p;
  const sepRe = sep === "\\" ? /[\\/]+/ : /\/+/;
  return rest.split(sepRe).filter(Boolean);
}

function resolveCanonicalPath(
  realBase: string,
  relFromBase: string,
  relPath: string,
): string {
  const remaining = splitPathSegments(relFromBase);
  let current = realBase;
  let hops = 0;

  while (remaining.length > 0) {
    const seg = remaining.shift();
    if (seg === undefined || seg === "." || seg === "") {
      continue;
    }
    if (seg === "..") {
      current = dirname(current);
      continue;
    }

    const next = resolve(current, seg);
    let stat: ReturnType<typeof lstatSync> | null = null;
    try {
      stat = lstatSync(next);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        // Non-existent path component cannot be a symlink itself; advance
        // lexically and keep processing remaining segments (e.g. `..`).
        current = next;
        continue;
      }
      throw new Error(`Path "${relPath}" escapes the workspace root`);
    }

    if (stat.isSymbolicLink()) {
      hops += 1;
      if (hops > MAX_SYMLINK_HOPS) {
        throw new Error(`Path "${relPath}" escapes the workspace root`);
      }
      const linkTarget = readlinkSync(next);
      const targetSegments = splitPathSegments(linkTarget);
      if (isAbsolute(linkTarget)) {
        current = parse(linkTarget).root;
      }
      remaining.unshift(...targetSegments);
      continue;
    }

    current = next;
  }

  return current;
}

/**
 * Resolve a config-supplied or caller-supplied path against a trusted root and
 * reject anything that escapes it (including `../` traversal, outside absolute
 * paths, null bytes, symlinks, symlinked ancestor directories, dangling symlink
 * chains, and excessive symlink hop depths).
 */
export function resolveWithin(root: string, relPath: string): string {
  if (root.includes("\0") || relPath.includes("\0")) {
    throw new Error(`Path "${relPath}" escapes the workspace root`);
  }
  const base = resolve(root);
  const abs = resolve(base, relPath);
  if (!existsSync(base)) {
    if (!isWithin(base, abs)) {
      throw new Error(`Path "${relPath}" escapes the workspace root`);
    }
    return abs;
  }
  const realBase = realpathSync(base);
  if (isWithin(base, abs)) {
    const relFromBase = relative(base, abs);
    const canonicalTarget = resolveCanonicalPath(
      realBase,
      relFromBase,
      relPath,
    );
    if (!isWithin(realBase, canonicalTarget)) {
      throw new Error(`Path "${relPath}" escapes the workspace root`);
    }
    return abs;
  }
  if (isAbsolute(relPath)) {
    const canonicalTarget = resolveCanonicalPath(
      parse(relPath).root,
      relPath,
      relPath,
    );
    if (isWithin(realBase, canonicalTarget)) {
      return canonicalTarget;
    }
  }
  throw new Error(`Path "${relPath}" escapes the workspace root`);
}
