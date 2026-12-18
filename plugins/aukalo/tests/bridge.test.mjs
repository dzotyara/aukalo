import "./lang-ru.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { FAKE_TOKEN, isolatedHome, mockTelegram } from "./helpers.mjs";

const env = isolatedHome();
process.env.CLAUDE_PLUGIN_ROOT = "/plugins/telegram-action-notifier";

const bridge = await import("../skills/telegram-action-notifier/scripts/lib/bridge.mjs");
const { discordSettings, loadSettings } = await import("../skills/telegram-action-notifier/scripts/lib/common.mjs");
const ENTRY = fileURLToPath(new URL("../skills/telegram-action-notifier/scripts/telegram-action-notifier.mjs", import.meta.url));

// A live pid in daemon.pid keeps ensureDaemon() from spawning a real poller.
mkdirSync(env.state, { recursive: true });
writeFileSync(path.join(env.state, "daemon.pid"), String(process.pid));

const transcript = (lines) => {
  const file = path.join(env.home, `t-${Math.random().toString(16).slice(2)}.jsonl`);
  writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  return file;
};

test("session title: last custom-title wins", async () => {
  const file = transcript([
    { type: "user", message: "hi" },
    { type: "custom-title", customTitle: "Первое", sessionId: "s" },
    { type: "ai-title", aiTitle: "AI title", sessionId: "s" },
    { type: "custom-title", customTitle: "Рефакторинг myskills репо", sessionId: "s" },
    { type: "assistant", message: "ok" },
  ]);
  assert.equal(await bridge.readSessionTitle(file, "/x/myskills"), "Рефакторинг myskills репо");
});

test("session title: full scan finds a custom-title outside the tail", async () => {
  const filler = Array.from({ length: 200 }, (_, i) => ({ type: "assistant", text: "x".repeat(100), i }));
  const file = transcript([{ type: "custom-title", customTitle: "Старое имя" }, ...filler, { type: "ai-title", aiTitle: "AI" }]);
  assert.equal(await bridge.readSessionTitle(file, "/x/p", { tailBytes: 2048 }), "Старое имя");
});

test("session title: ai-title, then the cwd basename", async () => {
  assert.equal(await bridge.readSessionTitle(transcript([{ type: "ai-title", aiTitle: "Auto" }]), "/x/p"), "Auto");
  assert.equal(await bridge.readSessionTitle(transcript([{ type: "user" }]), "/Users/me/Projects/myskills"), "myskills");
  assert.equal(await bridge.readSessionTitle("/nonexistent/file.jsonl", "/a/b/proj"), "proj");
  assert.equal(bridge.topicName("Т".repeat(200), "p").length, 128);
});

const OWNER = 4242;
const sessions = {
  s1: { topicId: 77, lastMessageIds: [10, 11] },
  s2: { lastMessageIds: [20] },
};
const msg = (extra) => ({ update_id: 1, message: { message_id: 500, chat: { id: OWNER, type: "private" }, from: { id: OWNER }, text: "привет", ...extra } });

test("routing: by topic thread id", () => {
  const route = bridge.routeUpdate(msg({ message_thread_id: 77, is_topic_message: true }), { chatId: "4242", sessions });
  assert.deepEqual(route, { type: "message", sessionId: "s1", text: "привет", messageId: 500, threadId: 77, replyTo: null });
});

test("routing: by reply to a session message", () => {
  const route = bridge.routeUpdate(msg({ reply_to_message: { message_id: 20 } }), { chatId: "4242", sessions });
  assert.equal(route.sessionId, "s2");
});

test("routing: foreign chats, foreign senders, bots and unknown threads are ignored", () => {
  const ignore = { type: "ignore" };
  assert.deepEqual(bridge.routeUpdate(msg({ chat: { id: 999 }, from: { id: 999 }, message_thread_id: 77 }), { chatId: "4242", sessions }), ignore);
  assert.deepEqual(bridge.routeUpdate(msg({ from: { id: 999 }, message_thread_id: 77 }), { chatId: "4242", sessions }), ignore);
  assert.deepEqual(bridge.routeUpdate(msg({ from: { id: OWNER, is_bot: true }, message_thread_id: 77 }), { chatId: "4242", sessions }), ignore);
  assert.deepEqual(bridge.routeUpdate(msg({ message_thread_id: 5, is_topic_message: true }), { chatId: "4242", sessions }), ignore);
});

test("routing: plain/General messages go to the boss, or get a 'no boss' reply", () => {
  assert.equal(bridge.routeUpdate(msg({}), { chatId: "4242", sessions, bossId: "s2" }).sessionId, "s2");
  assert.deepEqual(bridge.routeUpdate(msg({}), { chatId: "4242", sessions }), { type: "no-boss", messageId: 500, threadId: null, text: "привет" });
});

