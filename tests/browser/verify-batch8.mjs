import { chromium } from 'playwright-core';
import fs from 'node:fs';

// Batch 8 — repo-detail verification (seeded cache, real
// background/service/panel):
//  (a) arkDrop shape: stars 1, watchers 0 (subscribers), canonical
//      owner/name from facts despite old/case-variant URL identity,
//      slash branch, NOASSERTION suppressed, saved entry matched
//      across case;
//  (b) language legend sums to 100.0 with a "<0.1%" share;
//  (c) community profile per-file: malformed license is unknown,
//      not absent, other docs still scored;
//  (d) bot/anonymous/unlinked-author notes rendered;
//  (e) disabled/template/empty badges + watchers unknown.
const extPath = '/home/hatch/workspace/RepoRadar/.output/chrome-mv3';
const profile = '/tmp/rr-profile-batch8';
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
  const entry = (value) => ({ value, fetchedAt: now, etag: null });
  const supplyChain = {
    status: 'ok', manifests: [], dependencies: [], depsScanned: 0, depsChecked: 0,
    vulnerableDeps: 0, totalVulnerabilities: 0, vulnerabilities: [],
    abandonedDeps: 0, abandonedChecked: 0, hasLockfile: true, lockfiles: [],
    failedManifests: [], truncated: false, riskScore: 100, riskLabel: 'low',
    provisional: false, error: null, fetchedAt: now,
  };
  const store = {};

  // (a)-(d): requested as oldowner/old-name; facts are canonical.
  const facts = {
    id: 'github:abdurrahmankhan000/arkdrop', platform: 'github',
    owner: 'AbdurRahmanKhan000', name: 'arkDrop',
    fullName: 'AbdurRahmanKhan000/arkDrop',
    htmlUrl: 'https://github.com/AbdurRahmanKhan000/arkDrop',
    description: 'Seeded Batch 8 fixture.', stars: 1, forks: 0, watchers: 0,
    watchersSource: 'subscribers_count', openIssuesCount: 0,
    primaryLanguage: 'Rust', licenseSpdxId: 'NOASSERTION', licenseName: 'Other',
    createdAt: '2026-12-26T00:00:00Z', updatedAt: now, pushedAt: now,
    archived: false, isFork: false, disabled: false, isTemplate: false,
    sizeKb: 123, defaultBranch: 'feature/drop-v2', fetchedAt: now,
  };
  const languages = {
    entries: [
      { name: 'Rust', bytes: 4780, percent: 47.8 },
      { name: 'TypeScript', bytes: 4130, percent: 41.3 },
      { name: 'CSS', bytes: 880, percent: 8.8 },
      { name: 'Python', bytes: 130, percent: 1.3 },
      { name: 'NSIS', bytes: 60, percent: 0.6 },
      { name: 'Tiny', bytes: 4, percent: 0 },
      { name: 'OtherLang', bytes: 16, percent: 0.2 },
    ],
    totalBytes: 10000, fetchedAt: now,
  };
  const activity = {
    contributors: [
      { login: 'dependabot[bot]', contributions: 50, type: 'Bot', isBot: true },
      { login: 'alice', contributions: 50, type: 'User', isBot: false },
    ],
    commits: [{ sha: 'abc', authorLogin: null, committerLogin: 'bob', authoredAt: now, committedAt: now }],
    releases: [], issues: [], pulls: [],
    communityProfile: {
      readme: true, license: null, contributing: true, codeOfConduct: true,
      issueTemplate: true, pullRequestTemplate: true, healthPercentage: 50,
    },
    ciWorkflowsPresent: true, commitActivity,
    truncated: { contributors: false, commits: false, releases: false, issues: false, pulls: false },
    errors: {}, fetchedAt: now,
  };
  const key = (ownerRepo, kind) => `reporadar:cache:v1:github:${ownerRepo}:${kind}`;
  store[key('oldowner/old-name', 'repo')] = entry(facts);
  store[key('oldowner/old-name', 'languages')] = entry(languages);
  store[key('oldowner/old-name', 'activity')] = entry(activity);
  store[key('oldowner/old-name', 'supplychain')] = entry(supplyChain);
  // Activity/supply are fetched under canonical identity.
  store[key('abdurrahmankhan000/arkdrop', 'activity')] = entry(activity);
  store[key('abdurrahmankhan000/arkdrop', 'supplychain')] = entry(supplyChain);
  store['reporadar:savedRepos'] = [{
    repoId: 'github:ABDURRAHMANKHAN000/ARKDROP', owner: 'AbdurRahmanKhan000',
    repo: 'arkDrop', overallScore: 59.3, grade: 'D', coverage: 80,
    confidence: 'medium', fetchedAt: now, savedAt: now,
  }];

  // (e): disabled/template/empty, watchers unknown (old cache).
  const facts2 = {
    ...facts, id: 'github:sc/empty-template', owner: 'sc', name: 'empty-template',
    fullName: 'sc/empty-template', htmlUrl: 'https://github.com/sc/empty-template',
    stars: 5, watchers: 5, licenseSpdxId: 'MIT', licenseName: 'MIT License',
    pushedAt: null, disabled: true, isTemplate: true, sizeKb: 0,
    defaultBranch: 'main',
  };
  delete facts2.watchersSource;
  store[key('sc/empty-template', 'repo')] = entry(facts2);
  store[key('sc/empty-template', 'languages')] = entry({ entries: [], totalBytes: 0, fetchedAt: now });
  store[key('sc/empty-template', 'activity')] = entry({
    ...activity, contributors: [], commits: [], commitActivity: [],
    communityProfile: null, ciWorkflowsPresent: false,
  });
  store[key('sc/empty-template', 'supplychain')] = entry(supplyChain);

  return chrome.storage.local.set(store);
}, nowIso);

