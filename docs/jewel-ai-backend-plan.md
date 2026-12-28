# Jewel AI: backend plan (ServerProjextX)

Status: **phase 1 (text chat on Llama + DeepSeek, wallet, holds, admin grants) is built**. See CLAUDE.md "Jewel AI". Not yet done: the gift-redeem hook (it waits for the game-tab `kind = 'ai_credit'` work), the RapidRouter webhook receiver and the OpenRouter fallback (phase 1b). Open questions in §13 used the recommended defaults: Llama + DeepSeek, cancel refunded only before ~200 tokens, device-only threads.
Date: 2026-12-28. Scope: ServerProjextX only. The app's Game tab redesign is planned separately
(`game-tab-implementation-plan.md` in the shared session notes); section 6.4 says how the two meet.

Design canvas: https://claude.ai/artifact/6RfybUuWMvAgZ9Vw1943oB (screens 2–16).

Rules this plan keeps, from the design:
- Users never see tokens or money. Units are per kind: chat = **answers**, image = **images**,
  video = **videos**, audio = **minutes**. "AI credits" is a category name, never a number.
- Balances are per model, in lots, and each lot expires.
- **Auto** spends only Fast (open-source) models, the lot that expires soonest first. It never
  touches Smart (closed) models unless the user picks one.
- In a group, only the asker pays. Everyone can read the answer free. If the asker has no balance,
  nothing is sent.
- A shared ＠Jewel AI answer carries no chat jewel.

---

## 0. What RapidRouter actually offers (checked on its docs today)

I read these pages on 2026-12-28: `/docs` (quickstart), `/docs/auth`, `/docs/streaming`,
`/docs/chat`, `/docs/media`, `/docs/voice`, `/docs/routing`, `/docs/budgets`, `/docs/alerts`,
`/docs/limits`, `/docs/errors`, `/docs/idempotency`, `/docs/end-users`, `/docs/data`,
`/docs/provider-data`, `/docs/capture`, `/docs/guardrails`, `/docs/provisioning`, `/docs/free-tier`,
`/docs/models` and `/pricing`. I also read the public `GET /api/v1/models` and
`GET /api/v1/media/models` lists.

| Topic | What the docs say | What it means for us |
|---|---|---|
| Auth | `Authorization: Bearer <key>`. The secret is shown once and stored only as a hash. Each key can have its own monthly cap. | The key lives only in the server's env/secret. Lost key → rotate. |
| Chat | `POST /api/v1/chat/completions`, OpenAI shape, plus `provider`, and `usage.cost` in USD. | One client for RapidRouter and OpenRouter. |
| Streaming | SSE, `data: [DONE]`. Send `stream_options: { include_usage: true }` to get a last chunk with empty `choices` holding `usage` + `cost`. A cancelled stream stops generating and is billed only for what was produced. | We proxy SSE and record cost from the last chunk. If the user cancels, no usage chunk arrives, so we estimate the cost (§3.4). |
| Media | `POST /images/generations` (n 1–4, billed per image returned), `/audio/speech` (per character), `/audio/transcriptions` (per minute, base64 WAV), `/videos/generations` + `/videos/generations/status` (async; flat price, debited when the render starts; nothing billed on upstream failure), `/translate`. Media responses use `{ ok, data: { ..., cost } }`. "A failed generation bills nothing." | Images and audio are synchronous. Video needs a job table and polling. |
| Voice pipeline | `POST /voice/chat`: STT → chat → TTS in one call, non-stream, up to 15 MB. | Later, for voice notes to Jewel AI. Not in v1. |
| Routing | Provider failover inside one model. `provider.max_price` (USD per 1M) skips dearer routes. `allow_fallbacks`. | Set `max_price` per model as a cost guard. Our own model switching stays between answers only. |
| Budgets | Key monthly cap (402 `key_cap_reached`), key limit daily/weekly/monthly (402 `key_limit_reached`), account budget (403 `budget_exceeded`). Webhook events `key.limit_reached` / `budget.exceeded`. `GET /api/v1/credits` → `balance_inr`. | These are the backstops. See §9. |
| Alerts | Daily/monthly USD thresholds by email, WhatsApp or webhook, checked every 5 min. Automatic anomaly alert (≥ $1/hour and ≥ 5× the 7-day average). | Turn on all three. |
| **Rate limits** | Per key: 1 request/s per $ of balance (60–1,200 a minute). **In flight per account: 1 per $0.05 of balance, at least 8, at most 64.** | **64 answers streaming at once across the whole app** is a hard ceiling unless they raise it (they offer to, per key). See §9.3. |
| Idempotency | `Idempotency-Key` on **non-streaming** chat only. Ignored on streams. | Our own `requestId` makes retries safe on our side. |
| End users | Send `user` = a stable id or hash, never a phone or name. OpenAI/Anthropic get an anonymous code, so they can block one user, not our whole account. A repeat offender can pause a provider for the whole account (403 `provider_policy_hold`). | Send `user = HMAC(userId)`. |
| Data | "We do not store your prompts or the model's responses." Only metadata (model, provider, tokens, cost, key, time) is kept. Capture is off unless a key's owner turns it on (1/7/30 days). Pricing page lists "Route only to zero-retention providers" as a data setting. | Keep capture off. Turn on zero-retention routing and test every catalog model with it, since it can leave a model with no route (403). |
| Guardrails | Optional per-key policies: injection, secrets, PII (incl. Aadhaar, PAN, UPI), moderation (Llama Guard, billed), custom. A reply check holds the whole stream until it ends. | Pattern checks are free. Reply moderation would kill streaming. See §9.5. |
| Free tier | 50 free requests a day per **account** (1,000 after $10 lifetime spend). | Useless for end users, as expected. |
| Provisioning | A management key (`sk-rr-mgmt-…`) creates runtime keys with `limit_usd`, `monthly_cap_usd` and `allowed_models`. | Create our 3 runtime keys by hand in the dashboard. The server never holds a management key. |
| Pricing | List price per model plus a 5% fee on each top-up, an FX margin of 4% (₹96.67/$ today vs market ₹92.95), and 18% GST on the invoice. UPI AutoPay auto top-up exists. | Planning rate: **₹120 per $ of usage** if GST is not claimed, about ₹101.5 if it is. |

**Catalog check against our model list** (ids from `GET /api/v1/models` and `/media/models` today):

