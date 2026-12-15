import { readdirSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createContext, Script } from 'node:vm';
import { compareSemver, formatSemver, parseExactSemver, parseFirstExactSemver } from './lib/semver.mjs';
import { checkManifest, LICENSE_FILE } from './lib/manifest.mjs';

// Bounds keep local gates deterministic without installing project dependencies.
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TIMEOUT_MS = 30_000;
const MAX_FILES = 300;
const MAX_BYTES = 10_000_000;
const SOURCE_EXT = /\.(?:js|mjs|json|yml|toml|svg|md)$/u;
const SOURCE_FILES = new Set([LICENSE_FILE]);
const LOCAL_SHELL = /^(?:scripts\/setup-hooks|\.githooks\/[^/]+\.d\/[^/]+|(?!\.githooks\/).+\.sh)$/u;
const TEMPLATE_SHELL = /^scripts\/setup-hooks$/u;
const BASH_SHEBANG = /^#!\s*(?:\/usr\/bin\/env\s+(?:-S\s+)?bash|\/\S*\/bash)(?:\s|$)/u;
// Pinned gate binaries and config live in mise.toml so stale global tools fail closed.
const MISE_CONFIG = 'mise.toml';
const NODE_CHECK_ARGS = ['--check', '--input-type=module'];
const SHELLCHECK_ARGS = ['--norc', '--external-sources', '--severity=style'];
const SHFMT_ARGS = ['-d', '-i', '0'];
const DENO_FMT_ARGS = [
  'fmt',
  '--no-config',
  '--no-editorconfig',
  '--indent-width',
  '2',
  '--line-width',
  '120',
  '--single-quote',
  '--ext',
  'js',
  '-',
];
const DENO_LINT_ARGS = ['lint', '--no-config', '--ext', 'js', '-'];
let toolFloors;
const verifiedTools = new Set();
const LOCAL_HOOK_DIRS = ['pre-commit.d', 'pre-merge-commit.d', 'pre-push.d'];
const EXCLUDED_DIRS = new Set(['.git', 'node_modules', '.githooks']);
const MODES = new Set(['full', 'staged', 'smoke', 'pnpm-floor']);
const PRIVACY_PATTERNS = [
  /\/(?:Users|home)\/[A-Za-z0-9_.-]+\//u,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/u,
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/u,
];
const UNSAFE_SOURCE = /\b(?:eval\s*\(|new\s+Function\s*\(|document\.write\s*\()/u;
const mode = process.argv[2] ?? 'full';
const IS_STAGED = mode === 'staged';

/** A single boundary error keeps command output useful without printing source secrets. */
class CheckError extends Error {}

/** Native subprocesses are bounded and never invoke a shell. */
function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: TIMEOUT_MS,
    maxBuffer: MAX_BYTES,
    ...options,
  });
  if (result.error || result.status !== 0) {
    throw new CheckError(
      `${command} failed (${result.error?.code ?? result.status}): ${(result.stderr || result.stdout || '').trim()}`,
    );
  }
  return result.stdout;
}

/** Symlinks are rejected so package checks cannot escape this checkout. */
function filesUnder(directory = ROOT) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (EXCLUDED_DIRS.has(entry.name)) continue;
    const path = resolve(directory, entry.name);
    if (entry.isSymbolicLink()) throw new CheckError(`symlink is not distributable: ${relative(ROOT, path)}`);
    if (entry.isDirectory()) files.push(...filesUnder(path));
    else if (entry.isFile()) files.push(relative(ROOT, path));
    if (files.length > MAX_FILES) throw new CheckError('source file count exceeds validation bound');
  }
  return files;
}

/** Index reads match partial commits rather than unrelated working-tree edits. */
function read(path, staged = IS_STAGED) {
  const text = staged
    ? run('git', ['show', `:${path}`], {
      env: { ...process.env, GIT_INDEX_FILE: process.env.PROJECT_HOOK_INDEX_FILE ?? process.env.GIT_INDEX_FILE },
    })
    : readFileSync(resolve(ROOT, path), 'utf8');
  if (Buffer.byteLength(text) > MAX_BYTES) throw new CheckError(`file exceeds validation bound: ${path}`);
  return text;
}

/** Share one checked-source predicate so staged and full modes inspect the exact same file set. */
function isCheckedSource(path) {
  return Boolean(path) && (
    LOCAL_SHELL.test(path) ||
    (!path.startsWith('.githooks/') && (SOURCE_EXT.test(path) || SOURCE_FILES.has(path)))
  );
}

