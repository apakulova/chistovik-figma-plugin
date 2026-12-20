const {
  ERROR_CATEGORY_LABELS, RUN_DEDUPLICATION_EXPRESSION, assertRequiredEnv,
  formatHogqlDateTime, formatRussianDate, getMoscowDateParts, getMoscowDayStartUtc, queryPostHog,
} = require("./analytics-report");

const MODES = { default: "Быстрый запуск", development: "Для разработки", beauty: "Для красоты" };
const DAY_MS = 86400000;
function dayKey(date) {
  const { year, month, day } = getMoscowDateParts(date);
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}
const sqlTime = (date) => `toDateTime('${formatHogqlDateTime(date)}', 'UTC')`;

// Both automatic delivery and /month end at a Moscow midnight. On the first
// day the most recent completed day belongs to the previous month.
function getMonthlyRange(reference = new Date(), previousMonth = false) {
  const today = getMoscowDateParts(reference);
  const end = getMoscowDayStartUtc(previousMonth ? { ...today, day: 1 } : today);
  const part = getMoscowDateParts(new Date(end.getTime() - 1));
  const start = getMoscowDayStartUtc({ ...part, day: 1 });
  const full = previousMonth || today.day === 1;
  const comparisons = [1, 2, 3].map(offset => {
    const first = getMoscowDayStartUtc({ year: part.year, month: part.month - offset, day: 1 });
    const next = getMoscowDayStartUtc({ year: part.year, month: part.month - offset + 1, day: 1 });
    const until = full ? next : new Date(Math.min(next.getTime(), first.getTime() + part.day * DAY_MS));
    return { start: first, end: until };
  });
  const month = start.toLocaleString("ru-RU", { month: "long", timeZone: "Europe/Moscow" });
  return {
    start, end, comparisons, full, days: part.day, key: dayKey(start),
    title: `${month[0].toUpperCase()}${month.slice(1)} ${part.year}`,
    label: `${part.day === 1 ? "" : "1–"}${formatRussianDate(part)}`,
    monthName: formatRussianDate(part).split(" ")[1],
  };
}

// A result belongs to the month the run started in. Allow completions after
// midnight, but never count a completion on its own as another launch.
function runRows(start, end, details = false) {
  return `
    SELECT distinct_id AS uid, ${RUN_DEDUPLICATION_EXPRESSION} AS run_key,
      minIf(timestamp, event = 'plugin_run_started') AS started_at,
      toDate(toTimeZone(started_at, 'Europe/Moscow')) AS run_day,
      countIf(event = 'plugin_run_completed') AS completed,
      countIf(event = 'plugin_run_failed') AS failed,
      multiIf(completed > 0 AND failed = 0, 1, failed > 0 AND completed = 0, 2, 0) AS outcome,
      maxIf(toInt(properties.changed_text_layers_count), event = 'plugin_run_completed') AS edits,
      countIf(event = 'plugin_run_completed' AND isNotNull(properties.changed_text_layers_count)
        AND toInt(properties.changed_text_layers_count) >= 0) AS known_edits
      ${details ? `, anyIf(toString(properties.mode), event = 'plugin_run_started') AS run_mode,
      anyIf(toString(properties.error_category), event = 'plugin_run_failed') AS cause` : ""}
    FROM events
    WHERE timestamp >= ${sqlTime(start)}
      AND timestamp < ${sqlTime(new Date(end.getTime() + DAY_MS))}
      AND timestamp < now()
      AND event IN ('plugin_run_started', 'plugin_run_completed', 'plugin_run_failed')
      AND ifNull(properties.is_test_event, false) != true
    GROUP BY uid, run_key
    HAVING countIf(event = 'plugin_run_started') > 0 AND started_at < ${sqlTime(end)}`;
}

const modeKeys = Object.keys(MODES);
const causes = Object.keys(ERROR_CATEGORY_LABELS);
const runFields = {
  runs: "count()", active: "uniqExact(uid)", success: "countIf(outcome = 1)",
  errors: "countIf(outcome = 2)", affected: "uniqExactIf(uid, outcome = 2)",
};
for (const mode of modeKeys) {
  runFields[mode] = `countIf(run_mode = '${mode}')`;
  runFields[mode + "Users"] = `uniqExactIf(uid, run_mode = '${mode}')`;
}
for (const cause of causes) runFields[cause] = `countIf(outcome = 2 AND cause = '${cause}')`;

