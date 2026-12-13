# Chat review

The web page behind the desktop app's **Review first** switch. While it is on,
Auto Mode sends each message here instead of posting it. A reviewer approves,
edits or rejects it; only approved messages reach chat.

Standalone Next.js app, not part of the npm workspace (the desktop installer
must not pick it up).

## Run it locally

```bash
cd apps/review
npm install
npm run dev        # http://localhost:3100
```

Without Redis variables it keeps messages in memory. Local passcode `review`,
local desktop key `dev-key`. In the desktop app: Auto Mode settings → Review
first → address `http://localhost:3100`, key `dev-key`.

## Deploy to Vercel

1. New Vercel project from this repo, **Root Directory `apps/review`**.
2. Storage → add **Upstash for Redis** (free plan) to the project. It sets
   `KV_REST_API_URL` and `KV_REST_API_TOKEN`.
3. Environment variables:
   - `REVIEW_PASSCODE`: what reviewers type to sign in.
   - `DESKTOP_KEY`: a long random string. Paste it into the desktop app only.
4. Deploy. Put the URL and `DESKTOP_KEY` into the desktop app's Review first settings.

Changing either secret signs every reviewer out.

## How it fits together

- `POST /api/desktop/sync` (desktop key): push new messages, withdraw stale
  ones, collect decisions. Called about once a second.
- `GET /api/queue` (reviewer cookie): the page polls it. Unchanged state costs
  one Redis read.
- `POST /api/decide`: approve (optionally edited) or reject. First decision wins
  when several reviewers act at once.

The wire format lives in `lib/types.ts` and `apps/desktop/src/main/review.ts`;
change both together. Reviewer edits are saved on the desktop PC in
`review-edits.jsonl` in the app's user data folder.

```bash
npm test           # store behaviour
```
