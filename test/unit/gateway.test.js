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

const { createMemoryTools } = require("../../src/memory/tools.ts");
const { createGatewayConversationStore } = require("../../src/gateway/conversation-store.ts");
const { createGatewayRoutes } = require("../../src/gateway/routes.ts");
const { createGatewayServer } = require("../../src/gateway/server.ts");
const { createAgentLoopChatHandler } = require("../../src/agent-loop/index.ts");
const { createToolExecutor } = require("../../src/agent-loop/tool-executor.ts");

async function withTempMemoryRoot(run) {
  const memoryRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "gateway-test-"));
  try {
    await run(memoryRoot);
  } finally {
    await fsp.rm(memoryRoot, { recursive: true, force: true });
  }
}

function createAgentLoopHandler(streamFactory) {
  const calls = [];
  return {
    calls,
    handler: {
      async *handle(request) {
        calls.push(request);
        const events = streamFactory(calls.length - 1, request);
        for (const event of events) {
          yield event;
        }
      }
    }
  };
}

async function collectEvents(stream) {
  const events = [];
  for await (const event of stream) {
    events.push(event);
  }
  return events;
}

test("gateway forwards canonical model errors without saving a reply", async () => {
  await withTempMemoryRoot(async (memoryRoot) => {
    const memory = await createMemoryTools({ memory_root: memoryRoot });
    const store = createGatewayConversationStore({ memory });
    const agentLoop = createAgentLoopHandler(() => [{ event: "error", data: { code: "capability_unsupported", capability: "image_input", message: "Selected model does not support image_input." } }]);
    const routes = createGatewayRoutes({ conversation_store: store, agent_loop_handler: agentLoop.handler });
    const response = await routes.handle({ method: "POST", path: "/conversations/messages", headers: { "X-Actor-ID": "owner", "X-Actor-Permissions": "memory:read,memory:write" }, body: { content: [{ type: "text", text: "hello" }] } });
    const events = await collectEvents(response.stream);
    assert.deepEqual(events.map((event) => event.event), ["error"]);
    assert.equal(events[0].data.code, "capability_unsupported");
    assert.equal(events[0].data.capability, "image_input");
    assert.equal(agentLoop.calls.length, 1);
    const detail = await routes.handle({ method: "GET", path: `/conversations/${response.headers["X-Conversation-ID"]}` });
    assert.equal(detail.body.messages.length, 1);
  });
});

test("gateway saves the same structured tool results sent on Model API continuation", async () => {
  await withTempMemoryRoot(async memoryRoot => {
    const tools = ["lookup_ok", "lookup_failed"].map(name => ({ name, source: "fixture", description: name, parameters: {} }));
    let continuation;
    const handler = createAgentLoopChatHandler({
      tools,
      tool_executor: createToolExecutor({
        tools, handlers: {
          lookup_ok: () => "false",
          lookup_failed: () => { throw new Error("Fixture tool failed."); }
        }
      }),
      model_adapter: {
        name: "recording",
        async *stream(request) {
          if (request.messages.at(-1).role === "tool") {
            continuation = request.messages.filter(message => message.role === "tool").map(message => message.content[0]);
            yield { type: "text-delta", delta: { content: "Both results received." } };
          } else {
            for (const { name, source } of tools) {
              yield { type: "tool-call", delta: { id: name, name, source_id: source, arguments: {} } };
            }
          }
          yield { type: "done" };
        }
      }
    });
    const store = createGatewayConversationStore({ memory: await createMemoryTools({ memory_root: memoryRoot }) });
    const gateway = createGatewayRoutes({ conversation_store: store, agent_loop_handler: handler });
    const response = await gateway.handle({
      method: "POST", path: "/conversations/messages",
      headers: { "X-Actor-ID": "owner", "X-Actor-Permissions": "*" }, body: { content: [{ type: "text", text: "Look both up." }] }
    });
    const events = await collectEvents(response.stream);
    assert.equal(events.at(-1).event, "done");
    const results = events.filter(event => event.event === "tool-result");
    assert.equal(results[0].data.output, "false");
    assert.equal(results[1].data.error, "execution_failed");
    assert.ok(results.every(event => !("tool_result_value" in event) && !("tool_result_value" in event.data)));
    assert.deepEqual(continuation.map(part => part.result), ["false", { error: "execution_failed" }]);
    const saved = await store.getConversationDetail(response.headers["X-Conversation-ID"]);
    assert.deepEqual(saved.messages.filter(message => message.role === "tool").map(message => message.content[0]), continuation);
  });
});

