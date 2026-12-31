// Markdown export — spec §7 FR-12 (Build 5).
// Human-readable report: score with grade/coverage/confidence,
// categories, observations, key evidence with sources, and the
// limitations — never a bare number. A provisional report (coverage
// below the 40% minimum) exports "Not enough data" instead of a
// score, with the coverage that explains why.

import { gradeLabel } from '../analysis/scoring';
import type { ActivityData } from '../domain/activity';
import type { RepositoryReport } from '../domain/report';
import { formatLanguagePercent, type OverviewResult } from '../domain/repository';
import { buildCompareRows, type CompareEntry } from '../compare/compare';
import { formatCompareValue } from '../shared/format';

// Batch 10: repository-controlled text (names, descriptions,
// evidence values) must not break the export's structure. Pipes
// would split table cells, newlines would split rows/lists, and
// brackets/backticks would forge links or code spans. Every
// interpolated string goes through mdText; table cells also
// escape pipes (mdText already does).
export function mdText(value: string): string {
  return value
    .replace(/[\r\n]+/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/([[\]`])/g, '\\$1')
    .trim();
}

/** Link target: only http(s) URLs are linked, with characters
 *  that would end the destination percent-encoded. Anything
 *  else renders as plain text, never a forged link. */
function mdLink(label: string, url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return mdText(label);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return mdText(label);
  const target = parsed.href.replace(/\(/g, '%28').replace(/\)/g, '%29').replace(/\s/g, '%20');
  return `[${mdText(label)}](${target})`;
}

function confidenceText(confidence: RepositoryReport['confidence']): string {
  return confidence === 'high' ? 'High' : confidence === 'medium' ? 'Medium' : 'Low';
}

function formatScore(report: RepositoryReport): string {
  if (report.provisional || report.overallScore === null) {
    return `Not enough data (coverage ${report.coverage}% — below the 40% minimum for a score)`;
  }
  const grade = report.grade === null ? '' : `, grade ${report.grade} (${gradeLabel(report.grade)})`;
  return `${report.overallScore} / 100${grade}`;
}

function observationsSection(report: RepositoryReport): string {
  const lines: string[] = [];
  if (report.observations.good.length > 0) {
    lines.push('### Good signs', '');
    for (const item of report.observations.good) lines.push(`- ${mdText(item)}`);
    lines.push('');
  }
  if (report.observations.caution.length > 0) {
    lines.push('### Possible concerns', '');
    for (const item of report.observations.caution) lines.push(`- ${mdText(item)}`);
    lines.push('');
  }
  if (report.observations.unknown.length > 0) {
    lines.push('### Could not be concluded', '');
    for (const item of report.observations.unknown) lines.push(`- ${mdText(item)}`);
    lines.push('');
  }
  return lines.join('\n');
}

export function reportToMarkdown(
  overview: OverviewResult,
  report: RepositoryReport,
  activity: ActivityData,
): string {
  const facts = overview.facts;
  const lines: string[] = [
    `# RepoRadar report: ${mdText(facts.fullName)}`,
    '',
    `Repository: ${mdLink(facts.fullName, facts.htmlUrl)}`,
    facts.description ? `Description: ${mdText(facts.description)}` : 'Description: none',
    '',
    '## Health score',
    '',
    `**Score:** ${formatScore(report)}`,
    `**Coverage:** ${report.coverage}%`,
    `**Confidence:** ${confidenceText(report.confidence)}`,
    `**Score model:** ${report.scoreModelVersion}`,
    `**Generated:** ${report.generatedAt}`,
    `**Data fetched:** ${facts.fetchedAt}${overview.stale ? ' (stale cached data — the live request failed)' : ''}`,
    '',
    '## Categories',
    '',
    '| Category | Score | Status |',
    '| --- | --- | --- |',
  ];
  for (const category of report.categories) {
    const score = category.score === null ? 'Not enough data' : `${category.score} / 100`;
    lines.push(`| ${mdText(category.label)} | ${score} | ${mdText(category.status)} |`);
  }
  lines.push('', observationsSection(report));
  if (report.sampleNotes.length > 0) {
    lines.push('## Sampling notes', '');
    for (const note of report.sampleNotes) lines.push(`- ${mdText(note)}`);
    lines.push('');
  }
  lines.push('## Key evidence', '');
  for (const item of report.evidence) {
    const value = item.value === null ? 'unknown' : mdText(String(item.value));
    const limitation = item.limitation ? ` — limitation: ${mdText(item.limitation)}` : '';
    const window = item.window ? ` (window: ${mdText(item.window)})` : '';
    lines.push(
      `- **${mdText(item.key)}**: ${value} — source: ${mdText(item.source)}, observed ${mdText(item.observedAt)}${window}${limitation}`,
    );
  }
  lines.push('');
  if (overview.languages && overview.languages.entries.length > 0) {
    lines.push('## Languages', '');
    for (const entry of overview.languages.entries) {
      lines.push(`- ${mdText(entry.name)}: ${formatLanguagePercent(entry)}`);
    }
    lines.push('');
  }
  const contributors = activity.contributors === null ? 'unknown' : String(activity.contributors.length);
  lines.push(
    '## Key metrics',
    '',
    `- Stars: ${facts.stars}`,
    `- Forks: ${facts.forks}`,
    `- Watchers: ${facts.watchers === null ? 'unknown' : facts.watchers}`,
    `- Open issues (includes open pull requests): ${facts.openIssuesCount}`,
    `- Contributors (sample): ${contributors}`,
    `- Last push: ${facts.pushedAt ? mdText(facts.pushedAt) : 'unknown'}`,
    '',
    '## Limitations',
    '',
    '- A score is an evidence-based heuristic, not proof of code quality, security, or safety.',
    '- GitHub counts open issues and open pull requests together in the open-issues field.',
    '- Activity figures are bounded samples (contributors, commits, issues and pull requests are capped at one page), not the full history.',
    '- Traffic, vulnerability and security-alert data are not available for arbitrary public repositories and are never inferred.',
    '',
    `Generated by RepoRadar, score model ${report.scoreModelVersion}, ${report.generatedAt}.`,
    '',
  );
  return lines.join('\n');
}

export function compareToMarkdown(entries: CompareEntry[]): string {
  const rows = buildCompareRows(entries);
  const generatedAt = entries[0]?.report.generatedAt ?? new Date().toISOString();
  const modelVersion = entries[0]?.report.scoreModelVersion ?? 'unknown';
  const lines: string[] = [
    '# RepoRadar comparison',
    '',
    `Compared: ${entries.map((e) => mdText(e.overview.facts.fullName)).join(', ')}`,
    `Score model: ${modelVersion}`,
    `Generated: ${generatedAt}`,
    '',
    '| Metric | ' + entries.map((e) => mdText(e.overview.facts.fullName)).join(' | ') + ' |',
    '| --- |' + entries.map(() => ' --- |').join(''),
  ];
  for (const row of rows) {
    const cells = row.values.map((value, i) => {
      const text = mdText(formatCompareValue(row.key, value));
      return row.best[i] ? `${text} ★ Best` : text;
    });
    lines.push(`| ${mdText(row.label)} | ${cells.join(' | ')} |`);
  }
  lines.push(
    '',
    '## How to read this',
    '',
    '- Every column uses the same metric definitions, so the numbers are directly comparable.',
    '- "★ Best" marks the best value in a row when the row has a real winner; a missing value ("—") can never be best, and tied or single-entry rows mark nothing.',
    '- A score is an evidence-based heuristic, not proof of code quality, security, or safety.',
    '- Coverage and confidence travel with each score — a higher score on thinner evidence is not automatically the better repository.',
    '',
    '## Coverage and confidence',
    '',
  );
  for (const entry of entries) {
    const score =
      entry.report.provisional || entry.report.overallScore === null
        ? 'Not enough data'
        : `${entry.report.overallScore} / 100 (grade ${entry.report.grade ?? '—'})`;
    lines.push(
      `- ${mdText(entry.overview.facts.fullName)}: ${score}, coverage ${entry.report.coverage}%, confidence ${confidenceText(entry.report.confidence)}`,
    );
  }
  lines.push('', `Generated by RepoRadar, score model ${modelVersion}, ${generatedAt}.`, '');
  return lines.join('\n');
}
