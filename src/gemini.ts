import { GoogleGenAI, Type } from "@google/genai";
import type { ParsedTransaction } from "./types.js";

export interface ParseTransactionInput {
  text: string;
  image?: { buffer: Buffer; mimeType: string };
  members: string[];
  senderMember?: string;
  senderTelegramName: string;
  defaultInputCurrency: string;
  tricountCurrency: string;
  todayYmd: string;
}

export interface TransactionParser {
  parse(input: ParseTransactionInput): Promise<ParsedTransaction>;
}

const RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    kind: {
      type: Type.STRING,
      enum: ["expense", "reimbursement"],
      description: "Whether this is a shared expense or a direct reimbursement/settlement between two members.",
    },
    description: {
      type: Type.STRING,
      description: "Short, clean English description of the expense (keep merchant/dish name if helpful, e.g. 'Hotpot dinner').",
    },
    amount: {
      type: Type.NUMBER,
      description: "Positive total amount in `currency`.",
    },
    currency: {
      type: Type.STRING,
      description: "3-letter uppercase ISO currency code (e.g. CNY, SGD, USD). Default to the defaultInputCurrency unless explicitly stated otherwise in the text or receipt.",
    },
    explicitBaseAmount: {
      type: Type.NUMBER,
      nullable: true,
      description: "ONLY set if the user explicitly provided BOTH the foreign amount and the exact converted amount in the Tricount's base currency (e.g. '240 CNY / 44.80 SGD'). Otherwise null.",
    },
    paidBy: {
      type: Type.STRING,
      description: "Exact display name from the allowed members list of who paid (or sent money for a reimbursement).",
    },
    reimbursementTo: {
      type: Type.STRING,
      nullable: true,
      description: "For reimbursements only: exact display name of the member who received the money.",
    },
    splitMode: {
      type: Type.STRING,
      enum: ["equal", "exact", "ratios"],
      description: "How to split an expense. Default 'equal'.",
    },
    splitAmong: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      nullable: true,
      description: "For equal split: exact member names included. Leave empty/null to split equally among ALL members.",
    },
    exactAmounts: {
      type: Type.ARRAY,
      nullable: true,
      items: {
        type: Type.OBJECT,
        properties: {
          member: { type: Type.STRING },
          amount: { type: Type.NUMBER },
        },
        required: ["member", "amount"],
      },
      description: "For exact split: per-member amounts in `currency` that sum to `amount`.",
    },
    ratios: {
      type: Type.ARRAY,
      nullable: true,
      items: {
        type: Type.OBJECT,
        properties: {
          member: { type: Type.STRING },
          weight: { type: Type.NUMBER },
        },
        required: ["member", "weight"],
      },
      description: "For ratio split: per-member relative weights (e.g. 2 vs 1).",
    },
    date: {
      type: Type.STRING,
      nullable: true,
      description: "Optional YYYY-MM-DD date if explicitly mentioned or visible on receipt; otherwise null.",
    },
    category: {
      type: Type.STRING,
      nullable: true,
      enum: [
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
      ],
    },
    clarificationNeeded: {
      type: Type.STRING,
      nullable: true,
      description: "If a critical field (like amount, or who paid when sender isn't mapped) is missing/unclear, write a concise question here; otherwise null.",
    },
  },
  required: ["kind", "description", "amount", "currency", "paidBy", "splitMode"],
};

export class GeminiTransactionParser implements TransactionParser {
  private ai: GoogleGenAI;
  private model: string;

  constructor(
    apiKey = process.env.GEMINI_API_KEY,
    model = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite"
  ) {
    if (!apiKey) throw new Error("GEMINI_API_KEY is not set.");
    this.ai = new GoogleGenAI({ apiKey });
    this.model = model;
  }

