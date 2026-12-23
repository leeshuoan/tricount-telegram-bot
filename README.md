# Tricount Telegram Bot (TypeScript + Vercel Serverless)

A free, serverless Telegram bot deployed on **Vercel Hobby** that logs expenses (from text or receipt photos!) directly to **Tricount** using **Gemini 3.5 Flash-Lite**.

- **Multi-group ready:** Add the bot to any Telegram group and run `/settricount <invite-link>` to link each chat to its own Tricount.
- **Embedded Telegram Mini App UI:** Browse expenses (with `CNY` + `SGD` split breakdowns), visual member balance bars, 1-tap "Mark Paid" settle-ups, and a Quick Add form—all inside Telegram (`public/index.html` + `/api/tricount`), authenticated with signed Telegram `initData`.
- **Defaults to `CNY` unless specified otherwise:** Automatically converts `CNY` (or any foreign currency) into your Tricount's base currency (e.g., `SGD`) and stores both `amount_local` (`CNY`), `amount` (`SGD`), and `exchange_rate` natively in Tricount.
- **Custom exchange rates:** Run `/setrate 0.185` or `/setrate 1 SGD = 5.40 CNY` per chat—or `/setrate auto` to use live FX rates.
- **One-tap receipt photo OCR & itemized "Who Ate What" splitter:** Send any receipt photo (in any language) with `/add`, or scan bills inside `/app` to auto-translate every dish + price, tap who shared each item, prorate tax/service charge & discounts, and save straight to Tricount.
- **Instant price converter (`/fx`) & trip spending stats (`/stats`, `/today`):** Convert any currency on the fly using your chat's live or custom FX rate, and view today's spend, daily averages, category breakdowns, and top cash fronters in chat or in `/app`.
- **Strict env-only whitelist + group sharing:** Controlled via `TELEGRAM_ALLOWED_HANDLES` in Vercel env—allowed users work everywhere (DMs & groups), and anyone sharing a Telegram group with an allowed user can automatically use the bot and Mini App inside that group.
- **Safe write previews & group auto-cleanup:** Always shows a preview with **`✅ Confirm`** / **`❌ Cancel`** buttons before writing or deleting anything. In group chats, both the user's command message and the bot's saved/cancelled message auto-delete 20 seconds later (make the bot a Group Admin with **Delete messages** permission so it can delete users' messages too).

---

## Commands

| Command | Description |
| --- | --- |
| `/app` *(or `/ui`)* | Open the embedded Tricount Mini App (Expenses, Balances, **Stats**, & **+ Add** with Equal / % / Exact / **Items receipt scanner**) |
| `/settricount <link>` | Link a Tricount invite URL (or key) to this Telegram chat |
| `/iam <name>` | Link your Telegram account to your Tricount member name (so `"I paid"` and photo `/add` work) |
| `/map [@user Name ...]` | Map one or all group members at once (multi-line, comma-separated, or reply to a message with `/map Name`) |
| `/setrate <rate>` | Set a custom FX rate (e.g. `/setrate 0.185`, `/setrate 1 SGD = 5.40 CNY`, or `/setrate auto`) |
| `/setcurrency <CODE>` | Change default input currency for this chat (e.g. `CNY`, `JPY`, `KRW`, `EUR`) |
| `/add [text]` | Quick add (`/add hotpot 240`, skips AI), natural language, or receipt photo with caption `/add` |
| `/fx [amount] [CUR]` | Instant price converter (e.g. `/fx 380`, `/fx 380 JPY`, `/fx 100 USD to EUR`, or `/fx` for a reference table) |
| `/stats` | Full trip spending stats: today's spend, avg/day, per person/day, category breakdown, and who's fronting the most cash |
| `/today` | Today's logged expenses, total spend, and per-person average |
| `/reimburse <text>` | Record a repayment between two members |
| `/balances` | View group balances and suggested settle-up transfers |
| `/recent [n]` | Show the latest transactions and their entry IDs |
| `/delete <entry_id>` | Delete an entry (with preview + confirmation) |
| `/help` | Show current chat settings and command reference |

---

## Free Deployment on Vercel (Step-by-Step)

### 1. Create a Telegram Bot
1. Message `@BotFather` on Telegram → `/newbot` → copy your **`TELEGRAM_BOT_TOKEN`**.
2. If you want to add it to trip group chats: `/setjoingroups` → Enable.
   - *(Tip: You can keep Group Privacy **enabled**—in groups the bot responds to `/add`, `/app`, `/balances`, `/settricount`, `/setrate`, `@mentions`, and replies so it never spams normal chat!)*
3. *(Optional, for opening the Mini App directly inside group chats)*: In `@BotFather`, run `/newapp`, pick your bot, set the Web App URL to `https://your-project.vercel.app`, and choose a short name (e.g. `tricount`). Put that short name in `TELEGRAM_MINI_APP_SHORT_NAME`.

### 2. Get a Free Gemini API Key
1. Go to [Google AI Studio](https://aistudio.google.com/apikey) and create a **`GEMINI_API_KEY`**.

### 3. Deploy to Vercel (Free Hobby Tier)
1. Push this folder to a GitHub repo and import it into [Vercel](https://vercel.com/new) (or run `npx vercel --prod`).
2. Add a free **Upstash Redis** database so `/settricount`, `/setrate`, `/iam`, and confirmation buttons persist across cold starts:
   - In your Vercel project → **Storage** → **Create Database** → **Upstash for Redis** (free tier) → connect it to your project.
   - This automatically injects `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` (or `KV_REST_API_URL` / `KV_REST_API_TOKEN`).
3. Add these Environment Variables in **Vercel Project Settings → Environment Variables**:
   - `TELEGRAM_BOT_TOKEN` — from `@BotFather`
   - `GEMINI_API_KEY` — from Google AI Studio
   - `TELEGRAM_ALLOWED_HANDLES` — **required** comma/space-separated list of allowed `@handles` and/or numeric Telegram IDs (e.g. `@leeshuoan,@friend1,@friend2`). The bot and Mini App are fail-closed if unset.
   - `TELEGRAM_WEBHOOK_SECRET` — any random string (generate via `openssl rand -hex 24`)
   - *(Optional)* `WEB_APP_URL` — `https://your-project.vercel.app` (auto-detected on Vercel if unset)
   - *(Optional)* `TELEGRAM_MINI_APP_SHORT_NAME` — short name from `@BotFather` `/newapp` for direct group-chat launches
   - *(Optional)* `DEFAULT_INPUT_CURRENCY=CNY`
   - *(Optional)* `ALLOWED_CHAT_IDS` — comma-separated chat IDs if you also want to lock to specific groups
4. Redeploy so the env vars take effect.

### 4. Register the Telegram Webhook
Run once from your machine (replacing the placeholders with your Vercel URL and secrets):

```bash
TELEGRAM_BOT_TOKEN="123456:ABC..." \
TELEGRAM_WEBHOOK_SECRET="your-random-secret" \
WEBHOOK_URL="https://your-project.vercel.app/api/webhook" \
npm run set-webhook
```

Verify the endpoint is live by opening `https://your-project.vercel.app/api/webhook` in your browser—you should see:
```json
{ "ok": true, "service": "tricount-telegram-bot", "persistentStore": true }
```

### 5. Set Up in Your Harbin’27 Group
1. Add your bot to the **Harbin’27** Telegram group.
2. Run:
   ```
   /settricount https://tricount.com/tXXXX
   ```
3. Each friend links their name once:
   ```
   /iam Shuoan
   ```
4. Optionally lock a custom exchange rate (e.g. YouTrip/money changer rate):
   ```
   /setrate 1 SGD = 5.40 CNY
   ```
5. Start logging!
   - `/add 240 hotpot everyone except Joey`
   - `/add 45 SGD taxi to Changi`
   - Send a Chinese receipt photo with caption `/add I paid`

---

## Local Verification

```bash
npm install
npm run typecheck
npm test            # Unit tests (no network)
npm run test:live   # Live smoke test against Tricount API + live FX
```
