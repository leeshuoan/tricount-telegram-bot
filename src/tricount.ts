import { generateKeyPairSync, randomUUID } from "node:crypto";
import type { Store } from "./store.js";
import type {
  Allocation,
  SettlementTransfer,
  TricountEntry,
  TricountGroup,
  TricountSession,
} from "./types.js";

const BASE_URL = "https://api.tricount.bunq.com";
const CLIENT_REQUEST_ID = "049bfcdf-6ae4-4cee-af7b-45da31ea85d0";
const DEFAULT_USER_AGENT =
  "com.bunq.tricount.android:RELEASE:8.20.0:4300:ANDROID:14:C";

export const ZERO_DECIMAL_CURRENCIES = new Set([
  "CLP",
  "JPY",
  "KRW",
  "PYG",
  "ISK",
  "VND",
  "COP",
  "HUF",
  "TWD",
  "UGX",
  "XAF",
  "XOF",
]);

export const TRICOUNT_CATEGORIES = new Set([
  "FOOD_AND_DRINK",
  "GROCERIES",
  "TRANSPORT",
  "TRAVEL",
  "ENTERTAINMENT",
  "SHOPPING",
  "RENT_AND_UTILITIES",
  "HEALTHCARE",
  "INSURANCE",
  "OTHER",
]);

export function parseTricountKey(input: string): string {
  const trimmed = input.trim();
  const match = trimmed.match(/tricount\.com\/(?:[a-z]{2}\/)?(?:tricount\/)?([A-Za-z0-9]+)/);
  if (match) return match[1];
  if (/^[A-Za-z0-9]{10,40}$/.test(trimmed)) return trimmed;
  throw new Error(`Could not recognize "${trimmed}" as a Tricount link or key.`);
}

export function decimalsForCurrency(currency: string): number {
  return ZERO_DECIMAL_CURRENCIES.has(currency.toUpperCase()) ? 0 : 2;
}

export function formatMoney(value: number, currency: string): string {
  const dec = decimalsForCurrency(currency);
  // Avoid "-0.00"
  const normalized = Math.abs(value) < Math.pow(10, -(dec + 1)) ? 0 : value;
  return normalized.toFixed(dec);
}

/**
 * Splits `total` proportionally according to `weights` in integer minor units (e.g. cents),
 * distributing any rounding remainder (+1 minor unit) to the entries with largest fractional part.
 * Guarantees exact sum === total.
 */
export function splitAmountExact(
  total: number,
  weights: number[],
  currency: string
): number[] {
  if (weights.length === 0) throw new Error("At least one participant is required.");
  const dec = decimalsForCurrency(currency);
  const factor = Math.pow(10, dec);
  const totalUnits = Math.round(total * factor);
  const wSum = weights.reduce((a, b) => a + b, 0);
  if (wSum <= 0) throw new Error("Split weights must sum to a positive number.");

  const raw = weights.map((w) => (totalUnits * w) / wSum);
  const parts = raw.map((x) => Math.floor(x));
  let leftover = totalUnits - parts.reduce((a, b) => a + b, 0);

  const order = parts
    .map((_, idx) => idx)
    .sort((a, b) => raw[b] - parts[b] - (raw[a] - parts[a]));
  for (let i = 0; i < leftover; i++) {
    parts[order[i % order.length]] += 1;
  }

  return parts.map((u) => Number((u / factor).toFixed(dec)));
}

export function matchMember(query: string, members: string[]): string {
  const q = query.trim().toLowerCase();
  if (!q) throw new Error("Member name cannot be empty.");

  const exact = members.find((m) => m.toLowerCase() === q);
  if (exact) return exact;

  const prefix = members.filter((m) => m.toLowerCase().startsWith(q));
  if (prefix.length === 1) return prefix[0];

  const partial = members.filter((m) => m.toLowerCase().includes(q));
  if (partial.length === 1) return partial[0];

  if (partial.length > 1) {
    throw new Error(`Ambiguous member "${query}". Matches: ${partial.join(", ")}.`);
  }
  throw new Error(`Member "${query}" not found. Valid members: ${members.join(", ")}.`);
}

