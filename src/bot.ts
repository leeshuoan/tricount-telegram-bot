import { randomBytes } from "node:crypto";
import {
  fetchLiveRate,
  parseFxArgs,
  parseSetRateArgs,
  rateKey,
  resolveExchangeRate,
  roundRate,
} from "./fx.js";
import type { TransactionParser } from "./gemini.js";
import {
  computeTripStats,
  formatTodayStatsHtml,
  formatTripStatsHtml,
} from "./stats.js";
import type { Store } from "./store.js";
import {
  escapeHtml,
  type InlineKeyboardMarkup,
  type TelegramApi,
  type TelegramCallbackQuery,
  type TelegramMessage,
  type TelegramUpdate,
  type TelegramUser,
} from "./telegram.js";
import {
  computeBalances,
  computeSettlements,
  decimalsForCurrency,
  formatMoney,
  matchMember,
  parseTricountKey,
  splitAmountExact,
  type TricountClient,
} from "./tricount.js";
import type { ChatConfig, ExpenseDraft, TricountGroup } from "./types.js";
import { encodeChatStartParam, parseStartParam } from "./webapp-auth.js";
import { isUserAuthorizedInChat, normalizeTelegramIdentifier } from "./whitelist.js";

export interface BotDependencies {
  telegram: TelegramApi;
  tricount: TricountClient;
  parser: TransactionParser;
  store: Store;
  allowedChatIds?: Set<number>;
  /** Registers post-response background tasks (e.g. Vercel waitUntil) */
  scheduleBackground?: (task: Promise<unknown>) => void;
  /** Delay before auto-deleting completed /add messages in groups (default: 20_000 ms) */
  groupAutoDeleteDelayMs?: number;
}

export function getWebAppBaseUrl(): string | null {
  const explicit = process.env.WEB_APP_URL?.trim();
  if (explicit && explicit.startsWith("https://")) {
    return explicit.replace(/\/+$/, "");
  }
  const prodHost = process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim();
  if (prodHost) return `https://${prodHost.replace(/^https?:\/\//, "").replace(/\/+$/, "")}`;
  const vercelHost = process.env.VERCEL_URL?.trim();
  if (vercelHost) return `https://${vercelHost.replace(/^https?:\/\//, "").replace(/\/+$/, "")}`;
  return null;
}

export function buildMiniAppMarkup(params: {
  chatId: number;
  isGroup: boolean;
  botUsername?: string;
  targetChatId?: number;
}): InlineKeyboardMarkup | undefined {
  const baseUrl = getWebAppBaseUrl();
  if (!baseUrl) return undefined;

  const targetId = params.targetChatId ?? params.chatId;
  if (!params.isGroup) {
    return {
      inline_keyboard: [
        [
          {
            text: "📊 Open Tricount UI",
            web_app: { url: `${baseUrl}/?chatId=${encodeURIComponent(String(targetId))}` },
          },
        ],
      ],
    };
  }

  // Telegram only supports `web_app` inline buttons in private chats; in groups use Direct Link Mini App
  if (!params.botUsername) return undefined;
  const shortName = process.env.TELEGRAM_MINI_APP_SHORT_NAME?.trim();
  const startParam = encodeChatStartParam(targetId);
  const url = shortName
    ? `https://t.me/${params.botUsername}/${shortName}?startapp=${startParam}`
    : `https://t.me/${params.botUsername}?start=${startParam}`;

  return {
    inline_keyboard: [[{ text: "📊 Open Tricount UI", url }]],
  };
}

function parseIdSet(envVal?: string): Set<number> | undefined {
  if (!envVal || !envVal.trim()) return undefined;
  const ids = envVal
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n));
  return ids.length > 0 ? new Set(ids) : undefined;
}

export function getAllowedChatIdsFromEnv(): Set<number> | undefined {
  return parseIdSet(process.env.ALLOWED_CHAT_IDS);
}

function todaySingaporeYmd(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Singapore",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function parseCommand(text: string): { command: string; args: string } | null {
  const match = text.trim().match(/^\/([a-zA-Z0-9_]+)(?:@([a-zA-Z0-9_]+))?(?:\s+([\s\S]*))?$/);
  if (!match) return null;
  return {
    command: match[1].toLowerCase(),
    args: (match[3] ?? "").trim(),
  };
}

function confirmKeyboard(draftId: string): InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [
        { text: "✅ Confirm", callback_data: `ok:${draftId}` },
        { text: "❌ Cancel", callback_data: `no:${draftId}` },
      ],
    ],
  };
}

/**
 * Resolves the sender's Tricount member name:
 * 1. Explicit numeric ID mapping (from `/iam` or `/map`).
 * 2. Explicit `@username` mapping (from `/map @handle Name`).
 * 3. Best-effort unambiguous match against Telegram full name, first name, or username.
 */
export function resolveSenderMember(
  from: TelegramUser | undefined,
  config: ChatConfig,
  members: string[]
): string | undefined {
  if (!from) return undefined;
  const byId = config.memberMap[String(from.id)];
  if (byId && members.includes(byId)) return byId;

  if (from.username) {
    const handleKey = `@${from.username.trim().replace(/^@/, "").toLowerCase()}`;
    const byHandle = config.memberMap[handleKey];
    if (byHandle && members.includes(byHandle)) return byHandle;
  }

  const candidates = [
    [from.first_name, from.last_name].filter(Boolean).join(" "),
    from.first_name,
    from.username,
  ].filter((c): c is string => Boolean(c && c.trim()));

  for (const candidate of candidates) {
    try {
      return matchMember(candidate, members);
    } catch {
      // Try next candidate
    }
  }
  return undefined;
}

const COMPLEX_EXPENSE_KEYWORDS =
  /\b(paid|pay|by|split|except|excluding|without|only|between|just|reimburse|reimbursement|repaid|sent|back|owe|owes|ratio|ratios|share|shares|yesterday|today)\b/i;

function normalizeCurrencyToken(token?: string): string | null {
  if (!token) return null;
  const t = token.trim().toUpperCase();
  if (t === "¥" || t === "￥" || t === "RMB" || t === "CNY" || t === "元" || t === "块") return "CNY";
  if (t === "S$" || t === "SGD") return "SGD";
  if (t === "US$" || t === "USD") return "USD";
  if (t === "HK$" || t === "HKD") return "HKD";
  if (t === "€" || t === "EUR") return "EUR";
  if (t === "£" || t === "GBP") return "GBP";
  if (/^[A-Z]{3}$/.test(t)) return t;
  return null;
}

/**
 * Fast-path parser for simple `/add <transaction_name> <amount> [currency]` commands
 * (e.g. `/add hotpot 240`, `/add snow town taxi 180.50`, `/add changi grab 45 SGD`).
 * Assumes the sender paid and splits equally across all members without calling Gemini.
 * Returns null for anything complex so the caller falls back to the AI model.
 */
