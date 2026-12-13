# PAA Compatibility Policy

This template is pinned to [Personal AI Architecture v1.1](https://github.com/Personal-AI-Architecture/the-architecture/tree/v1.1)
at commit `04023c53ed09b60280e68b6ee3401a82ec649dfc`. The pin is recorded in
[`paa.lock.json`](../paa.lock.json), and the exact contract files are vendored
under [`vendor/paa-contracts/`](../vendor/paa-contracts/).

## Required alignment

The following are normative and must remain byte-for-byte aligned with the
pinned PAA source:

- Gateway API routes and schemas.
- Gateway ↔ Agent Loop internal contract.
- Model API contract.
- Canonical message, configuration, identity, policy, and tool-definition schemas.
- The PAA terminology used in implementation-facing documentation.

The template runtime may have stricter internal types, but every public or
cross-component payload must remain valid against the pinned PAA contracts.

## Intentional, versioned extensions

- `EXT-001` — `POST /chat` remains as a legacy template convenience alias for
  `POST /conversations/messages`. It is not part of the PAA contract and is
  tested separately from the canonical route.
- `EXT-002` — Source paths and symbols under `src/agent-loop/` retain the legacy
  name because PAA still reserves `/agent-loop/chat` and `gateway-agent-loop.yaml` in
  the current contract. New documentation uses “Agent Loop.”
- `EXT-003` — The OpenAI-compatible provider transport may use provider-native
  `/chat/completions` details, but those details must remain inside
  `src/adapters/` and never appear in PAA-facing contracts.
- `EXT-004` — The template accepts legacy OpenAI-shaped tool definitions and
  tool calls at the JavaScript compatibility boundary, but normalizes them to
  PAA `{name, description, parameters}` and `{id, name, arguments}` objects
  before the Agent Loop, tool executor, or PAA-facing stream sees them.
- `EXT-005` — Conversation history exposes the Gateway's pending and failed
  turn outcomes on the original user message in `extensions["paa.turn"]`.
  Clients can display the status and the safe error code and message when
  present. Clients that do not recognize the extension still receive the
  saved messages. If PAA defines a turn outcome field, the template will
  retain the extension as a compatibility alias through one template
  release before removing the alias.

- `EXT-006` — The owner client uses the starter disclosure endpoint and
  `If-PAA-Model-Selection` to confirm a current model destination.
  An outdated confirmation returns `409 model_selection_changed` before
  the message is saved or sent. Existing canonical clients may omit this
  header. The extension will remain until the pinned Gateway contract
  defines an equivalent exchange.
- `EXT-007` — Starter owner routes support `?format=portable` for Memory
  export and `/owner/auth/portable` for portable Auth history. The existing
  owner export keeps its legacy shape. Imported Auth records require
  independent verification to confer authority. These starter routes
  remain available while the shared archive format is version 1.

Extensions must not change the pinned PAA contract files. Any new extension
requires a new entry here, a compatibility test, and an explicit removal or
versioning policy.

## Replace a component or an adapter

The HTTP starter accepts local module paths for independently replacing a component.

| Deployment setting | Module factory |
| --- | --- |
| `PAA_GATEWAY_MODULE` | `createGatewayRoutes` |
| `PAA_AGENT_LOOP_MODULE` | `createAgentLoopChatHandler` |
| `PAA_AUTH_MODULE` | `createAuthProvider` |
| `PAA_MEMORY_MODULE` | `createMemoryTools` |
| `PAA_MODEL_ADAPTER_MODULE` | `createModelAdapter` |

Each component factory receives the same dependencies as the built-in factory.
A replacement model adapter receives `runtime`, `provider_profiles` and the
optional `resolve_credential`. The Agent Loop supplies canonical message parts,
tool definitions, the active model/profile and the stream request. The adapter
translates its own wire protocol and emits typed model events. Keep the same
Memory/Auth roots when replacing a component. Use the same state format or an
owner-authorized migration for a replacement storage implementation.

`PAA_TOOL_SOURCES_JSON` accepts the same MCP declarations as
`PAA_MCP_SOURCES_JSON`. It can also declare an owner-trusted source using `id`,
`source_kind`, `adapter_module` and `trust: "trusted"`. The module exports
`createToolSource`, receives the owner configuration and optional credential
resolver, and supplies `discover` and `call`. The starter uses the configured
source identity, and Auth still approves each operation. The listed local
modules run with the starter's permissions. For third-party execution with
restricted filesystem and network access, use the container-backed MCP source.

## v1.1 starter behavior

- The Gateway shows observed partial text and tool activity in history when a
  reply fails, and omits unfinished turns from the next model request. A
  storage failure produces an error before or during the stream so the
  client can tell when a message or reply could not be saved. A legacy
  assistant message with missing provenance displays `unknown` for the
  missing model or provider.
- The Agent Loop sends derived history summaries as Model API `context_data` and includes them in the context budget. The OpenAI-compatible adapter carries them in a labelled data message with fixed guidance about its trust level. Software still makes authorization decisions.
- The HTTP starter authenticates one configured local owner. External agents can use a signed, owner-confirmed grant for an exact Memory revision after proving possession of their key. Imported grant activation also checks the owner-trusted source fingerprint and the matching local revision.
- The starter resolves immediate tool approvals through local policy. An owner-configured prompt rule uses the PAA pending and terminal stream events and the public `POST /approvals/{request_id}/decision` operation.

## Verification

```bash
npm run check:paa
npm run check:conformance
npm run acceptance:check
```

Use the [PAA v1.1 acceptance and proof routes](https://github.com/Personal-AI-Architecture/the-architecture/blob/v1.1/conformance/acceptance-criteria.md)
to evaluate full implementations. The template's checks exercise its contract
mirrors, component boundaries, configuration-driven swaps, and bounded starter
scenarios.

CI also runs `npm run check:paa:remote`, which fails when a pinned contract's
contents differ from upstream PAA `main`.