export function computeBalances(group: TricountGroup): Record<string, number> {
  const dec = decimalsForCurrency(group.currency);
  const factor = Math.pow(10, dec);
  const balUnits: Record<string, number> = {};
  for (const m of group.members) balUnits[m] = 0;

  for (const e of group.entries) {
    const entryUnits = Math.round(e.amountRegistry * factor);
    balUnits[e.paidBy] = (balUnits[e.paidBy] ?? 0) + entryUnits;

    // Prefer allocation amounts already in registry currency when available
    const allInReg =
      e.allocations.length > 0 &&
      e.allocations.every((a) => a.currency.toUpperCase() === group.currency.toUpperCase());

    if (allInReg) {
      for (const a of e.allocations) {
        balUnits[a.member] = (balUnits[a.member] ?? 0) - Math.round(a.amount * factor);
      }
    } else if (e.amount > 0) {
      const ratio = e.amountRegistry / e.amount;
      for (const a of e.allocations) {
        balUnits[a.member] = (balUnits[a.member] ?? 0) - Math.round(a.amount * ratio * factor);
      }
    }
  }

  const result: Record<string, number> = {};
  for (const [m, u] of Object.entries(balUnits)) {
    result[m] = Number((u / factor).toFixed(dec));
  }
  return result;
}

export function computeSettlements(group: TricountGroup): SettlementTransfer[] {
  const dec = decimalsForCurrency(group.currency);
  const factor = Math.pow(10, dec);
  const balances = computeBalances(group);

  const debtors = Object.entries(balances)
    .filter(([, v]) => Math.round(v * factor) < 0)
    .map(([m, v]) => ({ member: m, units: Math.round(-v * factor) }))
    .sort((a, b) => b.units - a.units);

  const creditors = Object.entries(balances)
    .filter(([, v]) => Math.round(v * factor) > 0)
    .map(([m, v]) => ({ member: m, units: Math.round(v * factor) }))
    .sort((a, b) => b.units - a.units);

  const transfers: SettlementTransfer[] = [];
  let i = 0;
  let j = 0;
  while (i < debtors.length && j < creditors.length) {
    const amtUnits = Math.min(debtors[i].units, creditors[j].units);
    if (amtUnits > 0) {
      transfers.push({
        from: debtors[i].member,
        to: creditors[j].member,
        amount: Number((amtUnits / factor).toFixed(dec)),
        currency: group.currency,
      });
    }
    debtors[i].units -= amtUnits;
    creditors[j].units -= amtUnits;
    if (debtors[i].units <= 0) i++;
    if (creditors[j].units <= 0) j++;
  }
  return transfers;
}

function membershipName(wrapper: Record<string, any>): string {
  const inner = Object.values(wrapper)[0] as any;
  return inner?.alias?.display_name ?? "Unknown";
}

