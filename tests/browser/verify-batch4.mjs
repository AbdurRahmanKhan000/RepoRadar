import { chromium } from 'playwright-core';
import fs from 'node:fs';

// Batch 4 — scoring math (model 1.1.0) verification:
//  Seed a fresh-cache repo whose Documentation category has only
//  1 of 7 signals available (CI present, community profile
//  unavailable) — the audit-example shape. The panel must show
//  score model 1.1.0 (score card AND evidence section, which used
//  to hardcode 1.0.0), coverage 91.4%, and an overall equal to the
//  signal-weighted recomputation from the captured report's own
//  signals — not the category-renormalised 1.0.0 value.
//  Local Chromium has no external internet; seeded cache only.
const extPath = '/home/hatch/workspace/RepoRadar/.output/chrome-mv3';
const profile = '/tmp/rr-profile-batch4';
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
  const isoDaysAgo = (days) => new Date(Date.now() - days * 86_400_000).toISOString();
  const facts = {
    id: 'github:AbdurRahmanKhan000/arkDrop', platform: 'github',
    owner: 'AbdurRahmanKhan000', name: 'arkDrop',
    fullName: 'AbdurRahmanKhan000/arkDrop',
    htmlUrl: 'https://github.com/AbdurRahmanKhan000/arkDrop',
    description: 'Seeded Batch 4 fixture.', stars: 500, forks: 40, watchers: 500,
    openIssuesCount: 8, primaryLanguage: 'TypeScript', licenseSpdxId: 'MIT',
    licenseName: 'MIT License', createdAt: '2020-01-01T00:00:00Z',
    updatedAt: now, pushedAt: now, archived: false, isFork: false,
    defaultBranch: 'main', fetchedAt: now,
  };
  const languages = { entries: [{ name: 'TypeScript', bytes: 100, percent: 100 }], totalBytes: 100, fetchedAt: now };
  const activity = {
    contributors: [
      { login: 'lead', contributions: 30 },
      { login: 'dev1', contributions: 20 },
    ],
    commits: [{ sha: 'sha0', authorLogin: 'lead', committedAt: isoDaysAgo(1) }],
    releases: [{ tagName: 'v1.0.0', publishedAt: isoDaysAgo(30) }],
    issues: [
      { number: 1, state: 'open', createdAt: isoDaysAgo(10), closedAt: null, isPullRequest: false },
      { number: 2, state: 'closed', createdAt: isoDaysAgo(20), closedAt: isoDaysAgo(5), isPullRequest: false },
    ],
    pulls: [
      { number: 3, state: 'closed', mergedAt: isoDaysAgo(2), closedAt: isoDaysAgo(2) },
    ],
    // Community profile unavailable → 6 of 7 docs signals unknown;
    // CI present → docs category mean 100 from 1 of 7 signals.
    communityProfile: null,
    ciWorkflowsPresent: true, commitActivity: null,
    truncated: { contributors: false, commits: false, releases: false, issues: false, pulls: false },
    errors: {}, fetchedAt: now,
  };
  const supplyChain = {
    status: 'no-manifest', manifests: [], dependencies: [], vulnerabilities: [],
    riskScore: null, riskLabel: null, depsScanned: 0, vulnerableDeps: 0,
    totalVulnerabilities: 0, abandonedDeps: null, hasLockfile: false,
    truncated: false, error: null, fetchedAt: now,
  };
  const key = (kind) => `reporadar:cache:v1:github:abdurrahmankhan000/arkdrop:${kind}`;
  return chrome.storage.local.set({
    [key('repo')]: { value: facts, fetchedAt: now, etag: null },
    [key('languages')]: { value: languages, fetchedAt: now, etag: null },
    [key('activity')]: { value: activity, fetchedAt: now, etag: null },
    [key('supplychain')]: { value: supplyChain, fetchedAt: now, etag: null },
    'reporadar:lastRepo': {
      platform: 'github', host: 'github.com', owner: 'AbdurRahmanKhan000', repo: 'arkDrop',
      url: 'https://github.com/AbdurRahmanKhan000/arkDrop', detectedAt: now,
    },
  });
}, nowIso);

const panel = await context.newPage();
watch(panel);
await panel.addInitScript(() => {
  // Batch 9: analysis streams over a port; tap it to capture
  // the final ANALYSIS_COMPLETE message.
  const originalConnect = chrome.runtime.connect.bind(chrome.runtime);
  chrome.runtime.connect = (...args) => {
    const port = originalConnect(...args);
    const add = port.onMessage.addListener.bind(port.onMessage);
    port.onMessage.addListener = (fn) =>
      add((msg) => {
        if (msg?.type === 'ANALYSIS_COMPLETE') window.__rrAnalysis = msg;
        fn(msg);
      });
    return port;
  };
});
await panel.goto(`chrome-extension://${extId}/sidepanel.html`);
const text = await waitForText(panel, 'Score model 1.1.0');
check('panel shows score model 1.1.0', text.includes('Score model 1.1.0'));
check('evidence section no longer hardcodes 1.0.0', !text.includes('Score model\n1.0.0') && !text.includes('Score model 1.0.0'));
check('coverage 91.4% (6 of 7 docs signals missing)', text.includes('91.4%'));
check('docs category shows partial mean 100', /Documentation & hygiene — partial/.test(text));

// Batch 9: ANALYSIS_COMPLETE arrives after the core stage;
// wait for the port tap to capture it.
let captured;
for (let i = 0; i < 40; i++) {
  captured = await panel.evaluate(() => window.__rrAnalysis);
  if (captured) break;
  await panel.waitForTimeout(250);
}
check('captured a real ANALYSIS_COMPLETE response', captured?.type === 'ANALYSIS_COMPLETE');
const report = captured.report;
check('report carries model 1.1.0', report.scoreModelVersion === '1.1.0');

// Independent recomputation from the report's own signals.
const WEIGHTS = { maintenance: 0.25, community: 0.2, issues: 0.2, releases: 0.15, docs: 0.1, adoption: 0.1 };
let weighted = 0;
let weightSum = 0;
let catWeighted = 0;
let catWeightSum = 0;
for (const category of report.categories) {
  const signalWeight = WEIGHTS[category.key] / category.signals.length;
  for (const signal of category.signals) {
    if (signal.score === null) continue;
    weighted += signal.score * signalWeight;
    weightSum += signalWeight;
  }
  if (category.score !== null) {
    catWeighted += category.score * WEIGHTS[category.key];
    catWeightSum += WEIGHTS[category.key];
  }
}
const signalWeighted = Math.round((weighted / weightSum) * 10) / 10;
const categoryRenormalised = Math.round((catWeighted / catWeightSum) * 10) / 10;
check(
  `overall ${report.overallScore} equals signal-weighted recomputation ${signalWeighted}`,
  report.overallScore === signalWeighted,
);
check(
  `overall differs from 1.0.0 category-renormalised ${categoryRenormalised}`,
  report.overallScore !== categoryRenormalised,
);
check('panel displays the corrected overall', text.includes(String(report.overallScore)));
const starsEvidence = report.evidence.find((e) => e.key === 'signal:stars');
check('stars evidence cites repo endpoint', starsEvidence?.source === 'GET /repos/{owner}/{repo}');
check('no evidence source is "unknown"', report.evidence.every((e) => e.source !== 'unknown'));

await panel.close();
check('no page/console errors during batch4 run', errors.length === 0);
if (errors.length) console.log('  errors:', errors.slice(0, 5));
await context.close();
console.log(process.exitCode ? 'BATCH4 BROWSER VERIFICATION FAILED' : 'BATCH4 BROWSER VERIFICATION PASSED');