  async parse(input: ParseTransactionInput): Promise<ParsedTransaction> {
    const isPhoto = Boolean(input.image);
    const prompt = [
      `You extract shared trip expenses or reimbursements for a Tricount group.`,
      `Today's date: ${input.todayYmd}`,
      `Allowed Tricount members (ALWAYS return exact names from this list): ${JSON.stringify(input.members)}`,
      `Tricount base currency: ${input.tricountCurrency}`,
      `Default input currency when not specified: ${input.defaultInputCurrency}`,
      input.senderMember
        ? `Message sender is Tricount member "${input.senderMember}". By default, assume "${input.senderMember}" paid ("I", "me", "my", or omitted payer = "${input.senderMember}") unless the message explicitly names another payer.`
        : `Message sender Telegram display name: "${input.senderTelegramName}" (not yet linked with /iam). Try to match their name to an allowed member if unambiguous; otherwise if no payer is mentioned, set clarificationNeeded asking them to specify who paid or run /iam.`,
      `Rules:`,
      `1. Default currency is ALWAYS ${input.defaultInputCurrency} unless the user or receipt explicitly states another currency (like SGD, S$, USD, EUR, €, GBP, £, JPY, KRW, THB, HKD, MYR, etc.). Handle receipts and messages in ANY language.`,
      `2. If the user provides BOTH the foreign amount and exact billed ${input.tricountCurrency} amount (e.g. "240 CNY (44.80 SGD)"), set amount=240, currency="CNY", explicitBaseAmount=44.80.`,
      `3. For "everyone except X", set splitMode="equal" and splitAmong to all members EXCEPT X.`,
      `4. For percentages (e.g. "Shuoan 40%, Keith 30%, Joey 30%") or shares/ratios ("2:1:1"), set splitMode="ratios" and put the numbers as weights in ratios.`,
      `5. If no split is specified, ALWAYS set splitMode="equal" and splitAmong=null (meaning divide total equally among ALL members in the group).`,
      ...(isPhoto
        ? [
            `6. RECEIPT PHOTO MODE: A receipt photo (in any language) is attached. Extract the final total paid (Total / Grand Total / 实付 / 合计 / 合計 / 합계 / รวมสุทธิ, etc.), a concise English merchant/meal description, and the date if clearly printed. Unless the caption explicitly says otherwise, ALWAYS assume the sender (${input.senderMember ? `"${input.senderMember}"` : `"${input.senderTelegramName}"`}) paid the full receipt total and divide it equally among ALL members (splitMode="equal", splitAmong=null). Do NOT set clarificationNeeded just because there is no caption or split instructions.`,
          ]
        : [
            `6. If amount is missing or <= 0, set amount=0 and explain what's missing in clarificationNeeded.`,
          ]),
      `7. Only set clarificationNeeded if the total amount truly cannot be read/found, or if the payer cannot be matched to any member.`,
      ``,
      `User message: ${input.text || "(receipt photo with no extra caption — default payer = sender, equal split among everyone)"}`,
    ].join("\n");

    const contents: any[] = [{ text: prompt }];
    if (input.image) {
      contents.push({
        inlineData: {
          mimeType: input.image.mimeType,
          data: input.image.buffer.toString("base64"),
        },
      });
    }

    const response = await this.ai.models.generateContent({
      model: this.model,
      contents,
      config: {
        responseMimeType: "application/json",
        responseSchema: RESPONSE_SCHEMA as any,
        temperature: 0.1,
      },
    });

    const rawText = response.text;
    if (!rawText) {
      throw new Error("Gemini returned an empty response.");
    }

    const parsed = JSON.parse(rawText) as {
      kind: "expense" | "reimbursement";
      description: string;
      amount: number;
      currency: string;
      explicitBaseAmount?: number | null;
      paidBy: string;
      reimbursementTo?: string | null;
      splitMode?: "equal" | "exact" | "ratios";
      splitAmong?: string[] | null;
      exactAmounts?: Array<{ member: string; amount: number }> | null;
      ratios?: Array<{ member: string; weight: number }> | null;
      date?: string | null;
      category?: string | null;
      clarificationNeeded?: string | null;
    };

    const exactMap =
      parsed.exactAmounts && parsed.exactAmounts.length > 0
        ? Object.fromEntries(parsed.exactAmounts.map((x) => [x.member, x.amount]))
        : null;

    const ratiosMap =
      parsed.ratios && parsed.ratios.length > 0
        ? Object.fromEntries(parsed.ratios.map((x) => [x.member, x.weight]))
        : null;

    return {
      kind: parsed.kind,
      description: parsed.description?.trim() || "Expense",
      amount: Number(parsed.amount || 0),
      currency: (parsed.currency || input.defaultInputCurrency).toUpperCase(),
      explicitBaseAmount:
        typeof parsed.explicitBaseAmount === "number" && parsed.explicitBaseAmount > 0
          ? parsed.explicitBaseAmount
          : null,
      paidBy: parsed.paidBy,
      reimbursementTo: parsed.reimbursementTo ?? null,
      splitMode: parsed.splitMode ?? "equal",
      splitAmong: parsed.splitAmong ?? null,
      exactAmounts: exactMap,
      ratios: ratiosMap,
      date: parsed.date ?? null,
      category: parsed.category ?? null,
      clarificationNeeded: parsed.clarificationNeeded ?? null,
    };
  }

