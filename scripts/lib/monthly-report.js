const {
  DEFAULT_POSTHOG_DASHBOARD_URL, ERROR_CATEGORY_LABELS, escapeHtml, getRussianPlural,
} = require("./analytics-report");
const { fetchMonthlySummary, getMonthlyRange } = require("./monthly-analytics");

const number = n => n.toLocaleString("ru-RU", { maximumFractionDigits: 1 });
const people = n => `${n} ${getRussianPlural(n, "человек", "человека", "человек")}`;
const percent = (part, total) => Math.round(100 * part / total) + "%";
const missing = section => `Не удалось получить данные для раздела „${section}“`;
const mean = (avg, key) => avg ? ` (в среднем ${key === "errors" || avg[key] < 1 ? number(avg[key]) : Math.round(avg[key])})` : "";
const verb = (n, one, many) => getRussianPlural(n, one, many, many);

function comparison(current, average, subject) {
  if (!average) return "";
  const change = (current - average) / average;
  if (Math.abs(change) < 0.1) return `${subject} примерно столько же, сколько обычно.`;
  return `${subject} на ${percent(Math.abs(change), 1)} ${change > 0 ? "больше" : "меньше"} среднего.`;
}

function audienceBlock(range, active, a, avg) {
  const month = range.title.split(" ")[0].toLowerCase();
  const lines = ["<b>👥 Пользователи</b>",
    `За ${month} типографом ${verb(active, "воспользовался", "воспользовались")} <b>${people(active)}</b>${mean(avg, "active")}`];
  if (!a) return [...lines, missing("Пользователи")];
  const old = active - a.added;
  if (a.added) {
    lines.push(`— ${a.added} впервые ${verb(a.added, "попробовал", "попробовали")} типограф`);
    if (old) lines.push(`— ${old} ${verb(old, "пользовался", "пользовались")} им и раньше`);
  } else {
    lines.push("Новых пользователей за этот период не было");
  }
  const growth = a.before && a.added ? ` (+${percent(a.added, a.before)})` : "";
  lines.push("", `Всего за время существования плагина — <b>${people(a.before + a.added)}</b>`,
    `На начало ${range.monthName} было ${people(a.before)}.`,
    `Прирост за ${month} — <b>${a.added ? "+" : ""}${a.added}${growth}</b>`);
  const insights = [comparison(active, avg?.active, "Пользователей за месяц")];
  if (a.added && avg?.newUsers) {
    const ratio = a.added / avg.newUsers;
    if (ratio >= 2) {
      const almost = Math.ceil(ratio) - ratio > 0 && Math.ceil(ratio) - ratio <= 0.25;
      const times = almost ? Math.ceil(ratio) : Math.round(ratio * 10) / 10;
      const unit = Number.isInteger(times) ? getRussianPlural(times, "раз", "раза", "раз") : "раза";
      insights.push(`Новых пользователей ${almost ? "почти " : ""}в ${number(times)} ${unit} больше обычного.`);
    } else {
      insights.push(comparison(a.added, avg.newUsers, "Новых пользователей"));
    }
  }
  if (insights.some(Boolean)) lines.push("", "📍 " + insights.filter(Boolean).join(" "));
  return lines;
}

function returnBlock(a, avg) {
  if (a.repeat === null || a.single === null) return [missing("Возвращаемость")];
  const same = a.active - a.single - a.repeat;
  const lines = ["<b>💚 Возвращаемость</b>",
    `Из ${a.active} ${verb(a.active, "пользователя", "пользователей")} за месяц`];
  if (a.single) lines.push(`— ${a.single} ${verb(a.single, "запускал", "запускали")} типограф только один раз`);
  if (same) lines.push(`— ${same} ${verb(same, "запускал", "запускали")} несколько раз в один день`);
  if (a.repeat) {
    lines.push(`— ${a.repeat} ${verb(a.repeat, "возвращался", "возвращались")} к типографу в разные дни`,
      "", `📍 К типографу вернулись ${percent(a.repeat, a.active)} пользователей.`);
  } else {
    lines.push("В другой день пока никто не вернулся");
  }
  if (avg) {
    const n = Math.round(avg.repeat);
    lines.push(avg.repeat && !n ? `В среднем возвращается ${number(avg.repeat)} человека.`
      : `В среднем ${verb(n, "возвращается", "возвращаются")} ${people(n)}.`);
  }
  return lines;
}

