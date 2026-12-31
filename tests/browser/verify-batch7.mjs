import { chromium } from 'playwright-core';
import fs from 'node:fs';

// Batch 7 — supply-chain verification:
//  (a) arkDrop-shaped: vite range + dev critical renders
//      "Use with caution" (possible/dev wording), never
//      "Stay away";
//  (b) confirmed exact runtime critical renders "Stay away";
//  (c) partial check renders provisional + partial wording and
//      withholds "Use it";
//  (d) counts show scanned vs checked and abandoned denominator.
// Seeded chrome.storage.local cache; the real background/service
// computes the verdict from the seeded supply-chain data.
const extPath = '/home/hatch/workspace/RepoRadar/.output/chrome-mv3';
const profile = '/tmp/rr-profile-batch7';
fs.rmSync(profile, { recursive: true, force: true });

const context = await chromium.launchPersistentContext(profile, {
  executablePath: '/home/hatch/.cache/ms-playwright/chromium-1248/chrome-linux64/chrome',
  headless: false,
  args: [`--disable-extensions-except=${extPath}`, `--load-extension=${extPath}`, '--no-sandbox', '--disable-gpu'],
});

const errors = [];
function watch(p) {
  p.on('pageerror', (e) => errors.push('pageerror: ' + String(e)));
  p.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
}
function check(name, cond) {
  console.log((cond ? 'OK: ' : 'FAIL: ') + name);
  if (!cond) process.exitCode = 1;
}
async function waitForText(p, needle, timeout = 30000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const t = await p.evaluate(() => document.body.innerText);
    if (t.includes(needle)) return t;
    await new Promise((r) => setTimeout(r, 300));
  }
  return await p.evaluate(() => document.body.innerText);
}

let sw = null;
for (let i = 0; i < 30; i++) {
  sw = context.serviceWorkers().find((w) => w.url().includes('background.js'));
  if (sw) break;
  await new Promise((r) => setTimeout(r, 500));
}
const extId = new URL(sw.url()).hostname;
const nowIso = new Date().toISOString();

await sw.evaluate((now) => {
  const weekSecondsAgo = (weeks) => Math.floor((Date.now() - weeks * 7 * 86_400_000) / 1000);
  const commitActivity = Array.from({ length: 52 }, (_, i) => ({
    week: weekSecondsAgo(52 - i), total: 10, days: [10, 0, 0, 0, 0, 0, 0],
  }));
  const dep = (name, specKind, versionSpec, checkVersion, dev) => ({
    name, ecosystem: 'npm', versionSpec, specKind, checkVersion, dev,
    manifestPath: 'package.json', osvChecked: checkVersion !== null,
    latestReleaseAt: now, abandoned: false,
  });
  const scBase = {
    manifests: [{ path: 'package.json', ecosystem: 'npm', depCount: 2 }],
    dependencies: [dep('react', 'range', '^19.0.0', '19.0.0', false), dep('vite', 'range', '^5.4.0', '5.4.0', true)],
    depsScanned: 14, depsChecked: 14, vulnerableDeps: 1, totalVulnerabilities: 1,
    abandonedDeps: 0, abandonedChecked: 10, hasLockfile: true,
    lockfiles: ['package-lock.json'], failedManifests: [], truncated: false,
    error: null, fetchedAt: now,
  };
  const rangeDevCritical = {
    ...scBase, status: 'ok', riskScore: 93.8, riskLabel: 'low', provisional: true,
    vulnerabilities: [{
      id: 'GHSA-vite-critical', aliases: [], packageName: 'vite', ecosystem: 'npm',
      version: '5.4.0', versionSpec: '^5.4.0', confirmation: 'possible', dev: true,
      severity: 'critical', cvssScore: 9.8, summary: 'Vite dev server issue.',
    }],
  };
  const exactCritical = {
    ...scBase, status: 'ok', riskScore: 75, riskLabel: 'moderate', provisional: false,
    abandonedChecked: 14,
    dependencies: [dep('lodash', 'exact', '4.17.20', '4.17.20', false)],
    vulnerabilities: [{
      id: 'GHSA-exact-critical', aliases: [], packageName: 'lodash', ecosystem: 'npm',
      version: '4.17.20', versionSpec: '4.17.20', confirmation: 'confirmed', dev: false,
      severity: 'critical', cvssScore: 9.8, summary: 'Confirmed critical.',
    }],
  };
  const partial = {
    ...scBase, status: 'partial', riskScore: 79, riskLabel: 'moderate', provisional: true,
    vulnerabilities: [], totalVulnerabilities: 0, vulnerableDeps: 0,
    manifests: [
      { path: 'package.json', ecosystem: 'npm', depCount: 0, failed: true },
      { path: 'requirements.txt', ecosystem: 'pypi', depCount: 1 },
    ],
    failedManifests: ['package.json'],
  };
  const languages = { entries: [{ name: 'TypeScript', bytes: 100, percent: 100 }], totalBytes: 100, fetchedAt: now };
  const entry = (value) => ({ value, fetchedAt: now, etag: null });
  const store = {};
  const seed = (repo, supplyChain) => {
    const facts = {
      id: `github:sc/${repo}`, platform: 'github', owner: 'sc', name: repo,
      fullName: `sc/${repo}`, htmlUrl: `https://github.com/sc/${repo}`,
      description: 'Seeded Batch 7 fixture.', stars: 100, forks: 10, watchers: 100,
      openIssuesCount: 0, primaryLanguage: 'TypeScript', licenseSpdxId: 'MIT',
      licenseName: 'MIT License', createdAt: '2020-01-01T00:00:00Z',
      updatedAt: now, pushedAt: now, archived: false, isFork: false,
      defaultBranch: 'main', fetchedAt: now,
    };
    const activity = {
      contributors: null, commits: null, releases: [], issues: null, pulls: null,
      communityProfile: null, ciWorkflowsPresent: null, commitActivity,
      truncated: { contributors: false, commits: false, releases: false, issues: false, pulls: false },
      errors: {}, fetchedAt: now,
    };
    const key = (kind) => `reporadar:cache:v1:github:sc/${repo}:${kind}`;
    store[key('repo')] = entry(facts);
    store[key('languages')] = entry(languages);
    store[key('activity')] = entry(activity);
    store[key('supplychain')] = entry(supplyChain);
  };
  seed('range-dev', rangeDevCritical);
  seed('exact-critical', exactCritical);
  seed('partial-check', partial);
  return chrome.storage.local.set(store);
}, nowIso);

