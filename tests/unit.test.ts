import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveSenderMember, TricountBot } from "../src/bot.js";
import { parseSetRateArgs, rateKey, resolveExchangeRate } from "../src/fx.js";
import type { ParseTransactionInput, TransactionParser } from "../src/gemini.js";
import { createMemoryStore } from "../src/store.js";
import type { InlineKeyboardMarkup, TelegramApi, TelegramMessage } from "../src/telegram.js";
import {
  computeBalances,
  computeSettlements,
  matchMember,
  parseTricountKey,
  splitAmountExact,
  type TricountClient,
} from "../src/tricount.js";
import type { ParsedTransaction, TricountGroup } from "../src/types.js";
import { getAllowedTelegramSet, isTelegramUserAllowed } from "../src/whitelist.js";

const ORIG_ALLOWED = process.env.TELEGRAM_ALLOWED_HANDLES;

afterEach(() => {
  if (ORIG_ALLOWED === undefined) delete process.env.TELEGRAM_ALLOWED_HANDLES;
  else process.env.TELEGRAM_ALLOWED_HANDLES = ORIG_ALLOWED;
});

function makeMockTelegram(groupMembers: Record<string, string> = {}) {
  const sent: Array<{ chatId: number; text: string; markup?: InlineKeyboardMarkup }> = [];
  const edited: Array<{ chatId: number; messageId: number; text: string }> = [];
  const deleted: Array<{ chatId: number; messageId: number }> = [];
  const callbackAnswers: Array<{ id: string; text?: string }> = [];
  const api: TelegramApi = {
    async getMe() {
      return { id: 999, is_bot: true, first_name: "TricountBot", username: "harbin_tricount_bot" };
    },
    async getChatMember(chatId, userId) {
      const status = groupMembers[`${chatId}:${userId}`];
      return status ? { status } : null;
    },
    async sendMessage(chatId, htmlText, options) {
      sent.push({ chatId, text: htmlText, markup: options?.replyMarkup });
      return {
        message_id: sent.length,
        chat: { id: chatId, type: "group" },
        date: Math.floor(Date.now() / 1000),
        text: htmlText,
      } as TelegramMessage;
    },
    async editMessageText(chatId, messageId, htmlText) {
      edited.push({ chatId, messageId, text: htmlText });
    },
    async deleteMessage(chatId, messageId) {
      deleted.push({ chatId, messageId });
      return true;
    },
    async answerCallbackQuery(id, text) {
      callbackAnswers.push({ id, text });
    },
    async downloadPhoto() {
      return { buffer: Buffer.from("fake-receipt-jpeg"), mimeType: "image/jpeg" };
    },
  };
  return { api, sent, edited, deleted, callbackAnswers };
}

describe("Tricount math & parsing helpers", () => {
  it("parses full URLs and bare keys", () => {
    expect(parseTricountKey("https://tricount.com/tSampleKey12345678")).toBe("tSampleKey12345678");
    expect(parseTricountKey("https://tricount.com/en/tSampleKey12345678")).toBe("tSampleKey12345678");
    expect(parseTricountKey("tSampleKey12345678")).toBe("tSampleKey12345678");
    expect(() => parseTricountKey("not a link")).toThrow();
  });

  it("splits amounts in exact cents with zero drift", () => {
    expect(splitAmountExact(100, [1, 1, 1], "CNY")).toEqual([33.34, 33.33, 33.33]);
    expect(splitAmountExact(18.5, [1, 1, 1], "SGD").reduce((a, b) => a + b, 0)).toBeCloseTo(18.5, 2);
    expect(splitAmountExact(1000, [1, 1, 1], "JPY")).toEqual([334, 333, 333]);
  });

  it("matches members case-insensitively and rejects ambiguity", () => {
    const members = ["Pei Ming", "Wei Khiang", "Shuoan", "Keith", "Joey"];
    expect(matchMember("shuoan", members)).toBe("Shuoan");
    expect(matchMember("wei", members)).toBe("Wei Khiang");
    expect(() => matchMember("nobody", members)).toThrow();
  });

  it("resolves sender member from /iam first, then Telegram first name", () => {
    const members = ["Pei Ming", "Wei Khiang", "Shuoan", "Keith", "Joey"];
    expect(
      resolveSenderMember(
        { id: 42, first_name: "Shuoan", username: "leeshuoan" },
        { defaultInputCurrency: "CNY", customRates: {}, memberMap: {} },
        members
      )
    ).toBe("Shuoan");

    expect(
      resolveSenderMember(
        { id: 42, first_name: "Different", username: "other" },
        { defaultInputCurrency: "CNY", customRates: {}, memberMap: { "42": "Keith" } },
        members
      )
    ).toBe("Keith");
  });

  it("computes balances and greedy settlements accurately", () => {
    const group: TricountGroup = {
      key: "testkey",
      id: 1,
      title: "Harbin’27",
      description: null,
      currency: "SGD",
      members: ["Alice", "Bob", "Carol"],
      memberUuids: { Alice: "u1", Bob: "u2", Carol: "u3" },
      entries: [
        {
          id: 10,
          description: "Hotpot",
          date: "2026-12-22",
          paidBy: "Alice",
          amount: 300,
          currency: "CNY",
          amountRegistry: 55.5,
          registryCurrency: "SGD",
          exchangeRate: 0.185,
          type: "NORMAL",
          category: "FOOD_AND_DRINK",
          allocations: [
            { member: "Alice", amount: 18.5, currency: "SGD" },
            { member: "Bob", amount: 18.5, currency: "SGD" },
            { member: "Carol", amount: 18.5, currency: "SGD" },
          ],
        },
      ],
    };

    expect(computeBalances(group)).toEqual({ Alice: 37, Bob: -18.5, Carol: -18.5 });
    expect(computeSettlements(group)).toEqual([
      { from: "Bob", to: "Alice", amount: 18.5, currency: "SGD" },
      { from: "Carol", to: "Alice", amount: 18.5, currency: "SGD" },
    ]);
  });
});

