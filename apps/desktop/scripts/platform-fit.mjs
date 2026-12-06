// Which installed packages belong in a package for another platform (build-host.mjs): npm's
// `os` / `cpu` fields, as npm reads them.

/**
 * `["darwin"]`, `["!win32"]`: whether a package is for `value`. Absent or empty: every platform.
 * @param {unknown} list
 * @param {string} value
 */
export function fitsList(list, value) {
  if (!Array.isArray(list) || list.length === 0) return true;
  if (list.includes(`!${value}`)) return false;
  const allowed = list.filter((v) => typeof v === "string" && !v.startsWith("!"));
  return allowed.length === 0 || allowed.includes(value);
}

/**
 * Whether a package (its package.json) runs on the target platform and CPU.
 * @param {{ os?: unknown; cpu?: unknown }} pkg
 * @param {{ platform: string; arch: string }} target
 */
export function fitsTarget(pkg, target) {
  return fitsList(pkg.os, target.platform) && fitsList(pkg.cpu, target.arch);
}