const panel = await context.newPage();
watch(panel);
await panel.goto(`chrome-extension://${extId}/sidepanel.html`);

async function show(repo, needle) {
  await sw.evaluate((r) => chrome.storage.local.set({
    'reporadar:lastRepo': {
      platform: 'github', host: 'github.com', owner: 'sc', repo: r,
      url: `https://github.com/sc/${r}`, detectedAt: new Date().toISOString(),
    },
  }), repo);
  await panel.reload();
  return waitForText(panel, needle);
}

// (a) Range + dev critical: caution, never Stay away.
let text = await show('range-dev', 'Possible — range allows it');
check('range/dev critical verdict is caution or not-enough-data, never avoid', text.includes('Use with caution') || text.includes('Not enough data'));
check('range/dev critical is not Stay away', !text.includes('Stay away'));
check('dev wording in verdict reasons', text.includes('development dependencies'));
check('possible badge rendered', text.includes('Possible — range allows it'));
check('dev badge rendered', text.includes('Dev dependency'));
check('range spec shown, not fake installed version', text.includes('vite@^5.4.0'));
check('range-minimum explanation shown', text.includes('Checked at the range minimum (5.4.0)'));
check('scanned vs checked counts shown', text.includes('14 dependencies scanned') && text.includes('14 checked'));
check('abandoned denominator shown', text.includes('0 abandoned (10 of 14 checked)'));
check('provisional label shown', text.includes('(provisional)'));

// (b) Confirmed exact runtime critical: Stay away.
text = await show('exact-critical', 'Stay away');
check('exact runtime critical verdict is Stay away', text.includes('Stay away'));
check('exact critical reason stated', /1 critical vulnerability in its dependencies/.test(text));
check('no possible badge for confirmed finding', !text.includes('Possible — range allows it'));

// (c) Partial: provisional, partial wording, no Use it.
text = await show('partial-check', 'Partial check');
check('partial check labelled partial', text.includes('Partial check'));
check('failed manifest named', text.includes('package.json could not be read'));
check('partial score provisional and not Low', text.includes('(provisional)') && !text.includes('Risk: Low'));
check('partial withholds Use it', !/\nUse it\n/.test(text));

await panel.close();
check('no page/console errors during batch7 run', errors.length === 0);
if (errors.length) console.log('  errors:', errors.slice(0, 5));
await context.close();
console.log(process.exitCode ? 'BATCH7 BROWSER VERIFICATION FAILED' : 'BATCH7 BROWSER VERIFICATION PASSED');
