import { chromium } from 'playwright-core';
import fs from 'node:fs';

// Batch 2 — cache safety verification:
//  (a) a stale report cached under pre-lowercase mixed-case keys
//      is found (migrated), renders labelled "Showing cached
//      data from …" when the live request fails (local Chromium
//      has no external internet, so GitHub is unreachable);
//  (b) clicking Refresh (force-refresh) with the network still
//      failing keeps the stale report on screen — it is not
//      blanked and not overwritten in storage;
//  (c) storage afterwards: lowercase keys present, mixed-case
//      keys gone, cached fetchedAt unchanged (failure did not
//      poison or replace the entry);
//  (d) zero page/console errors.
const extPath = '/home/hatch/workspace/RepoRadar/.output/chrome-mv3';
const profile = '/tmp/rr-profile-batch2';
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

const staleIso = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
await sw.evaluate((staleAt) => {
  const isoDaysAgo = (days) => new Date(Date.now() - days * 86_400_000).toISOString();
  const facts = {
    id: 'github:AbdurRahmanKhan000/arkDrop', platform: 'github',
    owner: 'AbdurRahmanKhan000', name: 'arkDrop',
    fullName: 'AbdurRahmanKhan000/arkDrop',
    htmlUrl: 'https://github.com/AbdurRahmanKhan000/arkDrop',
    description: 'Seeded stale-cache fixture.', stars: 500, forks: 40, watchers: 500,
    openIssuesCount: 8, primaryLanguage: 'TypeScript', licenseSpdxId: 'MIT',
    licenseName: 'MIT License', createdAt: '2020-01-01T00:00:00Z',
    updatedAt: staleAt, pushedAt: staleAt, archived: false, isFork: false,
    defaultBranch: 'main', fetchedAt: staleAt,
  };
  const languages = { entries: [{ name: 'TypeScript', bytes: 100, percent: 100 }], totalBytes: 100, fetchedAt: staleAt };
  const activity = {
    contributors: [{ login: 'lead', contributions: 30 }],
    commits: [{ sha: 'sha0', authorLogin: 'lead', committedAt: isoDaysAgo(1) }],
    releases: [{ tagName: 'v1.0.0', publishedAt: isoDaysAgo(30) }],
    issues: [], pulls: [],
    communityProfile: { readme: true, license: true, contributing: true, codeOfConduct: true, issueTemplate: true, pullRequestTemplate: true, healthPercentage: 100 },
    ciWorkflowsPresent: true, commitActivity: null,
    truncated: { contributors: false, commits: false, releases: false, issues: false, pulls: false },
    errors: {}, fetchedAt: staleAt,
  };
  const supplyChain = {
    status: 'no-manifest', manifests: [], dependencies: [], vulnerabilities: [],
    riskScore: null, riskLabel: null, depsScanned: 0, vulnerableDeps: 0,
    totalVulnerabilities: 0, abandonedDeps: null, hasLockfile: false,
    truncated: false, error: null, fetchedAt: staleAt,
  };
  // Pre-Batch-2 mixed-case keys, exactly as an older build wrote.
  const key = (kind) => `reporadar:cache:v1:github:AbdurRahmanKhan000/arkDrop:${kind}`;
  return chrome.storage.local.set({
    [key('repo')]: { value: facts, fetchedAt: staleAt, etag: null },
    [key('languages')]: { value: languages, fetchedAt: staleAt, etag: null },
    [key('activity')]: { value: activity, fetchedAt: staleAt, etag: null },
    [key('supplychain')]: { value: supplyChain, fetchedAt: staleAt, etag: null },
    'reporadar:lastRepo': {
      platform: 'github', host: 'github.com', owner: 'AbdurRahmanKhan000', repo: 'arkDrop',
      url: 'https://github.com/AbdurRahmanKhan000/arkDrop', detectedAt: new Date().toISOString(),
    },
  });
}, staleIso);

const panel = await context.newPage();
watch(panel);
await panel.goto(`chrome-extension://${extId}/sidepanel.html`);
let text = await waitForText(panel, 'Showing cached data');
check('stale mixed-case cache renders labelled cached', text.includes('Showing cached data from'));
check('cached banner includes fetch time and relative age', /Showing cached data from .+\d{1,2}:\d{2}.*\(\d+h \d+m ago\)/.test(text));
check('cached report is not blank (verdict/score present)', /Use it|Use with caution|Stay away|Not enough data/.test(text));

// (b) Force-refresh while live requests keep failing.
await panel.click('button:has-text("Refresh")');
// Live requests fail offline but may take a while to time out /
// retry; wait for the stale banner to come back.
text = await waitForText(panel, 'Showing cached data', 60000);
if (!text.includes('Showing cached data')) console.log('  panel text after refresh:', text.slice(0, 500));
check('after failed force-refresh, stale report still shown labelled', text.includes('Showing cached data from'));
check('after failed force-refresh, panel not blank', /Use it|Use with caution|Stay away|Not enough data/.test(text));

// (c) Storage: migrated keys, fetchedAt untouched by failures.
const storage = await sw.evaluate(() => chrome.storage.local.get(null));
const keys = Object.keys(storage).filter((k) => k.startsWith('reporadar:cache:'));
check('lowercase cache keys present', keys.some((k) => k === 'reporadar:cache:v1:github:abdurrahmankhan000/arkdrop:repo'));
check('mixed-case cache keys migrated away', !keys.some((k) => /[A-Z]/.test(k.replace('reporadar:cache:v1:', ''))));
const repoEntry = storage['reporadar:cache:v1:github:abdurrahmankhan000/arkdrop:repo'];
const activityEntry = storage['reporadar:cache:v1:github:abdurrahmankhan000/arkdrop:activity'];
check('repo cache fetchedAt unchanged by failed refresh', repoEntry?.fetchedAt === staleIso);
check('activity cache fetchedAt unchanged by failed refresh', activityEntry?.fetchedAt === staleIso);
check('activity samples not overwritten with nulls', Array.isArray(activityEntry?.value?.contributors) && activityEntry.value.contributors.length === 1);
await panel.close();

check('no page/console errors during batch2 run', errors.length === 0);
if (errors.length) console.log('  errors:', errors.slice(0, 5));
await context.close();
console.log(process.exitCode ? 'BATCH2 BROWSER VERIFICATION FAILED' : 'BATCH2 BROWSER VERIFICATION PASSED');
