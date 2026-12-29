# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

ServerProjextX ("JewelChat") — a Node.js/Express REST API backing a mobile game/chat app. MySQL via
Knex.js, JWT auth via Passport, AWS + Firebase integrations, plus a small `/mongooseim` sub-API used
by an ejabberd/MongooseIM XMPP server for auth callbacks and push notifications.

## Commands

```bash
npm start                    # node ./bin/www — starts the server (PORT env var, default 3000)

# Knex (config auto-discovered from root knexfile.js, which re-exports
# knexfile_development.js / knexfile_production.js based on NODE_ENV)
npx knex migrate:latest      # run migrations
npx knex migrate:rollback    # roll back last migration batch
npx knex seed:run            # run all seeds in db/seeds/development
npx knex seed:run --specific=shows_seed.js   # run a single seed file

# Docker (see README.md for the full walkthrough)
docker compose up -d --build   # build + start, restart: unless-stopped
docker compose logs -f app     # tail logs (console.log/console.error go straight to this stream)
docker compose down            # stop + remove (deliberate; won't auto-restart after this)
```

Tests: `npm run test:db:up` (MySQL 8 on :13307, tmpfs), then `npm test` (Jest + supertest, `test/`).
`test/helpers/db.js`'s `MUTABLE_TABLES` must list every per-user table a test touches; it truncates
them before each test. There's no linter or build step.

There are three knexfiles, and this split matters:
- `knexfile.js` — gitignored, root-level, just re-exports the two below so the Knex CLI can find
  config without `--knexfile`. **Must exist locally** (create it, see `knexfile_development.js` /
  `knexfile_production.js`) — Knex CLI fails outright without it.
- `knexfile_development.js` — gitignored, local dev credentials.
- `knexfile_production.js` — tracked in git, reads `durl`/`dusername`/`dpassword` from env vars
  (see `.env.example`). This is what the Docker image uses (`NODE_ENV=production` always).

## Architecture

**Request flow**: `bin/www` (HTTP server, signal handling) → `app.js` (Express app, middleware,
Passport JWT strategy setup, error handler) → `routes/index.js` (main API, all JWT-protected except
registration/health endpoints) + `routes/mongooseim.js` (XMPP integration, unauthenticated —
called server-to-server by MongooseIM) → `controllers/*.js` (one file per domain, all pulled
together through `controllers/index.js`) → `db/knex.js` (single shared Knex instance) → MySQL.

**Auth model**: `POST /registerPhoneNumber` → OTP via speakeasy → `POST /verifyCode` /
`POST /getAccessToken` issues a JWT (`utils/config.js` holds the hardcoded signing secret) → all
subsequent endpoints go through `passport.authenticate('jwt')`, verified in `utils/passport.js`
(`verifyPayload` trusts the JWT payload as-is, no DB lookup — session-free, stateless).

**Request ids/phones must be scalars**: routes that pass a `req.body`/`req.query` id or phone into a
knex `where()` wrap the handler in `requireScalar('field', ...)` (`utils/requireScalar.js`), which
answers 400 to an object or array value (GHSA-4jv9-3563-23j3). Add it to any new route that does.

**Controllers are domain modules, not classes** — each `controllers/*.js` exports an object of
route-handler functions and talks directly to `db/knex.js` (no repository/service layer). Domains:
`registration` (signup/OTP), `contacts` (profile, leaderboard, invites),
`game`/`factory`/`market`/`wallet` (core gameplay economy), `tasksgame`/`tasksgift`/`achievements`
(quest systems), `mongooseim` (XMPP password-check/push-notification callbacks).

**Database schema** lives entirely in `db/migrations/20170423002553_setup.js` (single migration,
~23 tables: `jcusers`, `jewels`, `jeweltype`, `scores`, `tasks`/`taskdetails`/`taskusers`,
`gifttasks`/`gifttaskdetails`/`gifttaskusers`, `achievements`/`achievementusers`,
`factory`/`factorymaterial`/`factoryuser`/`factorylogs`, `wallet`/`walletlog`, `market`,
`diamondlog`/`coinlog`/`pointlog`, `allgifts`, `invite`). Later migrations add `futuretasks`,
`admins`/`adminlogs`, and `deletion_requests` (`20261125120000_account_deletion.js`, which also makes
`adminlogs.target_user_id` `ON DELETE SET NULL`). Seed data lives in
`db/seeds/development/shows_seed*.js` — these use Bluebird `Promise.all()`, which requires an
**array** argument; passing bare comma-separated promises silently fails at runtime.