test("gateway rejects public requests that include internal messages arrays", async () => {
  await withTempMemoryRoot(async (memoryRoot) => {
    const memory = await createMemoryTools({ memory_root: memoryRoot });
    const store = createGatewayConversationStore({ memory });
    const agentLoop = createAgentLoopHandler(() => [{ event: "done" }]);
    const routes = createGatewayRoutes({
      conversation_store: store,
      agent_loop_handler: agentLoop.handler
    });

    const response = await routes.handle({
      method: "POST",
      path: "/conversations/messages",
      headers: {
        "X-Actor-ID": "actor-1",
        "X-Actor-Permissions": "memory:read,memory:write"
      },
      body: {
        content: [{ type: "text", text: "hello" }],
        metadata: {},
        messages: [{ role: "user", content: [{ type: "text", text: "bad" }] }]
      }
    });

    assert.equal(response.status, 400);
    assert.equal(response.body.code, "invalid_request");
    assert.match(response.body.message, /must not include a messages array/i);
    assert.equal(agentLoop.calls.length, 0);
  });
});

test("gateway accepts inert part extensions and rejects unknown core fields", async () => {
  await withTempMemoryRoot(async (memoryRoot) => {
    const memory = await createMemoryTools({ memory_root: memoryRoot });
    const store = createGatewayConversationStore({ memory });
    const agentLoop = createAgentLoopHandler(() => [{ event: "done" }]);
    const routes = createGatewayRoutes({ conversation_store: store, agent_loop_handler: agentLoop.handler });
    const base = { method: "POST", path: "/conversations/messages", headers: { "X-Actor-ID": "actor-1", "X-Actor-Permissions": "memory:read,memory:write" } };
    const valid = await routes.handle({ ...base, body: { content: [{ type: "text", text: "hello", extensions: { future_key: "ignored" } }] } });
    assert.equal(valid.status, 200);
    await collectEvents(valid.stream);
    assert.equal(agentLoop.calls.length, 1);
    const invalid = await routes.handle({ ...base, body: { content: [{ type: "text", text: "hello", future_key: "not an extension" }] } });
    assert.equal(invalid.status, 400);
    assert.equal(agentLoop.calls.length, 1);
  });
});