- Present: Llama (`meta-llama/meta-llama-3.1-8b-instruct`, `meta-llama/llama-3.3-70b-instruct`,
  `meta-llama/llama-4-scout-17b-16e-instruct`), Qwen (`qwen/qwen4-35b-a3b`, `qwen/qwen3.8-flash`),
  DeepSeek (`deepseek/deepseek-v4-flash`), Sarvam (`sarvam/sarvam-105b`), Gemini
  (`google/gemini-3.1-flash-lite`, `google/gemini-3.6-flash`, `google/gemini-4-carbon`), Claude
  (`anthropic/claude-haiku-5-5`, `anthropic/claude-sonnet-5-6`, `anthropic/claude-fable-5-2`), GPT
  (`openai/gpt-6-luna`, `openai/gpt-6.3-astra`, and the open-weight `openai/gpt-oss-120b`), FLUX
  (`black-forest-labs/flux.1-schnell`, `flux-2-klein-4b`, `flux.2-pro`), Wan
  (`wan-ai/wan2.2-t2v-a14b`), LTX-Video (`lightricks/ltx-2.3-fast`), Veo (`google/veo-3.1-fast`),
  Whisper (`openai/whisper-large-v3-turbo`), Kokoro (`hexgrad/kokoro-82m`), ElevenLabs
  (`elevenlabs/eleven-flash-v2.5`), Bulbul (`sarvam/bulbul-v3`), plus Sarvam STT (`sarvam/saarika-v2`).
- **Missing today: Stable Diffusion and Kling.** No `stability`/`sdxl`/`sd3` or `kling` id in
  `/media/models`. Either drop them, swap in FLUX.2 klein / Wan image, or serve them through the
  fallback gateway (open question 3).
- **Media unit prices are not in the public JSON.** The model pages render them client-side. I have
  only the brief's figures (FLUX.1 Schnell ₹0.05 an image, Wan 2.2 ₹15.95 a clip) and the docs'
  example of Veo 3.1 Fast at **$1.248 a clip (about ₹150 at our planning rate)**. Read them from the
  dashboard before setting video gift sizes.
- Surprise worth acting on: some "Smart" (closed) models now cost the same as the open ones.
  `anthropic/claude-haiku-5-5` and `openai/gpt-6-luna` are $0.10/$0.50 per 1M, about the price of
  Llama 3.3 70B. Smart doesn't have to mean expensive (§2.3).