**Config/env pattern**: `utils/config.js` mutates `module.exports` in place (`config.x = process.env.x
|| default`) rather than returning a plain object — every module that does
`require('../utils/config')` shares the same live object. All external service credentials (AWS,
Firebase service account, MySQL) come from environment variables — see `.env.example` for the
full documented list. `.env` itself is gitignored; never hardcode secrets into tracked files
(`knexfile_production.js` is the pattern to follow — it reads from `process.env`).

**Production secrets are not hand-maintained.** The live deployment (EC2/ASG, see the sibling
`ChatServerConf` repo) populates `.env` at instance boot from two AWS Secrets Manager secrets —
`serverprojectx/db-credentials` (`dusername`/`dpassword`) and `serverprojectx/app-secrets`
(everything else in `.env.example` below the database section, flattened in verbatim) — via
`ChatServerConf/infra/app/userdata/nodeapp.sh.tpl`. `.env.example` here is the source of truth
for what that second secret's JSON blob needs to contain; keep them in sync when adding or
removing a config value.

**AWS (SDK v3, modular `@aws-sdk/*`)**: each client sets its own region and credentials, and
there is no global config. Static keys are passed only when both halves are set
(`utils/awsCredentials.js`); otherwise the SDK's default chain is used.
- `utils/s3.js` is the S3 client (`AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY`, `AWS_REGION`). It sets
  `requestChecksumCalculation: 'WHEN_REQUIRED'`. Without it, a presigned PUT signs the CRC32 of an
  empty body, and S3 rejects the app's upload. `test/s3.test.js` checks this against the real SDK.
- `controllers/uploads.js` signs with `@aws-sdk/s3-request-presigner`. A HEAD error has no body, so
  a missing key is matched by `$metadata.httpStatusCode` (403 or 404). v3 names a 403 just `Unknown`.
- EC2 (`utils/mongooseAdmin.js`) always uses the instance role (`fromInstanceMetadata()`).
- Tests: `__mocks__/@aws-sdk/*` keep the real Command classes and fake only `send`/`getSignedUrl`.
  `test/helpers/s3.js` has the matchers.

**Process lifecycle**: `bin/www` calls `process.exit(99)` on any `uncaughtException` — this is
intentional, paired with Docker's `restart: unless-stopped` policy to self-heal crashed containers.
It only handles `SIGINT`, not `SIGTERM`, so `docker stop`/`docker compose down` will wait out the
full grace period before force-killing.

## Push notifications (MongooseIM → here → FCM)

`POST /mongooseim/pushnotification/:pushSecret/v3/notification/:deviceid` is called by MongooseIM's `mod_push_service_mongoosepush` when a message reaches a user with no live session. `:deviceid` is the FCM token the app registered over XMPP (XEP-0357).
- **Path secret:** `:pushSecret` must equal `PUSH_PATH_SECRET` (constant-time compare). A mismatch is a 404. The old unsecured path is gone. MongooseIM's `mongoose_push` pool `path_prefix` carries the same secret.
- **Message mapping:** `utils/buildFcmMessage.js` is a pure mapper, tested in `test/push.test.js`. `alert.title` is the sender's bare JID for 1:1, or the MUC Light room JID for groups. The sender's name is looked up by `jcusers.id`, which is the JID node, not the phone.
- **Sending:** `controllers/mongooseim.js` sends through `getFirebaseAdmin().messaging().send()`. If the Firebase service-account env vars are unset, the push is logged and dropped. Stale tokens are swallowed with a 200.
- **FCM payload:** channel `messages`, data `{chatRoomJid, title, isGroup}`. The app's notification-tap routing reads exactly these keys.

## Account deletion (Google Play)

