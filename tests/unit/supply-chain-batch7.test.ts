// Batch 7 (0.3.1) — supply-chain correctness, Issues 8+9:
// ranges are not installed versions, dev deps are separate,
// non-registry specs are unchecked, duplicates count once,
// failed manifests are partial/unknown, lockfiles recognised,
// abandonment in calendar months with a checked denominator,
// CVSS 0.0/3.0/validation/highest-vector fixes, and the verdict
// integration (only confirmed exact runtime critical = Stay away).

import { describe, expect, it, vi } from 'vitest';

import { buildVerdict, type VerdictInput } from '../../src/analysis/verdict';
import { ProviderError, type RepoRef } from '../../src/domain/repository';
import { cvssBaseScore, parseCvss31Vector, severityForCvssVector } from '../../src/supply-chain/cvss';
import { DepsDevClient } from '../../src/supply-chain/depsdev-client';
import {
  classifySpec,
  dedupeDependencies,
  findLockfiles,
  hasLockfileFor,
  parseCargoToml,
  parseGemfile,
  parseGoMod,
  parsePackageJson,
  parseRequirementsTxt,
} from '../../src/supply-chain/manifests';
import {
  OsvClient,
  dedupeVulnerabilities,
  highestCvssScore,
  severityFromDetail,
  severityLevelForScore,
} from '../../src/supply-chain/osv-client';
import { isAbandoned, scoreSupplyChainRisk } from '../../src/supply-chain/scoring';
import { SupplyChainService } from '../../src/supply-chain/service';
import type { VulnerabilityInfo } from '../../src/supply-chain/types';
import { FIXED_NOW } from './scoring-fixtures';

const ref: RepoRef = { platform: 'github', host: 'github.com', owner: 'test', repo: 'repo' };

