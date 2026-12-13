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
const { importMemoryData } = require("../../src/memory/portable-memory.ts");
const { fromPythonTemplate, toPythonTemplate } = require("../../src/memory/python-template.ts");

async function withTempMemoryRoot(run) {
  const memoryRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "memory-tools-test-"));
  try {
    await run(memoryRoot);
  } finally {
    await fsp.rm(memoryRoot, { recursive: true, force: true });
  }
}

test("memory tools track write/edit/delete history records", async () => {
  await withTempMemoryRoot(async (memoryRoot) => {
    const tools = await createMemoryTools({
      memory_root: memoryRoot,
      approvals: {
        mode: "disabled"
      }
    });

    await tools.write("profile", { name: "Ada" });
    const edited = await tools.edit("profile", { alias: "Countess" });
    const deleted = await tools.delete("profile");

    assert.equal(deleted, true);
    assert.deepEqual(edited.value, { name: "Ada", alias: "Countess" });
    assert.equal(await tools.read("profile"), null);

    const history = await tools.history({ key: "profile" });
    assert.deepEqual(
      history.map((record) => record.operation),
      ["write", "edit", "delete"]
    );
    assert.equal(history[0].previous_state, null);
    assert.deepEqual(history[0].next_state, { name: "Ada" });
    assert.deepEqual(history[1].previous_state, { name: "Ada" });
    assert.equal(history[2].next_state, null);
  });
});

test("conversation helpers and export surface are available", async () => {
  await withTempMemoryRoot(async (memoryRoot) => {
    const tools = await createMemoryTools({
      memory_root: memoryRoot,
      approvals: {
        mode: "disabled"
      }
    });

    await tools.write("notes/welcome", { message: "hello" });
    await tools.saveConversation(
      "conv-1",
      [{ role: "user", content: "hi" }],
      { source: "unit-test" }
    );
    await tools.appendConversationMessage("conv-1", {
      role: "assistant",
      content: "hello there"
    });

    const conversation = await tools.getConversation("conv-1");
    assert.ok(conversation);
    assert.equal(conversation.value.messages.length, 2);

    const exported = await tools.export();
    assert.equal(exported.memory_root, await fsp.realpath(memoryRoot));
    assert.ok(exported.entries.some((record) => record.key === "notes/welcome"));
    assert.ok(
      exported.conversations.some((record) => record.key === "conversations/conv-1")
    );
    assert.equal(exported.history_metadata.schema_version, 1);
    assert.ok(Array.isArray(exported.history));
  });
});

test("memory tools enforce approval on non-conversation writes by default", async () => {
  await withTempMemoryRoot(async (memoryRoot) => {
    const tools = await createMemoryTools({ memory_root: memoryRoot });
    await assert.rejects(() => tools.write("profile", { name: "Ada" }), /requires approval/i);
  });
});

test("restore is approved, survives restart, and records a new revision", async () => {
  await withTempMemoryRoot(async (memoryRoot) => {
    const config = { memory_root: memoryRoot, approvals: { mode: "disabled" } };
    const tools = await createMemoryTools(config);
    const key = "notes/plan";
    await tools.write(key, { message: "original" });
    const [initial] = await tools.history({ key });
    await tools.edit(key, { message: "revised" });
    await tools.delete(key);

    const reopened = await createMemoryTools(config);
    const restricted = await createMemoryTools({ memory_root: memoryRoot });
    await assert.rejects(restricted.restore(key, initial.id), /requires approval/i);
    assert.equal(await reopened.read(key), null);
    await assert.rejects(reopened.restore("another/key", initial.id), /No saved state/);

    const restored = await reopened.restore(key, initial.id);
    assert.deepEqual(restored.value, { message: "original" });
    const afterRestore = await createMemoryTools(config);
    assert.deepEqual((await afterRestore.read(key)).value, restored.value);
    const revisions = await afterRestore.history({ key });
    assert.deepEqual(revisions.map((record) => record.operation), ["write", "edit", "delete", "restore"]);
    assert.equal(revisions[3].restored_from, initial.id);
    assert.notEqual(revisions[3].id, initial.id);
  });
});

test("overlapping changes report a conflict and failed storage leaves the last saved value", async () => {
  await withTempMemoryRoot(async (memoryRoot) => {
    const config = { memory_root: memoryRoot, approvals: { mode: "disabled" } };
    const first = await createMemoryTools(config);
    const second = await createMemoryTools(config);
    const changes = await Promise.allSettled([first.write("notes", "first"), second.write("notes", "second")]);
    assert.equal(changes[0].status, "fulfilled");
    assert.equal(changes[1].status, "rejected");
    assert.match(changes[1].reason.message, /concurrent Memory operation/);
    assert.equal((await second.history({ key: "notes" })).length, 1);

    const log = path.join(memoryRoot, "history", "changes.jsonl");
    await fsp.rename(log, log + ".backup");
    await fsp.mkdir(log);
    await assert.rejects(second.write("notes", "failed"), /history file/i);
    assert.equal((await second.read("notes")).value, "first");
    await fsp.rmdir(log);
    await fsp.rename(log + ".backup", log);
    assert.equal((await second.history({ key: "notes" })).length, 1);
  });
});