test("gateway streams responses with conversation header and completion payload", async () => {
  await withTempMemoryRoot(async (memoryRoot) => {
    const memory = await createMemoryTools({ memory_root: memoryRoot });
    const store = createGatewayConversationStore({ memory });
    const agentLoop = createAgentLoopHandler(() => [
      { event: "text-delta", data: { text: "Hello there." } },
      { event: "done", data: { provider: "mock" } }
    ]);

    const routes = createGatewayRoutes({
      conversation_store: store,
      agent_loop_handler: agentLoop.handler
    });

    const response = await routes.handle({
      method: "POST",
      path: "/conversations/messages",
      headers: {
        "X-Actor-ID": "actor-1",
        "X-Actor-Permissions": "memory:read,memory:write"
      },
      body: {
        content: [{ type: "text", text: "Hi" }],
        metadata: {
          topic: "contracts"
        }
      }
    });

    assert.equal(response.status, 200);
    assert.equal(response.headers["Content-Type"], "text/event-stream");
    assert.ok(typeof response.headers["X-Conversation-ID"] === "string");

    const conversationId = response.headers["X-Conversation-ID"];
    const events = await collectEvents(response.stream);
    const doneEvent = events[events.length - 1];

    assert.equal(doneEvent.event, "done");
    assert.equal(doneEvent.data.finish_reason, "stop");
    assert.ok(typeof doneEvent.data.message_id === "string");
    assert.equal(doneEvent.data.provider, "mock");

    assert.equal(agentLoop.calls.length, 1);
    assert.equal(agentLoop.calls[0].method, "POST");
    assert.equal(agentLoop.calls[0].path, "/agent-loop/chat");
    assert.equal(agentLoop.calls[0].headers["X-Actor-ID"], "actor-1");
    assert.equal(agentLoop.calls[0].headers["X-Actor-Permissions"], "memory:read,memory:write");
    assert.equal(agentLoop.calls[0].body.metadata.conversation_id, conversationId);
    assert.ok(typeof agentLoop.calls[0].body.metadata.correlation_id === "string");
    assert.equal(agentLoop.calls[0].body.metadata.client_context.topic, "contracts");

    const listResponse = await routes.handle({
      method: "GET",
      path: "/conversations"
    });
    assert.equal(listResponse.status, 200);
    assert.equal(listResponse.body.conversations.length, 1);
    assert.equal(listResponse.body.conversations[0].id, conversationId);
    assert.equal(listResponse.body.total, 1);

    const detailResponse = await routes.handle({
      method: "GET",
      path: `/conversations/${conversationId}`
    });
    assert.equal(detailResponse.status, 200);
    assert.equal(detailResponse.body.id, conversationId);
    assert.equal(detailResponse.body.messages.length, 2);
    assert.equal(detailResponse.body.messages[0].role, "user");
    assert.deepEqual(detailResponse.body.messages[0].content, [{ type: "text", text: "Hi" }]);
    assert.ok(typeof detailResponse.body.messages[0].id === "string");
    assert.equal(detailResponse.body.messages[1].role, "assistant");
    assert.deepEqual(detailResponse.body.messages[1].content, [{ type: "text", text: "Hello there." }]);
    assert.ok(typeof detailResponse.body.messages[1].id === "string");
  });
});

test("gateway supports appending to existing conversations using canonical route", async () => {
  await withTempMemoryRoot(async (memoryRoot) => {
    const memory = await createMemoryTools({ memory_root: memoryRoot });
    const store = createGatewayConversationStore({ memory });
    const agentLoop = createAgentLoopHandler((index) => {
      if (index === 0) {
        return [
          { event: "text-delta", data: { text: "First reply." } },
          { event: "done" }
        ];
      }
      return [
        { event: "text-delta", data: { text: "Second reply." } },
        { event: "done" }
      ];
    });
    const routes = createGatewayRoutes({
      conversation_store: store,
      agent_loop_handler: agentLoop.handler
    });

    const createResponse = await routes.handle({
      method: "POST",
      path: "/conversations/messages",
      headers: {
        "X-Actor-ID": "actor-2",
        "X-Actor-Permissions": "memory:read,memory:write"
      },
      body: {
        content: [{ type: "text", text: "First message" }],
        metadata: {}
      }
    });
    const firstEvents = await collectEvents(createResponse.stream);
    assert.equal(firstEvents[firstEvents.length - 1].event, "done");
    const conversationId = createResponse.headers["X-Conversation-ID"];

    const appendResponse = await routes.handle({
      method: "POST",
      path: `/conversations/${conversationId}/messages`,
      headers: {
        "X-Actor-ID": "actor-2",
        "X-Actor-Permissions": "memory:read,memory:write"
      },
      body: {
        content: [{ type: "text", text: "Second message" }],
        metadata: {}
      }
    });

    assert.equal(appendResponse.status, 200);
    assert.equal(appendResponse.headers["X-Conversation-ID"], conversationId);
    const appendEvents = await collectEvents(appendResponse.stream);
    const doneEvent = appendEvents[appendEvents.length - 1];
    assert.equal(doneEvent.event, "done");
    assert.equal(doneEvent.data.finish_reason, "stop");

    const detailResponse = await routes.handle({
      method: "GET",
      path: `/conversations/${conversationId}`
    });
    assert.equal(detailResponse.status, 200);
    assert.equal(detailResponse.body.messages.length, 4);
    assert.deepEqual(detailResponse.body.messages[3].content, [{ type: "text", text: "Second reply." }]);
  });
});