/**
 * Single source of truth for tool version floors: read exact `[tools]` pins
 * directly from `mise.toml` (the staged blob in pre-commit mode) so script
 * floors can never drift from the repository pin file.
 */
function loadToolFloors() {
  if (toolFloors) return toolFloors;
  const floors = new Map();
  let inTools = false;
  for (const rawLine of read(MISE_CONFIG).split('\n')) {
    const line = rawLine.replace(/#.*$/u, '').trim();
    if (!line) continue;
    if (line.startsWith('[')) {
      inTools = line === '[tools]';
      continue;
    }
    if (!inTools) continue;
    const match = /^([A-Za-z0-9_-]+)\s*=\s*"([^"]+)"$/u.exec(line);
    if (!match) throw new CheckError(`${MISE_CONFIG}: cannot parse tool pin: ${line}`);
    if (floors.has(match[1])) throw new CheckError(`${MISE_CONFIG}: duplicate pin for ${match[1]}`);
    const parsed = parseExactSemver(match[2]);
    if (!parsed) throw new CheckError(`${MISE_CONFIG}: exact X.Y.Z pin required for ${match[1]}: ${match[2]}`);
    floors.set(match[1], parsed);
  }
  if (floors.size === 0) throw new CheckError(`${MISE_CONFIG}: no [tools] pins found`);
  toolFloors = floors;
  return floors;
}

/**
 * Fail closed when the running Node runtime or an external gate binary is
 * absent or older than its `mise.toml` pin, because stale tools miss rules.
 */
function requireTool(name) {
  if (verifiedTools.has(name)) return;
  const minimum = loadToolFloors().get(name);
  if (!minimum) throw new CheckError(`${MISE_CONFIG}: missing required pin for ${name}`);
  const out = name === 'node' ? process.versions.node : run(name, ['--version']);
  const actual = parseFirstExactSemver(out);
  if (!actual || compareSemver(actual, minimum) < 0) {
    throw new CheckError(
      `${name} >= ${formatSemver(minimum)} required (see ${MISE_CONFIG}); found ${
        actual ? formatSemver(actual) : 'unknown'
      }`,
    );
  }
  verifiedTools.add(name);
}

/** Fail closed unless installed pnpm meets `mise.toml` and agrees with `packageManager`. */
function checkPnpmFloor(manifest) {
  requireTool('pnpm');
  const floor = formatSemver(loadToolFloors().get('pnpm'));
  if (manifest.packageManager !== `pnpm@${floor}`) {
    throw new CheckError(
      `package.json packageManager (${manifest.packageManager}) must match ${MISE_CONFIG} pnpm (${floor})`,
    );
  }
}

/** Prefix stdin-driven tool errors with the file path so failures stay diagnosable in one pass. */
function runForPath(path, cmd, args, input) {
  try {
    return run(cmd, args, { input });
  } catch (error) {
    if (error instanceof CheckError) throw new CheckError(`${path}: ${error.message}`);
    throw error;
  }
}

/**
 * Enforce shell syntax, ShellCheck style rules, and shfmt formatting on repo
 * shell scripts; `TEMPLATE_SHELL` skips `shfmt` because `scripts/setup-hooks`
 * is a shared template copy whose formatting is owned upstream.
 */
function checkShell(path, text) {
  const shell = BASH_SHEBANG.test(text) ? 'bash' : 'sh';
  runForPath(path, shell, ['-n'], text);
  requireTool('shellcheck');
  runForPath(path, 'shellcheck', [...SHELLCHECK_ARGS, '--source-path', dirname(path), '-'], text);
  if (!TEMPLATE_SHELL.test(path)) {
    requireTool('shfmt');
    runForPath(path, 'shfmt', SHFMT_ARGS, text);
  }
}

/**
 * Check JavaScript syntax on every JS module and enforce pinned Deno formatting
 * and lint on non-vendored source. `deno fmt --check -` exits 0 on stdin even
 * when unformatted, so stdout is compared against the source bytes directly.
 */
function checkJavaScript(path, text) {
  runForPath(path, process.execPath, NODE_CHECK_ARGS, text);
  if (path.startsWith('vendor/')) return;
  requireTool('deno');
  const formatted = runForPath(path, 'deno', DENO_FMT_ARGS, text);
  if (formatted !== text) {
    throw new CheckError(`format: deno fmt diff in ${path}`);
  }
  runForPath(path, 'deno', DENO_LINT_ARGS, text);
  if (!path.startsWith('scripts/') && UNSAFE_SOURCE.test(text)) {
    throw new CheckError(`static lint: dynamic code execution in ${path}`);
  }
}