  /**
   * Scans any receipt photo in ANY language and extracts translated line items,
   * tax/service charges, discounts, currency, merchant, and total for itemized splitting.
   */
  async scanReceiptItems(input: ScanReceiptInput): Promise<ScannedReceipt> {
    const prompt = [
      `You are a multilingual receipt scanner for a group travel expense splitter.`,
      `Today's date: ${input.todayYmd}`,
      `Fallback currency if none is clearly indicated on the receipt: ${input.defaultInputCurrency}`,
      ``,
      `Instructions:`,
      `1. The receipt may be in ANY language (English, Chinese, Japanese, Korean, Thai, Vietnamese, French, Spanish, German, Italian, Malay, etc.).`,
      `2. Extract every purchased item/dish/product as a separate entry in \`items\`.`,
      `   - \`englishName\`: clear, concise English translation of the item name (e.g. "Spicy Beef Hotpot", "Iced Matcha Latte").`,
      `   - \`originalName\`: original text on the receipt if NOT English; set to null if already English.`,
      `   - \`quantity\`: integer quantity (default 1).`,
      `   - \`amount\`: the LINE TOTAL for that row (quantity × unit price, positive number).`,
      `   - Do NOT include subtotals, tax, service charge, tip, payment method, or change rows inside \`items\`.`,
      `3. \`taxAndService\`: combined separate taxes (GST/VAT/sales tax), service charge, or tip added on top of the item prices. Set 0 if prices are already tax-inclusive or none are listed separately.`,
      `4. \`discount\`: positive number for any total discount / voucher / coupon / rounding-down subtracted from the bill. Set 0 if none.`,
      `5. \`total\`: final grand total paid on the receipt. Check that sum(items.amount) + taxAndService - discount closely matches \`total\`.`,
      `6. \`currency\`: 3-letter uppercase ISO code inferred from currency symbols, country, language, or text on the receipt (e.g. JPY for Japanese receipts with ¥/円, CNY for Chinese receipts with ¥/元/RMB, KRW for Korean ₩/원, THB for Thai ฿, EUR for €, SGD for S$, etc.). Fall back to ${input.defaultInputCurrency} only if ambiguous.`,
      `7. \`merchant\`: concise English merchant or meal title (e.g. "Ichiran Ramen", "Supermarket Groceries").`,
      `8. \`date\`: YYYY-MM-DD if clearly printed on the receipt; otherwise null.`,
    ].join("\n");

    const response = await this.ai.models.generateContent({
      model: this.model,
      contents: [
        { text: prompt },
        {
          inlineData: {
            mimeType: input.image.mimeType,
            data: input.image.buffer.toString("base64"),
          },
        },
      ],
      config: {
        responseMimeType: "application/json",
        responseSchema: RECEIPT_SCAN_SCHEMA as any,
        temperature: 0.1,
      },
    });

    const rawText = response.text;
    if (!rawText) {
      throw new Error("Could not read receipt — Gemini returned an empty response.");
    }

    const parsed = JSON.parse(rawText) as {
      merchant?: string;
      currency?: string;
      date?: string | null;
      category?: string | null;
      detectedLanguage?: string | null;
      items?: Array<{
        englishName: string;
        originalName?: string | null;
        quantity?: number;
        amount: number;
      }>;
      taxAndService?: number;
      discount?: number;
      total?: number;
    };

    const items: ScannedReceiptItem[] = (parsed.items ?? [])
      .map((it) => {
        const englishName = String(it.englishName || it.originalName || "Item").trim();
        const rawOrig = it.originalName ? String(it.originalName).trim() : null;
        const originalName =
          rawOrig && rawOrig.toLowerCase() !== englishName.toLowerCase() ? rawOrig : null;
        const quantity =
          Number.isFinite(Number(it.quantity)) && Number(it.quantity) > 0
            ? Math.round(Number(it.quantity))
            : 1;
        const amount = Number(it.amount || 0);
        return { englishName, originalName, quantity, amount };
      })
      .filter((it) => Number.isFinite(it.amount) && it.amount > 0);

    const taxAndService = Math.max(0, Number(parsed.taxAndService || 0) || 0);
    const discount = Math.max(0, Number(parsed.discount || 0) || 0);
    const itemsSum = items.reduce((s, it) => s + it.amount, 0);
    const total =
      Number.isFinite(Number(parsed.total)) && Number(parsed.total) > 0
        ? Number(parsed.total)
        : Math.max(0, itemsSum + taxAndService - discount);

    // If receipt had a readable total but Gemini couldn't separate line items, return a single item fallback
    if (items.length === 0 && total > 0) {
      items.push({
        englishName: (parsed.merchant || "Receipt Total").trim(),
        originalName: null,
        quantity: 1,
        amount: total,
      });
    }

    if (items.length === 0) {
      throw new Error("No items or total could be read from that photo. Try a clearer, well-lit shot.");
    }

    const rawCur = String(parsed.currency || input.defaultInputCurrency)
      .trim()
      .toUpperCase();
    const currency = /^[A-Z]{3}$/.test(rawCur)
      ? rawCur
      : input.defaultInputCurrency.toUpperCase();

    return {
      merchant: (parsed.merchant || "Receipt Expense").trim(),
      currency,
      date: parsed.date && /^\d{4}-\d{2}-\d{2}$/.test(parsed.date) ? parsed.date : null,
      category: parsed.category || "FOOD_AND_DRINK",
      detectedLanguage: parsed.detectedLanguage?.trim() || null,
      items,
      taxAndService: Number(taxAndService.toFixed(2)),
      discount: Number(discount.toFixed(2)),
      total: Number(total.toFixed(2)),
    };
  }
}