function parseRegistryResponse(key: string, raw: any): TricountGroup {
  const items: any[] = raw?.Response ?? [];
  const reg = items.find((i) => i && "Registry" in i)?.Registry;
  if (!reg) {
    throw new Error(`No Tricount found for key "${key}". Double-check the invite link.`);
  }

  const regCurrency: string = reg.currency;
  const entries: TricountEntry[] = [];

  for (const wrapper of reg.all_registry_entry ?? []) {
    const e = wrapper?.RegistryEntry;
    if (!e || e.status === "DELETED") continue;

    const amtVal = Number(e.amount?.value ?? 0);
    const amtCur: string = e.amount?.currency ?? regCurrency;
    const localVal = e.amount_local ? Number(e.amount_local.value) : amtVal;
    const localCur: string = e.amount_local?.currency ?? amtCur;

    // Determine which field holds the Tricount's base currency
    let amountRegistry = -amtVal;
    if (amtCur === regCurrency) {
      amountRegistry = -amtVal;
    } else if (localCur === regCurrency) {
      amountRegistry = -localVal;
    }

    // Prefer displaying the foreign/local amount when different from base currency
    const displayAmount = localCur !== regCurrency ? -localVal : -amtVal;
    const displayCurrency = localCur !== regCurrency ? localCur : amtCur;

    const allocations: Allocation[] = [];
    for (const a of e.allocations ?? []) {
      const aVal = Number(a?.amount?.value ?? 0);
      const aCur: string = a?.amount?.currency ?? amtCur;
      const aLocalVal = a?.amount_local ? Number(a.amount_local.value) : undefined;
      const aLocalCur: string | undefined = a?.amount_local?.currency;
      if (aVal === 0 && (!aLocalVal || aLocalVal === 0)) continue;
      allocations.push({
        member: membershipName(a.membership),
        amount: -aVal,
        currency: aCur,
        amountLocal: aLocalVal !== undefined ? -aLocalVal : undefined,
        currencyLocal: aLocalCur,
      });
    }

    entries.push({
      id: Number(e.id),
      description: e.description || "",
      date: String(e.date || "").slice(0, 10),
      paidBy: membershipName(e.membership_owned),
      amount: displayAmount,
      currency: displayCurrency,
      amountRegistry,
      registryCurrency: regCurrency,
      exchangeRate: Number(e.exchange_rate ?? 1),
      type: e.type_transaction || "NORMAL",
      category: e.category_custom || e.category || "UNCATEGORIZED",
      allocations,
    });
  }

  entries.sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);

  const memberships = (reg.memberships ?? []).map((w: Record<string, any>) => Object.values(w)[0]);
  const members: string[] = [];
  const memberUuids: Record<string, string> = {};
  for (const m of memberships) {
    const name: string = m?.alias?.display_name ?? "Unknown";
    members.push(name);
    memberUuids[name] = m.uuid;
  }

  return {
    key,
    id: Number(reg.id),
    title: reg.title || "",
    description: reg.description ?? null,
    currency: regCurrency,
    members,
    memberUuids,
    entries,
  };
}

function formatEntryDate(dateYmd?: string): string {
  const now = new Date();
  const pad = (n: number, len = 2) => String(n).padStart(len, "0");
  if (!dateYmd || dateYmd === now.toISOString().slice(0, 10)) {
    return (
      `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}-${pad(now.getUTCDate())} ` +
      `${pad(now.getUTCHours())}:${pad(now.getUTCMinutes())}:${pad(now.getUTCSeconds())}.000000`
    );
  }
  return `${dateYmd} 12:00:00.000000`;
}

function categoryFields(category?: string): Record<string, string> {
  if (!category) return {};
  const upper = category.trim().toUpperCase();
  if (TRICOUNT_CATEGORIES.has(upper)) {
    return { category: upper };
  }
  return { category: "OTHER", category_custom: category.trim() };
}

export interface CreateExpenseParams {
  group: TricountGroup;
  description: string;
  paidBy: string;
  inputCurrency: string;
  inputAmount: number;
  baseAmount: number;
  exchangeRate: number;
  sharesInput: Record<string, number>;
  sharesBase: Record<string, number>;
  ratios?: Record<string, number>;
  date?: string;
  category?: string;
}

export interface CreateReimbursementParams {
  group: TricountGroup;
  fromMember: string;
  toMember: string;
  description: string;
  inputCurrency: string;
  inputAmount: number;
  baseAmount: number;
  exchangeRate: number;
  date?: string;
}

export class TricountClient {
  private session: TricountSession | null = null;
  private joinedKeys = new Set<string>();
  private userAgent: string;
  private store?: Store;

  constructor(store?: Store, userAgent = process.env.TRICOUNT_USER_AGENT || DEFAULT_USER_AGENT) {
    this.store = store;
    this.userAgent = userAgent;
  }

  private async loadSession(): Promise<TricountSession> {
    if (this.session) return this.session;
    if (this.store) {
      const saved = await this.store.getTricountSession();
      if (saved) {
        this.session = saved;
        return saved;
      }
    }
    return this.register();
  }

