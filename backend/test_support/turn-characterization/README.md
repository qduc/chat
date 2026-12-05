# Turn characterization

Records how the real backend answers a chat completion, so a routing or harness change can be
compared before and after. It drives HTTP against a running backend and a scripted provider; nothing
here mocks ChatForge's own code.

Scenarios (each for a plain chat and for a tool chat): normal reply over SSE and JSON, upstream 500
(retried) and 400, a stream cut after output, a follow-up message in the same conversation, and a
stop mid-reply followed by a follow-up. For each it records the SSE event kinds or JSON body, the
persisted messages, and how many requests reached the provider.

```bash
CHAR_DIR=/tmp/char
node backend/test_support/turn-characterization/fake-provider.mjs &       # scripted provider on :9912
# start the backend on :4101 with a fresh DB (PERSIST_TRANSCRIPTS=true, high RATE_LIMIT_MAX)
node backend/test_support/turn-characterization/characterize.mjs before    # writes $CHAR_DIR/out/before/*.json
# ...change the code, restart the backend with a fresh DB, then:
node backend/test_support/turn-characterization/characterize.mjs after
node backend/test_support/turn-characterization/diff.mjs $CHAR_DIR/out/before $CHAR_DIR/out/after
```

The provider picks its behaviour from a marker in the latest user message: `[fail500]`, `[fail400]`,
`[cut]`, `[slow]` (80 words, 200 ms apart, for cancellation), `[tool]` (asks for the journal tool).
It logs every request to `$CHAR_DIR/provider.log`, which is how retry counts and upstream
cancellation are observed.

Read a diff, don't just run it: the output should change only where the change meant it to.