test("startup and history reads report a damaged history log", async () => {
  await withTempMemoryRoot(async (memoryRoot) => {
    const tools = await createMemoryTools({ memory_root: memoryRoot });
    await fsp.appendFile(path.join(memoryRoot, "history", "changes.jsonl"), "{\"partial\":\n");
    await assert.rejects(tools.history());
    await assert.rejects(createMemoryTools({ memory_root: memoryRoot }), /Unable to establish memory version history/);
  });
});

test("a damaged open history blocks writes and purges before replacing any record", async () => {
  await withTempMemoryRoot(async root => {
    const memory = await createMemoryTools({ memory_root: root, approvals: { mode: "disabled" } });
    const original = await memory.write("original", { text: "owner content" });
    const historyFile = path.join(root, "history", "changes.jsonl");
    const originalHistory = await fsp.readFile(historyFile);
    await fsp.appendFile(historyFile, "invalid journal data\n");
    await assert.rejects(memory.edit("original", { text: "changed" }), SyntaxError);
    await assert.rejects(memory.purge("original"), SyntaxError);
    assert.deepEqual(await memory.read("original"), original);
    await assert.rejects(fsp.stat(path.join(root, "history", "pending-change.json")), { code: "ENOENT" });
    await assert.rejects(fsp.stat(path.join(root, "history", "pending-purge.json")), { code: "ENOENT" });
    await fsp.writeFile(historyFile, originalHistory);
    assert.equal((await memory.history({ key: "original" })).length, 1);
  });
});

test("first-run recovery can establish a history directory after staging was interrupted", async () => {
  await withTempMemoryRoot(async root => {
    const orphan = path.join(root, ".history-start-discarded");
    await fsp.mkdir(orphan);
    await fsp.writeFile(path.join(orphan, "changes.jsonl"), "");
    await fsp.mkdir(path.join(root, "history"));
    const memory = await createMemoryTools({ memory_root: root, approvals: { mode: "disabled" } });
    await memory.write("first-note", "fixture");
    assert.equal((await memory.history({ key: "first-note" })).length, 1);
    const metadata = JSON.parse(await fsp.readFile(path.join(root, "history", "meta.json"), "utf8"));
    assert.equal(metadata.schema_version, 1);
  });
});

test("explicit purge removes a record and its previous states while retaining unrelated Memory", async () => {
  await withTempMemoryRoot(async (memoryRoot) => {
    const config = { memory_root: memoryRoot, approvals: { mode: "disabled" } };
    const tools = await createMemoryTools(config);
    await tools.write("notes/selected", { text: "purge fixture" });
    await tools.write("notes/unrelated", { text: "keep fixture" });
    const [first] = await tools.history({ key: "notes/selected" });
    await tools.delete("notes/selected");
    await tools.restore("notes/selected", first.id);
    const restricted = await createMemoryTools({ memory_root: memoryRoot });
    await assert.rejects(restricted.purge("notes/selected"), /requires approval/i);
    assert.equal(await tools.purge("notes/selected"), true);

    const reopened = await createMemoryTools(config);
    assert.equal(await reopened.read("notes/selected"), null);
    assert.deepEqual(await reopened.history({ key: "notes/selected" }), []);
    assert.deepEqual(await reopened.search({ query: "purge fixture" }), []);
    assert.doesNotMatch(JSON.stringify(await reopened.export()), /purge fixture/);
    await assert.rejects(reopened.restore("notes/selected", first.id), /No saved state/);
    assert.deepEqual((await reopened.read("notes/unrelated")).value, { text: "keep fixture" });
  });
});

test("startup completes a durable purge intent before serving Memory", async () => {
  await withTempMemoryRoot(async (memoryRoot) => {
    const config = { memory_root: memoryRoot, approvals: { mode: "disabled" } };
    const tools = await createMemoryTools(config);
    await tools.write("notes/selected", "interrupted purge fixture");
    const pending = path.join(memoryRoot, "history", "pending-purge.json");
    await fsp.writeFile(pending, JSON.stringify({ key: "notes/selected" }));
    await assert.rejects(tools.export(), /pending purge/);

    const reopened = await createMemoryTools(config);
    assert.equal(await reopened.read("notes/selected"), null);
    await assert.rejects(fsp.access(pending), { code: "ENOENT" });
    assert.doesNotMatch(JSON.stringify(await reopened.export()), /interrupted purge fixture/);
  });
});