**OpenRouter as the fallback.** It uses the same chat shape and also returns `usage.cost`. Things to
verify when we build it: whether `usage` needs `usage: { include: true }` on its API version, its
error envelope (different from RapidRouter's `{ ok:false, error:{code} }`), and its model ids
(similar `vendor/model` form, not always the same string). Its media APIs differ (images come through
chat with `modalities`, and there's no video or TTS that matches), so **the fallback covers chat
only**. Image/audio/video get a "not available right now" with the unit refunded.

---

## 1. Where this fits in ServerProjextX

What exists (read today):
- `routes/index.js` puts each route behind `passport.authenticate('jwt', { session: false })`.
  `req.user.id` is the `jcusers.id` from a 30-minute access JWT, trusted as-is (`utils/passport.js`).
  `requireAppCheck` exists but only guards registration. `requireScalar` guards ids passed to knex.
- Controllers are plain modules on the shared `db/knex.js`. Errors go to `app.js`'s handler, and
  `utils/logSafe.js` keeps tokens, bodies and messages out of logs.
- `controllers/tasksgift.js` `redeemGiftTask` checks level, jewels and stock, and spends jewels in
  one transaction. The game-tab plan extends `gifttasks` with `kind = 'ai_credit'` and a `reward`
  JSON of `{ modelId, amount, unit, validDays, … }`.
- Play billing: `utils/iapCatalog.js` (consumables), `utils/googlePlay.js` (androidpublisher
  client), `utils/playPurchases.js` (credit once by `token_hash`, consume after crediting, revoke on
  void), `controllers/iap.js` (`/iap/google/verify`, `/iap/purchases`, `POST /play/rtdn/:secret`,
  which today ignores `subscriptionNotification`), and `scripts/play-reconcile.js`.
- Config: `utils/config.js` reads `process.env`, and `.env.example` is the source of truth for the
  `serverprojectx/app-secrets` Secrets Manager blob (ChatServerConf user-data).
- Deletion/reset: `utils/deleteUser.js` `USER_ID_TABLES` is used by deletion and admin reset.
  `test/helpers/db.js` `MUTABLE_TABLES` lists what tests truncate.
- Message jewels: the sender's app gets a signed lot from `/getJewels` and attaches jewels to
  outgoing messages. So "no jewel on an AI answer" is enforced by the asker's app not attaching one
  (§7). The server can't see XMPP messages here.

New files (all CommonJS, same style as the rest):

| File | Role |
|---|---|
| `utils/aiGateway.js` | The only module that talks to RapidRouter/OpenRouter. It holds the keys. |
| `utils/aiCatalog.js` | Our model list: key → gateway ids, kind, tier, unit, caps, price guard. Like `iapCatalog.js`. |
| `utils/aiCredits.js` | Lots and ledger: `grant`, `hold`, `settle`, `release`, `revoke`, `balances`, `expire`. The only writer of credit tables. |
| `utils/aiContext.js` | System prompts per purpose, token estimate, history trimming, input validation. |
| `utils/aiRouting.js` | Picks the model and lot for Auto or an explicit pick. |
| `controllers/ai.js` | HTTP handlers: wallet, models, chat SSE, holds, media, gateway webhook. |
| `routes/ai.js` | Mounted at `/ai/`, with JWT + App Check + rate limits at router level (webhook excepted). |
| `scripts/ai-expire.js` | Cron: writes `expire` ledger rows for lots past expiry, and releases stale holds. |
| `scripts/ai-cost-report.js` | Cost per model and per purpose, in $ and ₹, to tune gift sizes. |
| `scripts/ai-gateway-check.js` | Cron: reads `GET /credits` balance and alerts when low. Also a manual smoke test against a real key. |

---

## 2. Model catalog (`utils/aiCatalog.js`)

The catalog lives in code, like `iapCatalog.js`, so it's reviewed and tested and needs no admin UI.
Runtime switches (kill switch, per-model off) come from env first and an `ai_settings` table later
if the admin console needs them.

### 2.1 Shape

```js
llama: {
  key: 'llama',                 // stable; stored in lots/ledger; matches gift reward.modelId
  name: 'Llama', maker: 'Meta',
  kind: 'chat',                 // chat | image | video | audio_stt | audio_tts
  tier: 'fast',                 // fast (open source) | smart (closed)
  unit: 'answer',               // answer | image | video | second (audio, shown as minutes)
  ids: { rapidrouter: 'meta-llama/llama-3.3-70b-instruct', openrouter: 'meta-llama/llama-3.3-70b-instruct' },
  caps: { maxInputTokens: 4000, maxOutputTokens: 1000 },
  priceGuard: { prompt: 0.15, completion: 0.50 },   // USD/1M → provider.max_price (1.5× list)
  expectedUsd: { in: 0.10, out: 0.32 },             // for estimating a cancelled stream's cost
  enabled: true
}
```

Our **key** is what the app and gifts use (`llama`). The RapidRouter id behind it can be changed
(Llama 3.3 → Llama 4 Scout) without touching anyone's balance. Changing what a key *means* (for
example `claude` from Haiku to Sonnet) is a pricing decision, so it gets a new key (`claude-sonnet`).

### 2.2 Proposed entries (phase marked)

Worst-case cost per unit at our caps (4,000 in / 1,000 out), list price ×1 USD, and ₹ at the ₹120
planning rate:

| Key | Name shown | Tier | RapidRouter id | $/1M in / out | Worst case / answer | Phase |
|---|---|---|---|---|---|---|
| `llama` | Llama | Fast | `meta-llama/llama-3.3-70b-instruct` | 0.10 / 0.32 | $0.00072 ≈ ₹0.09 | 1 |
| `deepseek` | DeepSeek | Fast | `deepseek/deepseek-v4-flash` | 0.09 / 0.18 | $0.00054 ≈ ₹0.06 | 1 |
| `sarvam` | Sarvam | Fast | `sarvam/sarvam-105b` | 0.108 / 0.269 | $0.00070 ≈ ₹0.08 | 1b (Indic) |
| `qwen` | Qwen | Fast | `qwen/qwen4-35b-a3b` | 0.057 / 0.339 | $0.00057 ≈ ₹0.07 | 2 |
| `gpt-oss` | GPT (open) | Fast | `openai/gpt-oss-120b` | 0.037 / 0.17 | $0.00032 ≈ ₹0.04 | 2 (optional) |
| `claude` | Claude | Smart | `anthropic/claude-haiku-5-5` | 0.10 / 0.50 | $0.00090 ≈ ₹0.11 | 2 |
| `gpt` | GPT | Smart | `openai/gpt-6-luna` | 0.10 / 0.50 | $0.00090 ≈ ₹0.11 | 2 |
| `gemini` | Gemini | Smart | `google/gemini-3.1-flash-lite` | 0.25 / 1.50 | $0.0025 ≈ ₹0.30 | 2 |
| `gemini-pro` | Gemini Pro | Smart | `google/gemini-4-carbon` | 4 / 20 | $0.036 ≈ ₹4.32 | later, tiny gifts |
| `claude-sonnet` | Claude Sonnet | Smart | `anthropic/claude-sonnet-5-6` | 2 / 10 | $0.018 ≈ ₹2.16 | later |
| `claude-fable` | Claude Fable | Smart | `anthropic/claude-fable-5-2` | 8 / 40 | $0.072 ≈ ₹8.64 | maybe never |
| `flux` | FLUX | Fast | `black-forest-labs/flux.1-schnell` | per image (₹0.05 list) | ≈ ₹0.06 | 3 |
| `wan` | Wan | Fast | `wan-ai/wan2.2-t2v-a14b` | per clip (₹15.95 list) | ≈ ₹20 | 4 |
| `ltx` | LTX-Video | Fast | `lightricks/ltx-2.3-fast` | per clip (read dashboard) | ? | 4 |
| `veo` | Veo | Smart | `google/veo-3.1-fast` | ~$1.25/clip | ≈ ₹150 | 4, if ever |
| `whisper` | Whisper | Fast | `openai/whisper-large-v3-turbo` | per minute | read dashboard | 3 |
| `kokoro` | Kokoro | Fast | `hexgrad/kokoro-82m` | per char | read dashboard | 3 |
| `bulbul` | Bulbul | Fast* | `sarvam/bulbul-v3` | per char | read dashboard | 3 |
| `elevenlabs` | ElevenLabs | Smart | `elevenlabs/eleven-flash-v2.5` | per char | read dashboard | 3 |
| `stable-diffusion`, `kling` | — | — | **not on RapidRouter today** | — | — | open q. 3 |

\*Sarvam's models are not open-weight in every case. Fast/Smart should be decided per model by
"open weights or not". Sarvam 105B and Bulbul need a decision (open question 4).

### 2.3 Fast vs Smart is a licence label, not a price label

Haiku 5.5 and GPT-6 Luna cost about what Llama 3.3 70B costs. They can be generous gifts too. Only
the top closed models (Sonnet, Gemini 4 Carbon, Fable, Astra, Veo) need small gift sizes. Auto
still never touches Smart, as designed.

### 2.4 Per-request caps by kind

| Kind | Cap per request |
|---|---|
| chat | `max_tokens` 1,000. Input trimmed to ≤ 4,000 estimated tokens (§4). Reasoning set to off/low where the model allows it, because reasoning tokens bill as output. `provider.max_price` = `priceGuard`. |
| image | `n = 1`, fixed size (1024²), prompt ≤ 1,000 chars. |
| video | the model's pinned duration and resolution (RapidRouter pins them so the price is flat), prompt ≤ 1,000 chars. |
| STT | ≤ 120 s of audio per request (body ≤ 4 MB), billed in seconds. |
| TTS | ≤ 1,500 chars per request (about 1.5–2 minutes of speech). |

---

## 3. Balances in units (`utils/aiCredits.js`)

### 3.1 Tables

```
ai_credit_lots
  id               bigint pk
  user_id          int unsigned  → jcusers.id
  model_key        varchar(32)   (catalog key)
  unit             varchar(8)    answer | image | video | second
  units_granted    int
  units_left       int           ≥ 0
  expires_at       datetime
  source           varchar(16)   gift | purchase | admin | promo
  source_ref       varchar(128)  gift redeem id, Play orderId, adminlogs id …
  created_at       timestamp
  unique (source, source_ref, model_key)          ← makes every grant idempotent
  index (user_id, model_key, expires_at)

ai_credit_ledger            (append-only; the wallet history reads this)
  id               bigint pk
  user_id          int unsigned
  lot_id           bigint null
  model_key        varchar(32)
  delta            int           +grant, −spend, +refund, −expire, −revoke, ±admin
  reason           varchar(12)   grant | spend | refund | expire | revoke | admin
  request_id       char(26) null → ai_requests.id
  created_at       timestamp
  index (user_id, id)

ai_requests                 (one row per answer/image/video/audio job; metadata only, no content)
  id               char(26) pk   (ULID, server-made)
  user_id          int unsigned
  client_request_id varchar(64)  unique(user_id, client_request_id)  ← retry-safe
  purpose          varchar(12)   thread | private_ask | catch_up | group_ask | image | video | stt | tts
  model_key        varchar(32)
  gateway          varchar(12)   rapidrouter | openrouter
  gateway_model    varchar(128)
  lot_id           bigint
  units            int           1 for answer/image/video, seconds for audio
  status           varchar(10)   held | running | done | failed | cancelled | expired
  hold_expires_at  datetime null (group holds)
  prompt_tokens    int null,  completion_tokens int null
  cost_usd         decimal(12,8) null
  cost_estimated   boolean       true when no usage chunk came (cancelled stream)
  provider         varchar(32) null, gateway_request_id varchar(64) null
  error_code       varchar(48) null
  latency_ms       int null, first_token_ms int null
  created_at, finished_at
  index (user_id, status), index (created_at), index (model_key, created_at)
```

Why lots plus a ledger, not the single "sum of grants minus usage" ledger the game-tab plan
sketched: spending soonest-expiry-first and expiring a lot with units left both need a per-lot
remainder. With `units_left` on the lot row, `SELECT … FOR UPDATE` on that user's lots is the lock
that prevents two parallel requests from spending the same last unit. The ledger stays append-only
for history and audit. **This replaces the `ai_credit_ledger` shape in the game-tab plan.** Its
redeem calls `aiCredits.grant()` and never writes the tables itself (§6.4).

### 3.2 Operations (all in one DB transaction each)

- `grant(trx, userId, { modelKey, units, validDays | expiresAt, source, sourceRef })` inserts the
  lot and a `grant` ledger row. A duplicate `(source, source_ref, model_key)` is a no-op that
  returns the existing lot, so a retried redeem or RTDN can't double-grant.
- `hold(userId, { modelKey | 'auto', units, purpose, clientRequestId })` locks the user's usable
  lots (`units_left > 0 AND expires_at > now()`), picks one (§5), does `units_left -= units`,
  inserts an `ai_requests` row (`held` or `running`) and a `spend` ledger row. **The unit is
  taken at hold time**, so a running request can't be double-spent. If none is usable, it returns
  `no_balance`.
- `settle(requestId, usage)` sets status `done`, tokens and cost. No balance change.
- `release(requestId, status)` covers failure, cancel and hold expiry. It adds `units` back to the
  **same lot**, even if that lot expired meanwhile (expiry then sweeps it), and writes a `refund`
  ledger row. It's idempotent: it only acts on `held`/`running` rows.
- `revoke(source, sourceRef)` covers refunded pack purchases: `units_left → 0` on those lots, plus a
  `revoke` row.
- `expire()` (cron) finds lots with `expires_at ≤ now AND units_left > 0`, writes an `expire` row,
  and sets `units_left = 0`. Balances already ignore expired lots, so the cron only keeps history
  tidy. It isn't needed for correctness.
- `balances(userId)` returns per model: total usable units, the lots (`units_left`, `expires_at`),
  and units currently held.

### 3.3 Units

- Chat: 1 **answer** per request, whatever its length (the caps bound the cost).
- Image: 1 **image**. Video: 1 **video**.
- Audio: stored as **seconds**, shown as minutes. STT charges the audio's duration (read from the WAV
  header on the server, rounded up to 5 s, minimum 5 s). TTS charges an estimate from characters
  (about 15 chars/s, the same formula when held and when settled, so no surprises). "30 minutes" in
  a gift = 1,800 units. The app shows `floor(seconds/60)` minutes, and "less than 1 minute" when
  above 0. Integer minutes per request would charge a full minute for a two-second clip.

