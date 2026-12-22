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

function makeMockTelegram() {
  const sent: Array<{ chatId: number; text: string; markup?: InlineKeyboardMarkup }> = [];
  const edited: Array<{ chatId: number; messageId: number; text: string }> = [];
  const callbackAnswers: Array<{ id: string; text?: string }> = [];
  const api: TelegramApi = {
    async getMe() {
      return { id: 999, is_bot: true, first_name: "TricountBot", username: "harbin_tricount_bot" };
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
    async answerCallbackQuery(id, text) {
      callbackAnswers.push({ id, text });
    },
    async downloadPhoto() {
      return { buffer: Buffer.from("fake-receipt-jpeg"), mimeType: "image/jpeg" };
    },
  };
  return { api, sent, edited, callbackAnswers };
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


