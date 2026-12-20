const assert = require("node:assert/strict");
const { getMonthlyRange, monthlyQueries, fetchMonthlySummary } = require("./lib/monthly-analytics");
const { formatMonthlyReport, createMonthlyMessageOrDiagnostic } = require("./lib/monthly-report");
const { deliverMonthlyAnalyticsReport } = require("./lib/daily-report-delivery");
const telegram = require("../api/telegram");

const range = getMonthlyRange(new Date("2026-12-20T08:30:00Z"));
const env = { POSTHOG_PERSONAL_API_KEY: "test", POSTHOG_DASHBOARD_URL: "https://example.test/?a=1&b=2" };
const fixture = {
  runs: [[201,28,193,6,3,141,22,31,7,29,5,4,0,0,0,2,0,0,0,0,0]],
  audience: [
    ["2026-12-10",1,1,1,1,0,0,1,0],
    ["2026-12-11",3,3,4,2,0,1,1,1],
    ["2026-12-14",4,4,32,0,2,3,0,1],
    ["2026-12-15",1,1,2,0,0,1,0,0],
    ["2026-12-16",6,6,32,2,1,5,1,0],
    ["2026-12-17",3,3,22,1,0,3,0,0],
    ["2026-12-18",2,2,9,0,0,2,0,0],
    ["prior",46,8,99,1,6,8,0,0],
  ],
  averages: [["2026-05-21",14,4,10,260,257,2,13,1,9,193,188,2,20,11,8,158,156,1]],
};

async function render(overrides = {}, period = range) {
  const values = { ...fixture, ...overrides };
  const summary = await fetchMonthlySummary(period, env, async (query, name) => {
    const results = values[name.split(" ").pop()];
    if (results instanceof Error) throw results;
    return Array.isArray(results) ? { results } : results;
  });
  const text = formatMonthlyReport(period, summary, env);
  assert(!/NaN|undefined|null|Infinity|sensitive/.test(text), text);
  assert(text.length <= 4096);
  return text;
}

function checkDates() {
  assert.equal(range.key, "2026-12-01");
  assert.equal(range.end.toISOString(), "2026-12-19T21:00:00.000Z");
  assert.equal(range.label, "1–19 декабря");
  assert.equal(range.comparisons[2].end.toISOString(), "2026-09-19T21:00:00.000Z");
  const january = getMonthlyRange(new Date("2026-12-31T21:00:00Z"));
  assert.equal(january.title, "Декабрь 2026");
  assert.equal(january.days, 31);
  assert.equal(january.full, true);
  assert.equal(getMonthlyRange(new Date("2027-01-02T08:00:00Z")).label, "1 января");
  assert.equal(getMonthlyRange(new Date("2028-03-01T10:00:00Z")).days, 29);
  assert.equal(getMonthlyRange(new Date("2027-03-31T10:00:00Z")).comparisons[0].end.toISOString(),
    "2027-02-28T21:00:00.000Z");
  for (const q of Object.values(monthlyQueries(range))) {
    assert.match(q, /ifNull\(properties.is_test_event, false\) != true/);
    assert.match(q, /GROUP BY uid, run_key/);
    assert.match(q, /HAVING countIf\(event = 'plugin_run_started'\) > 0/);
    assert.match(q, /Europe\/Moscow/);
  }
}

