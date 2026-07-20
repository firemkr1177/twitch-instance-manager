# Twitch Instance Manager

Drive up to 12 of **your own** Twitch chat accounts from one screen. Stream on
the left, chat on the right, instant account switching by number key, arrow key,
or on-screen button — without ever reloading the player or re-logging into
Twitch.

## Why it is built this way

Twitch's embedded chat iframe posts as whatever account the *browser* session is
logged into. It cannot be told "send this as account 3." So the right-hand panel
is a chat client of our own:

| Concern | Mechanism |
| --- | --- |
| Reading chat | One EventSub WebSocket, `channel.chat.message` |
| Sending chat | Helix `POST /helix/chat/messages` as the selected account |
| Watching | Standard Twitch player iframe, mounted once |

All 12 accounts see identical chat, so the relay opens **one** reader
subscription rather than twelve. Switching accounts changes which token signs
the next send — nothing reconnects, which is what makes the switch instant.

## Architecture

```
apps/web     Next.js 15 — auth, dashboard, OAuth callbacks, studio UI
apps/relay   Node service — holds tokens, refreshes them, talks to Twitch
supabase/    SQL migration
```

Tokens never reach the browser. The web app mints a 60-second HS256 ticket; the
relay verifies it on WebSocket upgrade and does all Twitch I/O server-side.
Tokens are AES-256-GCM encrypted at rest, and the `access_token_enc` /
`refresh_token_enc` columns are revoked from the `authenticated` role at the
column level — RLS row scoping *and* column grants both have to fail before one
leaks.

## Setup

### 1. Supabase

Create a project, then run `supabase/migrations/0001_init.sql` in the SQL editor.

### 2. Twitch application

At <https://dev.twitch.tv/console/apps>, register an app with OAuth redirect URL
`http://localhost:3000/api/twitch/callback` — it must match `TWITCH_REDIRECT_URI`
character for character.

Scopes requested per connected account:
`user:read:chat`, `user:write:chat`, `user:bot`.

### 3. Environment

```bash
cp .env.example apps/web/.env.local
cp .env.example apps/relay/.env
```

Fill both in. Generate the two secrets:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"  # TOKEN_ENCRYPTION_KEY
node -e "console.log(require('crypto').randomBytes(48).toString('base64'))"  # RELAY_JWT_SECRET
```

`TOKEN_ENCRYPTION_KEY` and `RELAY_JWT_SECRET` must be **identical** in both
files — the web app encrypts and mints, the relay decrypts and verifies.

### 4. Run

```bash
npm install
npm run dev          # web on :3000, relay on :8787
```

## Using it

1. Create an agency at `/login`, sign in.
2. Connect accounts on the dashboard. Each click opens Twitch with
   `force_verify=true`, so you get a real login prompt instead of silently
   reconnecting the account already in your browser session. **Log out of
   Twitch, or use a private window, between accounts.**
3. Enter a channel (e.g. `firemkr`) and open the studio.

### Keyboard

| Key | Action |
| --- | --- |
| `Alt`+`1`–`9`, `0`, `-`, `=` | Jump to slot 1–12, works while typing |
| `1`–`9`, `0`, `-`, `=` | Same, when the message box is not focused |
| `←` / `→` | Previous / next account, when the message box is empty |
| `Alt`+`←` / `Alt`+`→` | Previous / next, always |

The active account is shown in a highlighted banner above the message box and
echoed in the input placeholder, so the account you are about to speak as is
never ambiguous.

## Operating limits

- 12 accounts per profile, enforced by a database trigger.
- 18 messages per account per 30 s, checked locally before hitting Twitch's
  limit of 20.
- 500 characters per message.

## Scope, deliberately

Every message is typed by hand and sent from exactly one selected account. There
is no broadcast-to-all, no scheduling, no automation, and only one player. That
is not an oversight — multi-accounting to manufacture chat volume or viewer
counts violates the [Twitch Terms of Service](https://www.twitch.tv/p/legal/terms-of-service/)
and risks every connected account, including the channel's. Keep it manual.
