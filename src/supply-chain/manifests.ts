// Dependency manifest discovery and parsing — 0.3.0, corrected
// in Batch 7 (0.3.1). Pure functions: text in, dependencies out.
// No network, no clock. Scope (deliberate, documented): only
// root-level manifests are read — a monorepo's nested
// packages/*/package.json files are not scanned. Only DIRECT
// dependencies are parsed; lockfiles are never parsed for
// versions (their presence is noted for the risk score).
//
// Batch 7: every spec is classified exact / range / unpinned /
// non-registry (see types.ts). Non-registry specs are never
// parsed into fake registry versions, npm: aliases resolve to
// the real package, and duplicates are merged before counting.

import type { DependencyInfo, Ecosystem, ManifestInfo, SpecKind } from './types';

/** Manifest files RepoRadar recognises, in discovery order. */
export const MANIFEST_DEFS: readonly { path: string; ecosystem: Ecosystem }[] = [
  { path: 'package.json', ecosystem: 'npm' },
  { path: 'requirements.txt', ecosystem: 'pypi' },
  { path: 'go.mod', ecosystem: 'go' },
  { path: 'Cargo.toml', ecosystem: 'cargo' },
  { path: 'Gemfile', ecosystem: 'rubygems' },
];

/** Maximum manifests read per repository, and maximum direct
 *  dependencies parsed across them. */
export const MAX_MANIFESTS = 5;
export const MAX_DEPENDENCIES = 50;

/** Lockfiles recognised at the repo root, by ecosystem. A
 *  lockfile only counts for a manifest of its own ecosystem —
 *  a Cargo.lock does not pin npm versions. */
export const LOCKFILES: readonly { path: string; ecosystem: Ecosystem }[] = [
  { path: 'package-lock.json', ecosystem: 'npm' },
  { path: 'yarn.lock', ecosystem: 'npm' },
  { path: 'pnpm-lock.yaml', ecosystem: 'npm' },
  { path: 'bun.lock', ecosystem: 'npm' },
  { path: 'bun.lockb', ecosystem: 'npm' },
  { path: 'Cargo.lock', ecosystem: 'cargo' },
  { path: 'go.sum', ecosystem: 'go' },
  { path: 'poetry.lock', ecosystem: 'pypi' },
  { path: 'Pipfile.lock', ecosystem: 'pypi' },
  { path: 'Gemfile.lock', ecosystem: 'rubygems' },
  // composer.lock is deliberately absent: RepoRadar parses no
  // PHP manifest, so it cannot pin anything it checks.
];

/** Ecosystems whose manifest normally ships with a lockfile, so
 *  its absence is a (small) risk signal. requirements.txt has no
 *  standard lockfile, so pypi is excluded — poetry/Pipfile
 *  lockfiles are still recognised when present. */
export const LOCKFILE_EXPECTED: ReadonlySet<Ecosystem> = new Set([
  'npm',
  'cargo',
  'go',
  'rubygems',
]);

/** Which of the known manifest paths are present at the repo root,
 *  in discovery order, capped at MAX_MANIFESTS. `rootPaths` are the
 *  file names from the one root listing (Batch 3). */
export function findManifests(rootPaths: string[]): ManifestInfo[] {
  const found: ManifestInfo[] = [];
  for (const def of MANIFEST_DEFS) {
    if (found.length >= MAX_MANIFESTS) break;
    if (rootPaths.includes(def.path)) {
      found.push({ path: def.path, ecosystem: def.ecosystem, depCount: 0 });
    }
  }
  return found;
}

/** Lockfile names present at the root (any ecosystem). */
export function findLockfiles(rootPaths: string[]): string[] {
  return LOCKFILES.filter((l) => rootPaths.includes(l.path)).map((l) => l.path);
}

/** True when a lockfile matching one of the given ecosystems is
 *  present at the root. */
