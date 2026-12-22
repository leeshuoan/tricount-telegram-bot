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
      `1. Default currency is ALWAYS ${input.defaultInputCurrency} unless the user or receipt explicitly states another currency (like SGD, S$, USD, $, HKD, etc.). Note: ¥ / RMB / 元 / 块 / CNY all mean CNY.`,
      `2. If the user provides BOTH the foreign amount and exact billed ${input.tricountCurrency} amount (e.g. "240 CNY (44.80 SGD)"), set amount=240, currency="CNY", explicitBaseAmount=44.80.`,
      `3. For "everyone except X", set splitMode="equal" and splitAmong to all members EXCEPT X.`,
      `4. If no split is specified, ALWAYS set splitMode="equal" and splitAmong=null (meaning divide total equally among ALL members in the group).`,
      ...(isPhoto
        ? [
            `5. RECEIPT PHOTO MODE: A receipt photo is attached. Extract the final total paid (实付 / 合计 / 总计 / Total / Grand Total), a concise merchant/meal description, and the date if clearly printed. Unless the caption explicitly says otherwise, ALWAYS assume the sender (${input.senderMember ? `"${input.senderMember}"` : `"${input.senderTelegramName}"`}) paid the full receipt total and divide it equally among ALL members (splitMode="equal", splitAmong=null). Do NOT set clarificationNeeded just because there is no caption or split instructions.`,
          ]
        : [
            `5. If amount is missing or <= 0, set amount=0 and explain what's missing in clarificationNeeded.`,
          ]),
      `6. Only set clarificationNeeded if the total amount truly cannot be read/found, or if the payer cannot be matched to any member.`,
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
}
