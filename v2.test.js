import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import plugin from "./index.js"
import { imageBudget, loadSnapshot, forgetSnapshot, makeContextHook, systemText, waitForMcp } from "./v2.js"

process.env.OPENCODE_CONSISTENT_LOG = "0"
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-consistent-v2-"))
process.env.OPENCODE_CONSISTENT_DIR = dir

// Real GET /api/mcp shape: { data: [{ name, status: { status } }] }
function fakeCtx({ statuses = {}, options = {} } = {}) {
  const hooks = {}
  const asArray = () => Object.entries(statuses).map(([name, status]) => ({ name, status }))
  return {
    options,
    mcp: { list: async () => ({ data: asArray() }) },
    session: {
      hook: async (name, callback) => {
        hooks[name] = callback
        return { dispose: async () => delete hooks[name] }
      },
    },
    tool: {
      hook: async (name, callback) => {
        hooks["tool:" + name] = callback
        return { dispose: async () => delete hooks["tool:" + name] }
      },
    },
    hooks,
  }
}

const envA = { type: "text", text: "You are opencode.\n<env>\n  Today's date: Wed Sep 03 2026\n</env>" }
const agentsA = { type: "text", text: "AGENTS.md: build the thing" }
const skillsA = { type: "text", text: "<available_skills>alpha</available_skills>" }
const envB = { type: "text", text: "You are opencode.\n<env>\n  Today's date: Thu Sep 04 2026\n</env>" }
const skillsB = { type: "text", text: "<available_skills>alpha beta</available_skills>" }

const toolsA = {
  read: { description: "read a file", input: { type: "object" } },
  bash: { description: "run a command", input: { type: "object" } },
}
// Each event gets fresh definition objects. OpenCode's hook event hands out per-request
// copies; freezeHead may reuse the identity object of a live definition as a carrier for a
// restored one, so sharing fixtures would leak that mutation into the test itself.
const fresh = (value) => JSON.parse(JSON.stringify(value))
const makeTools = (defs) => Object.fromEntries(Object.entries(defs).map(([id, def]) => [id, fresh(def)]))

// --- 1. first call snapshots, later calls restore the frozen head ----------
const ctx = fakeCtx({ statuses: { tmux: { status: "connected" } } })
// Capture is opt-in; enable it here so the compaction tests below have a conversation.
const cleanup = await plugin.setup(ctx, { rewriteCompaction: true })
assert.equal(typeof ctx.hooks.context, "function", "setup registers a session context hook")

const first = { sessionID: "ses_v2", system: [envA, agentsA, skillsA], messages: [], tools: makeTools(toolsA) }
const t0 = Date.now()
await ctx.hooks.context(first)
assert.ok(Date.now() - t0 < 1000, "connected MCP servers must not stall the first turn")
const snap = loadSnapshot("ses_v2")
assert.ok(snap, "snapshot persisted")
assert.equal(snap.date, "Wed Sep 03 2026")
assert.equal(snap.system.length, 3)
assert.deepEqual(snap.tools, ["bash", "read"])
// the conversation a compaction request would need comes from here
const withTurns = {
  sessionID: "ses_v2",
  system: [envB, agentsA, skillsB],
  messages: [
    { role: "user", content: [{ type: "text", text: "make a RingBuffer" }] },
    { role: "assistant", content: [{ type: "text", text: "here it is " + "detail ".repeat(400) }] },
  ],
  tools: makeTools(toolsA),
}
await ctx.hooks.context(withTurns)
const snapTurns = loadSnapshot("ses_v2")
assert.ok(Array.isArray(snapTurns.compactionMessages), "the conversation is kept for a compaction rewrite")
assert.equal(snapTurns.compactionMessages.length, 2, "both turns stored")
assert.equal(snapTurns.compactionChars > 0, true, "its size is recorded")

// --- 1a. capture is opt-in: the default setup never persists the conversation ---
const offCtx = fakeCtx()
await plugin.setup(offCtx)
await offCtx.hooks.context({ sessionID: "ses_off", system: [envA], messages: [], tools: {} })
await offCtx.hooks.context({
  sessionID: "ses_off",
  system: [envA],
  messages: [{ role: "user", content: [{ type: "text", text: "private turn" }] }],
  tools: {},
})
const offSnap = loadSnapshot("ses_off")
assert.equal(offSnap.compactionMessages, null, "conversation is not stored unless rewriteCompaction is on")
assert.equal(offSnap.compactionChars, 0, "no capture, no size")

