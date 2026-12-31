import { chromium } from 'playwright-core';
import fs from 'node:fs';

// Batch 6 — trajectory verification:
//  (a) flat complete weeks + a zero partial current week renders
//      Stable with the partial week labelled and excluded;
//  (b) restarted activity renders "restarted", never Infinity;
//  (c) 52 all-zero weeks says no activity, not "<12 weeks";
//  (d) unavailable stats say unknown, no fake trend.
// Seeded chrome.storage.local cache; the real background/service
// computes every number.
const extPath = '/home/hatch/workspace/RepoRadar/.output/chrome-mv3';
const profile = '/tmp/rr-profile-batch6';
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
  const complete = (totals) => totals.map((total, i) => ({
    week: weekSecondsAgo(totals.length - i), total, days: [total, 0, 0, 0, 0, 0, 0],
  }));
  const partial = (total) => ({
    week: Math.floor((Date.now() - 2 * 86_400_000) / 1000),
    total, days: [total, 0, 0, 0, 0, 0, 0],
  });
  const noManifest = {
    status: 'no-manifest', manifests: [], dependencies: [], vulnerabilities: [],
    riskScore: null, riskLabel: null, depsScanned: 0, vulnerableDeps: 0,
    totalVulnerabilities: 0, abandonedDeps: null, hasLockfile: false,
    truncated: false, error: null, fetchedAt: now,
  };
  const languages = { entries: [{ name: 'TypeScript', bytes: 100, percent: 100 }], totalBytes: 100, fetchedAt: now };
  const entry = (value) => ({ value, fetchedAt: now, etag: null });
  const store = {};
  const seed = (repo, commitActivity) => {
    const facts = {
      id: `github:traj/${repo}`, platform: 'github', owner: 'traj', name: repo,
      fullName: `traj/${repo}`, htmlUrl: `https://github.com/traj/${repo}`,
      description: 'Seeded Batch 6 fixture.', stars: 100, forks: 10, watchers: 100,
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
    const key = (kind) => `reporadar:cache:v1:github:traj/${repo}:${kind}`;
    store[key('repo')] = entry(facts);
    store[key('languages')] = entry(languages);
    store[key('activity')] = entry(activity);
    store[key('supplychain')] = entry(noManifest);
  };
  seed('flat-partial', [...complete(Array.from({ length: 52 }, () => 10)), partial(0)]);
  seed('restarted', [...complete([...Array.from({ length: 8 }, () => 5), ...Array.from({ length: 40 }, () => 0), 5, 5, 5, 5]), partial(1)]);
  seed('young', [...complete([...Array.from({ length: 50 }, () => 0), 12, 12]), partial(3)]);
  seed('all-zero', complete(Array.from({ length: 52 }, () => 0)));
  seed('unavailable', null);
  return chrome.storage.local.set(store);
}, nowIso);

const panel = await context.newPage();
watch(panel);
await panel.goto(`chrome-extension://${extId}/sidepanel.html`);

async function show(repo, needle) {
  await sw.evaluate((r) => chrome.storage.local.set({
    'reporadar:lastRepo': {
      platform: 'github', host: 'github.com', owner: 'traj', repo: r,
      url: `https://github.com/traj/${r}`, detectedAt: new Date().toISOString(),
    },
  }), repo);
  await panel.reload();
  return waitForText(panel, needle);
}

// (a) Partial week excluded and labelled.
let text = await show('flat-partial', 'partial week');
check('flat + zero partial week renders Stable', /Stable/.test(text));
check('partial week is labelled excluded from trend', /partial week/.test(text) && /excluded from the trend/.test(text));
check('chart totals count complete weeks only (520 over 52)', text.includes('520 commits over 52 complete weeks'));
check('forecast uses complete weeks (about 10)', /about 10 commits a week in 3/.test(text));

// (b) Restarted: no Infinity anywhere.
text = await show('restarted', 'restarted after a quiet period');
check('restarted activity is labelled restarted', text.includes('Activity restarted after a quiet period'));
check('no Infinity rendered', !text.includes('Infinity'));

// (c2) Young repo: short history, no classification/forecast.
text = await show('young', 'too short to measure a trend');
check('young repo says history too short', /commits span only 2 weeks \(2 active\)/.test(text));
check('young repo claims no forecast', !/commits a week in 3/.test(text));
check('young repo is not labelled Stable', !/Stable —/.test(text));

// (c) All-zero: accurate insufficient reason.
text = await show('all-zero', 'no commits');
check('all-zero says no activity trend to measure', /52 complete weeks with no commits/.test(text));
check('all-zero does not claim fewer than 12 weeks', !/fewer than 12/.test(text));

// (d) Unavailable: unknown, distinct from insufficient/deferred.
text = await show('unavailable', 'trend is unknown');
check('unavailable stats say trend unknown', /Commit history trend is unknown/.test(text));
check('unavailable claims no trend label', !/Growing by|Falling by/.test(text));

await panel.close();
check('no page/console errors during batch6 run', errors.length === 0);
if (errors.length) console.log('  errors:', errors.slice(0, 5));
await context.close();
console.log(process.exitCode ? 'BATCH6 BROWSER VERIFICATION FAILED' : 'BATCH6 BROWSER VERIFICATION PASSED');