test("portable Memory import keeps history and reports unapplied content and authorization", async () => {
  await withTempMemoryRoot(async (root) => {
    const config = { approvals: { mode: "disabled" } };
    const memory = await createMemoryTools({ memory_root: path.join(root, "source"), ...config });
    await memory.write("notes/portable", "original fixture");
    const [revision] = await memory.history({ key: "notes/portable" });
    await memory.write("notes/portable", "updated fixture");
    await memory.saveConversation("supported", [{ role: "user", content: [{ type: "text", text: "message fixture" }] }]);
    await memory.saveConversation("future", [{ role: "user", content: [{ type: "future", value: "unapplied fixture" }] }]);
    const archive = { ...await memory.export(), auth: { actors: [{ actor_id: "unverified", permissions: ["*"] }] } };
    const destination = path.join(root, "destination");
    const gaps = await importMemoryData(archive, destination);
    assert.deepEqual(gaps.map(gap => gap.path).sort(), ["auth", "conversations/future"]);
    await assert.rejects(importMemoryData(archive, destination), /new Memory directory/);

    const imported = await createMemoryTools({ memory_root: destination, ...config });
    assert.equal((await imported.read("notes/portable")).value, "updated fixture");
    assert.equal((await imported.restore("notes/portable", revision.id)).value, "original fixture");
    assert.equal((await imported.getConversation("supported")).value.messages[0].content[0].text, "message fixture");
    assert.equal(await imported.getConversation("future"), null);
    const reexport = await imported.export();
    assert.equal(reexport.unapplied_import.fields.auth.actors[0].actor_id, "unverified");
    assert.equal(reexport.unapplied_import.records[0].value.messages[0].content[0].value, "unapplied fixture");
    assert.equal(await imported.purge("conversations/future"), true);
    assert.doesNotMatch(JSON.stringify(await imported.export()), /unapplied fixture/);
  });
});

test("conversation writes reject a stale revision after another writer or a purge", async () => {
  await withTempMemoryRoot(async (memoryRoot) => {
    const memory = await createMemoryTools({ memory_root: memoryRoot, approvals: { mode: "disabled" } });
    const initial = await memory.saveConversation("race", [{ role: "user", content: "first" }]);
    const latest = await memory.saveConversation("race", [{ role: "user", content: "current" }], {}, initial.revision);
    await assert.rejects(memory.saveConversation("race", initial.value.messages, {}, initial.revision), /conversation changed/);
    assert.equal((await memory.getConversation("race")).value.messages[0].content, "current");
    await memory.purge("conversations/race");
    await assert.rejects(memory.saveConversation("race", latest.value.messages, {}, latest.revision), /conversation changed/);
    assert.equal(await memory.getConversation("race"), null);
  });
});

test("Python conversion preserves the original revision and reports unsupported conversations", async () => {
  await withTempMemoryRoot(async (root) => {
    const config = { approvals: { mode: "disabled" } };
    const memory = await createMemoryTools({ memory_root: path.join(root, "source"), ...config });
    await memory.write("preferences", { model: "mock", active_provider_profile: "local",
      enabled_skills: ["skills/owner-plan"] });
    const image = { type: "image", url: "https://fixture.invalid/item.png" };
    const turn = { status: "failed", code: "provider_error", message: "The fixture failed." };
    const original = await memory.saveConversation("converted", [{ role: "user", content: [image] }], {
      message_index: [{ message_id: "original-message", role: "user", content: [image],
        metadata: { origin: "portable-client" }, turn }]
    });
    await memory.saveConversation("unsupported", [{ role: "user", content: [{ type: "unhandled", value: "preserve" }] }]);
    const continuity = await memory.export();
    const python = toPythonTemplate(continuity);
    assert.deepEqual(python.unconverted, ["conversations/unsupported"]);
    assert.deepEqual(python.conversations[0].messages[0].content, [image]);

    const transferred = fromPythonTemplate({
      conversation_records: [...python.conversations, { id: "future", messages: ["unsupported shape"] }],
      preferences: python.preferences
    }, continuity);
    assert.deepEqual(transferred.conversations.find(({ key }) => key === original.key), original);
    const transcript = structuredClone(python.conversations[0]);
    transcript.messages.push({ role: "user", content: [{ type: "text", text: "Python continuation" }],
      tool_calls: [], tool_call_id: null });
    transcript.message_details.push({ id: "python-message", created_at: new Date().toISOString() });
    const changed = fromPythonTemplate({
      conversation_records: [transcript], preferences: { model: "second-local", active_provider_profile: "local" }
    }, continuity);
    const moved = changed.conversations.find(({ key }) => key === original.key).value;
    assert.deepEqual(moved.metadata.message_index[0].turn, turn);
    assert.deepEqual(moved.metadata.message_index[0].metadata, { origin: "portable-client" });
    assert.equal(moved.metadata.message_index[1].message_id, "python-message");
    assert.deepEqual(changed.entries.find(({ key }) => key === "preferences").value,
      { model: "second-local", active_provider_profile: "local", enabled_skills: ["skills/owner-plan"] });
    const target = path.join(root, "target");
    const gaps = await importMemoryData(transferred, target);
    assert.ok(gaps.some(({ path }) => path === "conversations/unsupported"));
    const destination = await createMemoryTools({ memory_root: target, ...config });
    assert.deepEqual((await destination.getConversation("converted")).value.messages[0].content, [image]);
    assert.match(JSON.stringify((await destination.export()).unapplied_import), /unsupported shape/);
    await destination.purge("conversations/future");
    assert.doesNotMatch(JSON.stringify(await destination.export()), /unsupported shape/);
  });
});

