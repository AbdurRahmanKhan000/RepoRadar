import { chromium } from 'playwright-core';
import fs from 'node:fs';

// Batch 5 — verdict contradictions verification:
//  (a) a seeded repo scoring exactly 74.9 renders "Use with
//      caution", never "Use it" (finding 20);
//  (b) a provisional archived repo renders "Stay away" with the
//      archive reason first and coverage noted (finding 21).
// The 74.9 fixture is found by seeding a grid of cache variants
// and asking the real background analysis for each score — the
// product computes every number; nothing is stubbed.
const extPath = '/home/hatch/workspace/RepoRadar/.output/chrome-mv3';
const profile = '/tmp/rr-profile-batch5';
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

// Seed a grid of variants + one provisional archived repo.
const variants = await sw.evaluate((now) => {
  const isoDaysAgo = (days) => new Date(Date.now() - days * 86_400_000).toISOString();
  const weekSecondsAgo = (weeks) => Math.floor((Date.now() - weeks * 7 * 86_400_000) / 1000);
  const stable = Array.from({ length: 52 }, (_, i) => ({
    week: weekSecondsAgo(51 - i), total: 10, days: [2, 2, 2, 2, 2, 0, 0],
  }));
  const activity = () => {
    const commits = [];
    for (let i = 0; i < 50; i++) commits.push({ sha: `sha${i}`, authorLogin: `dev${i % 12}`, committedAt: isoDaysAgo((i % 30) + 0.5) });
    const issues = [];
    for (let i = 0; i < 20; i++) issues.push({ number: i + 1, state: 'open', createdAt: isoDaysAgo(20), closedAt: null, isPullRequest: false });
    for (let i = 0; i < 80; i++) issues.push({ number: 21 + i, state: 'closed', createdAt: isoDaysAgo(30), closedAt: isoDaysAgo(5), isPullRequest: false });
    const pulls = [];
    for (let i = 0; i < 15; i++) pulls.push({ number: i + 1, state: 'closed', mergedAt: isoDaysAgo(2), closedAt: isoDaysAgo(2) });
    for (let i = 0; i < 5; i++) pulls.push({ number: 16 + i, state: 'closed', mergedAt: null, closedAt: isoDaysAgo(3) });
    const contributors = [{ login: 'lead', contributions: 120 }];
    for (let i = 1; i < 100; i++) contributors.push({ login: `dev${i}`, contributions: 8 });
    return {
      contributors, commits,
      releases: [30, 60, 90, 150, 210, 300].map((d, i) => ({ tagName: `v1.${i}.0`, publishedAt: isoDaysAgo(d) })),
      issues, pulls,
      communityProfile: { readme: true, license: true, contributing: true, codeOfConduct: true, issueTemplate: true, pullRequestTemplate: true, healthPercentage: 100 },
      ciWorkflowsPresent: true, commitActivity: stable,
      truncated: { contributors: true, commits: false, releases: false, issues: false, pulls: false },
      errors: {}, fetchedAt: now,
    };
  };
  const noManifest = {
    status: 'no-manifest', manifests: [], dependencies: [], vulnerabilities: [],
    riskScore: null, riskLabel: null, depsScanned: 0, vulnerableDeps: 0,
    totalVulnerabilities: 0, abandonedDeps: null, hasLockfile: false,
    truncated: false, error: null, fetchedAt: now,
  };
  const languages = { entries: [{ name: 'TypeScript', bytes: 100, percent: 100 }], totalBytes: 100, fetchedAt: now };
  const entry = (value) => ({ value, fetchedAt: now, etag: null });
  const store = {};
  const names = [];
  // Grid: stars/forks (adoption), push age (maintenance),
  // docs completeness — enough spread to land on 74.9.
  let n = 0;
  for (const stars of [0, 3, 10, 30, 100, 300, 1000, 3000, 10000, 50000]) {
    for (const pushDays of [0, 7, 30, 90, 180]) {
      for (const docs of [0, 1, 2]) {
        const repo = `variant-${n++}`;
        names.push(repo);
        const act = activity();
        if (docs === 0) act.communityProfile = null;
        if (docs === 1) act.communityProfile = { readme: true, license: true, contributing: false, codeOfConduct: false, issueTemplate: false, pullRequestTemplate: false, healthPercentage: 30 };
        const facts = {
          id: `github:grid/${repo}`, platform: 'github', owner: 'grid', name: repo,
          fullName: `grid/${repo}`, htmlUrl: `https://github.com/grid/${repo}`,
          description: 'Seeded Batch 5 variant.', stars, forks: Math.floor(stars / 5),
          watchers: stars, openIssuesCount: 20, primaryLanguage: 'TypeScript',
          licenseSpdxId: 'MIT', licenseName: 'MIT License',
          createdAt: '2020-01-01T00:00:00Z', updatedAt: now, pushedAt: isoDaysAgo(pushDays),
          archived: false, isFork: false, defaultBranch: 'main', fetchedAt: now,
        };
        const key = (kind) => `reporadar:cache:v1:github:grid/${repo}:${kind}`;
        store[key('repo')] = entry(facts);
        store[key('languages')] = entry(languages);
        store[key('activity')] = entry(act);
        store[key('supplychain')] = entry(noManifest);
      }
    }
  }
  // Provisional archived: empty activity, archived facts.
  const archFacts = {
    id: 'github:old/archived-thin', platform: 'github', owner: 'old', name: 'archived-thin',
    fullName: 'old/archived-thin', htmlUrl: 'https://github.com/old/archived-thin',
    description: null, stars: 3, forks: 0, watchers: 3, openIssuesCount: 0,
    primaryLanguage: null, licenseSpdxId: null, licenseName: null,
    createdAt: isoDaysAgo(900), updatedAt: isoDaysAgo(900), pushedAt: isoDaysAgo(900),
    archived: true, isFork: false, defaultBranch: 'main', fetchedAt: now,
  };
  const emptyActivity = {
    contributors: null, commits: null, releases: null, issues: null, pulls: null,
    communityProfile: null, ciWorkflowsPresent: null, commitActivity: null,
    truncated: { contributors: false, commits: false, releases: false, issues: false, pulls: false },
    errors: {}, fetchedAt: now,
  };
  const akey = (kind) => `reporadar:cache:v1:github:old/archived-thin:${kind}`;
  store[akey('repo')] = entry(archFacts);
  store[akey('languages')] = entry({ entries: [], totalBytes: 0, fetchedAt: now });
  store[akey('activity')] = entry(emptyActivity);
  store[akey('supplychain')] = entry(noManifest);
  return chrome.storage.local.set(store).then(() => names);
}, nowIso);

