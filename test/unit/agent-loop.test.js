const assert = require("node:assert/strict");
const fs = require("node:fs");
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

const { createAgentLoop, createAgentLoopChatHandler } = require("../../src/agent-loop/index.ts");
const { createToolExecutor } = require("../../src/agent-loop/tool-executor.ts");
const { createOpenAICompatibleAdapter } = require("../../src/adapters/openai-compatible.ts");

const configuredTool = {
  name: "configured_tool",
  description: "Configured tool",
  parameters: { type: "object", properties: {} }
};

function createRecordingAdapter(streamFactory) {
  const calls = [];
  return {
    calls,
    adapter: {
      name: "recording",
      async *stream(request) {
        calls.push(request);
        const chunks = streamFactory(calls.length - 1, request);
        for (const chunk of chunks) {
          yield chunk;
        }
      }
    }
  };
}

async function collectEvents(generator) {
  const events = [];
  for await (const event of generator) {
    events.push(event);
  }
  return events;
}

test("agent loop uses configured tools, not runtime metadata overrides", async () => {
  const recording = createRecordingAdapter(() => [
    { type: "text-delta", delta: { text: "hello" } },
    { type: "done" }
  ]);

  const loop = createAgentLoop({
    model_adapter: recording.adapter,
    tools: [configuredTool]
  });

  const request = {
    model: "mock", provider: "local",
    messages: [{ role: "user", content: "Hi" }],
    metadata: {
      correlation_id: "corr-1",
      provider_adapter: "openai-compatible",
      tools: [
        {
          type: "function",
          function: {
            name: "runtime_override_tool",
            description: "should be ignored",
            parameters: {}
          }
        }
      ]
    }
  };

  const events = await collectEvents(loop.run(request));

  assert.equal(recording.calls.length, 1);
  assert.equal(recording.calls[0].tools.length, 1);
  assert.equal(recording.calls[0].tools[0].name, "configured_tool");
  assert.equal(events[0].event, "text-delta");
  assert.equal(events[events.length - 1].event, "done");
});

test("agent loop preserves text emitted in the same turn as tool calls", async () => {
  const recording = createRecordingAdapter((turnIndex) => {
    if (turnIndex === 0) {
      return [
        { type: "text-delta", delta: { text: "Let me " } },
        {
          type: "tool-call",
          delta: {
            id: "call-1",
            type: "function",
            name: "configured_tool",
            arguments: JSON.stringify({ value: 7 })
          }
        },
        { type: "text-delta", delta: { text: "check that." } },
        { type: "done" }
      ];
    }

    return [
      { type: "text-delta", delta: { text: "All set." } },
      { type: "done" }
    ];
  });

  const loop = createAgentLoop({
    model_adapter: recording.adapter,
    tools: [configuredTool],
    tool_executor: createToolExecutor({
      tools: [configuredTool],
      handlers: {
        configured_tool: async (input) => ({ echoed: input.value })
      }
    })
  });

  const events = await collectEvents(
    loop.run({
      model: "mock", provider: "local",
      messages: [{ role: "user", content: "Use a tool" }],
      metadata: { correlation_id: "corr-2" }
    })
  );

  assert.equal(recording.calls.length, 2);
  assert.equal(recording.calls[1].messages[1].role, "assistant");
  assert.deepEqual(recording.calls[1].messages[1].content[0], { type: "text", text: "Let me check that." });
  assert.equal(recording.calls[1].messages[1].content[1].id, "call-1");
  assert.equal(recording.calls[1].messages[2].role, "tool");
  assert.equal(recording.calls[1].messages[2].content[0].tool_call_id, "call-1");

  assert.deepEqual(
    events.map((event) => event.event),
    ["text-delta", "tool-call", "text-delta", "tool-result", "text-delta", "done"]
  );
});

test("agent loop executes multiple tool calls in parallel within one turn", async () => {
  const toolA = {
    type: "function",
    function: {
      name: "tool_a",
      description: "Tool A",
      parameters: { type: "object", properties: {} }
    }
  };

  const toolB = {
    type: "function",
    function: {
      name: "tool_b",
      description: "Tool B",
      parameters: { type: "object", properties: {} }
    }
  };

  const recording = createRecordingAdapter((turnIndex) => {
    if (turnIndex === 0) {
      return [
        {
          type: "tool-call",
          delta: {
            id: "a",
            type: "function",
            name: "tool_a",
            arguments: "{}"
          }
        },
        {
          type: "tool-call",
          delta: {
            id: "b",
            type: "function",
            name: "tool_b",
            arguments: "{}"
          }
        },
        { type: "done" }
      ];
    }

    return [{ type: "done" }];
  });

  let inFlight = 0;
  let maxInFlight = 0;

  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  const loop = createAgentLoop({
    model_adapter: recording.adapter,
    tools: [toolA, toolB],
    tool_executor: createToolExecutor({
      tools: [toolA, toolB],
      handlers: {
        tool_a: async () => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await delay(30);
          inFlight -= 1;
          return { from: "a" };
        },
        tool_b: async () => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await delay(30);
          inFlight -= 1;
          return { from: "b" };
        }
      }
    })
  });

  const events = await collectEvents(
    loop.run({
      model: "mock", provider: "local",
      messages: [{ role: "user", content: "call tools" }],
      metadata: { correlation_id: "corr-3" }
    })
  );

  assert.equal(maxInFlight, 2);
  assert.equal(
    events.filter((event) => event.event === "tool-result").length,
    2
  );
  assert.equal(events[events.length - 1].event, "done");
});

