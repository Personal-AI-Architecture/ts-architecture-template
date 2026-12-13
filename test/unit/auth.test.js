const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = fs.promises;
const os = require("node:os");
const path = require("node:path");
const { after, test } = require("node:test");
const ts = require("typescript");

const previousTsLoader = require.extensions[".ts"];
require.extensions[".ts"] = function compileTypeScript(module, filename) {
  const source = fs.readFileSync(filename, "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true
    },
    fileName: filename
  });
  module._compile(compiled.outputText, filename);
};

after(() => {
  if (previousTsLoader) {
    require.extensions[".ts"] = previousTsLoader;
    return;
  }
  delete require.extensions[".ts"];
});

const { createAuthProvider, resetOwnerLogin } = require("../../src/auth/provider.ts");
const { openCredentialVault, setVaultCredential, exportProtectedVault,
  importProtectedVault, verifyEnvironmentBindings } = require("../../src/auth/vault.ts");
const { createAuthMiddleware, AuthMiddlewareError } = require("../../src/auth/middleware.ts");
const { createAuthTools } = require("../../src/auth/tools.ts");
const { createToolApprovals } = require("../../src/auth/approvals.ts");

async function withTempRoot(run) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "auth-tools-test-"));
  try {
    await run(root);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
}

test("owner-only starter authentication requires the owner's credential and excludes other persisted identities", async () => {
  await withTempRoot(async (stateRoot) => {
    const config = {
      state_root: stateRoot,
      seed_actors: [
        { actor_id: "local-owner", token: "owner-test-token", permissions: ["*"] },
        { actor_id: "other-human", token: "other-test-token", permissions: ["*"] }
      ]
    };
    await createAuthProvider(config);
    const ownerOnly = await createAuthProvider({ ...config, owner_actor_id: "local-owner" });
    const identityHeader = { "X-Actor-ID": "local-owner" };
    assert.equal(await ownerOnly.authenticate({ headers: identityHeader }), null);
    assert.equal(await ownerOnly.authenticate({ headers: { ...identityHeader, authorization: "Bearer other-test-token" } }), null);
    assert.equal(await ownerOnly.findActor("other-human"), null);
    const owner = await ownerOnly.authenticate({ headers: { authorization: "Bearer owner-test-token" } });
    assert.equal(owner?.actor_id, "local-owner");
    assert.equal((await ownerOnly.exportState()).actors.length, 2);
  });
});

test("auth middleware rejects unauthenticated protected requests", async () => {
  await withTempRoot(async (stateRoot) => {
    const provider = await createAuthProvider({
      state_root: stateRoot,
      seed_actors: [
        {
          actor_id: "actor-1",
          token: "token-1",
          permissions: ["memory:read"]
        }
      ]
    });

    const middleware = createAuthMiddleware({ provider, default_protected: true });

    await assert.rejects(
      () =>
        middleware(
          {
            method: "POST",
            path: "/agent-loop/chat",
            headers: {}
          },
          {
            resource: "memory",
            action: "read"
          }
        ),
      (error) => {
        assert.ok(error instanceof AuthMiddlewareError);
        assert.equal(error.status_code, 401);
        return true;
      }
    );
  });
});

test("auth middleware authorizes request and attaches actor headers", async () => {
  await withTempRoot(async (stateRoot) => {
    const provider = await createAuthProvider({
      state_root: stateRoot,
      seed_actors: [
        {
          actor_id: "actor-2",
          token: "token-2",
          permissions: ["memory:read", "memory:write"]
        }
      ]
    });

    const middleware = createAuthMiddleware({ provider, default_protected: true });

    const request = {
      method: "POST",
      path: "/agent-loop/chat",
      headers: {
        authorization: "Bearer token-2"
      }
    };

    const result = await middleware(request, {
      resource: "memory",
      action: "read"
    });

    assert.equal(result.authenticated, true);
    assert.equal(result.actor?.actor_id, "actor-2");
    assert.equal(result.request.headers["X-Actor-ID"], "actor-2");
    assert.equal(result.request.headers["X-Actor-Permissions"], "memory:read,memory:write");
    assert.equal(result.authorization?.allowed, true);
    const context = result.request.auth_context;
    assert.equal(context.actor.id, "actor-2");
    assert.equal(context.authenticated_at, result.actor.authenticated_at);
    assert.ok(context.authentication_id);
    assert.ok(context.correlation_id);
    assert.equal(provider.verifyContext(context), true);
    assert.equal(provider.verifyContext(JSON.parse(JSON.stringify(context))), false);
  });
});