function firstUseBlock(a) {
  const lines = ["<b>🌱 Как прошли первые знакомства с типографом</b>",
    `Из ${a.added} ${verb(a.added, "нового пользователя", "новых пользователей")}`];
  const known = [a.edited, a.clean, a.failedOnly].every(Number.isInteger)
    && a.edited + a.clean + a.failedOnly === a.added;
  if (a.edited) lines.push(`— ${a.edited} ${verb(a.edited, "получил", "получили")} исправления в тексте`);
  if (a.clean) lines.push(`— ${a.clean} успешно ${verb(a.clean, "обработал", "обработали")} текст, но он остался без изменений`);
  if (a.failedOnly) lines.push(`— ${a.failedOnly} ${verb(a.failedOnly, "столкнулся с ошибкой и не смог", "столкнулись с ошибками и не смогли")} успешно обработать текст`);
  if (!known || a.newRepeat === null) lines.push(missing("Как прошли первые знакомства с типографом"));
  if (known) {
    lines.push("", `<b>${percent(a.edited + a.clean, a.added)}</b> новых пользователей смогли успешно обработать текст.`,
      `<b>${percent(a.edited, a.added)}</b> получили исправления.`);
  }
  if (a.newRepeat !== null) lines.push(a.newRepeat
    ? `<b>${percent(a.newRepeat, a.added)}</b> уже вернулись к типографу в другой день.`
    : "В другой день пока никто не вернулся");
  return lines;
}

function spikeBlock(range, a) {
  const daily = a.added / range.days;
  const lines = ["<b>🔥 Всплески новых пользователей</b>",
    `В среднем за день приходит ${number(daily)} ${Number.isInteger(daily) ? getRussianPlural(daily, "новый пользователь", "новых пользователя", "новых пользователей") : "нового пользователя"}.`];
  for (const g of a.spikes) {
    lines.push("", `<b>${g.day} ${range.monthName} — +${people(g.total)}</b>`);
    if (g.edited) lines.push(`— ${g.edited} ${verb(g.edited, "получил", "получили")} исправления в тексте`);
    if (g.repeat) lines.push(`— ${g.repeat} ${verb(g.repeat, "вернулся", "вернулись")} в другой день`);
    if (g.repeat === 0) lines.push("В другой день пока никто не вернулся");
  }
  const count = a.spikes.reduce((n, g) => n + g.total, 0);
  lines.push("", `📍 На ${a.spikes.length === 1 ? "этот день" : "эти дни"} пришлось ${percent(count, a.added)} всех новых пользователей ${range.monthName}.`);
  return lines;
}

function runsBlock(total, r, avg) {
  const lines = ["<b>⚡ Запуски типографа</b>", `Всего — <b>${total}</b>${mean(avg, "runs")}`];
  if (!r) return [...lines, missing("Запуски типографа")];
  if (r.missing !== total) {
    if (r.success !== null) lines.push(`— ${r.success} ${verb(r.success, "успешный", "успешных")}${mean(avg, "success")}`);
    if (r.errors !== null) lines.push(`— ${r.errors} с ошибкой${mean(avg, "errors")}`);
    if (r.missing === null) lines.push(missing("Запуски типографа"));
  }
  if (r.missing) lines.push(`У ${r.missing} ${verb(r.missing, "запуска", "запусков")} результат неизвестен`);
  if (avg?.runs) lines.push("", "📍 " + (Math.abs(total / avg.runs - 1) < 0.1
    ? "Количество запусков примерно такое же, как обычно." : comparison(total, avg.runs, "Запусков")));
  return lines;
}

function errorBlock(r, avg) {
  if (r.errors === null || r.missing === r.runs) return [missing("Ошибки")];
  const lines = ["<b>🐞 Ошибки</b>"];
  if (!r.errors) return r.missing === 0 ? [...lines, "Ошибок не было"] : [];
  if (r.affected !== null) lines.push(`С ошибками ${verb(r.affected, "столкнулся", "столкнулись")} ${people(r.affected)}.`);
  const descriptions = { font_unavailable: "был недоступен шрифт", write_text_failed: "не удалось записать текст" };
  for (const {key, count} of r.causes) {
    const times = `${count} ${getRussianPlural(count, "раз", "раза", "раз")}`;
    lines.push(descriptions[key] ? `— ${times} ${descriptions[key]}` : `— ${ERROR_CATEGORY_LABELS[key]} — ${times}`);
  }
  if (r.affected === null || r.causes.reduce((n, item) => n + item.count, 0) !== r.errors) {
    lines.push(missing("Ошибки"));
  }
  const rate = number(100 * r.errors / r.runs);
  const base = avg?.errorRate == null ? null : number(100 * avg.errorRate);
  if (base !== null && base !== rate) {
    lines.push("", `📍 Доля запусков с ошибкой ${r.errors / r.runs > avg.errorRate ? "выросла" : "снизилась"} с ${base} до ${rate}%.`);
  } else {
    lines.push(`Доля запусков с ошибкой — ${rate}%.`);
  }
  return lines;
}