export function tryParseSimpleAdd(
  text: string,
  members: string[],
  senderMember: string | undefined,
  defaultInputCurrency: string
): { description: string; amount: number; currency: string; paidBy: string } | null {
  if (!senderMember) return null;
  const trimmed = text.trim();
  if (!trimmed) return null;

  // Fall back to AI if the message contains split/payer/multi-entry syntax or member names
  if (COMPLEX_EXPENSE_KEYWORDS.test(trimmed) || /[,:=/]/.test(trimmed)) {
    return null;
  }
  const lower = trimmed.toLowerCase();
  for (const m of members) {
    const escaped = m.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`\\b${escaped}\\b`, "i").test(lower)) {
      return null;
    }
  }

  // Match `<transaction_name> [symbol]<amount> [currency]`
  const match = trimmed.match(
    /^(.+?)\s+(¥|￥|S\$|US\$|HK\$|€|£)?(\d+(?:\.\d{1,2})?)(?:\s*(CNY|RMB|SGD|USD|HKD|JPY|EUR|GBP|MYR|THB|TWD|KRW|AUD|NZD|CAD|CHF|元|块))?$/i
  );
  if (!match) return null;

  const description = match[1].trim();
  const sym = match[2];
  const amount = Number(match[3]);
  const suffixCur = match[4];

  // If the description itself still has standalone numbers (e.g. "240 CNY 44.80 SGD"), let AI handle it
  if (!description || /\b\d+(?:\.\d+)?\b/.test(description)) return null;
  if (!Number.isFinite(amount) || amount <= 0) return null;

  const currency =
    normalizeCurrencyToken(suffixCur) ||
    normalizeCurrencyToken(sym) ||
    defaultInputCurrency.toUpperCase();

  return {
    description,
    amount,
    currency,
    paidBy: senderMember,
  };
}

function formatPreviewHtml(draft: ExpenseDraft): string {
  if (draft.kind === "delete") {
    return [
      `<b>Delete entry from ${escapeHtml(draft.tricountTitle)}?</b>`,
      `• Entry ID: <code>${draft.deleteEntryId}</code>`,
      `• Description: ${escapeHtml(draft.description)}`,
      `• Amount: <b>${escapeHtml(draft.inputCurrency || draft.tricountCurrency)} ${formatMoney(draft.inputAmount ?? 0, draft.inputCurrency || draft.tricountCurrency)}</b>`,
      `• Paid by: ${escapeHtml(draft.paidBy || "Unknown")}`,
      `• Date: ${escapeHtml(draft.date)}`,
    ].join("\n");
  }

  const inCur = draft.inputCurrency || draft.tricountCurrency;
  const baseCur = draft.tricountCurrency;
  const isForeign = inCur !== baseCur;

  const rateLabel =
    draft.rateSource === "custom"
      ? "custom rate"
      : draft.rateSource === "explicit"
        ? "exact amount"
        : "live FX";

  const amountLine = isForeign
    ? `<b>${escapeHtml(inCur)} ${formatMoney(draft.inputAmount!, inCur)}</b> ≈ <b>${escapeHtml(baseCur)} ${formatMoney(draft.baseAmount!, baseCur)}</b> (1 ${escapeHtml(inCur)} = ${draft.exchangeRate} ${escapeHtml(baseCur)}, ${rateLabel})`
    : `<b>${escapeHtml(baseCur)} ${formatMoney(draft.baseAmount!, baseCur)}</b>`;

  if (draft.kind === "reimbursement") {
    return [
      `<b>Preview Reimbursement — ${escapeHtml(draft.tricountTitle)}</b>`,
      `• From: <b>${escapeHtml(draft.paidBy!)}</b> → To: <b>${escapeHtml(draft.reimbursementTo!)}</b>`,
      `• Amount: ${amountLine}`,
      `• Note: ${escapeHtml(draft.description)}`,
      `• Date: ${escapeHtml(draft.date)}`,
    ].join("\n");
  }

  const splitLines = Object.entries(draft.sharesBase ?? {}).map(([member, baseVal]) => {
    if (isForeign && draft.sharesInput?.[member] !== undefined) {
      return `  • ${escapeHtml(member)}: ${escapeHtml(inCur)} ${formatMoney(draft.sharesInput[member], inCur)} (${escapeHtml(baseCur)} ${formatMoney(baseVal, baseCur)})`;
    }
    return `  • ${escapeHtml(member)}: ${escapeHtml(baseCur)} ${formatMoney(baseVal, baseCur)}`;
  });

  return [
    `<b>Preview Expense — ${escapeHtml(draft.tricountTitle)}</b>`,
    `• Item: <b>${escapeHtml(draft.description)}</b>${draft.category ? ` (${escapeHtml(draft.category)})` : ""}`,
    `• Amount: ${amountLine}`,
    `• Paid by: <b>${escapeHtml(draft.paidBy!)}</b>`,
    `• Date: ${escapeHtml(draft.date)}`,
    `• Split:\n${splitLines.join("\n")}`,
  ].join("\n");
}

export class TricountBot {
  constructor(private readonly deps: BotDependencies) {}

  private isChatAllowed(chatId: number): boolean {
    if (this.deps.allowedChatIds && !this.deps.allowedChatIds.has(chatId)) {
      return false;
    }
    return true;
  }

  async handleUpdate(update: TelegramUpdate): Promise<void> {
    if (update.callback_query) {
      await this.handleCallbackQuery(update.callback_query);
      return;
    }
    if (update.message) {
      await this.handleMessage(update.message);
    }
  }

  private async handleMessage(msg: TelegramMessage): Promise<void> {
    const chatId = msg.chat.id;
    const from = msg.from;
    if (!from || !this.isChatAllowed(chatId)) return;

    const rawText = (msg.text ?? msg.caption ?? "").trim();
    const hasPhoto = Boolean(msg.photo && msg.photo.length > 0);
    if (!rawText && !hasPhoto) return;

    const isGroup = msg.chat.type === "group" || msg.chat.type === "supergroup";
    const cmd = rawText ? parseCommand(rawText) : null;

    // Determine whether this group message is actually addressed to our bot before sending any reply
    let groupMentionedOrReplied = false;
    let cleanedGroupText = rawText;
    if (isGroup && !cmd) {
      const me = await this.deps.telegram.getMe();
      const mention = me.username ? `@${me.username.toLowerCase()}` : null;
      const isMentioned = Boolean(mention && rawText.toLowerCase().includes(mention));
      const isReplyToBot = msg.reply_to_message?.from?.id === me.id;
      if (!isMentioned && !isReplyToBot) {
        return;
      }
      groupMentionedOrReplied = true;
      cleanedGroupText = mention
        ? rawText.replace(new RegExp(`@${me.username}`, "ig"), "").trim()
        : rawText;
    }

    // Allow users directly in TELEGRAM_ALLOWED_HANDLES, plus anyone in a group chat with an allowed user
    const auth = await isUserAuthorizedInChat({
      user: { id: from.id, username: from.username },
      chatId,
      isGroup,
      telegram: this.deps.telegram,
      store: this.deps.store,
    });
    if (!auth.allowed) {
      const who = from.username ? `@${escapeHtml(from.username)}` : `ID ${from.id}`;
      const reason = auth.envEmpty
        ? `Set <code>TELEGRAM_ALLOWED_HANDLES</code> in Vercel environment variables to allow users.`
        : isGroup
          ? `This group does not have a verified user from <code>TELEGRAM_ALLOWED_HANDLES</code>. Have an allowed user send any command (e.g. /help) in this group or DM the bot once first.`
          : `Your Telegram handle (${who}) is not in <code>TELEGRAM_ALLOWED_HANDLES</code>.`;
      await this.deps.telegram.sendMessage(
        chatId,
        `🔒 <b>Access Restricted</b>\nThis bot is invite-only. ${reason}`,
        { replyToMessageId: msg.message_id }
      );
      return;
    }

    if (cmd) {
      await this.handleCommand(msg, cmd.command, cmd.args);
      return;
    }

    if (isGroup && groupMentionedOrReplied) {
      await this.handleTransactionRequest(msg, cleanedGroupText, true);
      return;
    }

    // Private DM: treat any message or photo as an expense/reimbursement request
    await this.handleTransactionRequest(msg, rawText, true);
  }

