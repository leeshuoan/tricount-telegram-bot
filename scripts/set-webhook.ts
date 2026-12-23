/**
 * Registers the Telegram webhook URL, slash-command menu, and optional Mini App Menu Button.
 *
 * Usage:
 *   TELEGRAM_BOT_TOKEN=... \
 *   WEBHOOK_URL=https://your-app.vercel.app/api/webhook \
 *   WEB_APP_URL=https://your-app.vercel.app \
 *   TELEGRAM_WEBHOOK_SECRET=... \
 *   npm run set-webhook
 */

const token = process.env.TELEGRAM_BOT_TOKEN;
const webhookUrl = process.env.WEBHOOK_URL;
const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
const webAppUrl =
  process.env.WEB_APP_URL?.trim().replace(/\/+$/, "") ||
  (webhookUrl ? webhookUrl.replace(/\/api\/webhook\/?$/, "") : "");

if (!token) {
  console.error("Missing TELEGRAM_BOT_TOKEN environment variable.");
  process.exit(1);
}
if (!webhookUrl) {
  console.error(
    "Missing WEBHOOK_URL environment variable (e.g. https://your-app.vercel.app/api/webhook)."
  );
  process.exit(1);
}

const base = `https://api.telegram.org/bot${token}`;

async function tg(method: string, payload: Record<string, unknown>) {
  const res = await fetch(`${base}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = (await res.json()) as { ok: boolean; description?: string; result?: unknown };
  if (!res.ok || !data.ok) {
    throw new Error(`${method} failed: ${data.description ?? res.statusText}`);
  }
  return data.result;
}

async function main() {
  console.log(`Setting webhook to ${webhookUrl}...`);
  await tg("setWebhook", {
    url: webhookUrl,
    allowed_updates: ["message", "callback_query"],
    ...(secret ? { secret_token: secret } : {}),
  });

  console.log("Setting Telegram slash-command menu...");
  await tg("setMyCommands", {
    commands: [
      { command: "app", description: "Open the embedded Tricount UI & itemized receipt splitter" },
      { command: "add", description: "Log an expense or receipt photo (defaults to you + split all)" },
      { command: "fx", description: "Instant price converter (e.g. /fx 380 or /fx 380 JPY)" },
      { command: "stats", description: "Trip spending stats, categories & top payers" },
      { command: "today", description: "Today's expenses & per-person spend" },
      { command: "reimburse", description: "Record a reimbursement between members" },
      { command: "balances", description: "View balances and settle-up transfers" },
      { command: "recent", description: "Show recent transactions and IDs" },
      { command: "delete", description: "Delete a transaction by ID" },
      { command: "settricount", description: "Link a Tricount invite URL to this chat" },
      { command: "setrate", description: "Set a custom FX rate (or 'auto' for live FX)" },
      { command: "setcurrency", description: "Set default input currency (e.g. CNY, JPY, EUR)" },
      { command: "iam", description: "Link your Telegram user to a Tricount member" },
      { command: "map", description: "Map @handles to Tricount members (one or all at once)" },
      { command: "help", description: "Show current settings and commands" },
    ],
  });

  if (webAppUrl && webAppUrl.startsWith("https://")) {
    console.log(`Setting persistent Menu Button to Mini App ${webAppUrl}...`);
    await tg("setChatMenuButton", {
      menu_button: {
        type: "web_app",
        text: "Tricount",
        web_app: { url: webAppUrl },
      },
    });
  }

  const info = await tg("getWebhookInfo", {});
  console.log("Done! Webhook info:", JSON.stringify(info, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
