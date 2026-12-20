const {
  assertRequiredEnv,
  getMoscowDateParts,
} = require("../scripts/lib/analytics-report");
const { deliverDailyAnalyticsReport, deliverMonthlyAnalyticsReport } = require("../scripts/lib/daily-report-delivery");
const { getNumberDiagnosticsDatabaseUrl, shouldDeleteNumberDiagnostics } = require("../scripts/lib/number-diagnostics-config");
const { deleteNumberDiagnosticCases } = require("../scripts/lib/number-diagnostics-store");

function sendJson(response, statusCode, payload) {
  response.statusCode = statusCode;
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.end(JSON.stringify(payload));
}

function isAuthorizedCron(request, env = process.env) {
  const authHeader = request.headers.authorization;

  return typeof env.CRON_SECRET === "string" && authHeader === `Bearer ${env.CRON_SECRET}`;
}

module.exports = async function handler(request, response) {
  try {
    if (request.method !== "GET") {
      sendJson(response, 405, { ok: false, error: "method_not_allowed" });
      return;
    }

    assertRequiredEnv(process.env, ["CRON_SECRET"]);

    if (!isAuthorizedCron(request)) {
      sendJson(response, 401, { ok: false, error: "unauthorized" });
      return;
    }

    assertRequiredEnv(process.env, [
      "POSTHOG_PERSONAL_API_KEY",
      "TELEGRAM_BOT_TOKEN",
      "TELEGRAM_CHAT_ID",
    ]);

    const options = { source: "vercel_fallback", referenceDate: new Date() };
    const reports = [deliverDailyAnalyticsReport(options)];
    if (getMoscowDateParts(options.referenceDate).day === 1) {
      reports.push(deliverMonthlyAnalyticsReport(options));
    }
    const results = await Promise.allSettled(reports);
    const failure = results.find(item => item.status === "rejected");
    if (failure) throw failure.reason;
    const delivery = results[0].value;

    if (shouldDeleteNumberDiagnostics() && getNumberDiagnosticsDatabaseUrl(process.env)) {
      await deleteNumberDiagnosticCases(process.env);
    }

    sendJson(response, 200, {
      delivery: delivery.status,
      monthlyDelivery: results[1]?.value.status,
      ok: true,
      period: "yesterday",
      reportDate: delivery.reportDate,
    });
  } catch (error) {
    console.error(error);
    sendJson(response, 500, { ok: false, error: "daily_report_failed" });
  }
};
