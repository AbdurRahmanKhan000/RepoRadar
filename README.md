<p align="center">
  <img src="public/icon/128.png" alt="RepoRadar logo" width="96" height="96" />
</p>

<h1 align="center">RepoRadar</h1>

<p align="center"><strong>See how healthy a GitHub repository really is — before you depend on it.</strong></p>

<p align="center">RepoRadar is a browser extension that adds a clear, evidence-based health score to any public GitHub repository, right inside a side panel. Every number comes with its proof.</p>

<p align="center">
  <img alt="Version 0.3.1" src="https://img.shields.io/badge/version-0.3.1-blue" />
  <img alt="Manifest V3" src="https://img.shields.io/badge/Manifest-V3-green" />
  <img alt="Chrome, Edge and Brave" src="https://img.shields.io/badge/Chrome%20%7C%20Edge%20%7C%20Brave-supported-brightgreen" />
  <img alt="Local-first, no account" src="https://img.shields.io/badge/local--first-no%20account-orange" />
</p>

![RepoRadar hero](docs/images/hero.png)

## What it does

Open any public repository on GitHub and RepoRadar shows you, at a glance:

- **A health score from 0–100**, with a grade from A to F
- **Six scored categories** — maintenance, community, issues & PRs, releases, documentation, and adoption
- **The evidence behind every number** — the exact value, where it came from, and when it was observed
- **Supply-chain risk signals** — checks the repo's direct dependencies for known vulnerabilities and abandoned packages, using the free OSV database and deps.dev
- **Trajectory & forecast** — 52 weeks of commit history show whether the project is growing, stable, or declining, with a 3-month projection
- **A verdict, not just a score** — "Use it", "Use with caution", or "Stay away", with every reason linked to the proof behind it
- **Commit activity and language breakdown** as charts
- **Save, compare and export** — keep up to 50 repositories, compare up to 3 side by side, and export a report as JSON or Markdown
- **Fast, progressive panel** — the core score appears first; trajectory and supply-chain checks fill in afterwards, with per-stage timings in the evidence section
- **Honest about limits** — unknown stays unknown: a version range that *allows* a vulnerable version is labelled "Possible", dev dependencies are separated from runtime ones, and a check that could not run is never shown as clean

No account. No server. Everything happens in your browser.

## What you see

<p align="center">
  <img src="docs/images/panel-preview.svg" alt="RepoRadar side panel preview" width="420" />
</p>

Tap **Analyze with RepoRadar** on any repository page and the side panel opens with the verdict and score first, then trajectory, the six categories, supply chain, activity, and the language breakdown as each check completes. Tap any category to see the exact evidence behind it.

## How it works

```mermaid
flowchart LR
    A[Open a GitHub repo] --> B[Tap Analyze with RepoRadar]
    B --> C[RepoRadar reads the repo's public data]
    C --> D[Scores 6 categories, each with evidence]
    D --> E[Side panel shows the score, charts & proof]
```

1. **Detect** — RepoRadar recognizes the repository from the page you are on.
2. **Fetch** — It reads the repository's public data from the GitHub API: commits, contributors, releases, issues, pull requests, and community files.
3. **Score** — Each category is scored from that evidence, and the overall score is the weighted result.
4. **Show** — You get the score, the charts, and every piece of evidence — including what could not be concluded.

## The health score

The score is a weighted mix of six categories:

```mermaid
pie showData
    title What makes up the score
    "Maintenance" : 25
    "Community" : 20
    "Issues & PRs" : 20
    "Releases" : 15
    "Documentation" : 10
    "Adoption" : 10
```

| Grade | Score | Meaning |
| ----- | ----- | ------- |
| A | 90–100 | Actively maintained, healthy signals |
| B | 75–89 | Solid, with a few weak spots |
| C | 60–74 | Mixed signals — look closer |
| D | 40–59 | Weak maintenance signals |
| F | Below 40 | Largely inactive or unhealthy signals |

The score is an evidence-based heuristic, not a verdict on code quality or security — RepoRadar always shows you the evidence, so you can judge for yourself.

**Coverage matters as much as the score.** Every report shows what share of the evidence could be collected (High ≥85%, Medium 65–84%, Low <65%). Below 40% coverage the score is withheld as provisional — except hard warnings such as an archived repository or a confirmed critical vulnerability, which are always shown. The verdict never says "Use it" while a check is still pending or unknown.

## Install

**Chrome Web Store listing coming soon.**

Until then, load it unpacked:

1. Download the latest release ZIP (`RepoRadar-0.3.1-chrome.zip`) and extract it.
2. Open `chrome://extensions` (or `edge://extensions`) and turn on **Developer mode**.
3. Click **Load unpacked** and select the extracted folder.
4. Open any public GitHub repository and tap **Analyze with RepoRadar**.

Works on Chrome, Edge, and Brave.

## Privacy

- **Local-first** — your data stays on your device.
- **No account, no tracking, no analytics.**
- **No data sent anywhere** except the GitHub API calls needed to fetch the public repository data you asked for, plus dependency names/versions sent to the free OSV vulnerability database and deps.dev for the supply-chain check.
- **No token required** — it uses GitHub's public API (60 requests/hour unauthenticated; RepoRadar budgets requests, caches reports for 45 minutes, and tells you exactly when the limit resets).

## Build from source

```bash
npm install
npm run build      # production build -> .output/chrome-mv3
npm run typecheck  # TypeScript, strict
npm run lint       # ESLint
npm run test       # unit tests (Vitest)
npm run zip        # production build + store ZIP
```

Built with WXT, React 19 and TypeScript. The provider layer is abstracted (`RepoProvider`), so GitLab support can be added without rewriting the analysis.

## Roadmap

- Chrome Web Store / Edge Add-ons listing
- GitLab provider
- Optional AI explanation of the evidence, using your own API key (not built yet — the deterministic evidence always comes first)

## Licence

No licence file yet — all rights reserved by the author until one is added. The code is public for transparency and evaluation.

---

<p align="center">Made by <strong>Abdur Rahman Khan</strong></p>
