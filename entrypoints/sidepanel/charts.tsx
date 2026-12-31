// Chart components — Build 4. Lazy-loaded from App.tsx so the
// Recharts bundle does not weigh down the panel's first paint; the
// score hero renders a skeleton until this chunk arrives. Charts
// use fixed sizes (no ResponsiveContainer) so they render
// deterministically in the side panel. Every chart is wrapped in a
// labelled region with a text equivalent — a chart never carries
// information that exists only as colour or shape.

import { Bar, BarChart, CartesianGrid, Cell, ComposedChart, Line, Pie, PieChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';

import type { ActivityData, CommitSample } from '../../src/domain/activity';
import { formatLanguagePercent, type LanguageBreakdown } from '../../src/domain/repository';
import type { TrajectoryResult } from '../../src/analysis/trajectory';

/** Distinct, colour-blind-friendlier palette for chart slices/bars.
 *  Colour is decorative here: every chart has a text legend. */
export const CHART_COLORS = ['#58a6ff', '#3fb950', '#d29922', '#bc8cff', '#39c5cf', '#f0883e', '#ff7b72'];

export function gradeColor(score: number): string {
  if (score >= 75) return '#3fb950';
  if (score >= 60) return '#d29922';
  return '#f85149';
}

/** Score gauge: a full-circle ring filled to the score, with the
 *  number and grade overlaid as text in the centre. */
export function ScoreGauge({ score, grade, gradeText }: { score: number; grade: string; gradeText: string }) {
  // Clamp messy values: an out-of-range score must never draw a
  // negative or over-full ring (Batch 9).
  const clamped = Number.isFinite(score) ? Math.min(100, Math.max(0, score)) : 0;
  const data = [
    { name: 'Score', value: clamped },
    { name: 'Remaining', value: 100 - clamped },
  ];
  return (
    <div
      className="score-gauge"
      role="img"
      aria-label={`Health score ${score} out of 100, grade ${grade} ${gradeText}`}
    >
      <PieChart width={180} height={180}>
        <Pie
          data={data}
          dataKey="value"
          nameKey="name"
          cx={90}
          cy={90}
          innerRadius={68}
          outerRadius={86}
          startAngle={90}
          endAngle={-270}
          strokeWidth={0}
          isAnimationActive={false}
        >
          <Cell fill={gradeColor(clamped)} />
          <Cell fill="var(--chart-track)" />
        </Pie>
      </PieChart>
      <div className="score-gauge-center" aria-hidden="true">
        <span className="score-number">{clamped}</span>
        <span className="score-grade">
          {grade} · {gradeText}
        </span>
      </div>
    </div>
  );
}

export interface WeekBucket {
  week: string;
  commits: number;
}

/** Bucket a commit sample into the last 12 weekly buckets, oldest
 *  first. Commits outside the 12-week window are ignored; the
 *  sample window is 90 days, so the first bucket is partial. */
export function weeklyCommitBuckets(commits: CommitSample[], nowMs: number): WeekBucket[] {
  // Calendar arithmetic, not millisecond subtraction: across a
  // DST transition a local week is 167/169 hours, and ms math
  // bucketed commits into the wrong week (Batch 9).
  const weekStart = (d: Date) => {
    const copy = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    copy.setDate(copy.getDate() - copy.getDay()); // week starts Sunday
    return copy;
  };
  const nowWeek = weekStart(new Date(nowMs));
  const starts: Date[] = [];
  for (let i = 11; i >= 0; i--) {
    const start = new Date(nowWeek);
    start.setDate(start.getDate() - i * 7);
    starts.push(start);
  }
  const buckets: WeekBucket[] = starts.map((start) => ({
    week: start.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }),
    commits: 0,
  }));
  for (const commit of commits) {
    if (!commit.committedAt) continue;
    const at = new Date(commit.committedAt).getTime();
    if (Number.isNaN(at)) continue;
    const commitWeek = weekStart(new Date(at)).getTime();
    const idx = starts.findIndex(
      (start, i) =>
        commitWeek >= start.getTime() &&
        (i === starts.length - 1 || commitWeek < (starts[i + 1] as Date).getTime()),
    );
    const bucket = buckets[idx];
    if (bucket) bucket.commits += 1;
  }
  return buckets;
}

/** Weekly commit bars for the last 12 weeks, from the 90-day
 *  commit sample. The caller labels truncation next to the chart. */
export function ActivityChart({ activity, nowMs }: { activity: ActivityData; nowMs: number }) {
  const commits = activity.commits ?? [];
  const data = weeklyCommitBuckets(commits, nowMs);
  const total = data.reduce((sum, b) => sum + b.commits, 0);
  return (
    <div
      className="activity-chart"
      role="img"
      aria-label={`Weekly commits over the last 12 weeks, ${total} commits in the sample`}
    >
      <ResponsiveContainer width="100%" height={150}>
      <BarChart data={data} margin={{ top: 4, right: 4, bottom: 0, left: -18 }}>
        <CartesianGrid stroke="var(--chart-grid)" vertical={false} />
        <XAxis dataKey="week" tick={{ fontSize: 10, fill: 'var(--muted)' }} interval={2} />
        <YAxis allowDecimals={false} tick={{ fontSize: 10, fill: 'var(--muted)' }} />
        <Tooltip
          formatter={(value) => [`${value} commits`, 'Commits']}
          labelFormatter={(label) => `Week of ${label}`}
        />
        <Bar dataKey="commits" fill="#58a6ff" radius={[3, 3, 0, 0]} isAnimationActive={false} />
      </BarChart>
      </ResponsiveContainer>
      <p className="muted small chart-note">
        {total} of {commits.length} sampled commits fall in the last 12 weeks, grouped by week.
      </p>
    </div>
  );
}

