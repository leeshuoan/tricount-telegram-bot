export interface TelegramUser {
  id: number;
  is_bot?: boolean;
  first_name: string;
  last_name?: string;
  username?: string;
}

export interface TelegramChat {
  id: number;
  type: "private" | "group" | "supergroup" | "channel";
  title?: string;
}

export interface TelegramPhotoSize {
  file_id: string;
  file_unique_id: string;
  width: number;
  height: number;
  file_size?: number;
}

export interface TelegramMessage {
  message_id: number;
  from?: TelegramUser;
  chat: TelegramChat;
  date: number;
  text?: string;
  caption?: string;
  photo?: TelegramPhotoSize[];
  reply_to_message?: TelegramMessage;
}

export interface TelegramCallbackQuery {
  id: string;
  from: TelegramUser;
  message?: TelegramMessage;
  data?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

export interface InlineKeyboardButton {
  text: string;
  callback_data?: string;
  url?: string;
  web_app?: { url: string };
}

export interface InlineKeyboardMarkup {
  inline_keyboard: InlineKeyboardButton[][];
}

export interface TelegramChatMember {
  status: "creator" | "administrator" | "member" | "restricted" | "left" | "kicked" | string;
  is_member?: boolean;
}

export function isActiveChatMember(member: TelegramChatMember | null): boolean {
  if (!member) return false;
  if (member.status === "creator" || member.status === "administrator" || member.status === "member") {
    return true;
  }
  return member.status === "restricted" && member.is_member === true;
}

export interface TelegramApi {
  sendMessage(
    chatId: number,
    htmlText: string,
    options?: {
      replyToMessageId?: number;
      replyMarkup?: InlineKeyboardMarkup;
    }
  ): Promise<TelegramMessage>;
  editMessageText(
    chatId: number,
    messageId: number,
    htmlText: string,
    replyMarkup?: InlineKeyboardMarkup
  ): Promise<void>;
  deleteMessage(chatId: number, messageId: number): Promise<boolean>;
  answerCallbackQuery(callbackQueryId: string, text?: string): Promise<void>;
  downloadPhoto(fileId: string): Promise<{ buffer: Buffer; mimeType: string }>;
  getMe(): Promise<TelegramUser>;
  getChatMember(chatId: number, userId: number): Promise<TelegramChatMember | null>;
}

export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export class TelegramClient implements TelegramApi {
  private readonly baseUrl: string;
  private readonly fileBaseUrl: string;
  private meCache: TelegramUser | null = null;

  constructor(private readonly token: string) {
    if (!token) throw new Error("TELEGRAM_BOT_TOKEN is not set.");
    this.baseUrl = `https://api.telegram.org/bot${token}`;
    this.fileBaseUrl = `https://api.telegram.org/file/bot${token}`;
  }

  private async call<T>(method: string, payload: Record<string, unknown>): Promise<T> {
    const res = await fetch(`${this.baseUrl}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000),
    });
    const json = (await res.json()) as { ok: boolean; result?: T; description?: string };
    if (!res.ok || !json.ok) {
      throw new Error(`Telegram ${method} failed (${res.status}): ${json.description ?? "unknown error"}`);
    }
    return json.result as T;
  }

  async getMe(): Promise<TelegramUser> {
    if (this.meCache) return this.meCache;
    this.meCache = await this.call<TelegramUser>("getMe", {});
    return this.meCache;
  }

  async getChatMember(chatId: number, userId: number): Promise<TelegramChatMember | null> {
    try {
      return await this.call<TelegramChatMember>("getChatMember", {
        chat_id: chatId,
        user_id: userId,
      });
    } catch {
      return null;
    }
  }

  async deleteMessage(chatId: number, messageId: number): Promise<boolean> {
    try {
      await this.call("deleteMessage", {
        chat_id: chatId,
        message_id: messageId,
      });
      return true;
    } catch {
      return false;
    }
  }

  async sendMessage(
    chatId: number,
    htmlText: string,
    options?: {
      replyToMessageId?: number;
      replyMarkup?: InlineKeyboardMarkup;
    }
  ): Promise<TelegramMessage> {
    return this.call<TelegramMessage>("sendMessage", {
      chat_id: chatId,
      text: htmlText.slice(0, 4096),
      parse_mode: "HTML",
      disable_web_page_preview: true,
      ...(options?.replyToMessageId
        ? { reply_parameters: { message_id: options.replyToMessageId } }
        : {}),
      ...(options?.replyMarkup ? { reply_markup: options.replyMarkup } : {}),
    });
  }

  async editMessageText(
    chatId: number,
    messageId: number,
    htmlText: string,
    replyMarkup?: InlineKeyboardMarkup
  ): Promise<void> {
    await this.call("editMessageText", {
      chat_id: chatId,
      message_id: messageId,
      text: htmlText.slice(0, 4096),
      parse_mode: "HTML",
      disable_web_page_preview: true,
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    });
  }

  async answerCallbackQuery(callbackQueryId: string, text?: string): Promise<void> {
    await this.call("answerCallbackQuery", {
      callback_query_id: callbackQueryId,
      ...(text ? { text } : {}),
    });
  }

  async downloadPhoto(fileId: string): Promise<{ buffer: Buffer; mimeType: string }> {
    const file = await this.call<{ file_path?: string }>("getFile", { file_id: fileId });
    if (!file.file_path) throw new Error("Telegram getFile returned no file_path.");
    const res = await fetch(`${this.fileBaseUrl}/${file.file_path}`, {
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`Failed to download Telegram photo (${res.status}).`);
    const arrayBuf = await res.arrayBuffer();
    const ext = file.file_path.split(".").pop()?.toLowerCase();
    const mimeType =
      ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : "image/jpeg";
    return { buffer: Buffer.from(arrayBuf), mimeType };
  }
}