describe('classifySpec (finding 26/27)', () => {
  it('classifies npm specs', () => {
    expect(classifySpec('npm', '5.4.21')).toBe('exact');
    expect(classifySpec('npm', '=5.4.21')).toBe('exact');
    expect(classifySpec('npm', '^5.4.0')).toBe('range');
    expect(classifySpec('npm', '~5.4.0')).toBe('range');
    expect(classifySpec('npm', '>=5 <6')).toBe('range');
    expect(classifySpec('npm', '5.x')).toBe('range');
    expect(classifySpec('npm', '*')).toBe('unpinned');
    expect(classifySpec('npm', 'latest')).toBe('unpinned');
    expect(classifySpec('npm', 'next')).toBe('unpinned');
    expect(classifySpec('npm', null)).toBe('unpinned');
  });
  it('never parses non-registry specs into fake versions', () => {
    for (const spec of [
      'file:../lib-1.2.3.tgz',
      'link:../lib',
      'workspace:*',
      'workspace:^1.0.0',
      'catalog:',
      'git+https://github.com/user/repo.git#v1.2.3',
      'github:user/repo#v1.2.3',
      'user/repo',
      'https://example.com/lib-1.2.3.tgz',
      './local-1.2.3',
    ]) {
      expect(classifySpec('npm', spec), spec).toBe('non-registry');
    }
    const deps = parsePackageJson(
      JSON.stringify({ dependencies: { a: 'file:../lib-1.2.3.tgz', b: 'github:u/r#v9.9.9' } }),
      'package.json',
    );
    expect(deps.every((d) => d.checkVersion === null && !d.osvChecked)).toBe(true);
  });
  it('resolves npm: aliases to the real package', () => {
    const deps = parsePackageJson(
      JSON.stringify({
        dependencies: { 'my-lodash': 'npm:lodash@^4.17.20', scoped: 'npm:@scope/pkg@1.2.3', bare: 'npm:react' },
      }),
      'package.json',
    );
    expect(deps[0]).toMatchObject({ name: 'lodash', declaredName: 'my-lodash', specKind: 'range', checkVersion: '4.17.20' });
    expect(deps[1]).toMatchObject({ name: '@scope/pkg', specKind: 'exact', checkVersion: '1.2.3' });
    expect(deps[2]).toMatchObject({ name: 'react', specKind: 'unpinned', checkVersion: null });
  });
  it('classifies other ecosystems by their own rules', () => {
    expect(classifySpec('pypi', '==2.31.0')).toBe('exact');
    expect(classifySpec('pypi', '==2.31.*')).toBe('range');
    expect(classifySpec('pypi', '>=2.0')).toBe('range');
    expect(classifySpec('cargo', '1.0')).toBe('range'); // Cargo caret
    expect(classifySpec('cargo', '=1.0.0')).toBe('exact');
    expect(classifySpec('rubygems', '1.15.0')).toBe('exact');
    expect(classifySpec('rubygems', '~> 7.0')).toBe('range');
    expect(classifySpec('go', 'v1.8.0')).toBe('exact');
  });
  it('parses pypi direct references and VCS lines as non-registry', () => {
    const deps = parseRequirementsTxt(
      ['requests==2.31.0', 'local @ file:///home/x/pkg-1.0.tar.gz', 'git+https://github.com/u/r.git#egg=mylib'].join('\n'),
      'requirements.txt',
    );
    expect(deps[0]).toMatchObject({ name: 'requests', specKind: 'exact' });
    expect(deps[1]).toMatchObject({ name: 'local', specKind: 'non-registry', checkVersion: null });
    expect(deps[2]).toMatchObject({ name: 'mylib', specKind: 'non-registry', checkVersion: null });
  });
  it('parses cargo git/path/rename and gemfile groups/sources', () => {
    const cargo = parseCargoToml(
      ['[dependencies]', 'serde = "1.0"', 'mine = { package = "real-crate", version = "=2.0.0" }', 'local = { path = "../local" }', 'gitdep = { git = "https://github.com/u/r" }'].join('\n'),
      'Cargo.toml',
    );
    expect(cargo[0]).toMatchObject({ name: 'serde', specKind: 'range' });
    expect(cargo[1]).toMatchObject({ name: 'real-crate', declaredName: 'mine', specKind: 'exact' });
    expect(cargo[2]).toMatchObject({ specKind: 'non-registry', checkVersion: null });
    expect(cargo[3]).toMatchObject({ specKind: 'non-registry', checkVersion: null });

    const gems = parseGemfile(
      ["gem 'rails', '~> 7.0'", "gem 'forked', git: 'https://github.com/u/forked'", 'group :development, :test do', "  gem 'rspec', '3.12.0'", 'end'].join('\n'),
      'Gemfile',
    );
    expect(gems[0]).toMatchObject({ name: 'rails', specKind: 'range', dev: false });
    expect(gems[1]).toMatchObject({ name: 'forked', specKind: 'non-registry' });
    expect(gems[2]).toMatchObject({ name: 'rspec', specKind: 'exact', dev: true });
  });
  it('handles go.mod replace directives', () => {
    const deps = parseGoMod(
      ['module example.com/foo', 'require example.com/a v1.0.0', 'require example.com/b v2.0.0', 'replace example.com/a => ../local-a', 'replace example.com/b => example.com/b-fork v2.0.1'].join('\n'),
      'go.mod',
    );
    expect(deps[0]).toMatchObject({ name: 'example.com/a', specKind: 'non-registry', checkVersion: null });
    expect(deps[1]).toMatchObject({ name: 'example.com/b-fork', specKind: 'exact', checkVersion: 'v2.0.1' });
  });
});

describe('dedupeDependencies (finding 28)', () => {
  it('merges deps+devDeps and cross-manifest duplicates; runtime and exact win', () => {
    const deps = parsePackageJson(
      JSON.stringify({ dependencies: { lodash: '4.17.21' }, devDependencies: { lodash: '^4.17.21', vite: '^5.4.0' } }),
      'package.json',
    );
    const more = parsePackageJson(JSON.stringify({ dependencies: { vite: '^5.4.0' } }), 'package.json');
    const deduped = dedupeDependencies([...deps, ...more]);
    expect(deduped).toHaveLength(2);
    expect(deduped.find((d) => d.name === 'lodash')).toMatchObject({ dev: false, specKind: 'exact' });
    expect(deduped.find((d) => d.name === 'vite')).toMatchObject({ dev: false });
  });
});