/** Language donut: top 5 languages plus "Other", with a text
 *  legend carrying every name and percentage. Shares come from
 *  the largest-remainder tenths (sum exactly 100.0); "Other" is
 *  the sum of the remaining allocated tenths and bytes, so the
 *  legend always adds up and a sub-tenth share reads "<0.1%". */
export function LanguageDonut({ languages }: { languages: LanguageBreakdown }) {
  const top = languages.entries.slice(0, 5);
  const rest = languages.entries.slice(5);
  const data = top.map((e) => ({
    name: e.name,
    value: e.percent,
    label: formatLanguagePercent(e).replace(/\.0%$/, '%'),
  }));
  if (rest.length > 0) {
    const otherBytes = rest.reduce((sum, e) => sum + e.bytes, 0);
    const otherPercent =
      Math.round(rest.reduce((sum, e) => sum + e.percent, 0) * 10) / 10;
    data.push({
      name: 'Other',
      value: otherPercent,
      label: formatLanguagePercent({ bytes: otherBytes, percent: otherPercent }).replace(
        /\.0%$/,
        '%',
      ),
    });
  }
  // Remainder slice (not in the legend): shares are tenths that
  // sum to 100.0, but a partial/old breakdown may sum below —
  // the gap renders as track, never as another language.
  const shareSum = data.reduce((sum, d) => sum + d.value, 0);
  const chartData =
    shareSum < 99.95
      ? [...data, { name: '__remainder', value: Math.round((100 - shareSum) * 10) / 10, label: '' }]
      : data;
  return (
    <div
      className="language-donut"
      role="img"
      aria-label={`Language distribution: ${data.map((d) => `${d.name} ${d.label}`).join(', ')}`}
    >
      <PieChart width={150} height={150}>
        <Pie
          data={chartData}
          dataKey="value"
          nameKey="name"
          cx={75}
          cy={75}
          innerRadius={42}
          outerRadius={66}
          strokeWidth={0}
          isAnimationActive={false}
        >
          {chartData.map((entry, i) => (
            <Cell
              key={`${entry.name}-${i}`}
              fill={
                entry.name === '__remainder'
                  ? 'var(--chart-track)'
                  : CHART_COLORS[i % CHART_COLORS.length]
              }
            />
          ))}
        </Pie>
        <Tooltip formatter={(_value, _name, item) => [item?.payload?.label ?? '', 'Share']} />
      </PieChart>
      <ul className="donut-legend" aria-label="Languages by share">
        {data.map((entry, i) => (
          <li key={`${entry.name}-${i}`}>
            <span
              className="legend-swatch"
              style={{ backgroundColor: CHART_COLORS[i % CHART_COLORS.length] }}
              aria-hidden="true"
            />
            {entry.name} — {entry.label}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** 52-week trajectory chart — 0.3.0. Weekly commit bars with the
 *  least-squares trend line overlaid. The text next to the chart
 *  (in App.tsx) carries the trend label, slope and forecast — the
 *  chart never carries information that exists only as shape. */
export function TrajectoryChart({ trajectory }: { trajectory: TrajectoryResult }) {
  const data = trajectory.weeks.map((w, i) => ({
    week: new Date(w.week * 1000).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }),
    commits: w.partial ? null : w.total,
    partialCommits: w.partial ? w.total : null,
    trend: trajectory.trendLine[i] ?? null,
  }));
  const hasPartial = trajectory.weeks.some((w) => w.partial);
  const total = trajectory.weeks
    .filter((w) => !w.partial)
    .reduce((sum, w) => sum + w.total, 0);
  return (
    <div
      className="activity-chart"
      role="img"
      aria-label={`Weekly commits over the last ${trajectory.weeksUsed} complete weeks, ${total} commits in total, with the trend line${hasPartial ? '; the current partial week is shown separately and excluded from the trend' : ''}`}
    >
      <ResponsiveContainer width="100%" height={150}>
      <ComposedChart data={data} margin={{ top: 4, right: 4, bottom: 0, left: -18 }}>
        <CartesianGrid stroke="var(--chart-grid)" vertical={false} />
        <XAxis dataKey="week" tick={{ fontSize: 10, fill: 'var(--muted)' }} interval={7} />
        <YAxis allowDecimals={false} tick={{ fontSize: 10, fill: 'var(--muted)' }} />
        <Tooltip
          formatter={(value, name) => [
            `${value} commits`,
            name === 'trend'
              ? 'Trend line'
              : name === 'partialCommits'
                ? 'Current week so far (partial, excluded from trend)'
                : 'Commits',
          ]}
          labelFormatter={(label) => `Week of ${label}`}
        />
        <Bar dataKey="commits" fill="#58a6ff" radius={[2, 2, 0, 0]} isAnimationActive={false} />
        <Bar
          dataKey="partialCommits"
          fill="#58a6ff"
          fillOpacity={0.35}
          radius={[2, 2, 0, 0]}
          isAnimationActive={false}
        />
        <Line
          type="linear"
          dataKey="trend"
          stroke="#17e6c8"
          strokeWidth={2}
          dot={false}
          isAnimationActive={false}
        />
      </ComposedChart>
      </ResponsiveContainer>
      <p className="muted small chart-note">
        {total} commits over {trajectory.weeksUsed} complete weeks (GitHub commit activity).
        {hasPartial
          ? ' The faded last bar is the current partial week — shown for context, excluded from the trend, momentum and forecast.'
          : ''}
      </p>
    </div>
  );
}
