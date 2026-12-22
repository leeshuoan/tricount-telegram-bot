import { createHmac, timingSafeEqual } from "node:crypto";
import { getAllowedTelegramSet, isTelegramUserAllowed } from "./whitelist.js";

export interface TelegramWebAppUser {
  id: number;
  first_name: string;
  last_name?: string;
  username?: string;
}

export interface VerifiedWebAppContext {
  user: TelegramWebAppUser;
  startParam?: string;
}

/**
 * Cryptographically verifies Telegram Mini App `initData` per official Telegram spec:
 * https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
 */
export function verifyTelegramInitData(
  initData: string,
  botToken: string,
  maxAgeSeconds = 86400
): VerifiedWebAppContext | null {
  if (!initData || !botToken) return null;

  try {
    const params = new URLSearchParams(initData);
    const hash = params.get("hash");
    if (!hash || !/^[0-9a-f]+$/i.test(hash)) return null;

    const authDate = Number(params.get("auth_date") ?? "0");
    const nowSec = Math.floor(Date.now() / 1000);
    if (!authDate || Math.abs(nowSec - authDate) > maxAgeSeconds) {
      return null;
    }

    const entries: string[] = [];
    params.forEach((value, key) => {
      if (key !== "hash") {
        entries.push(`${key}=${value}`);
      }
    });
    entries.sort();
    const dataCheckString = entries.join("\n");

    const secretKey = createHmac("sha256", "WebAppData").update(botToken).digest();
    const calculatedHash = createHmac("sha256", secretKey)
      .update(dataCheckString)
      .digest("hex");

    const hashBuf = Buffer.from(hash, "hex");
    const calcBuf = Buffer.from(calculatedHash, "hex");
    if (hashBuf.length !== calcBuf.length || !timingSafeEqual(hashBuf, calcBuf)) {
      return null;
    }

    const userJson = params.get("user");
    if (!userJson) return null;
    const user = JSON.parse(userJson) as TelegramWebAppUser;
    if (!user?.id) return null;

    const startParam = params.get("start_param") ?? undefined;
    return { user, startParam };
  } catch {
    return null;
  }
}

export interface ParsedStartParam {
  chatId?: number;
  tricountKey?: string;
}

/**
 * Encodes a Telegram chat ID into a Telegram-safe `startapp` parameter (A-Z, a-z, 0-9, _, -).
 * Group IDs are negative (e.g. -100123456), encoded as `chat_n100123456`.
 */
export function encodeChatStartParam(chatId: number): string {
  return chatId < 0 ? `chat_n${Math.abs(chatId)}` : `chat_${chatId}`;
}

export function parseStartParam(raw?: string | null): ParsedStartParam {
  if (!raw) return {};
  const trimmed = raw.trim();
  const negMatch = trimmed.match(/^chat_n(\d+)$/);
  if (negMatch) return { chatId: -Number(negMatch[1]) };
  const posMatch = trimmed.match(/^chat_(-?\d+)$/);
  if (posMatch) return { chatId: Number(posMatch[1]) };
  const keyMatch = trimmed.match(/^key_([A-Za-z0-9]{10,40})$/);
  if (keyMatch) return { tricountKey: keyMatch[1] };
  return {};
}

export type WebAppSignatureResult =
  | { ok: true; context: VerifiedWebAppContext; isDirectAllowed: boolean; envEmpty: boolean }
  | { ok: false; status: number; error: string };

export function verifyWebAppSignature(
  initDataHeader: string | undefined
): WebAppSignatureResult {
  const botToken = (process.env.TELEGRAM_BOT_TOKEN ?? "").trim();
  if (!botToken) {
    return { ok: false, status: 500, error: "Server missing TELEGRAM_BOT_TOKEN." };
  }
  if (!initDataHeader) {
    return {
      ok: false,
      status: 401,
      error: "Telegram authentication required. Open this app inside Telegram.",
    };
  }

  const verified = verifyTelegramInitData(initDataHeader, botToken);
  if (!verified) {
    return {
      ok: false,
      status: 401,
      error: "Invalid or expired Telegram session. Please reopen from Telegram.",
    };
  }

  const allowedSet = getAllowedTelegramSet();
  return {
    ok: true,
    context: verified,
    isDirectAllowed: isTelegramUserAllowed(verified.user, allowedSet),
    envEmpty: allowedSet.size === 0,
  };
}

export type WebAppAuthResult =
  | { ok: true; context: VerifiedWebAppContext }
  | { ok: false; status: number; error: string };

export function authenticateWebAppRequest(initDataHeader: string | undefined): WebAppAuthResult {
  const sig = verifyWebAppSignature(initDataHeader);
  if (!sig.ok) return sig;

  if (!sig.isDirectAllowed) {
    const label = sig.context.user.username
      ? `@${sig.context.user.username}`
      : `ID ${sig.context.user.id}`;
    return {
      ok: false,
      status: 403,
      error: sig.envEmpty
        ? "Access restricted: TELEGRAM_ALLOWED_HANDLES is not configured."
        : `Access restricted: ${label} is not in TELEGRAM_ALLOWED_HANDLES.`,
    };
  }

  return { ok: true, context: sig.context };
}