async function checkReports() {
  const text = await render();
  for (const fact of ["28 человек", "Всего за время существования плагина — <b>66 человек",
    "46 человек", "+20 (+43%)", "79% больше", "7 запускали", "12 запускали", "9 возвращались",
    "15 получили", "3 успешно обработали", "2 столкнулись", "90%", "75%", "15%",
    "14 декабря — +4", "16 декабря — +6", "пришлось 50%", "193 успешных", "6 с ошибкой",
    "У 2 запусков результат неизвестен", "3 человека", "4 раза был недоступен шрифт",
    "Быстрый запуск — 70%", "22 из 28 человек", "a=1&amp;b=2", "Итоги месяца"]) assert(text.includes(fact), fact);
  assert.doesNotMatch(text, /Не удалось|11 декабря —|17 декабря —/);

  const shortHistory = [["2026-11-02", ...fixture.averages[0].slice(1)]];
  const empty = await render({ runs: [[0,0,0,0,0]], audience: [["prior",46,0,0,0,0,0,0,0]] });
  assert.match(empty, /никто не запускал/);
  assert.match(empty, /46 человек/);
  assert.doesNotMatch(empty, /%|Ошибки|Возвращаемость|Всплески|популярный/);

  const returning = { runs: [[3,2,3,0,0,3,2,0,0,0,0]], audience: [["prior",46,2,3,1,0,2,0,0]] };
  const noNew = await render({ ...returning, averages: shortHistory });
  assert.match(noNew, /Новых пользователей за этот период не было/);
  assert.match(noNew, /Ошибок не было/);
  assert.match(noNew, /В другой день пока никто не вернулся/);
  assert.match(noNew, /Пока недостаточно данных для сравнения/);
  assert.doesNotMatch(noNew, /Всплески|первые знакомства|в среднем|Итоги месяца/);

  const unknown = await render({ runs: [[1,1,0,0,0,0,0,0,0,0,0]],
    audience: [["2026-12-10",1,1,1,1,0,0,0,0]], averages: shortHistory });
  assert.match(unknown, /У 1 запуска результат неизвестен/);
  assert.match(unknown, /Не удалось получить данные для раздела „Самый популярный режим“/);
  assert.doesNotMatch(unknown, /Ошибок не было|0%|успешно обработали|с ошибкой|Всплески/);

  const tie = await render({ runs: [[2,2,2,0,0,1,1,1,1,0,0]], audience: [["prior",4,2,2,2,0,2,0,0]] });
  assert.match(tie, /Режимы/);
  assert.doesNotMatch(tie, /Самый популярный режим|Его выбрали/);

  const bad = new Error("sensitive");
  const noAverages = await render({ averages: bad });
  assert.match(noAverages, /Не удалось получить данные для раздела „Сравнение со средним“/);
  assert.match(noAverages, /66 человек/);
  assert.doesNotMatch(noAverages, /больше среднего|в среднем|Итоги месяца/);
  const noUsers = await render({ audience: {results: fixture.audience, hasMore: true} });
  assert.match(noUsers, /28 человек/);
  assert.match(noUsers, /Не удалось получить данные для раздела „Пользователи“/);
  assert.doesNotMatch(noUsers, /Прирост|Всплески|Возвращаемость|0 новых/);
  const noLaunches = await render({ runs: bad });
  assert.match(noLaunches, /28 человек/);
  assert.match(noLaunches, /201/);
  assert.match(noLaunches, /Не удалось получить данные для раздела „Запуски типографа“/);
  assert.doesNotMatch(noLaunches, /Ошибок не было|0 с ошибкой/);
  const broken = await render({ runs: [[null,null]], audience: [], averages: bad });
  assert.match(broken, /Не удалось собрать отчёт/);
  assert.doesNotMatch(broken, /никто не запускал|Ошибок не было|0 человек/);
  const partial = await render({ runs: [["201","28","193",null]] });
  assert.match(partial, /193 успешных/);
  assert.doesNotMatch(partial, /Ошибок не было|0 с ошибкой/);

  const missingEdits = structuredClone(fixture.audience);
  missingEdits[0][7] = null;
  const noEdits = await render({ audience: missingEdits });
  assert.match(noEdits, /15 получили исправления/);
  assert.match(noEdits, /Не удалось получить данные для раздела „Как прошли/);
  assert.doesNotMatch(noEdits, /90%|75%/);
  const noReturnData = structuredClone(fixture.audience);
  noReturnData[0][5] = null;
  const noRepeat = await render({ audience: noReturnData });
  assert.match(noRepeat, /Не удалось получить данные для раздела „Возвращаемость“/);
  assert.doesNotMatch(noRepeat, /32% пользователей/);
  const noCause = await render({ runs: [fixture.runs[0].slice(0, 11)] });
  assert.match(noCause, /6 с ошибкой/);
  assert.match(noCause, /Не удалось получить данные для раздела „Ошибки“/);
  assert.doesNotMatch(noCause, /был недоступен шрифт/);
  const conflict = await render({ runs: [[0,0,0,0,0]] });
  assert.match(conflict, /Не удалось собрать отчёт/);
  const noBaseline = await render({ ...returning, averages: [["2026-05-01", ...Array(18).fill(0)]] });
  assert.doesNotMatch(noBaseline, /больше среднего|выросла с/);
}