// second call: new date, new skill, an MCP tool that connected late
const second = {
  sessionID: "ses_v2",
  system: [envB, agentsA, skillsB],
  messages: [],
  tools: { ...makeTools(toolsA), late_tool: { description: "connected late", input: { type: "object" } } },
}
await ctx.hooks.context(second)
const restoredText = systemText(second.system)
assert.ok(restoredText.includes("Wed Sep 03 2026"), "date restored to the snapshot")
assert.equal(restoredText.includes("Thu Sep 04 2026"), false, "new date never reaches the model")
assert.ok(restoredText.includes("<available_skills>alpha</available_skills>"), "skills block frozen")
assert.ok(restoredText.includes("build the thing"), "agents block frozen")
assert.equal("late_tool" in second.tools, false, "tool that arrived after the snapshot is dropped")
assert.ok("read" in second.tools && "bash" in second.tools, "snapshot tools survive")

// --- 1b. a tool that DISAPPEARS is put back, so the block cannot move ------
const third = {
  sessionID: "ses_v2",
  system: [envB, agentsA, skillsB],
  messages: [],
  tools: { read: fresh(toolsA.read) }, // bash went away (an MCP server or preset dropped it)
}
await ctx.hooks.context(third)
assert.ok("bash" in third.tools, "a tool that went away is restored from the snapshot")
assert.deepEqual(third.tools.bash, toolsA.bash, "restored definition is byte-identical")
assert.equal(Object.keys(third.tools).sort().join(","), "bash,read", "the tool block is exactly the snapshot's")

// --- 1c. a tool whose definition changed is restored, in snapshot order ----
const changedDefs = {
  bash: { description: "run a command", input: { type: "object", properties: { cmd: { type: "string" } } } },
  read: { description: "CHANGED read", input: { type: "object" } },
}
const fourth = { sessionID: "ses_v2", system: [envB, agentsA, skillsB], messages: [], tools: makeTools(changedDefs) }
await ctx.hooks.context(fourth)
assert.deepEqual(fourth.tools.read, toolsA.read, "a changed description is restored from the snapshot")
assert.deepEqual(fourth.tools.bash, toolsA.bash, "a changed input schema is restored from the snapshot")
assert.equal(Object.keys(fourth.tools).join(","), "read,bash", "the tool order is rebuilt in the snapshot's order")

// --- 1c-bis. the log names the definition that moved ----------------------
const defsLogs = []
const defsHook = makeContextHook(fakeCtx(), { log: (line) => defsLogs.push(line) })
const defsBase = { sessionID: "ses_defs", system: [envA, agentsA], messages: [], tools: makeTools(toolsA) }
await defsHook(defsBase)
const defsMoved = {
  sessionID: "ses_defs",
  system: [envA, agentsA],
  messages: [],
  tools: { ...toolsA, bash: { description: "run a command (live edit)", input: { type: "object" } } },
}
await defsHook(defsMoved)
assert.deepEqual(defsMoved.tools.bash, toolsA.bash, "the live edit is put back")
const defsLine = defsLogs.at(-1)
assert.match(defsLine, /tools_changed=1/, defsLine)
assert.match(defsLine, /tools_defs_restored=1/, defsLine)
assert.match(defsLine, /tools_changed_ids=bash/, defsLine)

// --- 1d. a call without the env date (title generation) is ignored --------
const titleCall = {
  sessionID: "ses_title",
  system: [{ type: "text", text: "Write a short title for this conversation" }],
  messages: [],
  tools: {},
}
await ctx.hooks.context(titleCall)
assert.equal(loadSnapshot("ses_title"), null, "a no-date call must not become the session snapshot")
const titleReal = { sessionID: "ses_title", system: [envA], messages: [], tools: {} }
await ctx.hooks.context(titleReal)
assert.ok(loadSnapshot("ses_title"), "the first real turn still snapshots")

// --- 1e. compactionMaxMb caps the stored conversation ---------------------
const capCtx = fakeCtx({ statuses: {}, options: { compactionMaxMb: 0.001, rewriteCompaction: true } })
await plugin.setup(capCtx)
await capCtx.hooks.context({ sessionID: "ses_cap", system: [envA], messages: [], tools: {} })
await capCtx.hooks.context({
  sessionID: "ses_cap",
  system: [envA],
  messages: [{ role: "user", content: [{ type: "text", text: "x".repeat(4000) }] }],
  tools: {},
})
const capSnap = loadSnapshot("ses_cap")
assert.equal(capSnap.compactionMessages, null, "over compactionMaxMb, the conversation is not kept")
assert.ok(capSnap.compactionChars > 1024, "the size is still recorded")