describe('lockfiles (finding 30)', () => {
  it('recognises all common lockfiles, matched by ecosystem', () => {
    const root = ['package.json', 'bun.lock', 'Cargo.toml', 'Cargo.lock', 'go.mod', 'go.sum', 'Gemfile', 'Gemfile.lock', 'requirements.txt', 'poetry.lock'];
    expect(findLockfiles(root)).toEqual(['bun.lock', 'Cargo.lock', 'go.sum', 'poetry.lock', 'Gemfile.lock']);
    expect(hasLockfileFor(['package.json', 'yarn.lock'], ['npm'])).toBe(true);
    expect(hasLockfileFor(['package.json', 'pnpm-lock.yaml'], ['npm'])).toBe(true);
    expect(hasLockfileFor(['package.json', 'bun.lockb'], ['npm'])).toBe(true);
    // A Cargo.lock does not pin npm versions.
    expect(hasLockfileFor(['package.json', 'Cargo.lock'], ['npm'])).toBe(false);
  });
});

describe('abandonment calendar months (finding 30)', () => {
  it('uses calendar months, not 720 days', () => {
    // 2024-02-29 + 24 calendar months = 2026-02-28.
    expect(isAbandoned('2024-02-29T00:00:00Z', Date.parse('2026-02-27T00:00:00Z'))).toBe(false);
    expect(isAbandoned('2024-02-29T00:00:00Z', Date.parse('2026-03-01T00:00:00Z'))).toBe(true);
    // 720 days after 2024-01-31 is 2026-01-20 — still inside 24
    // calendar months (until 2026-01-31), so not abandoned.
    expect(isAbandoned('2024-01-31T00:00:00Z', Date.parse('2026-01-25T00:00:00Z'))).toBe(false);
    expect(isAbandoned('not-a-date', FIXED_NOW)).toBeNull();
  });
});

