import { waitUntil } from "@vercel/functions";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import { getAllowedChatIdsFromEnv, TricountBot } from "../src/bot.js";
import { GeminiTransactionParser } from "../src/gemini.js";
import { getStore } from "../src/store.js";
import { TelegramClient, type TelegramUpdate } from "../src/telegram.js";
import { TricountClient } from "../src/tricount.js";

function createBot(): TricountBot {
  const store = getStore();
  const telegram = new TelegramClient((process.env.TELEGRAM_BOT_TOKEN || "").trim());
  const tricount = new TricountClient(store);
  const parser = new GeminiTransactionParser(
    process.env.GEMINI_API_KEY?.trim(),
    (process.env.GEMINI_MODEL || "gemini-3.5-flash-lite").trim()
  );
  return new TricountBot({
    telegram,
    tricount,
    parser,
    store,
    allowedChatIds: getAllowedChatIdsFromEnv(),
    scheduleBackground: (task) => waitUntil(task),
  });
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method === "GET") {
    res.status(200).json({
      ok: true,
      service: "tricount-telegram-bot",
      persistentStore: getStore().isPersistent,
    });
    return;
  }

  if (req.method !== "POST") {
    res.status(405).json({ ok: false, error: "Method not allowed" });
    return;
  }

  const expectedSecret = process.env.TELEGRAM_WEBHOOK_SECRET?.trim();
  if (expectedSecret) {
    const incomingSecret = String(req.headers["x-telegram-bot-api-secret-token"] ?? "").trim();
    if (incomingSecret !== expectedSecret) {
      res.status(401).json({ ok: false, error: "Invalid webhook secret" });
      return;
    }
  }

  const update = req.body as TelegramUpdate | undefined;
  if (!update || typeof update !== "object" || typeof update.update_id !== "number") {
    res.status(400).json({ ok: false, error: "Invalid Telegram update payload" });
    return;
  }

  try {
    const bot = createBot();
    await bot.handleUpdate(update);
  } catch (err) {
    // Log error but still return 200 OK so Telegram does not repeatedly retry broken updates
    console.error("Webhook error:", err);
  }

  res.status(200).json({ ok: true });
}
