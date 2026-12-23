import { decimalsForCurrency, formatMoney, matchMember, splitAmountExact } from "./tricount.js";

export type MiniAppSplitMode = "equal" | "percentage" | "exact" | "items";

export interface SplitItemInput {
  name?: string;
  amount: number;
  participants: string[];
}

export interface ComputeSplitInput {
  splitMode: MiniAppSplitMode;
  members: string[];
  inputCurrency: string;
  baseCurrency: string;
  inputAmount?: number;
  exchangeRate: number;
  splitAmong?: string[];
  percentages?: Record<string, number>;
  exactAmounts?: Record<string, number>;
  items?: SplitItemInput[];
  taxAndService?: number;
  discount?: number;
}

export interface ComputedSplitResult {
  inputAmount: number;
  baseAmount: number;
  sharesInput: Record<string, number>;
  sharesBase: Record<string, number>;
  ratios?: Record<string, number>;
}

function roundMoney(value: number, currency: string): number {
  const dec = decimalsForCurrency(currency);
  return Number(value.toFixed(dec));
}

/**
 * Computes exact per-person shares in both `inputCurrency` and `baseCurrency`
 * for all 4 Mini App split modes: `equal`, `percentage`, `exact`, and `items` ("who ate what").
 * Guarantees zero rounding drift in minor units.
 */