### 3.4 Failed and cancelled answers

- Failure before or during generation (gateway 4xx/5xx, timeout, our error) → `release`, so the
  unit comes back.
- Cancel (app closes the stream, or `POST /ai/requests/:id/cancel`) → we abort the upstream fetch.
  RapidRouter bills only what was produced. **Recommended abuse guard:** refund if cancelled before
  the first ~200 output tokens. Past that the user has most of an answer, so it counts. Otherwise
  "start, read, cancel" gives free answers. (Open question 5. The brief says a cancel always refunds.)
- A cancelled stream sends no usage chunk, so `cost_usd` is estimated from `expectedUsd` × the
  tokens we counted (`cost_estimated = true`). The cost report shows estimated vs exact, and
  RapidRouter's usage CSV export can reconcile per model and day.

---

## 4. Hard caps and recorded cost

- **Input:** the server builds the prompt: its own system prompt for the purpose, then the
  client's messages. Client `system` roles are dropped. The server estimates tokens without a
  network call: chars/4 for Latin script, chars/1.5 for Indic scripts and emoji, +10%. It drops the
  oldest turns until the total is ≤ 4,000. The newest user message must fit by itself (≤ 2,000
  est. tokens) or the request is refused with 413, before anything is held.
- **Summaries:** not in phase 1, because they cost a second call per answer. Dropping old turns is
  enough for chat. If threads feel forgetful, the app can keep a rolling summary that the server
  returns every N answers (later).
- **Output:** `max_tokens: 1000` and a per-model `provider.max_price`, so a provider price change
  can't silently raise the cost of an answer. A model whose only route breaks the guard returns 404
  `no_endpoints_within_max_price` → refund and alert.
- **Recorded cost:** every request stores `prompt_tokens`, `completion_tokens`, `cost_usd`,
  `provider` and `gateway_request_id`. ₹ is computed in reports with `AI_INR_PER_USD` (default
  120), not stored, because the rate changes with each top-up.
- `scripts/ai-cost-report.js [days]` gives, per model and per purpose: units spent, mean/p95 tokens,
  mean/p95/max cost per unit in $ and ₹, refund rate, cancel rate. It also shows the ₹ cost of each
  live gift (`gift units × mean cost`) next to its diamond price, which is the number for tuning
  gift sizes.

---

## 5. Auto routing (`utils/aiRouting.js`)