const panel = await context.newPage();
watch(panel);
await panel.goto(`chrome-extension://${extId}/sidepanel.html`);

// Ask the real background to analyse each variant; find 74.9.
const found = await panel.evaluate(async (names) => {
  const scores = [];
  for (const repo of names) {
    const res = await chrome.runtime.sendMessage({
      type: 'ANALYZE_REPOSITORY', owner: 'grid', repo, forceRefresh: false,
    });
    if (res?.type === 'ANALYSIS_COMPLETE') {
      scores.push({ repo, score: res.report.overallScore, raw: res.report.overallScoreRaw, verdict: res.verdict.label, title: res.verdict.title });
    }
  }
  return scores;
}, variants);
const target = found.find((s) => s.score === 74.9);
if (!target) {
  const near = [...found].sort((a, b) => Math.abs(a.score - 74.9) - Math.abs(b.score - 74.9)).slice(0, 8);
  console.log('  closest scores:', JSON.stringify(near));
}
check('seeded grid contains a repo scoring exactly 74.9', Boolean(target));
if (target) {
  check('74.9 verdict from background is caution', target.verdict === 'caution');
  await sw.evaluate((repo) => chrome.storage.local.set({
    'reporadar:lastRepo': {
      platform: 'github', host: 'github.com', owner: 'grid', repo,
      url: `https://github.com/grid/${repo}`, detectedAt: new Date().toISOString(),
    },
  }), target.repo);
  await panel.reload();
  const text = await waitForText(panel, 'Use with caution');
  check('74.9 panel renders Use with caution', text.includes('Use with caution'));
  check('74.9 panel does not render Use it verdict', !/\nUse it\n/.test(text));
  check('74.9 score is displayed', text.includes('74.9'));
}

// Provisional archived → Stay away, archive first, coverage noted.
await sw.evaluate(() => chrome.storage.local.set({
  'reporadar:lastRepo': {
    platform: 'github', host: 'github.com', owner: 'old', repo: 'archived-thin',
    url: 'https://github.com/old/archived-thin', detectedAt: new Date().toISOString(),
  },
}));
await panel.reload();
const archText = await waitForText(panel, 'Stay away');
check('provisional archived renders Stay away', archText.includes('Stay away'));
check('archive reason is shown', /archived — it is no longer maintained/.test(archText));
check('coverage is noted under the hard warning', /Coverage is only/.test(archText));
check('verdict title is not Not enough data', !/\nNot enough data\n/.test(archText));

await panel.close();
check('no page/console errors during batch5 run', errors.length === 0);
if (errors.length) console.log('  errors:', errors.slice(0, 5));
await context.close();
console.log(process.exitCode ? 'BATCH5 BROWSER VERIFICATION FAILED' : 'BATCH5 BROWSER VERIFICATION PASSED');
