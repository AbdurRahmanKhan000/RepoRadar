import { chromium } from 'playwright-core';
import fs from 'node:fs';

// Batch 11 — blank commit-activity chart regression + speed staging:
// seeded repo with commits across recent weeks; the activity chart
// must render visible bar rects (height > 0) and axes, with no
// horizontal scrollbar, at a realistic side-panel width.
const extPath = '/home/hatch/workspace/RepoRadar/.output/chrome-mv3';
const profile = '/tmp/rr-profile-batch11';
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
  const key = (kind) => `reporadar:cache:v1:github:sc/chart:${kind}`;
  const facts = {
    id: 'github:sc/chart', platform: 'github', owner: 'sc', name: 'chart',
    fullName: 'sc/chart', htmlUrl: 'https://github.com/sc/chart',
    description: 'Seeded Batch 11 chart fixture.',
    stars: 5, forks: 0, watchers: 0, watchersSource: 'subscribers_count',
    openIssuesCount: 0, primaryLanguage: 'TypeScript',
    licenseSpdxId: 'MIT', licenseName: 'MIT License',
    createdAt: '2025-01-01T00:00:00Z', updatedAt: now, pushedAt: now,
    archived: false, isFork: false, disabled: false, isTemplate: false,
    sizeKb: 10, defaultBranch: 'main', fetchedAt: now,
  };
  const languages = { entries: [{ name: 'TypeScript', bytes: 100, percent: 100 }], totalBytes: 100, fetchedAt: now };
  // 26 commits spread over the last 3 weeks (arkDrop-shaped).
  const commits = [];
  const nowMs = Date.parse(now);
  for (let i = 0; i < 26; i++) {
    const at = new Date(nowMs - (i % 20) * 86_400_000).toISOString();
    commits.push({ sha: `sha${i}`, authorLogin: 'alice', committerLogin: 'alice', authoredAt: at, committedAt: at });
  }
  const weeks = [];
  const sunday = new Date(nowMs);
  sunday.setDate(sunday.getDate() - sunday.getDay());
  sunday.setHours(0, 0, 0, 0);
  for (let i = 51; i >= 0; i--) {
    weeks.push({ week: Math.floor((sunday.getTime() - i * 7 * 86_400_000) / 1000), total: i < 3 ? 8 : 0, days: [0,0,0,0,0,0,0] });
  }
  const activity = {
    contributors: [{ login: 'alice', contributions: 26, type: 'User', isBot: false }],
    commits,
    releases: [{ tagName: 'v1', publishedAt: now }],
    issues: [], pulls: [],
    communityProfile: { readme: true, license: true, contributing: true, codeOfConduct: true, issueTemplate: true, pullRequestTemplate: true, healthPercentage: 100 },
    ciWorkflowsPresent: true, commitActivity: weeks,
    truncated: { contributors: false, commits: false, releases: false, issues: false, pulls: false },
    errors: {}, fetchedAt: now,
  };
  const store = {};
  store[key('repo')] = entry(facts);
  store[key('languages')] = entry(languages);
  store[key('activity')] = entry(activity);
  return chrome.storage.local.set(store);
}, nowIso);

const panel = await context.newPage();
watch(panel);
await panel.setViewportSize({ width: 420, height: 1000 });
await sw.evaluate(() => chrome.storage.local.set({
  'reporadar:lastRepo': { owner: 'sc', repo: 'chart', url: 'https://github.com/sc/chart', detectedAt: new Date().toISOString() },
}));
await panel.goto(`chrome-extension://${extId}/sidepanel.html`);
const text = await waitForText(panel, 'sampled commits fall in the last 12 weeks');
check('activity caption renders', text.includes('26 of 26 sampled commits'));
await new Promise((r) => setTimeout(r, 1000));

const chart = await panel.evaluate(() => {
  const section = document.querySelector('section[aria-label="Commit activity"]');
  const wrap = section?.querySelector('.activity-chart');
  const rects = [...(section?.querySelectorAll('.recharts-bar-rectangle path, .recharts-bar-rectangle rect') ?? [])]
    .map((el) => { const b = el.getBoundingClientRect(); return { w: b.width, h: b.height }; });
  const svg = section?.querySelector('svg.recharts-surface');
  const svgBox = svg?.getBoundingClientRect();
  const wrapBox = wrap?.getBoundingClientRect();
  const ticks = [...(section?.querySelectorAll('svg text') ?? [])].map((t) => t.textContent);
  return {
    rects, ticks,
    svg: svgBox ? { w: svgBox.width, h: svgBox.height } : null,
    wrap: wrapBox ? { w: wrapBox.width, h: wrapBox.height, scrollW: wrap.scrollWidth, clientW: wrap.clientWidth } : null,
  };
});
check('activity chart has bar rects', chart.rects.length > 0);
check('activity bars have visible height', chart.rects.some((r) => r.h > 5 && r.w > 0));
check('activity chart axes ticks render', chart.ticks.length > 0);
check('activity chart svg has size', !!chart.svg && chart.svg.w > 100 && chart.svg.h > 50);
check('no horizontal scrollbar on chart', !!chart.wrap && chart.wrap.scrollW <= chart.wrap.clientW + 1);

// Trajectory chart shares the container class — same assertions.
const traj = await panel.evaluate(() => {
  const heads = [...document.querySelectorAll('h2')];
  const trajHead = heads.find((h) => h.textContent === 'Trajectory');
  const section = trajHead?.closest('section');
  const rects = [...(section?.querySelectorAll('.recharts-bar-rectangle path, .recharts-bar-rectangle rect') ?? [])]
    .map((el) => { const b = el.getBoundingClientRect(); return { w: b.width, h: b.height }; });
  return { rects, text: section?.innerText.slice(0, 200) };
});
if (traj.rects.length > 0) {
  check('trajectory bars have visible height', traj.rects.some((r) => r.h > 5 && r.w > 0));
}

await panel.screenshot({ path: '/tmp/rr-batch11-panel.png', fullPage: true });

// Narrow panel width: chart shrinks, never scrolls sideways.
await panel.setViewportSize({ width: 320, height: 900 });
await new Promise((r) => setTimeout(r, 800));
const narrow = await panel.evaluate(() => ({
  docScrollW: document.documentElement.scrollWidth,
  docClientW: document.documentElement.clientWidth,
  svgW: document.querySelector('.activity-chart svg')?.getBoundingClientRect().width ?? 0,
  announcer: document.querySelector('[aria-live="polite"]') !== null,
}));
check('narrow width: no horizontal scrollbar', narrow.docScrollW <= narrow.docClientW + 1, JSON.stringify(narrow));
check('narrow width: chart still has width', narrow.svgW > 100, JSON.stringify(narrow));
check('aria-live announcer present', narrow.announcer);
await panel.close();
check('no page/console errors during batch11 run', errors.length === 0);
if (errors.length) console.log('  errors:', errors.slice(0, 5));
await context.close();
console.log(process.exitCode ? 'BATCH11 BROWSER VERIFICATION FAILED' : 'BATCH11 BROWSER VERIFICATION PASSED');