  private async handleCommand(
    msg: TelegramMessage,
    command: string,
    args: string
  ): Promise<void> {
    const chatId = msg.chat.id;
    try {
      switch (command) {
        case "start": {
          // Support deep-link handoff from group chats: `/start chat_n12345` -> immediate web_app button
          const startTarget = parseStartParam(args);
          if (startTarget.chatId !== undefined && msg.chat.type === "private") {
            await this.cmdApp(msg, startTarget.chatId);
          } else {
            await this.cmdHelp(msg);
          }
          break;
        }
        case "help":
          await this.cmdHelp(msg);
          break;
        case "app":
        case "ui":
        case "open":
          await this.cmdApp(msg);
          break;
        case "settricount":
          await this.cmdSetTricount(msg, args);
          break;
        case "setrate":
          await this.cmdSetRate(msg, args);
          break;
        case "setcurrency":
          await this.cmdSetCurrency(msg, args);
          break;
        case "iam":
          await this.cmdIAm(msg, args);
          break;
        case "map":
          await this.cmdMap(msg, args);
          break;
        case "balances":
        case "summary":
          await this.cmdBalances(msg);
          break;
        case "stats":
        case "tripstats":
          await this.cmdStats(msg);
          break;
        case "today":
          await this.cmdToday(msg);
          break;
        case "fx":
        case "convert":
          await this.cmdFx(msg, args);
          break;
        case "recent":
        case "list":
          await this.cmdRecent(msg, args);
          break;
        case "delete":
          await this.cmdDelete(msg, args);
          break;
        case "add":
        case "log":
        case "reimburse":
          await this.handleTransactionRequest(
            msg,
            command === "reimburse" ? `Reimbursement: ${args}` : args,
            command !== "reimburse"
          );
          break;
        default:
          if (msg.chat.type === "private") {
            await this.deps.telegram.sendMessage(
              chatId,
              `Unknown command <code>/${escapeHtml(command)}</code>. Send /help to see available commands.`,
              { replyToMessageId: msg.message_id }
            );
          }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await this.deps.telegram.sendMessage(
        chatId,
        `⚠️ ${escapeHtml(message)}`,
        { replyToMessageId: msg.message_id }
      );
    }
  }

  private async miniAppMarkupFor(
    msg: TelegramMessage,
    targetChatId?: number
  ): Promise<InlineKeyboardMarkup | undefined> {
    const isGroup = msg.chat.type === "group" || msg.chat.type === "supergroup";
    let botUsername: string | undefined;
    if (isGroup && getWebAppBaseUrl()) {
      try {
        botUsername = (await this.deps.telegram.getMe()).username;
      } catch {
        // Best-effort lookup
      }
    }
    return buildMiniAppMarkup({
      chatId: msg.chat.id,
      isGroup,
      botUsername,
      targetChatId,
    });
  }

  private async cmdApp(msg: TelegramMessage, targetChatId?: number): Promise<void> {
    const markup = await this.miniAppMarkupFor(msg, targetChatId);
    if (!markup) {
      throw new Error(
        "Mini App URL is not configured yet. Set WEB_APP_URL (e.g. https://your-project.vercel.app) in Vercel environment variables."
      );
    }
    const cfg = await this.deps.store.getChatConfig(targetChatId ?? msg.chat.id);
    const label = cfg.tricountTitle
      ? `<b>${escapeHtml(cfg.tricountTitle)}</b>`
      : "your Tricount";
    await this.deps.telegram.sendMessage(
      msg.chat.id,
      `📊 Tap below to open ${label} inside Telegram:`,
      {
        replyToMessageId: msg.message_id,
        replyMarkup: markup,
      }
    );
  }

  private async requireLinkedGroup(
    chatId: number
  ): Promise<{ config: ChatConfig; group: TricountGroup }> {
    const config = await this.deps.store.getChatConfig(chatId);
    if (!config.tricountKey) {
      throw new Error(
        "No Tricount is linked to this chat yet. Link one with:\n/settricount https://tricount.com/tXXXX"
      );
    }
    const group = await this.deps.tricount.getTricount(config.tricountKey);
    if (group.title !== config.tricountTitle || group.currency !== config.tricountCurrency) {
      config.tricountTitle = group.title;
      config.tricountCurrency = group.currency;
      await this.deps.store.saveChatConfig(chatId, config);
    }
    return { config, group };
  }

  private async cmdHelp(msg: TelegramMessage): Promise<void> {
    const cfg = await this.deps.store.getChatConfig(msg.chat.id);
    const linked = cfg.tricountKey
      ? `<b>${escapeHtml(cfg.tricountTitle || cfg.tricountKey)}</b> (base: <code>${escapeHtml(cfg.tricountCurrency || "?")}</code>)`
      : `<i>Not linked yet</i>`;
    const rateEntries = Object.entries(cfg.customRates);
    const rateSummary =
      rateEntries.length > 0
        ? rateEntries.map(([k, v]) => `<code>${escapeHtml(k)} = ${v}</code>`).join(", ")
        : `Live FX (auto)`;
    const myName = msg.from
      ? cfg.memberMap[String(msg.from.id)] ||
        (msg.from.username ? cfg.memberMap[`@${msg.from.username.toLowerCase()}`] : undefined)
      : undefined;

    const lines = [
      `<b>Tricount Expense Bot</b>`,
      ``,
      `<b>Current chat settings:</b>`,
      `• Tricount: ${linked}`,
      `• Default input currency: <code>${escapeHtml(cfg.defaultInputCurrency)}</code>`,
      `• Exchange rate: ${rateSummary}`,
      `• You: ${myName ? `<b>${escapeHtml(myName)}</b>` : `<i>not set (run /iam Name or /map)</i>`}`,
      ``,
      `<b>Setup commands:</b>`,
      `• <code>/settricount &lt;link&gt;</code> — Link a Tricount to this chat`,
      `• <code>/iam &lt;name&gt;</code> — Link your Telegram account to your Tricount name`,
      `• <code>/map @user Name</code> — Map anyone (supports multiple lines/commas, or reply to a message with <code>/map Name</code>)`,
      `• <code>/setrate 0.185</code> or <code>/setrate 1 SGD = 5.40 CNY</code> — Set custom FX rate`,
      `• <code>/setrate auto</code> — Reset to live FX rates`,
      `• <code>/setcurrency CNY</code> — Change default input currency`,
      ``,
      `<b>Expense &amp; travel commands:</b>`,
      `• <code>/add hotpot 240</code> — Quick add (assumes you paid, splits equally among everyone, skips AI)`,
      `• <code>/add hotpot 240 except Joey</code> — Complex splits/payers automatically use AI`,
      `• Send a receipt photo with caption <code>/add</code> — defaults to you as payer, split equally among everyone`,
      `• <code>/app</code> — Open the embedded Tricount UI (includes itemized receipt splitter, % &amp; exact splits)`,
      `• <code>/fx 380</code> or <code>/fx 380 JPY</code> — Instant price converter using your chat's live or custom rate`,
      `• <code>/stats</code> · <code>/today</code> — Trip spending stats, category breakdown &amp; today's spend`,
      `• <code>/reimburse Wei Khiang paid me 100 SGD</code>`,
      `• <code>/balances</code> — Balances &amp; settle-up transfers`,
      `• <code>/recent</code> — Recent transactions (with IDs)`,
      `• <code>/delete &lt;entry_id&gt;</code> — Delete an entry`,
    ];

    if (!this.deps.store.isPersistent) {
      lines.push(
        ``,
        `<i>Note: Redis persistence is not configured; settings are stored in ephemeral /tmp storage.</i>`
      );
    }

    const replyMarkup = await this.miniAppMarkupFor(msg);
    await this.deps.telegram.sendMessage(msg.chat.id, lines.join("\n"), {
      replyToMessageId: msg.message_id,
      replyMarkup,
    });
  }

  private async cmdSetTricount(msg: TelegramMessage, args: string): Promise<void> {
    if (!args) {
      throw new Error(
        "Please provide a Tricount invite link or key.\nExample: /settricount https://tricount.com/tXXXX"
      );
    }
    const key = parseTricountKey(args);
    const group = await this.deps.tricount.getTricount(key);
    const cfg = await this.deps.store.getChatConfig(msg.chat.id);
    cfg.tricountKey = group.key;
    cfg.tricountTitle = group.title;
    cfg.tricountCurrency = group.currency;
    await this.deps.store.saveChatConfig(msg.chat.id, cfg);

    const persistenceWarning = !this.deps.store.isPersistent
      ? `\n\n⚠️ <i>Upstash Redis is not configured, so this setting may reset on serverless cold starts.</i>`
      : "";

    await this.deps.telegram.sendMessage(
      msg.chat.id,
      [
        `✅ Linked this chat to <b>${escapeHtml(group.title)}</b>!`,
        `• Base currency: <code>${escapeHtml(group.currency)}</code>`,
        `• Default input currency: <code>${escapeHtml(cfg.defaultInputCurrency)}</code>`,
        `• Members: ${group.members.map((m) => `<b>${escapeHtml(m)}</b>`).join(", ")}`,
        ``,
        `Each person can run <code>/iam YourName</code> so "I paid" and photo <code>/add</code> work automatically.${persistenceWarning}`,
      ].join("\n"),
      { replyToMessageId: msg.message_id }
    );
  }

  private async cmdSetCurrency(msg: TelegramMessage, args: string): Promise<void> {
    const code = args.trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(code)) {
      throw new Error("Provide a 3-letter currency code, e.g. /setcurrency CNY or /setcurrency SGD");
    }
    const cfg = await this.deps.store.getChatConfig(msg.chat.id);
    cfg.defaultInputCurrency = code;
    await this.deps.store.saveChatConfig(msg.chat.id, cfg);

    await this.deps.telegram.sendMessage(
      msg.chat.id,
      `✅ Default input currency for this chat set to <b>${escapeHtml(code)}</b> (unless specified otherwise in a message).`,
      { replyToMessageId: msg.message_id }
    );
  }