const GROUP = -1001234567890;
const gmsg = (extra) => ({ update_id: 3, message: { message_id: 600, chat: { id: GROUP, type: "supergroup" }, from: { id: OWNER }, text: "статус?", ...extra } });
const group = { chatId: String(GROUP), ownerUserId: String(OWNER), sessions, bossId: "s2" };

test("group: only the owner is obeyed, everyone else is ignored silently", () => {
  assert.equal(bridge.routeUpdate(gmsg({ message_thread_id: 77, is_topic_message: true }), group).sessionId, "s1");
  assert.deepEqual(bridge.routeUpdate(gmsg({ from: { id: 31337 }, message_thread_id: 77, is_topic_message: true }), group), { type: "ignore" });
  assert.deepEqual(bridge.routeUpdate(gmsg({ from: { id: 31337 }, text: "/away" }), group), { type: "ignore" });
  // Without a known owner nobody is obeyed in a group.
  assert.deepEqual(bridge.routeUpdate(gmsg({}), { ...group, ownerUserId: "" }), { type: "ignore" });
  const press = (from) => ({ callback_query: { id: "c", from: { id: from }, data: "p:0123456789abcdef:allow", message: { message_id: 1, chat: { id: GROUP } } } });
  assert.equal(bridge.routeUpdate(press(OWNER), group).type, "callback");
  assert.equal(bridge.routeUpdate(press(31337), group).type, "ignore");
});

test("group: General routes to the boss; reply threads in a non-forum group use reply-to", () => {
  assert.equal(bridge.routeUpdate(gmsg({}), group).sessionId, "s2");
  // In a non-forum supergroup a reply carries message_thread_id but is_topic_message is false.
  const reply = gmsg({ message_thread_id: 10, reply_to_message: { message_id: 10 } });
  assert.equal(bridge.routeUpdate(reply, group).sessionId, "s1");
});

test("boss resolution: explicit claim, else the newest live session titled «Босс»", () => {
  const state = bridge.emptyState();
  state.sessions = {
    a: { title: " босс ", updatedAt: 1 },
    b: { title: "Босс", updatedAt: 5 },
    c: { title: "Босс", updatedAt: 9, ended: true },
    d: { title: "Другое", updatedAt: 10 },
    e: { title: "Босс", updatedAt: 20, host: "Codex" },
  };
  assert.equal(bridge.resolveBossId(state), "b");
  state.meta.bossSessionId = "d";
  assert.equal(bridge.resolveBossId(state), "d");
  state.sessions.d.ended = true;
  assert.equal(bridge.resolveBossId(state), "b");
  assert.equal(bridge.resolveBossId(bridge.emptyState()), null);
});

test("routing: topic closed/reopened and bot commands", () => {
  assert.deepEqual(
    bridge.routeUpdate(msg({ message_thread_id: 77, text: undefined, forum_topic_closed: {} }), { chatId: "4242", sessions }),
    { type: "topic-closed", sessionId: "s1" },
  );
  const cmd = bridge.routeUpdate(msg({ text: "/mute@MyBot 30m" }), { chatId: "4242", sessions });
  assert.equal(cmd.type, "command");
  assert.equal(cmd.name, "mute");
  assert.equal(cmd.arg, "30m");
  assert.equal(bridge.routeUpdate(msg({ text: "/status", chat: { id: 1 }, from: { id: 1 } }), { chatId: "4242", sessions }).type, "ignore");
});

test("callback parsing and owner check", () => {
  assert.deepEqual(bridge.parseCallbackData("p:0123456789abcdef:allow"), { requestId: "0123456789abcdef", behavior: "allow" });
  assert.equal(bridge.parseCallbackData("p:0123:allow"), null);
  assert.equal(bridge.parseCallbackData("p:0123456789abcdef:maybe"), null);
  const query = (from) => ({ callback_query: { id: "cb", from: { id: from }, data: "p:0123456789abcdef:deny", message: { message_id: 9, chat: { id: OWNER } } } });
  assert.equal(bridge.routeUpdate(query(OWNER), { chatId: "4242" }).type, "callback");
  assert.equal(bridge.routeUpdate(query(1), { chatId: "4242" }).type, "ignore");
});

test("waiter supersession: a newer waiter wins, old one sees 'superseded'", () => {
  const state = bridge.emptyState();
  const first = bridge.claimWaiter(state, "s", 100, 1);
  const second = bridge.claimWaiter(state, "s", 200, 2);
  assert.equal(second, first + 1);
  assert.equal(bridge.waiterStatus(state.sessions.s, first), "superseded");
  assert.equal(bridge.waiterStatus(state.sessions.s, second), "active");
  assert.equal(bridge.hasLiveWaiter(state.sessions.s, (pid) => pid === 200), true);
  state.sessions.s.ended = true;
  assert.equal(bridge.waiterStatus(state.sessions.s, second), "ended");
  state.sessions.s.ended = false;
  state.sessions.s.closed = true;
  assert.equal(bridge.waiterStatus(state.sessions.s, second), "closed");
});

