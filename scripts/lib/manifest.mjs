/**
 * Subprocess-free package manifest, license, bounded DSH compatibility, peer
 * parity, distribution, and reviewed browser artifact checks.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { compareSemver, isNumericIdentifier, parseExactSemver, parseSemver } from './semver.mjs';

export const LICENSE_FILE = 'LICENSE';
const EXPECTED_LICENSE = 'MIT';
const LICENSE_HEADER = 'MIT License';
const SCOPED_PACKAGE_NAME = /^@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/u;
const LOCAL_SCOPE_PREFIX = '@local/';
const DSH_PEER_PREFIX = '@deepseek-ai/dsh';
const BOUNDED_COMPARATOR_PAIR = /^>=(\S+) +<(\S+)-0$/u;
const ALPHA_PRERELEASE = /(?:^|-)alpha(?:\d|-|$)/iu;
const REQUIRED_FILES = [LICENSE_FILE, 'index.js', 'client.js', 'cordis.patch.yml', 'icon.svg', 'README.md'];
const REVIEWED_MERMAID_VERSION = '12.3.0';
const REVIEWED_MERMAID_SHA256 = '336df803d87a38b70a01e736e666c8f7601d2ce42f5e47c8fafe5d721074b9a3';
const MERMAID_BROWSER_ENTRY = 'mermaid/dist/mermaid.min.js';
const ALLOWED_PROFILES = new Set(['web', 'desktop']);
const RELEASE_STATUSES = new Set(['compatible', 'incompatible']);
const HOST_SERVICE_PEERS = new Map([
  ['webServer', '@deepseek-ai/dsh-host-webserver'],
]);
const CLIENT_SERVICE_PEERS = new Map([
  ['locale', '@deepseek-ai/dsh-client-locale'],
  ['theme', '@deepseek-ai/dsh-client-ui-theme'],
]);
const DEEPSEEK_SCOPED_IMPORT = /(['"])(@deepseek-ai\/[a-z0-9][a-z0-9._-]*)(?:\/[^'"]*)?\1/gu;
const PRIVATE_DIST_PATTERNS = [
  /^(?:scripts|\.githooks|\.git|node_modules)(?:\/|$)/u,
  /(?:^|\/)(?:\.?mise(?:\.[^/]+)?\.toml|(?:\.mise|mise)\/config\.toml)$/u,
  /(?:\.env|\.log$|\.tgz$)/u,
];

/** Boundary error thrown on any manifest, compatibility, or distribution contract violation. */
export class ManifestError extends Error {}

/** Reject non-object JSON values before reading named manifest sections. */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Reject alpha prereleases and numeric-leading prereleases (such as `-0` or `-1`),
 * because numeric prerelease identifiers sort strictly below `alpha` under SemVer 2.0.0.
 */
function isDisallowedPrerelease(version) {
  return (
    version.prerelease.length > 0 &&
    (isNumericIdentifier(version.prerelease[0]) || version.prerelease.some((part) => ALPHA_PRERELEASE.test(part)))
  );
}

/**
 * Require single-line trimmed bounded comparator pairs (`>=lower <upper-0`) without
 * alpha or numeric-leading lower bounds, so manifests neither pin one release nor admit next-minor prereleases.
 */
function parseBoundedRange(range, label) {
  if (typeof range !== 'string' || range !== range.trim() || !range) {
    throw new ManifestError(`manifest: ${label} must be a trimmed bounded SemVer range`);
  }
  const branches = [];
  for (const rawBranch of range.split(/ *\|\| */u)) {
    const match = BOUNDED_COMPARATOR_PAIR.exec(rawBranch);
    if (!match) {
      throw new ManifestError(`manifest: ${label} must use ">=lower <upper-0" bounded range syntax: ${range}`);
    }
    const low = parseSemver(match[1]);
    const upperBase = parseExactSemver(match[2]);
    if (!low || !upperBase || isDisallowedPrerelease(low)) {
      throw new ManifestError(`manifest: ${label} has invalid or alpha range bounds: ${range}`);
    }
    const ceiling = { ...upperBase, prerelease: ['0'] };
    if (compareSemver(low, ceiling) >= 0) {
      throw new ManifestError(`manifest: ${label} lower bound must precede upper ceiling: ${range}`);
    }
    branches.push({ low, ceiling });
  }
  return branches;
}