describe('CVSS fixes (finding 31)', () => {
  it('CVSS 0.0 is none and deducts nothing; 3.0 is low', () => {
    expect(severityLevelForScore(0)).toBe('none');
    expect(severityLevelForScore(3.0)).toBe('low');
    expect(severityForCvssVector('CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:N')).toEqual({ level: 'none', score: 0 });
    const { score } = scoreSupplyChainRisk({
      vulnerabilities: [{ severity: 'none', confirmation: 'confirmed' }],
      abandonedCount: 0,
      hasLockfile: true,
    });
    expect(score).toBe(100);
  });
  it('rejects invalid numeric scores', () => {
    expect(severityLevelForScore(11)).toBe('unknown');
    expect(severityLevelForScore(-1)).toBe('unknown');
    expect(highestCvssScore([{ type: 'CVSS_V3', score: '7.4abc' }])).toBeNull();
    expect(highestCvssScore([{ type: 'CVSS_V3', score: '99' }])).toBeNull();
    expect(highestCvssScore([{ type: 'CVSS_V3', score: '3.0' }])).toBe(3.0);
  });
  it('rejects malformed vectors strictly', () => {
    expect(parseCvss31Vector('CVSS:3.1/AV:N/AV:L/AC:L/PR:N/UI:N/S:U/C:H/I:H')).toBeNull(); // duplicate, missing A
    expect(parseCvss31Vector('CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H/E:F')).toBeNull(); // extra metric
    expect(parseCvss31Vector('CVSS:3.1/av:n/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H')).toBeNull(); // lowercase
    expect(cvssBaseScore('CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:C/C:H/I:H/A:H')).toBe(10);
  });
  it('highest vector wins, not the first', () => {
    const resolved = severityFromDetail({
      severity: [
        { type: 'CVSS_V3', score: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:L' }, // 5.3
        { type: 'CVSS_V3', score: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:C/C:H/I:H/A:H' }, // 10.0
      ],
    });
    expect(resolved).toEqual({ level: 'critical', score: 10 });
  });
});

describe('risk scoring weights (findings 26/29/30)', () => {
  it('possible and dev findings deduct half, possible+dev a quarter', () => {
    const base = { abandonedCount: 0, hasLockfile: true };
    expect(scoreSupplyChainRisk({ ...base, vulnerabilities: [{ severity: 'critical', confirmation: 'confirmed' }] }).score).toBe(75);
    expect(scoreSupplyChainRisk({ ...base, vulnerabilities: [{ severity: 'critical', confirmation: 'possible' }] }).score).toBe(87.5);
    expect(scoreSupplyChainRisk({ ...base, vulnerabilities: [{ severity: 'critical', confirmation: 'confirmed', dev: true }] }).score).toBe(87.5);
    expect(scoreSupplyChainRisk({ ...base, vulnerabilities: [{ severity: 'critical', confirmation: 'possible', dev: true }] }).score).toBe(93.8);
  });
  it('a partial check never scores Low and is provisional', () => {
    const r = scoreSupplyChainRisk({ vulnerabilities: [], abandonedCount: 0, hasLockfile: true, partial: true });
    expect(r.score).toBe(79);
    expect(r.label).toBe('moderate');
    expect(r.provisional).toBe(true);
  });
  it('incomplete abandonment is provisional', () => {
    const r = scoreSupplyChainRisk({ vulnerabilities: [], abandonedCount: 0, abandonmentIncomplete: true, hasLockfile: true });
    expect(r.provisional).toBe(true);
  });
});

describe('advisory alias dedupe (finding 28)', () => {
  it('CVE/GHSA aliases of one advisory count once, highest severity kept', () => {
    const mk = (id: string, aliases: string[], severity: VulnerabilityInfo['severity']): VulnerabilityInfo => ({
      id, aliases, packageName: 'vite', ecosystem: 'npm', version: '5.4.0',
      confirmation: 'possible', dev: true, severity, cvssScore: null, summary: 's',
    });
    const deduped = dedupeVulnerabilities([
      mk('GHSA-aaaa', ['CVE-2024-1'], 'medium'),
      mk('CVE-2024-1', ['GHSA-aaaa'], 'critical'),
      mk('GHSA-bbbb', [], 'low'),
    ]);
    expect(deduped).toHaveLength(2);
    expect(deduped[0]?.severity).toBe('critical');
    expect(deduped[0]?.aliases).toContain('CVE-2024-1');
  });
});

// --- Service-level fixtures (mocked network) ---

function mockResponse(body: unknown, status = 200): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as Response;
}

function makeFetch(opts: {
  osv?: Record<string, string[]>;
  osvDetails?: Record<string, { summary?: string; severity?: { type: string; score: string }[]; aliases?: string[] }>;
  depsDev?: Record<string, string | null>;
} = {}) {
  const calls: string[] = [];
  const fetchFn = vi.fn(async (url: string | URL, init?: RequestInit) => {
    const href = String(url);
    calls.push(href);
    if (href.includes('api.osv.dev/v1/vulns/')) {
      const id = decodeURIComponent(href.split('/vulns/')[1] ?? '');
      const detail = opts.osvDetails?.[id];
      if (!detail) return mockResponse({ message: 'not found' }, 404);
      return mockResponse({ id, ...detail });
    }
    if (href.includes('api.osv.dev')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        queries: { package: { name: string }; version: string }[];
      };
      return mockResponse({
        results: body.queries.map((q) => ({
          vulns: (opts.osv?.[q.package.name] ?? []).map((id) => ({ id })),
        })),
      });
    }
    if (href.includes('api.deps.dev')) {
      const name = decodeURIComponent(href.split('/packages/')[1] ?? '');
      const released = opts.depsDev?.[name];
      if (released === undefined) return mockResponse({}, 404);
      return mockResponse({ versions: released === null ? [] : [{ version: '1.0.0', publishedAt: released }] });
    }
    throw new Error(`unexpected fetch: ${href}`);
  });
  return { fetchFn, calls };
}

function mockProvider(rootPaths: string[], files: Record<string, string>) {
  return {
    getRootListing: vi.fn(async () => ({
      data: { entries: rootPaths.map((path) => ({ path, type: 'file' })), truncated: false },
      etag: null, rateLimit: null, notModified: false,
      fetchedAt: new Date(FIXED_NOW).toISOString(),
    })),
    getFileContent: vi.fn(async (_ref: RepoRef, path: string) => {
      const text = files[path];
      if (text === undefined) throw new ProviderError('NOT_FOUND', 'file not found');
      return { data: text, etag: null, rateLimit: null, notModified: false, fetchedAt: new Date(FIXED_NOW).toISOString() };
    }),
  };
}

