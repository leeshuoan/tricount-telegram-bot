export interface RateResolution {
  rate: number;
  source: "same" | "custom" | "live";
  from: string;
  to: string;
}

export interface ParsedSetRateCommand {
  action: "show" | "reset" | "set";
  from?: string;
  to?: string;
  rate?: number;
}

export function rateKey(from: string, to: string): string {
  return `${from.toUpperCase()}->${to.toUpperCase()}`;
}

/**
 * Parses `/setrate` arguments flexibly:
 * - `` -> show current rate
 * - `auto` / `reset` / `clear` -> reset all custom rates (or `auto CNY` for one currency)
 * - `0.185` -> 1 <defaultFrom> = 0.185 <baseTo>
 * - `USD 1.32` -> 1 USD = 1.32 <baseTo>
 * - `1 CNY = 0.185 SGD` -> 1 CNY = 0.185 SGD
 * - `1 SGD = 5.40 CNY` -> automatically inverted to 1 CNY = (1 / 5.40) SGD
 */
export function parseSetRateArgs(
  rawArgs: string,
  defaultFrom: string,
  baseTo: string
): ParsedSetRateCommand {
  const trimmed = rawArgs.trim();
  const fromDef = defaultFrom.toUpperCase();
  const toDef = baseTo.toUpperCase();

  if (!trimmed) {
    return { action: "show" };
  }

  const lower = trimmed.toLowerCase();
  if (lower === "auto" || lower === "reset" || lower === "clear" || lower === "live") {
    return { action: "reset" };
  }

  const resetOne = trimmed.match(/^(?:auto|reset|clear|live)\s+([a-zA-Z]{3})$/i);
  if (resetOne) {
    return { action: "reset", from: resetOne[1].toUpperCase(), to: toDef };
  }

  // Pattern: "1 SGD = 5.40 CNY" or "100 CNY = 18.5 SGD" or "1 CNY = 0.185 SGD"
  const eqMatch = trimmed.match(
    /^(\d+(?:\.\d+)?)\s*([a-zA-Z]{3})\s*=\s*(\d+(?:\.\d+)?)\s*([a-zA-Z]{3})$/
  );
  if (eqMatch) {
    const leftAmt = Number(eqMatch[1]);
    const leftCur = eqMatch[2].toUpperCase();
    const rightAmt = Number(eqMatch[3]);
    const rightCur = eqMatch[4].toUpperCase();
    if (!Number.isFinite(leftAmt) || !Number.isFinite(rightAmt) || leftAmt <= 0 || rightAmt <= 0) {
      throw new Error("Exchange rate numbers must be positive.");
    }
    if (leftCur === rightCur) {
      throw new Error("Both currencies are the same.");
    }
    // Normalize so `to` is the Tricount's base currency when one side matches baseTo
    if (rightCur === toDef) {
      return { action: "set", from: leftCur, to: rightCur, rate: roundRate(rightAmt / leftAmt) };
    }
    if (leftCur === toDef) {
      return { action: "set", from: rightCur, to: leftCur, rate: roundRate(leftAmt / rightAmt) };
    }
    return { action: "set", from: leftCur, to: rightCur, rate: roundRate(rightAmt / leftAmt) };
  }

  // Pattern: "USD 1.32" or "CNY 0.185"
  const curNum = trimmed.match(/^([a-zA-Z]{3})\s+(\d+(?:\.\d+)?)$/);
  if (curNum) {
    const fromCur = curNum[1].toUpperCase();
    const rate = Number(curNum[2]);
    if (!Number.isFinite(rate) || rate <= 0) {
      throw new Error("Exchange rate must be a positive number.");
    }
    return { action: "set", from: fromCur, to: toDef, rate: roundRate(rate) };
  }

  // Pattern: plain number "0.185" -> 1 defaultFrom = 0.185 baseTo
  const plainNum = trimmed.match(/^(\d+(?:\.\d+)?)$/);
  if (plainNum) {
    const rate = Number(plainNum[1]);
    if (!Number.isFinite(rate) || rate <= 0) {
      throw new Error("Exchange rate must be a positive number.");
    }
    return { action: "set", from: fromDef, to: toDef, rate: roundRate(rate) };
  }

  throw new Error(
    `Could not parse rate "${trimmed}". Examples:\n` +
      `• /setrate 0.185 (1 ${fromDef} = 0.185 ${toDef})\n` +
      `• /setrate 1 ${toDef} = 5.40 ${fromDef}\n` +
      `• /setrate USD 1.32\n` +
      `• /setrate auto`
  );
}

export function roundRate(rate: number): number {
  return Number(rate.toFixed(6));
}

export async function fetchLiveRate(from: string, to: string): Promise<number> {
  const f = from.toUpperCase();
  const t = to.toUpperCase();
  if (f === t) return 1;

  // Primary: Frankfurter (ECB rates, free, no API key)
  try {
    const res = await fetch(
      `https://api.frankfurter.dev/v1/latest?base=${encodeURIComponent(f)}&symbols=${encodeURIComponent(t)}`,
      { signal: AbortSignal.timeout(8000) }
    );
    if (res.ok) {
      const data = (await res.json()) as { rates?: Record<string, number> };
      const r = data.rates?.[t];
      if (typeof r === "number" && r > 0) return roundRate(r);
    }
  } catch {
    // Fall through to secondary provider
  }

  // Secondary: open.er-api.com (free, no API key, broader currency coverage)
  const res2 = await fetch(`https://open.er-api.com/v6/latest/${encodeURIComponent(f)}`, {
    signal: AbortSignal.timeout(8000),
  });
  if (!res2.ok) {
    throw new Error(`FX lookup failed for ${f}->${t} (HTTP ${res2.status}). Set a manual rate with /setrate.`);
  }
  const data2 = (await res2.json()) as { rates?: Record<string, number> };
  const r2 = data2.rates?.[t];
  if (typeof r2 !== "number" || r2 <= 0) {
    throw new Error(`No FX rate found for ${f}->${t}. Set a manual rate with /setrate.`);
  }
  return roundRate(r2);
}

export async function resolveExchangeRate(
  from: string,
  to: string,
  customRates: Record<string, number>
): Promise<RateResolution> {
  const f = from.toUpperCase();
  const t = to.toUpperCase();
  if (f === t) {
    return { rate: 1, source: "same", from: f, to: t };
  }

  const direct = customRates[rateKey(f, t)];
  if (typeof direct === "number" && direct > 0) {
    return { rate: direct, source: "custom", from: f, to: t };
  }

  const inverse = customRates[rateKey(t, f)];
  if (typeof inverse === "number" && inverse > 0) {
    return { rate: roundRate(1 / inverse), source: "custom", from: f, to: t };
  }

  const live = await fetchLiveRate(f, t);
  return { rate: live, source: "live", from: f, to: t };
}