/** Match DSH's `includePrerelease: true` range check against parsed bounded branches. */
function satisfiesBoundedRange(version, branches) {
  return branches.some(({ low, ceiling }) => compareSemver(version, low) >= 0 && compareSemver(version, ceiling) < 0);
}

/** Distribution is an explicit allowlist, not whatever happens to be in a checkout. */
function checkManifestShape(manifest) {
  if (!isPlainObject(manifest)) {
    throw new ManifestError('manifest: package.json must be a JSON object');
  }
  if (manifest.type !== 'module' || typeof manifest.name !== 'string' || !SCOPED_PACKAGE_NAME.test(manifest.name)) {
    throw new ManifestError('manifest: require scoped ESM package');
  }
  if (manifest.name.startsWith(LOCAL_SCOPE_PREFIX) && manifest.private !== true) {
    throw new ManifestError('manifest: @local/* packages must set "private": true');
  }
  if (!parseSemver(manifest.version)) {
    throw new ManifestError('manifest: require a valid SemVer release version');
  }
  for (const key of ['devDependencies', 'optionalDependencies']) {
    if (Object.keys(manifest[key] ?? {}).length) {
      throw new ManifestError(`dependency review required: ${key} must remain empty`);
    }
  }
  if (!Array.isArray(manifest.files) || !manifest.files.length) {
    throw new ManifestError('manifest: missing distribution allowlist');
  }
}

/** Keep package license metadata and the distributed LICENSE file aligned. */
function checkLicense(manifest, read) {
  if (manifest.license !== EXPECTED_LICENSE) {
    throw new ManifestError(`manifest: license must be ${EXPECTED_LICENSE}`);
  }
  const licenseText = read(LICENSE_FILE);
  if (!licenseText.startsWith(`${LICENSE_HEADER}\n`)) {
    throw new ManifestError(`manifest: ${LICENSE_FILE} must begin with ${LICENSE_HEADER}`);
  }
}

/** Verify tested DSH releases are valid non-alpha versions consistent with `engines.dsh`. */
function checkDshReleases(releases, dshBranches) {
  if (!isPlainObject(releases) || !Object.keys(releases).length) {
    throw new ManifestError('manifest: dsh.compatibility.dshReleases must list verified releases');
  }
  let compatibleCount = 0;
  for (const [version, status] of Object.entries(releases)) {
    const parsed = parseSemver(version);
    if (!parsed || isDisallowedPrerelease(parsed)) {
      throw new ManifestError(`manifest: invalid or alpha dshReleases version: ${version}`);
    }
    if (!RELEASE_STATUSES.has(status)) {
      throw new ManifestError(`manifest: invalid dshReleases status for ${version}: ${status}`);
    }
    const inRange = satisfiesBoundedRange(parsed, dshBranches);
    if (status === 'compatible') {
      if (!inRange) throw new ManifestError(`manifest: compatible release ${version} falls outside engines.dsh`);
      compatibleCount += 1;
    } else if (inRange) {
      throw new ManifestError(`manifest: incompatible release ${version} falls inside engines.dsh`);
    }
  }
  if (compatibleCount === 0) {
    throw new ManifestError('manifest: dsh.compatibility.dshReleases requires at least one compatible release');
  }
}

/** Keep `engines.dsh` and `dsh.compatibility` bounded, aligned, and profile-scoped. */
function checkCompatibility(manifest) {
  if (!isPlainObject(manifest.engines)) {
    throw new ManifestError('manifest: engines must be an object');
  }
  const dshRange = manifest.engines.dsh;
  const dshBranches = parseBoundedRange(dshRange, 'engines.dsh');
  const compatibility = manifest.dsh?.compatibility;
  if (!isPlainObject(compatibility)) {
    throw new ManifestError('manifest: missing dsh.compatibility metadata');
  }
  if (compatibility.dsh !== dshRange) {
    throw new ManifestError('manifest: dsh.compatibility.dsh must match engines.dsh');
  }
  checkDshReleases(compatibility.dshReleases, dshBranches);
  const profiles = compatibility.profiles;
  if (
    !Array.isArray(profiles) || !profiles.length || new Set(profiles).size !== profiles.length ||
    profiles.some((profile) => !ALLOWED_PROFILES.has(profile))
  ) {
    throw new ManifestError('manifest: dsh.compatibility.profiles must list unique supported profiles');
  }
  return dshRange;
}