  private async cmdSetRate(msg: TelegramMessage, args: string): Promise<void> {
    const cfg = await this.deps.store.getChatConfig(msg.chat.id);
    const baseCur = cfg.tricountCurrency || "SGD";
    const defFrom = cfg.defaultInputCurrency || "CNY";

    const parsed = parseSetRateArgs(args, defFrom, baseCur);

    if (parsed.action === "show") {
      const entries = Object.entries(cfg.customRates);
      const customLines =
        entries.length > 0
          ? entries.map(([pair, r]) => {
              const [f, t] = pair.split("->");
              return `• <b>${escapeHtml(pair)}</b>: <code>${r}</code> (100 ${escapeHtml(f)} = ${formatMoney(100 * r, t)} ${escapeHtml(t)})`;
            })
          : ["• No custom rates set (using live FX)."];

      let liveNote = "";
      if (defFrom !== baseCur) {
        try {
          const live = await fetchLiveRate(defFrom, baseCur);
          liveNote = `\n• Current live FX: 1 ${escapeHtml(defFrom)} = <code>${live}</code> ${escapeHtml(baseCur)} (100 ${escapeHtml(defFrom)} = ${formatMoney(100 * live, baseCur)} ${escapeHtml(baseCur)})`;
        } catch {
          // Ignore live fetch error on display
        }
      }

      await this.deps.telegram.sendMessage(
        msg.chat.id,
        [
          `<b>Exchange Rates</b>`,
          ...customLines,
          liveNote,
          ``,
          `Set a rate: <code>/setrate 0.185</code> or <code>/setrate 1 ${escapeHtml(baseCur)} = 5.40 ${escapeHtml(defFrom)}</code>`,
          `Reset to live FX: <code>/setrate auto</code>`,
        ]
          .filter(Boolean)
          .join("\n"),
        { replyToMessageId: msg.message_id }
      );
      return;
    }

    if (parsed.action === "reset") {
      if (parsed.from && parsed.to) {
        delete cfg.customRates[rateKey(parsed.from, parsed.to)];
        delete cfg.customRates[rateKey(parsed.to, parsed.from)];
      } else {
        cfg.customRates = {};
      }
      await this.deps.store.saveChatConfig(msg.chat.id, cfg);
      await this.deps.telegram.sendMessage(
        msg.chat.id,
        `✅ Custom exchange rate cleared. This chat will now use <b>live FX rates</b>.`,
        { replyToMessageId: msg.message_id }
      );
      return;
    }

    const from = parsed.from!;
    const to = parsed.to!;
    const rate = parsed.rate!;
    cfg.customRates[rateKey(from, to)] = rate;
    delete cfg.customRates[rateKey(to, from)];
    await this.deps.store.saveChatConfig(msg.chat.id, cfg);

    const exampleOut = formatMoney(100 * rate, to);
    const inverse = roundRate(1 / rate);
    const sanityHint =
      from === "CNY" && to === "SGD" && rate > 1
        ? `\n\n💡 <i>Heads up: that means 1 CNY = ${rate} SGD. If you meant 1 SGD = ${rate} CNY, run <code>/setrate 1 SGD = ${rate} CNY</code> instead.</i>`
        : "";

    await this.deps.telegram.sendMessage(
      msg.chat.id,
      `✅ Custom rate saved: <b>1 ${escapeHtml(from)} = ${rate} ${escapeHtml(to)}</b>\n` +
        `• 100 ${escapeHtml(from)} = <b>${exampleOut} ${escapeHtml(to)}</b> (1 ${escapeHtml(to)} ≈ ${inverse} ${escapeHtml(from)})\n` +
        `• Use <code>/setrate auto</code> anytime to switch back to live FX.${sanityHint}`,
      { replyToMessageId: msg.message_id }
    );
  }

  private async cmdIAm(msg: TelegramMessage, args: string): Promise<void> {
    if (!msg.from) throw new Error("Could not identify your Telegram account.");
    const { config, group } = await this.requireLinkedGroup(msg.chat.id);
    if (!args) {
      const current = resolveSenderMember(msg.from, config, group.members);
      throw new Error(
        (current ? `You are currently linked as "${current}".\n` : "") +
          `Usage: /iam <member name>\nMembers: ${group.members.join(", ")}`
      );
    }
    const matched = matchMember(args, group.members);
    config.memberMap[String(msg.from.id)] = matched;
    if (msg.from.username) {
      config.memberMap[`@${msg.from.username.trim().replace(/^@/, "").toLowerCase()}`] = matched;
    }
    await this.deps.store.saveChatConfig(msg.chat.id, config);

    await this.deps.telegram.sendMessage(
      msg.chat.id,
      `✅ Linked <b>${escapeHtml(msg.from.first_name)}</b> → <b>${escapeHtml(matched)}</b> for <b>${escapeHtml(group.title)}</b>.`,
      { replyToMessageId: msg.message_id }
    );
  }