- `model: 'auto'` (chat only): candidates are the user's usable lots whose model is `kind: chat`,
  `tier: fast`, `enabled`, and not tripped by the per-model kill switch. Pick the lot with the
  earliest `expires_at`. On a tie, pick the cheaper model by `expectedUsd`, then the lower lot id.
- `model: '<key>'`: only that model's lots, still earliest expiry first. This is how Smart gets
  used.
- No Fast balance under Auto → `no_balance` with `{ fastBalance: 0, smartModels: [...] }`, so the
  app can show "out of answers" and offer to pick a Smart model the user holds. **Auto never falls
  through to Smart by itself.**
- **The model is chosen once, at hold time, and never changes mid-answer.** If the chosen model
  fails, the unit is refunded and an error is returned, and the next answer may route elsewhere.
  RapidRouter's own provider failover (same model, other host) still applies inside a request.
- Every response says which model answered (`meta` event), so the thread can show "Llama answered".

---

## 6. Endpoints for the app (`routes/ai.js`, mounted at `/ai/`)

All of these need the JWT, go through `requireAppCheck` (when App Check is on), and use
`requireScalar` on ids. Responses use the existing `{ error, … }` envelope, except SSE.

### 6.1 Catalog and wallet

| Method | Path | Returns |
|---|---|---|
| GET | `/ai/models` | `[{ key, name, maker, kind, tier, unit, available }]` (no gateway ids, no prices) |
| GET | `/ai/wallet` | `{ models: [{ key, unit, units, heldUnits, lots: [{ units, expiresAt }] }], autoOrder: [key…] }` |
| GET | `/ai/wallet/history?before=&limit=` | ledger rows, newest first: `{ id, modelKey, delta, reason, purpose?, createdAt }`, plus `hasMore` (same paging as `/iap/purchases`) |

### 6.2 Answers (SSE)

`POST /ai/chat`, body:

```json
{
  "requestId": "<client uuid>",            // idempotency: a retry with the same id never spends twice
  "model": "auto" | "<key>",
  "purpose": "thread" | "private_ask" | "catch_up" | "group_ask",
  "holdId": "<only for group_ask>",
  "messages": [{ "role": "user"|"assistant", "content": "…", "name": "Asha" }],
  "context": { "quoted": "…" }              // private ask: the message asked about
}
```

Server steps: validate and trim (§4) → `hold` (or claim the given `holdId`) → call the gateway with
`stream: true`, `stream_options.include_usage`, `user = HMAC(userId)`, `max_tokens`,
`provider.max_price` → proxy as our own SSE:

```
event: meta   data: {"requestId":"…","model":"llama","unitsHeld":1}
event: delta  data: {"t":"Namaste! "}
…
event: done   data: {"model":"llama","spent":1,"balance":{"llama":41}}
event: error  data: {"code":"model_unavailable","refunded":true}
```

- Headers: `Content-Type: text/event-stream`, `Cache-Control: no-cache`, `X-Accel-Buffering: no`.
  A `: ping` comment every 15 s keeps the ALB (60 s idle) and phone networks from closing it.
- `req.on('close')` before `done` → abort the upstream request (AbortController on node-fetch) →
  the cancel rule (§3.4).
- A repeated `requestId` that already finished returns `409 { status, requestId }`. The server stored
  no text, so it can't replay it, and the app keeps what it already received. A repeat while it's
  still running returns 409 `in_flight`.
- `purpose` picks the system prompt. Group answers are short and plain (no markdown tables). Catch-up
  is "summarise these messages, by person, newest last". Private ask answers about `context.quoted`.
  The server never stores `messages` or the answer.
- App note: React Native's default `fetch` doesn't stream bodies. The app needs `expo/fetch`
  (streaming) or an SSE library. That's for the app team.

### 6.3 Group asks: hold, then confirm

| Method | Path | What it does |
|---|---|---|
| POST | `/ai/holds` `{ requestId, model, purpose: 'group_ask' }` | Takes 1 answer from the chosen lot now. Returns `{ holdId, model, expiresAt }` (+5 min). 402-style `{ error: true, code: 'no_balance' }` if none, and then the app sends nothing to the group. |
| POST | `/ai/chat` with `holdId` | Turns the hold into the answer (SSE as above). Failure → refund. |
| DELETE | `/ai/holds/:id` | The user cancelled before asking → refund. |
| — | cron / lazy | A hold not used within 5 min expires → refund (`scripts/ai-expire.js`, and lazily on the next `/ai/wallet`). |

The app shows "uses 1 Llama answer" from `/ai/wallet` before the hold, and "1 answer held" after
it. That's the design's cost wording, shown only before spending.

### 6.4 Granting AI gifts (meets the game-tab plan)

- The game-tab work extends `redeemGiftTask` (or its replacement) with `kind = 'ai_credit'`. Inside
  its existing transaction, after jewels are spent, it calls
  `aiCredits.grant(trx, userId, { modelKey: reward.modelId, units: toUnits(reward.amount, reward.unit), validDays: reward.validDays, source: 'gift', sourceRef: <gifttaskusers id or redeem requestId> })`.
  For audio, `toUnits` turns minutes into seconds.
- The redeem response gains `aiBalances` (same shape as `/ai/wallet`), so the app refreshes in one
  call.
- Gift `reward.modelId` must be a catalog key. The admin gift editor validates it against
  `aiCatalog` (`controllers/admingifts.js`).
- Until phase 1 ships, the game-tab plan shows AI gifts as "Coming soon" (`available: false`). The
  gift flips to available when its model's catalog entry is `enabled`.
- Support grants: `POST /admin/users/:id/aiCredits { modelKey, units, validDays, note }` (admin JWT,
  writes `adminlogs`, `source: 'admin'`).

### 6.5 Media (phase 3–4)

- `POST /ai/images` `{ requestId, model, prompt }` → hold 1 image → gateway → the server uploads the
  PNG to S3 under `ai/<userId>/<requestId>.png` (reusing `utils/s3.js`) and returns a presigned GET.
  The app then sends it in chat like any upload. RapidRouter returns base64, and sending megabytes of
  base64 to phones is wasteful.
- `POST /ai/audio/transcriptions` (multipart, ≤ 4 MB, route-level body limit) and
  `POST /ai/audio/speech` → hold seconds → gateway → return text, or audio via S3.
- `POST /ai/videos` → hold 1 video → gateway create → store the job id on `ai_requests` →
  `GET /ai/videos/:requestId` polls RapidRouter's `/videos/generations/status` (polling is free) →
  `done` copies the video URL to S3 and returns a presigned URL. `failed` refunds (RapidRouter
  bills nothing then). A job still running after 15 minutes is marked failed and refunded.