test("auth tools expose whoami/check/export without secrets", async () => {
  await withTempRoot(async (stateRoot) => {
    const provider = await createAuthProvider({
      state_root: stateRoot,
      seed_actors: [
        {
          actor_id: "actor-3",
          token: "super-secret-token",
          permissions: ["memory:read"],
          metadata: {
            team: "platform",
            api_token: "never-export"
          }
        }
      ],
      policies: [
        {
          resource: "memory",
          action: "read",
          required_permissions: ["memory:read"]
        }
      ]
    });

    const statePath = path.join(stateRoot, "auth", "state.json");
    assert.equal(fs.existsSync(statePath), true);

    const tools = createAuthTools(provider);

    const whoami = await tools.auth_whoami({
      request: {
        headers: {
          authorization: "Bearer super-secret-token"
        }
      }
    });
    assert.equal(whoami.authenticated, true);
    assert.equal(whoami.actor?.actor_id, "actor-3");

    const allowed = await tools.auth_check({
      request: {
        headers: {
          authorization: "Bearer super-secret-token"
        }
      },
      resource: "memory",
      action: "read"
    });
    assert.equal(allowed.allowed, true);

    const denied = await tools.auth_check({
      actor_id: "actor-3",
      resource: "memory",
      action: "delete"
    });
    assert.equal(denied.allowed, false);

    const exported = await tools.auth_export();
    assert.equal(exported.actors.length, 1);
    assert.equal(exported.actors[0].actor_id, "actor-3");
    assert.equal(exported.actors[0].metadata.team, "platform");
    assert.equal(exported.actors[0].metadata.api_token, undefined);
    assert.equal(exported.actors[0].token, undefined);
    assert.equal(exported.actors[0].token_digest, undefined);

    const persistedRaw = JSON.parse(await fsp.readFile(statePath, "utf8"));
    assert.ok(typeof persistedRaw.actors[0].token_digest === "string");
  });
});

test("revocation cancels issued contexts and login recovery leaves the vault locked", async () => {
  await withTempRoot(async (stateRoot) => {
    const owner = "local-owner";
    const settings = { state_root: stateRoot, owner_actor_id: owner, auth_mode: "enforced",
      seed_actors: [{ actor_id: owner, token: "test-owner", permissions: ["*"] }] };
    const authenticate = (provider, token) => provider.authenticate({ headers: { authorization: `Bearer ${token}` } });
    const provider = await createAuthProvider(settings);
    const actor = await authenticate(provider, "test-owner");
    const first = provider.issueContext(actor, "test-turn");
    const signal = provider.contextSignal(first);
    const binding = { service: "fixture", purpose: "model.chat", destination: "https://provider.invalid/v1/chat/completions" };
    const passphrase = "fixture vault phrase unrelated to the owner token";
    await setVaultCredential(stateRoot, { id: "fixture", secret: "credential-fixture", ...binding }, passphrase);
    const original = await exportProtectedVault(stateRoot);

    assert.equal(await provider.revoke(owner, actor), true);
    assert.equal(signal.aborted, true);
    assert.equal(provider.verifyContext(first), false);
    const revoked = await createAuthProvider(settings);
    assert.equal(await authenticate(revoked, "test-owner"), null);

    const replacement = "a-distinct-long-replacement-owner-token-for-test";
    await resetOwnerLogin(stateRoot, owner, replacement);
    const recovered = await createAuthProvider(settings);
    assert.equal(await authenticate(recovered, "test-owner"), null);
    assert.ok(await authenticate(recovered, replacement));
    assert.deepEqual(await exportProtectedVault(stateRoot), original);
    await assert.rejects(openCredentialVault(stateRoot, replacement), /could not be unlocked/);

    const destination = path.join(stateRoot, "imported");
    await importProtectedVault(destination, original, passphrase);
    const imported = await openCredentialVault(destination, passphrase);
    assert.equal(imported.resolve("fixture", binding), "credential-fixture");
    for (const mismatch of [
      { service: "different" }, { purpose: "tool.mcp" }, { destination: "https://different.invalid/" }
    ]) {
      assert.throws(() => imported.resolve("fixture", { ...binding, ...mismatch }), /unavailable/);
    }
    await assert.rejects(importProtectedVault(destination, original, passphrase), { code: "EEXIST" });
    assert.doesNotMatch(JSON.stringify(original), /credential-fixture/);
    await verifyEnvironmentBindings(stateRoot, [{ variable: "FIXTURE_API_KEY", binding }]);
    await assert.rejects(verifyEnvironmentBindings(stateRoot, [{
      variable: "FIXTURE_API_KEY", binding: { ...binding, destination: "https://different.invalid/" }
    }]), /approved binding/);
  });
});