/** The staged format contract is intentionally small; it never rewrites user changes. */
function checkSource(path) {
  const text = read(path);
  if (!path.startsWith('vendor/')) {
    if (!text.endsWith('\n') || /\r|[\t ]+$/mu.test(text)) {
      throw new CheckError(`format: require LF, final newline, no trailing whitespace: ${path}`);
    }
    if (/^(?:<{7}|={7}|>{7})(?: |$)/mu.test(text)) throw new CheckError(`unresolved conflict: ${path}`);
    if (PRIVACY_PATTERNS.some((pattern) => pattern.test(text))) {
      throw new CheckError(`privacy: sensitive content or personal path in ${path}`);
    }
  }
  if (LOCAL_SHELL.test(path)) checkShell(path, text);
  if (path.endsWith('.json')) JSON.parse(text);
  if (/\.(?:js|mjs)$/u.test(path)) checkJavaScript(path, text);
}

/**
 * Smoke real module registration and return the live Host and Client `inject`
 * service lists so peer parity inspects runtime contracts rather than scraping JS text.
 */
function smoke() {
  let registrations = 0;
  let clientId = null;
  let clientInject = null;
  const loader = {
    load(definition) {
      registrations += 1;
      if (typeof definition?.id !== 'string' || !definition.id || typeof definition.factory !== 'function') {
        throw new CheckError('client loader contract mismatch');
      }
      const plugin = definition.factory();
      if (typeof plugin?.apply !== 'function' || !Array.isArray(plugin?.inject)) {
        throw new CheckError('client factory must return apply and inject');
      }
      clientId = definition.id;
      clientInject = [...plugin.inject];
    },
  };
  const context = createContext({ __ModuleLoader__: loader, window: { __ModuleLoader__: loader } });
  new Script(read('client.js'), { filename: 'client.js' }).runInContext(context, { timeout: TIMEOUT_MS });
  if (registrations !== 1 || clientId === null || clientInject === null) {
    throw new CheckError('client must register exactly once');
  }
  const hostOut = run(process.execPath, [
    '--input-type=module',
    '-e',
    "const m = await import('./index.js'); if (typeof m.apply !== 'function' || !Array.isArray(m.inject)) process.exit(1); process.stdout.write(JSON.stringify(m.inject));",
  ]);
  const hostInject = JSON.parse(hostOut);
  console.log('host export OK');
  console.log('client registration OK (browser effects require live UI verification)');
  return { clientId, hostInject, clientInject };
}

try {
  if (!MODES.has(mode) || process.argv.length > 3) {
    throw new CheckError('usage: node scripts/check.mjs [full|staged|smoke|pnpm-floor]');
  }
  if (mode === 'pnpm-floor') {
    requireTool('node');
    checkPnpmFloor(JSON.parse(read('package.json')));
    console.log('PASS pnpm-floor');
  } else if (mode === 'staged') {
    const output = run('git', ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z'], {
      env: { ...process.env, GIT_INDEX_FILE: process.env.PROJECT_HOOK_INDEX_FILE ?? process.env.GIT_INDEX_FILE },
    });
    const paths = output.split('\0').filter(isCheckedSource);
    if (paths.length > 0) {
      requireTool('node');
      for (const path of paths) checkSource(path);
    }
    console.log(`PASS staged format/lint/syntax/privacy (${paths.length} files)`);
  } else {
    requireTool('node');
    const files = filesUnder();
    const hookFiles = LOCAL_HOOK_DIRS.flatMap((directory) =>
      readdirSync(resolve(ROOT, '.githooks', directory)).map((name) => `.githooks/${directory}/${name}`)
    );
    for (const path of [...files, ...hookFiles].filter(isCheckedSource)) {
      checkSource(path);
    }
    const manifest = JSON.parse(read('package.json'));
    checkPnpmFloor(manifest);
    const runtimeContracts = smoke();
    checkManifest(manifest, files, runtimeContracts, { read, root: ROOT });
    console.log(`PASS ${mode}: syntax/static lint, JSON shape/locale keys, privacy, distribution, module smoke`);
  }
} catch (error) {
  console.error(`FAIL check (${mode}): ${error.message}`);
  process.exitCode = 1;
}