test("portable exchange keeps exact numbers and media from nested archived messages", async () => {
  await withTempMemoryRoot(async root => {
    const { parseMemoryJson, stringifyMemoryJson } = require("../../src/types/json.ts");
    const content = parseMemoryJson('{"exact":9223372036854775807,"decimal":0.123456789123456789,"\\u0000paa-number0":"\\u0000paa-number0"}');
    const timestamp = "2026-12-13T14:00:00.246813579+00:00";
    const revision = "b2e7ec00bbe948facbeaad65fd901d36";
    const image = { type: "image", url: "https://fixture.invalid/owner.png", name: "owner.png",
      mime_type: "image/png", extensions: content };
    const source = {
      format: "paa-memory/1",
      record_versions: { "doc.json": [{ path: "doc.json", revision, modified_at: timestamp, deleted: false, value: content }] },
      conversation_records: { example: { id: "example", created_at: timestamp, updated_at: timestamp,
        messages: [{ id: "msg-1", created_at: timestamp, message: { role: "user", content: [image] },
          model: null, provider: null, metadata: content, turn: { status: "completed" } }] } }
    };
    const destination = path.join(root, "target");
    assert.deepEqual(await importMemoryData(source, destination), []);
    const memory = await createMemoryTools({ memory_root: destination, approvals: { mode: "disabled" } });
    assert.deepEqual((await memory.read("doc.json")).value, content);
    const archive = await memory.export();
    assert.match(stringifyMemoryJson(archive), /"exact":9223372036854775807/);
    assert.match(stringifyMemoryJson(archive), /"decimal":0\.123456789123456789/);
    assert.equal(archive.record_versions["doc.json"][0].revision, revision);
    const [conversation] = archive.conversation_records;
    assert.deepEqual(conversation.messages[0].content[0], image);
    assert.deepEqual(conversation.message_details[0].metadata, content);
    assert.deepEqual(conversation.message_details[0].extensions["paa.turn"], { status: "completed" });
  });
});

test("current purge ledger is applied to prior exported history and managed tool copies before publication", async () => {
  await withTempMemoryRoot(async root => {
    const config = { approvals: { mode: "disabled" } };
    const memory = await createMemoryTools({ memory_root: path.join(root, "source"), ...config });
    const selected = await memory.write("owner/private", "selected fixture");
    const related = [
      { role: "assistant", content: [{ type: "tool_call", id: "read-one", name: "memory_read", source_id: "memory",
        arguments: { path: selected.key } }] },
      { role: "tool", tool_call_id: "read-one", content: [{ type: "tool_result", tool_call_id: "read-one", result: selected }] }
    ];
    await memory.saveConversation("copy", related);
    await memory.appendConversationMessage("copy", { role: "user", content: "control fixture" });
    await memory.saveConversation("selected", [{ role: "user", content: "selected conversation fixture" }]);
    const backup = await memory.export();
    await memory.purge(selected.key);
    await memory.purge("conversations/selected");
    const current = await memory.export();
    const stage = path.join(root, "restored");
    await assert.rejects(importMemoryData(backup, stage, {}), /purge ledger is missing/);
    await importMemoryData(backup, stage, current);
    const restored = await createMemoryTools({ memory_root: stage, ...config });
    for (const live of [memory, restored]) {
      const archive = await live.export();
      assert.doesNotMatch(JSON.stringify(archive), /selected (fixture|conversation fixture)/);
      assert.match(JSON.stringify(archive), /control fixture/);
      assert.deepEqual((await live.getConversation("copy")).value.messages[1].content[0].result, { purged: true });
    }
  });
});