Deletion is **request-based**. Self-serve deletion is deliberately not offered, because the OTP is currently fixed at `888888`, so a self-serve delete would let anyone delete anyone.
1. A user submits their phone at `GET/POST /account/delete` (`controllers/legal.js`, rate-limited). The request is stored in `deletion_requests` with status `pending`. The response is identical whether or not the number is registered.
2. An admin processes it with `node scripts/process-deletion.js [<id>]` or `GET /admin/deletionRequests` + `POST /admin/deletionRequests/:id/process|reject` (`controllers/admindeletions.js`).
3. `utils/processDeletion.js` runs the deletion in this order:
   - It calls `utils/mongooseAdmin.removeUser` (MongooseIM admin GraphQL `account.removeUser`, using `MIM_ADMIN_*`) **first**. MongooseIM then calls back into `POST /mongooseim/remove_user` (HTTP-auth contract, 204 while the `jcusers` row still exists). This runs MongooseIM's own cleanup: MAM, roster, MUC Light membership, vCard and push subscriptions. Any error aborts with nothing deleted.
   - Then `utils/deleteUser.js` deletes every per-user table in one transaction: the `USER_ID_TABLES` list, `market` rows as seller or buyer, `invite` rows naming the phone, and `jcusers.reference` pointers, which are nulled. The `jcusers` row is deleted last.
   - **Add any new per-user table to `USER_ID_TABLES`.**

## Full reset (admin)

`GET /admin/users/:id/reset` shows what both databases hold for a user. `POST /admin/users/:id/reset` with `{ confirm: <id>, signOut?: bool }` puts the account back to a new signup's state but keeps the id, phone and JID (`utils/adminResetUser.js`, admin console **Reset** tab).
- **Order:** it calls MongooseIM `account.removeUser` first, and any error aborts with nothing changed. With HTTP auth the account survives this, so it only wipes the chat data. Then one game-DB transaction clears `USER_ID_TABLES` and `market` and reseeds with `initializeGame.seedInitialGame`, the same rows registration creates. It also resets the profile fields to registration defaults and writes an `adminlogs` `user_reset` row holding the before-snapshot. Last, it kicks the user's live chat sessions.
- **signOut** rotates `scode`, which invalidates the app's refresh token and the chat password.
- **User 1** (Team JewelChat) can't be reset.
- **remove_user callback:** MongooseIM posts its body without a form Content-Type, so `routes/mongooseim.js` reads it as raw text.

## Google Play Billing (diamonds and coins)

All products are consumables listed in `utils/iapCatalog.js` (`diamond_1`, `diamonds_5/10`, `coins_50/100/500`; `diamonds_1` was deleted in Play Console and can never be reused). The ids must match Play Console and the app's `src/services/purchaseCatalog.ts`; this table decides what is credited. Diamonds credit `jewels` type 0, coins credit type 1. Every purchase is recorded in `iap_purchases`, which is unique on `token_hash` (the SHA-256 of the token).
- **Verify:** the client sends `{ productId, purchaseToken }` to `POST /iap/google/verify` (JWT). `utils/playPurchases.creditPurchase` then works in this order:
  - It re-fetches the purchase from the Play Developer API (`utils/googlePlay.js`).
  - It rejects the purchase if it is pending (202), canceled, belongs to another `obfuscatedExternalAccountId` (403), or is already consumed without a row of ours (409). The last check blocks replays after a reset or deletion.
  - It credits the grant and writes the row and the `diamondlog`/`coinlog` rows in one transaction.
  - **Only then does the server consume.** Consuming also acknowledges the purchase. If consume fails, the purchase is still credited, and `scripts/play-reconcile.js` retries the consume.
  - Repeating verify for the same token is idempotent.
- **Client contract:** set `obfuscatedAccountId = String(userId)` when launching the purchase. Never consume on the device. Re-send anything Play still holds unconsumed.
- **RTDN:** a Pub/Sub push subscription calls `POST /play/rtdn/:secret`. `:secret` must equal `PLAY_RTDN_SECRET` (constant-time compare, 404 on mismatch).
  - A voided notification (refund or chargeback) calls `revokePurchase`, which takes the items back. Balances are clamped at 0, and anything not recovered goes into `revoke_shortfall`.
  - A PURCHASED notification credits the purchase through its account id.
  - A transient error returns 500, so Pub/Sub redelivers.
- **Backstop:** run `node scripts/play-reconcile.js [days]` from cron. It retries unconsumed rows and revokes anything in Play's voided-purchases list.
- **Config:** `PLAY_PACKAGE_NAME`, plus `PLAY_SA_CLIENT_EMAIL`/`PLAY_SA_PRIVATE_KEY`, which fall back to the Firebase service account. That account needs View financial data and Manage orders in Play Console. Without these, verify returns 503.
- **History:** `GET /iap/purchases?before=&limit=` (JWT) lists the user's own rows, newest first (50 a page, at most 100), revoked ones included, with `hasMore`. The app's Settings › Transaction history reads it.
- `iap_purchases` is in `USER_ID_TABLES`, so account deletion and admin reset clear it.

