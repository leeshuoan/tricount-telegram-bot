const VALID_TG_HANDLE_REGEX = /^[a-z0-9_]{3,32}$/;
const VALID_TG_ID_REGEX = /^\d{4,20}$/;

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

/**
 * Strict env-only allowlist check (fail-closed):
 * Only users whose Telegram @username or numeric ID is listed in `TELEGRAM_ALLOWED_HANDLES`
 * are permitted to use the bot.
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