test("gateway queues same-conversation turns in order and excludes unfinished history", async () => {
  await withTempMemoryRoot(async (memoryRoot) => {
    const memory = await createMemoryTools({ memory_root: memoryRoot });
    const store = createGatewayConversationStore({ memory });
    const handler = createAgentLoopHandler((_index, request) => [
      { event: "text-delta", data: { text: `Reply to ${request.body.messages.at(-1).content[0].text}` } },
      { event: "done" }
    ]);
    const conversationId = "older-conversation";
    await memory.saveConversation(conversationId, [
      { role: "user", content: "Legacy complete question" },
      { role: "assistant", content: "Legacy complete reply" },
      { role: "user", content: "Legacy unanswered question" },
      { role: "user", content: "Legacy dangling-tool question" },
      { role: "assistant", content: [{ type: "tool_call", id: "dangling", source_id: "test", name: "lookup", arguments: {} }] }
    ]);
    const routes = createGatewayRoutes({ conversation_store: store, agent_loop_handler: handler.handler });
    const path = `/conversations/${conversationId}`;
    const headers = { "X-Actor-ID": "owner", "X-Actor-Permissions": "*" };
    const post = (text, metadata, signal) => routes.handle({
      method: "POST", path: path + "/messages", headers, signal, body: { content: [{ type: "text", text }], metadata }
    });
    const first = await post("First open request", { view: "first" });
    const cancellation = new AbortController();
    const abandoned = post("Cancelled while queued", {}, cancellation.signal);
    const secondTurn = post("Second open request", { view: "second" });
    cancellation.abort();
    assert.equal((await abandoned).body.code, "auth_error");
    const whileQueued = await routes.handle({ method: "GET", path, headers });
    assert.equal(whileQueued.body.messages.at(-1).content[0].text, "First open request");
    const firstEvents = await collectEvents(first.stream);
    const secondEvents = await collectEvents((await secondTurn).stream);
    assert.equal(secondEvents.at(-1).event, "done");
    assert.equal(firstEvents.at(-1).event, "done");
    const initialHistory = [
      { role: "user", content: "Legacy complete question" },
      { role: "assistant", content: "Legacy complete reply" },
      { role: "user", content: [{ type: "text", text: "First open request" }] }
    ];
    assert.deepEqual(handler.calls[0].body.messages, initialHistory);
    assert.deepEqual(handler.calls[1].body.messages, [
      ...initialHistory,
      { role: "assistant", content: [{ type: "text", text: "Reply to First open request" }] },
      { role: "user", content: [{ type: "text", text: "Second open request" }] }
    ]);
    assert.equal(secondEvents[0].data.omitted_turn_count, 2);

    const reopened = createGatewayConversationStore({ memory: await createMemoryTools({ memory_root: memoryRoot }) });
    const { messages } = await reopened.getConversationDetail(conversationId);
    assert.equal(messages.length, 9);
    assert.deepEqual([messages[1].model, messages[1].provider], ["unknown", "unknown"]);
    assert.deepEqual(messages.slice(-4).map(message => message.content[0].text), [
      "First open request", "Reply to First open request", "Second open request", "Reply to Second open request"
    ]);
    assert.deepEqual(messages.slice(-4).map(message => message.metadata?.view), ["first", undefined, "second", undefined]);
    assert.equal(messages[6].id, firstEvents.at(-1).data.message_id);
    assert.equal(messages[8].id, secondEvents.at(-1).data.message_id);
  });
});

