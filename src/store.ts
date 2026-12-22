import { Redis } from "@upstash/redis";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ChatConfig,
  ExpenseDraft,
  LinkedChatSummary,
  TricountSession,
} from "./types.js";

const DEFAULT_INPUT_CURRENCY = (process.env.DEFAULT_INPUT_CURRENCY || "CNY").toUpperCase();
const DRAFT_TTL_SECONDS = 30 * 60; // 30 minutes
const LOCAL_STORE_PATH = join(tmpdir(), "tricount-telegram-bot-store.json");
const LINKED_CHATS_KEY = "tricount:linked_chats";
const ALLOWED_USER_IDS_KEY = "tricount:allowed_user_ids";

interface LocalStoreData {
  chats: Record<string, ChatConfig>;
  drafts: Record<string, { value: ExpenseDraft; expiresAt: number }>;
  allowedUserIds: number[];
  session?: TricountSession;
}

export interface Store {
  readonly isPersistent: boolean;
  getChatConfig(chatId: number): Promise<ChatConfig>;
  saveChatConfig(chatId: number, config: ChatConfig): Promise<void>;
  listLinkedChats(): Promise<LinkedChatSummary[]>;
  saveDraft(draft: ExpenseDraft): Promise<void>;
  getDraft(id: string): Promise<ExpenseDraft | null>;
  consumeDraft(id: string): Promise<ExpenseDraft | null>;
  deleteDraft(id: string): Promise<void>;
  getTricountSession(): Promise<TricountSession | null>;
  saveTricountSession(session: TricountSession): Promise<void>;
  /** Records numeric Telegram IDs seen for explicitly allowed users (used for group membership checks). */
  recordAllowedUserId(userId: number): Promise<void>;
  getKnownAllowedUserIds(): Promise<number[]>;
}

export function defaultChatConfig(): ChatConfig {
  const defaultUrl = process.env.DEFAULT_TRICOUNT_URL?.trim();
  const keyMatch = defaultUrl?.match(/tricount\.com\/(?:[a-z]{2}\/)?(?:tricount\/)?([A-Za-z0-9]+)/);
  const tricountKey = keyMatch
    ? keyMatch[1]
    : defaultUrl && /^[A-Za-z0-9]+$/.test(defaultUrl)
      ? defaultUrl
      : undefined;
  return {
    tricountKey,
    defaultInputCurrency: DEFAULT_INPUT_CURRENCY,
    customRates: {},
    memberMap: {},
  };
}

class UpstashStore implements Store {
  readonly isPersistent = true;
  private redis: Redis;

  constructor(url: string, token: string) {
    this.redis = new Redis({ url, token });
  }

  private chatKey(chatId: number): string {
    return `tricount:chat:${chatId}`;
  }

  private draftKey(id: string): string {
    return `tricount:draft:${id}`;
  }

  async getChatConfig(chatId: number): Promise<ChatConfig> {
    const raw = await this.redis.get<ChatConfig>(this.chatKey(chatId));
    if (!raw) return defaultChatConfig();
    return {
      ...defaultChatConfig(),
      ...raw,
      customRates: raw.customRates ?? {},
      memberMap: raw.memberMap ?? {},
    };
  }

  async saveChatConfig(chatId: number, config: ChatConfig): Promise<void> {
    await this.redis.set(this.chatKey(chatId), config);
    if (config.tricountKey) {
      const summary: LinkedChatSummary = {
        chatId,
        tricountKey: config.tricountKey,
        tricountTitle: config.tricountTitle || config.tricountKey,
        tricountCurrency: config.tricountCurrency || "SGD",
      };
      await this.redis.hset(LINKED_CHATS_KEY, { [String(chatId)]: summary });
    }
  }

  async listLinkedChats(): Promise<LinkedChatSummary[]> {
    const raw = await this.redis.hgetall<Record<string, LinkedChatSummary>>(LINKED_CHATS_KEY);
    if (!raw) return [];
    return Object.values(raw).sort((a, b) => a.tricountTitle.localeCompare(b.tricountTitle));
  }

  async saveDraft(draft: ExpenseDraft): Promise<void> {
    await this.redis.set(this.draftKey(draft.id), draft, { ex: DRAFT_TTL_SECONDS });
  }

  async getDraft(id: string): Promise<ExpenseDraft | null> {
    return (await this.redis.get<ExpenseDraft>(this.draftKey(id))) ?? null;
  }

  async consumeDraft(id: string): Promise<ExpenseDraft | null> {
    const key = this.draftKey(id);
    const draft = await this.redis.getdel<ExpenseDraft>(key);
    return draft ?? null;
  }

  async deleteDraft(id: string): Promise<void> {
    await this.redis.del(this.draftKey(id));
  }

  async getTricountSession(): Promise<TricountSession | null> {
    return (await this.redis.get<TricountSession>("tricount:session")) ?? null;
  }

  async saveTricountSession(session: TricountSession): Promise<void> {
    await this.redis.set("tricount:session", session);
  }

  async recordAllowedUserId(userId: number): Promise<void> {
    if (!Number.isFinite(userId)) return;
    await this.redis.sadd(ALLOWED_USER_IDS_KEY, String(userId));
  }

  async getKnownAllowedUserIds(): Promise<number[]> {
    const members = await this.redis.smembers<string[]>(ALLOWED_USER_IDS_KEY);
    return (members ?? []).map((m) => Number(m)).filter((n) => Number.isFinite(n));
  }
}

class LocalTmpStore implements Store {
  readonly isPersistent = false;
  private filePath: string;