export function computeSplitAllocations(input: ComputeSplitInput): ComputedSplitResult {
  const inCur = input.inputCurrency.toUpperCase();
  const baseCur = input.baseCurrency.toUpperCase();
  const mode: MiniAppSplitMode = input.splitMode || "equal";

  if (mode === "items") {
    const items = (input.items ?? []).filter(
      (it) => Number.isFinite(Number(it.amount)) && Number(it.amount) > 0
    );
    if (items.length === 0) {
      throw new Error("Add at least one item with a positive price.");
    }

    const subtotalByMember = new Map<string, number>();
    let itemsSubtotal = 0;

    for (let idx = 0; idx < items.length; idx++) {
      const it = items[idx];
      const itemAmt = Number(it.amount);
      const rawParticipants = Array.isArray(it.participants) ? it.participants : [];
      const matched = [
        ...new Set(rawParticipants.map((m) => matchMember(String(m), input.members))),
      ];
      if (matched.length === 0) {
        const label = it.name?.trim() || `Item #${idx + 1}`;
        throw new Error(`Select at least one person for "${label}".`);
      }

      itemsSubtotal += itemAmt;
      const each = itemAmt / matched.length;
      for (const m of matched) {
        subtotalByMember.set(m, (subtotalByMember.get(m) ?? 0) + each);
      }
    }

    const taxAndService = Math.max(0, Number(input.taxAndService ?? 0) || 0);
    const discount = Math.max(0, Number(input.discount ?? 0) || 0);
    const grandTotalInput = roundMoney(itemsSubtotal + taxAndService - discount, inCur);
    if (grandTotalInput <= 0) {
      throw new Error("Total after discount must be greater than 0.");
    }

    const grandTotalBase =
      inCur === baseCur
        ? grandTotalInput
        : roundMoney(grandTotalInput * input.exchangeRate, baseCur);

    // Proportional weights = each person's exact item subtotal (tax/service & discount prorate naturally)
    const entries = [...subtotalByMember.entries()].filter(([, v]) => v > 0);
    const participants = entries.map(([m]) => m);
    const weights = entries.map(([, v]) => v);

    const inParts = splitAmountExact(grandTotalInput, weights, inCur);
    const baseParts = splitAmountExact(grandTotalBase, weights, baseCur);

    const sharesInput: Record<string, number> = {};
    const sharesBase: Record<string, number> = {};
    participants.forEach((m, i) => {
      sharesInput[m] = inParts[i];
      sharesBase[m] = baseParts[i];
    });

    return {
      inputAmount: grandTotalInput,
      baseAmount: grandTotalBase,
      sharesInput,
      sharesBase,
    };
  }

  const rawTotal = Number(input.inputAmount ?? 0);
  if (!Number.isFinite(rawTotal) || rawTotal <= 0) {
    throw new Error("Amount must be a positive number.");
  }
  const inputAmount = roundMoney(rawTotal, inCur);
  const baseAmount =
    inCur === baseCur ? inputAmount : roundMoney(inputAmount * input.exchangeRate, baseCur);

  if (mode === "percentage") {
    const pctEntries = Object.entries(input.percentages ?? {})
      .map(([m, v]) => [matchMember(m, input.members), Number(v)] as [string, number])
      .filter(([, v]) => Number.isFinite(v) && v > 0);

    if (pctEntries.length === 0) {
      throw new Error("Enter at least one positive percentage.");
    }

    const pctSum = pctEntries.reduce((s, [, v]) => s + v, 0);
    if (Math.abs(pctSum - 100) > 0.15) {
      throw new Error(`Percentages must add up to 100% (currently ${pctSum.toFixed(1)}%).`);
    }

    const participants = pctEntries.map(([m]) => m);
    const weights = pctEntries.map(([, v]) => v);
    const inParts = splitAmountExact(inputAmount, weights, inCur);
    const baseParts = splitAmountExact(baseAmount, weights, baseCur);

    const sharesInput: Record<string, number> = {};
    const sharesBase: Record<string, number> = {};
    participants.forEach((m, i) => {
      sharesInput[m] = inParts[i];
      sharesBase[m] = baseParts[i];
    });

    return {
      inputAmount,
      baseAmount,
      sharesInput,
      sharesBase,
      ratios: Object.fromEntries(pctEntries),
    };
  }

  if (mode === "exact") {
    const exactEntries = Object.entries(input.exactAmounts ?? {})
      .map(([m, v]) => [matchMember(m, input.members), Number(v)] as [string, number])
      .filter(([, v]) => Number.isFinite(v) && v > 0);

    if (exactEntries.length === 0) {
      throw new Error("Enter at least one positive exact amount.");
    }

    const exactSum = exactEntries.reduce((s, [, v]) => s + v, 0);
    const tolerance = decimalsForCurrency(inCur) === 0 ? 1 : 0.02;
    if (Math.abs(exactSum - inputAmount) > tolerance) {
      throw new Error(
        `Exact amounts sum to ${formatMoney(exactSum, inCur)} ${inCur}, which does not match total ${formatMoney(inputAmount, inCur)} ${inCur}.`
      );
    }

    const participants = exactEntries.map(([m]) => m);
    const weights = exactEntries.map(([, v]) => v);
    const inParts = splitAmountExact(inputAmount, weights, inCur);
    const baseParts = splitAmountExact(baseAmount, weights, baseCur);

    const sharesInput: Record<string, number> = {};
    const sharesBase: Record<string, number> = {};
    participants.forEach((m, i) => {
      sharesInput[m] = inParts[i];
      sharesBase[m] = baseParts[i];
    });

    return {
      inputAmount,
      baseAmount,
      sharesInput,
      sharesBase,
    };
  }

  // Default: equal split
  const rawSplit: string[] =
    Array.isArray(input.splitAmong) && input.splitAmong.length > 0
      ? input.splitAmong.map((m) => matchMember(String(m), input.members))
      : [...input.members];
  const participants = [...new Set(rawSplit)];
  const weights = participants.map(() => 1);
  const inParts = splitAmountExact(inputAmount, weights, inCur);
  const baseParts = splitAmountExact(baseAmount, weights, baseCur);

  const sharesInput: Record<string, number> = {};
  const sharesBase: Record<string, number> = {};
  participants.forEach((m, i) => {
    sharesInput[m] = inParts[i];
    sharesBase[m] = baseParts[i];
  });

  return {
    inputAmount,
    baseAmount,
    sharesInput,
    sharesBase,
  };
}