test("waitForReply: delivers inbox text, older waiter exits quietly", async () => {
  const tg = mockTelegram(() => true);
  try {
    await bridge.updateState((state) => {
      state.sessions.chat1 = { topicId: 5, lastMessageIds: [1] };
    });
    const old = bridge.waitForReply({ session_id: "chat1" }, { pollMs: 20 });
    await new Promise((r) => setTimeout(r, 100));
    const current = bridge.waitForReply({ session_id: "chat1" }, { pollMs: 20 });
    assert.deepEqual(await old, { code: 0 });
    mkdirSync(path.join(env.state, "inbox"), { recursive: true });
    writeFileSync(path.join(env.state, "inbox", "chat1.jsonl"), `${JSON.stringify({ text: "продолжай", messageId: 33 })}\n`);
    const result = await current;
    assert.equal(result.code, 2);
    assert.equal(result.text, "Сообщение пользователя из Telegram: продолжай");
    assert.ok(tg.calls.some((c) => c.method === "setMessageReaction" && c.params.message_id === 33));
    const state = await bridge.readState();
    assert.equal(state.sessions.chat1.replyToTelegram, true);
    assert.equal(state.sessions.chat1.waiter, undefined);
  } finally {
    tg.restore();
  }
});

test("waitForReply: exits 0 when the session ends", async () => {
  await bridge.updateState((state) => {
    state.sessions.end1 = { topicId: 6 };
  });
  const waiting = bridge.waitForReply({ session_id: "end1" }, { pollMs: 20 });
  await new Promise((r) => setTimeout(r, 60));
  await bridge.markSessionEnded("end1");
  assert.deepEqual(await waiting, { code: 0 });
});

test("wait-reply exits 0 immediately under Codex (no CLAUDE_PLUGIN_ROOT)", () => {
  const childEnv = { ...process.env };
  delete childEnv.CLAUDE_PLUGIN_ROOT;
  const started = Date.now();
  const result = spawnSync(process.execPath, ["-e", `import(${JSON.stringify(ENTRY)}).then(m=>m.run(['wait-reply']))`], {
    input: JSON.stringify({ session_id: "x", hook_event_name: "Stop" }),
    env: childEnv,
    timeout: 10_000,
  });
  assert.equal(result.status, 0);
  assert.ok(Date.now() - started < 5000);
});

test("resolvePendingIn: unsent cancelled, sent marked for edit, tool match picks the oldest", () => {
  const state = bridge.emptyState();
  state.pending = {
    a: { id: "a", kind: "approval", sessionId: "s", toolName: "Bash", createdAt: 1, sent: false },
    b: { id: "b", kind: "approval", sessionId: "s", toolName: "Bash", createdAt: 2, sent: true },
    c: { id: "c", kind: "action", sessionId: "s", createdAt: 3, sent: true },
    d: { id: "d", kind: "action", sessionId: "other", createdAt: 4, sent: false },
  };
  assert.equal(bridge.resolvePendingIn(state, "s", { kinds: ["approval"], toolName: "Bash" }), 0);
  assert.deepEqual(Object.keys(state.pending).sort(), ["b", "c", "d"]);
  assert.equal(bridge.resolvePendingIn(state, "s", {}), 2);
  assert.equal(state.pending.b.resolved, true);
  assert.equal(state.pending.c.resolved, true);
  assert.equal(state.pending.d.resolved, undefined);
});

test("permission decision JSON", () => {
  assert.deepEqual(bridge.permissionDecision("allow").hookSpecificOutput.decision, { behavior: "allow" });
  assert.deepEqual(bridge.permissionDecision("deny").hookSpecificOutput.decision, {
    behavior: "deny",
    message: "Отклонено пользователем кнопкой в Telegram или Discord",
  });
});

