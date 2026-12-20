const {
  createAnalyticsMessageOrDiagnostic,
  getMoscowReportRange,
  sendTelegramMessage,
} = require("./analytics-report");
const {
  claimDailyReportDelivery,
  markDailyReportFailed,
  markDailyReportSent,
  markDailyReportUncertain,
} = require("./daily-report-delivery-store");

const { getMonthlyRange } = require("./monthly-analytics");
const { createMonthlyMessageOrDiagnostic } = require("./monthly-report");

const MOSCOW_TIME_ZONE = "Europe/Moscow";

function formatMoscowIsoDate(date) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    day: "2-digit",
    month: "2-digit",
    timeZone: MOSCOW_TIME_ZONE,
    year: "numeric",
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));

  return `${values.year}-${values.month}-${values.day}`;
}

function getDailyReportDate(referenceDate = new Date()) {
  const dateRange = getMoscowReportRange("yesterday", referenceDate);
  return formatMoscowIsoDate(dateRange.start);
}

function deliverDailyAnalyticsReport(options = {}, env = process.env, dependencies = {}) {
  const create = dependencies.createAnalyticsMessageOrDiagnostic || createAnalyticsMessageOrDiagnostic;
  return deliverReport("daily", getDailyReportDate(options.referenceDate),
    () => create("yesterday", env), options, env, dependencies);
}

function deliverMonthlyAnalyticsReport(options = {}, env = process.env, dependencies = {}) {
  const range = getMonthlyRange(options.referenceDate, true);
  const create = dependencies.createMonthlyMessageOrDiagnostic || createMonthlyMessageOrDiagnostic;
  return deliverReport("monthly", range.key, () => create(env, range, options.source === "github_primary"),
    options, env, dependencies);
}

async function deliverReport(period, reportDate, create, options, env, dependencies) {
  const source = options.source || "unknown";
  const claim = await (dependencies.claimDailyReportDelivery || claimDailyReportDelivery)(
    reportDate,
    source,
    { force: options.force === true },
    env, period
  );

  if (!claim.acquired) {
    const result = {
      reportDate,
      source,
      status: claim.status === "sent"
        ? "already_sent"
        : claim.status === "uncertain"
          ? "needs_manual_check"
          : "already_running",
    };
    console.log(`[${period}-report] ${result.status} date=${reportDate} source=${source}`);
    return result;
  }

  let telegramAccepted = false;

  try {
    const message = await create();
    await (dependencies.sendTelegramMessage || sendTelegramMessage)(message, env);
    telegramAccepted = true;
    await (dependencies.markDailyReportSent || markDailyReportSent)(
      reportDate,
      claim.claimToken,
      env, period
    );
    console.log(`[${period}-report] sent date=${reportDate} source=${source}`);

    return { message, reportDate, source, status: "sent" };
  } catch (error) {
    try {
      if (telegramAccepted || error?.telegramDeliveryUnknown === true) {
        await (dependencies.markDailyReportUncertain || markDailyReportUncertain)(
          reportDate,
          claim.claimToken,
          error,
          env, period
        );
      } else {
        await (dependencies.markDailyReportFailed || markDailyReportFailed)(
          reportDate,
          claim.claimToken,
          error,
          env, period
        );
      }
    } catch (stateError) {
      console.error(`[${period}-report] failed to record delivery error`, stateError);
    }

    throw error;
  }
}

module.exports = {
  deliverDailyAnalyticsReport,
  deliverMonthlyAnalyticsReport,
  formatMoscowIsoDate,
  getDailyReportDate,
};