---

## 7. Group ＠Jewel AI answers

"Made on the asker's phone" in practice:

1. The asker types `＠Jewel AI …` in a group, or taps Ask on a message. The app calls
   `POST /ai/holds`. With no balance, nothing goes to the group, and the app shows "out of
   answers".
2. The app calls `POST /ai/chat` with the `holdId`, the question, and the recent group messages it
   already has (the same trimming applies). The server checks the hold belongs to this user,
   streams, and charges.
3. **The asker's app posts the finished text to the MUC Light room over XMPP itself**, as a normal
   group message with an extra element such as
   `<jewelai xmlns="urn:jewelchat:ai" model="llama" asker="<jid>"/>`. Other members' apps render it
   as a Jewel AI bubble. **The asker's app attaches no jewel to it** (that's the existing jewel
   mechanism, which the server can't enforce per message). Readers pay nothing. The server isn't
   involved.
4. If posting to XMPP fails, the app retries with the text it has. The unit isn't refunded, because
   the answer was made.

Why not have the server post over XMPP itself: the server would need a bot account in every room,
and answers would sit in MAM under a bot. That's more moving parts for no gain, since the asker is
already in the room.

Known weakness: any member could post a fake `<jewelai/>` message. Option for later: the `done` event
carries `sig = HMAC(server key, requestId‖sha256(text))`, which goes in the stanza, and readers can
check it through `GET /ai/verify`. Not in v1.

---

## 8. AI packs: buying answers, images and videos (phase 2b, after the legal/Play policy check)

Decision (2026-12-28): users **buy one-time packs**, for example "200 Llama answers" or "200 FLUX
images", instead of subscribing. Subscriptions are left for later, and only if users ask for them.

Why packs:
- They reuse the Play flow that already works for consumables: `iapCatalog.js` →
  `creditPurchase` → server-side consume → `revokePurchase` on a void, plus `play-reconcile.js`.
  Subscriptions would need new code for their states, acknowledgement, plan changes, monthly grants
  and a `play_subscriptions` table.
- Every sale has a known worst-case cost, fixed before it's sold.
- Small one-time UPI payments suit the market.
- Refunds take back unspent units through the path diamonds already use.
- It sells the AI usage directly, not a currency for winning gifts, which is simpler for Play
  review.

### 8.1 Catalog
- The AI packs go into `utils/iapCatalog.js` as more consumables, one or two per model, e.g.
  `ai_llama_200: { ai: { modelKey: 'llama', units: 200 } }` and
  `ai_flux_200: { ai: { modelKey: 'flux', units: 200 } }`. Audio packs are stored in seconds
  (`units: 1800` = 30 minutes).
- Each `ai` grant's `modelKey` must exist in `aiCatalog`. A test checks this. A pack whose model is
  disabled is left out of `GET /iap/products`, and verify still credits it if it was already bought.
- Product ids must match Play Console and the app's `purchaseCatalog.ts`, like today.

### 8.2 Flow (changes to `utils/playPurchases.js`)
- `applyGrant`: for an `ai` grant key, call
  `aiCredits.grant(trx, userId, { modelKey, units: units × quantity, expiresAt, source: 'purchase', sourceRef: orderId || token_hash })`
  in the **same transaction** as the `iap_purchases` insert. Diamond and coin grants are unchanged.
- **Expiry of bought units: 12 months** from purchase (`AI_PURCHASE_VALID_DAYS`, default 365).
  Gift lots expire sooner, so Auto's soonest-expiry-first rule spends free units before paid
  ones.
- `getBalances` also returns `aiBalances` (the `/ai/wallet` shape), so the verify response refreshes
  the wallet in one call.
- `revokePurchase`: for an `ai` grant, call `aiCredits.revoke('purchase', sourceRef)`. This sets the
  lot's `units_left` to 0 and writes a `revoke` ledger row. Units already spent go into
  `revoke_shortfall`, the same as diamonds.