test("deliver: creates the topic once, renames it, retries plain text on parse errors", async () => {
  let nextId = 100;
  const tg = mockTelegram((method, params) => {
    if (method === "getMe") return { id: 1, username: "bot", has_topics_enabled: true };
    if (method === "createForumTopic") return { message_thread_id: 900, name: params.name };
    if (method === "editForumTopic") return true;
    if (method === "sendMessage" && params.parse_mode === "HTML" && params.text.includes("BROKEN")) return { error: "Bad Request: can't parse entities" };
    if (method === "sendMessage") return { message_id: nextId++ };
    return true;
  });
  try {
    const settings = await loadSettings();
    const ctx = { sessionId: "topic1", title: "TEST bridge", project: "proj", cwd: "/x/proj", host: "Claude Code" };
    const first = await bridge.deliver(settings, ctx, ["<b>one</b>"], { silent: true });
    assert.equal(first.threadId, 900);
    await bridge.deliver(settings, { ...ctx, title: "Новое имя" }, ["two <b>BROKEN"]);
    const methods = tg.calls.map((c) => c.method);
    assert.equal(methods.filter((m) => m === "createForumTopic").length, 1);
    assert.equal(tg.calls.find((c) => c.method === "createForumTopic").params.name, "TEST bridge · proj");
    assert.equal(tg.calls.find((c) => c.method === "editForumTopic").params.name, "Новое имя · proj");
    const sends = tg.calls.filter((c) => c.method === "sendMessage");
    assert.equal(sends[0].params.message_thread_id, 900);
    assert.equal(sends[0].params.disable_notification, true);
    assert.equal(sends.at(-1).params.parse_mode, undefined);
    assert.equal(sends.at(-1).params.text, "two BROKEN");
    const state = await bridge.readState();
    assert.deepEqual(state.sessions.topic1.lastMessageIds, [100, 101]); // failed HTML send consumes no id
    assert.equal(statSync(path.join(env.state, "sessions.json")).mode & 0o777, 0o600);
    assert.equal(statSync(env.state).mode & 0o777, 0o700);
  } finally {
    tg.restore();
  }
});

test("button press: owner callback records the decision and edits the message", async () => {
  const tg = mockTelegram(() => true);
  try {
    const settings = await loadSettings();
    const id = "00112233445566ff";
    mkdirSync(path.join(env.state, "approvals"), { recursive: true });
    writeFileSync(path.join(env.state, "approvals", `${id}.req.json`), JSON.stringify({ html: "🔐 <b>T</b>", pid: process.pid }));
    const update = { update_id: 2, callback_query: { id: "cb1", from: { id: OWNER }, data: `p:${id}:allow`, message: { message_id: 55, chat: { id: OWNER } } } };
    await bridge.handleUpdate(settings, update);
    assert.equal(JSON.parse(readFileSync(path.join(env.state, "approvals", `${id}.res.json`), "utf8")).behavior, "allow");
    const edit = tg.calls.find((c) => c.method === "editMessageText");
    assert.equal(edit.params.message_id, 55);
    assert.match(edit.params.text, /Разрешено в Telegram/);
    assert.equal(edit.params.reply_markup, undefined);
    // A second press is answered but changes nothing.
    await bridge.handleUpdate(settings, update);
    assert.equal(tg.calls.filter((c) => c.method === "editMessageText").length, 1);
  } finally {
    tg.restore();
  }
});

test("requestApproval: buttons, then edit on timeout", async () => {
  const tg = mockTelegram((method) => {
    if (method === "getMe") return { has_topics_enabled: false };
    if (method === "sendMessage") return { message_id: 70 };
    return true;
  });
  try {
    await bridge.updateState((state) => { state.meta = {}; });
    const settings = await loadSettings();
    const ctx = { sessionId: "appr1", title: "T", project: "p", cwd: "/p", host: "Claude Code" };
    const result = await bridge.requestApproval(settings, ctx, "🔐 <b>T</b>", 0.3, { pollMs: 20, toolName: "Bash" });
    assert.equal(result, null);
    const send = tg.calls.find((c) => c.method === "sendMessage");
    const buttons = send.params.reply_markup.inline_keyboard[0];
    assert.deepEqual(buttons.map((b) => b.style), ["success", "danger"]);
    assert.match(buttons[0].callback_data, /^p:[0-9a-f]{16}:allow$/);
    const edit = tg.calls.find((c) => c.method === "editMessageText");
    assert.match(edit.params.text, /Ответа нет — решите в приложении/);
    const state = await bridge.readState();
    assert.equal(Object.keys(state.pending).length, 0);
  } finally {
    tg.restore();
  }
});

