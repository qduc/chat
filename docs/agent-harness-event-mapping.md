# Agent harness: event mapping

Status: **Part B of [#40](https://github.com/qduc/chat/issues/40) done, and the plain path now runs here too.**
Every chat completion runs on the harness, with tools or without: streaming requests reply with SSE,
`stream: false` with one JSON body. Both legacy tool loops (`toolsStreaming.js`, `toolsJson.js`), the
`AGENT_HARNESS_TOOL_LOOP` flag and the plain proxy handler (`streamingHandler.js`) are gone; there is no
second turn loop. See [Request routing](#request-routing) and [Ownership](#who-owns-what-on-a-turn).

The harness is `@qduc/agent-core`, developed in qduc/agent-runtime (`packages/core/`) and installed
from npm at an exact version (`0.3.0-alpha.4`) in `backend/package.json` and `electron/package.json`.
To pick up a harness change, publish a new version from agent-runtime and bump both pins.

### Why two pins

The Electron release workflow copies `backend/` into `electron/backend/` **without** `node_modules`
and installs `electron/package-lock.json` on its own. The packaged app therefore resolves
`@qduc/agent-core` from `electron/node_modules`, and the backend lockfile has no say. Keep the two
pins identical; they have drifted before (Electron sat on `0.2.0-alpha.1`). The same holds for
`@qduc/agent-wire` (`0.2.4` on the live-text branch, `0.2.3` on the pilot branch below it, in `backend`, `frontend` and `electron`): `harnessTurn.ts` imports it, so a packaged app
without it would not start.

### Verifying the pins

```bash
# 1. Both manifests and lockfiles agree
grep -h '"@qduc/agent-core"' backend/package.json electron/package.json
grep -A1 'node_modules/@qduc/agent-core"' backend/package-lock.json electron/package-lock.json

# 2. Clean installs from each lockfile resolve it (package.json is not in the exports map, read the file)
for d in backend electron; do
  t=$(mktemp -d); cp $d/package.json $d/package-lock.json $t/
  (cd $t && npm ci --ignore-scripts >/dev/null && grep '"version"' node_modules/@qduc/agent-core/package.json)
done

# 3. Backend checks against the locked install
./dev.sh exec backend npm run typecheck
./dev.sh test:backend
./dev.sh exec backend npm run test:provider-replay
```

If you install outside Docker with `--ignore-scripts`, run `npm rebuild better-sqlite3` before the
tests or every DB-backed suite fails with a missing `better_sqlite3.node`.
For the packaged app, check the bundled copy: `<app>/resources/app.asar` (or `app/`) must contain
`node_modules/@qduc/agent-core/package.json` at the pinned version.

## Pieces

| File | Role |
| --- | --- |
| `harness/harnessTurn.ts` | The turn: builds the `TurnSpec`, runs `startTurn`, feeds the sink (`handleTurnStreamingHarness`, `handleTurnJsonHarness`) |
| `harness/chatMessages.ts` | `Item[]` ⇄ Chat Completions messages, lossless (unmappable messages ride as `provider_input`) |
| `harness/providerModel.ts` | Shared `Model.stream`: request building, ChatForge transport, chunk → `ModelEvent` |
| `harness/models.ts` | One wrapper per provider (`OpenAIModel`, `AnthropicModel`, `GeminiModel`, `LlamaCppModel`), `createModel`, `createModelRegistry` |
| `harness/tools.ts` | `toHarnessTool`, `createToolRegistry`; app context is `{ userId }` |
| `harness/turnEventSink.ts` | `TurnEvent` → persistence, and client output through a `TurnOutput` |
| `harness/turnOutputs.ts` | Reply formats: `SseTurnOutput` (what the legacy streaming loop sent), `JsonTurnOutput` (one body) |
| `harness/wireTurnOutput.ts`, `harness/wireCommit.ts` | Opt-in `agent-wire` v2 reply, and the read-back of committed rows it takes its cursors from (see "agent-wire v2 pilot") |

## Request routing

Every model dispatch in the backend, and where it runs:

| Request | Route | Class |
| --- | --- | --- |
| Chat completion, with or without tools, streaming or JSON | `openaiProxy.js` → `harness/harnessTurn.ts` → `startTurn` | Host-managed agent turn: **core** |
| Conversation title (`ConversationTitleService`) | one direct `createOpenAIRequest` | Advisory single call, no history or tools: **pass-through** |
| Judge (`POST /v1/chat/judge`, `routes/chat.js`) | one direct `createOpenAIRequest` | Advisory single call: **pass-through** |

A request with no tools is still an agent turn: ChatForge owns its history, persistence, cancellation,
retry notices and `previous_response_id` continuity. The only way a chat request used to
skip the harness was a deployment with persistence off, and there sign-in itself fails (users live in the
same database), so no authenticated request reaches the route. The plain proxy was deleted, not kept as dead code.

A turn without tools offers the model no tools (`TurnSpec.tools` is empty); a request that lists tools
offers those, or every registered tool if the specs carry no names (the legacy fallback).

## Who owns what on a turn

| Concern | Owner | How |
| --- | --- | --- |
| Model dispatch | ChatForge adapter (`providerModel.ts`, `createOpenAIRequest`) | one physical request per model call; the engine never sees HTTP |
| HTTP retry of a failed request (5xx, 429, network) | **ChatForge transport**, once | `createOpenAIRequest`'s own backoff; each retry is announced to the client as `retry_status` through the model's `onRetry` host hook |
| Turn-level recovery (silent retry, stream-cut retry, compaction) | core, **disabled** | the turn runs without `recovery`; core ignores adapter `retrying` events by design, which is why the host hook exists |
| Reasoning-only response asked again | the model wrapper | stays inside the adapter: the engine will not replay a request once its reasoning has streamed |
| Rejected `previous_response_id` retried with full history | the model wrapper | one extra request, announced as `retry_status` with `source: 'previous_response_id'` |
| Tool execution, parallelism, iteration cap | core (`maxParallelToolCalls`, `limits.maxModelCalls`) | |
| Cancellation | core (`handle.cancel()`) | driven by the stop endpoint's abort signal, or by a disconnect (below) |
| Persistence, error text, `_conversation` metadata | ChatForge (`TurnEventSink`, `TurnOutput`) | |

A failure therefore has exactly one retry loop. Measured: an upstream that always answers 500 receives 4
requests (the first plus 3 transport retries), with or without tools, and `retry_status` arrives 3 times.
Core's `recovery` must stay unset while the transport retries; if it is ever enabled, either the transport
needs a no-retry switch or the host must stop announcing retries itself, or one failure would retry twice
(`2 × (n + 1)` requests, the bug core fixed in 0.3.0-alpha.1).

Core's recovery can withdraw text that was already displayed (`text_delta` with `withdrawn`). The sink
already truncates persistence and sends a `content_withdrawn` event, but the frontend does not consume it,
so do not enable core recovery until it does.

## Disconnect and cancellation

| Event | Plain chat (no tools) | Chat with tools |
| --- | --- | --- |
| Client stops via `/v1/chat/completions/stop` | upstream request aborted; partial reply kept, finalized `cancelled` | same |
| Client connection drops, no stop | turn cancelled and upstream aborted; partial reply kept and marked `error` (regenerate is offered) | **turn keeps running** so tool results still land; the reply completes and is stored |
| Non-streaming JSON request, client drops | no cancellation (nobody listens for it) | same |

The asymmetry is the behaviour each path had before they were merged, preserved on purpose. Making
disconnect uniform is a product decision (cost of an unread reply against losing a tool turn's side
effects); it is a one-line change in `handleTurnStreamingHarness` (`cancelOnDisconnect`).

## Wire differences when the plain path joined the harness

Measured with `backend/test_support/turn-characterization` before and after. Unchanged: how many requests
reach the provider (including retries), which tools the model is offered, the persisted messages for a
normal reply, the stop-then-follow-up result, the plain JSON error contract (`502 upstream_error` carrying
the provider's status, message and body; other failures `500 upstream_error`), and the plain error text
(`[Error: <provider message>]`).

Changed on purpose, for plain chats:

- A stream cut after output now ends cleanly: the error text, `finish_reason: "error"`, `_conversation`, `[DONE]`.
  The old handler just stopped writing and sent no finish or `[DONE]`.
- A non-streaming reply is now stored `final` with its content. The old path left the assistant row in
  `streaming` with empty content.
- A closing chunk with `finish_reason` is sent once per reply, after the usage chunk (previously the
  provider's own finish chunk, before usage), and the first delta carries `role: "assistant"`.
- `_conversation` is sent at the start and again before `[DONE]` (the old path sent it twice at the start).
- JSON replies gain `tool_events` and `usage.model`.
- Provider-forwarded fields the harness does not model (for example `logprobs`) are no longer relayed.

Changed for chats with tools: `retry_status` now reaches the client, a retried 5xx reads `Upstream API error
(500): <provider message>` instead of embedding the raw JSON body, and the same `finish_reason` and `role`
fields appear.

## agent-wire v2 pilot

ChatForge is the second consumer of `@qduc/agent-wire` (exact pin; 0.2.3, 0.2.4 with live text; backend, frontend, electron), next to
Term2. A request with the header `x-agent-wire: 2` gets the same turn answered as wire v2 envelopes
instead of chat.completion chunks. It is opt-in and versioned: any other value, or a non-streaming
request, is a `400 unsupported_wire_version` before anything is saved, never an answer in another
format. A wire reply needs a saved conversation (`400 wire_requires_persistence` otherwise): the wire
session is the conversation id and the cursors are saved message seqs. The default output is unchanged.

The browser switch is `?wire=1` in the page URL or `localStorage['chatforge.wire'] = '1'`
(`frontend/lib/api/wire-stream.ts`). Wire on does not fall back to the legacy reader: a broken wire
reply is an error, and the user reloads to see what was saved.

### What "accepted" means here

An accepted envelope says: **ChatForge's database already holds this**. `WireTurnOutput` never counts
a cursor; it reads the rows back (`wireCommit.ts`, joined to `conversations` on `user_id`) and uses

- `seq`: the conversation's highest committed message seq after that write,
- `occurredAt`: that row's saved `updated_at`, as ISO-8601,
- message ids: what the messages API returns (`client_message_id`, else the row id),
- `id:` of the SSE frame: the same `seq`.

A ChatForge turn has two accepted boundaries:

| Boundary | Emitted | Changes (one atomic batch) |
| --- | --- | --- |
| User message | at turn start, after `persistence.initialize` saved it | `message` (user) |
| Turn commit | at `turn_ended`, after `recordAssistantFinal` / `markError` wrote the rows | `tool_called` per call, `message` (assistant), `message` (tool) per result |

The commit is one boundary because ChatForge saves a turn's tool calls, tool results and final
assistant text together, at the end (`persistToolCallsAndOutputs`). Its `seq` identifies the cut; the
individual row seqs inside it are not published. A failed turn still commits the assistant message
(`isError: true`, status `error`); a cancelled one commits what was saved; an `error` is never an
accepted change.

The assistant draft row that exists while a turn streams is **not** an accepted fact: it is not
announced, and a reload during the turn shows it exactly as today. Cursors only move forward; the
output refuses to write a boundary at or below the last one.

### Live versus recoverable

| Progress | Wire form | After a reload |
| --- | --- | --- |
| Reasoning text while streaming | live `reasoning_delta` | gone (raw reasoning is not history; option B in `agent-wire` v2.md) |
| A model response's tool calls | live `tool_call_streaming_delta` (complete calls with their arguments, not partial ones), in order with the text | the accepted `tool_called` |
| A tool finishing | live `tool_progress` (`finished`) | the accepted tool `message` |
| Transport retry | live `retry` | gone |
| Failure | live `error` + `turn_failed` | the accepted assistant `message` with `isError` |
| Answer text, loop-cap and error notices | live `text_delta` (`agent-wire` 0.2.4), tied to the assistant message by `messageId` | the accepted assistant `message`, which supersedes the streamed text |
| Tool calls, tool results, final text | accepted batch | saved once |

Live envelopes carry no `seq`, `occurredAt` or SSE `id`, and are never saved. The producer validates
every envelope with the shared parser before writing it and logs `wire:envelope_rejected` instead of
sending one the parser would refuse.

### ChatForge-only, outside the wire

Conversation metadata (title, model, branch, `user_message_id`, `assistant_message_id`) is not a wire
fact. It is sent as a separate SSE event named `chatforge-conversation` (at turn start, when the title
arrives, and at the end), which the consumer reads first to pin the session. Usage, cost, finish
reason and provider names have no change in v2 `0.2.3` that fits; they reach the UI on reload.

### Consumer rules (`WireTurnConsumer`)

- Every unnamed frame goes through `parseAgentEventEnvelopeV2(value, sessionId)`, with the session
  pinned to the conversation id (the requested one, else the first `chatforge-conversation`).
  A malformed envelope, one for another session, or one before the session is known throws.
- An accepted boundary at or below the last applied `seq` is ignored whole. Every change of a boundary is
  resolved before any is applied, and one the UI cannot show throws, so a boundary applies completely
  or not at all, and an unmapped fact is not mistaken for an empty boundary.
- Wire changes become the same `onToken` / `onEvent` calls the SSE reader makes, so the existing chat
  state is fed unchanged.
- Live `text_delta` goes straight to the UI. The accepted assistant message must agree with it: equal shows
  nothing more, a longer one shows only the missing tail, one that contradicts it (or names another message id)
  throws. A live tool call is shown where it happened and its accepted `tool_called` is not a second call.
- A stream that ends before the assistant message was accepted throws ("reload to see what was saved").

### Gaps found

1. **Answer text had no live form in `agent-wire` 0.2.3** (resolved). `text_delta` was accepted-only and needs
   a cursor per delta, which Term2 can give because it journals each one. ChatForge checkpoints a draft every
   ~3 s or 500 characters and a draft's `seq` never changes, so it cannot honestly accept deltas.
   `agent-runtime` branch `wire/live-text-delta` (0.2.4) adds `text_delta` to the live allowlist, like
   `reasoning_delta`: payload `{turnId, delta}` plus optional `messageId`/`modelStep`, no cursor, superseded
   by the accepted message. Merged in `agent-runtime` PR #22 and published as `@qduc/agent-wire@0.2.4` (with
   npm provenance); the three lockfiles resolve it from the registry.
2. **Interleaving** is restored live, because live text and live tool calls share one connection order. The accepted
   batch still carries no text offsets, so a reload relies on the saved interleaving, as before.
3. **No change for usage, cost or finish reason** that the chat UI uses per message.
4. **Tool calls and results commit at the end** (a persistence property, not a wire one), so an accepted
   `tool_called` arrives with its result rather than when the call starts. Live frames cover the gap.
5. Regenerate, edit and branching are not part of the pilot.

### Verification record (Phase 3)

Tested revision: ChatForge `358e69d` (branch `phase3-agent-wire-pilot`, on `2790ba4`); Term2 `9934acdc3`
(read-only, its web build is git-ignored output). Scripts: `backend/test_support/wire-journey/`.
Provider: scripted (`fake-provider.mjs`), so the provider side is deterministic; the app, backend,
persistence and browser are real.

| Check | Result |
| --- | --- |
| Backend `npm test` / lint / typecheck | 104 suites, 1767 tests; clean |
| Frontend jest / lint / tsc | 42 suites, 605 tests; clean |
| Shared package | `@qduc/agent-wire@0.2.3`, integrity `sha512-hLzBWkwq…` identical in the registry, backend, frontend and Term2 lockfiles; also in `electron/package-lock.json` |
| `wireTurn.test.js` (route level) | user boundary then one atomic batch; cursors equal saved `seq`; `id:` equals cursor; live frames have no cursor; raw reasoning absent from saved rows; each message accepted once and equal to the saved ids; wire and SSE of one script save the same rows; failed turn is live `error`+`turn_failed` plus an accepted `isError` message and never an accepted `error`; unknown version refused with nothing saved |
| `wire-stream.test.ts` (consumer) | malformed envelope, wrong session (before and after the conversation event), other requested conversation, unmappable accepted change (nothing applied), duplicate and older boundary (applied once), cut stream, live-only never counts as accepted |

Browser journey on the production build (Chromium, real sign-in, model selection, tool toggle), wire on:

1. Tool chat: the UI shows the `journal` call and `TOOL_DONE` once. One `POST /v1/chat/completions` with
   `x-agent-wire: 2`; response `x-agent-wire: 2`; 2 accepted + 2 live envelopes; **0** chat.completion chunks.
   Accepted: `{seq 1: message:user}`, `{seq 3: tool_called, message:assistant, message:tool}`; live:
   `tool_call_streaming_delta`, `tool_progress`.
2. Plain chat: accepted `{seq 1: user}`, `{seq 2: assistant}`; `PLAIN_REPLY` shown.
3. Reload and reopen the tool chat: `TOOL_DONE` once, tool row present; saved rows are
   `user/final`, `assistant/final (1 tool call)`, `tool/success`: the same as the legacy control run.
4. No page console errors; exactly one request per send, so no legacy fallback.

The control run with wire off sent no header, got 5 chat.completion chunks per reply and no envelopes, and
saved identical rows.

Disconnect, wire on (`disconnect.mjs`):

- Tool turn, client leaves after 3 s of a ~16 s reply: the database shows the user row and an
  assistant draft (`streaming`) right after; 17 s later the assistant is `final` with the whole text
  (`w0 … w79`) and the tool row is `success`. The upstream request ran to completion. A reload shows the
  finished turn, which is the recovery path.
- Plain turn, client leaves after 2 s: the assistant is `error` with the partial text (`w0 … w9`) within
  1.5 s, and the provider logged the upstream closing.

Term2, built web client (`pnpm build`, `scripts/build-web.mjs`, `test:web-browser transcript.flow.ts`, loopback
model double): "first send creates the chat", "a turn with a tool call shows the same tool row and reply after a
reload", "a tool waiting for approval shows the same prompt after a reload", and "a reload while a reply is
streaming" all pass. This change touches no shared contract and no Term2 code, so those are a regression
check rather than a new proof. Note the Term2 browser itself reads `direct-wire-v2`; its server still emits
`agent-wire-v2` for external consumers, which ChatForge now is in its own right.

Live text (branch `phase3-live-text`, `agent-wire` 0.2.4: packed locally from `agent-runtime` `b692ab7` for
the browser and Term2 runs, then published from `main` with the same shasum; the unit suites below were re-run
against the registry install): backend `wireTurn.test.js` also checks that the live text joins to the accepted
text, carries its `messageId`, follows the live tool call, and is never an accepted change; the consumer
has 18 tests including a contradicting accepted text, another message id, an accepted-only producer and no
duplicated tool call. Browser journey on the production build, tool turn with a ~16 s reply: the page showed
10, 20, 30 and 40 words at 2, 4, 6 and 8 s with the `journal` row already visible; at the end 80 words and
`w79` once; the reload showed the same 80 words once; the saved rows were `user/final`,
`assistant/final (1 call)`, `tool/success`; the response held 2 accepted and 82 live envelopes (80 text),
and the streamed text equalled the accepted text. Term2 against 0.2.4 (package link swapped, then restored):
the six wire and gateway integration files (38 tests), `tsc --noEmit` and the four browser flows above all pass.

### Disconnect

The wire reply keeps each path's existing policy: a plain turn is cancelled and saved as `error`
when the client goes away; a turn with tools keeps running, its commit lands in the database, and a
reload recovers it. No wire envelope is promised to a client that left.

## Verifying a turn ran through core

Each turn logs `harness:turn_started` (`turnId`, `conversationId`, `toolCount`, provider and model) and
`harness:turn_ended` (`result`: `completed`, `cancelled`, `failed`, `interrupted`). Title and judge calls
log neither. To check a journey, send a message and look for the pair with the right `toolCount`.

## Building a turn

| Legacy (`handleToolsStreaming`, removed) | Harness |
| --- | --- |
| `buildConversationMessagesOptimized` → messages | `buildConversationMessagesAsync` (always full history) → `chatMessagesToItems` → `{ instructions, items }`, all as `newItems` |
| `body.model`, provider instance | `createModel({ provider, model, config, userId, stream })`, one registry per turn |
| `provider_stream: false` → JSON upstream requests | `stream: false` on the model wrapper; it reads the JSON reply as one chunk |
| `body.tools` (expanded specs) | `createToolRegistry(enabledNames)`; `TurnSpec.tools` = their specs |
| `userId` passed to `executeToolCall` | `TurnDeps.toolContext = { userId }`, read by tools as `ctx.app.userId` |
| `getUserMaxToolIterations(userId)` | `TurnSpec.limits.maxModelCalls` |
| parallel tools opt-in + concurrency | `TurnDeps.maxParallelToolCalls` (1 when parallel mode is off) |
| `reasoning_effort`, `verbosity`, custom params | `TurnSpec.reasoning`; the rest in `TurnSpec.providerOptions` |
| conversation id | `TurnSpec.affinity.conversationKey` (cache-log key) |
| `previous_response_id` within a turn | `TurnDeps.continuity`, only when `model.capabilities.continuity` (Responses API): tool rounds send the new items, chained to the last response |
| `previous_response_id` from the last message (across turns) | `buildConversationMessagesWithResumeAsync` → `resumeFrom` on the model: the first request sends only the new user messages, chained to the previous turn's stored response, when `resumableResponseId` says that is safe |
| `abortContext.signal` | `handle.cancel()` on abort |
| invalid-reasoning retry (2×, then warning) | Inside the model wrapper (`ProviderModel.stream`), same limit and warning text |

Each wrapper is built per turn and holds no module state, so N concurrent turns (comparison mode,
many users) share nothing. `createOpenAIRequest` now accepts the provider instance, so the wrapper no
longer re-resolves a provider from the database per request.

## Event mapping

The host loop handles each event, then accepts it: `sink.handle(event); handle.accept(token)`. The
checkpoint and final-write model is unchanged: deltas are appended to `SimplifiedPersistence` as they
arrive (and checkpointed by it), and `recordAssistantFinal` writes the message at the end.

| `TurnEvent` | SSE | Persistence |
| --- | --- | --- |
| `text_delta` | chunk `{ content }` | `appendContent`; remembers where the model step's text began |
| `text_delta` + `withdrawn` | `{ type: 'content_withdrawn', value: { modelStep } }` | `truncateContent(stepStart)`, rewrites a checkpoint that holds the withdrawn text |
| `reasoning_delta` | chunk `{ reasoning_content }` | `appendReasoningText` |
| `tool_call_streaming_delta` (first per call) | — | `addMessageEvent('tool_call', …)`, records the call's `textOffset` |
| `item` reasoning | chunk `{ reasoning_details }` | `setReasoningDetails` |
| `item` assistant_message | chunk `{ images }` if it has image parts (text already streamed) | — |
| `item` tool_call | buffered; one `{ tool_calls }` chunk when the response ends | `addToolCalls` with `textOffset` |
| `item` tool_result | chunk `{ tool_output }` twice (meta chunk + `streamDeltaEvent`), as today | `addToolOutputs`, status `error` when `isError` |
| `model_response_completed` | `{ usage, model, provider }` | `setResponseId`, `setUsage`, `setReasoningTokens` |
| `usage` | — (the full set rides on `model_response_completed`) | — |
| `retrying`, `model_retrying` | `{ type: 'retry_status', value }` | — |
| `tool_called`, `tool_start_requested` | — (call id → tool name for outputs) | — |
| `tool_progress`, `tool_execution_finished` | — (ChatForge tools report no progress; results come from the tool_result item) | — |
| `turn_ended` completed | `_conversation`, `[DONE]` | `recordAssistantFinal(last finish reason)` |
| `turn_ended` interrupted, `budget_exhausted` | `[Maximum iterations reached]`, then as completed | as completed, after appending the notice |
| `turn_ended` cancelled | `_conversation`, `[DONE]` | `recordAssistantFinal('cancelled')`; partial text is what the deltas checkpointed |
| `turn_ended` failed | `[Error: …]`, `_conversation`, `[DONE]` | `markError` |

Tool calls are indexed per model response (`index` 0, 1, … within one response), in the stream and
in persistence, even when other events arrive between one response's calls.

### JSON reply (`stream: false`)

The same turn and the same persistence; `JsonTurnOutput` collects what the SSE output would stream
and answers once:

| Collected | JSON |
| --- | --- |
| text deltas, notices (loop cap, warnings) | `tool_events` `{ type: 'text' }`, one per run of text; text since the last tool round is `choices[0].message.content` |
| `tool_calls` | one `tool_events` `{ type: 'tool_call', value }` per call |
| `tool_output` | `tool_events` `{ type: 'tool_output', value: { tool_call_id, name, output } }` |
| reasoning, `reasoning_details`, images | on `choices[0].message` |
| last response's usage, model, provider, id, finish reason | `usage`, `model`, `provider`, `id`, `choices[0].finish_reason` |
| turn completed / interrupted | `200`, plus `_conversation` |
| turn failed | `500` `{ error: { message, type: 'tool_orchestration_error' }, tool_events }` |
| turn cancelled | no body (the client is gone) |

Upstream follows `provider_stream`, which defaults to the client's `stream`: a `stream: false` request
asks the provider for JSON too. Differences from the legacy JSON loop (`toolsJson.js`): the journal
gets the user on single tool calls (legacy dropped it outside parallel mode); the iteration cap ends
with the notice instead of one more model call; `provider_stream: true` works (legacy serialized the
raw upstream `Response`); tool outputs are text and failed tools are stored as `error`, as in the
streaming reply.

**Partial text on abort** comes from collected text deltas, as today. The engine's accepted history
never holds a partial assistant message; ChatForge's checkpoint does, by design.

**ChatForge-native response data** (raw normalized usage incl. reasoning tokens and timings,
finish reason, upstream model and provider, response id) travels on
`done.providerMetadata.chatforge`, which the engine passes through on `model_response_completed`.

## Deliberate differences from the legacy loop

- **Synthesized chunks.** The legacy loop forwards upstream chunks verbatim. The sink writes chunks
  built from events, so client-visible fields are the ones the frontend reads (`content`,
  `reasoning_content`, `reasoning_details`, `tool_calls`, `tool_output`, `images`, `usage`). Usage,
  `reasoning_details` and images now arrive once per model response instead of per chunk.
- **Continuation only where it exists.** The legacy loop sends `previous_response_id` (a `chatcmpl-…`
  id) to Chat Completions providers from the second iteration on, because the adapter allow-lists the
  key. Wrappers send it only to Responses-API providers. A rejected continuation is retried
  self-contained from the request's own full history instead of rebuilding history from the database.
- **Tool errors are errors.** A throwing tool, or malformed tool-call JSON, is persisted with status
  `error` (legacy: `success`). The text the model sees is unchanged.
- **`content_withdrawn` is new.** The frontend ignores it today, so withdrawn text stays on screen until
  reload. It only fires if engine recovery is enabled, which ChatForge does not configure.
- **Continuation across and within turns, more carefully.** On the Responses API a turn's first
  request continues from the previous turn's stored response (`resumeFrom`), and its tool rounds
  chain with engine continuity. Both are gated on the model's capability: every wrapper reports a
  response id, and chaining a provider without server-side state would drop history.
  `resumableResponseId` (also used by the plain no-tools path) continues only from the newest stored
  reply on the active branch, when it is `final`, has a `resp_` id, any tool rows after it answer its
  own calls, and only new user messages follow. Legacy took the newest reply *that had an id* among
  the last 25, so a newer reply without one (another provider, a failure) was silently skipped. Only
  a completed turn keeps its response id: after a cap, cancel or failure it is cleared, since it
  would point at an earlier step or at tool calls whose outputs the provider never received. A
  refused id (unknown, expired, not stored: any 400/404 naming `previous_response_id`) retries
  with the full history; legacy retried only on `invalid_value`.
- **Streamed `tool_output.output` is text.** Legacy streamed the tool's raw value (an object for JSON
  tools); the harness streams the serialized string the model saw, which is also what the database
  stores. The UI indents JSON text the same way it indents objects, so a result looks the same live
  and after reload.

## Gaps to report to the harness

None of these needed a local workaround in Part A; each is a candidate Term2 issue.

1. **Reasoning-only responses.** The legacy loop retries (up to 2×) when a model returns reasoning with
   no text and no tool call, then appends a warning. The engine's `model_behavior` recovery looks like
   the fit, but it refuses to replay once any reasoning delta has streamed (that counts as committed
   output), so it never fires for this case. ChatForge handles it in the model wrapper instead. Worth
   raising: should streamed reasoning block a model-behavior replay?
2. **No live provider-metadata channel.** `ModelEvent` can't carry per-chunk provider extras (llama.cpp
   `timings`, OpenRouter `provider`, generated images while streaming). ChatForge sends them at the
   end of the response via `done.providerMetadata`.
3. **`Usage` is narrow.** No reasoning tokens, cache-creation tokens or timings; ChatForge keeps its own
   on `providerMetadata`.
4. **`TurnSpec.limits` requires both caps.** ChatForge has one knob (max iterations = model calls) and
   would pass a large `maxToolCalls`. An optional `maxToolCalls` would fit.
5. **Run budget and cost accounting:** ChatForge does not need them. Per-user iteration cap is the only
   limit, and it's `limits`.
6. **Codex and OpenAI-only fields:** ChatForge needs none. Wrappers reject `useStandardServiceTier`,
   ignore `downgradeTransport`, and never emit `codex_quota`. All can be removed before graduation.
7. **Retries live in providers.** ChatForge providers retry 429/5xx themselves and the wrapper surfaces
   those as `retrying` events. ChatForge won't configure engine `recovery`, so there is one retry
   layer. If the harness ever requires `recovery`, providers need a "no retries" switch.

## Part B checklist

- [x] Install the package (from npm); delete `contracts.ts`; fix imports;
      `npm run typecheck` checks the wrappers against the package's declarations.
- [x] Build the `TurnSpec` (table above), `startTurn`, feed each event to `TurnEventSink`, then
      accept it (`harness/harnessTurn.ts`).
- [x] Route-level tests over a scripted upstream (`__tests__/harness/toolLoop.test.js`): tool call
      then answer, reasoning-only retry and exhaustion, iteration cap, upstream error, a throwing
      tool, malformed tool-call JSON, `provider_stream: false`, text before tool calls, two calls in
      one response, special characters, a large output, malformed SSE, the idle timeout, and the
      JSON reply. Streaming expectations are the legacy loop's results for the same scripts,
      captured before it was removed.
- [x] Replay e2e over sanitized real provider recordings (`npm run test:provider-replay`,
      `integration/providerReplay.test.js`): OpenAI Chat Completions, OpenAI Responses (chained
      tool round), Anthropic and Gemini, each checked against the recording.
- [x] Parallel tools (synthetic fixtures, SDK-checked), Stop mid-answer and upstream drop in the
      replay suite.
- [ ] Replace the synthetic parallel fixtures with real captures.
- [x] Switch from the vendored tarball to the npm release.
- [x] Wire `TurnDeps.continuity` so Responses-API tool rounds get `previous_response_id`.
- [ ] Frontend: handle `content_withdrawn` (only needed if engine recovery is turned on).
- [x] Make the harness the only streaming tool loop; remove the legacy loop and the flag.
- [x] Run `stream: false` tool requests on the harness too (`JsonTurnOutput`); remove `toolsJson.js`.