- RTDN, reconcile and `/iap/purchases` history need no new code. They already handle any consumable
  in the catalog. The history row shows the `ai` grant, and the app formats it ("200 Llama
  answers").

### 8.3 Pricing rule
You keep about **72% of the price**: ÷1.18 for GST, then ×0.85 for Google. So that no pack loses
money even when every unit is used at the worst case: `units ≤ price × 0.72 ÷ worst-case cost per unit`.

| Pack | Worst-case cost per unit (₹120/$) | Example | Worst case for the whole pack vs what you keep |
|---|---|---|---|
| Llama (3.3 70B) | ₹0.086 | ₹29 → 200 answers | ₹17 vs ₹21 |
| DeepSeek | ₹0.065 | ₹29 → 300 answers | ₹19.5 vs ₹21 |
| Claude (Haiku 5.5) / GPT (6 Luna) | ₹0.11 | ₹29 → 150 answers | ₹16.5 vs ₹21 |
| Gemini (3.1 Flash Lite) | ₹0.30 | ₹29 → 60 answers | ₹18 vs ₹21 |
| Claude Sonnet | ₹2.16 | ₹49 → 15 answers | ₹32 vs ₹35 |
| FLUX | ≈₹0.06 | ₹19 → 200 images | ₹12 vs ₹13.7 |
| Wan | ≈₹20 | ₹49 → 1 video; ₹99 → 3 | ₹20 vs ₹35; ₹60 vs ₹71 |
| Veo | ≈₹150 | don't sell, or ₹249 → 1 | ₹150 vs ₹179 |
| Audio (Whisper/Kokoro/Bulbul) | read dashboard | set after phase 3 cost data | — |

Typical answers cost about a third of the worst case, so the real margin is much larger. Re-run
`ai-cost-report.js` before changing pack sizes.

### 8.4 Reset and deletion
- Account deletion removes all lots, as the user asked.
- **Admin reset keeps `source = 'purchase'` lots** (recommended, open question 8), so paid units
  survive a game reset. Gift and admin lots are cleared.

### 8.5 Subscriptions later (not planned now)
If they're ever added, they sit on top of packs: Play auto-renewing products, the
`subscriptionsv2.get` + acknowledge flow, a `play_subscriptions` table, and handling
`subscriptionNotification` in RTDN to grant one lot per renewal order. The money rule in §8.3
applies to each month.

---

## 9. Abuse, limits and the RapidRouter balance

### 9.1 Per user (ours)
- One answer in flight per user (two with phase 3 media), enforced by counting
  `ai_requests.status IN ('held','running')` in the hold transaction. It's in the DB, so it holds
  across ASG instances.
- `express-rate-limit` keyed by `req.user.id` on `/ai/chat` and media: 6 a minute, 120 an hour
  (in memory, per instance, which is good enough as a second layer). Group holds: 3 a minute.
- Daily ceiling per user per kind (e.g. 300 answers) from the ledger. It's a safety net for scripted
  abuse of a large purchased balance, and env-tunable.
- App Check on `/ai/*` once `APP_CHECK_ENABLED` is on, so a stolen JWT alone can't drive the API from
  a script.
- Balances are the real limit: nobody spends more than they won or bought.

### 9.2 RapidRouter backstops (dashboard settings, no code)
- Three runtime keys, each with `allowed_models` and a monthly cap: **chat-fast** (open models
  only), **chat-smart** (closed chat models), **media**. A leaked key or a bug in one tier can't drain
  the others. The server picks the key by the model's tier/kind.
- Account budget: daily and monthly at about 2× the expected spend. A per-key daily limit as a
  tighter fuse.
- Alerts: daily and monthly thresholds by email and WhatsApp, plus the anomaly alert (always on).
- The webhook (`key.limit_reached`, `budget.exceeded`, alerts) goes to
  `POST /ai/gateway/events/:secret` (constant-time secret compare like RTDN, plus RapidRouter's
  signature if it documents one, to verify). It logs, flips the in-memory kill switch for the
  affected tier, and notifies through the same channel as ops alerts.

### 9.3 The 64-in-flight ceiling
RapidRouter allows at most 64 requests in flight per **account** (at a balance ≥ ₹309), so at most 64
Jewel AI answers can stream at once across all users. The server keeps a global limit
(`AI_MAX_INFLIGHT`, split per instance) and answers `503 { code: 'busy' }` with nothing held when
it's full. The app shows "Jewel AI is busy, try again in a moment". Ask RapidRouter for a per-key
raise before launch if we expect more than about 50 concurrent askers.

### 9.4 Low balance and outages
- `scripts/ai-gateway-check.js` (cron, every 10 min) reads `GET /api/v1/credits` → `balance_inr`
  and alerts below a threshold (e.g. 3 days of spend). It also checks `GET /health/inference`.
- **UPI AutoPay auto top-up** is on in the dashboard, with a ceiling we choose.
- A 402 from RapidRouter (balance empty or key cap) → refund the unit, trip that tier's kill switch
  for 5 minutes, return `503 { code: 'resting' }` (app: "Jewel AI is resting, try again soon"),
  and alert.
- RapidRouter down (5xx or `/health/inference` failing) → if `AI_FALLBACK_*` is set, chat retries
  once on OpenRouter **before the first token** (never mid-answer), with the same model key mapped
  to OpenRouter's id. Media → refund + `resting`.
- A 403 `provider_policy_hold` → that provider's models get `available: false` until `until`.
  Auto skips them.

### 9.5 Content
- The server's system prompts set the persona and rules: decline unsafe requests, answer in the
  user's language, keep group answers short.
- RapidRouter guardrails: turn on the free **secrets** (block) and **injection** (flag) pattern
  checks on all keys. **Don't** turn on reply moderation, because it holds the stream until the
  end. Add input-side moderation (Llama Guard, billed per call) on `group_ask` and media prompts
  only if abuse shows up.
- Reporting: later, a "report this answer" action that sends only `requestId` and a reason. We
  hold no text, so the user may paste it in (open question 9).

---

## 10. Data and privacy

- **Stored on our server: no prompts and no answers.** Only `ai_requests` metadata (model,
  purpose, tokens, cost, status, timings, gateway request id) and the credit ledger. Logs follow
  `logSafe`: no message text, no prompt, no `Authorization` header, and no gateway URLs carrying
  ids.
- AI threads live on the device. The app sends the context it wants with each request. That means
  a reinstall or new phone loses AI threads (open question 6). The alternative is to run the AI as
  an XMPP contact so threads sit in MAM, which puts prompts on our servers and is rejected for
  v1.
- RapidRouter: capture **off** on every key. **Zero-retention routing on** (dashboard data policy),
  then run the smoke script against every catalog model, because a model with no zero-retention
  route answers 403 and must be disabled or allowed explicitly. `user` = HMAC-SHA256(userId,
  `AI_USER_HASH_SECRET`), never a phone. Prefer Sarvam routes for Indic content if data residency
  matters (their docs say Sarvam keeps data in India).
- Catch-up and group asks send **other people's messages** to an AI provider. That needs a privacy
  policy line and probably a per-group switch, "Allow Jewel AI in this group" (open question 7).
- Privacy policy (`public/` pages, currently a draft needing legal review) needs a Jewel AI
  section: what is sent (your question, and the chat messages you choose to include), to whom
  (RapidRouter, an India-based gateway, and the model's provider, named per model in the app's
  model picker), that we don't store it, retention by providers (link to RapidRouter's provider
  list), and the age limits of AI providers.
- Play **Data safety**: declare "Messages" (and photos/audio once media ships) as **shared** with
  third parties for **app functionality**, processed ephemerally, not used for ads. Keep the
  existing deletion-request flow, now also clearing AI tables.

---

## 11. Schema, env, migration order, tests

### 11.1 Migrations (in this order)
1. **Game-tab migration** (other session): `gifttasks.kind/reward/…`. AI gifts depend on its
   `reward` JSON, not on any table here.
2. `2027…_jewel_ai.js`: `ai_credit_lots`, `ai_credit_ledger`, `ai_requests` (FK `user_id →
   jcusers.id`, with no FKs between these three, so `deleteUser`'s per-table delete order doesn't
   matter).
3. (if the admin console needs runtime switches) `ai_settings (key, value_json, updated_by,
   updated_at)`.

Same commit as each migration: add the tables to `USER_ID_TABLES` (deletion + reset) and to
`MUTABLE_TABLES` (tests), and update CLAUDE.md (new "Jewel AI" section, like the Play Billing one).

### 11.2 New env vars (`.env.example`, `utils/config.js`, and the `serverprojectx/app-secrets` JSON in ChatServerConf)