const panel = await context.newPage();
watch(panel);
await panel.goto(`chrome-extension://${extId}/sidepanel.html`);

async function show(owner, repo, needle) {
  await sw.evaluate(([o, r]) => chrome.storage.local.set({
    'reporadar:lastRepo': {
      platform: 'github', host: 'github.com', owner: o, repo: r,
      url: `https://github.com/${o}/${r}`, detectedAt: new Date().toISOString(),
    },
  }), [owner, repo]);
  await panel.reload();
  return waitForText(panel, needle);
}

let text = await show('oldowner', 'old-name', 'Anonymous contributors are not included');
text = await waitForText(panel, 'Rust — 47.8%');
check('canonical owner/name rendered', text.includes('AbdurRahmanKhan000/arkDrop'));
check('stars 1 and watchers 0, not duplicated', /Stars\s*\n1/.test(text) && /Watchers\s*\n0/.test(text));
check('slash branch rendered verbatim', text.includes('Default branch: feature/drop-v2'));
check('NOASSERTION badge suppressed', !text.includes('NOASSERTION'));
check('saved entry matched across case', text.includes('Saved ✓ — Remove'));
check('language legend sums with Other and sub-tenth handled',
  text.includes('Rust — 47.8%') && text.includes('Other — 0.2%'));
check('malformed license is unknown, not absent',
  text.includes('Some documentation signals could not be checked') && !/No [^\n]*license[^\n]*found/.test(text));
check('bot note rendered', text.includes('1 bot account'));
check('anonymous note rendered', text.includes('Anonymous contributors are not included'));
check('unlinked author note rendered', text.includes('no linked author account'));

text = await show('sc', 'empty-template', 'Empty repository');
check('disabled badge rendered', text.includes('Disabled'));
check('template badge rendered', text.includes('Template'));
check('empty badge rendered', text.includes('Empty repository'));
check('old-cache watchers unknown, not stars', /Watchers\s*\nunknown/.test(text));

await panel.close();
check('no page/console errors during batch8 run', errors.length === 0);
if (errors.length) console.log('  errors:', errors.slice(0, 5));
await context.close();
console.log(process.exitCode ? 'BATCH8 BROWSER VERIFICATION FAILED' : 'BATCH8 BROWSER VERIFICATION PASSED');
