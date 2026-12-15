/**
 * Pure, zero-dependency SemVer 2.0.0 parsing, formatting, and comparison
 * shared by tool-floor checks and package manifest compatibility validation.
 */

const SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/u;
const FIRST_VERSION_TOKEN = /(?:^|[^\d.])(\d+\.\d+\.\d+(?:[.-][\w.-]+)?)/u;
const NUMERIC_IDENT = /^(?:0|[1-9]\d*)$/u;
const LEADING_ZERO_NUMERIC = /^0\d+$/u;

/** Parse a SemVer 2.0.0 string without build metadata; invalid inputs return null. */
export function parseSemver(text) {
  if (typeof text !== 'string') return null;
  const match = SEMVER_PATTERN.exec(text);
  if (!match) return null;
  const prerelease = match[4] ? match[4].split('.') : [];
  if (prerelease.some((part) => LEADING_ZERO_NUMERIC.test(part))) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
  };
}

/** Require an exact X.Y.Z release without prerelease tags for pinned tool floors and ceilings. */
export function parseExactSemver(text) {
  const parsed = parseSemver(text);
  return parsed && parsed.prerelease.length === 0 ? parsed : null;
}

/**
 * Inspect only the first version-like token in CLI output (for example `deno --version`,
 * which also prints V8 and TypeScript) so a rejected pre-release or 4-part version cannot
 * fall through and match a later line.
 */
export function parseFirstExactSemver(text) {
  const token = FIRST_VERSION_TOKEN.exec(text)?.[1];
  return token ? parseExactSemver(token) : null;
}

/** Render a parsed SemVer object back to its canonical string form for diagnostics. */
export function formatSemver(version) {
  const core = `${version.major}.${version.minor}.${version.patch}`;
  return version.prerelease.length > 0 ? `${core}-${version.prerelease.join('.')}` : core;
}

/** Report whether a SemVer prerelease identifier is purely numeric per SemVer 2.0.0. */
export function isNumericIdentifier(identifier) {
  return NUMERIC_IDENT.test(identifier);
}

/** Order prerelease identifiers per SemVer 2.0.0 so `-0` ceilings bound prereleases accurately. */
function compareIdentifiers(left, right) {
  const leftNumeric = NUMERIC_IDENT.test(left);
  const rightNumeric = NUMERIC_IDENT.test(right);
  if (leftNumeric && rightNumeric) return Number(left) - Number(right);
  if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Compare prerelease segments where an absent prerelease outranks any prerelease tuple. */
function comparePrerelease(left, right) {
  if (left.length === 0 && right.length === 0) return 0;
  if (left.length === 0) return 1;
  if (right.length === 0) return -1;
  const limit = Math.min(left.length, right.length);
  for (let i = 0; i < limit; i += 1) {
    const diff = compareIdentifiers(left[i], right[i]);
    if (diff !== 0) return diff;
  }
  return left.length - right.length;
}

/** Total SemVer 2.0.0 order for tool floors, range bounds, and verified release entries. */
export function compareSemver(left, right) {
  if (left.major !== right.major) return left.major - right.major;
  if (left.minor !== right.minor) return left.minor - right.minor;
  if (left.patch !== right.patch) return left.patch - right.patch;
  return comparePrerelease(left.prerelease, right.prerelease);
}