export function hasLockfileFor(rootPaths: string[], ecosystems: Ecosystem[]): boolean {
  return LOCKFILES.some(
    (l) => ecosystems.includes(l.ecosystem) && rootPaths.includes(l.path),
  );
}

export function hasNpmLockfile(rootPaths: string[]): boolean {
  return hasLockfileFor(rootPaths, ['npm']);
}

/** Extract the first concrete version from a version spec, e.g.
 *  "^4.17.21" → "4.17.21", ">=2.0,<3" → "2.0", "v1.2.3" →
 *  "v1.2.3", "~1.0" → "1.0". Returns null when the spec pins no
 *  version at all (a bare package name, "*", "latest"). For a
 *  range this is the MINIMUM version the range allows. Callers
 *  must classify first: this is never run on a non-registry
 *  spec, where digits in a path/URL are not a version. */
export function baseVersion(spec: string | null): string | null {
  if (!spec) return null;
  const match = /v?\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?/.exec(spec);
  if (match) return match[0];
  // Major-only ranges: "5", "5.x", "^5" — the range minimum is
  // 5.0. A bare word with digits elsewhere is not a version.
  const major = /(?:^|[\s|])[\^~>=<]*v?(\d+)(?:\.(?:x|X|\*))?(?=$|[\s<>=|])/.exec(spec.trim());
  return major?.[1] ? `${major[1]}.0` : null;
}

const NON_REGISTRY_PREFIX =
  /^(file|link|workspace|portal|catalog|git|git\+[a-z]+|github|gitlab|bitbucket|https?|ftp):/i;
const EXACT_VERSION = /^=?v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/** Classify a declared spec for its ecosystem. Ecosystem rules
 *  differ: Cargo "1.0" is a caret range, RubyGems "1.15.0" is an
 *  exact pin, Go versions are always exact, PyPI "==1.2.3" is
 *  exact while "==1.2.*" is a range. */
