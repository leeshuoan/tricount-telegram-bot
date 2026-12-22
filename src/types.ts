export interface TricountSession {
  appId: string;
  token: string;
  userId: number;
}

export interface ChatConfig {
  tricountKey?: string;
  tricountTitle?: string;
  tricountCurrency?: string;
  /** Default currency assumed when the user omits a currency (defaults to CNY). */
  defaultInputCurrency: string;
  /** Custom exchange rates keyed by `${FROM}->${TO}`, e.g. "CNY->SGD": 0.185 */
  customRates: Record<string, number>;
  /** Telegram numeric user ID (e.g. "42") or lowercase "@handle" -> Tricount member display name */
  memberMap: Record<string, string>;
  /** Numeric Telegram ID of an allowed user verified to be in this group chat */
  authorizedByUserId?: number;
  /** Epoch ms when group membership of authorizedByUserId was last verified */
  authorizedCheckedAt?: number;
}

export interface LinkedChatSummary {
  chatId: number;
  tricountKey: string;
  tricountTitle: string;
  tricountCurrency: string;
}

export interface Allocation {
  member: string;
  amount: number;
  currency: string;
  amountLocal?: number;
  currencyLocal?: string;
}

export interface TricountEntry {
  id: number;
  description: string;
  date: string; // YYYY-MM-DD
  paidBy: string;
  /** Original/displayed amount (positive) */
  amount: number;
  currency: string;
  /** Converted amount in the Tricount's base currency (positive) */
  amountRegistry: number;
  registryCurrency: string;
  exchangeRate: number;
  type: "NORMAL" | "INCOME" | "BALANCE" | string;
  category: string;
  allocations: Allocation[];
}

export interface TricountGroup {
  key: string;
  id: number;
  title: string;
  description: string | null;
  currency: string;
  members: string[];
  memberUuids: Record<string, string>;
  entries: TricountEntry[];
}

export interface SettlementTransfer {
  from: string;
  to: string;
  amount: number;
  currency: string;
}

export type SplitMode = "equal" | "exact" | "ratios";

export interface ParsedTransaction {
  kind: "expense" | "reimbursement";
  description: string;
  /** Positive amount in `currency` */
  amount: number;
  /** 3-letter ISO code, e.g. CNY, SGD, USD */
  currency: string;
  /** Optional explicit converted amount in Tricount's base currency (e.g. from card statement) */
  explicitBaseAmount?: number | null;
  /** Member who paid (or sent money for reimbursement) */
  paidBy: string;
  /** Receiver for reimbursement */
  reimbursementTo?: string | null;
  /** Split mode for expenses */
  splitMode?: SplitMode;
  /** Members included in equal split (empty/omitted = all members) */
  splitAmong?: string[] | null;
  /** Exact amounts per member in `currency` (when splitMode === "exact") */
  exactAmounts?: Record<string, number> | null;
  /** Weight/ratio per member (when splitMode === "ratios") */
  ratios?: Record<string, number> | null;
  /** Optional YYYY-MM-DD */
  date?: string | null;
  /** Optional Tricount category */
  category?: string | null;
  /** Optional clarification note if the message was ambiguous */
  clarificationNeeded?: string | null;
}

export interface ExpenseDraft {
  id: string;
  kind: "expense" | "reimbursement" | "delete";
  chatId: number;
  sourceMessageId?: number;
  createdByTelegramId: number;
  tricountKey: string;
  tricountTitle: string;
  tricountCurrency: string;
  description: string;
  date: string; // YYYY-MM-DD
  category?: string;
  // For expense / reimbursement:
  paidBy?: string;
  reimbursementTo?: string;
  inputAmount?: number;
  inputCurrency?: string;
  baseAmount?: number;
  exchangeRate?: number;
  rateSource?: "same" | "custom" | "live" | "explicit";
  /** Shares per member in inputCurrency */
  sharesInput?: Record<string, number>;
  /** Shares per member in tricountCurrency */
  sharesBase?: Record<string, number>;
  ratios?: Record<string, number>;
  // For delete:
  deleteEntryId?: number;
}
