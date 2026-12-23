import { decimalsForCurrency, formatMoney } from "./tricount.js";
import type { TricountEntry, TricountGroup } from "./types.js";

export interface CategoryStat {
  category: string;
  label: string;
  emoji: string;
  amount: number;
  percent: number;
  count: number;
}

export interface MemberSpendStat {
  member: string;
  paid: number;
  consumed: number;
  expenseCount: number;
}

export interface TripStats {
  currency: string;
  totalSpent: number;
  expenseCount: number;
  reimbursementCount: number;
  memberCount: number;
  firstDate: string | null;
  lastDate: string | null;
  activeDays: number;
  spanDays: number;
  avgPerDay: number;
  avgPerPerson: number;
  avgPerPersonPerDay: number;
  todayDate: string;
  todaySpent: number;
  todayCount: number;
  todayEntries: TricountEntry[];
  todayPaidByMember: Record<string, number>;
  latestDate: string | null;
  latestDateSpent: number;
  latestDateCount: number;
  categories: CategoryStat[];
  members: MemberSpendStat[];
}

const CATEGORY_META: Record<string, { label: string; emoji: string }> = {
  FOOD_AND_DRINK: { label: "Food & Drink", emoji: "🍽️" },
  GROCERIES: { label: "Groceries", emoji: "🛒" },
  TRANSPORT: { label: "Transport", emoji: "🚕" },
  TRAVEL: { label: "Travel & Stay", emoji: "🏨" },
  ENTERTAINMENT: { label: "Entertainment", emoji: "🎟️" },
  SHOPPING: { label: "Shopping", emoji: "🛍️" },
  RENT_AND_UTILITIES: { label: "Stay & Utilities", emoji: "🏠" },
  HEALTHCARE: { label: "Healthcare", emoji: "💊" },
  INSURANCE: { label: "Insurance", emoji: "🛡️" },
  OTHER: { label: "Other", emoji: "📦" },
  UNCATEGORIZED: { label: "Other", emoji: "📦" },
};

export function normalizeCategoryKey(raw?: string): string {
  const key = (raw || "OTHER").trim().toUpperCase();
  if (key === "UNCATEGORIZED" || !key) return "OTHER";
  return key;
}