test("provider frames retain assistant text and two interleaved tools with the same name", async () => {
  const requests = [];
  const tools = ["a", "b"].map((name) => ({
    ...configuredTool, name: "lookup", source: `source-${name}`, source_kind: "mcp"
  }));
  const adapter = createOpenAICompatibleAdapter({
    provider_profiles: { local: {
      base_url: "http://provider.local/v1", model_context_limits: { mock: 8192 }
    } },
    fetcher: async (_url, init) => {
      requests.push(JSON.parse(init.body));
      const choices = requests.length === 1 ? [
        { delta: { content: "Looking up both. ", tool_calls: [
          { id: "call-a", index: 0, function: { name: requests[0].tools[0].function.name, arguments: '{"value":' } },
          { id: "call-b", index: 1, function: { name: requests[0].tools[1].function.name, arguments: '{"value":' } }
        ] } },
        { delta: { tool_calls: [
          { index: 1, function: { arguments: '2}' } },
          { index: 0, function: { arguments: '1}' } }
        ] }, finish_reason: "tool_calls" }
      ] : [{ delta: { content: "Both results received." }, finish_reason: "stop" }];
      return new Response(choices.map((choice) =>
        `data: ${JSON.stringify({ choices: [choice] })}\n\n`
      ).join(""), { headers: { "Content-Type": "text/event-stream" } });
    }
  });
  const loop = createAgentLoop({
    model_adapter: adapter,
    tools,
    tool_executor: createToolExecutor({
      tools, source_handlers: new Map([
        ["source-a", new Map([["lookup", (input) => "a:" + input.value]])],
        ["source-b", new Map([["lookup", (input) => "b:" + input.value]])]
      ])
    })
  });
  const events = await collectEvents(loop.run({
    model: "mock", provider: "local",
    messages: [{ role: "user", content: "Use both tools" }],
    metadata: { correlation_id: "corr-batched" }
  }));

  assert.deepEqual(events.filter(({ event }) => event === "tool-call")
    .map(({ data }) => [data.id, data.source_id, data.name, data.arguments.value]).sort(),
    [["call-a", "source-a", "lookup", 1], ["call-b", "source-b", "lookup", 2]]);
  assert.deepEqual(events.filter(({ event }) => event === "tool-result")
    .map(({ data }) => [data.id, data.source_id, data.output]),
    [["call-a", "source-a", "a:1"], ["call-b", "source-b", "b:2"]]);
  assert.deepEqual(requests[1].messages[1].content, [{ type: "text", text: "Looking up both. " }]);
  const wireNames = requests[0].tools.map(tool => tool.function.name);
  assert.equal(new Set(wireNames).size, 2);
  assert.deepEqual(requests[1].messages[1].tool_calls.map(call => call.function.name), wireNames);
  assert.deepEqual(requests[1].messages.slice(2).map((message) => message.tool_call_id), ["call-a", "call-b"]);
  assert.equal(events.at(-1).event, "done");
});

test("internal cancellation is targeted by correlation ID and idempotent", { timeout: 5000 }, async () => {
  const waiting = new Set();
  const handler = createAgentLoopChatHandler({
    tools: [],
    verify_auth_context: context => context?.actor?.id === "approved",
    model_adapter: {
      name: "held",
      async *stream(request, signal) {
        const message = request.messages[0].content[0].text;
        waiting.add(message);
        yield { type: "text-delta", delta: { content: message } };
        if (message === "cancel me") {
          if (signal.aborted) return;
          await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
        }
        yield { type: "done", delta: { finish_reason: "stop" } };
      }
    }
  });
  function turn(correlation_id, text) {
    return handler.handle({ method: "POST", path: "/agent-loop/chat", body: {
      messages: [{ role: "user", content: [{ type: "text", text }] }],
      model: "mock", provider: "local",
      auth_context: { actor: { id: "approved" }, correlation_id }, metadata: { correlation_id }
    } });
  }
  const cancel = correlation_id => handler.cancel({ method: "POST", path: "/agent-loop/cancel",
    body: { correlation_id, reason: "auth_revoked" } });
  const first = turn("cancelled", "cancel me");
  const second = turn("other", "keep me");
  await Promise.all([first.next(), second.next()]);
  assert.deepEqual([...waiting].sort(), ["cancel me", "keep me"]);
  assert.equal(cancel("unknown").body.status, "not_found");
  const terminal = first.next();
  assert.equal(cancel("cancelled").body.status, "accepted");
  assert.equal(cancel("cancelled").body.status, "accepted");
  assert.deepEqual((await terminal).value.data, {
    code: "auth_error", message: "The active turn was cancelled.", _event_type: "error", correlation_id: "cancelled"
  });
  assert.equal(cancel("cancelled").body.status, "already_finished");
  assert.equal((await second.next()).value.event, "done");
  assert.equal((await first.next()).done, true);
  assert.equal((await second.next()).done, true);
});