  private formatMemberMappingsHtml(group: TricountGroup, config: ChatConfig): string {
    const keysByMember = new Map<string, string[]>();
    for (const m of group.members) keysByMember.set(m, []);
    for (const [key, member] of Object.entries(config.memberMap)) {
      if (!keysByMember.has(member)) continue;
      const label = key.startsWith("@") ? key : `ID ${key}`;
      keysByMember.get(member)!.push(`<code>${escapeHtml(label)}</code>`);
    }

    return group.members
      .map((m) => {
        const mapped = keysByMember.get(m) ?? [];
        return mapped.length > 0
          ? `• <b>${escapeHtml(m)}</b> ← ${mapped.join(", ")}`
          : `• <b>${escapeHtml(m)}</b> ← <i>not mapped</i>`;
      })
      .join("\n");
  }

  private async cmdMap(msg: TelegramMessage, args: string): Promise<void> {
    const { config, group } = await this.requireLinkedGroup(msg.chat.id);
    const trimmed = args.trim();

    // 1. `/map` with no arguments -> show current mappings + usage examples
    if (!trimmed) {
      await this.deps.telegram.sendMessage(
        msg.chat.id,
        [
          `<b>Member Mappings — ${escapeHtml(group.title)}</b>`,
          this.formatMemberMappingsHtml(group, config),
          ``,
          `<b>Map one or everyone at once:</b>`,
          `<code>/map @alice Alice</code>`,
          `<code>/map @alice Alice, @bob Wei Khiang</code>`,
          `Or reply to someone's message with <code>/map Wei Khiang</code>`,
          `Remove: <code>/map remove @alice</code> · Clear all: <code>/map clear</code>`,
        ].join("\n"),
        { replyToMessageId: msg.message_id }
      );
      return;
    }

    // 2. `/map clear`
    if (/^(clear|reset)$/i.test(trimmed)) {
      config.memberMap = {};
      await this.deps.store.saveChatConfig(msg.chat.id, config);
      await this.deps.telegram.sendMessage(
        msg.chat.id,
        `🗑️ Cleared all member mappings for <b>${escapeHtml(group.title)}</b>.`,
        { replyToMessageId: msg.message_id }
      );
      return;
    }

    // 3. `/map remove @handle` (or `rm` / `del` / `unmap`)
    const removeMatch = trimmed.match(/^(?:remove|rm|del|delete|unmap)\s+(.+)$/i);
    if (removeMatch) {
      const targets = removeMatch[1]
        .split(/[,\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const removed: string[] = [];
      for (const rawTarget of targets) {
        const norm = normalizeTelegramIdentifier(rawTarget);
        if (!norm) continue;
        const key = /^\d+$/.test(norm) ? norm : `@${norm}`;
        if (config.memberMap[key]) {
          delete config.memberMap[key];
          removed.push(key);
        }
      }
      await this.deps.store.saveChatConfig(msg.chat.id, config);
      await this.deps.telegram.sendMessage(
        msg.chat.id,
        removed.length > 0
          ? `🗑️ Removed mapping(s): ${removed.map((k) => `<code>${escapeHtml(k)}</code>`).join(", ")}\n\n${this.formatMemberMappingsHtml(group, config)}`
          : `ℹ️ No matching mappings found to remove.`,
        { replyToMessageId: msg.message_id }
      );
      return;
    }

    // 4. Replying to a user's message with `/map MemberName` (no @handle needed)
    const replyUser = msg.reply_to_message?.from;
    if (replyUser && !replyUser.is_bot && !/^@|\d{4,20}\b/.test(trimmed)) {
      const matched = matchMember(trimmed, group.members);
      config.memberMap[String(replyUser.id)] = matched;
      if (replyUser.username) {
        config.memberMap[`@${replyUser.username.trim().replace(/^@/, "").toLowerCase()}`] = matched;
      }
      await this.deps.store.saveChatConfig(msg.chat.id, config);
      const label = replyUser.username ? `@${replyUser.username}` : replyUser.first_name;
      await this.deps.telegram.sendMessage(
        msg.chat.id,
        `✅ Mapped <b>${escapeHtml(label)}</b> → <b>${escapeHtml(matched)}</b>\n\n${this.formatMemberMappingsHtml(group, config)}`,
        { replyToMessageId: msg.message_id }
      );
      return;
    }

    // 5. Single or batch mapping: lines or comma-separated `<@handle|id> [= | -> | :] <MemberName>`
    const items = trimmed
      .split(/[\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    const mappedPairs: Array<{ key: string; member: string }> = [];
    const errors: string[] = [];

    for (const item of items) {
      const pairMatch = item.match(/^(@?[a-zA-Z0-9_]{3,32}|\d{4,20})\s*(?:=|->|:)?\s+(.+)$/);
      if (!pairMatch) {
        errors.push(`"${item}" (expected: @handle MemberName)`);
        continue;
      }
      const normId = normalizeTelegramIdentifier(pairMatch[1]);
      if (!normId) {
        errors.push(`"${pairMatch[1]}" is not a valid @handle or Telegram ID`);
        continue;
      }
      try {
        const matched = matchMember(pairMatch[2], group.members);
        const mapKey = /^\d+$/.test(normId) ? normId : `@${normId}`;
        config.memberMap[mapKey] = matched;
        mappedPairs.push({ key: mapKey, member: matched });
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }

    if (mappedPairs.length === 0) {
      throw new Error(
        `Could not apply any mappings:\n${errors.map((e) => `• ${e}`).join("\n")}\n\n` +
          `Example:\n/map @alice Alice\n/map @bob Wei Khiang`
      );
    }

    await this.deps.store.saveChatConfig(msg.chat.id, config);

    const summary = mappedPairs
      .map((p) => `• <code>${escapeHtml(p.key)}</code> → <b>${escapeHtml(p.member)}</b>`)
      .join("\n");
    const errBlock =
      errors.length > 0
        ? `\n\n⚠️ <b>Skipped:</b>\n${errors.map((e) => `• ${escapeHtml(e)}`).join("\n")}`
        : "";

    await this.deps.telegram.sendMessage(
      msg.chat.id,
      `✅ <b>Updated mappings for ${escapeHtml(group.title)}</b>\n${summary}${errBlock}\n\n<b>All members:</b>\n${this.formatMemberMappingsHtml(group, config)}`,
      { replyToMessageId: msg.message_id }
    );
  }

  private async cmdBalances(msg: TelegramMessage): Promise<void> {
    const { group } = await this.requireLinkedGroup(msg.chat.id);
    const balances = computeBalances(group);
    const settlements = computeSettlements(group);
    const totalSpent = group.entries
      .filter((e) => e.type !== "BALANCE")
      .reduce((sum, e) => sum + e.amountRegistry, 0);

    const balLines = Object.entries(balances)
      .sort((a, b) => b[1] - a[1])
      .map(([m, v]) => {
        const sign = v > 0 ? "+" : "";
        return `• ${escapeHtml(m)}: <code>${sign}${formatMoney(v, group.currency)} ${escapeHtml(group.currency)}</code>`;
      });

    const settleLines =
      settlements.length > 0
        ? settlements.map(
            (s) =>
              `• ${escapeHtml(s.from)} → ${escapeHtml(s.to)}: <b>${formatMoney(s.amount, s.currency)} ${escapeHtml(s.currency)}</b>`
          )
        : ["• Everyone is settled up! 🎉"];

    const replyMarkup = await this.miniAppMarkupFor(msg);
    await this.deps.telegram.sendMessage(
      msg.chat.id,
      [
        `<b>${escapeHtml(group.title)} — Balances</b>`,
        `Total spent: <b>${escapeHtml(group.currency)} ${formatMoney(totalSpent, group.currency)}</b>`,
        ``,
        `<b>Balances:</b>`,
        ...balLines,
        ``,
        `<b>Suggested settle-ups:</b>`,
        ...settleLines,
      ].join("\n"),
      { replyToMessageId: msg.message_id, replyMarkup }
    );
  }

  private async cmdFx(msg: TelegramMessage, args: string): Promise<void> {
    const cfg = await this.deps.store.getChatConfig(msg.chat.id);
    const defaultFrom = cfg.defaultInputCurrency || "CNY";
    const baseTo = cfg.tricountCurrency || "SGD";
    const parsed = parseFxArgs(args, defaultFrom, baseTo);

    const resolved = await resolveExchangeRate(parsed.from, parsed.to, cfg.customRates);
    const sourceLabel =
      resolved.source === "custom"
        ? "custom rate"
        : resolved.source === "live"
          ? "live FX"
          : "same currency";
    const inverse = resolved.rate > 0 ? roundRate(1 / resolved.rate) : 0;

    if (parsed.mode === "convert" && parsed.amount !== undefined) {
      const converted = parsed.amount * resolved.rate;
      const lines = [
        `💱 <b>${formatMoney(parsed.amount, parsed.from)} ${escapeHtml(parsed.from)} ≈ ${formatMoney(converted, parsed.to)} ${escapeHtml(parsed.to)}</b>`,
        `• Rate: <code>1 ${escapeHtml(parsed.from)} = ${resolved.rate} ${escapeHtml(parsed.to)}</code> (${sourceLabel})`,
      ];
      if (parsed.from !== parsed.to && inverse > 0) {
        lines.push(`• Inverse: <code>1 ${escapeHtml(parsed.to)} ≈ ${inverse} ${escapeHtml(parsed.from)}</code>`);
      }
      await this.deps.telegram.sendMessage(msg.chat.id, lines.join("\n"), {
        replyToMessageId: msg.message_id,
      });
      return;
    }

    const steps =
      decimalsForCurrency(parsed.from) === 0
        ? [100, 500, 1000, 2000, 5000, 10000]
        : [10, 50, 100, 200, 500, 1000];
    const tableLines = steps.map(
      (n) =>
        `• <code>${formatMoney(n, parsed.from)} ${escapeHtml(parsed.from)}</code> = <b>${formatMoney(n * resolved.rate, parsed.to)} ${escapeHtml(parsed.to)}</b>`
    );

    await this.deps.telegram.sendMessage(
      msg.chat.id,
      [
        `💱 <b>${escapeHtml(parsed.from)} → ${escapeHtml(parsed.to)}</b> (${sourceLabel})`,
        `• <code>1 ${escapeHtml(parsed.from)} = ${resolved.rate} ${escapeHtml(parsed.to)}</code>` +
          (parsed.from !== parsed.to && inverse > 0
            ? ` · <code>1 ${escapeHtml(parsed.to)} ≈ ${inverse} ${escapeHtml(parsed.from)}</code>`
            : ""),
        ``,
        ...tableLines,
        ``,
        `<i>Tip: try <code>/fx 380</code>, <code>/fx 380 JPY</code>, or <code>/fx 100 USD to EUR</code></i>`,
      ].join("\n"),
      { replyToMessageId: msg.message_id }
    );
  }

  private async cmdStats(msg: TelegramMessage): Promise<void> {
    const { group } = await this.requireLinkedGroup(msg.chat.id);
    const stats = computeTripStats(group, todaySingaporeYmd());
    const replyMarkup = await this.miniAppMarkupFor(msg);
    await this.deps.telegram.sendMessage(
      msg.chat.id,
      formatTripStatsHtml(group, stats),
      { replyToMessageId: msg.message_id, replyMarkup }
    );
  }

  private async cmdToday(msg: TelegramMessage): Promise<void> {
    const { group } = await this.requireLinkedGroup(msg.chat.id);
    const stats = computeTripStats(group, todaySingaporeYmd());
    const replyMarkup = await this.miniAppMarkupFor(msg);
    await this.deps.telegram.sendMessage(
      msg.chat.id,
      formatTodayStatsHtml(group, stats),
      { replyToMessageId: msg.message_id, replyMarkup }
    );
  }

  private async cmdRecent(msg: TelegramMessage, args: string): Promise<void> {
    const { group } = await this.requireLinkedGroup(msg.chat.id);
    const limit = Math.min(Math.max(Number(args) || 5, 1), 20);
    const recent = [...group.entries].reverse().slice(0, limit);
    const replyMarkup = await this.miniAppMarkupFor(msg);

    if (recent.length === 0) {
      await this.deps.telegram.sendMessage(
        msg.chat.id,
        `No transactions yet in <b>${escapeHtml(group.title)}</b>.`,
        { replyToMessageId: msg.message_id, replyMarkup }
      );
      return;
    }

    const lines = recent.map((e) => {
      const icon = e.type === "BALANCE" ? "💸" : "🧾";
      const amtStr =
        e.currency !== e.registryCurrency
          ? `${escapeHtml(e.currency)} ${formatMoney(e.amount, e.currency)} (${escapeHtml(e.registryCurrency)} ${formatMoney(e.amountRegistry, e.registryCurrency)})`
          : `${escapeHtml(e.registryCurrency)} ${formatMoney(e.amountRegistry, e.registryCurrency)}`;
      return `${icon} <b>${escapeHtml(e.description)}</b> — ${amtStr}\n   Paid by ${escapeHtml(e.paidBy)} · ${escapeHtml(e.date)} · ID: <code>${e.id}</code>`;
    });

    await this.deps.telegram.sendMessage(
      msg.chat.id,
      [`<b>${escapeHtml(group.title)} — Last ${recent.length} entries</b>`, ``, ...lines].join("\n"),
      { replyToMessageId: msg.message_id, replyMarkup }
    );
  }

  private async cmdDelete(msg: TelegramMessage, args: string): Promise<void> {
    const entryId = Number(args.trim());
    if (!Number.isInteger(entryId) || entryId <= 0) {
      throw new Error("Usage: /delete <entry_id> (get IDs from /recent)");
    }
    const { group } = await this.requireLinkedGroup(msg.chat.id);
    const entry = group.entries.find((e) => e.id === entryId);
    if (!entry) {
      throw new Error(`Entry ${entryId} not found in "${group.title}".`);
    }

    const draft: ExpenseDraft = {
      id: randomBytes(6).toString("hex"),
      kind: "delete",
      chatId: msg.chat.id,
      sourceMessageId: msg.message_id,
      createdByTelegramId: msg.from?.id ?? 0,
      tricountKey: group.key,
      tricountTitle: group.title,
      tricountCurrency: group.currency,
      description: entry.description,
      paidBy: entry.paidBy,
      inputAmount: entry.amount,
      inputCurrency: entry.currency,
      date: entry.date,
      deleteEntryId: entry.id,
    };

    await this.deps.store.saveDraft(draft);
    await this.deps.telegram.sendMessage(msg.chat.id, formatPreviewHtml(draft), {
      replyToMessageId: msg.message_id,
      replyMarkup: confirmKeyboard(draft.id),
    });
  }

  private async handleTransactionRequest(
    msg: TelegramMessage,
    text: string,
    allowFastAdd = false
  ): Promise<void> {
    const { config, group } = await this.requireLinkedGroup(msg.chat.id);

    let image: { buffer: Buffer; mimeType: string } | undefined;
    if (msg.photo && msg.photo.length > 0) {
      const best = msg.photo[msg.photo.length - 1];
      image = await this.deps.telegram.downloadPhoto(best.file_id);
    }

    if (!text && !image) {
      throw new Error(
        "Tell me what to log (e.g. /add hotpot 240) or attach a receipt photo with /add."
      );
    }

    const senderMember = resolveSenderMember(msg.from, config, group.members);
    const senderTelegramName =
      [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(" ") ||
      msg.from?.username ||
      "Unknown";

    const simple =
      allowFastAdd && !image
        ? tryParseSimpleAdd(text, group.members, senderMember, config.defaultInputCurrency)
        : null;

    const parsed = simple
      ? {
          kind: "expense" as const,
          description: simple.description,
          amount: simple.amount,
          currency: simple.currency,
          explicitBaseAmount: null,
          paidBy: simple.paidBy,
          reimbursementTo: null,
          splitMode: "equal" as const,
          splitAmong: null,
          exactAmounts: null,
          ratios: null,
          date: null,
          category: null,
          clarificationNeeded: null,
        }
      : await this.deps.parser.parse({
          text,
          image,
          members: group.members,
          senderMember,
          senderTelegramName,
          defaultInputCurrency: config.defaultInputCurrency,
          tricountCurrency: group.currency,
          todayYmd: todaySingaporeYmd(),
        });

    const hasValidAmount = Number.isFinite(parsed.amount) && parsed.amount > 0;

    // For receipt photos: if we have a readable total and know who the sender is,
    // default payer = sender and equal split across everyone without blocking on clarification.
    let rawPaidBy = parsed.paidBy?.trim();
    if (!rawPaidBy && senderMember) {
      rawPaidBy = senderMember;
    }

    if (parsed.clarificationNeeded) {
      const canAutoProceedPhoto = Boolean(image && hasValidAmount && rawPaidBy);
      if (!canAutoProceedPhoto) {
        await this.deps.telegram.sendMessage(
          msg.chat.id,
          `❓ ${escapeHtml(parsed.clarificationNeeded)}`,
          { replyToMessageId: msg.message_id }
        );
        return;
      }
    }

    if (!hasValidAmount) {
      throw new Error(
        "I couldn't find a valid positive amount. Please include the amount (or send a clearer receipt photo) and try again."
      );
    }

    if (!rawPaidBy) {
      throw new Error(
        `I couldn't tell which Tricount member paid. Run <code>/iam YourName</code> once (members: ${group.members.join(", ")}) or include who paid in your message.`
      );
    }

    const paidBy = matchMember(rawPaidBy, group.members);
    const inCur = (parsed.currency || config.defaultInputCurrency).toUpperCase();
    const baseCur = group.currency.toUpperCase();
    const entryDate = parsed.date || todaySingaporeYmd();

    // Resolve FX rate & converted base amount
    let exchangeRate = 1;
    let rateSource: ExpenseDraft["rateSource"] = "same";
    let baseAmount = parsed.amount;

    if (inCur !== baseCur) {
      if (parsed.explicitBaseAmount && parsed.explicitBaseAmount > 0) {
        baseAmount = Number(
          parsed.explicitBaseAmount.toFixed(decimalsForCurrency(baseCur))
        );
        exchangeRate = roundRate(baseAmount / parsed.amount);
        rateSource = "explicit";
      } else {
        const resolved = await resolveExchangeRate(inCur, baseCur, config.customRates);
        exchangeRate = resolved.rate;
        rateSource = resolved.source;
        baseAmount = Number(
          (parsed.amount * exchangeRate).toFixed(decimalsForCurrency(baseCur))
        );
      }
    }

    const draftId = randomBytes(6).toString("hex");

    if (parsed.kind === "reimbursement") {
      if (!parsed.reimbursementTo) {
        throw new Error("Please specify who received the reimbursement.");
      }
      const toMember = matchMember(parsed.reimbursementTo, group.members);
      if (toMember === paidBy) {
        throw new Error("Reimbursement sender and receiver must be different people.");
      }

      const draft: ExpenseDraft = {
        id: draftId,
        kind: "reimbursement",
        chatId: msg.chat.id,
        sourceMessageId: msg.message_id,
        createdByTelegramId: msg.from?.id ?? 0,
        tricountKey: group.key,
        tricountTitle: group.title,
        tricountCurrency: baseCur,
        description: parsed.description || "Reimbursement",
        paidBy,
        reimbursementTo: toMember,
        inputAmount: parsed.amount,
        inputCurrency: inCur,
        baseAmount,
        exchangeRate,
        rateSource,
        date: entryDate,
      };

      await this.deps.store.saveDraft(draft);
      await this.deps.telegram.sendMessage(msg.chat.id, formatPreviewHtml(draft), {
        replyToMessageId: msg.message_id,
        replyMarkup: confirmKeyboard(draft.id),
      });
      return;
    }

    // Expense split computation (exact minor-unit math in both currencies)
    let participants: string[];
    let weights: number[];
    let ratiosOut: Record<string, number> | undefined;
    const sharesInput: Record<string, number> = {};
    const sharesBase: Record<string, number> = {};

    if (
      parsed.splitMode === "exact" &&
      parsed.exactAmounts &&
      Object.keys(parsed.exactAmounts).length > 0
    ) {
      const matchedExact: Array<[string, number]> = Object.entries(parsed.exactAmounts).map(
        ([m, v]) => [matchMember(m, group.members), Number(v)]
      );
      const exactSum = matchedExact.reduce((s, [, v]) => s + v, 0);
      if (Math.abs(exactSum - parsed.amount) > 0.02) {
        throw new Error(
          `Exact split amounts sum to ${formatMoney(exactSum, inCur)} ${inCur}, which does not match total ${formatMoney(parsed.amount, inCur)} ${inCur}.`
        );
      }
      participants = matchedExact.map(([m]) => m);
      weights = matchedExact.map(([, v]) => v);
      const inputParts = splitAmountExact(parsed.amount, weights, inCur);
      const baseParts = splitAmountExact(baseAmount, weights, baseCur);
      participants.forEach((m, idx) => {
        sharesInput[m] = inputParts[idx];
        sharesBase[m] = baseParts[idx];
      });
    } else if (
      parsed.splitMode === "ratios" &&
      parsed.ratios &&
      Object.keys(parsed.ratios).length > 0
    ) {
      const matchedRatios: Array<[string, number]> = Object.entries(parsed.ratios).map(
        ([m, w]) => [matchMember(m, group.members), Number(w)]
      );
      participants = matchedRatios.map(([m]) => m);
      weights = matchedRatios.map(([, w]) => w);
      ratiosOut = Object.fromEntries(matchedRatios);
      const inputParts = splitAmountExact(parsed.amount, weights, inCur);
      const baseParts = splitAmountExact(baseAmount, weights, baseCur);
      participants.forEach((m, idx) => {
        sharesInput[m] = inputParts[idx];
        sharesBase[m] = baseParts[idx];
      });
    } else {
      const rawNames =
        parsed.splitAmong && parsed.splitAmong.length > 0
          ? parsed.splitAmong.map((m) => matchMember(m, group.members))
          : [...group.members];
      participants = [...new Set(rawNames)];
      weights = participants.map(() => 1);
      const inputParts = splitAmountExact(parsed.amount, weights, inCur);
      const baseParts = splitAmountExact(baseAmount, weights, baseCur);
      participants.forEach((m, idx) => {
        sharesInput[m] = inputParts[idx];
        sharesBase[m] = baseParts[idx];
      });
    }

    const draft: ExpenseDraft = {
      id: draftId,
      kind: "expense",
      chatId: msg.chat.id,
      sourceMessageId: msg.message_id,
      createdByTelegramId: msg.from?.id ?? 0,
      tricountKey: group.key,
      tricountTitle: group.title,
      tricountCurrency: baseCur,
      description: parsed.description,
      category: parsed.category ?? undefined,
      paidBy,
      inputAmount: parsed.amount,
      inputCurrency: inCur,
      baseAmount,
      exchangeRate,
      rateSource,
      sharesInput,
      sharesBase,
      ratios: ratiosOut,
      date: entryDate,
    };

    await this.deps.store.saveDraft(draft);
    await this.deps.telegram.sendMessage(msg.chat.id, formatPreviewHtml(draft), {
      replyToMessageId: msg.message_id,
      replyMarkup: confirmKeyboard(draft.id),
    });
  }

  private scheduleGroupCleanup(
    chatId: number,
    isGroup: boolean,
    messageIds: Array<number | undefined>
  ): void {
    if (!isGroup) return;
    const uniqueIds = [...new Set(messageIds.filter((id): id is number => typeof id === "number" && id > 0))];
    if (uniqueIds.length === 0) return;

    const delayMs = this.deps.groupAutoDeleteDelayMs ?? 20_000;
    const task = (async () => {
      if (delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
      await Promise.all(
        uniqueIds.map((id) => this.deps.telegram.deleteMessage(chatId, id))
      );
    })();

    if (this.deps.scheduleBackground) {
      this.deps.scheduleBackground(task);
    } else {
      task.catch(() => {});
    }
  }

  private async handleCallbackQuery(cb: TelegramCallbackQuery): Promise<void> {
    const chatId = cb.message?.chat.id;
    const messageId = cb.message?.message_id;
    if (!chatId || !messageId || !cb.data) {
      await this.deps.telegram.answerCallbackQuery(cb.id);
      return;
    }

    const isGroup =
      cb.message?.chat.type === "group" || cb.message?.chat.type === "supergroup";
    const auth = await isUserAuthorizedInChat({
      user: { id: cb.from.id, username: cb.from.username },
      chatId,
      isGroup,
      telegram: this.deps.telegram,
      store: this.deps.store,
    });
    if (!this.isChatAllowed(chatId) || !auth.allowed) {
      await this.deps.telegram.answerCallbackQuery(
        cb.id,
        "🔒 Access restricted: only allowed users (or members of their groups) can use this bot."
      );
      return;
    }

    const [action, draftId] = cb.data.split(":");
    if (!draftId || (action !== "ok" && action !== "no")) {
      await this.deps.telegram.answerCallbackQuery(cb.id);
      return;
    }

    const cleanupNote = isGroup ? `\n<i>(Clearing from group chat in 20s)</i>` : "";

    if (action === "no") {
      const cancelledDraft = await this.deps.store.consumeDraft(draftId);
      await this.deps.telegram.answerCallbackQuery(cb.id, "Cancelled.");
      await this.deps.telegram.editMessageText(
        chatId,
        messageId,
        `❌ Cancelled by ${escapeHtml(cb.from.first_name)}.${cleanupNote}`
      );
      this.scheduleGroupCleanup(chatId, isGroup, [messageId, cancelledDraft?.sourceMessageId]);
      return;
    }

    const draft = await this.deps.store.consumeDraft(draftId);
    if (!draft) {
      await this.deps.telegram.answerCallbackQuery(
        cb.id,
        "This preview expired or was already processed."
      );
      return;
    }

    try {
      const group = await this.deps.tricount.getTricount(draft.tricountKey);

      if (draft.kind === "delete") {
        await this.deps.tricount.deleteEntry(group, draft.deleteEntryId!);
        await this.deps.telegram.answerCallbackQuery(cb.id, "Deleted!");
        await this.deps.telegram.editMessageText(
          chatId,
          messageId,
          `🗑️ Deleted entry <code>${draft.deleteEntryId}</code> (<b>${escapeHtml(draft.description)}</b>) from <b>${escapeHtml(group.title)}</b>.${cleanupNote}`
        );
        this.scheduleGroupCleanup(chatId, isGroup, [messageId, draft.sourceMessageId]);
        return;
      }

      if (draft.kind === "reimbursement") {
        const entryId = await this.deps.tricount.createReimbursement({
          group,
          fromMember: draft.paidBy!,
          toMember: draft.reimbursementTo!,
          description: draft.description,
          inputCurrency: draft.inputCurrency!,
          inputAmount: draft.inputAmount!,
          baseAmount: draft.baseAmount!,
          exchangeRate: draft.exchangeRate!,
          date: draft.date,
        });
        await this.deps.telegram.answerCallbackQuery(cb.id, "Saved to Tricount!");
        await this.deps.telegram.editMessageText(
          chatId,
          messageId,
          `${formatPreviewHtml(draft)}\n\n✅ <b>Saved to Tricount!</b> (ID: <code>${entryId}</code>)${cleanupNote}`
        );
        this.scheduleGroupCleanup(chatId, isGroup, [messageId, draft.sourceMessageId]);
        return;
      }

      const entryId = await this.deps.tricount.createExpense({
        group,
        description: draft.description,
        paidBy: draft.paidBy!,
        inputCurrency: draft.inputCurrency!,
        inputAmount: draft.inputAmount!,
        baseAmount: draft.baseAmount!,
        exchangeRate: draft.exchangeRate!,
        sharesInput: draft.sharesInput!,
        sharesBase: draft.sharesBase!,
        ratios: draft.ratios,
        date: draft.date,
        category: draft.category,
      });

      await this.deps.telegram.answerCallbackQuery(cb.id, "Saved to Tricount!");
      await this.deps.telegram.editMessageText(
        chatId,
        messageId,
        `${formatPreviewHtml(draft)}\n\n✅ <b>Saved to Tricount!</b> (ID: <code>${entryId}</code>)${cleanupNote}`
      );
      this.scheduleGroupCleanup(chatId, isGroup, [messageId, draft.sourceMessageId]);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      await this.deps.telegram.answerCallbackQuery(cb.id, "Failed to save.");
      await this.deps.telegram.editMessageText(
        chatId,
        messageId,
        `${formatPreviewHtml(draft)}\n\n⚠️ <b>Failed to save:</b> ${escapeHtml(errMsg)}`
      );
    }
  }
}