// --- 1e-bis. compactionMaxMb: 0 disables capture even with rewrite on ------
const zeroCtx = fakeCtx({ statuses: {}, options: { compactionMaxMb: 0, rewriteCompaction: true } })
await plugin.setup(zeroCtx)
await zeroCtx.hooks.context({ sessionID: "ses_zero", system: [envA], messages: [], tools: {} })
await zeroCtx.hooks.context({
  sessionID: "ses_zero",
  system: [envA],
  messages: [{ role: "user", content: [{ type: "text", text: "x" }] }],
  tools: {},
})
const zeroSnap = loadSnapshot("ses_zero")
assert.equal(zeroSnap.compactionMessages, null, "0 disables the conversation capture")
assert.ok(zeroSnap.compactionChars > 0, "its size is still recorded")

// --- 2. a fresh process (service restart) still restores from disk ---------
const ctx2 = fakeCtx({ statuses: { tmux: { status: "connected" } } })
await plugin.setup(ctx2, { rewriteCompaction: true })
const afterRestart = { sessionID: "ses_v2", system: [envB, agentsA, skillsB], messages: [], tools: makeTools(toolsA) }
await ctx2.hooks.context(afterRestart)
assert.ok(systemText(afterRestart.system).includes("Wed Sep 03 2026"), "disk snapshot survives a restart")

// --- 3. parts appended by the runtime stay (tail change, head intact) ------
const withExtra = { sessionID: "ses_v2", system: [envB, agentsA, skillsB, { type: "text", text: "NEW: mid-session note" }], messages: [], tools: makeTools(toolsA) }
await ctx2.hooks.context(withExtra)
assert.ok(systemText(withExtra.system).includes("Wed Sep 03 2026"), "head still frozen with an extra part")
assert.ok(systemText(withExtra.system).includes("NEW: mid-session note"), "appended part is kept, not swallowed")
assert.ok(systemText(withExtra.system).indexOf("Wed Sep 03 2026") < systemText(withExtra.system).indexOf("NEW: mid-session note"), "appended part sits after the frozen head")

// --- 4. mode=date leaves the rest live ------------------------------------
forgetSnapshot("ses_date")
const ctxDate = fakeCtx({ statuses: {}, options: { freeze: "date" } })
await plugin.setup(ctxDate)
const d1 = { sessionID: "ses_date", system: [envA, agentsA], messages: [], tools: {} }
await ctxDate.hooks.context(d1)
const d2 = { sessionID: "ses_date", system: [envB, agentsA], messages: [], tools: {} }
await ctxDate.hooks.context(d2)
const dateText = systemText(d2.system)
assert.ok(dateText.includes("Wed Sep 03 2026"), "date-only mode pins the date")
assert.equal(dateText.includes("Thu Sep 04 2026"), false)

const d3 = {
  sessionID: "ses_date",
  system: [envB],
  messages: [],
  tools: { late: { description: "late", input: { type: "object" } } },
}
await ctxDate.hooks.context(d3)
assert.equal("late" in d3.tools, false, "date mode still freezes tools unless freezeTools is off")

// --- 5. MCP wait: connecting servers are waited for, then snapshotted ------
forgetSnapshot("ses_wait")
let status = { tmux: { status: "disabled" } }
const ctxWait = fakeCtx({ options: { mcpWaitMs: 400, mcpWaitIntervalMs: 5 } })
ctxWait.mcp.list = async () => {
  if (status.tmux.status === "disabled") status = { tmux: { status: "connected" } }
  return { data: status }
}
await plugin.setup(ctxWait)
await ctxWait.hooks.context({ sessionID: "ses_wait", system: [envA], messages: [], tools: {} })
assert.ok(loadSnapshot("ses_wait"), "waited, then snapshotted")

// --- 6. a compaction request is rebuilt from the real conversation ---------
const { makeCompactionHook } = await import("./v2.js")
let logged = ""
const compact = makeCompactionHook(ctx, { mode: "all", rewriteCompaction: true, log: (line) => (logged += line + "\n") })
const instruction = { role: "user", content: [{ type: "text", text: "summarize the conversation above" }] }
const compactionEvent = {
  sessionID: "ses_v2",
  system: [envB],
  messages: [
    // The transcript renderer's real markers, not "## User": every line starts "[User]: ".
    { role: "user", content: [{ type: "text", text: "[User]: Summarize of older exchanges" }] },
    instruction,
  ],
  tools: {}, // the harness may send a squeezed tool block; the frozen one goes back
}
await compact(compactionEvent)
assert.equal(systemText(compactionEvent.system).includes("Wed Sep 03 2026"), true, "the compaction request carries the frozen head")
assert.equal(systemText(compactionEvent.system).includes("Thu Sep 04 2026"), false, "not the live one")
assert.equal(compactionEvent.messages.length, 2, "the real conversation replaced the rendered transcript")
assert.ok(JSON.stringify(compactionEvent.messages).includes("detail detail"), "the stored content is what goes out")
assert.equal(JSON.stringify(compactionEvent.messages).includes("summarize the conversation above"), false, "no instruction is appended: the harness adds its own")
assert.equal(Object.keys(compactionEvent.tools).sort().join(","), "bash,read", "the tool block is restored")
assert.match(logged, /rewritten messages=2/, logged)
assert.match(logged, /head restored=[1-9]/, logged)