function makeService(provider: ReturnType<typeof mockProvider>, fetchFn: ReturnType<typeof makeFetch>['fetchFn']) {
  return new SupplyChainService(
    provider as never,
    new OsvClient(fetchFn as unknown as typeof fetch),
    new DepsDevClient(fetchFn as unknown as typeof fetch),
  );
}

const CRITICAL = [{ type: 'CVSS_V3', score: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:C/C:H/I:H/A:H' }];

describe('SupplyChainService Batch 7', () => {
  it('arkDrop-shaped: vite range + dev + lockfile is possible/dev, never confirmed', async () => {
    const { fetchFn } = makeFetch({
      osv: { vite: ['GHSA-vite-critical'] },
      osvDetails: { 'GHSA-vite-critical': { summary: 'dev server RCE', severity: CRITICAL } },
      depsDev: { vite: '2026-10-01T00:00:00Z', react: '2026-10-01T00:00:00Z' },
    });
    const provider = mockProvider(['package.json', 'package-lock.json'], {
      'package.json': JSON.stringify({
        dependencies: { react: '^19.0.0' },
        devDependencies: { vite: '^5.4.0' },
      }),
    });
    const result = await makeService(provider, fetchFn).analyze(ref, FIXED_NOW);
    expect(result.status).toBe('ok');
    expect(result.hasLockfile).toBe(true);
    expect(result.lockfiles).toEqual(['package-lock.json']);
    expect(result.vulnerabilities).toHaveLength(1);
    expect(result.vulnerabilities[0]).toMatchObject({
      packageName: 'vite', severity: 'critical', confirmation: 'possible', dev: true,
      version: '5.4.0', versionSpec: '^5.4.0',
    });
    expect(result.depsScanned).toBe(2);
    expect(result.depsChecked).toBe(2);
  });

  it('DevCost-Lens-shaped: bun.lock counts as a lockfile', async () => {
    const { fetchFn } = makeFetch({ depsDev: { vite: '2026-10-01T00:00:00Z' } });
    const provider = mockProvider(['package.json', 'bun.lock'], {
      'package.json': JSON.stringify({ devDependencies: { vite: '^6.2.3' } }),
    });
    const result = await makeService(provider, fetchFn).analyze(ref, FIXED_NOW);
    expect(result.hasLockfile).toBe(true);
    expect(result.lockfiles).toEqual(['bun.lock']);
    expect(result.riskScore).toBe(100); // no false no-lockfile penalty
  });

  it('all manifests unreadable is unknown with null score, never clean', async () => {
    const { fetchFn } = makeFetch();
    const provider = mockProvider(['package.json'], { 'package.json': '{ invalid json' });
    const result = await makeService(provider, fetchFn).analyze(ref, FIXED_NOW);
    expect(result.status).toBe('unknown');
    expect(result.riskScore).toBeNull();
    expect(result.failedManifests).toEqual(['package.json']);
  });

  it('duplicates do not multiply OSV queries or detail fetches', async () => {
    const { fetchFn, calls } = makeFetch({
      osv: { lodash: ['GHSA-dup'] },
      osvDetails: { 'GHSA-dup': { summary: 'x', severity: CRITICAL } },
      depsDev: { lodash: '2026-10-01T00:00:00Z' },
    });
    const provider = mockProvider(['package.json', 'requirements.txt'], {
      'package.json': JSON.stringify({
        dependencies: { lodash: '^4.17.20' },
        devDependencies: { lodash: '^4.17.20' },
      }),
      'requirements.txt': 'requests==2.31.0\nrequests==2.31.0\n',
    });
    const result = await makeService(provider, fetchFn).analyze(ref, FIXED_NOW);
    expect(result.depsScanned).toBe(2); // lodash + requests, each once
    expect(result.totalVulnerabilities).toBe(1);
    expect(calls.filter((c) => c.includes('/vulns/'))).toHaveLength(1);
    expect(calls.filter((c) => c.includes('querybatch'))).toHaveLength(1);
  });

  it('abandonment reports its checked denominator and provisional score', async () => {
    const deps: Record<string, string> = {};
    const depsDev: Record<string, string> = {};
    for (let i = 0; i < 15; i++) {
      deps[`dep${i}`] = '1.0.0';
      depsDev[`dep${i}`] = i === 0 ? '2020-01-01T00:00:00Z' : '2026-10-01T00:00:00Z';
    }
    const { fetchFn, calls } = makeFetch({ depsDev });
    const provider = mockProvider(['package.json', 'package-lock.json'], {
      'package.json': JSON.stringify({ dependencies: deps }),
    });
    const result = await makeService(provider, fetchFn).analyze(ref, FIXED_NOW);
    expect(result.depsScanned).toBe(15);
    expect(result.abandonedChecked).toBe(10); // cap 10 lookups
    expect(result.abandonedDeps).toBe(1); // of the 10 checked, not "of 15"
    expect(result.provisional).toBe(true);
    expect(calls.filter((c) => c.includes('api.deps.dev'))).toHaveLength(10);
  });

  it('unchecked deps are scanned but not checked', async () => {
    const { fetchFn } = makeFetch({ depsDev: { react: '2026-10-01T00:00:00Z' } });
    const provider = mockProvider(['package.json', 'package-lock.json'], {
      'package.json': JSON.stringify({
        dependencies: { react: '19.0.0', local: 'file:../local', floating: '*' },
      }),
    });
    const result = await makeService(provider, fetchFn).analyze(ref, FIXED_NOW);
    expect(result.depsScanned).toBe(3);
    expect(result.depsChecked).toBe(1);
  });
});

describe('verdict integration (Batch 7)', () => {
  const base = (sc: VerdictInput['supplyChain']): VerdictInput => ({
    overallScore: 94, grade: 'A', coverage: 92, confidence: 'high', provisional: false,
    archived: false, daysSincePush: 1, daysSinceLatestRelease: 30, hasEverReleased: true,
    releasesKnown: true, medianOpenIssueAgeDays: 20, trajectory: 'stable',
    supplyChain: sc, unknownCategories: [],
  });
  const sc = (over: Partial<NonNullable<VerdictInput['supplyChain']>>) => ({
    status: 'ok' as const, riskLabel: 'low' as const, criticalCount: 0, highCount: 0,
    totalVulnerabilities: 0, depsScanned: 10, depsChecked: 10, ...over,
  });

  it('confirmed exact runtime critical is Stay away', () => {
    expect(buildVerdict(base(sc({ criticalCount: 1, totalVulnerabilities: 1 }))).label).toBe('avoid');
  });
  it('possible (range) critical is caution with range wording, not Stay away', () => {
    const v = buildVerdict(base(sc({ possibleCriticalCount: 1, totalVulnerabilities: 1 })));
    expect(v.label).toBe('caution');
    expect(v.reasons.some((r) => r.text.includes('range allows a vulnerable version'))).toBe(true);
  });
  it('dev critical alone is caution with dev wording', () => {
    const v = buildVerdict(base(sc({ devCriticalCount: 1, totalVulnerabilities: 1 })));
    expect(v.label).toBe('caution');
    expect(v.reasons.some((r) => r.text.includes('development dependencies'))).toBe(true);
  });
  it('arkDrop shape (possible + dev critical) never reaches Stay away', () => {
    const v = buildVerdict(base(sc({ devCriticalCount: 1, totalVulnerabilities: 23, riskLabel: 'elevated' })));
    expect(v.label).toBe('caution');
  });
  it('partial supply chain withholds Use it', () => {
    const v = buildVerdict(base(sc({ status: 'partial', riskLabel: 'moderate' })));
    expect(v.label).toBe('caution');
    expect(v.reasons.some((r) => r.text.includes('only partly known'))).toBe(true);
  });
  it('possible/dev critical surfaces even when provisional (caution path via hard warning only for confirmed)', () => {
    const v = buildVerdict({ ...base(sc({ criticalCount: 1, totalVulnerabilities: 1 })), provisional: true, overallScore: null, grade: null, coverage: 20 });
    expect(v.label).toBe('avoid');
  });
});
