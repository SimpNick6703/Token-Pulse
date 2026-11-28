import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Safely stat a path, returning null if removed or inaccessible mid-scan.
 * @param {string} filePath
 * @returns {import('node:fs').Stats | null}
 */
export function safeStat(filePath) {
  try {
    return statSync(filePath);
  } catch {
    return null;
  }
}

/**
 * Recursively collect regular files matching predicate beneath dir (symlinks skipped, depth-bounded).
 * @param {string} dir
 * @param {(name: string, fullPath: string) => boolean} predicate
 * @param {string[]} [results]
 * @param {number} [depth]
 * @param {number} [maxDepth]
 * @returns {string[]}
 */
export function collectFiles(dir, predicate, results = [], depth = 0, maxDepth = 8) {
  if (depth > maxDepth) return results;
  let entries = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const ent of entries) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) collectFiles(full, predicate, results, depth + 1, maxDepth);
    else if (ent.isFile() && predicate(ent.name, full)) results.push(full);
  }
  return results;
}

/**
 * Check whether a file path contains an exact directory/file segment on POSIX or Windows.
 * @param {string} fullPath
 * @param {string} segment
 * @returns {boolean}
 */
export function hasPathSegment(fullPath, segment) {
  return String(fullPath || '').split(/[\\/]/).includes(segment);
}

/**
 * Extract the decoded leaf directory name from a file:// URI or POSIX/Windows path.
 * @param {string} uriOrPath
 * @returns {string}
 */
export function workspaceBasename(uriOrPath) {
  const raw = String(uriOrPath || '').trim();
  if (!raw) return '';
  let cleaned = raw.replace(/^file:\/\//i, '');
  try {
    cleaned = decodeURIComponent(cleaned);
  } catch {
    // Keep partially encoded path if malformed percent sequences exist.
  }
  return cleaned.split(/[\\/]/).filter(Boolean).pop() || '';
}
