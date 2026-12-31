import { chromium } from 'playwright-core';
import fs from 'node:fs';

// Batch 1 — rate-limit honesty verification:
//  (a) rate-limited error card shows "Resets at <local time>
//      (in Xm Ys)" with a live countdown, a disabled
//      "Wait for reset" button when no cache exists, Refresh
//      disabled, and no repeated copy;
//  (b) with a cached report the button is an enabled
//      "Show cached report" and clicking it is cache-first
//      (forceRefresh=false);
//  (c) a stale cached report renders (labelled cached) instead
//      of a blank panel when the live request fails;
//  (d) zero page/console errors.
// The ANALYSIS_ERROR reply is stubbed at chrome.runtime.connect
// (Batch 9 port protocol)
// via addInitScript: Playwright interception does not reach the
// service worker's fetch and local Chromium has no external
// internet, so a real GitHub 403 cannot be produced here. The
// stub returns exactly the shape background.ts now sends
// (code/message/detail/status/rateLimit/hasCachedReport).
const extPath = '/home/hatch/workspace/RepoRadar/.output/chrome-mv3';
const profile = '/tmp/rr-profile-batch1';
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
async function waitForText(p, needle, timeout = 20000) {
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

await sw.evaluate(() =>
  chrome.storage.local.set({
    'reporadar:lastRepo': {
      platform: 'github', host: 'github.com', owner: 'AbdurRahmanKhan000', repo: 'arkDrop',
      url: 'https://github.com/AbdurRahmanKhan000/arkDrop', detectedAt: new Date().toISOString(),
    },
  }),
);

/** Panel whose ANALYZE_REPOSITORY reply is a rate-limit error. */
async function openRateLimitedPanel(hasCachedReport) {
  const panel = await context.newPage();
  watch(panel);
  await panel.addInitScript((cached) => {
    window.__rrCalls = [];
    const resetAtMs = Date.now() + 12 * 60_000 + 30_000;
    // Batch 9 port protocol: answer ANALYZE over a fake port
    // with exactly the ANALYSIS_ERROR shape background.ts sends.
    chrome.runtime.connect = () => {
      let listener = null;
      return {
        name: 'reporadar-analysis',
        onMessage: { addListener: (fn) => { listener = fn; } },
        onDisconnect: { addListener: () => undefined },
        disconnect: () => undefined,
        postMessage: (message) => {
          if (message?.type !== 'ANALYZE_REPOSITORY') return;
          window.__rrCalls.push({ ...message });
          const response = {
            type: 'ANALYSIS_ERROR',
            requestId: message.requestId,
            repoId: 'github:AbdurRahmanKhan000/arkDrop',
            code: 'RATE_LIMITED',
            message: 'GitHub API rate limit reached.',
            detail: null,
            status: 403,
            rateLimit: {
              limit: 60, remaining: 0, resetAtMs,
              retryAfterMs: null, retryAtMs: null, source: 'x-ratelimit-* headers',
            },
            hasCachedReport: cached,
          };
          setTimeout(() => listener?.(response), 0);
        },
      };
    };
  }, hasCachedReport);
  await panel.goto(`chrome-extension://${extId}/sidepanel.html`);
  return panel;
}

// --- (a) No cache: reset time + countdown + disabled wait button. ---
let panel = await openRateLimitedPanel(false);
let text = await waitForText(panel, 'Resets at');
check('error card shows reset time', /Resets at .+ \(in 12m \d\ds\)/.test(text));
check('error card says no cached report yet', text.includes('No cached report for this repository yet.'));
check('no repeated 60-per-hour copy', !text.includes('60 per hour'));
check('no false "Try again" promise', !text.includes('Try again'));
const waitBtn = await panel.evaluate(() => {
  const btn = [...document.querySelectorAll('button')].find((b) => b.textContent.includes('Wait for reset'));
  return btn ? { label: btn.textContent.trim(), disabled: btn.disabled } : null;
});
check('button is disabled "Wait for reset · countdown"', !!waitBtn && waitBtn.disabled && /Wait for reset · 12m \d\ds/.test(waitBtn.label));
const refreshDisabled = await panel.evaluate(() => {
  const btn = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Refresh');
  return btn ? btn.disabled : null;
});
check('Refresh disabled while wait is active', refreshDisabled === true);
const cardHeight = await panel.evaluate(() => document.querySelector('.error-card')?.getBoundingClientRect().height ?? 0);
check(`error card is compact (${Math.round(cardHeight)}px < 320px)`, cardHeight > 0 && cardHeight < 320);
const before = await panel.evaluate(() => document.body.innerText.match(/in 12m (\d\ds)/)?.[1]);
await panel.waitForTimeout(2200);
const after = await panel.evaluate(() => document.body.innerText.match(/in 12m (\d\ds)/)?.[1]);
check(`countdown ticks live (${before} -> ${after})`, !!before && !!after && before !== after);
await panel.close();

// --- (b) Cache exists: enabled "Show cached report", cache-first. ---
panel = await openRateLimitedPanel(true);
text = await waitForText(panel, 'Show cached report');
check('cached state shows reset line + cached note', /Resets at/.test(text) && text.includes('A cached report is available'));
const cachedBtn = await panel.evaluate(() => {
  const btn = [...document.querySelectorAll('button')].find((b) => b.textContent.includes('Show cached report'));
  return btn ? { disabled: btn.disabled } : null;
});
check('"Show cached report" is enabled', !!cachedBtn && cachedBtn.disabled === false);
await panel.click('text=Show cached report');
await panel.waitForTimeout(800);
const calls = await panel.evaluate(() => window.__rrCalls);
check(
  'clicking it re-analyzes cache-first (forceRefresh=false)',
  calls.length >= 2 && calls[calls.length - 1].forceRefresh === false,
);
await panel.close();

// --- (c) Stale cached report renders instead of a blank panel. ---
const nowIso = new Date().toISOString();
const staleIso = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
await sw.evaluate(([fetchedAt, staleAt]) => {
  const isoDaysAgo = (days) => new Date(Date.now() - days * 86_400_000).toISOString();
  const facts = {
    id: 'github:cached/demo', platform: 'github', owner: 'cached', name: 'demo',
    fullName: 'cached/demo', htmlUrl: 'https://github.com/cached/demo',
    description: 'Seeded stale-cache fixture.', stars: 500, forks: 40, watchers: 500,
    openIssuesCount: 8, primaryLanguage: 'TypeScript', licenseSpdxId: 'MIT',
    licenseName: 'MIT License', createdAt: '2020-01-01T00:00:00Z',
    updatedAt: staleAt, pushedAt: staleAt, archived: false, isFork: false,
    defaultBranch: 'main', fetchedAt: staleAt,
  };
  const languages = { entries: [{ name: 'TypeScript', bytes: 100, percent: 100 }], totalBytes: 100, fetchedAt };
  const activity = {
    contributors: [{ login: 'lead', contributions: 30 }],
    commits: [{ sha: 'sha0', authorLogin: 'lead', committedAt: isoDaysAgo(1) }],
    releases: [{ tagName: 'v1.0.0', publishedAt: isoDaysAgo(30) }],
    issues: [], pulls: [],
    communityProfile: { readme: true, license: true, contributing: true, codeOfConduct: true, issueTemplate: true, pullRequestTemplate: true, healthPercentage: 100 },
    ciWorkflowsPresent: true, commitActivity: null,
    truncated: { contributors: false, commits: false, releases: false, issues: false, pulls: false },
    errors: {}, fetchedAt,
  };
  const supplyChain = {
    status: 'no-manifest', manifests: [], dependencies: [], vulnerabilities: [],
    riskScore: null, riskLabel: null, depsScanned: 0, vulnerableDeps: 0,
    totalVulnerabilities: 0, abandonedDeps: null, hasLockfile: false,
    truncated: false, error: null, fetchedAt,
  };
  const key = (kind) => `reporadar:cache:v1:github:cached/demo:${kind}`;
  return chrome.storage.local.set({
    [key('repo')]: { value: facts, fetchedAt: staleAt, etag: null },
    [key('languages')]: { value: languages, fetchedAt, etag: null },
    [key('activity')]: { value: activity, fetchedAt, etag: null },
    [key('supplychain')]: { value: supplyChain, fetchedAt, etag: null },
    'reporadar:lastRepo': {
      platform: 'github', host: 'github.com', owner: 'cached', repo: 'demo',
      url: 'https://github.com/cached/demo', detectedAt: new Date().toISOString(),
    },
  });
}, [nowIso, staleIso]);
panel = await context.newPage();
watch(panel);
await panel.goto(`chrome-extension://${extId}/sidepanel.html`);
text = await waitForText(panel, 'Showing cached data', 30000);
check('stale cached report renders with cached banner', text.includes('Showing cached data'));
check('cached report is not a blank panel (score/verdict present)', /Health score|Use it|Use with caution|Stay away|Not enough data/.test(text));
await panel.close();

// --- (d) Zero errors. ---
check('no page/console errors during batch1 run', errors.length === 0);
if (errors.length) console.log('  errors:', errors.slice(0, 5));
await context.close();
console.log(process.exitCode ? 'BATCH1 BROWSER VERIFICATION FAILED' : 'BATCH1 BROWSER VERIFICATION PASSED');