test("login replacement invalidates a previously issued context even when the owner ID is unchanged", async () => {
  await withTempRoot(async stateRoot => {
    const token = "first-owner-token";
    const replacement = "another-owner-token-of-sufficient-length";
    const ownerId = "local-owner";
    const provider = await createAuthProvider({ state_root: stateRoot, owner_actor_id: ownerId,
      seed_actors: [{ actor_id: ownerId, token, permissions: ["*"] }] });
    const login = value => provider.authenticate({ headers: { authorization: `Bearer ${value}` } });
    const actor = await login(token);
    const context = provider.issueContext(actor, "previous-credential");
    const previous = provider.contextSignal(context);
    const action = { resource: "approval", action: "decide" };
    assert.equal(await provider.authorizeContext(context, action), true);
    await resetOwnerLogin(stateRoot, ownerId, replacement);
    assert.equal(await provider.authorizeContext(context, action), false);
    assert.equal(previous.aborted, true);
    assert.equal(await login(token), null);
    const recovered = provider.issueContext(await login(replacement), "replacement-credential");
    assert.equal(await provider.authorizeContext(recovered, action), true);
    assert.equal(provider.contextSignal(recovered).aborted, false);
  });
});

test("Auth rejects invented, expired and revoked identities and limits approval authority", async () => {
  await withTempRoot(async stateRoot => {
    const config = {
      state_root: stateRoot,
      seed_actors: [
        { actor_id: "human-owner", token: "proof-owner", permissions: ["*"] },
        { actor_id: "scheduler", token: "proof-service", permissions: ["conversation:write"] }
      ]
    };
    const provider = await createAuthProvider(config);
    const read = async token => provider.authenticate({ headers: { authorization: "Bearer " + token } });
    const owner = await read("proof-owner");
    const service = await read("proof-service");
    const ownerContext = provider.issueContext(owner, "owner-trace");
    const serviceContext = provider.issueContext(service, "service-trace");
    const ownerSignal = provider.contextSignal(ownerContext);
    const serviceSignal = provider.contextSignal(serviceContext);
    assert.equal((await provider.authorize({ ...owner }, { resource: "approval", action: "decide" })).allowed, false);
    assert.equal(await provider.authorizeContext({ ...ownerContext }, { resource: "approval", action: "decide" }), false);
    const invalid = await createAuthTools(provider).auth_check({ actor_id: "human-owner",
      request: { headers: { authorization: "Bearer wrong" } }, resource: "approval", action: "decide" });
    assert.equal(invalid.allowed, false);
    assert.equal(invalid.actor, null);

    const broker = createToolApprovals({ state_root: stateRoot,
      authorize: context => provider.authorizeContext(context, { resource: "approval", action: "decide" }) });
    const notifications = [];
    const wait = broker.request({ tool_call_id: "tool-call", tool_name: "fixture_lookup",
      context: serviceContext, signal: serviceSignal, emit: event => notifications.push(event) });
    const id = notifications[0].data.request_id;
    await assert.rejects(broker.decide(id, { decision: "approved" }, serviceContext), { status_code: 403 });
    assert.equal(await provider.revoke("scheduler", owner), true);
    assert.equal(serviceSignal.aborted, true);
    assert.equal(ownerSignal.aborted, false);
    assert.equal(await wait, false);
    assert.equal(notifications.at(-1).data.decision, "cancelled");
    assert.equal(await read("proof-service"), null);
    await assert.rejects(broker.decide(id, { decision: "approved" }, ownerContext), { status_code: 409 });

    const expiring = await createAuthProvider({ ...config, context_ttl_ms: 30 });
    const expiringOwner = await expiring.authenticate({ headers: { authorization: "Bearer proof-owner" } });
    const expiringContext = expiring.issueContext(expiringOwner, "expiry-trace");
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(expiring.contextSignal(expiringContext).aborted, true);
    assert.equal(expiring.verifyContext(expiringContext), false);
    assert.equal(await expiring.authorizeContext(expiringContext, { resource: "approval", action: "decide" }), false);
  });
});