test("an approval sent to both services closes both messages after a Discord click", async (t) => {
  const channel = "123456789012345672";
  const owner = "123456789012345671";
  const message = "123456789012345674";
  const requestId = "00112233445566aa";
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push({ url: String(url), method: options.method, body: JSON.parse(options.body ?? "{}") });
    if (String(url).includes("discord.com")) return Response.json({ id: message });
    return Response.json({ ok: true, result: { message_id: 880 } });
  });
  const settings = { ...await loadSettings(), notificationTarget: "both", topics: false,
    discordToken: "fake", discordChannel: channel, discordOwner: owner };
  const markup = { inline_keyboard: [[{ text: "Разрешить", callback_data: `p:${requestId}:allow` }]] };
  const sent = await bridge.deliver(settings, {}, ["Разрешить?"], { replyMarkup: markup });
  assert.deepEqual(sent.messageIds, [880]);
  assert.equal(await bridge.mirrorId(880), `${channel}:${message}`);
  mkdirSync(path.join(env.state, "approvals"), { recursive: true });
  writeFileSync(path.join(env.state, "approvals", `${requestId}.req.json`), JSON.stringify({ html: "Разрешить?", pid: process.pid }));
  const inbound = {
    ...settings, token: { channel, owner, secret: "fake" }, chatId: channel, ownerUserId: owner,
    telegramToken: settings.token, telegramChatId: settings.chatId,
  };
  const update = { callback_query: { id: "cb", from: { id: owner }, data: `p:${requestId}:allow`,
    message: { chat: { id: channel }, message_id: `${channel}:${message}` } } };
  await bridge.handleUpdate(inbound, update);
  await bridge.handleUpdate(inbound, update);
  assert.equal(calls.filter((call) => call.method === "PATCH").length, 1);
  assert.equal(calls.filter((call) => call.url.endsWith("/editMessageText")).length, 1);
  assert.equal(JSON.parse(readFileSync(path.join(env.state, "approvals", `${requestId}.res.json`))).behavior, "allow");
});

/**
 * A Discord server whose Aukalo category is full (the main channel plus 49
 * earlier sessions), answering a 51st channel the way Discord does. Telegram
 * runs alongside with topics on. `onCreate(body)` runs before each channel POST,
 * `onRequest(method, route, body)` before every Discord request.
 */
async function fullCategoryServer(t, { onCreate = async () => {}, onRequest = async () => {}, secret = "fake" } = {}) {
  const guild = "123456789012345680";
  const category = "123456789012345681";
  const general = "123456789012345682";
  const owner = "123456789012345671";
  const botId = "123456789012345677";
  const permissions = [
    { id: guild, type: 0, allow: "0", deny: "1024" },
    { id: botId, type: 1, allow: "68672", deny: "0" },
    { id: owner, type: 1, allow: "68672", deny: "0" },
  ];
  const channels = [
    { id: category, type: 4, name: "Aukalo", permission_overwrites: permissions },
    ...Array.from({ length: 50 }, (_, i) => ({ id: String(BigInt(general) + BigInt(i)), type: 0, parent_id: category })),
  ];
  let nextId = 123456789012346000n;
  const discordPosts = [];
  const discordRequests = [];
  const telegramSends = [];
  t.mock.method(globalThis, "fetch", async (url, options = {}) => {
    const address = String(url);
    const body = options.body ? JSON.parse(options.body) : {};
    if (!address.includes("discord.com")) {
      const method = address.split("/").pop();
      if (method === "getMe") return Response.json({ ok: true, result: { id: 1, has_topics_enabled: true } });
      if (method === "createForumTopic") return Response.json({ ok: true, result: { message_thread_id: 6329 } });
      if (method === "sendMessage") telegramSends.push(body);
      return Response.json({ ok: true, result: { message_id: 990 } });
    }
    const route = new URL(address).pathname.replace("/api/v10", "");
    discordRequests.push([options.method, route, body]);
    await onRequest(options.method, route, body);
    if (route === "/users/@me") return Response.json({ id: botId, bot: true });
    if (route === `/guilds/${guild}/channels` && options.method === "GET") return Response.json(structuredClone(channels));
    if (route === `/guilds/${guild}/channels`) {
      await onCreate(body, channels);
      // What Discord answers for a 51st channel in one category.
      if (channels.filter((c) => c.parent_id === body.parent_id).length >= 50) {
        return Response.json({ code: 50035, message: "Invalid Form Body", errors: { parent_id: { _errors: [
          { code: "CHANNEL_PARENT_MAX_CHANNELS", message: "Maximum number of channels in category reached (50)" }] } } },
        { status: 400 });
      }
      discordPosts.push(body);
      const channel = { id: String(nextId++), ...body };
      channels.push(channel);
      return Response.json(channel);
    }
    const match = route.match(/^\/channels\/(\d+)\/messages$/);
    if (match) return Response.json({ id: String(nextId++), channel_id: match[1] });
    const gone = route.match(/^\/channels\/(\d+)$/);
    const at = gone && options.method === "DELETE" ? channels.findIndex((c) => c.id === gone[1]) : -1;
    if (at >= 0) channels.splice(at, 1);
    return Response.json({});
  });
  // An earlier test cached "Telegram topics off"; these run with them on.
  await bridge.updateState((state) => { delete state.meta.topics; });
  const settings = { ...await loadSettings(), notificationTarget: "both", topics: true,
    discordToken: secret, discordChannel: general, discordOwner: owner, discordGuild: guild, discordCategory: category };
  return { settings, channels, discordPosts, discordRequests, telegramSends, permissions, general };
}