describe("/setrate parser & resolution", () => {
  it("supports plain numbers, currency pairs, inverted equations, and auto reset", () => {
    expect(parseSetRateArgs("", "CNY", "SGD")).toEqual({ action: "show" });
    expect(parseSetRateArgs("auto", "CNY", "SGD")).toEqual({ action: "reset" });
    expect(parseSetRateArgs("0.185", "CNY", "SGD")).toEqual({
      action: "set",
      from: "CNY",
      to: "SGD",
      rate: 0.185,
    });
    expect(parseSetRateArgs("USD 1.32", "CNY", "SGD")).toEqual({
      action: "set",
      from: "USD",
      to: "SGD",
      rate: 1.32,
    });
    expect(parseSetRateArgs("1 SGD = 5.40 CNY", "CNY", "SGD")).toEqual({
      action: "set",
      from: "CNY",
      to: "SGD",
      rate: 0.185185,
    });
    expect(parseSetRateArgs("100 CNY = 18.5 SGD", "CNY", "SGD")).toEqual({
      action: "set",
      from: "CNY",
      to: "SGD",
      rate: 0.185,
    });
  });

  it("prefers custom rates over live FX", async () => {
    const res = await resolveExchangeRate("CNY", "SGD", { [rateKey("CNY", "SGD")]: 0.19 });
    expect(res).toEqual({ rate: 0.19, source: "custom", from: "CNY", to: "SGD" });
  });
});

describe("Env-only Telegram user whitelist (TELEGRAM_ALLOWED_HANDLES)", () => {
  it("fails closed when TELEGRAM_ALLOWED_HANDLES is unset and allows only listed @handles / numeric IDs", async () => {
    delete process.env.TELEGRAM_ALLOWED_HANDLES;
    expect(getAllowedTelegramSet().size).toBe(0);
    expect(isTelegramUserAllowed({ id: 1001, username: "leeshuoan" })).toBe(false);

    const store = createMemoryStore();
    const { api, sent, callbackAnswers } = makeMockTelegram();
    const parser: TransactionParser = { parse: vi.fn() };
    const tricount = { getTricount: vi.fn() } as unknown as TricountClient;
    const bot = new TricountBot({ telegram: api, tricount, parser, store });

    // Unconfigured env rejects commands cleanly
    await bot.handleUpdate({
      update_id: 1,
      message: {
        message_id: 1,
        chat: { id: -1001, type: "supergroup" },
        from: { id: 1001, first_name: "Shuoan", username: "leeshuoan" },
        date: 1,
        text: "/help",
      },
    });
    expect(sent[sent.length - 1].text).toContain("TELEGRAM_ALLOWED_HANDLES");

    // Configure env var with @handle and numeric ID
    process.env.TELEGRAM_ALLOWED_HANDLES = "@LeeShuoan, 555666";
    expect(isTelegramUserAllowed({ id: 1001, username: "leeshuoan" })).toBe(true);
    expect(isTelegramUserAllowed({ id: 555666 })).toBe(true);
    expect(isTelegramUserAllowed({ id: 2002, username: "outsider" })).toBe(false);

    // Outsider casual group message is ignored (no spam)
    const sentBeforeCasual = sent.length;
    await bot.handleUpdate({
      update_id: 2,
      message: {
        message_id: 2,
        chat: { id: -1001, type: "supergroup" },
        from: { id: 2002, first_name: "Outsider", username: "outsider" },
        date: 2,
        text: "hello everyone",
      },
    });
    expect(sent.length).toBe(sentBeforeCasual);

    // Outsider command & button click are blocked
    await bot.handleUpdate({
      update_id: 3,
      message: {
        message_id: 3,
        chat: { id: -1001, type: "supergroup" },
        from: { id: 2002, first_name: "Outsider", username: "outsider" },
        date: 3,
        text: "/balances",
      },
    });
    expect(sent[sent.length - 1].text).toContain("Access Restricted");

    await bot.handleUpdate({
      update_id: 4,
      callback_query: {
        id: "cb-unauth",
        from: { id: 2002, first_name: "Outsider", username: "outsider" },
        data: "ok:abc123",
        message: { message_id: 1, chat: { id: -1001, type: "supergroup" }, date: 4 },
      },
    });
    expect(callbackAnswers[0].text).toContain("Access restricted");
  });
});