## Jewel AI (phase 1: text chat)

Players spend AI units won as gifts on answers from models called through RapidRouter (`https://rapidrouter.ai/api/v1`, OpenAI-compatible). The design is in `docs/jewel-ai-backend-plan.md`. Users never see tokens or money: chat counts **answers**, and later kinds count images, videos and minutes.
- **Catalog:** `utils/aiCatalog.js` maps our keys (`llama`, `deepseek`) to gateway model ids, with tier (`fast` = open weights, `smart` = closed), unit, caps and a price guard. Gifts, lots and the app use the key, never the gateway id.
- **Units:** `utils/aiCredits.js` is the only writer of `ai_credit_lots` (one row per grant, each with `units_left` and `expires_at`), `ai_credit_ledger` (append-only: grant, spend, refund, expire, revoke) and `ai_requests` (metadata only, **never prompt or answer text**).
  - `grant()` is idempotent on `(source, source_ref, model_key)` and can join a caller's transaction. A gift redeem must call it, not write the tables.
  - `reserve()` takes the unit **before** the model is called. It locks the `jcusers` row, so parallel requests can't spend the same last unit, and it allows one answer in flight per user.
  - `release()` puts the unit back on the same lot when a request fails, is cancelled early or expires.
  - Times are compared in SQL (`NOW()`) and read back with `UNIX_TIMESTAMP`, so Node's time zone never matters.
- **Routing:** `utils/aiRouting.js`. `auto` spends only Fast chat lots, soonest expiry first. A Smart model is used only when picked. The model is fixed once per answer.
- **Prompt:** `utils/aiContext.js` owns the system prompt per purpose (`thread`, `private_ask`, `catch_up`, `group_ask`). It caps input at about 4,000 estimated tokens, dropping the oldest history first, and refuses an oversized question with 413 before anything is held. Output is capped at 1,000 tokens.
- **Gateway:** `utils/aiGateway.js` is the only module holding the keys (`AI_KEY_CHAT_FAST`/`AI_KEY_CHAT_SMART`). It streams SSE with `stream_options.include_usage` and reads `usage.cost` (USD). It sends `user` = HMAC of the user id (`AI_USER_HASH_SECRET`) and `provider.max_price`. `AI_GATEWAY=openrouter` plus `AI_GATEWAY_BASE_URL` switches chat to OpenRouter.
- **Endpoints** (`routes/ai.js`, at `/ai/`; JWT plus App Check; `AI_ENABLED=true` or 503):
  - `GET models`, `GET wallet`, `GET wallet/history`.
  - `POST chat` streams SSE `meta`, `delta`, then `done` or `error`. Errors found before streaming starts are JSON: 402 `no_balance`, 409 `duplicate_request`/`in_flight`, 503 `busy`/`resting`.
  - `POST holds` and `DELETE holds/:id`: a group ask holds 1 answer for 5 minutes, then calls `chat` with `holdId`.
  - Per-player rate limits are 6 a minute and 120 an hour.
  - A gateway 402 pauses that tier for 5 minutes.
  - A cancel before about 200 answer tokens is refunded. After that, the answer counts.
- **Group answers:** the asker's app posts the finished text to the group over XMPP, with no jewel attached. The server never posts.
- **Admin:** `GET/POST /admin/users/:id/aiCredits` grants support units. It writes an `adminlogs` `ai_credits_grant` row, and the lot's `source_ref` is `adminlogs:<id>`.
- **Cron:**
  - `scripts/ai-expire.js` refunds expired holds and stuck requests, and records expired lots.
  - `scripts/ai-cost-report.js [days]` reports cost per model and purpose, in $ and ₹ (`AI_INR_PER_USD`).
  - `scripts/ai-gateway-check.js [--smoke]` checks the RapidRouter balance (`AI_LOW_BALANCE_INR`) and sends one tiny answer per enabled model.
- The AI tables are in `USER_ID_TABLES`, so deletion and reset clear them. Tests: `test/ai*.test.js` (the gateway is mocked; `routes/ai.js` `resetRateLimits()` is for tests).

