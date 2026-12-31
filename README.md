# opencode-consistent

[![ci](https://github.com/NguyenPhan2810/opencode-consistent/actions/workflows/ci.yml/badge.svg)](https://github.com/NguyenPhan2810/opencode-consistent/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/opencode-consistent.svg)](https://www.npmjs.com/package/opencode-consistent)
[![license](https://img.shields.io/npm/l/opencode-consistent.svg)](LICENSE)

**Stop paying for prefill.** OpenCode rebuilds the system prompt every turn — date,
AGENTS.md, skills, MCP prose, tool schemas. The moment any of it shifts, the engine's prefix
cache misses and it recomputes the *entire* prompt: minutes of prefill on a large session, and
it happens on `/compact` too. This plugin freezes the head, so the cache keeps hitting.

Measured on a DeepSeek-V4.1 cluster: a **643,411-token `/compact` resumed 641,024
tokens from cache** and computed 2,387 — instead of prefilling from zero. A tool appearing,
disappearing, or changing its definition mid-session no longer costs the whole conversation
either.

It is not an engine patch: the client is the only place that can stop moving the head.

## OpenCode V2 (2.x) — the entry that matters now

V2 removed `experimental.chat.system.transform` and **drops a configured path that
is a file** (`configured plugin path must be a directory`). The old
`file://…/index.js` entry stopped loading from 2.x on.

The package works as an npm plugin; the simplest V2 config names it directly and
lets OpenCode install it:

```json
{
  "plugins": ["opencode-consistent"]
}
```

A local checkout is a path, and a path must point at the **directory** (not
`index.js`):

```json
{
  "plugins": ["file:///home/<you>/dev/opencode-consistent"]
}
```

`v2.js` holds the V2 hooks behind the same `index.js` entrypoint. It registers
`ctx.session.hook("context")` and rewrites `event.system` (the
assembled SystemPart[] for the outgoing call) so the head of the prompt is
byte-identical to the session's first turn. Snapshot is one JSON per session under
`~/.local/state/opencode/consistent/` (or `$XDG_STATE_HOME/opencode/consistent/`),
so a resumed session — even across an OpenCode service restart — keeps the head it
was stored under.

Options (V2 entry object; `freeze` and `mcpWaitMs` also read env):

| Option | Default | Meaning |
|---|---|---|
| `freeze` | `all` | `all` = env + AGENTS + skills + MCP prose frozen; `date` = the system head stays live except `Today's date` (tools still follow `freezeTools`) |
| `freezeTools` | `true` | hold the tool block still: a tool that appears *after* the snapshot is dropped, one that disappears is put back from the snapshot's stored definitions, and one whose description or schema changes is restored to the stored shape. The block keeps the snapshot's order too. A call to a tool that has gone away now fails at the tool instead of costing a full re-prefill. Works on OpenCode 2.7.0, which drops a removed tool if the hook inserts a fresh definition (see below). Snapshots made before 0.6.4 have ids only, so definition changes and removals are a no-op for them until the next session. |
| `mcpWaitMs` | `5000` | wait for MCP servers to settle before the first snapshot (only the first turn); V1 defaults to `15000` |

V2 options live on the entry object; the V1 tuple form does not apply:

```json
{
  "plugins": [
    { "package": "opencode-consistent", "options": { "freezeTools": false } }
  ]
}
```

### Changed tool definitions

A tool id can stay the same while its definition moves. The real case: `subagent`'s description
embeds the available-subagent list, so adding or removing an agent rewrites that schema near the end
of the head. On 2026-12-05, adding a temporary `local-small` agent moved the block at 20,480 tokens;
the engine could not match anything past the head and re-prefilled **143,941 tokens** of a 164k
session. Deleting the agent moved it back and the old chain became valid again.

`freezeTools` compares each known tool's `description` and input schema against the snapshot and
restores the stored shape when they differ — in place, keeping the live handler. The outgoing head
is byte-identical, so the cached chain survives. The log names the tool before the engine pays:

```
restore v2 session=ses_… tools_changed=1 tools_defs_restored=1 tools_changed_ids=subagent
```

Trade-off: the model sees the schema as it was at session start; if the live tool really changed,
the call fails at the tool (same as a removed tool). Set `freezeTools: false` if a session must
always see live definitions.

### Tool removed by an OpenCode upgrade

OpenCode 2.7.0 removed the built-in `webfetch` tool. A session that started before the upgrade
still has `webfetch` in its frozen head, so dropping it moves the tool block and re-prefills the whole
conversation. `freezeTools` already restores it from the snapshot, but OpenCode 2.7.0's
`model-request` matches hook tool definitions back to live tools by object identity (or live tool
name) and silently drops a restored tool whose name no longer exists upstream.

The plugin now lends the restored definition the identity object of a live definition (moving that
live tool to a fresh object, which still resolves by its live name) and rejects execution of the
restored name with a `Tool.Error` via a `ctx.tool.hook("execute.before")` guard, so the call fails
at the tool instead of running the carrier's handler. The restored names are logged as
`tools_readded_ids=…` and saved in the session snapshot as `missingTools` so the guard survives a
service restart. New sessions adopt whatever tools the running OpenCode provides; existing sessions
keep the tool block they were cached under.

### Compaction

A compaction request does **not** pass through the `context` hook, so without this plugin its system
block goes out live rather than frozen and the request rewrites the head — the engine then resumes
only a head-sized tail (`cache.read` 0–20,480 on 400 k–800 k prompts) and prefills the rest.

The plugin registers `session.hook("compaction", …)` and freezes the head there exactly as it does for
`context`: system parts restored from the session snapshot, and the tool block held in **both**
directions. The compaction request then shares the session's prefix, so only the instruction and the
messages since the last turn are computed and the summary is decoded.

Measured on a real manual compaction (2026-11-08, `ses_e44304e3`): `input` 3,234, `cache.read`
137,216 — identical to the preceding normal turn (`input` 2,039, `cache.read` 137,216) — against
579,597 → 0 before the fix. The plugin log line is `compaction session=… head restored=… mismatch=…
tools_added=… tools_dropped=… tools_readded=… tools_readded_ids=… tools_defs_restored=… tools_changed_ids=…`.

The conversation itself is only re-rendered upstream when it does **not** fit the model window; when
that happens the request carries a transcript, not the messages. `rewriteCompaction` (default `false`)
then substitutes the real messages captured from the previous turns; on an ordinary compaction it is a
no-op, and the log's `rendered=0` shows that.

| Option | Default | Meaning |
|---|---|---|
| `compactionMaxMb` | `16` | Cap on the conversation kept per session when `rewriteCompaction` is on; past it, no capture and no rewrite. `0` disables capture. |
| `rewriteCompaction` | `false` | Only acts when a rendered transcript appears (conversation over the window); a no-op otherwise. The conversation is only captured when this is on. |

With `rewriteCompaction` off (the default), snapshots hold only the frozen head
and tool definitions, not the conversation.

### Images

Images are another prefix breaker that the plugin cannot freeze. OpenCode's `boundImages`
keeps the inline image payload under a **25 MiB trigger** and, when it passes, replaces the
oldest images with a text note until the kept payload reaches **15 MiB**. Every move
rewrites the prompt from the first dropped image — on a 350k-token screenshot session
that is a full re-prefill.

The plugin cannot veto `boundImages` (it runs after the context hook), but it names the move
in the log before the engine pays for it:

```
WARN image budget cut moved session=ses_… cut=8->21 images=23 inline_mb=36.9 kept_mb=9.7
first=coc_after_switch.png — prefix changes at that image; expect a full re-prefill.
set media.image { auto_resize: true, max_width: 1024, max_height: 1024,
max_base64_bytes: 262144 } for screenshots (1600/786432 or 1930/1048576 for fine text)
```

It does **not** change your image settings: the right limit depends on the task. A screenshot
preset that keeps text and objects readable is ~0.5 MP / ~150 KB per image:

```jsonc
{
  "media": {
    "image": {
      "auto_resize": true,
      "max_width": 1024,
      "max_height": 1024,
      "max_base64_bytes": 262144
    }
  }
}
```

The model's vision encoder caps at 1024 tokens per image, one token per 42×42 px (~1.8 MP);
more pixels are discarded, fewer lose detail. The `min_pixels` floor is ~0.3 MP.

Env fallbacks: `OPENCODE_CONSISTENT_FREEZE`, `OPENCODE_CONSISTENT_MCP_WAIT_MS`.

Trade-off, stated plainly: with `freeze=all`, editing `AGENTS.md` or installing a
skill mid-session does not reach that session; the next session gets it. That is
the price of a stable prefix, and it is the same choice upstream made in #48777
(they freeze env/instructions/MCP per session).

Every turn writes one line to `~/.local/state/opencode/opencode-consistent.log`
(or `$XDG_STATE_HOME/opencode/opencode-consistent.log` when set)
with the system digest and a per-part diff (`env`, `agents`, `skills`, `mcp`,
`other`), plus `tools_added`, `tools_dropped`, `tools_readded`, `tools_readded_ids`, `tools_defs_restored`,
and `tools_changed_ids`. When a cache miss happens, that line names the component
that moved instead of leaving it to forensics.

## V1 (1.18.x)

OpenCode rebuilds the system prompt on every turn. In 1.18.27 the `<env>` block is cwd, worktree, git yes/no, platform, and `Today's date: ${new Date().toDateString()}`. Prefix caches hash from token 0, so when the calendar rolls the whole session misses.

AGENTS.md, MCP instructions, and the skill list are re-read from disk. If you did not edit them, a restart already sends the same bytes. This plugin does **not** freeze those, so a mid-session edit still reaches the model (and correctly misses the old prefix).

The other restart miss is MCP **tools**, which are not in the system string. They sit after the built-in tool schemas. If those servers are still connecting, vLLM hashes builtins only (1,792 tokens = 7×256 blocks) and prefills the rest.

This plugin:

1. **Pins `Today's date`** on the first real turn of a `sessionID` and rewrites just that field later, including after quit/reopen.
2. **Waits** in `chat.message` until the same MCP servers are `connected` (or have finished failing) so `SessionTools.resolve` includes the same tool block.

Upstream: [#32622](https://github.com/anomalyco/opencode/issues/32622) (date in the cached prefix, closed not-planned), [#29672](https://github.com/anomalyco/opencode/issues/29672), [PR #29949](https://github.com/anomalyco/opencode/pull/29949) (move env to the tail, not default as of 1.18.27).

## Install

Published on npm as `opencode-consistent`. On V2, name the package and let OpenCode
install it (pin with `opencode-consistent@0.7.3` if you want an exact version):

```json
{
  "plugins": ["opencode-consistent"]
}
```

For a local checkout, point at its directory — a path must be a directory, not a file:

```json
{
  "plugins": ["file:///home/<you>/dev/opencode-consistent"]
}
```

If you prefer the package inside the config directory, install it there and point at
that directory:

```bash
cd ~/.config/opencode && npm i opencode-consistent
```

```json
{
  "plugins": ["file:///home/<you>/.config/opencode/node_modules/opencode-consistent"]
}
```

On V1, name the package instead and put it **last** in the list:

```json
{
  "plugin": ["opencode-consistent"]
}
```

Optional V1 wait budget (milliseconds). Default `15000` (V2 defaults to `5000`). `0` polls once and does not block.

```json
{
  "plugin": [
    ["opencode-consistent", { "mcpWaitMs": 20000 }]
  ]
}
```

Same value via `OPENCODE_CONSISTENT_MCP_WAIT_MS`. Restart OpenCode. Plugins load at process start.

## What it freezes

`Today's date` per `sessionID`, on disk under `~/.local/state/opencode/consistent/`.

The list of MCP server names that were `connected` when that date was first pinned. Later turns wait until those names are `connected` again.

Title-generation has no date line. Those calls are ignored.

## What it does not freeze

AGENTS.md, cwd, skills, MCP instruction prose. Change them and the next turn is live — and a new prefix hash.

Tool JSON schemas. The plugin cannot inject a missing MCP tool. If a server is still down after `mcpWaitMs`, or it advertises different tools, the hash still misses after the built-in set.

`/compact` still rewrites history.

## Debug

Logging is **on by default**. Writes `~/.local/state/opencode/opencode-consistent.log` with `wait ok|timeout` and each `snapshot` / `restore`.

Each system-transform line has:

- `sha=` current full system digest (12 hex)
- `snap=` first-turn digest for this `sessionID` (pinned on disk)
- `prev=` previous turn
- `vs_snap=` / `vs_last=` which buckets moved (`env`, `agents`, `skills`, `mcp`, `other`)
- per-bucket digests: `env=` `agents=` `skills=` `mcp=` `other=` (`-` if that bucket was empty)

`sha` is allowed to move when AGENTS.md, skills, or MCP prose change; the date field stays pinned. `vs_snap=mcp` on an overnight resume means the MCP instruction block changed, not the calendar.

When the runtime assembles the head as one merged system part (the usual V2
shape), the buckets collapse into `env`/`other`; the digest still shows that the
head moved, but it cannot name AGENTS.md, skills, and MCP prose separately.

```bash
OPENCODE_CONSISTENT_LOG=0 opencode   # disable
```

Restart OpenCode after a plugin edit. Plugins load at process start.

## Releasing

Push a `v*` tag whose name matches `version` in `package.json`. The release
workflow runs the tests, publishes to npm with provenance, and attaches the
packed tarball to the GitHub release.

## License

MIT