export function categoryMeta(raw?: string): { label: string; emoji: string } {
  const key = normalizeCategoryKey(raw);
  if (CATEGORY_META[key]) return CATEGORY_META[key];
  const nice = key
    .toLowerCase()
    .split(/[_\s]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
  return { label: nice || "Other", emoji: "🏷️" };
}

function roundCurrency(value: number, currency: string): number {
  const dec = decimalsForCurrency(currency);
  return Number((Math.abs(value) < Math.pow(10, -(dec + 1)) ? 0 : value).toFixed(dec));
}

function daysBetweenInclusive(firstYmd: string, lastYmd: string): number {
  const a = Date.parse(`${firstYmd}T00:00:00Z`);
  const b = Date.parse(`${lastYmd}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return 1;
  return Math.max(1, Math.round((b - a) / 86_400_000) + 1);
}

export function computeTripStats(group: TricountGroup, todayYmd: string): TripStats {
  const cur = group.currency.toUpperCase();
  const expenses = group.entries.filter((e) => e.type !== "BALANCE");
  const reimbursementCount = group.entries.length - expenses.length;
  const memberCount = Math.max(1, group.members.length);

  let totalSpent = 0;
  const dateSet = new Set<string>();
  const dateTotals = new Map<string, { amount: number; count: number }>();
  const categoryMap = new Map<string, { amount: number; count: number }>();
  const paidMap = new Map<string, { paid: number; count: number }>();
  const consumedMap = new Map<string, number>();

  for (const m of group.members) {
    paidMap.set(m, { paid: 0, count: 0 });
    consumedMap.set(m, 0);
  }

  const todayEntries: TricountEntry[] = [];
  const todayPaidByMember: Record<string, number> = {};
  let todaySpent = 0;

  for (const e of expenses) {
    const amt = Math.max(0, Number(e.amountRegistry) || 0);
    totalSpent += amt;

    if (e.date && /^\d{4}-\d{2}-\d{2}$/.test(e.date)) {
      dateSet.add(e.date);
      const prevDay = dateTotals.get(e.date) ?? { amount: 0, count: 0 };
      dateTotals.set(e.date, { amount: prevDay.amount + amt, count: prevDay.count + 1 });
    }

    if (e.date === todayYmd) {
      todayEntries.push(e);
      todaySpent += amt;
      todayPaidByMember[e.paidBy] = (todayPaidByMember[e.paidBy] ?? 0) + amt;
    }

    const catKey = normalizeCategoryKey(e.category);
    const prevCat = categoryMap.get(catKey) ?? { amount: 0, count: 0 };
    categoryMap.set(catKey, { amount: prevCat.amount + amt, count: prevCat.count + 1 });

    const prevPaid = paidMap.get(e.paidBy) ?? { paid: 0, count: 0 };
    paidMap.set(e.paidBy, { paid: prevPaid.paid + amt, count: prevPaid.count + 1 });

    const allInReg =
      e.allocations.length > 0 &&
      e.allocations.every((a) => a.currency.toUpperCase() === cur);
    const ratio = !allInReg && e.amount > 0 ? amt / e.amount : 1;
    for (const a of e.allocations) {
      const shareBase = allInReg ? a.amount : a.amount * ratio;
      consumedMap.set(a.member, (consumedMap.get(a.member) ?? 0) + Math.max(0, shareBase));
    }
  }

  const sortedDates = [...dateSet].sort();
  const firstDate = sortedDates.length > 0 ? sortedDates[0] : null;
  const lastDate = sortedDates.length > 0 ? sortedDates[sortedDates.length - 1] : null;
  const activeDays = sortedDates.length;
  const spanDays = firstDate && lastDate ? daysBetweenInclusive(firstDate, lastDate) : 0;
  const denomDays = Math.max(1, spanDays || activeDays || 1);

  const avgPerDay = expenses.length > 0 ? roundCurrency(totalSpent / denomDays, cur) : 0;
  const avgPerPerson = expenses.length > 0 ? roundCurrency(totalSpent / memberCount, cur) : 0;
  const avgPerPersonPerDay =
    expenses.length > 0 ? roundCurrency(totalSpent / denomDays / memberCount, cur) : 0;

  const categories: CategoryStat[] = [...categoryMap.entries()]
    .map(([category, info]) => {
      const meta = categoryMeta(category);
      const amount = roundCurrency(info.amount, cur);
      const percent = totalSpent > 0 ? Math.round((info.amount / totalSpent) * 100) : 0;
      return {
        category,
        label: meta.label,
        emoji: meta.emoji,
        amount,
        percent,
        count: info.count,
      };
    })
    .sort((a, b) => b.amount - a.amount);

  const memberNames = new Set<string>([
    ...group.members,
    ...paidMap.keys(),
    ...consumedMap.keys(),
  ]);
  const members: MemberSpendStat[] = [...memberNames]
    .map((member) => ({
      member,
      paid: roundCurrency(paidMap.get(member)?.paid ?? 0, cur),
      consumed: roundCurrency(consumedMap.get(member) ?? 0, cur),
      expenseCount: paidMap.get(member)?.count ?? 0,
    }))
    .sort((a, b) => b.paid - a.paid || b.consumed - a.consumed || a.member.localeCompare(b.member));

  const latestDayInfo = lastDate ? dateTotals.get(lastDate) : undefined;
  for (const [m, v] of Object.entries(todayPaidByMember)) {
    todayPaidByMember[m] = roundCurrency(v, cur);
  }

  return {
    currency: cur,
    totalSpent: roundCurrency(totalSpent, cur),
    expenseCount: expenses.length,
    reimbursementCount,
    memberCount: group.members.length,
    firstDate,
    lastDate,
    activeDays,
    spanDays,
    avgPerDay,
    avgPerPerson,
    avgPerPersonPerDay,
    todayDate: todayYmd,
    todaySpent: roundCurrency(todaySpent, cur),
    todayCount: todayEntries.length,
    todayEntries,
    todayPaidByMember,
    latestDate: lastDate,
    latestDateSpent: latestDayInfo ? roundCurrency(latestDayInfo.amount, cur) : 0,
    latestDateCount: latestDayInfo?.count ?? 0,
    categories,
    members,
  };
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function pctBar(percent: number): string {
  const filled = Math.max(0, Math.min(8, Math.round((percent / 100) * 8)));
  return "█".repeat(filled) + "░".repeat(8 - filled);
}

export function formatTripStatsHtml(group: TricountGroup, stats: TripStats): string {
  const cur = escapeHtml(stats.currency);

  if (stats.expenseCount === 0) {
    return (
      `<b>📊 Trip Stats — ${escapeHtml(group.title)}</b>\n` +
      `No expenses logged yet. Add one with <code>/add dinner 200</code> or in <code>/app</code>.`
    );
  }

  const lines: string[] = [
    `<b>📊 Trip Stats — ${escapeHtml(group.title)}</b>`,
    `• Total spent: <b>${cur} ${formatMoney(stats.totalSpent, stats.currency)}</b> (${stats.expenseCount} expense${stats.expenseCount === 1 ? "" : "s"})`,
    `• Today (${escapeHtml(stats.todayDate)}): <b>${cur} ${formatMoney(stats.todaySpent, stats.currency)}</b>${stats.todayCount > 0 ? ` (${stats.todayCount})` : ""}`,
  ];

  if (stats.firstDate && stats.lastDate) {
    const rangeLabel =
      stats.firstDate === stats.lastDate
        ? `${stats.firstDate} (1 day)`
        : `${stats.firstDate} → ${stats.lastDate} (${stats.spanDays}d, ${stats.activeDays} active)`;
    lines.push(`• Trip window: ${escapeHtml(rangeLabel)}`);
  }

  lines.push(
    `• Avg / day: <b>${cur} ${formatMoney(stats.avgPerDay, stats.currency)}</b> · Per person / day: <b>${cur} ${formatMoney(stats.avgPerPersonPerDay, stats.currency)}</b>`
  );

  if (stats.categories.length > 0) {
    lines.push(``, `<b>By category:</b>`);
    for (const c of stats.categories) {
      lines.push(
        `${c.emoji} ${escapeHtml(c.label)}: <b>${cur} ${formatMoney(c.amount, stats.currency)}</b> (${c.percent}%) <code>${pctBar(c.percent)}</code>`
      );
    }
  }

  lines.push(``, `<b>Who's fronting the most cash:</b>`);
  stats.members.forEach((m, idx) => {
    const medal = idx === 0 && m.paid > 0 ? "🥇 " : idx === 1 && m.paid > 0 ? "🥈 " : idx === 2 && m.paid > 0 ? "🥉 " : "• ";
    lines.push(
      `${medal}<b>${escapeHtml(m.member)}</b>: paid <b>${cur} ${formatMoney(m.paid, stats.currency)}</b> <i>(own share ${cur} ${formatMoney(m.consumed, stats.currency)})</i>`
    );
  });

  return lines.join("\n");
}

export function formatTodayStatsHtml(group: TricountGroup, stats: TripStats): string {
  const cur = escapeHtml(stats.currency);

  if (stats.todayCount === 0) {
    const fallback =
      stats.latestDate
        ? `\nLast spending day was <b>${escapeHtml(stats.latestDate)}</b>: <b>${cur} ${formatMoney(stats.latestDateSpent, stats.currency)}</b> (${stats.latestDateCount} expense${stats.latestDateCount === 1 ? "" : "s"}).`
        : "";
    return (
      `<b>📅 Today's Spend — ${escapeHtml(group.title)}</b> (${escapeHtml(stats.todayDate)})\n` +
      `No expenses logged today yet.${fallback}\n\n` +
      `Run <code>/stats</code> for the full trip breakdown.`
    );
  }

  const perPersonToday =
    stats.memberCount > 0 ? stats.todaySpent / stats.memberCount : stats.todaySpent;

  const lines: string[] = [
    `<b>📅 Today's Spend — ${escapeHtml(group.title)}</b> (${escapeHtml(stats.todayDate)})`,
    `• Total today: <b>${cur} ${formatMoney(stats.todaySpent, stats.currency)}</b> (${stats.todayCount} expense${stats.todayCount === 1 ? "" : "s"})`,
    `• Avg per person today: <b>${cur} ${formatMoney(perPersonToday, stats.currency)}</b>`,
    ``,
    `<b>Items logged today:</b>`,
  ];

  for (const e of [...stats.todayEntries].reverse()) {
    const foreign =
      e.currency.toUpperCase() !== stats.currency
        ? ` (${escapeHtml(e.currency)} ${formatMoney(e.amount, e.currency)})`
        : "";
    lines.push(
      `• ${escapeHtml(e.description)}: <b>${cur} ${formatMoney(e.amountRegistry, stats.currency)}</b>${foreign} — <i>${escapeHtml(e.paidBy)}</i>`
    );
  }

  const payers = Object.entries(stats.todayPaidByMember).sort((a, b) => b[1] - a[1]);
  if (payers.length > 0) {
    lines.push(
      ``,
      `<b>Paid today:</b> ` +
        payers
          .map(([m, amt]) => `${escapeHtml(m)} (${cur} ${formatMoney(amt, stats.currency)})`)
          .join(", ")
    );
  }

  return lines.join("\n");
}
