# TypeScript Architecture Template

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

A contract-first scaffold for building a personal AI system on the [Personal AI Architecture](https://personalaiarchitecture.org).

This template uses the [PAA v1.1 contracts](https://github.com/Personal-AI-Architecture/the-architecture/tree/v1.1).
The source commit and file hashes are recorded in [`paa.lock.json`](paa.lock.json).
The live check below verifies a bounded Gateway journey.

Your Memory stores owner data and history. Auth authenticates identities and
decides access. Gateway exposes the client API and manages the conversation.
Agent Loop forwards the turn to the selected model and returns tool results to
it. Clients use the Gateway API. Model adapters implement the Model API. The
Gateway–Agent Loop handoff is an internal contract.

| Boundary | PAA v1.1 definition | Machine-readable contract | Template checks |
| --- | --- | --- | --- |
| Your Memory | [Memory specification](https://github.com/Personal-AI-Architecture/the-architecture/blob/v1.1/architecture/memory-spec.md) | [Tool definitions](contracts/schemas/tool-definition.json), [canonical messages](contracts/schemas/message.json) | [Revision and export tests](test/unit/memory.test.js) |
| Auth | [Auth specification](https://github.com/Personal-AI-Architecture/the-architecture/blob/v1.1/architecture/auth-spec.md) | [Identity](contracts/schemas/identity.json), [authorization request](contracts/schemas/authorization-request.json), [authorization result](contracts/schemas/authorization-result.json), [approval decision](contracts/schemas/approval-decision.json) | [Auth tests](test/unit/auth.test.js), [owner safety tests](test/integration/owner-safety.test.js) |
| Gateway API | [Gateway specification](https://github.com/Personal-AI-Architecture/the-architecture/blob/v1.1/architecture/gateway-spec.md) | [Gateway OpenAPI](contracts/openapi/gateway-api.yaml) | [Contract checks](scripts/check-contracts.ts), [Gateway integration tests](test/integration) |
| Gateway–Agent Loop | [Internal handoff](https://github.com/Personal-AI-Architecture/the-architecture/blob/v1.1/architecture/gateway-agent-loop-contract.md), [Agent Loop specification](https://github.com/Personal-AI-Architecture/the-architecture/blob/v1.1/architecture/agent-loop-spec.md) | [Handoff OpenAPI](contracts/openapi/gateway-agent-loop.yaml), [Auth context](contracts/schemas/auth-context.json) | [Agent Loop tests](test/unit/agent-loop.test.js), [boundary checks](scripts/check-imports.ts) |
| Model API | [Models specification](https://github.com/Personal-AI-Architecture/the-architecture/blob/v1.1/architecture/models-spec.md), [adapter specification](https://github.com/Personal-AI-Architecture/the-architecture/blob/v1.1/architecture/adapter-spec.md) | [Model OpenAPI](contracts/openapi/model-api.yaml), [runtime config](contracts/schemas/configuration.json) | [Adapter tests](test/unit/adapters.test.js), [swap checks](scripts/check-lockin.ts) |

This template enforces the pinned PAA contracts, import boundaries, and lock-in checks. Adapter format is configured at startup. The selected model and provider profile are read from Memory on every message. The HTTP starter discovers tools from owner-configured sources and isolates installed MCP tools by default. See the [compatibility policy](docs/paa-compatibility.md), [PAA architecture overview](https://github.com/Personal-AI-Architecture/the-architecture/blob/v1.1/architecture/overview.md), and [decision glossary](https://github.com/Personal-AI-Architecture/the-architecture/blob/v1.1/maintainers/decision-glossary.md).

The current contract checks cover per-request model and provider selection, provider-profile routing, saved reply provenance, context limits and notices, separate model context data, and overflow before a live tool-result continuation. The HTTP starter authenticates one local owner and resolves approvals through local policy. See the compatibility policy for the starter's conformance scope.

For AI agents: start with [AGENT.md](AGENT.md) — component boundaries, contracts to preserve, and validation commands.

For building on the template: see [`prompts/README.md`](prompts/README.md) — a 5-step + loop workflow (interview → spec → build plan → execute → test → ↻ loop) you can hand to any coding agent.

For a complete worked example of that workflow — recorded interview, spec, build plan, full source, and a per-phase walkthrough — see [`chat-with-my-docs-example`](https://github.com/Personal-AI-Architecture/chat-with-my-docs-example).

## Create A New Repo From This Template (Preferred)

Use GitHub's template flow instead of `git clone` so your new project starts clean.

### GitHub UI

1. Open this repository on GitHub.
2. Click `Use this template` -> `Create a new repository`.
3. Choose owner/name/visibility, then create the repo.
4. Clone your new repo locally and start building.

### If You Accidentally Cloned The Template

Point your local `origin` at your own new repository:

```bash
git remote set-url origin https://github.com/<your-org>/<your-new-repo>.git
git remote -v
```

### Post-Template Checklist

After creating your new repository from this template:

1. Rename package metadata in `package.json` (`name`, `description`, `version`).
2. Pin runtime locally: `nvm use` (uses `.nvmrc`, Node 20).
3. Install and validate: `npm ci && npm run check:paa && npm run check:conformance && npm run acceptance:check`.
4. Configure required secrets/variables for your target provider (if using non-mock adapters).
5. Enable branch protection and required status checks on `main`.
6. Replace architecture examples/branding text in `README.md` with your project specifics.

The executable checks cover this starter's text-message journey and declared component boundaries. Pinning the full PAA contract set does not by itself certify unimplemented product-specific paths such as production authentication, approval policy, or multimodal provider handling.

## Live Gateway quickstart

### Start the live Gateway

Create a local owner token outside Memory, then start the Gateway. On Linux
and macOS, use an owner-only token file.

```bash
(umask 077 && openssl rand -hex 24 > "$HOME/.paa-typescript-owner-token")
export PAA_OWNER_TOKEN_FILE="$HOME/.paa-typescript-owner-token"
npm start
```

Set the same credential source in a second terminal. On Windows, set
`PAA_DEMO_API_KEY` in both private PowerShell sessions instead of using
`PAA_OWNER_TOKEN_FILE`.

```bash
npm run client -- model
npm run client -- send "Explain PAA."
npm run client -- list
npm run client -- show CONVERSATION_ID
npm run client -- resume CONVERSATION_ID "Can you give an example?"
```

The client displays the selected provider, endpoint and processing location
before it asks permission to send the message. In scripts, run `model` and
pass that exact selection ID with `--confirm-selection ID`. The Gateway
checks it again immediately before processing the request. Set
`PAA_GATEWAY_URL` for a remote HTTPS Gateway and
`PAA_GATEWAY_CA_FILE` when it uses a private certificate authority.

The server accepts `X-API-Key` and Bearer auth, rejects requests over 1 MiB,
and saves conversations under `RUNTIME_MEMORY_ROOT` (default
`~/.paa-typescript-template/.runtime-memory/development` for a fresh checkout). The
starter continues to use an existing checkout-local Memory directory. Auth
state lives beside the chosen Memory root by default;
set `PAA_AUTH_STATE_ROOT` to keep it elsewhere. The token is for local testing.

### Choose a provider configuration

For a single OpenAI-compatible profile named `local`, set
`RUNTIME_PROVIDER_ADAPTER=openai-compatible`, `PAA_MODEL_API_BASE_URL`,
`PAA_MODEL_ID`, `PAA_MODEL_CONTEXT_LIMIT`, and `PAA_MODEL_API_KEY` in the local
environment before starting.

For named OpenAI-compatible profiles, put their connection
settings in an untracked adapter config file and set `PAA_ADAPTER_CONFIG_FILE`
to its path. For example, an OpenRouter profile uses
`https://openrouter.ai/api/v1` and an `OPENROUTER_API_KEY` environment variable
([OpenRouter's endpoint](https://openrouter.ai/developers)). Set a verified model
ID and conservative context limit in `model_context_limits`; never put the API
key value in this file or Memory. The `api_key_env` field names the environment
variable holding the key; it is `OPENROUTER_API_KEY` in this example, while the
single-profile path above uses `PAA_MODEL_API_KEY`. `PAA_DEFAULT_PROVIDER` and
`PAA_MODEL_ID` narrow the starter selection. New Memory gets a selection
when exactly one configured pair matches, and existing owner preferences
take precedence. With several matching pairs, save the chosen model and
provider using the owner preferences route before sending a message.

```json
{"provider_profiles":{"openrouter":{"base_url":"https://openrouter.ai/api/v1","api_key_env":"OPENROUTER_API_KEY","model_context_limits":{"first-model-id":8192,"second-model-id":8192}}}}
```

The adapter config is loaded at startup. To change the model without a restart,
list every intended model under `model_context_limits` before starting; to
change provider profile without a restart, load that profile at startup too.
Check current model IDs with the provider before using them.

The authenticated `PUT /owner/preferences` route updates the owner's selection
through Memory. For example, with another configured profile and model:

```bash
curl -X PUT http://127.0.0.1:8000/owner/preferences \
  -H 'Content-Type: application/json' -H "X-API-Key: $PAA_DEMO_API_KEY" \
  -d '{"model":"your-model-id","active_provider_profile":"your-profile"}'
```

The next message reads that selection without restarting. Currently this route
stores any non-empty model and profile strings. If one is not configured, the
next message returns `503 context_limit_unknown`; no default is substituted.
Send another `PUT` with a configured selection to recover. A provider request
failure appears as a generic `provider_error` to the client; the server's
stdout audit/diagnostic output has the status for troubleshooting. A failed
provider turn can leave its user message saved without an assistant reply.

The shared validator is a separate repository. From this template's root,
clone it beside the template once, then run the live and provider checks:

```bash
git clone https://github.com/Personal-AI-Architecture/paa-conformance-validator.git ../paa-conformance-validator
node ../paa-conformance-validator/bin/paa-live-target.js --target paa.target.json
node ../paa-conformance-validator/bin/paa-provider-target.js --target paa.target.json
```

The direct `paa-live.js` check against an already-running server has 11 named
checks. `paa-live-target.js` starts this template and adds four Memory/restart
checks. `paa-provider-target.js` starts a separate server and controlled
provider and adds six selection checks, for 21 total; it does not make a real
provider call.

### Export owner Memory

Use the local owner token to fetch a JSON export.

```bash
curl --fail --silent --show-error \
  -H "X-API-Key: $PAA_DEMO_API_KEY" \
  http://127.0.0.1:8000/owner/memory/export > owner-memory.json
```

The response contains stored records in `entries` and `conversations`,
along with revision records in `history`. Use the revision's `key` as `path`
and its `id` as `version` in a JSON body sent to
`POST /owner/memory/restore`. A successful restore creates a new revision.

### Move and protect owner data

The owner Memory export includes records, conversation parts, revision history,
and a portable Auth snapshot. For a stopped instance, import the Memory export
into a new directory and point `RUNTIME_MEMORY_ROOT` at that directory when you
start the Gateway.

```bash
node scripts/import-memory.js owner-memory.json ./imported-memory
```

The importer reports and retains unsupported records and Auth data in
`unapplied-import.json`. To activate a signed grant, follow the owner review
and agent verification steps below. A separately imported credential vault
requires the owner's original passphrase.

Use authenticated `GET /owner/memory/import-gaps` to review preserved unsupported
records and saved preferences for models, tools, and skills unavailable on this
installation.

Use authenticated `POST /owner/memory/purge` with
`{"path":"notes/example","confirm":true}` to remove a record and its revisions.
The starter has no managed backups. Copies the owner already exported are
independent of the running Memory directory. Ordinary revision restore is
available until the selected record is purged.

Authenticated `GET /owner/auth/export` includes portable audit records. The
Gateway cancels active turns for an actor revoked through
`POST /owner/auth/revoke` with `{"actor_id":"local-owner","confirm":true}`.

### Enable owner skills and tool approvals

Store reusable instructions as text or an object with an `instructions` field
under a Memory key such as `skills/day-plan`. Set `enabled_skills` to the exact
keys in `PUT /owner/preferences` alongside the active model and provider. The
built-in `skill_load` tool loads an enabled skill into the current turn with
its Memory path. Add `skill_load` to `always_send_tools` if you maintain a
custom list of tools shown to the model.

Set a tool's rule with authenticated `PUT /owner/auth/tool-approvals`, using
its qualified name and a decision of `allow`, `deny`, or `prompt`. A `prompt`
rule emits an `approval-request` before execution. The owner uses
`POST /approvals/{request_id}/decision` with `{"decision":"approved"}`,
`denied`, or `cancelled`. Replaying the same decision returns the stored
outcome. Approvals expire after two minutes by default.
To recover a revoked or lost owner login, stop the Gateway, set
`PAA_DEMO_API_KEY` to a freshly generated token, run
`node scripts/reset-owner-login.js`, then start with that replacement token.
Login recovery preserves the independently protected credential vault.

### Discover and run installed tools

List source IDs in `tool_sources` and set `PAA_MCP_SOURCES_JSON` to their
deployment configuration. For an installed MCP server with a stdio entry
point, use a locally installed Docker image.

```json
[
  { "id": "files", "image": "example-files-tool:1", "scope_directory": "/absolute/path/to/tool-data" },
  { "id": "lookup", "url": "https://tools.example/mcp", "trust": "trusted" }
]
```

The Docker path uses a fresh, unprivileged container for discovery and each
call, with a read-only root, disabled networking, and resource limits. The
optional scope is mounted read-only at `/workspace`. The container receives
tool inputs over stdio. It gets no host environment or owner Memory/Auth
mounts. Omit the scope to start without host files. Set `"trust":
"owner-installed"` to label an image you installed. An external HTTP MCP
service runs under its own administrator and requires the explicit
`"trust": "trusted"` configuration. Both paths use MCP `2025-03-26`.

Authenticated `GET /owner/tools` lists each tool's configured source,
availability, trust and isolation posture. Use `PUT /owner/preferences` with
`model`, `active_provider_profile` and an optional `always_send_tools` array
to choose which tool definitions ship with every prompt. Use the
`source-id__tool-name` alias shown in the catalog. Other tools are available
through the built-in `tool_discover` search and definition loader.

### Inspect where the model runs

Authenticated `GET /owner/model-disclosure` shows the selected model and
provider, the endpoint, processing location relative to the Gateway, and the
data the model sees. The starter prints this disclosure at boot and flushes
the corresponding `X-PAA-Model-Destination`, `X-PAA-Model-Location` and
`X-PAA-Model-Disclosure` response headers before dispatching a turn. A
loopback profile is treated as a directly hosted local model by default.
If it proxies to an off-device model, set `"processing_location": "remote"`
in that provider profile.

### Move owner data

`npm run client -- export --portable` produces the shared Memory archive with
canonical conversation records, revisions, settings, purge evidence, and
portable Auth history. Import records into an empty Memory root with
`node scripts/import-memory.js source.json target-memory`. When restoring an
older archive, provide the latest export with `--latest-purge-ledger latest.json`
so later permanent deletions remain in effect. After starting the new Gateway,
`npm run client -- transfer-status` reports unavailable settings.

The owner can stage portable Auth history through
`POST /owner/auth/portable/import` with `{"confirm":true,"archive":{...}}`.
`GET /owner/auth/portable` exports Auth history. Staged records are inactive.
The signed-grant flow verifies a grant for one immutable Memory revision.
For an exact, unconditional read policy imported from another template,
independently verify the recipient's identity and their new Ed25519 public
key. Review the archived identity, policy, and original Memory revision.
Send those records as `identity`, `policy`, `public_key`, and `source_revision`
to `POST /owner/auth/grants/prepare-reviewed`, with `confirm: true` and
`confirm_identity_and_scope` set to the verified identity ID. The recipient
signs the fresh challenge, then the owner submits its `challenge_id` and
`signature` to `POST /owner/auth/grants/activate` with `confirm: true`.
The reviewed grant covers only the original logical Memory path and read
action. Broader and conditional records remain staged.

### Update or remove a local installation

Keep Memory and Auth in separate directories outside the checkout. Install
a new checkout alongside the working checkout and install its locked
dependencies. Stop the working Gateway before starting the new checkout
with the same owner state and credentials. If startup fails, stop the new
process and restart the previous checkout against the same state. Apply or
remove product defaults with the existing manifest command so conflicts
with owner edits stay visible. To remove the runtime, stop the Gateway
and remove its checkout. Owner data and credentials remain in their
configured directories.

### Recover interrupted Memory operations

Processes sharing a Memory root coordinate reads, writes, exports and purges.
An edit whose revision changed during approval returns a conflict, and a
purge invalidates pending changes prepared before it. If an unexpected
process exit leaves a lock, stop the processes using that root and run
`node scripts/recover-memory.js <memory-root> --confirm-stopped` to finish
journaled changes before restarting.

### Use protected credentials and network connections

The Gateway binds to loopback by default. A non-loopback bind requires
`PAA_TLS_CERT_FILE` and `PAA_TLS_KEY_FILE`. Use HTTPS for remote provider
and MCP endpoints. Local loopback providers and tool servers can use HTTP.

To store a protected provider credential, supply the passphrase in
`PAA_VAULT_PASSPHRASE` and the secret in `PAA_VAULT_SECRET` for the set
command. Use the provider profile ID as the service and the exact completion
URL as the destination.

```bash
node scripts/credential-vault.js set provider-example example https://provider.example/v1/chat/completions model.chat
```

Set `credential_id` to `provider-example` in the `example` provider profile
and supply the vault passphrase to the Gateway at launch. For an MCP source
use its configured source ID, its exact endpoint URL, and purpose `tool.mcp`.
`node scripts/credential-vault.js export` returns encrypted data.
`node scripts/credential-vault.js import <file>` imports it into a fresh Auth
directory after the owner unlocks it. To import a compatible Go, Java,
Python, or Rust envelope, supply its separate source key using
`PAA_SOURCE_VAULT_KEY_FILE` or a private process environment
`PAA_SOURCE_VAULT_KEY`. Supply a locally chosen TypeScript vault passphrase
and a JSON object mapping every credential reference to its configured
TypeScript service ID, then run:

```bash
node scripts/credential-vault.js import-portable peer-vault.json service-map.json --confirm
```

Set `PAA_VAULT_ISSUER_DESTINATIONS` to a JSON array of exact completion URLs
when an issuer restricts a credential to specific destinations. To change a
credential's bound endpoint, stop the Gateway and run `node
scripts/credential-vault.js rebind <id> <destination> --confirm` with the vault
passphrase. Then update the provider profile and restart the Gateway. An
issuer-excluded endpoint requires a different credential.

### Move Memory through the Python template

Use the TypeScript transfer adapter with the Python template's documented
Memory root.

```bash
node scripts/transfer-python-memory.js export owner-memory.json ./python-memory
```

Start Python with `RUNTIME_MEMORY_ROOT` set to that directory and a provider
that supports the imported model preferences. The adapter projects supported
conversations and preferences. It lists skipped conversations and keeps the
original records, revision history, Auth state and encrypted credentials in
`continuity.json`. Python does not apply the contents of that file.

After the owner downloads the Python Memory export, import it along with the
continuity file into a fresh TypeScript Memory root.

```bash
node scripts/transfer-python-memory.js import python-export.json ./returned-memory ./python-memory/continuity.json
```

The import reports unsupported records. It retains the originals and adds a
revision for each imported change from Python.

### Share a Memory revision with an external agent

The owner may grant read access to one exact revision of one Memory record.
The grant binds the agent's Ed25519 public key and the original record revision.
It carries no login token. The agent keeps its own private key.

| Step | Request |
| --- | --- |
| Issue on the source | Owner sends `POST /owner/auth/grants/issue` with `path`, `identity`, and `confirm: true`. The identity has `id`, `display_name`, `type: "external_agent"`, and `public_key` encoded as base64url DER SPKI. |
| Verify after import | Owner sends `POST /owner/auth/grants/prepare` with the signed `envelope`, the source `issuer_fingerprint` obtained through an independently trusted channel, and `confirm: true`. The envelope and fingerprint are available in the source Auth export. The response contains an activation challenge for a verified grant. |
| Activate | The agent signs the challenge. The owner submits the `challenge_id` and `signature` to `POST /owner/auth/grants/activate` with `confirm: true`. |
| Read | The agent sends the activated `grant_id` and exact `path` to `POST /shared/memory/challenge`, signs the new challenge, and sends the `challenge_id`, `path`, and `signature` to `POST /shared/memory/read`. |
| Remove | The owner sends `POST /owner/auth/grants/remove-identity` with the `grant_id` and `confirm: true`. This removes all grants for that public key in the local instance. |

To sign either kind of challenge, save the challenge response to a JSON file.
Run the helper from the agent's machine, with the agent's private key file.

```bash
node scripts/sign-grant-challenge.js challenge.json agent-private-key.pem
```

Challenges bind the instance, grant, operation and revision. Each challenge can
be used once. Unsupported grants are kept with a reason and confer no access.

### Update, roll back, or remove a checkout

Keep the previous checkout available while trying an update. Stop Gateway and
start the candidate from a separate checkout using the same
`RUNTIME_MEMORY_ROOT` and `PAA_AUTH_STATE_ROOT`. If the candidate fails to
start or resume an existing conversation, stop it and restart the previous
checkout with those same paths.

Fresh checkouts keep owner data outside the software directory. To retire an
older checkout that still holds its Memory or Auth state, move those directories
to owner-controlled storage while Gateway is stopped. Set the two root variables
to the moved paths and verify sign-in and conversation access before removing
the old checkout.

The retained Memory records are JSON under `records/` and revision history
is JSON Lines in `history/changes.jsonl`. The owner Auth root keeps its rules
in `auth/state.json`, its portable audit stream in `auth/audit.jsonl`, and its
protected vault in `auth/vault.json`. The vault's version 1 JSON envelope stores base64 `salt`,
`nonce`, `tag` and `ciphertext` fields. A reader can derive the 32-byte key
from the owner's passphrase and salt using scrypt with N=16384, r=8 and p=1,
then authenticate and decrypt with AES-256-GCM and UTF-8 associated data
`PAA credential vault v1`. The plaintext is a JSON array of credentials and
their service, destination and purpose bindings. Use the documented vault
export and import commands to restore an encrypted vault into a new checkout.

### Install, update, or remove product content

A product can ship a JSON manifest of starter Memory records. Set an optional
entry point to tell the Agent Loop where the model should read its instructions
using Memory tools. An owner can select a different record with
`PAA_MEMORY_ENTRY_POINT`. Configure product tools through tool sources and
connect a branded client through the Gateway API.

```json
{
  "schema_version": 1,
  "product_id": "writing-workspace",
  "entry_point": "instructions/writing.md",
  "records": {
    "instructions/writing.md": "Help the owner draft and revise their writing.",
    "starter/interview.md": "Ask about the audience and the intended outcome."
  }
}
```

With the Gateway stopped, apply the manifest to the same `RUNTIME_MEMORY_ROOT`
used by the starter. To ship an initial model choice, include the `preferences`
record with `model` and `active_provider_profile` before first start.

```bash
node scripts/product-defaults.js apply path/to/product.json
```

Applying an updated manifest changes only records that still match the
installed product revision. The command reports owner overrides it kept and
records them in Memory at `product-defaults`. Owner edits and deletions remain
in effect. Keep the previous manifest with its software checkout and reapply
it to roll back product defaults. The product command is an offline action
taken by the owner. Startup reads the configured entry point without applying
an update.

If an install or removal is interrupted, follow the offline Memory recovery
procedure for a leftover lock. Apply the manifest again or remove the product
defaults before restarting Gateway. Recovery tracks the revisions created by
the product so owner edits made before retry stay intact.

To return to the generic template, stop Gateway and run
`node scripts/product-defaults.js remove`. This removes unchanged installed
records from current Memory and keeps owner-created and owner-edited records
and revision history. Remove the product's tool source and configuration
settings and disconnect its branded client. Start the same template against
the same Memory root to resume conversations.

## Verify a release download

Download `template-source.tar.gz` and `SHA256SUMS` from the same release and
keep them in the same directory. Check the archive before extracting it.

```bash
shasum -a 256 -c SHA256SUMS
```

On Windows, run `Get-FileHash .\template-source.tar.gz -Algorithm SHA256` in
PowerShell and compare the hash with the one in `SHA256SUMS`.

For maintainers, create and push the release tag and create a draft release for
it. Run the **Attach template archive and checksum** workflow with that tag,
then publish the draft once both files are attached.

The checksum verifies download integrity. Independent publisher identity
verification is deferred for this template.

## Offline mock demos and repository checks

These numbered steps use in-process mock adapters. Use the live quickstart
above to test the HTTP server and a real provider.

### 1) Install dependencies from a clean checkout

```bash
git clone <your-fork-or-template-url>
cd ts-architecture-template
npm ci
npm run check
```

Expected: `npm run check` passes `check:toolchain` and `check:deps`.

### 2) Run in local/mock mode with localhost-only defaults

```bash
npm run acceptance:check -- --boot-only
```

What this verifies:

- runtime boot order is correct
- bind address defaults to `127.0.0.1` (localhost only)
- provider `mock`/`local` runs in offline mode

### 3) Send a canonical client message (`content` + `metadata`), observe SSE stream, and verify conversation persistence

Run the end-to-end local demo:

```bash
npm run demo:onboarding
```

Script source: `scripts/demo-onboarding.js`

Canonical client request shape used above:

```json
{
  "content": [{"type": "text", "text": "Summarize this architecture template."}],
  "metadata": {
    "channel": "readme-demo",
    "correlation_id": "corr-readme-demo-001"
  }
}
```

What to look for:

- stream response includes `Content-Type: text/event-stream`
- stream emits `text-delta` then `done`
- `done` payload contains `finish_reason` and `message_id`
- `X-Conversation-ID` header is returned
- `GET /conversations/:id` returns persisted user + assistant history

### 4) Run conformance and lock-in checks

```bash
npm run check:conformance
npm run acceptance:check
```

These commands cover the pinned PAA contract mirror, boundary imports, lock-in gates, conformance tests, and acceptance checks. The canonical create route is `POST /conversations/messages`; the legacy `POST /chat` alias is documented as [EXT-001](docs/paa-compatibility.md).

Clone the architecture repository beside the template to compare against its
current contract source, then run the shared validator from the template root:

```bash
git clone https://github.com/Personal-AI-Architecture/the-architecture.git ../the-architecture
node ../paa-conformance-validator/bin/paa-validate.js \
  --target paa.target.json \
  --source-checkout ../the-architecture
```

### 5) Perform one config-only provider swap

This proves provider selection is runtime-config driven and does not require editing the Agent Loop.

```bash
npm run demo:provider-swap
```

Script source: `scripts/demo-provider-swap.js`

Expected output:

- `local -> mock`
- `openai-compatible -> openai-compatible`

## Architecture Boundary Map

```text
Client
  -> Gateway API (`/conversations/messages`, `/conversations`, `/conversations/{id}`, `/conversations/{id}/messages`)
     -> Gateway component (`src/gateway/*`)
        -> Internal contract: POST /agent-loop/chat
           -> Agent Loop component (`src/agent-loop/*`)
              -> Adapters (`src/adapters/*`) -> Model API (`/completions`)
              -> Tools (validated by source + permissions)
                 -> Memory component (`src/memory/*`)

Auth boundary (`src/auth/*`) sits on request path and injects actor headers.
Shared contracts/types live in `src/types/*`.
```

## Anti-Drift: What Not To Change

- Do not change public Gateway request shape from `{ content, metadata? }` to `{ messages, metadata }`.
- Do not remove `finish_reason` or `message_id` from `done` payloads.
- Do not remove `X-Conversation-ID` from streaming responses.
- Do not add runtime provider/model/tool override keys to Agent Loop request metadata.
- Do not move provider-specific tokens (for example `/chat/completions`, `api_key`) outside `src/adapters/`.
- Do not introduce cross-component imports that violate `scripts/check-imports.ts`.
- Do not weaken or bypass contract/conformance/lock-in checks.

If any example in docs, tests, or code appears inconsistent, contracts and conformance checks win.

## Source Of Truth Order

Use artifacts in this order when implementing or reviewing changes:

1. `paa.lock.json` and `vendor/paa-contracts/`
2. `contracts/openapi/gateway-api.yaml`
3. `contracts/openapi/gateway-agent-loop.yaml`
4. `contracts/openapi/model-api.yaml`
5. `contracts/schemas/message.json`
6. `scripts/check-paa-pin.ts`
7. `scripts/check-contracts.ts`
8. `scripts/check-imports.ts`
9. `scripts/check-lockin.ts`
10. `test/conformance/*`

Rule: when examples diverge from contracts/checks, contracts and conformance checks are authoritative.

## Quick Troubleshooting (Contract Failures)

- `PAA pin check failed...`
  - Review the pinned commit, vendored hashes, and local contract mirror.
- `Gateway API path ... has drifted.`
  - Restore the canonical PAA route in `contracts/openapi/gateway-api.yaml` and update the runtime/test together.
- `Model API must not promote provider-native /chat/completions...`
  - Keep provider-native transport details inside `src/adapters/`; the PAA contract is `/completions`.
- `Forbidden component coupling...`
  - Fix imports to stay within the owning component or `src/types`.
- `Provider-specific token ... must stay within src/adapters/`
  - Move provider-specific constants/parsing back into adapter files.

After a fix, re-run:

```bash
npm run check:conformance
npm run acceptance:check
```