async function checkDelivery() {
  const calls = [];
  const options = { source: "github_primary", referenceDate: new Date("2027-01-03T07:00:00Z") };
  const shared = {
    claimDailyReportDelivery(date, source, flags, settings, period) {
      calls.push(["claim", date, period, flags.force]);
      return { acquired: calls.length === 1, claimToken: "test", status: "sent" };
    },
    createMonthlyMessageOrDiagnostic(settings, dates) {
      calls.push(["report", dates.label]);
      return "monthly";
    },
    sendTelegramMessage(message) { calls.push(["send", message]); },
    markDailyReportSent(date, token, settings, period) { calls.push(["sent", date, period]); },
  };
  await deliverMonthlyAnalyticsReport(options, env, shared);
  const retry = await deliverMonthlyAnalyticsReport({ ...options, source: "vercel_fallback" }, env, shared);
  assert.equal(retry.status, "already_sent");
  assert.deepEqual(calls, [
    ["claim", "2026-12-01", "monthly", false], ["report", "1–31 декабря"], ["send", "monthly"],
    ["sent", "2026-12-01", "monthly"], ["claim", "2026-12-01", "monthly", false],
  ]);
}

async function checkCommand() {
  const original = global.fetch;
  const previous = process.env;
  const sent = [];
  try {
    process.env = { ...previous, ...env, TELEGRAM_WEBHOOK_SECRET: "secret", TELEGRAM_CHAT_ID: "123", TELEGRAM_BOT_TOKEN: "test" };
    global.fetch = async (url, opts) => {
      const body = JSON.parse(opts.body);
      if (url.endsWith("/sendMessage")) sent.push(body);
      return { ok: true, json: async () => ({results: body.name?.endsWith(" runs") ? [[0,0,0,0,0]] : []}) };
    };
    for (const id of [999, 123]) {
      const response = { setHeader() {}, end() {} };
      await telegram({ method: "POST", headers: { "x-telegram-bot-api-secret-token": "secret" },
        body: { message: { text: "/month@bot", chat: { id } } } }, response);
      assert.equal(response.statusCode, 200);
    }
    assert.equal(sent.length, 1);
    assert.equal(sent[0].chat_id, "123");
    assert.match(sent[0].text, /Чистовик ·/);
    global.fetch = async () => { throw new Error("sensitive"); };
    await assert.rejects(createMonthlyMessageOrDiagnostic(env, range, true), /scheduled fallback/);
    assert.match(await createMonthlyMessageOrDiagnostic(env, range), /Не удалось собрать отчёт/);
  } finally {
    global.fetch = original;
    process.env = previous;
  }
}

async function main() {
  checkDates();
  const originalError = console.error;
  const messages = [];
  console.error = (...args) => messages.push(args.join(" "));
  try {
    await checkReports();
    await checkDelivery();
    await checkCommand();
  } finally {
    console.error = originalError;
  }
  assert(messages.every(msg => /^\[monthly-report\] failed to read (runs|audience|averages)$/.test(msg)));
  console.log("Monthly report tests passed.");
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