export function classifySpec(ecosystem: Ecosystem, spec: string | null): SpecKind {
  if (spec === null) return 'unpinned';
  const s = spec.trim();
  if (s === '' || s === '*' || s.toLowerCase() === 'latest') return 'unpinned';
  if (NON_REGISTRY_PREFIX.test(s)) return 'non-registry';
  // Paths and host shorthand: ./lib, ../lib, /abs, user/repo,
  // user/repo#v1.2.3 — none of these is a registry version.
  if (s.startsWith('.') || s.startsWith('/') || s.startsWith('~')) {
    if (!/^~\s*[\d=]/.test(s) && !s.startsWith('~>')) return 'non-registry';
  }
  if (ecosystem === 'npm' && /^[\w.-]+\/[\w.-]+(#.*)?$/.test(s) && !EXACT_VERSION.test(s)) {
    return 'non-registry';
  }
  switch (ecosystem) {
    case 'go':
      return baseVersion(s) !== null ? 'exact' : 'unpinned';
    case 'pypi': {
      if (/^===?\s*[\w.+-]+$/.test(s) && !s.includes('*')) return 'exact';
      if (baseVersion(s) === null && !/[<>=!~]/.test(s)) return 'unpinned';
      return 'range';
    }
    case 'cargo': {
      if (/^=\s*v?\d+\.\d+\.\d+/.test(s)) return 'exact';
      if (baseVersion(s) === null) return 'unpinned';
      return 'range';
    }
    case 'rubygems': {
      if (EXACT_VERSION.test(s)) return 'exact';
      if (baseVersion(s) === null) return 'unpinned';
      return 'range';
    }
    case 'npm': {
      if (EXACT_VERSION.test(s)) return 'exact';
      // Dist-tags (next, beta) and x-ranges with no digits.
      if (baseVersion(s) === null) return 'unpinned';
      return 'range';
    }
  }
}

interface RawDep {
  name: string;
  declaredName?: string;
  versionSpec: string | null;
  dev: boolean;
  /** Pre-classified by the parser when the spec text alone does
   *  not carry the information (git/path options, direct URLs). */
  specKind?: SpecKind;
}

function toDependency(
  raw: RawDep,
  ecosystem: Ecosystem,
  manifestPath: string,
): DependencyInfo {
  const specKind = raw.specKind ?? classifySpec(ecosystem, raw.versionSpec);
  const checkVersion =
    specKind === 'exact' || specKind === 'range' ? baseVersion(raw.versionSpec) : null;
  return {
    name: raw.name,
    ...(raw.declaredName && raw.declaredName !== raw.name
      ? { declaredName: raw.declaredName }
      : {}),
    ecosystem,
    versionSpec: raw.versionSpec,
    specKind,
    checkVersion,
    dev: raw.dev,
    manifestPath,
    osvChecked: checkVersion !== null,
    latestReleaseAt: null,
    abandoned: null,
  };
}

/** Merge duplicates: same ecosystem + name + checked version
 *  (or same unchecked spec) counts once, however many manifests
 *  or sections declare it. Runtime wins over dev (a dependency
 *  in both sections ships), exact wins over range (the pin is
 *  the stronger evidence). */
export function dedupeDependencies(deps: DependencyInfo[]): DependencyInfo[] {
  const byKey = new Map<string, DependencyInfo>();
  for (const dep of deps) {
    const nameKey =
      dep.ecosystem === 'pypi'
        ? dep.name.toLowerCase().replace(/[-_.]+/g, '-')
        : dep.name.toLowerCase();
    const versionKey = dep.checkVersion ?? dep.versionSpec ?? '';
    const key = `${dep.ecosystem}:${nameKey}@${versionKey}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, { ...dep });
      continue;
    }
    existing.dev = existing.dev && dep.dev;
    if (existing.specKind === 'range' && dep.specKind === 'exact') {
      existing.specKind = 'exact';
      existing.versionSpec = dep.versionSpec;
    }
  }
  return [...byKey.values()];
}

/** Parse an npm `npm:` alias spec: "npm:real-pkg@^1.0.0" or
 *  "npm:@scope/real@1.2.3" or "npm:real-pkg" (unpinned). */
function parseNpmAlias(spec: string): { name: string; versionSpec: string | null } | null {
  const rest = spec.slice('npm:'.length);
  const match = /^(@[^/]+\/[^@]+|[^@]+)(?:@(.+))?$/.exec(rest);
  if (!match?.[1]) return null;
  return { name: match[1], versionSpec: match[2] ?? null };
}

/** Parse package.json: `dependencies` + `devDependencies`.
 *  Throws on invalid JSON / a non-object document so the caller
 *  can mark the manifest failed instead of empty (Batch 7). */
export function parsePackageJson(text: string, manifestPath: string): DependencyInfo[] {
  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('package.json is not a JSON object');
  }
  const obj = parsed as Record<string, unknown>;
  const out: DependencyInfo[] = [];
  for (const [section, dev] of [
    ['dependencies', false],
    ['devDependencies', true],
  ] as const) {
    const deps = obj[section];
    if (!deps || typeof deps !== 'object') continue;
    for (const [name, spec] of Object.entries(deps as Record<string, unknown>)) {
      if (typeof spec !== 'string') continue;
      if (spec.startsWith('npm:')) {
        const alias = parseNpmAlias(spec);
        if (alias) {
          out.push(
            toDependency(
              { name: alias.name, declaredName: name, versionSpec: alias.versionSpec, dev },
              'npm',
              manifestPath,
            ),
          );
          continue;
        }
      }
      out.push(toDependency({ name, versionSpec: spec, dev }, 'npm', manifestPath));
    }
  }
  return out;
}

/** Parse requirements.txt: one requirement per line. Comments,
 *  blank lines, options (-r, --index-url, ...) and environment
 *  markers are skipped. `requests==2.31.0` is an exact pin;
 *  `Flask>=2.0` a range; a bare name unpinned; direct references
 *  (`name @ https://...`) and VCS lines are non-registry.
 *  Extras (requests[security]) are stripped from the name. */
export function parseRequirementsTxt(text: string, manifestPath: string): DependencyInfo[] {
  const out: DependencyInfo[] = [];
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('-')) continue;
    const nameMatch = /^([A-Za-z0-9_.-]+)(\[[^\]]*\])?/.exec(line);
    const restAfterName = nameMatch ? line.slice(nameMatch[0].length).trim() : '';
    // Direct reference: name @ file:... / https://...
    if (nameMatch?.[1] && restAfterName.startsWith('@')) {
      out.push(
        toDependency(
          {
            name: nameMatch[1].toLowerCase(),
            versionSpec: restAfterName.slice(1).trim(),
            dev: false,
            specKind: 'non-registry',
          },
          'pypi',
          manifestPath,
        ),
      );
      continue;
    }
    // VCS / URL lines: git+https://...#egg=name — non-registry.
    if (/^(git|hg|svn|bzr)\+/.test(line) || line.includes('://')) {
      const egg = /#egg=([A-Za-z0-9_.-]+)/.exec(line);
      if (egg?.[1]) {
        out.push(
          toDependency(
            { name: egg[1].toLowerCase(), versionSpec: line, dev: false, specKind: 'non-registry' },
            'pypi',
            manifestPath,
          ),
        );
      }
      continue;
    }
    if (!nameMatch?.[1]) continue;
    const rest = restAfterName;
    const specText = rest.split(';')[0]?.trim() ?? '';
    out.push(
      toDependency(
        {
          name: nameMatch[1].toLowerCase(),
          versionSpec: specText === '' ? null : specText,
          dev: false,
        },
        'pypi',
        manifestPath,
      ),
    );
  }
  return out;
}