/** Map live runtime Cordis `inject` service arrays to their owning DSH peer packages. */
function mapServicePeers(services, peerMap, label) {
  if (!Array.isArray(services) || new Set(services).size !== services.length) {
    throw new ManifestError(`manifest: ${label} runtime inject must be an array of unique service names`);
  }
  return services.map((service) => {
    if (typeof service !== 'string' || !peerMap.has(service)) {
      throw new ManifestError(`manifest: unmapped ${label} runtime service ${JSON.stringify(service)}`);
    }
    return peerMap.get(service);
  });
}

/** Collect every `@deepseek-ai/*` package imported or type-referenced by a source module. */
function sourceReferencedPeers(path, read) {
  const peers = [];
  for (const match of read(path).matchAll(DEEPSEEK_SCOPED_IMPORT)) {
    peers.push(match[2]);
  }
  return peers;
}

/** Prevent drift between declared `peerDependencies`, runtime services, and `engines.dsh`. */
function checkPeerDependencies(manifest, dshRange, clientInject, runtimeContracts, read) {
  if (!isPlainObject(manifest.peerDependencies)) {
    throw new ManifestError('manifest: peerDependencies must be an object');
  }
  for (const clientPeer of mapServicePeers(runtimeContracts.clientInject, CLIENT_SERVICE_PEERS, 'client')) {
    if (!clientInject.includes(clientPeer)) {
      throw new ManifestError(`manifest: dsh.client.inject missing runtime client service peer ${clientPeer}`);
    }
  }
  const expected = new Set([
    ...clientInject,
    ...mapServicePeers(runtimeContracts.hostInject, HOST_SERVICE_PEERS, 'host'),
    ...sourceReferencedPeers('index.js', read),
    ...sourceReferencedPeers('client.js', read),
  ]);
  for (const name of expected) {
    if (!Object.hasOwn(manifest.peerDependencies, name)) {
      throw new ManifestError(`manifest: peerDependencies missing ${name}`);
    }
  }
  for (const [name, range] of Object.entries(manifest.peerDependencies)) {
    if (!expected.has(name)) {
      throw new ManifestError(`manifest: unreferenced peer dependency ${name}`);
    }
    parseBoundedRange(range, `peerDependencies[${name}]`);
    if ((name === DSH_PEER_PREFIX || name.startsWith(`${DSH_PEER_PREFIX}-`)) && range !== dshRange) {
      throw new ManifestError(`manifest: peerDependencies[${name}] must match engines.dsh`);
    }
  }
}

/** Pin and byte checks bind the managed browser dependency to the reviewed artifact. */
function checkReviewedDependency(manifest, read, root) {
  const dependencies = isPlainObject(manifest.dependencies) ? manifest.dependencies : {};
  if (Object.keys(dependencies).length !== 1 || dependencies.mermaid !== REVIEWED_MERMAID_VERSION) {
    throw new ManifestError('dependency review required: only the exact reviewed Mermaid version is allowed');
  }
  const lock = read('pnpm-lock.yaml');
  if (
    !lock.includes(`specifier: ${REVIEWED_MERMAID_VERSION}`) || !lock.includes(`mermaid@${REVIEWED_MERMAID_VERSION}`)
  ) {
    throw new ManifestError('reviewed dependency must be pinned in pnpm-lock.yaml');
  }
  const require = createRequire(resolve(root, 'package.json'));
  const browser = readFileSync(require.resolve(MERMAID_BROWSER_ENTRY));
  const digest = createHash('sha256').update(browser).digest('hex');
  if (digest !== REVIEWED_MERMAID_SHA256) {
    throw new ManifestError('installed Mermaid browser artifact differs from reviewed bytes');
  }
}