test("a session gets its own Discord channel when the Aukalo category already holds 50", async (t) => {
  const { settings, channels, discordPosts, telegramSends, permissions } = await fullCategoryServer(t);
  const ctx = { sessionId: "full-category", title: "Ai Hardening", project: "neuronet", cwd: "/x/neuronet", host: "Claude Code" };
  await bridge.deliver(settings, ctx, ["первое"]);

  const [overflow, own] = discordPosts;
  assert.deepEqual([overflow.name, overflow.type], ["Aukalo 2", 4]);
  assert.deepEqual(overflow.permission_overwrites, permissions);
  assert.deepEqual([own.name, own.type], ["🤖・ai-hardening-neuronet", 0]);
  const overflowId = channels.find((c) => c.name === "Aukalo 2").id;
  assert.equal(own.parent_id, overflowId);
  const session = (await bridge.readState()).sessions["full-category"];
  const ownId = channels.find((c) => c.name === own.name).id;
  assert.equal(session.discordTopic.id, ownId);
  assert.ok(session.discordMessageIds.every((id) => id.startsWith(`${ownId}:`)), "nothing went to the shared channel");
  assert.equal(telegramSends[0].message_thread_id, 6329);

  // The next session fills the same overflow category instead of making another one.
  await bridge.deliver(settings, { ...ctx, sessionId: "full-category-2", title: "Cleaning" }, ["второе"]);
  assert.equal(discordPosts.length, 3);
  assert.equal(discordPosts[2].parent_id, overflowId);
});

test("a session channel goes to the next overflow category when another device took the last slot", async (t) => {
  let raced = false;
  const { settings, channels, discordPosts, general, permissions } = await fullCategoryServer(t, {
    onCreate: async (body, list) => {
      const overflow = list.find((c) => c.name === "Aukalo 2");
      if (raced || body.type !== 0 || body.parent_id !== overflow?.id) return;
      // Between this device's look at the server and its request, another one filled "Aukalo 2".
      raced = true;
      list.push({ id: "123456789012347999", type: 0, parent_id: overflow.id });
    },
  });
  // "Aukalo 2" already exists with 49 channels: one free slot at the time of the look.
  const overflowId = "123456789012347000";
  channels.push({ id: overflowId, type: 4, name: "Aukalo 2", permission_overwrites: permissions },
    ...Array.from({ length: 49 }, (_, i) => ({ id: String(123456789012347001n + BigInt(i)), type: 0, parent_id: overflowId })));
  const ctx = { sessionId: "raced-category", title: "Race", project: "neuronet", cwd: "/x/neuronet", host: "Claude Code" };
  await bridge.deliver(settings, ctx, ["первое"]);

  assert.ok(raced);
  const third = channels.find((c) => c.name === "Aukalo 3");
  assert.ok(third, "a third category was opened");
  const own = discordPosts.find((body) => body.type === 0);
  assert.equal(own.parent_id, third.id);
  const session = (await bridge.readState()).sessions["raced-category"];
  assert.ok(session.discordMessageIds.every((id) => !id.startsWith(`${general}:`)), "nothing went to the shared channel");
});

test("opening a Discord session channel does not hold the state lock", async (t) => {
  let saved = false;
  const { settings } = await fullCategoryServer(t, {
    onCreate: async () => {
      if (saved) return;
      // Another process (say, a /mute in the daemon) saves state while the channel is being made.
      const quick = await Promise.race([
        bridge.updateState((state) => { state.meta.lockProbe = "kept"; return true; }),
        new Promise((resolve) => setTimeout(() => resolve(false), 2000)),
      ]);
      saved = true;
      assert.equal(quick, true, "the state lock was free during the Discord requests");
    },
  });
  const ctx = { sessionId: "lock-free", title: "Locks", project: "neuronet", cwd: "/x/neuronet", host: "Claude Code" };
  await bridge.deliver(settings, ctx, ["первое"]);

  const state = await bridge.readState();
  assert.ok(saved);
  assert.equal(state.meta.lockProbe, "kept", "the other write survived");
  assert.ok(state.sessions["lock-free"].discordTopic?.id);
  await bridge.updateState((current) => { delete current.meta.lockProbe; });
});

