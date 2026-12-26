# <img src="docs/images/logo.svg" alt="" width="34" align="center"> illuminate

Ask Claude Code or Codex how your code works and get a map you can point at. Your agent reads the repo and draws the
answer as boxes and arrows in your browser. A plain program then checks every box and arrow against the real code before
you see it, so the map can't show something that isn't there.

Useful when you're in code you didn't write: a repo you've just joined, a part of the app nobody remembers, or what your
agent just changed.

![A map of what happens when a patient converts, with the missing connection marked in red](docs/images/arch.png)

*A real map of a small demo app (a clinic's patient system). The red dashed arrow is a bug illuminate found: the app
announces that a patient converted, and nothing is listening, so the welcome email never goes out.*

[Install](#install) it in Claude Code or Codex, then [use it](#use-it).

## What you can ask

Each of these is a question you'd ask illuminate ([how to call it](#use-it)). The screenshots are real maps of the
demo app above.

### 1. How something works

> What happens when a patient converts? Does the welcome email go out?

Your agent follows the flow from where it starts to where it ends, across files. If something on the way should
connect and doesn't, the map shows it as a red dashed arrow, with the search that proves nothing is there. That is the
map at the top of this page.

### 2. What a change did

> What did you just change?

The map shows the code as it is now, compared with a commit (the last one, unless you name another). New is green,
different is amber, and deleted is struck through in red. illuminate works those out itself from the two versions, and
a switch shows the code before, after, or both.

![A map of a change: a new listener in green, joined to the steps that were already there](docs/images/change.png)

Good for reading what an agent did after a long task. It compares with a commit, so work you hadn't committed before
the task counts as changed too.

### 3. A user journey

> Show me the user journey: what does staff go through to convert a patient?

Asked what a person sees or does, your agent draws screens, actions and choices, with no code on the boxes. The main
path runs left to right, and the other ways through branch off below it, each in its own colour. A screen can show a
wireframe of its page, drawn from the code. Nothing has to be running.

![A user journey: the main path across the top, three coloured branches below it](docs/images/journey.png)

When the answer is parties taking turns (a login through Google, a payment and its webhook), you get a timeline
instead: a lane for each party, and the steps in the order they happen.

### 4. A change before it's made

> How would we send the welcome email right away when a patient converts? Show me a plan.

The code as it is, checked, with the proposal on top in violet. Nothing is edited. After the change is built, reopen
the map and illuminate marks which proposed parts are now in the code.

![A proposal drawn in violet on top of the code as it is](docs/images/plan.png)

## Install

You need Claude Code (2.1.275 or later) or Codex, and Node 20.19 or later. There's no API key to set up: illuminate
uses your agent's own session and sign-in.

On Linux, checking C, C++ or Objective-C calls with the compiler also needs clang and its library, `libclang`
(Ubuntu: `sudo apt install clang libclang-dev`). Swift isn't needed for it.

**Have your agent install it.** Paste this into Claude Code or Codex:

```
Install illuminate for me by following https://raw.githubusercontent.com/johnz4021/illuminate/main/INSTALL.md
```

**Or install it yourself**, in a terminal:

```
# Claude Code
claude plugin install illuminate --marketplace johnz4021/illuminate

# Codex
codex plugin marketplace add johnz4021/illuminate
codex plugin add illuminate@illuminate
```

Then restart your agent. If something goes wrong, see [If it doesn't work](INSTALL.md#if-it-doesnt-work).

## Use it

Call illuminate by name with your question, in any repo:

| Where | Type |
| --- | --- |
| Claude Code | `/illuminate what happens when a user signs up?` |
| Codex app | `@`, choose **illuminate**, then your question |
| Codex CLI | `$illuminate what happens when a user signs up?` (or pick it from `/skills`) |

A map opens in your browser after about a minute. In Claude Code, `/illuminate` on its own suggests what to map in
this repo. In Codex, asking on the map needs Codex 0.149.0 or later (`codex --version`); with an older one, the map
says so and you ask in the Codex chat instead.

## On the map

- **The walkthrough starts on its own** the first time you open a map: an overview that answers your question, then
  a few stops through the map. Take it again from the bar at the bottom.
- **Click any box or arrow** to see what it does and the code behind it, with a link that opens the file in your editor.
- **Ask a follow-up** in the box at the bottom, or select a box, arrow or area first and ask about that. You always get
  an answer, with the part of the map it's about lit up. When seeing it helps, your agent also draws on the map (a few
  boxes, checked like the rest, and hideable) or traces one way through it ("what if the payment fails?").
- **Go inside a box.** A box or area with enough code behind it offers **Draw what's inside**: a map of its own that
  you zoom into, with the arrows in and out of it at its edges. Esc goes back out.
- **Show a box's variations.** When a box stands for several like things (its agents, kinds of request, plans), its
  bubble offers **Show variations**, or ask about them in your own words. The box becomes a frame around them, with an
  arrow of their own only where one differs, and **Ask again** redraws them. Click a way in the "Ways through" key to
  see only that way.
- **Branch off into a new map.** When a question belongs to another part of the app, the answer comes with a button for
  a map of its own (or for a saved map that still matches the code). You can also ask for "a new map of…", name the
  kind you want ("as a user journey", "as a timeline"), or use **New map**. Maps made from a map sit beside it: the
  new one links back from its left edge, and the original lists it on its right edge.
- **Ask for a fix.** Your agent proposes one, drawn on the map next to the exact change. Nothing is edited until you
  approve it.

The top bar says whether the map still matches the code ("Every part is in the code").

## How it stays honest

Your agent writes the map; a plain program decides what's true. Before you see anything, illuminate re-reads every
line the map cites, checks every call and request against the code, and reruns the search behind every "nothing does
this". Anything it can't confirm is marked with a "?", never hidden. That proves each part is real code, not that the
map covers everything, so each gap shows the search behind it for you to judge.

illuminate reads your code and changes nothing, except a fix you approve. It never reads secret files (`.env`, keys),
and listens only on your own machine.

## Updating

- **Claude Code:** turn on auto-update once and it keeps illuminate current by itself: `/plugin`, then
  **Marketplaces**, **illuminate**, **Enable auto-update**, and restart Claude Code when it says "Plugin updated". Or
  update by hand (or ask Claude to), then restart: `claude plugin marketplace update illuminate` and
  `claude plugin update illuminate@illuminate`.
- **Codex:** `codex plugin marketplace upgrade`, then restart Codex.
- **Added without the plugin** (`claude mcp add` or `codex mcp add`, see
  [Without the plugin](docs/details.md#without-the-plugin)): restarting your agent gets the newest version if the
  command uses `@johnz4021/illuminate@latest`.

When a newer version is out, illuminate mentions it with your first map, at most once a day. To find out, it asks npm
for the version numbers of `@johnz4021/illuminate` and sends nothing else. Set `ILLUMINATE_NO_UPDATE_CHECK=1` to
turn that off.

## More

[docs/details.md](docs/details.md) has the rest:
- how illuminate runs inside Claude Code and Codex, and how to add it without the plugin;
- the command-line version (with an API key);
- screens on the map;
- how a map is made and checked;
- the packages and development.