| Var | Meaning | Unset in production |
|---|---|---|
| `AI_ENABLED` | Master switch | `false` → `/ai/*` 503 |
| `AI_GATEWAY` | `rapidrouter` (default) or `openrouter` | default |
| `AI_GATEWAY_BASE_URL` | default `https://rapidrouter.ai/api/v1` | default |
| `AI_KEY_CHAT_FAST`, `AI_KEY_CHAT_SMART`, `AI_KEY_MEDIA` | Runtime keys per tier | that tier is unavailable |
| `AI_FALLBACK_BASE_URL`, `AI_FALLBACK_API_KEY` | OpenRouter, chat only | no fallback |
| `AI_USER_HASH_SECRET` | HMAC for the `user` field | `/ai/*` 503 (never send raw ids) |
| `AI_GATEWAY_EVENTS_SECRET` | Path secret for the RapidRouter webhook | webhook 404 |
| `AI_MAX_INFLIGHT` | Global concurrent answers per instance | 16 |
| `AI_DISABLED_MODELS` | Comma list of catalog keys turned off | none |
| `AI_INR_PER_USD` | Reporting rate | 120 |
| `AI_PURCHASE_VALID_DAYS` | Expiry of units bought in packs | 365 |
| `AI_LOW_BALANCE_INR` | Alert threshold for `ai-gateway-check.js` | no alert |

### 11.3 Tests (Jest + supertest, real test DB, as today)
- `test/aiCredits.test.js`: grant idempotency, earliest-expiry-first, expired lots ignored, hold →
  settle / release, refund to the original lot, expire sweep, **two parallel holds on the last unit
  (only one wins)**, audio seconds.
- `test/aiRouting.test.js`: Auto only Fast, never Smart, tie-breaks, disabled/kill-switched models
  skipped, explicit Smart pick.
- `test/aiContext.test.js`: token estimate (Latin/Devanagari), trimming, client system role dropped,
  oversized last message → 413.
- `test/aiChat.test.js`: `utils/aiGateway` mocked with recorded SSE chunk fixtures. Covers the happy
  stream and cost recorded, upstream 5xx → refund, client disconnect early → refund, late →
  charged, duplicate `requestId`, no balance → nothing called, 402 → kill switch, `busy`.
- `test/aiGateway.test.js`: SSE parser on split/merged chunks, usage chunk, error envelopes for
  both gateways, Authorization never logged.
- `test/aiHolds.test.js`: hold, answer, cancel, expiry, another user's `holdId` → 404.
- Extend `test/deletion.test.js` and `test/reset.test.js` for the new tables, and the gift redeem
  tests for `ai_credit` grants.
- Phase 2b: extend `test/iap.test.js` for AI packs: verify grants a lot, a repeat verify is
  idempotent, a void revokes unspent units and records the shortfall, every pack's `modelKey` is in
  `aiCatalog`, and reset keeps purchased lots.
- Not in CI: `node scripts/ai-gateway-check.js --smoke` sends one tiny request per enabled catalog
  model with a real key, to catch dead ids, zero-retention 403s and price-guard 404s before release.

---

## 12. Phased rollout

| Phase | Server | Depends on |
|---|---|---|
| **0. Accounts** | RapidRouter account, 3 keys with allowed models and caps, capture off, zero-retention on, budgets, alerts, UPI AutoPay. OpenRouter account as standby. Privacy policy draft. | You (dashboard + legal) |
| **1. Text chat, 2 Fast models** | `llama` + `deepseek`. Gateway (RapidRouter only), catalog, lots/ledger/requests, `/ai/models`, `/ai/wallet`(+history), `/ai/chat` for `thread`/`private_ask`/`catch_up`/`group_ask`, holds, gift grants via the game-tab redeem, admin grant, expire/cost/gateway-check scripts, deletion/reset. Behind `AI_ENABLED`, internal testers first. | Game-tab redeem with `kind = ai_credit`; app chat UI with streaming |
| 1b | `sarvam` for Indic; OpenRouter fallback for chat; webhook receiver | Phase 1 cost data |
| **2. Smart chat** | `claude` (Haiku 5.5), `gpt` (GPT-6 Luna), `gemini` (Flash Lite) as gifts | Cost report from phase 1 |
| 2b. AI packs | One-time Play packs per model (answers/images/videos) via the existing IAP flow; Llama + FLUX first | Play policy + legal check; Play Console products |
| **3. Images + audio** | FLUX, Whisper, Kokoro/Bulbul; S3 handoff | Phase 1 stable |
| **4. Video** | Async jobs; Wan/LTX first; Veo only as rare, tiny gifts | Real per-clip prices from the dashboard |

---

## 13. Open questions for you

1. **Phase 1 models:** Llama 3.3 70B + DeepSeek V4 Flash? Or Llama + Sarvam 105B for Hindi and
   other Indian languages from day one?
2. **Smart in phase 2:** use the cheap closed models (Claude Haiku 5.5, GPT-6 Luna, Gemini 3.1 Flash
   Lite) as the default "Claude / GPT / Gemini", and keep Sonnet/Gemini 4 Carbon/Fable as separate,
   rare "Pro" models? Same name, very different cost, so the choice matters for gift sizes.
3. **Stable Diffusion and Kling** aren't on RapidRouter. Drop them, replace them (FLUX.2 klein,
   Wan), or route them through OpenRouter or a direct provider?
4. **Fast = open weights:** is Sarvam 105B / Bulbul Fast or Smart in the app's labels?
5. **Cancel refund:** always refund a cancelled answer (as the brief says), or only before ~200
   output tokens to stop "read then cancel" abuse?
6. **AI thread storage:** device-only (nothing on our server, lost on reinstall), or do you want
   cloud backup of AI threads (which means storing prompts)?
7. **Groups:** may any member use catch-up / ＠Jewel AI on a group's messages, or should groups have
   an "Allow Jewel AI" switch (admin-controlled)? It affects the privacy policy wording.
8. **Admin reset vs packs:** should a reset keep purchased lots? (Recommended: yes.) Is 12 months
   the right expiry for bought units, or should they never expire?
9. **Reporting bad answers:** do you want a report flow? We store no text, so the reporter would
   have to include it.
10. **GST:** is the business GST-registered (claims the 18% on top-ups)? It moves the planning rate
    from ₹120 to ₹101.5 per $.
11. **RapidRouter operator risk:** OK to launch phase 1 on RapidRouter alone, with OpenRouter as a
    standby added in 1b? And how much prepaid balance/auto top-up ceiling are you comfortable
    holding with them?
12. **Concurrency:** expected peak simultaneous askers at launch? Above about 50 we should ask
    RapidRouter for a raise on the 64-in-flight account limit before launch.