test("two devices opening the same overflow category keep only the older one", async (t) => {
  let twin = null;
  const { settings, channels, discordPosts, discordRequests } = await fullCategoryServer(t, {
    onCreate: async (body, list) => {
      if (twin || body.type !== 4) return;
      // Another device saw the same full server and opened "Aukalo 2" a moment earlier.
      twin = { id: "123456789012345999", type: 4, name: body.name, permission_overwrites: body.permission_overwrites };
      list.push(twin);
    },
  });
  const ctx = { sessionId: "twin-category", title: "Twins", project: "neuronet", cwd: "/x/neuronet", host: "Claude Code" };
  await bridge.deliver(settings, ctx, ["первое"]);

  assert.ok(twin);
  assert.deepEqual(channels.filter((c) => c.type === 4 && c.name === "Aukalo 2").map((c) => c.id), [twin.id]);
  assert.ok(discordRequests.some(([method, route]) => method === "DELETE" && route.startsWith("/channels/")));
  assert.equal(discordPosts.find((body) => body.type === 0).parent_id, twin.id);
});

test("a session forgotten while its Discord channel is being made stays forgotten", async (t) => {
  const sid = "forgotten-midway";
  const { settings, channels, discordRequests, general } = await fullCategoryServer(t, {
    onCreate: async (body) => {
      // The owner clicks Forget in the settings panel while Discord is answering.
      if (body.type === 0) await bridge.forgetSession({}, sid);
    },
  });
  const ctx = { sessionId: sid, title: "Forget me", project: "neuronet", cwd: "/x/neuronet", host: "Claude Code" };
  await bridge.deliverTo(discordSettings(settings), ctx, ["первое"]);

  assert.equal((await bridge.readState()).sessions[sid], undefined, "the delivery did not bring the session back");
  assert.ok(!channels.some((c) => c.type === 0 && c.name === "🤖・forget-me-neuronet"), "the new channel was deleted");
  assert.ok(discordRequests.some(([method, route]) => method === "POST" && route === `/channels/${general}/messages`));
});

test("a Discord rename that overlapped another one is done again on the next message", async (t) => {
  const sid = "overlapping-rename";
  const topicId = "123456789012345990";
  let overlapped = false;
  const { settings, general, discordRequests } = await fullCategoryServer(t, {
    onRequest: async (method, route) => {
      if (overlapped || method !== "PATCH" || route !== `/channels/${topicId}`) return;
      // Another delivery's rename to "Draft" finished while this one was in flight.
      overlapped = true;
      await bridge.updateState((state) => { state.sessions[sid].discordTopic.name = "Draft · neuronet"; });
    },
  });
  await bridge.updateState((state) => {
    state.sessions[sid] = { createdAt: Date.now(), discordTopic: { channel: general, id: topicId, name: "Original · neuronet" } };
  });
  const ctx = { sessionId: sid, title: "Release", project: "neuronet", cwd: "/x/neuronet", host: "Claude Code" };
  const discord = discordSettings(settings);
  await bridge.deliverTo(discord, ctx, ["первое"]);

  assert.ok(overlapped);
  assert.equal((await bridge.readState()).sessions[sid].discordTopic.name, undefined, "the shown name is unknown");
  await bridge.deliverTo(discord, ctx, ["второе"]);
  const renames = discordRequests.filter(([method, route]) => method === "PATCH" && route === `/channels/${topicId}`);
  assert.equal(renames.length, 2, "the next message sets the name again");
  assert.ok((await bridge.readState()).sessions[sid].discordTopic.name);
});

test("overlapping Discord renames to the same name keep it, so the next message renames nothing", async (t) => {
  const sid = "same-rename";
  const topicId = "123456789012345991";
  let overlapped = false;
  const { settings, general, discordRequests } = await fullCategoryServer(t, {
    onRequest: async (method, route) => {
      if (overlapped || method !== "PATCH" || route !== `/channels/${topicId}`) return;
      // Another hook of this session renamed the channel to the same new name meanwhile.
      overlapped = true;
      await bridge.updateState((state) => { state.sessions[sid].discordTopic.name = "Release · neuronet"; });
    },
  });
  await bridge.updateState((state) => {
    state.sessions[sid] = { createdAt: Date.now(), discordTopic: { channel: general, id: topicId, name: "Draft · neuronet" } };
  });
  const ctx = { sessionId: sid, title: "Release", project: "neuronet", cwd: "/x/neuronet", host: "Claude Code" };
  const discord = discordSettings(settings);
  await bridge.deliverTo(discord, ctx, ["первое"]);
  await bridge.deliverTo(discord, ctx, ["второе"]);

  assert.ok(overlapped);
  assert.equal((await bridge.readState()).sessions[sid].discordTopic.name, "Release · neuronet");
  const renames = discordRequests.filter(([method, route]) => method === "PATCH" && route === `/channels/${topicId}`);
  assert.equal(renames.length, 1, "no third rename to run into Discord's 2-per-10-minutes limit");
  const posts = discordRequests.filter(([method, route]) => method === "POST" && route === `/channels/${topicId}/messages`);
  assert.equal(posts.length, 2, "both messages went to the session channel");
});