## Game tab gifts (currency packs, story cards, AI credits)

The Game tab's "Win gifts" reuse `gifttasks`/`gifttaskdetails` with a `kind` (migration `20261229120000_gift_kinds.js`). `physical` is the legacy weekly product gift, listed only by the old `/getGiftTasks` (old apps). The new kinds are `currency`, `story_card` and `ai_credit`; their `reward` JSON shapes are validated in `utils/giftCatalog.js`.
- New kinds use a fixed `min_level`, not the weekly target (`plus_level`). `total_qty`/`current_qty` NULL means unlimited stock. `repeatable` false allows one win ever; `weekly_cap` limits wins in any 7 days.
- **Status** (migration `20261230120000_gift_status.js`): `gifttasks.status` is `draft` (nobody sees it), `testing` (only the test accounts in `gift_testers` for that gift see and win it), `live` or `disabled`. `enabled` mirrors `status = 'live'`, so `/getGiftTasks` and old readers are unchanged. New-kind gifts are created as drafts; `POST/PUT /admin/gifts` never change the status. Product gifts are only `live` or `disabled`.
- **Test accounts:** `utils/testAccounts.js` (`ADMIN_GAME_CONTROL_PHONES`, default the 90000000NN E2E pool) is the one rule for admin game control and gift testers.
- **Catalog:** `GET /gifts/catalog` (JWT) lists every new-kind gift the caller can see (live, or testing with the caller as a tester, marked `testing: true`) by priority with `requirements`, `available`, `inStock`, `quantityLeft`/`totalQuantity` (both null when unlimited), `wins`/`winsThisWeek`, and for story cards the caller's `owned` and `setOwnedCount`.
- **Available:** currency and story cards always. An AI gift only while `AI_ENABLED` is on and its `reward.modelId` is enabled in `utils/aiCatalog.js`; otherwise the app shows "Coming soon".
- **Redeem:** `POST /gifts/redeem { giftId, requestId }` (`controllers/gifts.js`). One transaction locks the gift and the user's jewels, checks level, stock, caps and jewels, spends them (logging diamond/coin spends), then credits: `jewels` + `diamondlog`/`coinlog` for currency, a `user_cards` row for a story card, and `aiCredits.grant` (source `gift`, minutes × 60 for audio) for AI. A `gift_redemptions` row is unique on `(user_id, request_id)`, so a retried `requestId` returns the first result (`replay: true`) and never spends twice. Errors carry a `code`: `level_too_low` 403, `missing_jewels`/`sold_out`/`already_won`/`weekly_limit`/`not_available`/`request_reused` 409.
- **Amount wording:** AI amounts count answers, images, videos or minutes (the unit follows the modality); never "credits".
- **Admin:** `POST/PUT /admin/gifts` take `kind`, `reward`, `min_level`, `about`, `repeatable`, `weekly_cap`, `more_offer`. A gift's kind can't change; `expected_current_qty` is null for unlimited stock.
- **Admin test and publish** (`controllers/admingifts.js`, each writes an `adminlogs` row):
  - `PUT /admin/gifts/:id/status { status }` publishes (`live`), unpublishes (back to `testing`) or disables. `PUT …/enabled` still works and maps to `live`/`disabled`.
  - `GET/PUT /admin/gifts/:id/testers { user_ids }` replaces the testers (at most 20; a non-test account is refused with 403).
  - `POST /admin/gifts/:id/testRedeem { user_id, request_id }` runs `gifts.redeemGift` with `asAdmin` (also for drafts) on a test account and answers `result` (`ok`, `replay`, or the app's error `code`) with the tester's `before`/`after` level, jewels and reward balance (AI units in the gift's unit, owned card copies, diamonds/coins). Test wins are real: they spend jewels and use stock.
  - `PUT /admin/gifts/order { ids }` sets priorities 10, 20, … in that order. `GET /admin/aiModels` lists the AI catalog with each model's `modality` and `available`, plus `aiEnabled`.
  - Gift rows carry `won`, `won_week` and `test_wins` (from `gift_redemptions`; product gifts count `gifttaskusers`) and `testers`.
- `gift_redemptions`, `user_cards` and `gift_testers` are in `USER_ID_TABLES`. Tests: `test/gifts.test.js`.

Public legal pages are `GET /privacy`, `/terms` and `/legal.css` (`public/`). The policy text is a draft and needs legal review.