const userFields = ["date", "total", "active", "runs", "single", "repeat", "edited", "clean", "failedOnly"];
const comparisonFields = ["active", "newUsers", "repeat", "runs", "success", "errors"];

function monthlyQueries(range) {
  const start = `toDate('${range.key}')`;
  const period = `run_day >= ${start}`;
  const history = runRows(new Date(0), range.end);
  // Only aggregated groups leave PostHog. The earlier group includes dormant
  // users for the lifetime total, but excludes them from monthly counts.
  const audience = `
    SELECT if(first_day < ${start}, 'prior', toString(first_day)) AS cohort_day,
      count(), countIf(uses > 0), sum(uses), countIf(uses = 1), countIf(days_used > 1),
      countIf(with_edits > 0),
      countIf(without_edits > 0 AND without_edits + errors_only = uses),
      countIf(uses > 0 AND errors_only = uses)
    FROM (
      SELECT uid, min(run_day) AS first_day,
        countIf(${period}) AS uses,
        uniqExactIf(run_day, ${period}) AS days_used,
        countIf(${period} AND outcome = 1 AND edits > 0) AS with_edits,
        countIf(${period} AND outcome = 1 AND known_edits > 0 AND edits = 0) AS without_edits,
        countIf(${period} AND outcome = 2) AS errors_only
      FROM (${history}) GROUP BY uid
    ) GROUP BY cohort_day ORDER BY cohort_day`;

  // Use three explicit periods. The first recorded start lets us distinguish
  // too short a history from a real month without any activity.
  const bounds = range.comparisons.map(({start, end}) =>
    `run_day >= toDate('${dayKey(start)}') AND run_day < toDate('${dayKey(end)}')`);
  const averages = `
    SELECT min(first_day), ${bounds.map((bound, i) => `
      countIf(days_${i} > 0), countIf(${bound.replaceAll("run_day", "first_day")}),
      countIf(days_${i} > 1), sum(uses_${i}), sum(ok_${i}), sum(errors_${i})`).join(",")}
    FROM (
      SELECT uid, min(run_day) AS first_day, ${bounds.map((bound, i) => `
        uniqExactIf(run_day, ${bound}) AS days_${i},
        countIf(${bound}) AS uses_${i},
        countIf(${bound} AND outcome = 1) AS ok_${i},
        countIf(${bound} AND outcome = 2) AS errors_${i}`).join(",")}
      FROM (${runRows(new Date(0), range.start)}) GROUP BY uid
    )`;
  const runs = `SELECT ${Object.values(runFields).join(",\n  ")}
    FROM (${runRows(range.start, range.end, true)})`;
  return { runs, audience, averages };
}