  constructor(filePath = LOCAL_STORE_PATH) {
    this.filePath = filePath;
  }

  private read(): LocalStoreData {
    try {
      if (existsSync(this.filePath)) {
        const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as Partial<LocalStoreData>;
        return {
          chats: parsed.chats ?? {},
          drafts: parsed.drafts ?? {},
          allowedUserIds: parsed.allowedUserIds ?? [],
          session: parsed.session,
        };
      }
    } catch {
      // Ignore corrupt tmp file and start fresh.
    }
    return { chats: {}, drafts: {}, allowedUserIds: [] };
  }

  private write(data: LocalStoreData): void {
    const dir = join(this.filePath, "..");
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(this.filePath, JSON.stringify(data), "utf8");
  }

  async getChatConfig(chatId: number): Promise<ChatConfig> {
    const data = this.read();
    const raw = data.chats[String(chatId)];
    if (!raw) return defaultChatConfig();
    return {
      ...defaultChatConfig(),
      ...raw,
      customRates: raw.customRates ?? {},
      memberMap: raw.memberMap ?? {},
    };
  }

  async saveChatConfig(chatId: number, config: ChatConfig): Promise<void> {
    const data = this.read();
    data.chats[String(chatId)] = config;
    this.write(data);
  }

  async listLinkedChats(): Promise<LinkedChatSummary[]> {
    const data = this.read();
    return Object.entries(data.chats)
      .filter(([, cfg]) => Boolean(cfg.tricountKey))
      .map(([chatIdStr, cfg]) => ({
        chatId: Number(chatIdStr),
        tricountKey: cfg.tricountKey!,
        tricountTitle: cfg.tricountTitle || cfg.tricountKey!,
        tricountCurrency: cfg.tricountCurrency || "SGD",
      }))
      .sort((a, b) => a.tricountTitle.localeCompare(b.tricountTitle));
  }

  async saveDraft(draft: ExpenseDraft): Promise<void> {
    const data = this.read();
    data.drafts[draft.id] = {
      value: draft,
      expiresAt: Date.now() + DRAFT_TTL_SECONDS * 1000,
    };
    this.write(data);
  }

  async getDraft(id: string): Promise<ExpenseDraft | null> {
    const data = this.read();
    const entry = data.drafts[id];
    if (!entry || entry.expiresAt < Date.now()) return null;
    return entry.value;
  }

  async consumeDraft(id: string): Promise<ExpenseDraft | null> {
    const data = this.read();
    const entry = data.drafts[id];
    delete data.drafts[id];
    this.write(data);
    if (!entry || entry.expiresAt < Date.now()) return null;
    return entry.value;
  }

  async deleteDraft(id: string): Promise<void> {
    const data = this.read();
    delete data.drafts[id];
    this.write(data);
  }

  async getTricountSession(): Promise<TricountSession | null> {
    return this.read().session ?? null;
  }

  async saveTricountSession(session: TricountSession): Promise<void> {
    const data = this.read();
    data.session = session;
    this.write(data);
  }

  async recordAllowedUserId(userId: number): Promise<void> {
    if (!Number.isFinite(userId)) return;
    const data = this.read();
    if (!data.allowedUserIds.includes(userId)) {
      data.allowedUserIds.push(userId);
      this.write(data);
    }
  }

  async getKnownAllowedUserIds(): Promise<number[]> {
    return this.read().allowedUserIds;
  }
}

let cachedStore: Store | null = null;

export function getStore(): Store {
  if (cachedStore) return cachedStore;
  const url = (process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || "").trim();
  const token = (process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || "").trim();
  if (url && token) {
    cachedStore = new UpstashStore(url, token);
  } else {
    cachedStore = new LocalTmpStore();
  }
  return cachedStore;
}

export function createMemoryStore(): Store {
  const chats = new Map<number, ChatConfig>();
  const drafts = new Map<string, ExpenseDraft>();
  const allowedIds = new Set<number>();
  let session: TricountSession | null = null;

  return {
    isPersistent: false,
    async getChatConfig(chatId) {
      const existing = chats.get(chatId);
      if (!existing) return defaultChatConfig();
      return {
        ...existing,
        customRates: { ...existing.customRates },
        memberMap: { ...existing.memberMap },
      };
    },
    async saveChatConfig(chatId, config) {
      chats.set(chatId, {
        ...config,
        customRates: { ...config.customRates },
        memberMap: { ...config.memberMap },
      });
    },
    async listLinkedChats() {
      return [...chats.entries()]
        .filter(([, cfg]) => Boolean(cfg.tricountKey))
        .map(([chatId, cfg]) => ({
          chatId,
          tricountKey: cfg.tricountKey!,
          tricountTitle: cfg.tricountTitle || cfg.tricountKey!,
          tricountCurrency: cfg.tricountCurrency || "SGD",
        }))
        .sort((a, b) => a.tricountTitle.localeCompare(b.tricountTitle));
    },
    async saveDraft(draft) {
      drafts.set(draft.id, draft);
    },
    async getDraft(id) {
      return drafts.get(id) ?? null;
    },
    async consumeDraft(id) {
      const d = drafts.get(id) ?? null;
      drafts.delete(id);
      return d;
    },
    async deleteDraft(id) {
      drafts.delete(id);
    },
    async getTricountSession() {
      return session;
    },
    async saveTricountSession(s) {
      session = s;
    },
    async recordAllowedUserId(userId) {
      if (Number.isFinite(userId)) allowedIds.add(userId);
    },
    async getKnownAllowedUserIds() {
      return [...allowedIds];
    },
  };
}
