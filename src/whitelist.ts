import type { Store } from "./store.js";
import { isActiveChatMember, type TelegramApi } from "./telegram.js";

const VALID_TG_HANDLE_REGEX = /^[a-z0-9_]{3,32}$/;
const VALID_TG_ID_REGEX = /^\d{4,20}$/;
const GROUP_AUTH_CACHE_MS = 15 * 60 * 1000; // Re-verify allowed user presence every 15 minutes

export interface WhitelistUserRef {
  id?: number | null;
  username?: string | null;
}

export function normalizeTelegramIdentifier(raw: string): string | null {
  const cleaned = raw.trim().replace(/^@/, "").toLowerCase();
  if (!cleaned) return null;
  if (VALID_TG_HANDLE_REGEX.test(cleaned) || VALID_TG_ID_REGEX.test(cleaned)) {
    return cleaned;
  }
  return null;
}

/**
 * Parses `TELEGRAM_ALLOWED_HANDLES` from Vercel environment variables.
 * Supports comma- or space-separated @handles and/or numeric Telegram user IDs.
 * Returns an empty set when unset/blank (fail-closed: nobody is allowed until configured).
 */
export function getAllowedTelegramSet(
  rawEnv = process.env.TELEGRAM_ALLOWED_HANDLES ?? ""
): Set<string> {
  const entries = rawEnv
    .split(/[,\s]+/)
    .map((s) => normalizeTelegramIdentifier(s))
    .filter((x): x is string => Boolean(x));
  return new Set(entries);
}

export function getAllowedNumericIdsFromEnv(
  rawEnv = process.env.TELEGRAM_ALLOWED_HANDLES ?? ""
): number[] {
  const ids: number[] = [];
  for (const entry of getAllowedTelegramSet(rawEnv)) {
    if (VALID_TG_ID_REGEX.test(entry)) {
      ids.push(Number(entry));
    }
  }
  return ids;
}

/**
 * Strict env-only allowlist check (fail-closed):
 * Returns true if the user's Telegram @username or numeric ID is directly listed in
 * `TELEGRAM_ALLOWED_HANDLES`.
 */
export function isTelegramUserAllowed(
  user: WhitelistUserRef,
  allowedSet = getAllowedTelegramSet()
): boolean {
  if (allowedSet.size === 0) return false;

  if (user.username) {
    const handle = user.username.trim().replace(/^@/, "").toLowerCase();
    if (handle && allowedSet.has(handle)) return true;
  }
  if (user.id !== undefined && user.id !== null) {
    if (allowedSet.has(String(user.id))) return true;
  }
  return false;
}

/**
 * Checks whether a group chat has at least one allowed user (`TELEGRAM_ALLOWED_HANDLES`) as an
 * active member. Uses a 15-minute Redis cache per chat and verifies via Telegram `getChatMember`.
 */
export async function isGroupAuthorized(
  chatId: number,
  telegram: TelegramApi,
  store: Store,
  allowedSet = getAllowedTelegramSet()
): Promise<boolean> {
  if (allowedSet.size === 0) return false;

  const cfg = await store.getChatConfig(chatId);
  const now = Date.now();

  if (
    cfg.authorizedByUserId &&
    cfg.authorizedCheckedAt &&
    now - cfg.authorizedCheckedAt < GROUP_AUTH_CACHE_MS
  ) {
    return true;
  }

  // Candidate allowed numeric IDs: cached sponsor first, then env numeric IDs + previously seen allowed user IDs
  const candidateIds = new Set<number>();
  if (cfg.authorizedByUserId) candidateIds.add(cfg.authorizedByUserId);
  for (const id of getAllowedNumericIdsFromEnv()) candidateIds.add(id);
  for (const id of await store.getKnownAllowedUserIds()) candidateIds.add(id);

  for (const uid of candidateIds) {
    const member = await telegram.getChatMember(chatId, uid);
    if (isActiveChatMember(member)) {
      cfg.authorizedByUserId = uid;
      cfg.authorizedCheckedAt = now;
      await store.saveChatConfig(chatId, cfg);
      return true;
    }
  }

  // Sponsor is no longer in the group -> clear stale authorization
  if (cfg.authorizedByUserId) {
    delete cfg.authorizedByUserId;
    delete cfg.authorizedCheckedAt;
    await store.saveChatConfig(chatId, cfg);
  }
  return false;
}

/**
 * Authorizes a user in a given chat:
 * - Directly allowed users (`TELEGRAM_ALLOWED_HANDLES`) are always allowed; their numeric ID is
 *   recorded so groups they belong to can be verified, and if they message in a group, that group
 *   is immediately marked authorized.
 * - Any other user is allowed ONLY in a group chat that contains an allowed user.
 */
export async function isUserAuthorizedInChat(params: {
  user: WhitelistUserRef;
  chatId: number;
  isGroup: boolean;
  telegram: TelegramApi;
  store: Store;
  allowedSet?: Set<string>;
}): Promise<{ allowed: boolean; isDirectAllowed: boolean; envEmpty: boolean }> {
  const allowedSet = params.allowedSet ?? getAllowedTelegramSet();
  if (allowedSet.size === 0) {
    return { allowed: false, isDirectAllowed: false, envEmpty: true };
  }

  const isDirect = isTelegramUserAllowed(params.user, allowedSet);
  if (isDirect) {
    if (params.user.id !== undefined && params.user.id !== null) {
      await params.store.recordAllowedUserId(params.user.id);
      if (params.isGroup) {
        const cfg = await params.store.getChatConfig(params.chatId);
        const now = Date.now();
        if (
          cfg.authorizedByUserId !== params.user.id ||
          !cfg.authorizedCheckedAt ||
          now - cfg.authorizedCheckedAt >= GROUP_AUTH_CACHE_MS
        ) {
          cfg.authorizedByUserId = params.user.id;
          cfg.authorizedCheckedAt = now;
          await params.store.saveChatConfig(params.chatId, cfg);
        }
      }
    }
    return { allowed: true, isDirectAllowed: true, envEmpty: false };
  }

  if (!params.isGroup) {
    return { allowed: false, isDirectAllowed: false, envEmpty: false };
  }

  const groupOk = await isGroupAuthorized(params.chatId, params.telegram, params.store, allowedSet);
  return { allowed: groupOk, isDirectAllowed: false, envEmpty: false };
}