test("gateway rejects a stale disclosure and propagates revocation while a stream is paused", { timeout: 5000 }, async () => {
  await withTempMemoryRoot(async memoryRoot => {
    const store = createGatewayConversationStore({ memory: await createMemoryTools({ memory_root: memoryRoot }) });
    const agentLoop = createAgentLoopHandler(() => [
      { event: "text-delta", data: { content: "Partial" } },
      { event: "done", data: { finish_reason: "stop" } }
    ]);
    const cancellations = [];
    agentLoop.handler.cancel = request => {
      cancellations.push(request);
      return { status: 202, body: { correlation_id: request.body.correlation_id, status: "accepted" } };
    };
    const routes = createGatewayRoutes({
      conversation_store: store, agent_loop_handler: agentLoop.handler,
      current_selection: async () => ({ model: "mock", provider: "local", selection_id: "current" })
    });
    const revoked = new AbortController();
    const post = selection => routes.handle({
      method: "POST", path: "/conversations/messages", signal: revoked.signal, auth_signal: revoked.signal,
      headers: { "X-Actor-ID": "owner", "X-Actor-Permissions": "*", "If-PAA-Model-Selection": selection },
      body: { content: [{ type: "text", text: "Reply" }], metadata: { correlation_id: "caller-supplied" } }
    });
    const stale = await post("previous");
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, "model_selection_changed");
    assert.deepEqual(await store.listConversations(), []);

    const active = await post("current");
    assert.equal((await active.stream.next()).value.data.content, "Partial");
    revoked.abort();
    const terminal = await active.stream.next();
    const id = agentLoop.calls[0].body.metadata.correlation_id;
    assert.notEqual(id, "caller-supplied");
    assert.equal(agentLoop.calls[0].body.metadata.client_context.correlation_id, "caller-supplied");
    assert.deepEqual(cancellations, [{ method: "POST", path: "/agent-loop/cancel",
      body: { correlation_id: id, reason: "auth_revoked" } }]);
    assert.deepEqual([terminal.value.event, terminal.value.data.code, terminal.value.data.correlation_id],
      ["error", "auth_error", id]);
    assert.equal((await active.stream.next()).done, true);
    const history = await store.getConversationDetail(active.headers["X-Conversation-ID"]);
    assert.deepEqual(history.messages.map(message => message.role), ["user"]);
  });
});

test("gateway tells the caller if an incoming message cannot be saved or the Agent Loop is unavailable", async () => {
  await withTempMemoryRoot(async (memoryRoot) => {
    const memory = await createMemoryTools({ memory_root: memoryRoot });
    const store = createGatewayConversationStore({ memory });
    let dispatched = 0;
    const routes = createGatewayRoutes({
      conversation_store: store,
      agent_loop_handler: {
        async *handle() {
          dispatched++;
          throw new Error("Unavailable transport");
        }
      }
    });
    const request = {
      method: "POST", headers: { "X-Actor-ID": "owner", "X-Actor-Permissions": "*" },
      body: { content: [{ type: "text", text: "request fixture" }] }
    };
    const missing = await routes.handle({ ...request, path: "/conversations/missing/messages" });
    assert.deepEqual([missing.status, missing.body.code], [404, "conversation_not_found"]);
    const history = path.join(memoryRoot, "history", "changes.jsonl");
    await fsp.rename(history, history + ".available");
    try {
      const unsaved = await routes.handle({ ...request, path: "/conversations/messages" });
      assert.deepEqual([unsaved.status, unsaved.body.code], [503, "storage_error"]);
      assert.equal(unsaved.stream, undefined);
      assert.equal(dispatched, 0);
    } finally {
      await fsp.rename(history + ".available", history);
    }
    const unreachable = await routes.handle({ ...request, path: "/conversations/messages" });
    const events = await collectEvents(unreachable.stream);
    assert.deepEqual(events.map(event => event.event), ["error"]);
    assert.equal(events[0].data.code, "agent_loop_unavailable");
    const { messages } = await store.getConversationDetail(unreachable.headers["X-Conversation-ID"]);
    assert.deepEqual(messages.map(message => message.role), ["user"]);
    assert.equal(messages[0].extensions["paa.turn"].status, "failed");
    assert.equal(dispatched, 1);
  });
});

test("gateway server can apply auth preprocessing before routing", async () => {
  let routedRequest = null;
  const routes = {
    async handle(request) {
      routedRequest = request;
      return {
        status: 200,
        headers: {
          "Content-Type": "application/json"
        },
        body: { ok: true }
      };
    }
  };

  const server = createGatewayServer({
    routes,
    authenticate: async (request) => ({
      request: {
        ...request,
        headers: {
          ...(request.headers || {}),
          "X-Actor-ID": "auth-actor",
          "X-Actor-Permissions": "memory:read"
        }
      }
    })
  });

  const response = await server.handle({
    method: "GET",
    path: "/conversations",
    headers: {}
  });

  assert.equal(response.status, 200);
  assert.equal(response.body.ok, true);
  assert.equal(routedRequest.headers["X-Actor-ID"], "auth-actor");
});