export interface ScanReceiptInput {
  image: { buffer: Buffer; mimeType: string };
  defaultInputCurrency: string;
  todayYmd: string;
}

export interface ScannedReceiptItem {
  englishName: string;
  originalName: string | null;
  quantity: number;
  amount: number;
}

export interface ScannedReceipt {
  merchant: string;
  currency: string;
  date: string | null;
  category: string;
  detectedLanguage: string | null;
  items: ScannedReceiptItem[];
  taxAndService: number;
  discount: number;
  total: number;
}

const RECEIPT_SCAN_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    merchant: {
      type: Type.STRING,
      description: "Short, clean English merchant or meal title.",
    },
    currency: {
      type: Type.STRING,
      description: "3-letter uppercase ISO currency code detected from the receipt.",
    },
    date: {
      type: Type.STRING,
      nullable: true,
      description: "YYYY-MM-DD receipt date if clearly printed, else null.",
    },
    detectedLanguage: {
      type: Type.STRING,
      nullable: true,
      description: "Primary language of the receipt (e.g. 'Chinese', 'Japanese', 'Korean', 'English', 'Thai').",
    },
    category: {
      type: Type.STRING,
      enum: [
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
      ],
    },
    items: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          englishName: { type: Type.STRING },
          originalName: { type: Type.STRING, nullable: true },
          quantity: { type: Type.NUMBER },
          amount: { type: Type.NUMBER },
        },
        required: ["englishName", "amount"],
      },
      description: "Line items purchased (each amount is the line total for that row).",
    },
    taxAndService: {
      type: Type.NUMBER,
      description: "Total separate tax, VAT, GST, service charge, or tip (0 if included or none).",
    },
    discount: {
      type: Type.NUMBER,
      description: "Positive total discount / coupon / promo subtracted from the bill (0 if none).",
    },
    total: {
      type: Type.NUMBER,
      description: "Final grand total paid on the receipt.",
    },
  },
  required: ["merchant", "currency", "category", "items", "taxAndService", "discount", "total"],
};