describe("TricountBot multi-group, custom rate, and /add photo defaults", () => {
  it("links separate Tricounts per chat, applies custom rate, previews, and confirms expense", async () => {
    process.env.TELEGRAM_ALLOWED_HANDLES = "@leeshuoan, 42";

    const store = createMemoryStore();
    const { api, sent, edited } = makeMockTelegram();

    const groups: Record<string, TricountGroup> = {
      tHarbinKey12345: {
        key: "tHarbinKey12345",
        id: 101,
        title: "Harbin’27",
        description: null,
        currency: "SGD",
        members: ["Shuoan", "Keith"],
        memberUuids: { Shuoan: "u-shuoan", Keith: "u-keith" },
        entries: [],
      },
      tJapanKey67890: {
        key: "tJapanKey67890",
        id: 202,
        title: "Tokyo’27",
        description: null,
        currency: "SGD",
        members: ["Shuoan", "Joey"],
        memberUuids: { Shuoan: "u-shuoan-2", Joey: "u-joey" },
        entries: [],
      },
    };

    const createExpenseMock = vi.fn(async () => 7777);
    const tricount = {
      getTricount: vi.fn(async (k: string) => groups[parseTricountKey(k)]),
      createExpense: createExpenseMock,
      createReimbursement: vi.fn(),
      deleteEntry: vi.fn(),
    } as unknown as TricountClient;

    const parser: TransactionParser = {
      async parse(): Promise<ParsedTransaction> {
        return {
          kind: "expense",
          description: "Hotpot",
          amount: 200,
          currency: "CNY",
          paidBy: "Shuoan",
          splitMode: "equal",
          splitAmong: null,
          date: "2026-12-22",
          category: "FOOD_AND_DRINK",
        };
      },
    };

    const bot = new TricountBot({ telegram: api, tricount, parser, store });

    await bot.handleUpdate({
      update_id: 1,
      message: {
        message_id: 1,
        chat: { id: -1001, type: "supergroup" },
        from: { id: 42, first_name: "Shuoan", username: "leeshuoan" },
        date: 1,
        text: "/settricount https://tricount.com/tHarbinKey12345",
      },
    });
    await bot.handleUpdate({
      update_id: 2,
      message: {
        message_id: 2,
        chat: { id: -1001, type: "supergroup" },
        from: { id: 42, first_name: "Shuoan", username: "leeshuoan" },
        date: 2,
        text: "/iam Shuoan",
      },
    });
    await bot.handleUpdate({
      update_id: 3,
      message: {
        message_id: 3,
        chat: { id: -1001, type: "supergroup" },
        from: { id: 42, first_name: "Shuoan", username: "leeshuoan" },
        date: 3,
        text: "/setrate 0.185",
      },
    });

    await bot.handleUpdate({
      update_id: 4,
      message: {
        message_id: 4,
        chat: { id: -2002, type: "supergroup" },
        from: { id: 42, first_name: "Shuoan", username: "leeshuoan" },
        date: 4,
        text: "/settricount https://tricount.com/tJapanKey67890",
      },
    });

    const cfg1 = await store.getChatConfig(-1001);
    const cfg2 = await store.getChatConfig(-2002);
    expect(cfg1.tricountKey).toBe("tHarbinKey12345");
    expect(cfg1.customRates["CNY->SGD"]).toBe(0.185);
    expect(cfg2.tricountKey).toBe("tJapanKey67890");
    expect(cfg2.customRates).toEqual({});

    await bot.handleUpdate({
      update_id: 5,
      message: {
        message_id: 5,
        chat: { id: -1001, type: "supergroup" },
        from: { id: 42, first_name: "Shuoan", username: "leeshuoan" },
        date: 5,
        text: "/add 200 hotpot",
      },
    });

    const previewMsg = sent[sent.length - 1];
    expect(previewMsg.text).toContain("CNY 200.00");
    expect(previewMsg.text).toContain("SGD 37.00");
    expect(previewMsg.text).toContain("custom rate");
    const confirmData = previewMsg.markup!.inline_keyboard[0][0].callback_data;
    expect(confirmData).toMatch(/^ok:/);

    await bot.handleUpdate({
      update_id: 6,
      callback_query: {
        id: "cb-1",
        from: { id: 42, first_name: "Shuoan", username: "leeshuoan" },
        data: confirmData,
        message: {
          message_id: sent.length,
          chat: { id: -1001, type: "supergroup" },
          date: 6,
        },
      },
    });

    expect(createExpenseMock).toHaveBeenCalledTimes(1);
    expect(createExpenseMock).toHaveBeenCalledWith(
      expect.objectContaining({
        description: "Hotpot",
        paidBy: "Shuoan",
        inputCurrency: "CNY",
        inputAmount: 200,
        baseAmount: 37,
        exchangeRate: 0.185,
        sharesInput: { Shuoan: 100, Keith: 100 },
        sharesBase: { Shuoan: 18.5, Keith: 18.5 },
      })
    );
    expect(edited[0].text).toContain("Saved to Tricount!");
    expect(edited[0].text).toContain("7777");
  });

  it("defaults /add with a receipt photo (no extra text) to sender as payer split equally across everyone", async () => {
    process.env.TELEGRAM_ALLOWED_HANDLES = "@leeshuoan";

    const store = createMemoryStore();
    const { api, sent } = makeMockTelegram();

    const harbinGroup: TricountGroup = {
      key: "tHarbinPhoto123",
      id: 303,
      title: "Harbin’27",
      description: null,
      currency: "SGD",
      members: ["Pei Ming", "Wei Khiang", "Shuoan", "Keith", "Joey"],
      memberUuids: {
        "Pei Ming": "u1",
        "Wei Khiang": "u2",
        Shuoan: "u3",
        Keith: "u4",
        Joey: "u5",
      },
      entries: [],
    };

    const tricount = {
      getTricount: vi.fn(async () => harbinGroup),
      createExpense: vi.fn(async () => 8888),
      createReimbursement: vi.fn(),
      deleteEntry: vi.fn(),
    } as unknown as TricountClient;

    let capturedInput: ParseTransactionInput | null = null;
    const parser: TransactionParser = {
      async parse(input): Promise<ParsedTransaction> {
        capturedInput = input;
        return {
          kind: "expense",
          description: "Dongbei Dumplings",
          amount: 250,
          currency: "CNY",
          paidBy: "",
          splitMode: "equal",
          splitAmong: null,
          date: "2026-12-22",
          category: "FOOD_AND_DRINK",
        };
      },
    };

    const bot = new TricountBot({ telegram: api, tricount, parser, store });
    await store.saveChatConfig(-1001, {
      tricountKey: "tHarbinPhoto123",
      tricountTitle: "Harbin’27",
      tricountCurrency: "SGD",
      defaultInputCurrency: "CNY",
      customRates: { "CNY->SGD": 0.2 },
      memberMap: {},
    });

    await bot.handleUpdate({
      update_id: 10,
      message: {
        message_id: 10,
        chat: { id: -1001, type: "supergroup" },
        from: { id: 42, first_name: "Shuoan", username: "leeshuoan" },
        date: 10,
        caption: "/add",
        photo: [{ file_id: "photo-1", file_unique_id: "u1", width: 800, height: 1200 }],
      },
    });

    expect(capturedInput).not.toBeNull();
    expect(capturedInput!.senderMember).toBe("Shuoan");
    expect(capturedInput!.image?.mimeType).toBe("image/jpeg");

    const preview = sent[sent.length - 1];
    expect(preview.text).toContain("Dongbei Dumplings");
    expect(preview.text).toContain("Paid by: <b>Shuoan</b>");
    expect(preview.text).toContain("CNY 250.00");
    expect(preview.text).toContain("SGD 50.00");
    for (const member of harbinGroup.members) {
      expect(preview.text).toContain(`${member}: CNY 50.00 (SGD 10.00)`);
    }
    expect(preview.markup?.inline_keyboard[0][0].callback_data).toMatch(/^ok:/);
  });
});

