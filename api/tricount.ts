import type { VercelRequest, VercelResponse } from "@vercel/node";
import { resolveSenderMember } from "../src/bot.js";
import { resolveExchangeRate } from "../src/fx.js";
import { defaultChatConfig, getStore } from "../src/store.js";
import { isActiveChatMember, TelegramClient } from "../src/telegram.js";
import {
  computeBalances,
  computeSettlements,
  decimalsForCurrency,
  matchMember,
  parseTricountKey,
  splitAmountExact,
  TricountClient,
} from "../src/tricount.js";
import type { ChatConfig } from "../src/types.js";
import { parseStartParam, verifyWebAppSignature } from "../src/webapp-auth.js";
import { isGroupAuthorized } from "../src/whitelist.js";

function firstString(val: string | string[] | undefined): string | undefined {
  return Array.isArray(val) ? val[0] : val;
}

function todaySingaporeYmd(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Singapore",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

async function resolveTarget(
  store: ReturnType<typeof getStore>,
  params: {
    chatIdParam?: string | number;
    keyParam?: string;
    startParam?: string;
    allowFallbackToAnyLinked: boolean;
  }
): Promise<{ chatId: number | null; config: ChatConfig; tricountKey: string | null }> {
  const fromStart = parseStartParam(params.startParam);
  const explicitKey = params.keyParam?.trim() || fromStart.tricountKey;
  const rawChatId =
    params.chatIdParam !== undefined && params.chatIdParam !== ""
      ? Number(params.chatIdParam)
      : fromStart.chatId;

  if (rawChatId !== undefined && Number.isFinite(rawChatId)) {
    const config = await store.getChatConfig(rawChatId);
    const key = explicitKey ? parseTricountKey(explicitKey) : config.tricountKey ?? null;
    return { chatId: rawChatId, config, tricountKey: key };
  }

  if (explicitKey) {
    const key = parseTricountKey(explicitKey);
    const linked = await store.listLinkedChats();
    const match = linked.find((c) => c.tricountKey === key);
    if (match) {
      const config = await store.getChatConfig(match.chatId);
      return { chatId: match.chatId, config, tricountKey: key };
    }
    return { chatId: null, config: defaultChatConfig(), tricountKey: key };
  }

  if (params.allowFallbackToAnyLinked) {
    const linked = await store.listLinkedChats();
    if (linked.length > 0) {
      const first = linked[0];
      const config = await store.getChatConfig(first.chatId);
      return { chatId: first.chatId, config, tricountKey: first.tricountKey };
    }
    const fallback = defaultChatConfig();
    return { chatId: null, config: fallback, tricountKey: fallback.tricountKey ?? null };
  }

  return { chatId: null, config: defaultChatConfig(), tricountKey: null };
}

async function authorizeGroupMemberForWebApp(
  chatId: number | null,
  viewerUserId: number,
  telegram: TelegramClient,
  store: ReturnType<typeof getStore>
): Promise<boolean> {
  // Telegram group/supergroup chat IDs are negative
  if (chatId === null || chatId >= 0) return false;
  const groupOk = await isGroupAuthorized(chatId, telegram, store);
  if (!groupOk) return false;
  const membership = await telegram.getChatMember(chatId, viewerUserId);
  return isActiveChatMember(membership);
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader("Cache-Control", "no-store");

  const initDataHeader = firstString(req.headers["x-telegram-init-data"]);
  const sig = verifyWebAppSignature(initDataHeader);
  if (!sig.ok) {
    res.status(sig.status).json({ ok: false, error: sig.error });
    return;
  }

  const store = getStore();
  const telegram = new TelegramClient((process.env.TELEGRAM_BOT_TOKEN || "").trim());
  const tricount = new TricountClient(store);

  if (sig.isDirectAllowed) {
    await store.recordAllowedUserId(sig.context.user.id);
  }

  try {
    if (req.method === "GET") {
      const chatIdParam = firstString(req.query.chatId);
      const keyParam = firstString(req.query.key);
      const startParam = firstString(req.query.startParam) || sig.context.startParam;

      const [allLinkedChats, resolved] = await Promise.all([
        store.listLinkedChats(),
        resolveTarget(store, {
          chatIdParam,
          keyParam,
          startParam,
          allowFallbackToAnyLinked: sig.isDirectAllowed,
        }),
      ]);

      if (!sig.isDirectAllowed) {
        const groupMemberOk = await authorizeGroupMemberForWebApp(
          resolved.chatId,
          sig.context.user.id,
          telegram,
          store
        );
        if (!groupMemberOk) {
          const label = sig.context.user.username
            ? `@${sig.context.user.username}`
            : `ID ${sig.context.user.id}`;
          res.status(403).json({
            ok: false,
            error: sig.envEmpty
              ? "Access restricted: TELEGRAM_ALLOWED_HANDLES is not configured."
              : `Access restricted: ${label} is not in TELEGRAM_ALLOWED_HANDLES (open the UI from a group shared with an allowed user).`,
          });
          return;
        }
      }

      const visibleLinkedChats = sig.isDirectAllowed
        ? allLinkedChats
        : allLinkedChats.filter((c) => c.chatId === resolved.chatId);

      if (!resolved.tricountKey) {
        res.status(200).json({
          ok: true,
          linked: false,
          linkedChats: visibleLinkedChats,
          viewer: sig.context.user,
        });
        return;
      }

      const group = await tricount.getTricount(resolved.tricountKey);
      const balances = computeBalances(group);
      const settlements = computeSettlements(group);
      const totalSpent = Number(
        group.entries
          .filter((e) => e.type !== "BALANCE")
          .reduce((sum, e) => sum + e.amountRegistry, 0)
          .toFixed(decimalsForCurrency(group.currency))
      );

      let activeRate: { rate: number; source: "same" | "custom" | "live"; from: string; to: string } | null =
        null;
      try {
        activeRate = await resolveExchangeRate(
          resolved.config.defaultInputCurrency,
          group.currency,
          resolved.config.customRates
        );
      } catch {
        activeRate = null;
      }

      const myMember = resolveSenderMember(sig.context.user, resolved.config, group.members);

      res.status(200).json({
        ok: true,
        linked: true,
        viewer: {
          id: sig.context.user.id,
          username: sig.context.user.username ?? null,
          firstName: sig.context.user.first_name,
          memberName: myMember ?? null,
        },
        chat: {
          chatId: resolved.chatId,
          defaultInputCurrency: resolved.config.defaultInputCurrency,
          customRates: resolved.config.customRates,
        },
        activeRate,
        linkedChats: visibleLinkedChats,
        group: {
          key: group.key,
          title: group.title,
          currency: group.currency,
          members: group.members,
          totalSpent,
          balances,
          settlements,
          entries: [...group.entries].reverse(),
        },
      });
      return;
    }

    if (req.method === "POST") {
      const body = (typeof req.body === "string" ? JSON.parse(req.body) : req.body) as Record<
        string,
        any
      >;
      const action = body?.action;
      const resolved = await resolveTarget(store, {
        chatIdParam: body?.chatId,
        keyParam: body?.tricountKey,
        startParam: body?.startParam || sig.context.startParam,
        allowFallbackToAnyLinked: sig.isDirectAllowed,
      });

      if (!sig.isDirectAllowed) {
        const groupMemberOk = await authorizeGroupMemberForWebApp(
          resolved.chatId,
          sig.context.user.id,
          telegram,
          store
        );
        if (!groupMemberOk) {
          res.status(403).json({
            ok: false,
            error: "Access restricted: you must be in an authorized group to modify this Tricount.",
          });
          return;
        }
      }

      if (!resolved.tricountKey) {
        res.status(400).json({ ok: false, error: "No Tricount linked. Run /settricount in Telegram first." });
        return;
      }

      const group = await tricount.getTricount(resolved.tricountKey);
      const baseCur = group.currency.toUpperCase();

      if (action === "delete_entry") {
        const entryId = Number(body.entryId);
        if (!Number.isInteger(entryId) || entryId <= 0) {
          res.status(400).json({ ok: false, error: "Invalid entryId." });
          return;
        }
        await tricount.deleteEntry(group, entryId);
        res.status(200).json({ ok: true, deletedEntryId: entryId });
        return;
      }

      if (action === "create_reimbursement") {
        const fromMember = matchMember(String(body.fromMember ?? ""), group.members);
        const toMember = matchMember(String(body.toMember ?? ""), group.members);
        if (fromMember === toMember) {
          res.status(400).json({ ok: false, error: "Sender and receiver must be different." });
          return;
        }
        const amount = Number(body.amount);
        if (!Number.isFinite(amount) || amount <= 0) {
          res.status(400).json({ ok: false, error: "Amount must be a positive number." });
          return;
        }
        const inCur = String(body.currency || baseCur).toUpperCase();
        const fx = await resolveExchangeRate(inCur, baseCur, resolved.config.customRates);
        const baseAmount =
          inCur === baseCur
            ? amount
            : Number((amount * fx.rate).toFixed(decimalsForCurrency(baseCur)));

        const entryId = await tricount.createReimbursement({
          group,
          fromMember,
          toMember,
          description: String(body.description || "Reimbursement").trim() || "Reimbursement",
          inputCurrency: inCur,
          inputAmount: amount,
          baseAmount,
          exchangeRate: fx.rate,
          date: body.date ? String(body.date) : todaySingaporeYmd(),
        });
        res.status(200).json({ ok: true, entryId });
        return;
      }

      if (action === "create_expense") {
        const description = String(body.description ?? "").trim();
        if (!description) {
          res.status(400).json({ ok: false, error: "Description is required." });
          return;
        }
        const amount = Number(body.amount);
        if (!Number.isFinite(amount) || amount <= 0) {
          res.status(400).json({ ok: false, error: "Amount must be a positive number." });
          return;
        }
        const paidBy = matchMember(String(body.paidBy ?? ""), group.members);
        const inCur = String(
          body.currency || resolved.config.defaultInputCurrency || "CNY"
        ).toUpperCase();

        const fx = await resolveExchangeRate(inCur, baseCur, resolved.config.customRates);
        const baseAmount =
          inCur === baseCur
            ? amount
            : Number((amount * fx.rate).toFixed(decimalsForCurrency(baseCur)));

        const rawSplit: string[] =
          Array.isArray(body.splitAmong) && body.splitAmong.length > 0
            ? body.splitAmong.map((m: unknown) => matchMember(String(m), group.members))
            : [...group.members];
        const participants = [...new Set(rawSplit)];
        const weights = participants.map(() => 1);
        const inParts = splitAmountExact(amount, weights, inCur);
        const baseParts = splitAmountExact(baseAmount, weights, baseCur);

        const sharesInput: Record<string, number> = {};
        const sharesBase: Record<string, number> = {};
        participants.forEach((m, i) => {
          sharesInput[m] = inParts[i];
          sharesBase[m] = baseParts[i];
        });

        const entryId = await tricount.createExpense({
          group,
          description,
          paidBy,
          inputCurrency: inCur,
          inputAmount: amount,
          baseAmount,
          exchangeRate: fx.rate,
          sharesInput,
          sharesBase,
          category: body.category ? String(body.category) : undefined,
          date: body.date ? String(body.date) : todaySingaporeYmd(),
        });
        res.status(200).json({ ok: true, entryId });
        return;
      }

      res.status(400).json({ ok: false, error: `Unknown action "${String(action)}".` });
      return;
    }

    res.status(405).json({ ok: false, error: "Method not allowed" });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(500).json({ ok: false, error: message });
  }
}