test("gateway keeps EXT-001 legacy /chat alias for approval payloads", async () => {
  await withTempMemoryRoot(async (memoryRoot) => {
    const memory = await createMemoryTools({ memory_root: memoryRoot });
    const store = createGatewayConversationStore({ memory });
    const agentLoop = createAgentLoopHandler(() => [
      {
        event: "tool-result",
        data: {
          id: "call-1",
          name: "memory_write",
          approval_request: {
            approval_id: "appr-1",
            action: "tool.execute.write",
            target: "memory_write",
            reason: "requires approval",
            requested_at: new Date().toISOString()
          },
          approval_result: {
            approval_id: "appr-1",
            approved: false,
            status: "denied",
            reason: "denied",
            resolved_at: new Date().toISOString()
          },
          error: "approval_denied"
        }
      },
      { event: "error", data: { code: "tool_error", message: "Tool execution failed." } }
    ]);

    const routes = createGatewayRoutes({
      conversation_store: store,
      agent_loop_handler: agentLoop.handler
    });

    const response = await routes.handle({
      method: "POST",
      path: "/chat",
      headers: {
        "X-Actor-ID": "actor-1",
        "X-Actor-Permissions": "memory:read,memory:write"
      },
      body: {
        content: [{ type: "text", text: "Trigger tool write" }],
        metadata: {}
      }
    });

    const events = await collectEvents(response.stream);
    assert.equal(events[0].event, "approval-request");
    assert.equal(events[1].event, "approval-result");
    assert.equal(events[2].event, "tool-result");
    assert.equal(events[3].event, "error");
    assert.equal(events[2].data.approval_request, undefined);
    assert.equal(events[2].data.approval_result, undefined);
  });
});

test("gateway server sanitizes auth errors for client responses", async () => {
  const routes = {
    async handle() {
      return {
        status: 200,
        headers: {
          "Content-Type": "application/json"
        },
        body: { ok: true }
      };
    }
  };

  const server = createGatewayServer({
    routes,
    authenticate: async () => {
      throw {
        status_code: 401,
        error_code: "unauthorized",
        message: "token leaked at /tmp/private/path"
      };
    }
  });

  const response = await server.handle({
    method: "GET",
    path: "/conversations",
    headers: {}
  });

  assert.equal(response.status, 401);
  assert.equal(response.body.code, "unauthorized");
  assert.equal(response.body.message, "Request authorization failed.");
});

test("gateway never confirms completion when a replacement Agent Loop leaves tool calls unresolved", async () => {
  await withTempMemoryRoot(async (memoryRoot) => {
    const memory = await createMemoryTools({ memory_root: memoryRoot });
    const store = createGatewayConversationStore({ memory });
    const call = { event: "tool-call", data: { id: "lookup-1", name: "lookup", source_id: "fixture", arguments: {} } };
    const malformed = [
      [call, { event: "done", data: { finish_reason: "stop" } }],
      [call, { event: "tool-result", data: { id: "unrelated", output: "wrong result" } }],
      [call, { event: "tool-result", data: { id: "lookup-1", source_id: "other", output: "wrong source" } }]
    ];
    for (const stream of malformed) {
      const agentLoop = createAgentLoopHandler(() => stream);
      const routes = createGatewayRoutes({ conversation_store: store, agent_loop_handler: agentLoop.handler });
      const response = await routes.handle({ method: "POST", path: "/conversations/messages",
        headers: { "X-Actor-ID": "fixture-owner", "X-Actor-Permissions": "*" },
        body: { content: [{ type: "text", text: "Look up the fixture" }] } });
      const events = await collectEvents(response.stream);
      assert.deepEqual(events.map((event) => event.event), ["tool-call", "error"]);
      const saved = await store.getConversationDetail(response.headers["X-Conversation-ID"]);
      assert.equal(saved.messages[0].extensions["paa.turn"].status, "failed");
      assert.equal(saved.messages[1].content[0].id, "lookup-1");
      assert.equal(saved.messages.length, 2);
    }
  });
});