function modeBlock(r) {
  if (!r?.modes) return [missing("Самый популярный режим")];
  const [top, next] = r.modes;
  const lines = top.count === next.count ? ["<b>🏆 Режимы</b>"] : [
    "<b>🏆 Самый популярный режим</b>",
    `<b>${top.label} — ${percent(top.count, r.runs)} всех запусков</b>`,
    `Его ${verb(top.users, "выбрал", "выбрали")} ${top.users} из ${r.active} человек.`, "",
  ];
  for (const m of r.modes) lines.push(`— ${m.label} — ${m.count} ${getRussianPlural(m.count, "раз", "раза", "раз")}`);
  return lines;
}

function conclusions(a, r, avg) {
  const lines = [];
  if (a && avg?.active && a.active >= avg.active * 1.1) lines.push("Аудитория заметно выросла.");
  if (a && avg?.active && a.active <= avg.active * 0.9) {
    lines.push(comparison(a.active, avg.active, "Пользователей за месяц"));
  }
  if (a && avg?.runs && avg.repeat && a.repeat !== null &&
      Math.abs(r.runs / avg.runs - 1) < 0.1 && Math.abs(a.repeat / avg.repeat - 1) < 0.1) {
    lines.push("Количество запусков и число людей, которые регулярно возвращаются к типографу, пока остались на привычном уровне.");
  }
  if (avg?.runs && Math.abs(r.runs / avg.runs - 1) >= 0.1) {
    lines.push(comparison(r.runs, avg.runs, "Запусков"));
  }
  if (r.errors > 0 && avg?.errorRate != null && r.errors / r.runs > avg.errorRate * 1.1 && r.errors > avg.errors) {
    lines.push("Стоит обратить внимание на рост числа ошибок.");
  }
  return lines.length ? ["<b>📊 Итоги месяца</b>", ...lines] : [];
}

function formatMonthlyReport(range, {runs: r, audience: a, averages: avg, comparisonFailed}, env = process.env) {
  const link = escapeHtml(env.POSTHOG_DASHBOARD_URL || DEFAULT_POSTHOG_DASHBOARD_URL);
  const sections = [[`<b>✦ Чистовик · ${range.title}</b>`, range.label]];
  const total = r?.runs ?? a?.runs;
  if (total == null) {
    sections.push([`🛑 Не удалось собрать отчёт за ${range.label}`]);
  } else if (total === 0) {
    sections.push([range.full ? "Плагин никто не запускал" : "В этом месяце типограф пока никто не запускал"]);
    if (a) sections.push([`Всего за время существования плагина — <b>${people(a.before)}</b>`,
      "Новых пользователей за этот период не было"]);
    else if (avg) sections.push([missing("Пользователи")]);
  } else {
    sections.push(audienceBlock(range, r?.active ?? a.active, a, avg));
    if (a) {
      sections.push(returnBlock(a, avg));
      if (a.added) sections.push(firstUseBlock(a));
      if (a.spikes.length) sections.push(spikeBlock(range, a));
    }
    sections.push(runsBlock(total, r, avg));
    if (r) sections.push(errorBlock(r, avg), modeBlock(r), conclusions(a, r, avg));
    else sections.push([missing("Ошибки"), missing("Самый популярный режим")]);
    sections.push([avg ? "<i>Средние значения рассчитаны за аналогичные периоды трёх предыдущих месяцев.</i>"
      : comparisonFailed ? missing("Сравнение со средним") : "Пока недостаточно данных для сравнения"]);
  }
  sections.push([`<a href="${link}">Полная статистика с графиками</a>`]);
  return sections.filter(s => s.length).map(s => s.join("\n")).join("\n\n");
}

async function createMonthlyMessageOrDiagnostic(env = process.env, range = getMonthlyRange(), retryOnOutage = false) {
  const summary = await fetchMonthlySummary(range, env);
  if (retryOnOutage && !summary.runs && !summary.audience) {
    throw new Error("Monthly report unavailable. The scheduled fallback can retry.");
  }
  return formatMonthlyReport(range, summary, env);
}

module.exports = { createMonthlyMessageOrDiagnostic, formatMonthlyReport };