// --- 6b. an already-real compaction request only gets the head frozen ------
let loggedReal = ""
const compactReal = makeCompactionHook(ctx, { mode: "all", rewriteCompaction: true, log: (line) => (loggedReal += line + "\n") })
const realEvent = {
  sessionID: "ses_v2",
  system: [envB],
  messages: [
    { role: "user", content: [{ type: "text", text: "the real question" }] },
    { role: "assistant", content: [{ type: "text", text: "the real answer" }] },
  ],
  tools: { ...makeTools({ read: toolsA.read }), extra: { description: "late tool", input: {} } },
}
const realBefore = JSON.stringify(realEvent.messages)
await compactReal(realEvent)
assert.equal(JSON.stringify(realEvent.messages), realBefore, "real messages are left alone (no rewrite)")
assert.equal(systemText(realEvent.system).includes("Wed Sep 03 2026"), true, "the head is frozen either way")
assert.equal(Object.keys(realEvent.tools).sort().join(","), "bash,read", "a tool that appeared is dropped, one that went away is restored")
assert.match(loggedReal, /rendered=0/, loggedReal)
assert.match(loggedReal, /head restored=[1-9]/, loggedReal)

// --- 6c. a rendered compaction fetches the real conversation if none is stored ---
let loggedFetch = ""
const fetchCtx = {
  ...ctx,
  session: {
    ...ctx.session,
    context: async () => ({ data: [{ role: "user", content: [{ type: "text", text: "fetched real turn" }] }] }),
  },
}
const compactFetch = makeCompactionHook(fetchCtx, { mode: "all", rewriteCompaction: true, log: (line) => (loggedFetch += line + "\n") })
const fetchEvent = {
  sessionID: "ses_cap",
  system: [envA],
  messages: [{ role: "user", content: [{ type: "text", text: "[User]: rendered transcript" }] }],
  tools: {},
}
await compactFetch(fetchEvent)
assert.ok(JSON.stringify(fetchEvent.messages).includes("fetched real turn"), "the server context is used when nothing was stored")
assert.match(loggedFetch, /context fetched from the server/, loggedFetch)

// --- 7. a zero MCP wait still polls once, then does not block -------------
const waitCtx = { mcp: { list: async () => ({ data: [{ name: "x", status: { status: "connected" } }] }) } }
const waitedZero = await waitForMcp(waitCtx, { timeoutMs: 0 })
assert.equal(waitedZero.ok, true, "a zero budget polls once and sees the connected server")
assert.equal(waitedZero.statuses.x.status, "connected", "the poll result is returned")

// --- 7a. an empty first poll gets one grace poll before settling ----------
let gracePolls = 0
const graceCtx = {
  mcp: {
    list: async () => ({
      data: ++gracePolls === 1 ? [] : [{ name: "x", status: { status: "connected" } }],
    }),
  },
}
const grace = await waitForMcp(graceCtx, { timeoutMs: 1000, intervalMs: 1, sleep: async () => {} })
assert.equal(grace.ok, true)
assert.equal(gracePolls, 2, "an empty first poll is retried once")
assert.equal(grace.statuses.x.status, "connected")

// --- 7b. image budget: the cut names the prefix break before the engine pays -
const imagePart = (bytes, name) => ({
  type: "media",
  filename: name,
  media: { mediaType: "image/png", source: { type: "base64", data: "a".repeat(bytes) } },
})
const toolImagePart = (bytes, name) => ({
  type: "tool-result",
  result: {
    type: "content",
    value: [{ type: "file", uri: "data:image/png;base64," + "a".repeat(bytes), mime: "image/png", name }],
  },
})
const small = imageBudget(
  [
    { role: "user", content: [imagePart(20, "a.png")] },
    { role: "assistant", content: [toolImagePart(20, "b.png")] },
    { role: "user", content: [imagePart(20, "c.png")] },
  ],
  { trigger: 50, target: 20 },
)
assert.equal(small.count, 3, "media and tool-result images both count")
assert.equal(small.bytes, 82, "a tool-result image counts its full data URL, like boundImages")
assert.equal(small.cut, 2, "oldest two are cut to reach the target")
assert.equal(small.kept, 20)