/** One path policy is shared by every distribution entry. */
function distributionMatches(pattern, files) {
  if (
    typeof pattern !== 'string' || pattern.startsWith('/') || pattern.includes('..') || !/^[\w./*-]+$/u.test(pattern)
  ) throw new ManifestError('manifest: unsafe distribution path');
  const matcher = new RegExp(
    `^${pattern.replace(/[.+?^${}()|[\]\\]/gu, '\\$&').replaceAll('*', '[^/]*')}(?:/.*)?$`,
    'u',
  );
  const matches = files.filter((file) => matcher.test(file));
  if (!matches.length) throw new ManifestError(`manifest: empty distribution entry ${pattern}`);
  return matches;
}

/** Files must be explicitly distributable before exports can expose them. */
function checkDistribution(manifest, files) {
  const listed = new Set();
  for (const pattern of manifest.files) {
    const matches = distributionMatches(pattern, files);
    for (const path of matches) {
      if (PRIVATE_DIST_PATTERNS.some((rule) => rule.test(path))) {
        throw new ManifestError(`manifest: private tooling in distribution: ${path}`);
      }
      listed.add(path);
    }
  }
  for (const path of REQUIRED_FILES) {
    if (!listed.has(path)) throw new ManifestError(`manifest: required artifact not distributed: ${path}`);
  }
  return listed;
}

/** An export must exist in the publishable file set, not only the working tree. */
function checkExports(manifest, files, listed) {
  const targets = Object.values(manifest.exports ?? {});
  if (!targets.length || manifest.exports['.'] !== './index.js' || manifest.exports['./client'] !== './client.js') {
    throw new ManifestError('manifest: missing host/client exports');
  }
  for (const target of targets) {
    if (typeof target !== 'string' || !target.startsWith('./')) {
      throw new ManifestError('manifest: exports must be local file targets');
    }
    const pattern = target.slice(2);
    const matcher = new RegExp(`^${pattern.replaceAll('.', '\\.').replaceAll('*', '[^/]*')}$`, 'u');
    const matches = files.filter((path) => matcher.test(path));
    if (!matches.length || matches.some((path) => !listed.has(path))) {
      throw new ManifestError(`manifest: export missing from distribution: ${target}`);
    }
  }
}

/** Validate `dsh.bundle`, `dsh.client`, patch linkage, locale parity, and vendor coverage together. */
function checkLoaderMetadata(manifest, files, listed, runtimeContracts, read) {
  if (runtimeContracts.clientId !== manifest.name) {
    throw new ManifestError('manifest: client loader id does not match package name');
  }
  if (manifest.dsh?.bundle?.patch !== './cordis.patch.yml' || manifest.dsh?.client?.platform !== 'web') {
    throw new ManifestError('manifest: missing bundle/client contract');
  }
  const clientInject = manifest.dsh.client.inject;
  if (
    !Array.isArray(clientInject) || !clientInject.length || new Set(clientInject).size !== clientInject.length ||
    clientInject.some((entry) => typeof entry !== 'string' || !SCOPED_PACKAGE_NAME.test(entry))
  ) {
    throw new ManifestError('manifest: dsh.client.inject must list unique scoped client peer packages');
  }
  const patch = read('cordis.patch.yml');
  if (!patch.includes(manifest.name)) throw new ManifestError('patch package name does not match manifest');
  const locales = files.filter((path) => /^locale\/[^/]+\.json$/u.test(path));
  const localeKeys = locales.map((path) => Object.keys(JSON.parse(read(path))).sort().join('\n'));
  if (locales.length < 2 || new Set(localeKeys).size !== 1) {
    throw new ManifestError('locale dictionaries must have matching keys');
  }
  for (const path of files.filter((file) => file.startsWith('vendor/'))) {
    if (!listed.has(path)) throw new ManifestError(`vendor asset missing from distribution: ${path}`);
  }
  return clientInject;
}

/** Run each manifest, compatibility, peer, and distribution phase as an independent flat step. */
export function checkManifest(manifest, files, runtimeContracts, { read, root }) {
  checkManifestShape(manifest);
  checkLicense(manifest, read);
  const dshRange = checkCompatibility(manifest);
  const listed = checkDistribution(manifest, files);
  checkExports(manifest, files, listed);
  const clientInject = checkLoaderMetadata(manifest, files, listed, runtimeContracts, read);
  checkPeerDependencies(manifest, dshRange, clientInject, runtimeContracts, read);
  checkReviewedDependency(manifest, read, root);
}