function count(value) {
  if (typeof value === "string" && /^\d+$/.test(value)) value = Number(value);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function readCounts(fields, row) {
  return Object.fromEntries(fields.map((field, i) => [field, count(row[i])]));
}

function readRuns(rows) {
  if (rows.length !== 1) return null;
  const r = readCounts(Object.keys(runFields), rows[0]);
  if (r.runs === null || r.active === null || r.active > r.runs || (!r.active && r.runs)) return null;
  if (r.success + r.errors > r.runs) r.success = r.errors = null;
  r.missing = r.success === null || r.errors === null ? null : r.runs - r.success - r.errors;
  if (r.affected > r.errors || r.affected > r.active || (r.errors && !r.affected)) r.affected = null;
  const modes = modeKeys.map(key => ({ label: MODES[key], count: r[key], users: r[key + "Users"] }));
  const valid = modes.every(m => m.count !== null && m.users !== null && m.users <= Math.min(r.active, m.count)
    && Boolean(m.users) === Boolean(m.count)) && modes.reduce((n, m) => n + m.count, 0) === r.runs;
  r.modes = valid ? modes.sort((a, b) => b.count - a.count) : null;
  const items = causes.map(key => ({ key, count: r[key] })).filter(item => item.count > 0);
  r.causes = items.reduce((n, item) => n + item.count, 0) <= r.errors
    ? items.sort((a, b) => b.count - a.count) : [];
  return r;
}

function readAudience(rows, range) {
  if (!rows.length) return null;
  const seen = new Set();
  const daily = [];
  let prior = null;
  for (const [date, ...values] of rows) {
    if (seen.has(date)) return null;
    seen.add(date);
    const group = readCounts(userFields.slice(1), values);
    if (!group.total || group.active === null || group.active > group.total ||
        group.runs === null || group.runs < group.active || (!group.active && group.runs)) return null;
    if (group.single + group.repeat > group.active || group.single === null ||
        group.repeat === null || group.runs < 2 * group.active - group.single) {
      group.single = group.repeat = null;
    }
    if (group.edited + group.clean + group.failedOnly > group.active) {
      group.edited = group.clean = group.failedOnly = null;
    }
    if (date === "prior") {
      prior = group;
    } else {
      if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
          date < range.key || date >= dayKey(range.end) || group.active !== group.total) return null;
      daily.push({ day: Number(date.slice(-2)), ...group });
    }
  }
  const groups = prior ? [prior, ...daily] : daily;
  const sum = (field, list = groups) => list.some(g => g[field] === null)
    ? null : list.reduce((n, g) => n + g[field], 0);
  const added = sum("total", daily);
  return {
    active: sum("active"), runs: sum("runs"), single: sum("single"), repeat: sum("repeat"),
    before: prior?.total ?? 0, added, edited: sum("edited", daily), clean: sum("clean", daily),
    failedOnly: sum("failedOnly", daily), newRepeat: sum("repeat", daily),
    spikes: daily.filter(g => g.total >= 4 && g.total >= 3 * added / range.days)
      .sort((a, b) => a.day - b.day),
  };
}

function readAverages(rows, range) {
  if (rows.length !== 1) throw new Error("Missing historical totals");
  const [first, ...values] = rows[0];
  if (first === null || first === "1970-01-01") return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(first)) throw new Error("Invalid first day");
  if (first > dayKey(range.comparisons.at(-1).start)) return null;
  const periods = range.comparisons.map((_, i) =>
    readCounts(comparisonFields, values.slice(i * comparisonFields.length)));
  if (periods.some(p => Object.values(p).includes(null) || p.active > p.runs ||
      p.newUsers > p.active || p.repeat > p.active || p.success + p.errors > p.runs)) {
    throw new Error("Invalid historical totals");
  }
  const avg = Object.fromEntries(comparisonFields.map(key =>
    [key, periods.reduce((s, p) => s + p[key], 0) / periods.length]));
  avg.errorRate = avg.runs ? avg.errors / avg.runs : null;
  return avg;
}

async function fetchMonthlySummary(range, env = process.env, query = queryPostHog) {
  assertRequiredEnv(env, ["POSTHOG_PERSONAL_API_KEY"]);
  const queries = monthlyQueries(range);
  const readers = { runs: readRuns, audience: readAudience, averages: readAverages };
  const summary = { comparisonFailed: false };
  await Promise.all(Object.entries(readers).map(async ([name, read]) => {
    try {
      const data = await query(queries[name], "chistovik telegram monthly " + name, env, AbortSignal.timeout(15000));
      if (data?.error || data?.hasMore || data?.has_more || !Array.isArray(data?.results) || !data.results.every(Array.isArray)) {
        throw new Error("Incomplete results");
      }
      summary[name] = read(data.results, range);
    } catch {
      console.error("[monthly-report] failed to read " + name);
      summary[name] = null;
      if (name === "averages") summary.comparisonFailed = true;
    }
  }));
  const { runs, audience, averages } = summary;
  // Independently fetched snapshots can disagree during late event delivery.
  if (audience && runs && (audience.active !== runs.active || audience.runs !== runs.runs)) {
    if (!runs.runs || !audience.runs) summary.runs = null;
    summary.audience = null;
  }
  if (audience && !audience.before && averages) summary.audience = null;
  return summary;
}

module.exports = { getMonthlyRange, monthlyQueries, fetchMonthlySummary };
