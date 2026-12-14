# 🪙 Kids Coins

A simple website for giving kids coins (attendance, commitment, …) and swapping them for badges.

- **Kids' page** `/` — each kid picks their name and sees their coins, their badges, how far they are from the next badge, and the leaderboard.
- **Servants' page** `/admin` — protected by a PIN: give coins to one kid, a group, or everyone; swap coins for a badge; mark the physical badge as handed out; manage kids and badge types; view history with undo; download a backup.
- **Groups** — servants create groups, add kids to them, and give **group coins** (separate from kids' own coins, with reasons, history and undo) and swap group coins for group badges, which have their own list and prices (Settings → Group badge types). Kids see a group leaderboard and their group's coins on their profile.

## Run locally

Requires Node.js 18+. No packages to install.

```bash
SERVANT_PIN=your-pin node server.js
```

Then open:
- http://localhost:3000 → kids
- http://localhost:3000/admin → servants

| Variable | Default | Description |
|---|---|---|
| `SERVANT_PIN` | `1234` (local only) | Servants' PIN — **change it!** |
| `PORT` | `3000` | Port |
| `DATA_FILE` | `./data/db.json` | Where data is stored locally |

## Deploy on Vercel

On Vercel, data is stored in **Upstash Redis** (free) instead of a file.

1. Import the project from GitHub. Settings come from `vercel.json` (Application Preset: **Other**).
2. **Environment Variables**: add `SERVANT_PIN`.
3. Deploy.
4. In the project: **Storage** → **Create Database** → **Upstash for Redis** (Free) → connect it to the project.
   This adds `KV_REST_API_URL` and `KV_REST_API_TOKEN` automatically.
5. **Deployments** → latest deployment → **Redeploy** so it picks up the new variables.

| Variable | Description |
|---|---|
| `SERVANT_PIN` | Servants' PIN (required on Vercel) |
| `KV_REST_API_URL` / `KV_REST_API_TOKEN` | Added automatically by Upstash (or `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN`) |

> If you set the Redis variables locally too, your local server will use the same database.

## Other hosting

Any Node.js host with persistent storage (Railway / Fly.io / Render with a disk / a VPS): run `node server.js` and point `DATA_FILE` at the disk, or use the Redis variables.

> Download a backup from the Settings tab regularly.
