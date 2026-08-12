# AGENTS.md

## Build & deploy

The bot runs in Docker via `docker-compose.yml` (container `kufar-parser-bot-bot-1`).
The Dockerfile copies `src/` and builds inside the image at image-creation time.

- `npm run build` only updates local `dist/` — it does NOT affect the running bot. Do not consider the bot "rebuilt" after this.
- After any code change the running bot must be redeployed:
  1. `docker compose build bot`
  2. `docker compose up -d bot`
  3. Verify with `docker logs kufar-parser-bot-bot-1 --tail`
- There is no hot-reload: an old container keeps running old code until recreated.

## Agent skills

### Issue tracker

Issues are tracked as GitHub issues via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default triage labels (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context — one `CONTEXT.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.
