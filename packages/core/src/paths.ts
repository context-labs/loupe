import { existsSync, realpathSync } from "node:fs";
import { resolve, sep } from "node:path";

/**
 * Resolve a config-supplied path against a trusted root and reject anything
 * that escapes it. The path comes from the reviewed PR's `.loupe.json`, so an
 * absolute path or `../` traversal must not reach a file outside the checkout.
 */
export function resolveWithin(root: string, relPath: string): string {
  const base = resolve(root);
  const abs = resolve(base, relPath);
  const contains = (parent: string, child: string): boolean =>
    child === parent || child.startsWith(parent + sep);
  if (!contains(base, abs)) {
    throw new Error(`Path "${relPath}" escapes the workspace root`);
  }
  // `resolve` is purely lexical, so the check above still passes a symlink that
  // points out of the tree. A fork author controls `.loupe.json` and the
  // checkout (actions/checkout materializes symlinks), so follow the links:
  // compare the REAL path against the REAL root. A path that does not exist yet
  // cannot be a symlink escape at read time, so the lexical check stands for it.
  if (existsSync(abs)) {
    const realBase = realpathSync(base);
    const real = realpathSync(abs);
    if (!contains(realBase, real)) {
      throw new Error(`Path "${relPath}" escapes the workspace root`);
    }
  }
  return abs;
}
