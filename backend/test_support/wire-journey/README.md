# agent-wire v2 pilot: journeys against the built app

Evidence scripts for the wire output (`docs/agent-harness-event-mapping.md`, "agent-wire v2 pilot").
They need the production frontend (`npm run build` in `frontend/`), a backend serving it, and the
scripted provider from `../turn-characterization/fake-provider.mjs` on :9912 (modes `[tool]`,
`[normal]`, `[slow]`, `[toolslow]`). Paths are the ones used when recording; adjust to taste.

- `browser-journey.cjs` (Playwright, real UI): tool chat, plain chat, reload, reopen. `WIRE=1` turns the
  wire consumer on (`localStorage chatforge.wire`), `WIRE=0` is the legacy control. It prints the
  request header, the envelope kinds, the accepted cursors and the reloaded transcript.
- `disconnect.mjs` (plain HTTP): a client that goes away mid-turn on a wire reply. A turn with tools keeps
  running and is recoverable from the database; a plain turn is cancelled and saved as `error`.

The backend registers users through a per-IP limiter held in memory: restart it between runs.
