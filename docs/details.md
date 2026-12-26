# illuminate: the details

The [README](../README.md) covers what illuminate does, installing it and using it. This page is the rest: how it runs
inside each agent, the command-line version, and how it's built.

- [How it runs in Claude Code](#how-it-runs-in-claude-code)
- [How it runs in Codex](#how-it-runs-in-codex)
- [Without the plugin](#without-the-plugin)
- [Use it from the command line (API key)](#use-it-from-the-command-line-api-key)
- [Screens on the map](#screens-on-the-map)
- [How it works](#how-it-works)
- [Packages](#packages)
- [Development](#development)

## How it runs in Claude Code

illuminate runs as an MCP server in Claude Code: your session does the reading and writing, and illuminate checks every
claim and draws the map. Questions you ask on the map go to that same session, and the answers come back to the map.

Once a map is ready, Claude keeps one `illuminate_listen` call open: after two minutes Claude Code moves it to the
background and gives you your terminal back, and when you ask on the map it wakes the session with your question. The
session has to stay open for that. Every 25 minutes or so the call returns and Claude quietly starts another (Claude
Code drops a call that has been quiet for 30 minutes); after about two hours with no questions, illuminate stops
listening. If a question on the map says Claude Code isn't listening, tell Claude "listen to illuminate". To skip
approving each illuminate tool call, allow its tools when Claude Code asks (`mcp__plugin_illuminate_illuminate__*` from
the plugin, `mcp__illuminate__*` otherwise).

Moving long tool calls to the background is on by default; if you've turned it off (`CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS=0`),
listening holds your terminal until you ask on the map. Starting Claude Code with
`--dangerously-load-development-channels server:illuminate` is optional: it also pushes questions into the session
when nothing is listening.

Differences from the CLI: Claude works with your session's own tools and permissions, so the read-only tools and the
secret-file guard of the Agent SDK session aren't enforced, only asked for. Everything shown still passes the checker,
and fixes are still applied by illuminate only after you approve them.

## How it runs in Codex

As in Claude Code, your Codex session does the reading and writing, and illuminate checks every claim and draws the map.

Ask for a map in the chat, for example “Map what happens when a user signs up.” illuminate opens your default browser,
and Codex gives you the link in case the tab didn't appear.

Select a box or arrow, type your question on the map, and press Send. illuminate queues a turn in the chat that most
recently opened or made a map, and the checked answer appears on the map. If Codex is busy, the question waits until
its current turn finishes; if the page keeps waiting, say “carry on with illuminate” in that chat. You can also ask in
the Codex chat (select a box or a walkthrough step first to ask about it), and Codex posts the checked reply there.

Asking on the map needs Codex 0.149.0 or later (check with `codex --version`). With an older Codex, the map says so,
and you ask about it in the Codex chat until you update.

Differences from Claude Code:
- Codex cuts off a tool call after a minute by default (`tool_timeout_sec`), so illuminate's calls return within about 40
  seconds and Codex picks up where it left off. Long requests come in parts.
- illuminate's tools say they change nothing outside `.illuminate/` and reach nothing beyond this machine, so Codex
  doesn't ask before each one.
- The map's link carries illuminate's access token, so it ends up in your Codex chat history. It only works on your
  machine, and only while illuminate is running.
- As in Claude Code, read-only and the secret-file guard are instructions to Codex, not enforced. Everything shown still
  passes the checker, and fixes are applied only after you approve them.

## Without the plugin

Add illuminate as an MCP server yourself:

```
# Claude Code
claude mcp add --scope user illuminate -- npx -y @johnz4021/illuminate@latest channel

# Codex
codex mcp add illuminate -- npx -y @johnz4021/illuminate@latest channel
```

`@latest` makes npx look for the newest version each time your agent starts illuminate, so restarting it updates
illuminate; without it, npx can keep running the one it downloaded first. Without the plugin there's no
`/illuminate` skill: ask for a map in the chat, for example “Map what happens when a user signs up.”

From a checkout of this repo instead (for working on illuminate):

```
npm i && npm run build
claude mcp add --scope user illuminate -- node "$PWD/packages/server/bin/illuminate.mjs" channel
```

### The skill on its own

`plugin/skills/illuminate/SKILL.md` is a skill in the standard `SKILL.md` format (the plugin installs it in Claude
Code). Copy the `illuminate` folder into `.claude/skills/` (Claude Code), `.agents/skills/` (Codex, Gemini CLI) or
`.cursor/skills/` (Cursor). Your agent then runs illuminate when you ask how something works, and hands you the link.

## Use it from the command line (API key)

```
npm i
npm run build                                              # the viewer
npm run illume -- "What happens when a user signs up?" --repo /path/to/your/repo
```

It prints a link (`http://127.0.0.1:4317/m/<id>?t=<token>`) and opens it. illuminate stops on its own about 30 seconds after
you close its last tab (never while Claude is working), or when you press Stop illuminate on the page. Maps are saved in the target repo under
`.illuminate/maps/`; commit them to share. Other commands:

```
npm run illume -- open --repo <dir>            # maps already made in that repo
npm run illume -- check <map-id> --repo <dir>  # re-check a saved map against the code (exit 1 if a claim fails)
npm run illume -- compile --repo <dir>         # build its Swift, C, C++, Objective-C or Metal, so the compiler settles calls the code alone can't
```

`compile` runs the project's own build scripts, like any build. It picks the likeliest Swift package, Xcode scheme,
CMake project or `compile_commands.json` (at the top of the repo or in `build/`; most C and C++ build tools can write
one); choose another with `--project <path>` and `--scheme <name>`. It needs Xcode, or swift.org's toolchain on Linux,
for C and C++ too. Without `--project` or `--scheme` it also checks any Metal shaders, if Xcode's Metal compiler (a
separate download) is installed; `--project '*.metal'` checks only the shaders. The page offers the same on an arrow the compiler could settle.
Builds go in `~/.cache/illuminate/builds/`, which is safe to delete, and never in your repo.

Options: `--port <n>` (default 4317), `--no-open`, `--model <id>` (default `claude-opus-5-5`, or `ILLUMINATE_MODEL`).

The published package runs the CLI too, but leaves out the Agent SDK it needs to call Claude on its own (it brings a
whole Claude Code binary, about 250 MB, which the plugin doesn't need). Install the two together:
`npm i -g @johnz4021/illuminate @anthropic-ai/claude-agent-sdk@0.3.296`, then `illume "<question>"`. A checkout
already has it.

Claude access: an `ANTHROPIC_API_KEY` (a logged-in Claude Code also works for your own use, but don't hand illuminate to
others that way: Anthropic doesn't allow products on the Agent SDK to use people's claude.ai sign-in). To keep the key in a file,
`cp .env.example .env` at the root of this checkout and fill it in; the CLI loads it, and your shell's variables win.

To put `illuminate` on your PATH: `npm link -w @illuminate/server`.

### Try it without a model

```
npm run preview
```

The real server and viewer on a throwaway copy of the care-app fixture, with a scripted stand-in for Claude. Nothing
is sent anywhere. Useful for UI work and demos.

## Screens on the map

When a flow starts from something you can see (a button, a form), Claude can put a picture of that screen on the box,
with the button marked. It decides case by case; backend-only maps get none. The usual picture is a wireframe of the
whole page, drawn from the code: its parts (top bar, sidebar, main area) with the one the step is about marked.
Nothing has to be running for that. illuminate checks that each part really belongs to the page and that its text is
in the code; where the parts sit is Claude's reading, so the wireframe says it is approximate. If your app is already
running on localhost, or the repo has an HTML file, illuminate can screenshot it instead with the Chrome you already
have, in a clean profile (pages behind a login show their login page, and Claude then falls back). illuminate never starts your app, and a screen is only shown if the checker
can tie it to the code. Screenshots are saved under `.illuminate/screens/`.

## How it works

What happens behind every map:

1. **Make a map.** A deterministic scan gives Claude a head start (entry points, routes, which requests hit which
   routes, which tables are written). Claude explores with Read/Grep/Glob only and returns the map in a fixed format.
2. **Check every claim.** `check()` re-reads each cited line, verifies calls, requests and imports against code facts,
   and re-runs the search behind every "nothing does X". Claude gets up to two rounds to fix what didn't hold. Anything
   still unconfirmed is shown with a "?", never hidden. In Swift, C, C++ and Objective-C, a call that can't be followed for
   certain is matched by its name and arguments on the cited line, and selecting its arrow says so; every call between
   Swift and Objective-C or C is one of these. You can then have the compiler settle it: illuminate shows what it would
   build, builds only if you say so, and checks the map again with what the compiler found, for as long as those files
   stay as they were compiled. Metal shaders are read too, in `.metal` files and in strings; the app says which one the GPU
   runs by its name in quotes, so that arrow is matched by name as well. An app hands a shader its buffers and textures by
   number. Where the code shows for certain which shader runs, the bubble warns of a number the shader uses and the app
   never sets; no warning means either that none is missing or that the code leaves it open. The Metal compiler can
   confirm calls between shaders: it
   only reads them, and runs none of the project's code. The check proves each part is real code; it
   doesn't prove the map covers everything, and each gap shows the search behind it so you can judge that yourself.
3. **Explore.** The viewer draws areas, steps, labeled arrows and red dashed gaps, with a walkthrough Claude wrote. Select
   anything and ask, as a conversation: replies are short and lead with the answer, and the map does the explaining (each reply
   lights up what it's about). Claude explores further when the map isn't enough; what it finds is drawn only if it
   passes the checker. When the question is about the code itself ("what's in this payload?"), the answer comes with
   the lines that show it, each with a note, folded away under the reply until you open them.
4. **Fix from the map.** Ask for a change and Claude proposes a fix, drawn as a green dashed arrow next to the exact diff.
   Nothing changes until you approve. Then illuminate writes exactly that change (refusing if the files changed since),
   re-checks the map, and offers Undo.

## Packages

| Package | What it does |
| --- | --- |
| `@illuminate/facts` | What the code says, read deterministically: imports, symbols, calls, routes, table reads and writes, fetch → route links. TS/JS via oxc; Python, Go, Swift, C, C++, Objective-C and Metal via tree-sitter. Carried over from the hackathon harness with its tests. |
| `@illuminate/core` | The map format (`parseMap`), the checker (`check`), map edits, and read-only repo access that never reads secrets. |
| `@illuminate/server` | The Claude map maker and explainer (Agent SDK, read-only tools, secret guard), fixes, the local HTTP/WebSocket server, and the `illume` CLI. |
| `@illuminate/viewer` | The React Flow + ELK viewer: the map, walkthrough, answers, fixes and the input bar. |

## Development

```
npm test           # every package (no model calls; Claude is scripted in tests)
npm run typecheck
npm run build      # the viewer bundle the server serves
```

To test Codex delivery from a built checkout: `node scripts/test-codex-queue.mjs /path/to/codex`. It runs a local Codex
app-server in a temporary home with a scripted model, submits a question through the viewer's HTTP endpoint, and checks
that the queued turn reaches the model and the checked answer is saved.

`packages/core/test/fixtures/care-app` is the reference app: staff convert a patient, the app announces it, nothing
listens, so the welcome email never goes out. `care-app.map.json` is the map of that question.
