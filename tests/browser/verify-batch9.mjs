import { chromium } from 'playwright-core';
import fs from 'node:fs';

// Batch 9 — progressive rendering + UI/messy verification:
//  (a) core score renders with trajectory/supply pending
//      (DOM snapshots catch the pending states), stage timings
//      rendered, verdict never "Use it" while pending;
//  (b) rapid repo switch: stale response discarded, final
//      panel is the second repo;
//  (c) messy values: 999950 stars -> 1M, saved grade absent,
//      long description wraps, no Invalid Date/NaN/null;
//  (d) narrow 300px panel: no horizontal overflow;
//  (e) evidence drawer focus trap.
const extPath = '/home/hatch/workspace/RepoRadar/.output/chrome-mv3';
const profile = '/tmp/rr-profile-batch9';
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
    await new Promise((r) => setTimeout(r, 250));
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
  const entry = (value) => ({ value, fetchedAt: now, etag: null });
  const key = (ownerRepo, kind) => `reporadar:cache:v1:github:${ownerRepo}:${kind}`;
  const store = {};
  const mkFacts = (owner, name, extra = {}) => ({
    id: `github:${owner}/${name}`.toLowerCase(), platform: 'github',
    owner, name, fullName: `${owner}/${name}`,
    htmlUrl: `https://github.com/${owner}/${name}`,
    description: 'Seeded Batch 9 fixture with a verylongunbrokenwordthatmustwrapinsidethenarrowpanelwithoutoverflowingit at all.',
    stars: 999950, forks: 0, watchers: 0, watchersSource: 'subscribers_count',
    openIssuesCount: 0, primaryLanguage: 'TypeScript',
    licenseSpdxId: 'MIT', licenseName: 'MIT License',
    createdAt: '2025-01-01T00:00:00Z', updatedAt: now, pushedAt: now,
    archived: false, isFork: false, disabled: false, isTemplate: false,
    sizeKb: 10, defaultBranch: 'main', fetchedAt: now, ...extra,
  });
  const languages = {
    entries: [{ name: 'TypeScript', bytes: 100, percent: 100 }],
    totalBytes: 100, fetchedAt: now,
  };
  // commitActivity null + no supply cache: both secondary
  // stages go live (and fail offline), so pending states show.
  const activity = {
    contributors: [{ login: 'alice', contributions: 10, type: 'User', isBot: false }],
    commits: [{ sha: 'abc', authorLogin: 'alice', committerLogin: 'alice', authoredAt: now, committedAt: now }],
    releases: [{ tagName: 'v1', publishedAt: now }],
    issues: [], pulls: [],
    communityProfile: {
      readme: true, license: true, contributing: true, codeOfConduct: true,
      issueTemplate: true, pullRequestTemplate: true, healthPercentage: 100,
    },
    ciWorkflowsPresent: true, commitActivity: null,
    truncated: { contributors: false, commits: false, releases: false, issues: false, pulls: false },
    errors: {}, fetchedAt: now,
  };
  for (const [owner, name] of [['sc', 'alpha'], ['sc', 'beta']]) {
    store[key(`${owner}/${name}`, 'repo')] = entry(mkFacts(owner, name));
    store[key(`${owner}/${name}`, 'languages')] = entry(languages);
    store[key(`${owner}/${name}`, 'activity')] = entry(activity);
  }
  store['reporadar:savedRepos'] = [{
    repoId: 'github:sc/alpha', owner: 'sc', repo: 'alpha',
    overallScore: 59.3, grade: null, coverage: 80,
    confidence: 'medium', fetchedAt: now, savedAt: now,
  }];
  return chrome.storage.local.set(store);
}, nowIso);

const panel = await context.newPage();
watch(panel);
await panel.setViewportSize({ width: 300, height: 900 });
// Record DOM text snapshots to catch transient pending states.
await panel.addInitScript(() => {
  window.__snaps = [];
  const record = () => {
    const t = document.body ? document.body.innerText : '';
    if (t && window.__snaps[window.__snaps.length - 1] !== t) window.__snaps.push(t);
  };
  const start = () => {
    if (!document.documentElement) return;
    new MutationObserver(record).observe(document.documentElement, {
      subtree: true, childList: true, characterData: true,
    });
  };
  if (document.documentElement) start();
  else document.addEventListener('DOMContentLoaded', start);
});
await sw.evaluate(() => chrome.storage.local.set({
  'reporadar:lastRepo': {
    owner: 'sc', repo: 'alpha',
    url: 'https://github.com/sc/alpha', detectedAt: new Date().toISOString(),
  },
}));
await panel.goto(`chrome-extension://${extId}/sidepanel.html`);
let text = await waitForText(panel, 'Stage timings:');
const snaps = await panel.evaluate(() => window.__snaps);
check('core score rendered while supply pending',
  snaps.some((t) => t.includes('Checking dependencies') && t.includes('Coverage')));
check('trajectory pending state rendered',
  snaps.some((t) => t.includes('Measuring commit history trend')));
check('verdict never Use it while pending',
  !snaps.some((t) => /(^|\n)Use it(\n|$)/.test(t) && t.includes('Checking dependencies')));
check('stage timings rendered', /Stage timings:.*core \d+ ms/.test(text));
check('999950 stars render 1M, not 1000.0k', /Stars\s*\n1M/.test(text) && !text.includes('1000.0k'));
check('no Invalid Date / NaN / literal null',
  !text.includes('Invalid Date') && !text.includes('NaN') && !/(^|\s)null(\s|$)/.test(text));
check('saved score without grade has no trailing separator',
  text.includes('59.3 ·') === false || /59\.3 · \w{3}/.test(text));

// Rapid switch alpha -> beta -> alpha: final must be alpha.
for (const repo of ['beta', 'alpha']) {
  await sw.evaluate((r) => chrome.storage.local.set({
    'reporadar:lastRepo': {
      owner: 'sc', repo: r,
      url: `https://github.com/sc/${r}`, detectedAt: new Date().toISOString(),
    },
  }), repo);
}
text = await waitForText(panel, 'sc/alpha');
await new Promise((r) => setTimeout(r, 1500));
text = await panel.evaluate(() => document.body.innerText);
check('rapid switch settles on last repo', text.includes('sc/alpha'));

// Narrow panel overflow.
const overflow = await panel.evaluate(() =>
  document.documentElement.scrollWidth - document.documentElement.clientWidth);
check('no horizontal overflow at 300px', overflow <= 1);

// Focus trap: open drawer, Tab stays inside.
await panel.evaluate(() => {
  const btn = [...document.querySelectorAll('.cat-row')][0];
  btn?.click();
});
await waitForText(panel, 'Weight in overall score');
await panel.keyboard.press('Tab');
await panel.keyboard.press('Tab');
const focusInDrawer = await panel.evaluate(() =>
  document.querySelector('.drawer')?.contains(document.activeElement));
check('drawer focus trap keeps Tab inside', focusInDrawer === true);
await panel.keyboard.press('Escape');

await panel.close();
check('no page/console errors during batch9 run', errors.length === 0);
if (errors.length) console.log('  errors:', errors.slice(0, 5));
await context.close();
console.log(process.exitCode ? 'BATCH9 BROWSER VERIFICATION FAILED' : 'BATCH9 BROWSER VERIFICATION PASSED');