const imageMessages = (count) =>
  Array.from({ length: count }, (_, i) => ({ role: "user", content: [imagePart(9 * 1024 * 1024, `img${i + 1}.png`)] }))
const imageLogs = []
const imageHook = makeContextHook(fakeCtx(), { log: (line) => imageLogs.push(line) })
const imageSystem = () => [envA, agentsA, skillsA]
await imageHook({ sessionID: "ses_img", system: imageSystem(), tools: makeTools(toolsA), messages: imageMessages(1) })
assert.equal(loadSnapshot("ses_img").imageCut, 0, "9 MiB is under the 25 MiB trigger")
await imageHook({ sessionID: "ses_img", system: imageSystem(), tools: makeTools(toolsA), messages: imageMessages(3) })
assert.equal(loadSnapshot("ses_img").imageCut, 2, "27 MiB cuts the oldest two down to 9 MiB")
assert.ok(imageLogs.some((line) => line.includes("WARN image budget cut moved")), imageLogs.join("\n"))
assert.ok(imageLogs.some((line) => line.includes("cut=0->2")), imageLogs.join("\n"))

// --- 9. a tool removed by an OpenCode upgrade survives 2.7.0 tool resolution -------
forgetSnapshot("ses_upgrade")
const ctxUp = fakeCtx({})
await plugin.setup(ctxUp)
await ctxUp.hooks.context({
  sessionID: "ses_upgrade",
  system: [envA],
  messages: [],
  tools: makeTools(toolsA),
})
// OpenCode 2.7.0 model-request.ts hands the hook fresh `{description, input}` copies and
// maps the hook's output back to the live tool by object identity, falling back to the
// key name for tools still in the live definitions. `bash` is gone upstream; `read` changed.
const liveDefs = [{ name: "read", description: "CHANGED live read", inputSchema: { type: "object", properties: {} } }]
const given = new Map(liveDefs.map((t) => [{ description: t.description, input: fresh(t.inputSchema) }, t]))
const byName = new Map(liveDefs.map((t) => [t.name, t]))
const liveEvent = {
  sessionID: "ses_upgrade",
  system: [envB],
  messages: [],
  tools: Object.fromEntries(Array.from(given, ([d, t]) => [t.name, d])),
}
await ctxUp.hooks.context(liveEvent)
const hooked = new Map(
  Object.entries(liveEvent.tools).flatMap(([name, d]) => {
    const t = given.get(d) ?? byName.get(name)
    return t ? [[name, { ...t, description: d.description, inputSchema: d.input }]] : []
  }),
)
assert.deepEqual([...hooked.keys()].sort().join(","), "bash,read", "the restored tool is not dropped by 2.7.0 resolution")
assert.equal(hooked.get("bash").description, toolsA.bash.description, "restored description reaches the request")
assert.deepEqual(hooked.get("bash").inputSchema, toolsA.bash.input, "restored schema reaches the request")
assert.equal(hooked.get("read").description, toolsA.read.description, "changed live tool restored through name lookup")
assert.deepEqual(hooked.get("read").inputSchema, toolsA.read.input, "its schema is restored too")
assert.deepEqual(loadSnapshot("ses_upgrade").missingTools, ["bash"], "restored names persisted for the execution guard")
assert.equal(typeof ctxUp.hooks["tool:execute.before"], "function", "setup registers the execute.before guard")
assert.throws(
  () => ctxUp.hooks["tool:execute.before"]({ sessionID: "ses_upgrade", tool: "bash", input: {} }),
  /removed from this OpenCode version/,
  "a call to the restored gone tool fails instead of running the carrier tool",
)
assert.doesNotThrow(
  () => ctxUp.hooks["tool:execute.before"]({ sessionID: "ses_upgrade", tool: "read", input: {} }),
  "the carrier's own tool still runs",
)
// After a service restart the guard reads the persisted list before the next context hook.
const ctxUpRestart = fakeCtx({})
await plugin.setup(ctxUpRestart)
assert.throws(
  () => ctxUpRestart.hooks["tool:execute.before"]({ sessionID: "ses_upgrade", tool: "bash", input: {} }),
  /removed from this OpenCode version/,
  "the guard survives a restart",
)

// --- 8. cleanup disposes the registration --------------------------------
await cleanup()
assert.equal(ctx.hooks.context, undefined, "cleanup disposes the hook")
assert.equal(ctx.hooks["tool:execute.before"], undefined, "cleanup disposes the tool guard")

fs.rmSync(dir, { recursive: true, force: true })
console.log("ok v2")