/** Parse go.mod: `require` blocks and single-line requires.
 *  Module paths are the package names; versions are exact
 *  (v1.2.3 or pseudo-versions). Indirect requirements
 *  ("// indirect") are skipped — direct dependencies only.
 *  `replace` to a local path makes the dependency non-registry;
 *  `replace` to another module version re-pins it. */
export function parseGoMod(text: string, manifestPath: string): DependencyInfo[] {
  const out: DependencyInfo[] = [];
  const replaces = new Map<string, string>();
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    const m = /^replace\s+(\S+)(?:\s+\S+)?\s+=>\s+(\S+)(?:\s+(\S+))?/.exec(line);
    if (m?.[1] && m[2]) {
      replaces.set(m[1], m[3] ? `${m[2]} ${m[3]}` : m[2]);
    }
  }
  const single = /^\s*require\s+(\S+)\s+(\S+)\s*$/;
  const entry = /^\s*(\S+)\s+(\S+)(?:\s*\/\/.*)?$/;
  let inBlock = false;
  const push = (name: string, version: string) => {
    const replacement = replaces.get(name);
    if (replacement !== undefined) {
      const [target, targetVersion] = replacement.split(' ');
      if (targetVersion) {
        out.push(toDependency({ name: target as string, versionSpec: targetVersion, dev: false }, 'go', manifestPath));
      } else {
        out.push(
          toDependency(
            { name, versionSpec: target ?? null, dev: false, specKind: 'non-registry' },
            'go',
            manifestPath,
          ),
        );
      }
      return;
    }
    out.push(toDependency({ name, versionSpec: version, dev: false }, 'go', manifestPath));
  };
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (line.startsWith('require (')) {
      inBlock = true;
      continue;
    }
    if (inBlock && line === ')') {
      inBlock = false;
      continue;
    }
    if (!inBlock) {
      const m = single.exec(line);
      if (m?.[1] && m[2] && !line.includes('// indirect')) push(m[1], m[2]);
      continue;
    }
    if (line.includes('// indirect')) continue;
    const m = entry.exec(line);
    if (m?.[1] && m[2]) push(m[1], m[2]);
  }
  return out;
}