test("a slow Discord gives up on the session channel in time to post in General", async (t) => {
  let clock = 0;
  const now = Date.now.bind(Date);
  const { settings, general, discordRequests } = await fullCategoryServer(t, {
    // Every Discord request takes 4 s of the hook's 20.
    onRequest: async () => { clock += 4000; },
  });
  t.mock.method(Date, "now", () => now() + clock);
  const ctx = { sessionId: "slow-discord", title: "Slow", project: "neuronet", cwd: "/x/neuronet", host: "Claude Code" };
  await bridge.deliverTo(discordSettings(settings), ctx, ["первое"]);

  const { SESSION_CHANNEL_BUDGET_MS } = await import("../skills/telegram-action-notifier/scripts/lib/discord.mjs");
  const made = discordRequests.findIndex(([method, route]) => method === "POST" && route === `/channels/${general}/messages`);
  assert.ok(made >= 0, "the message went out in General");
  // The channel steps stopped at the budget: the General post started before the Stop hook's 20 s
  // ran out, with its own 8 s still to go.
  assert.ok(made * 4000 <= SESSION_CHANNEL_BUDGET_MS + 4000, `started after ${made * 4} s`);
  assert.ok(!discordRequests.some(([method, , body]) => method === "POST" && body?.type === 0), "no session channel was attempted");
  assert.equal((await bridge.readState()).sessions["slow-discord"].discordTopic, undefined);
});

test("twin overflow categories are filled oldest first, the one their cleanup keeps", async (t) => {
  const { settings, channels, discordPosts, permissions } = await fullCategoryServer(t);
  const older = "123456789012347100";
  const newer = "123456789012347200";
  // Listed newer first: list order must not decide.
  channels.push({ id: newer, type: 4, name: "Aukalo 2", permission_overwrites: permissions },
    { id: older, type: 4, name: "Aukalo 2", permission_overwrites: permissions });
  const ctx = { sessionId: "twin-pick", title: "Twin pick", project: "neuronet", cwd: "/x/neuronet", host: "Claude Code" };
  await bridge.deliverTo(discordSettings(settings), ctx, ["первое"]);

  assert.deepEqual(discordPosts.map((body) => [body.type, body.parent_id]), [[0, older]]);
});

test("a new Discord session channel asks for the bot and the server's channels at once", async (t) => {
  let together = false;
  let server = null;
  server = await fullCategoryServer(t, {
    secret: "fake-not-yet-identified",
    onRequest: async (_method, route) => {
      if (route !== "/users/@me") return;
      for (let i = 0; i < 50 && !together; i += 1) {
        together = server?.discordRequests.some(([method, other]) => method === "GET" && other.endsWith("/channels")) ?? false;
        if (!together) await new Promise((resolve) => setTimeout(resolve, 10));
      }
    },
  });
  const ctx = { sessionId: "parallel-lookup", title: "Parallel", project: "neuronet", cwd: "/x/neuronet", host: "Claude Code" };
  await bridge.deliverTo(discordSettings(server.settings), ctx, ["первое"]);

  assert.ok(together, "the channel list was requested before the bot identity came back");
  assert.ok((await bridge.readState()).sessions["parallel-lookup"].discordTopic?.id);
});

test("a Discord error names Discord's reason, not only the HTTP status", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ code: 50035, message: "Invalid Form Body",
    errors: { parent_id: { _errors: [{ code: "CHANNEL_PARENT_MAX_CHANNELS",
      message: "Maximum number of channels in category reached (50)" }] } } }, { status: 400 }));
  const { discordApi } = await import("../skills/telegram-action-notifier/scripts/lib/discord.mjs");
  const error = await discordApi({ secret: "fake" }, "POST", "/guilds/1/channels", {}).catch((caught) => caught);
  assert.equal(error.status, 400);
  assert.equal(error.message, "Discord: HTTP 400 (Maximum number of channels in category reached (50))");
  assert.deepEqual(error.reasons, ["CHANNEL_PARENT_MAX_CHANNELS"]);
});

test("daemon never logs the token", async () => {
  const tg = mockTelegram(() => ({ error: `Unauthorized ${FAKE_TOKEN}`, status: 401 }));
  try {
    await bridge.telegram?.(FAKE_TOKEN, "getMe").catch(() => {});
    await bridge.logLine(`error with ${FAKE_TOKEN}`);
    const log = readFileSync(path.join(env.state, "daemon.log"), "utf8");
    assert.equal(log.includes(FAKE_TOKEN), false);
    assert.equal(existsSync(path.join(env.state, "daemon.log")), true);
  } finally {
    tg.restore();
  }
});