test("agent loop emits provider_error when adapter throws", async () => {
  const loop = createAgentLoop({
    model_adapter: {
      name: "failing",
      async *stream() {
        throw new Error("provider offline");
      }
    },
    tools: []
  });

  const events = await collectEvents(
    loop.run({
      model: "mock", provider: "local",
      messages: [{ role: "user", content: "Hello" }],
      metadata: { correlation_id: "corr-4" }
    })
  );

  assert.equal(events.length, 1);
  assert.equal(events[0].event, "error");
  assert.equal(events[0].data.code, "provider_error");
  assert.equal(events[0].data.message, "Model provider failed to complete the stream.");
});

test("agent loop emits context_overflow for context limit failures", async () => {
  const loop = createAgentLoop({
    model_adapter: {
      name: "overflow",
      async *stream() {
        throw new Error("maximum context length exceeded");
      }
    },
    tools: []
  });

  const events = await collectEvents(
    loop.run({
      model: "mock", provider: "local",
      messages: [{ role: "user", content: "Hello" }],
      metadata: { correlation_id: "corr-5" }
    })
  );

  assert.equal(events.length, 1);
  assert.equal(events[0].event, "error");
  assert.equal(events[0].data.code, "context_overflow");
});

test("agent loop reports a denied write tool to the client and to the next model call", async () => {
  const writeTool = {
    type: "function",
    source: "memory",
    mutates_state: true,
    function: {
      name: "memory_write",
      description: "memory write",
      parameters: { type: "object", properties: {} }
    }
  };

  const recording = createRecordingAdapter((turn) => turn > 0 ? [{ type: "done" }] : [
    {
      type: "tool-call",
      delta: {
        id: "write-1",
        type: "function",
        name: "memory_write",
        arguments: "{}"
      }
    },
    { type: "done" }
  ]);

  const loop = createAgentLoop({
    model_adapter: recording.adapter,
    tools: [writeTool],
    tool_executor: createToolExecutor({
      tools: [writeTool],
      handlers: {
        memory_write: async () => ({ ok: true })
      }
    })
  });

  const events = await collectEvents(
    loop.run({
      model: "mock", provider: "local",
      messages: [{ role: "user", content: "write memory" }],
      metadata: { correlation_id: "corr-approval-agent-loop" }
    })
  );

  assert.equal(events[0].event, "tool-call");
  assert.equal(events[1].event, "tool-result");
  assert.equal(events[1].data.error, "approval_denied");
  assert.equal(typeof events[1].data.approval_request.approval_id, "string");
  assert.equal(events[1].data.approval_result.approved, false);
  assert.equal(events[2].event, "done");
  assert.deepEqual(recording.calls[1].messages.at(-1), {
    role: "tool",
    content: [{ type: "tool_result", tool_call_id: "write-1", result: { error: "approval_denied" }, is_error: true }]
  });
});

test("Agent Loop chat handler enforces internal POST /agent-loop/chat semantics", async () => {
  const handler = createAgentLoopChatHandler({
    model_adapter: createRecordingAdapter(() => [{ type: "done" }]).adapter,
    tools: []
  });

  const missingHeaders = await collectEvents(
    handler.handle({
      method: "POST",
      path: "/agent-loop/chat",
      body: {
        messages: [{ role: "user", content: "hi" }],
        metadata: { correlation_id: "corr-6" }
      }
    })
  );

  assert.equal(missingHeaders.length, 1);
  assert.equal(missingHeaders[0].event, "error");
  assert.equal(missingHeaders[0].data.code, "provider_error");

  const ok = await collectEvents(
    handler.handle({
      method: "POST",
      path: "/agent-loop/chat",
      headers: {
        "X-Actor-ID": "actor-1",
        "X-Actor-Permissions": "memory:read"
      },
      body: {
        messages: [{ role: "user", content: "hi" }],
        metadata: { correlation_id: "corr-7" },
        model: "mock", provider: "local",
        auth_context: { actor: { id: "actor-1" }, correlation_id: "corr-7" }
      }
    })
  );

  assert.equal(ok[ok.length - 1].event, "done");

  const rejected = await collectEvents(handler.handle({
    method: "POST", path: "/agent-loop/chat",
    headers: { "X-Actor-ID": "actor-1", "X-Actor-Permissions": "memory:read" },
    body: { messages: [{ role: "user", content: "hi" }], metadata: { correlation_id: "corr-8" }, model: "mock", provider: "local", auth_context: { actor: { id: "actor-1" }, correlation_id: "corr-8", unexpected: "spoof" } }
  }));
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].data.code, "auth_error");
});
