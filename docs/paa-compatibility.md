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

Extensions must not change the pinned PAA contract files. Any new extension
requires a new entry here, a compatibility test, and an explicit removal or
versioning policy.

## v1.1 starter behavior

- The Agent Loop sends derived history summaries as Model API `context_data` and includes them in the context budget. The OpenAI-compatible adapter carries them in a labelled data message with fixed guidance about its trust level. Software still makes authorization decisions.
- The HTTP starter authenticates the configured local owner's credential. Other stored actor records remain available for export. The starter does not provision external identities or activate imported grants.
- The starter resolves tool approvals through local policy. The public `POST /approvals/{request_id}/decision` operation applies when an implementation offers pending approvals that clients can decide.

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
