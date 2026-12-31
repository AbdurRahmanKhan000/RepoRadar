import { chromium } from 'playwright-core';
import fs from 'node:fs';

// Batch 3 — request-economy verification:
//  (a) popup with a cached report shows the cached score and
//      labels it cache-only (it must not run an analysis);
//  (b) popup with nothing cached says "open analysis to score",
//      Save is disabled, and a saved repo can still be Removed;
//  (c) panel renders deferred trajectory + supply-chain states
//      honestly ("deferred to save GitHub budget — refresh
//      later", unknown not zero), via a captured real
//      ANALYSIS_COMPLETE response with deferred flags set —
//      local Chromium has no external internet, so a real
//      low-budget GitHub response cannot be produced here;
//  (d) zero page/console errors.
const extPath = '/home/hatch/workspace/RepoRadar/.output/chrome-mv3';
const profile = '/tmp/rr-profile-batch3';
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
    description: 'Seeded fresh-cache fixture.', stars: 500, forks: 40, watchers: 500,
    openIssuesCount: 8, primaryLanguage: 'TypeScript', licenseSpdxId: 'MIT',
    licenseName: 'MIT License', createdAt: '2020-01-01T00:00:00Z',
    updatedAt: now, pushedAt: now, archived: false, isFork: false,
    defaultBranch: 'main', fetchedAt: now,
  };
  const languages = { entries: [{ name: 'TypeScript', bytes: 100, percent: 100 }], totalBytes: 100, fetchedAt: now };
  const activity = {
    contributors: [{ login: 'lead', contributions: 30 }],
    commits: [{ sha: 'sha0', authorLogin: 'lead', committedAt: isoDaysAgo(1) }],
    releases: [{ tagName: 'v1.0.0', publishedAt: isoDaysAgo(30) }],
    issues: [], pulls: [],
    communityProfile: { readme: true, license: true, contributing: true, codeOfConduct: true, issueTemplate: true, pullRequestTemplate: true, healthPercentage: 100 },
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

// --- (a) Popup with cache: cached score, cache-only label. ---
let popup = await context.newPage();
watch(popup);
await popup.addInitScript(() => {
  window.__rrMessages = [];
  const original = chrome.runtime.sendMessage.bind(chrome.runtime);
  chrome.runtime.sendMessage = (message, callback) => {
    window.__rrMessages.push(message?.type);
    return original(message, callback);
  };
});
await popup.goto(`chrome-extension://${extId}/popup.html`);
let text = await waitForText(popup, 'Cached score');
check('popup shows cached score summary', text.includes('Cached score') && text.includes('Health score'));
check('popup says opening it used no GitHub requests', text.includes('used no GitHub requests'));
const popupMessages = await popup.evaluate(() => window.__rrMessages);
check('popup never sends ANALYZE_REPOSITORY', !popupMessages.includes('ANALYZE_REPOSITORY'));
check('popup asks for cached summary only', popupMessages.includes('GET_CACHED_REPORT_SUMMARY'));
await popup.close();

// --- (c) Capture a real panel response, replay it deferred. ---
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
text = await waitForText(panel, 'Trajectory');
check('panel renders from fresh cache', /Use it|Use with caution|Stay away|Not enough data/.test(text));
// Batch 9: ANALYSIS_COMPLETE arrives after the core stage;
// wait for the port tap to capture it.
let captured;
for (let i = 0; i < 40; i++) {
  captured = await panel.evaluate(() => window.__rrAnalysis);
  if (captured) break;
  await panel.waitForTimeout(250);
}
check('captured a real ANALYSIS_COMPLETE response', captured?.type === 'ANALYSIS_COMPLETE');
await panel.close();

const deferredPanel = await context.newPage();
watch(deferredPanel);
await deferredPanel.addInitScript((response) => {
  // Batch 9 port protocol: answer ANALYZE over a fake port.
  chrome.runtime.connect = () => {
    let listener = null;
    return {
      name: 'reporadar-analysis',
      onMessage: { addListener: (fn) => { listener = fn; } },
      onDisconnect: { addListener: () => undefined },
      disconnect: () => undefined,
      postMessage: (message) => {
        if (message?.type !== 'ANALYZE_REPOSITORY') return;
        const res = JSON.parse(JSON.stringify(response));
        res.requestId = message.requestId;
        res.trajectory = {
          ...res.trajectory, status: 'unknown', classification: 'unknown', deferred: true,
        };
        res.supplyChain = {
          ...res.supplyChain, status: 'unknown', deferred: true, riskScore: null, riskLabel: null,
          error: {
            code: 'RATE_LIMITED',
            message: 'Supply-chain check deferred to save GitHub budget — refresh later.',
            status: null, detail: null, rateLimit: null,
          },
        };
        setTimeout(() => listener?.(res), 0);
      },
    };
  };
}, captured);
await deferredPanel.goto(`chrome-extension://${extId}/sidepanel.html`);
text = await waitForText(deferredPanel, 'deferred to save GitHub budget');
check('trajectory deferred state renders honestly', text.includes('Trajectory deferred to save GitHub budget'));
check('supply-chain deferred state renders honestly', text.includes('Supply-chain check deferred to save GitHub budget'));
check('deferred states say unknown, not zero', text.includes('unknown, not zero'));
check('deferred panel is not blank', /Use it|Use with caution|Stay away|Not enough data/.test(text));
await deferredPanel.close();

// --- (b) Popup with no cache: honest state, Save disabled,
//         saved repo still removable. ---
await sw.evaluate(() =>
  chrome.storage.local.set({
    'reporadar:savedRepos': [
      {
        repoId: 'github:AbdurRahmanKhan000/arkDrop',
        owner: 'AbdurRahmanKhan000', repo: 'arkDrop',
        overallScore: 59.4, grade: 'D', coverage: 80, confidence: 'medium',
        fetchedAt: new Date().toISOString(), savedAt: new Date().toISOString(),
      },
    ],
  }),
);
const keys = await sw.evaluate(() => chrome.storage.local.get(null).then((all) => Object.keys(all)));
await sw.evaluate(
  (cacheKeys) => chrome.storage.local.remove(cacheKeys),
  keys.filter((k) => k.startsWith('reporadar:cache:')),
);
popup = await context.newPage();
watch(popup);
await popup.goto(`chrome-extension://${extId}/popup.html`);
text = await waitForText(popup, 'No cached score yet');
check('popup with no cache says open analysis to score', text.includes('No cached score yet — open analysis to score'));
check('saved repo still shows Saved row', text.includes('Saved ✓'));
await popup.click('button:has-text("Remove")');
// 'Save' is a substring of 'Saved ✓', so wait for the Saved row
// to actually disappear before checking the Save button (race).
for (let i = 0; i < 100; i++) {
  text = await popup.evaluate(() => document.body.innerText);
  if (!text.includes('Saved ✓')) break;
  await new Promise((r) => setTimeout(r, 100));
}
const saveDisabled = await popup.evaluate(() => {
  const btn = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Save');
  return btn ? btn.disabled : null;
});
check('Remove works from popup; Save disabled without a score', saveDisabled === true);
await popup.close();

check('no page/console errors during batch3 run', errors.length === 0);
if (errors.length) console.log('  errors:', errors.slice(0, 5));
await context.close();
console.log(process.exitCode ? 'BATCH3 BROWSER VERIFICATION FAILED' : 'BATCH3 BROWSER VERIFICATION PASSED');