import { createHmac } from "node:crypto";
import { buildMiniAppMarkup } from "../src/bot.js";
import {
  authenticateWebAppRequest,
  encodeChatStartParam,
  parseStartParam,
  verifyTelegramInitData,
} from "../src/webapp-auth.js";

function signInitData(params: Record<string, string>, botToken: string): string {
  const entries = Object.entries(params)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`);
  const secretKey = createHmac("sha256", "WebAppData").update(botToken).digest();
  const hash = createHmac("sha256", secretKey).update(entries.join("\n")).digest("hex");
  const qs = new URLSearchParams({ ...params, hash });
  return qs.toString();
}

describe("Telegram Mini App auth, startParam, and button builders", () => {
  const origToken = process.env.TELEGRAM_BOT_TOKEN;
  const origWebApp = process.env.WEB_APP_URL;
  const origShortName = process.env.TELEGRAM_MINI_APP_SHORT_NAME;

  afterEach(() => {
    if (origToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = origToken;
    if (origWebApp === undefined) delete process.env.WEB_APP_URL;
    else process.env.WEB_APP_URL = origWebApp;
    if (origShortName === undefined) delete process.env.TELEGRAM_MINI_APP_SHORT_NAME;
    else process.env.TELEGRAM_MINI_APP_SHORT_NAME = origShortName;
  });

  it("verifies signed Telegram initData, enforces TELEGRAM_ALLOWED_HANDLES, and rejects tampering", () => {
    const token = "123456:test-bot-token";
    process.env.TELEGRAM_BOT_TOKEN = token;
    process.env.TELEGRAM_ALLOWED_HANDLES = "@leeshuoan";

    const nowSec = String(Math.floor(Date.now() / 1000));
    const validInit = signInitData(
      {
        auth_date: nowSec,
        start_param: "chat_n10012345",
        user: JSON.stringify({ id: 42, first_name: "Shuoan", username: "leeshuoan" }),
      },
      token
    );

    const verified = verifyTelegramInitData(validInit, token);
    expect(verified?.user.username).toBe("leeshuoan");
    expect(verified?.startParam).toBe("chat_n10012345");

    const authOk = authenticateWebAppRequest(validInit);
    expect(authOk.ok).toBe(true);

    // Tampered hash fails
    expect(verifyTelegramInitData(validInit.replace(/hash=[0-9a-f]+/, "hash=0000"), token)).toBeNull();

    // Non-whitelisted user with valid signature gets 403
    const outsiderInit = signInitData(
      {
        auth_date: nowSec,
        user: JSON.stringify({ id: 99, first_name: "Outsider", username: "stranger" }),
      },
      token
    );
    const authDenied = authenticateWebAppRequest(outsiderInit);
    expect(authDenied.ok).toBe(false);
    if (!authDenied.ok) expect(authDenied.status).toBe(403);
  });

  it("encodes/decodes negative group chat IDs and builds DM web_app vs group direct link buttons", () => {
    const encoded = encodeChatStartParam(-100987654);
    expect(encoded).toBe("chat_n100987654");
    expect(parseStartParam(encoded)).toEqual({ chatId: -100987654 });

    process.env.WEB_APP_URL = "https://harbin-bot.vercel.app";
    delete process.env.TELEGRAM_MINI_APP_SHORT_NAME;

    const dmMarkup = buildMiniAppMarkup({ chatId: 42, isGroup: false });
    expect(dmMarkup?.inline_keyboard[0][0].web_app?.url).toBe(
      "https://harbin-bot.vercel.app/?chatId=42"
    );

    const groupFallback = buildMiniAppMarkup({
      chatId: -100987654,
      isGroup: true,
      botUsername: "harbin_bot",
    });
    expect(groupFallback?.inline_keyboard[0][0].url).toBe(
      "https://t.me/harbin_bot?start=chat_n100987654"
    );

    process.env.TELEGRAM_MINI_APP_SHORT_NAME = "tricount";
    const groupDirect = buildMiniAppMarkup({
      chatId: -100987654,
      isGroup: true,
      botUsername: "harbin_bot",
    });
    expect(groupDirect?.inline_keyboard[0][0].url).toBe(
      "https://t.me/harbin_bot/tricount?startapp=chat_n100987654"
    );
  });
});

import { tryParseSimpleAdd } from "../src/bot.js";

describe("Fast-path /add <transaction_name> <amount> vs AI fallback", () => {
  const members = ["Pei Ming", "Wei Khiang", "Shuoan", "Keith", "Joey"];

  it("parses simple <name> <amount> [currency] without AI and falls back for complex text", () => {
    expect(tryParseSimpleAdd("hotpot 240", members, "Shuoan", "CNY")).toEqual({
      description: "hotpot",
      amount: 240,
      currency: "CNY",
      paidBy: "Shuoan",
    });
    expect(tryParseSimpleAdd("snow town taxi 180.50", members, "Shuoan", "CNY")).toEqual({
      description: "snow town taxi",
      amount: 180.5,
      currency: "CNY",
      paidBy: "Shuoan",
    });
    expect(tryParseSimpleAdd("changi grab 45 SGD", members, "Shuoan", "CNY")).toEqual({
      description: "changi grab",
      amount: 45,
      currency: "SGD",
      paidBy: "Shuoan",
    });
    expect(tryParseSimpleAdd("dumplings ¥88", members, "Shuoan", "CNY")).toEqual({
      description: "dumplings",
      amount: 88,
      currency: "CNY",
      paidBy: "Shuoan",
    });

    // Complex cases must return null so the bot calls Gemini
    expect(tryParseSimpleAdd("hotpot 240 except Joey", members, "Shuoan", "CNY")).toBeNull();
    expect(tryParseSimpleAdd("Keith paid hotpot 240", members, "Shuoan", "CNY")).toBeNull();
    expect(tryParseSimpleAdd("240 CNY / 44.80 SGD hotpot", members, "Shuoan", "CNY")).toBeNull();
    expect(tryParseSimpleAdd("hotpot 240", members, undefined, "CNY")).toBeNull();
  });

  it("skips Gemini for `/add hotpot 250` and calls Gemini for `/add hotpot 250 except Joey`", async () => {
    process.env.TELEGRAM_ALLOWED_HANDLES = "@leeshuoan";
    const store = createMemoryStore();
    const { api, sent } = makeMockTelegram();

    const group: TricountGroup = {
      key: "tFastPath12345",
      id: 404,
      title: "Harbin’27",
      description: null,
      currency: "SGD",
      members,
      memberUuids: {
        "Pei Ming": "u1",
        "Wei Khiang": "u2",
        Shuoan: "u3",
        Keith: "u4",
        Joey: "u5",
      },
      entries: [],
    };

    const tricount = {
      getTricount: vi.fn(async () => group),
      createExpense: vi.fn(),
      createReimbursement: vi.fn(),
      deleteEntry: vi.fn(),
    } as unknown as TricountClient;

    const parseMock = vi.fn(async (): Promise<ParsedTransaction> => ({
      kind: "expense",
      description: "hotpot",
      amount: 200,
      currency: "CNY",
      paidBy: "Shuoan",
      splitMode: "equal",
      splitAmong: ["Pei Ming", "Wei Khiang", "Shuoan", "Keith"],
    }));

    const bot = new TricountBot({
      telegram: api,
      tricount,
      parser: { parse: parseMock },
      store,
    });

    await store.saveChatConfig(-1001, {
      tricountKey: "tFastPath12345",
      tricountTitle: "Harbin’27",
      tricountCurrency: "SGD",
      defaultInputCurrency: "CNY",
      customRates: { "CNY->SGD": 0.2 },
      memberMap: {},
    });

    // Simple `/add hotpot 250` -> skips Gemini completely
    await bot.handleUpdate({
      update_id: 20,
      message: {
        message_id: 20,
        chat: { id: -1001, type: "supergroup" },
        from: { id: 42, first_name: "Shuoan", username: "leeshuoan" },
        date: 20,
        text: "/add hotpot 250",
      },
    });
    expect(parseMock).not.toHaveBeenCalled();
    expect(sent[sent.length - 1].text).toContain("Paid by: <b>Shuoan</b>");
    expect(sent[sent.length - 1].text).toContain("CNY 250.00");
    for (const m of members) {
      expect(sent[sent.length - 1].text).toContain(`${m}: CNY 50.00 (SGD 10.00)`);
    }

    // Complex `/add hotpot 200 except Joey` -> calls Gemini
    await bot.handleUpdate({
      update_id: 21,
      message: {
        message_id: 21,
        chat: { id: -1001, type: "supergroup" },
        from: { id: 42, first_name: "Shuoan", username: "leeshuoan" },
        date: 21,
        text: "/add hotpot 200 except Joey",
      },
    });
    expect(parseMock).toHaveBeenCalledTimes(1);
    expect(sent[sent.length - 1].text).not.toContain("Joey:");
  });
});

describe("/map batch mapping & group co-membership authorization", () => {
  const members = ["Pei Ming", "Wei Khiang", "Shuoan", "Keith", "Joey"];

  it("allows one person to batch-map everyone with /map and lets group friends use /add without being in TELEGRAM_ALLOWED_HANDLES", async () => {
    // Only Shuoan is in TELEGRAM_ALLOWED_HANDLES!
    process.env.TELEGRAM_ALLOWED_HANDLES = "@leeshuoan";

    const store = createMemoryStore();
    // Shuoan (id 42) is a member of group -1001, NOT a member of group -9999
    const { api, sent, edited } = makeMockTelegram({
      "-1001:42": "member",
      "-9999:42": "left",
    });

    const harbinGroup: TricountGroup = {
      key: "tHarbinMap1234",
      id: 505,
      title: "Harbin’27",
      description: null,
      currency: "SGD",
      members,
      memberUuids: {
        "Pei Ming": "u1",
        "Wei Khiang": "u2",
        Shuoan: "u3",
        Keith: "u4",
        Joey: "u5",
      },
      entries: [],
    };

    const createExpenseMock = vi.fn(async () => 9001);
    const tricount = {
      getTricount: vi.fn(async () => harbinGroup),
      createExpense: createExpenseMock,
      createReimbursement: vi.fn(),
      deleteEntry: vi.fn(),
    } as unknown as TricountClient;

    const parseMock = vi.fn();
    const bot = new TricountBot({
      telegram: api,
      tricount,
      parser: { parse: parseMock },
      store,
    });

    // 1. Shuoan DMs bot once -> bot records Shuoan's numeric ID (42)
    await bot.handleUpdate({
      update_id: 1,
      message: {
        message_id: 1,
        chat: { id: 42, type: "private" },
        from: { id: 42, first_name: "Shuoan", username: "leeshuoan" },
        date: 1,
        text: "/help",
      },
    });
    expect(await store.getKnownAllowedUserIds()).toEqual([42]);

    // 2. Keith (NOT in TELEGRAM_ALLOWED_HANDLES) tries to DM the bot -> BLOCKED
    await bot.handleUpdate({
      update_id: 2,
      message: {
        message_id: 2,
        chat: { id: 77, type: "private" },
        from: { id: 77, first_name: "K", username: "keith_handle" },
        date: 2,
        text: "/help",
      },
    });
    expect(sent[sent.length - 1].text).toContain("Access Restricted");

    // 3. Keith tries in a random group (-9999) WITHOUT Shuoan -> BLOCKED
    await bot.handleUpdate({
      update_id: 3,
      message: {
        message_id: 3,
        chat: { id: -9999, type: "supergroup" },
        from: { id: 77, first_name: "K", username: "keith_handle" },
        date: 3,
        text: "/help",
      },
    });
    expect(sent[sent.length - 1].text).toContain("Access Restricted");

    // 4. In Harbin'27 (-1001, where Shuoan IS a member), Keith runs /settricount BEFORE Shuoan even speaks -> ALLOWED via getChatMember!
    await bot.handleUpdate({
      update_id: 4,
      message: {
        message_id: 4,
        chat: { id: -1001, type: "supergroup" },
        from: { id: 77, first_name: "K", username: "keith_handle" },
        date: 4,
        text: "/settricount https://tricount.com/tHarbinMap1234",
      },
    });
    expect(sent[sent.length - 1].text).toContain("Linked this chat to <b>Harbin’27</b>");

    // 5. Shuoan batch-maps everyone in ONE `/map` command (multi-line) + sets custom FX rate
    await bot.handleUpdate({
      update_id: 5,
      message: {
        message_id: 5,
        chat: { id: -1001, type: "supergroup" },
        from: { id: 42, first_name: "Shuoan", username: "leeshuoan" },
        date: 5,
        text: "/map\n@leeshuoan Shuoan\n@keith_handle Keith\n@wk_sg Wei Khiang",
      },
    });
    expect(sent[sent.length - 1].text).toContain("Updated mappings");
    expect(sent[sent.length - 1].text).toContain("@keith_handle");
    expect(sent[sent.length - 1].text).toContain("Wei Khiang");

    await bot.handleUpdate({
      update_id: 6,
      message: {
        message_id: 6,
        chat: { id: -1001, type: "supergroup" },
        from: { id: 42, first_name: "Shuoan", username: "leeshuoan" },
        date: 6,
        text: "/setrate 0.2",
      },
    });

    // 6. Now Keith (display name "K", mapped via @keith_handle) runs `/add taxi 100` -> skips AI, resolves Keith as payer!
    await bot.handleUpdate({
      update_id: 7,
      message: {
        message_id: 7,
        chat: { id: -1001, type: "supergroup" },
        from: { id: 77, first_name: "K", username: "keith_handle" },
        date: 7,
        text: "/add taxi 100",
      },
    });
    expect(parseMock).not.toHaveBeenCalled();
    const preview = sent[sent.length - 1];
    expect(preview.text).toContain("Paid by: <b>Keith</b>");
    expect(preview.text).toContain("CNY 100.00");

    // 7. Keith taps Confirm -> ALLOWED in authorized group and saves to Tricount!
    const confirmData = preview.markup!.inline_keyboard[0][0].callback_data!;
    await bot.handleUpdate({
      update_id: 8,
      callback_query: {
        id: "cb-keith",
        from: { id: 77, first_name: "K", username: "keith_handle" },
        data: confirmData,
        message: { message_id: sent.length, chat: { id: -1001, type: "supergroup" }, date: 8 },
      },
    });
    expect(createExpenseMock).toHaveBeenCalledWith(
      expect.objectContaining({ paidBy: "Keith", description: "taxi", inputAmount: 100 })
    );
    expect(edited[0].text).toContain("Saved to Tricount!");

    // 8. Replying to a user without a @username with `/map Joey` maps them by numeric ID!
    await bot.handleUpdate({
      update_id: 9,
      message: {
        message_id: 9,
        chat: { id: -1001, type: "supergroup" },
        from: { id: 42, first_name: "Shuoan", username: "leeshuoan" },
        date: 9,
        text: "/map Joey",
        reply_to_message: {
          message_id: 8,
          chat: { id: -1001, type: "supergroup" },
          from: { id: 888, first_name: "J" },
          date: 8,
          text: "hello",
        },
      },
    });
    const cfg = await store.getChatConfig(-1001);
    expect(cfg.memberMap["888"]).toBe("Joey");
  });

  it("auto-deletes both the bot saved/cancelled message and the user's /add message in groups, but keeps DM messages", async () => {
    process.env.TELEGRAM_ALLOWED_HANDLES = "@leeshuoan";
    const store = createMemoryStore();
    const { api, sent, deleted } = makeMockTelegram({ "-1001:42": "member" });
    const bgTasks: Promise<unknown>[] = [];

    const group: TricountGroup = {
      key: "tCleanup123456",
      id: 606,
      title: "Harbin’27",
      description: null,
      currency: "SGD",
      members,
      memberUuids: {
        "Pei Ming": "u1",
        "Wei Khiang": "u2",
        Shuoan: "u3",
        Keith: "u4",
        Joey: "u5",
      },
      entries: [],
    };

    const tricount = {
      getTricount: vi.fn(async () => group),
      createExpense: vi.fn(async () => 4321),
      createReimbursement: vi.fn(),
      deleteEntry: vi.fn(),
    } as unknown as TricountClient;

    const bot = new TricountBot({
      telegram: api,
      tricount,
      parser: { parse: vi.fn() },
      store,
      groupAutoDeleteDelayMs: 0,
      scheduleBackground: (t) => bgTasks.push(t),
    });

    await store.saveChatConfig(-1001, {
      tricountKey: "tCleanup123456",
      tricountTitle: "Harbin’27",
      tricountCurrency: "SGD",
      defaultInputCurrency: "CNY",
      customRates: { "CNY->SGD": 0.2 },
      memberMap: {},
    });

    // User sends `/add hotpot 100` (message_id: 500) in group -> bot replies with preview (message_id: 1)
    await bot.handleUpdate({
      update_id: 100,
      message: {
        message_id: 500,
        chat: { id: -1001, type: "supergroup" },
        from: { id: 42, first_name: "Shuoan", username: "leeshuoan" },
        date: 100,
        text: "/add hotpot 100",
      },
    });
    const confirmData = sent[sent.length - 1].markup!.inline_keyboard[0][0].callback_data!;

    // Confirm -> schedules deletion of both bot message (1) and user /add message (500)
    await bot.handleUpdate({
      update_id: 101,
      callback_query: {
        id: "cb-clean",
        from: { id: 42, first_name: "Shuoan", username: "leeshuoan" },
        data: confirmData,
        message: { message_id: 1, chat: { id: -1001, type: "supergroup" }, date: 101 },
      },
    });

    await Promise.all(bgTasks);
    expect(deleted).toEqual(
      expect.arrayContaining([
        { chatId: -1001, messageId: 1 },
        { chatId: -1001, messageId: 500 },
      ])
    );

    // DM should NOT schedule auto-deletion
    const deletedCountBeforeDm = deleted.length;
    await store.saveChatConfig(42, {
      tricountKey: "tCleanup123456",
      tricountTitle: "Harbin’27",
      tricountCurrency: "SGD",
      defaultInputCurrency: "CNY",
      customRates: { "CNY->SGD": 0.2 },
      memberMap: {},
    });
    await bot.handleUpdate({
      update_id: 102,
      message: {
        message_id: 600,
        chat: { id: 42, type: "private" },
        from: { id: 42, first_name: "Shuoan", username: "leeshuoan" },
        date: 102,
        text: "/add coffee 25",
      },
    });
    const dmConfirm = sent[sent.length - 1].markup!.inline_keyboard[0][0].callback_data!;
    await bot.handleUpdate({
      update_id: 103,
      callback_query: {
        id: "cb-dm",
        from: { id: 42, first_name: "Shuoan", username: "leeshuoan" },
        data: dmConfirm,
        message: { message_id: 2, chat: { id: 42, type: "private" }, date: 103 },
      },
    });
    await Promise.all(bgTasks);
    expect(deleted.length).toBe(deletedCountBeforeDm);
  });
});

import { parseFxArgs } from "../src/fx.js";
import { computeSplitAllocations } from "../src/split.js";
import {
  computeTripStats,
  formatTodayStatsHtml,
  formatTripStatsHtml,
} from "../src/stats.js";

describe("Language-agnostic /fx converter, /stats & /today, and 4-mode split engine", () => {
  it("parses /fx arguments flexibly across currencies, symbols, and pairs", () => {
    expect(parseFxArgs("", "CNY", "SGD")).toEqual({ mode: "table", from: "CNY", to: "SGD" });
    expect(parseFxArgs("380", "CNY", "SGD")).toEqual({
      mode: "convert",
      amount: 380,
      from: "CNY",
      to: "SGD",
    });
    expect(parseFxArgs("3,500 JPY", "CNY", "SGD")).toEqual({
      mode: "convert",
      amount: 3500,
      from: "JPY",
      to: "SGD",
    });
    expect(parseFxArgs("€45.50", "JPY", "SGD")).toEqual({
      mode: "convert",
      amount: 45.5,
      from: "EUR",
      to: "SGD",
    });
    // Smart flip when typing base currency explicitly
    expect(parseFxArgs("50 SGD", "CNY", "SGD")).toEqual({
      mode: "convert",
      amount: 50,
      from: "SGD",
      to: "CNY",
    });
    expect(parseFxArgs("100 USD to EUR", "CNY", "SGD")).toEqual({
      mode: "convert",
      amount: 100,
      from: "USD",
      to: "EUR",
    });
    expect(parseFxArgs("JPY", "CNY", "SGD")).toEqual({
      mode: "table",
      from: "JPY",
      to: "SGD",
    });
  });

  it("computes trip spending stats excluding reimbursements and ranks categories & payers", () => {
    const group: TricountGroup = {
      key: "tStatsKey1234",
      id: 7,
      title: "Tokyo Trip",
      description: null,
      currency: "SGD",
      members: ["Shuoan", "Keith", "Joey"],
      memberUuids: { Shuoan: "u1", Keith: "u2", Joey: "u3" },
      entries: [
        {
          id: 1,
          description: "Ramen dinner",
          date: "2026-12-20",
          paidBy: "Shuoan",
          amount: 4500,
          currency: "JPY",
          amountRegistry: 45,
          registryCurrency: "SGD",
          exchangeRate: 0.01,
          type: "NORMAL",
          category: "FOOD_AND_DRINK",
          allocations: [
            { member: "Shuoan", amount: 15, currency: "SGD" },
            { member: "Keith", amount: 15, currency: "SGD" },
            { member: "Joey", amount: 15, currency: "SGD" },
          ],
        },
        {
          id: 2,
          description: "Shinkansen",
          date: "2026-12-22",
          paidBy: "Keith",
          amount: 180,
          currency: "SGD",
          amountRegistry: 180,
          registryCurrency: "SGD",
          exchangeRate: 1,
          type: "NORMAL",
          category: "TRANSPORT",
          allocations: [
            { member: "Shuoan", amount: 60, currency: "SGD" },
            { member: "Keith", amount: 60, currency: "SGD" },
            { member: "Joey", amount: 60, currency: "SGD" },
          ],
        },
        {
          id: 3,
          description: "Reimbursement",
          date: "2026-12-22",
          paidBy: "Joey",
          amount: 50,
          currency: "SGD",
          amountRegistry: 50,
          registryCurrency: "SGD",
          exchangeRate: 1,
          type: "BALANCE",
          category: "OTHER",
          allocations: [{ member: "Keith", amount: 50, currency: "SGD" }],
        },
      ],
    };

    const stats = computeTripStats(group, "2026-12-22");
    expect(stats.totalSpent).toBe(225);
    expect(stats.expenseCount).toBe(2);
    expect(stats.reimbursementCount).toBe(1);
    expect(stats.spanDays).toBe(3); // Dec 20 -> Dec 22 inclusive
    expect(stats.activeDays).toBe(2);
    expect(stats.avgPerDay).toBe(75);
    expect(stats.avgPerPersonPerDay).toBe(25);
    expect(stats.todaySpent).toBe(180);
    expect(stats.todayCount).toBe(1);
    expect(stats.categories[0].category).toBe("TRANSPORT");
    expect(stats.categories[0].percent).toBe(80);
    expect(stats.members[0].member).toBe("Keith");
    expect(stats.members[0].paid).toBe(180);

    const statsHtml = formatTripStatsHtml(group, stats);
    expect(statsHtml).toContain("SGD 225.00");
    expect(statsHtml).toContain("Transport");
    expect(statsHtml).toContain("🥇 <b>Keith</b>");

    const todayHtml = formatTodayStatsHtml(group, stats);
    expect(todayHtml).toContain("SGD 180.00");
    expect(todayHtml).toContain("Shinkansen");
  });

  it("computes equal, percentage, exact, and itemized receipt splits with tax & discount proration", () => {
    const members = ["Shuoan", "Keith", "Joey"];

    // 1. Percentage split
    const pct = computeSplitAllocations({
      splitMode: "percentage",
      members,
      inputCurrency: "CNY",
      baseCurrency: "SGD",
      inputAmount: 1000,
      exchangeRate: 0.2,
      percentages: { Shuoan: 50, Keith: 30, Joey: 20 },
    });
    expect(pct.sharesInput).toEqual({ Shuoan: 500, Keith: 300, Joey: 200 });
    expect(pct.sharesBase).toEqual({ Shuoan: 100, Keith: 60, Joey: 40 });

    expect(() =>
      computeSplitAllocations({
        splitMode: "percentage",
        members,
        inputCurrency: "CNY",
        baseCurrency: "SGD",
        inputAmount: 100,
        exchangeRate: 0.2,
        percentages: { Shuoan: 50, Keith: 30 },
      })
    ).toThrow(/100%/);

    // 2. Exact split
    const exact = computeSplitAllocations({
      splitMode: "exact",
      members,
      inputCurrency: "EUR",
      baseCurrency: "SGD",
      inputAmount: 100,
      exchangeRate: 1.45,
      exactAmounts: { Shuoan: 40, Keith: 60 },
    });
    expect(exact.sharesInput).toEqual({ Shuoan: 40, Keith: 60 });
    expect(exact.sharesBase).toEqual({ Shuoan: 58, Keith: 87 });

    // 3. Itemized "who ate what" split with tax/service charge + discount in JPY -> SGD
    const itemized = computeSplitAllocations({
      splitMode: "items",
      members,
      inputCurrency: "JPY",
      baseCurrency: "SGD",
      exchangeRate: 0.01,
      items: [
        { name: "Ramen", amount: 1000, participants: ["Shuoan"] },
        { name: "Sushi", amount: 1400, participants: ["Keith"] },
        { name: "Shared Gyoza", amount: 600, participants: ["Shuoan", "Keith"] },
      ],
      taxAndService: 600,
      discount: 300,
    });
    expect(itemized.inputAmount).toBe(3300);
    expect(itemized.baseAmount).toBe(33);
    expect(itemized.sharesInput).toEqual({ Shuoan: 1430, Keith: 1870 });
    expect(itemized.sharesBase).toEqual({ Shuoan: 14.3, Keith: 18.7 });
  });

  it("handles /fx, /stats, and /today commands end-to-end in TricountBot", async () => {
    const origHandles = process.env.TELEGRAM_ALLOWED_HANDLES;
    process.env.TELEGRAM_ALLOWED_HANDLES = "@leeshuoan";

    try {
      const store = createMemoryStore();
      await store.saveChatConfig(42, {
        tricountKey: "tStatsBot12345",
        tricountTitle: "Seoul Trip",
        tricountCurrency: "SGD",
        defaultInputCurrency: "KRW",
        customRates: { "KRW->SGD": 0.001 },
        memberMap: { "42": "Shuoan" },
      });

      const { api, sent } = makeMockTelegram();
      const mockTricount = {
        getTricount: async () => ({
          key: "tStatsBot12345",
          id: 9,
          title: "Seoul Trip",
          description: null,
          currency: "SGD",
          members: ["Shuoan", "Keith"],
          memberUuids: { Shuoan: "u1", Keith: "u2" },
          entries: [
            {
              id: 10,
              description: "KBBQ",
              date: "2026-12-23",
              paidBy: "Shuoan",
              amount: 80000,
              currency: "KRW",
              amountRegistry: 80,
              registryCurrency: "SGD",
              exchangeRate: 0.001,
              type: "NORMAL",
              category: "FOOD_AND_DRINK",
              allocations: [
                { member: "Shuoan", amount: 40, currency: "SGD" },
                { member: "Keith", amount: 40, currency: "SGD" },
              ],
            },
          ],
        }),
      } as unknown as TricountClient;

      const bot = new TricountBot({
        telegram: api,
        tricount: mockTricount,
        parser: { parse: async () => { throw new Error("AI should not be called"); } },
        store,
      });

      // /fx 38000 uses custom KRW->SGD rate (0 AI calls)
      await bot.handleUpdate({
        update_id: 201,
        message: {
          message_id: 1,
          chat: { id: 42, type: "private" },
          from: { id: 42, first_name: "Shuoan", username: "leeshuoan" },
          date: 201,
          text: "/fx 38000",
        },
      });
      expect(sent[sent.length - 1].text).toContain("38000 KRW ≈ 38.00 SGD");
      expect(sent[sent.length - 1].text).toContain("custom rate");

      // /stats shows category breakdown & top cash fronter
      await bot.handleUpdate({
        update_id: 202,
        message: {
          message_id: 2,
          chat: { id: 42, type: "private" },
          from: { id: 42, first_name: "Shuoan", username: "leeshuoan" },
          date: 202,
          text: "/stats",
        },
      });
      expect(sent[sent.length - 1].text).toContain("Trip Stats — Seoul Trip");
      expect(sent[sent.length - 1].text).toContain("Food &amp; Drink");
      expect(sent[sent.length - 1].text).toContain("🥇 <b>Shuoan</b>");

      // /today shows today's spend or fallback cleanly
      await bot.handleUpdate({
        update_id: 203,
        message: {
          message_id: 3,
          chat: { id: 42, type: "private" },
          from: { id: 42, first_name: "Shuoan", username: "leeshuoan" },
          date: 203,
          text: "/today",
        },
      });
      expect(sent[sent.length - 1].text).toContain("Today's Spend — Seoul Trip");
    } finally {
      if (origHandles === undefined) delete process.env.TELEGRAM_ALLOWED_HANDLES;
      else process.env.TELEGRAM_ALLOWED_HANDLES = origHandles;
    }
  });
});