/** Parse Cargo.toml [dependencies] / [dev-dependencies]. A
 *  line-based parser for the common shapes: `serde = "1.0"`
 *  (a caret RANGE in Cargo), `serde = { version = "=1.0.0" }`
 *  (exact), renamed `alias = { package = "real", ... }`, and
 *  git/path/workspace dependencies (non-registry). Anything
 *  else is skipped rather than guessed. */
export function parseCargoToml(text: string, manifestPath: string): DependencyInfo[] {
  const out: DependencyInfo[] = [];
  let section: 'deps' | 'dev' | null = null;
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (line.startsWith('[')) {
      if (line === '[dependencies]') section = 'deps';
      else if (line === '[dev-dependencies]') section = 'dev';
      else section = null;
      continue;
    }
    if (!section || !line || line.startsWith('#')) continue;
    const nameMatch = /^([A-Za-z0-9_-]+)\s*=/.exec(line);
    if (!nameMatch?.[1]) continue;
    const packageMatch = /package\s*=\s*"([^"]+)"/.exec(line);
    const name = packageMatch?.[1] ?? nameMatch[1];
    const nonRegistry = /\b(git|path)\s*=/.test(line) || /workspace\s*=\s*true/.test(line);
    const versionMatch = /version\s*=\s*"([^"]+)"/.exec(line) ?? /^[^=]+=\s*"([^"]+)"/.exec(line);
    out.push(
      toDependency(
        {
          name,
          declaredName: nameMatch[1],
          versionSpec: versionMatch?.[1] ?? null,
          dev: section === 'dev',
          ...(nonRegistry ? { specKind: 'non-registry' as SpecKind } : {}),
        },
        'cargo',
        manifestPath,
      ),
    );
  }
  return out;
}

/** Parse a Gemfile: `gem 'name'` / `gem "name", "version"`.
 *  A bare version is an exact pin; `~>`/`>=` are ranges.
 *  git:/github:/path: sources are non-registry. Gems inside
 *  `group :development` / `:test` blocks are dev dependencies. */
export function parseGemfile(text: string, manifestPath: string): DependencyInfo[] {
  const out: DependencyInfo[] = [];
  let devGroup = false;
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (/^group\b/.test(line) && /\bdo\b/.test(line)) {
      devGroup = /:(development|test)\b/.test(line);
      continue;
    }
    if (line === 'end') {
      devGroup = false;
      continue;
    }
    if (!line.startsWith('gem ')) continue;
    const m = /^gem\s+['"]([^'"]+)['"]\s*(?:,\s*['"]([^'"]+)['"])?/.exec(line);
    if (!m?.[1]) continue;
    const nonRegistry = /\b(git|github|path)\s*:/.test(line);
    out.push(
      toDependency(
        {
          name: m[1],
          versionSpec: m[2] ?? null,
          dev: devGroup,
          ...(nonRegistry ? { specKind: 'non-registry' as SpecKind } : {}),
        },
        'rubygems',
        manifestPath,
      ),
    );
  }
  return out;
}

/** Dispatch to the right parser for a manifest's ecosystem.
 *  Throws when the manifest cannot be parsed at all (invalid
 *  package.json) — the caller marks it failed, never empty. */
export function parseManifest(
  ecosystem: Ecosystem,
  text: string,
  manifestPath: string,
): DependencyInfo[] {
  switch (ecosystem) {
    case 'npm':
      return parsePackageJson(text, manifestPath);
    case 'pypi':
      return parseRequirementsTxt(text, manifestPath);
    case 'go':
      return parseGoMod(text, manifestPath);
    case 'cargo':
      return parseCargoToml(text, manifestPath);
    case 'rubygems':
      return parseGemfile(text, manifestPath);
  }
}