  private async register(): Promise<TricountSession> {
    const appId = randomUUID();
    const { publicKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "pkcs1", format: "pem" },
      privateKeyEncoding: { type: "pkcs1", format: "pem" },
    });

    const res = await fetch(`${BASE_URL}/v1/session-registry-installation`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": this.userAgent,
        "X-Bunq-Client-Request-Id": CLIENT_REQUEST_ID,
        "app-id": appId,
      },
      body: JSON.stringify({
        app_installation_uuid: appId,
        client_public_key: publicKey,
        device_description: "Android",
      }),
      signal: AbortSignal.timeout(15000),
    });

    if (!res.ok) {
      throw new Error(`Tricount session registration failed (${res.status}): ${await res.text()}`);
    }
    const body = (await res.json()) as { Response: any[] };
    const token = body.Response.find((i) => "Token" in i)?.Token?.token;
    const userId = body.Response.find((i) => "UserPerson" in i)?.UserPerson?.id;
    if (!token || !userId) {
      throw new Error("Unexpected Tricount session registration response.");
    }

    this.session = { appId, token, userId: Number(userId) };
    this.joinedKeys.clear();
    if (this.store) {
      await this.store.saveTricountSession(this.session);
    }
    return this.session;
  }

  private async request(
    method: string,
    pathTemplate: string,
    options?: { query?: Record<string, string>; body?: unknown }
  ): Promise<any> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const s = await this.loadSession();
      const path = pathTemplate.replace("{user_id}", String(s.userId));
      const url = new URL(`${BASE_URL}${path}`);
      if (options?.query) {
        for (const [k, v] of Object.entries(options.query)) {
          url.searchParams.set(k, v);
        }
      }

      const res = await fetch(url, {
        method,
        headers: {
          "Content-Type": "application/json",
          "User-Agent": this.userAgent,
          "X-Bunq-Client-Request-Id": CLIENT_REQUEST_ID,
          "app-id": s.appId,
          "X-Bunq-Client-Authentication": s.token,
        },
        body: options?.body !== undefined ? JSON.stringify(options.body) : undefined,
        signal: AbortSignal.timeout(15000),
      });

      if ((res.status === 401 || res.status === 403) && attempt === 0) {
        this.session = null;
        await this.register();
        continue;
      }

      if (!res.ok) {
        const text = await res.text();
        throw new Error(`Tricount API error (${res.status}): ${text.slice(0, 400)}`);
      }
      return res.json();
    }
    throw new Error("Could not authenticate with Tricount API.");
  }

  private async ensureJoined(key: string): Promise<void> {
    if (this.joinedKeys.has(key)) return;
    await this.request("POST", "/v1/user/{user_id}/registry-synchronization", {
      body: {
        all_registry_active: [{ public_identifier_token: key }],
        all_registry_archived: [],
        all_registry_deleted: [],
      },
    });
    this.joinedKeys.add(key);
  }

  async getTricount(linkOrKey: string): Promise<TricountGroup> {
    const key = parseTricountKey(linkOrKey);
    const raw = await this.request("GET", "/v1/user/{user_id}/registry", {
      query: { public_identifier_token: key },
    });
    return parseRegistryResponse(key, raw);
  }

  async createExpense(params: CreateExpenseParams): Promise<number> {
    const {
      group,
      description,
      paidBy,
      inputCurrency,
      inputAmount,
      baseAmount,
      exchangeRate,
      sharesInput,
      sharesBase,
      ratios,
      date,
      category,
    } = params;

    await this.ensureJoined(group.key);
    const baseCur = group.currency.toUpperCase();
    const inCur = inputCurrency.toUpperCase();
    const isForeign = inCur !== baseCur;

    const allocations = Object.entries(sharesBase).map(([member, baseShare]) => {
      const uuid = group.memberUuids[member];
      if (!uuid) throw new Error(`Missing UUID for member "${member}".`);
      const alloc: Record<string, unknown> = {
        membership_uuid: uuid,
        amount: { value: formatMoney(-baseShare, baseCur), currency: baseCur },
      };
      if (isForeign) {
        const localShare = sharesInput[member] ?? 0;
        alloc.amount_local = { value: formatMoney(-localShare, inCur), currency: inCur };
      }
      if (ratios && ratios[member] !== undefined) {
        alloc.type = "RATIO";
        alloc.share_ratio = ratios[member];
      } else {
        alloc.type = "AMOUNT";
      }
      return alloc;
    });

    const body: Record<string, unknown> = {
      uuid: randomUUID(),
      status: "ACTIVE",
      description,
      amount: { value: formatMoney(-baseAmount, baseCur), currency: baseCur },
      membership_uuid_owner: group.memberUuids[paidBy],
      allocations,
      type_transaction: "NORMAL",
      date: formatEntryDate(date),
      ...categoryFields(category),
    };

    if (isForeign) {
      body.amount_local = { value: formatMoney(-inputAmount, inCur), currency: inCur };
      body.exchange_rate = String(exchangeRate);
    }

    const res = await this.request("POST", `/v1/user/{user_id}/registry/${group.id}/registry-entry`, {
      body,
    });
    return extractId(res);
  }

  async createReimbursement(params: CreateReimbursementParams): Promise<number> {
    const {
      group,
      fromMember,
      toMember,
      description,
      inputCurrency,
      inputAmount,
      baseAmount,
      exchangeRate,
      date,
    } = params;

    await this.ensureJoined(group.key);
    const baseCur = group.currency.toUpperCase();
    const inCur = inputCurrency.toUpperCase();
    const isForeign = inCur !== baseCur;

    const receiverAlloc: Record<string, unknown> = {
      membership_uuid: group.memberUuids[toMember],
      amount: { value: formatMoney(-baseAmount, baseCur), currency: baseCur },
      type: "AMOUNT",
    };
    const payerAlloc: Record<string, unknown> = {
      membership_uuid: group.memberUuids[fromMember],
      amount: { value: formatMoney(0, baseCur), currency: baseCur },
      type: "AMOUNT",
    };
    if (isForeign) {
      receiverAlloc.amount_local = { value: formatMoney(-inputAmount, inCur), currency: inCur };
      payerAlloc.amount_local = { value: formatMoney(0, inCur), currency: inCur };
    }

    const body: Record<string, unknown> = {
      uuid: randomUUID(),
      status: "ACTIVE",
      description,
      amount: { value: formatMoney(-baseAmount, baseCur), currency: baseCur },
      membership_uuid_owner: group.memberUuids[fromMember],
      allocations: [receiverAlloc, payerAlloc],
      type_transaction: "BALANCE",
      date: formatEntryDate(date),
    };

    if (isForeign) {
      body.amount_local = { value: formatMoney(-inputAmount, inCur), currency: inCur };
      body.exchange_rate = String(exchangeRate);
    }

    const res = await this.request("POST", `/v1/user/{user_id}/registry/${group.id}/registry-entry`, {
      body,
    });
    return extractId(res);
  }

  async deleteEntry(group: TricountGroup, entryId: number): Promise<void> {
    await this.ensureJoined(group.key);
    await this.request(
      "DELETE",
      `/v1/user/{user_id}/registry/${group.id}/registry-entry/${entryId}`
    );
  }

  /** Helper used only by live smoke tests to create a throwaway group. */
  async createRegistry(title: string, currency: string, memberNames: string[]): Promise<string> {
    const res = await this.request("POST", "/v1/user/{user_id}/registry", {
      body: { title, currency, description: "temporary smoke test" },
    });
    const regId = extractId(res);

    const fetchReg = async () => {
      const list = await this.request("GET", "/v1/user/{user_id}/registry");
      return (list.Response as any[]).find((i) => i.Registry?.id === regId)?.Registry;
    };

    const existingUuids: string[] = ((await fetchReg())?.memberships ?? []).map(
      (w: Record<string, any>) => (Object.values(w)[0] as any).uuid
    );
    const uuids = [
      ...existingUuids.slice(0, memberNames.length),
      ...memberNames.slice(existingUuids.length).map(() => randomUUID()),
    ];
    const memberships = memberNames.map((name, idx) => ({
      uuid: uuids[idx],
      status: "ACTIVE",
      auto_add_card_transaction: "",
      setting: null,
      alias: { type: "UUID", value: uuids[idx], name },
    }));

    await this.request("PUT", `/v1/user/{user_id}/registry/${regId}`, {
      body: { memberships },
    });
    return (await fetchReg()).public_identifier_token as string;
  }

  /** Helper used only by live smoke tests to remove a throwaway group. */
  async deleteRegistry(group: TricountGroup): Promise<void> {
    await this.request("DELETE", `/v1/user/{user_id}/registry/${group.id}`);
  }
}

function extractId(response: any): number {
  const idObj = (response?.Response ?? []).find((i: any) => i && "Id" in i);
  if (!idObj) {
    throw new Error(`Unexpected Tricount response: ${JSON.stringify(response).slice(0, 300)}`);
  }
  return Number(idObj.Id.id);
}
