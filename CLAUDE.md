# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## illuminate

A map you can point at and ask about, for code you didn't write yourself. Read `README.md`, then `HANDOFF.md` (who it's
for, what users asked for, the decisions and why, what's next, gotchas). The design lives in the "Codemap v1 Design"
artifact (link in both).

## Rules

- **The model writes, the code decides.** Nothing reaches the screen without passing `check()` in `@illuminate/core`. A
  model never sets a claim's status; the checker computes it from the repo every time.
- **One checker, every call site.** Publishing a map, every answer, reopening a saved map, and after a fix all call the
  same `check()`. Don't fork its logic.
- **"Nothing does X" is a claim too.** Absences carry the search that proves them, and the checker reruns it.
- **A proposal is not a claim, and the map says which is which.** A box or arrow may carry `proposed` (add, change,
  remove). The checker computes where each stands from the repo (`pending` or `done`), the same way it computes every
  status; a proposed addition is the only thing on a map that cites no code, and it must connect to a box that exists.
- **What changed is computed, not claimed.** On a map of a change (`since`), the checker compares the code with that
  commit and marks what is new or different itself. The map only says which boxes and arrows were `removed`, since
  those cite code that is no longer there, and the checker confirms each against the old version.
- **Say what the check proves, and no more.** It proves every part is real code, not that the map is the whole story:
  the top bar says "Every part is in the code", and a gap shows the search behind it and how many files it covered.
- **The map format is the one-way door.** Change `packages/core/src/format.ts` deliberately, with tests. Everything
  else (generator, viewer, explainer) is replaceable behind it.
- **Read-only unless approved.** Illuminate writes to a target repo only under `.illuminate/`, and edits product code only
  after the user approves a fix previewed on the map. Claude never edits: it proposes, and `applyFix` writes exactly
  the approved change, refusing if the files changed since. Only one agent edits at a time. Building the project (to ask
  the compiler) runs its own code, so only the person starts it, on the page or with `illume compile`: never an
  agent, never by itself. The build goes in `~/.cache/illuminate/`.
- **All model calls go through one `Agent`** (`packages/server/src/agent.ts`): read-only tools, the secret guard,
  structured output. Tests inject a scripted `Agent`; `npm test` never calls a model.
- **Never read secrets.** `.env*`, keys and similar files are refused by `createRepoReader` and left out of searches.
  Paths in maps must stay inside the repo.
- **No model calls in `@illuminate/facts` or the checker.** They must be deterministic and fast.
- **Plain English in anything a person reads.** Jargon belongs in the code tab and in engineering detail.
- TypeScript strict, with `noUncheckedIndexedAccess`. Vitest. Pin dependency versions exactly.
- **Don't guess Agent SDK or Claude Code APIs** (channels, MCP Apps, hooks). Check the docs first.
- **Each agent's behaviour lives in its own file.** What differs between Claude Code and Codex (how work reaches the
  agent between turns, its tools, what it is told) is in `packages/server/src/hosts/` (`claude-code.ts`, `codex.ts`),
  and only `host.ts` tells them apart. `channel.ts` and the viewer never ask which agent is connected: the channel asks
  its host adapter, and the page is told what it needs (`asks`, `sharesSelection`). `test/hosts.test.ts` checks this.

## Commands

```
npm i
npm test             # every package, no model calls
npm run typecheck
npm run build        # viewer bundle (the server serves packages/viewer/dist)
npm run preview      # whole app with a scripted Claude, on a copy of the care-app fixture
npm run illume -- "<question>" --repo <dir>   # the real thing (uses Claude)
npm run illume -- check <map-id> --repo <dir> # re-check a saved map (exit 1 if a claim fails)
npm run illume -- compile --repo <dir>        # build its Swift, C, C++, Objective-C or Metal, so the compiler settles calls (runs its build scripts)

npm test -w @illuminate/core -- test/check.test.ts      # one file
npm test -w @illuminate/server -- -t "<test name>"      # one test by name
npm run dev -w @illuminate/viewer   # Vite on :5317, proxies /api and /ws to a server on ILLUMINATE_SERVER_PORT (4317)
```

- No build step for the TS packages: every `package.json` points `main` at `src/index.ts`, and `bin/illuminate.mjs`
  runs the CLI through tsx. Only the viewer is built, so rebuild it after viewer changes before `npm run illume`
  (`preview` rebuilds for you).
- Vitest only picks up `test/*.test.ts` (not nested). Fixture directories are excluded from each `tsconfig`.

## Context

- Packages: `facts` (deterministic code facts) → `core` (format, checker, map edits, safe repo reads) → `server`
  (maker, explainer, fixes, HTTP/WebSocket server, CLI) → `viewer` (React Flow + ELK). The viewer imports server and
  core types only (`import type`), never their runtime code.
- **This fork's `.claude-plugin/marketplace.json` runs the plugin from the checkout.** Its entry points at the repo root
  and starts `packages/server/bin/illuminate.mjs`, so a marketplace added from this folder runs the code here, after
  `npm ci` and `npm run build`. It passes `--liftoff-only` (see Swift below); if a new Node says `bad option`, take it
  out. The entry doesn't work added from GitHub (no `node_modules`) or in Codex. Upstream's entry has
  `"source": "./plugin"` and neither `skills` nor `mcpServers`; what follows describes that one.
- The agent skill is `plugin/skills/illuminate/SKILL.md`. The Claude Code plugin is `plugin/` (its MCP server runs
  `npx -y @johnz4021/illuminate@<version> channel`), listed by `.claude-plugin/marketplace.json` at the repo root.
  Codex reads the same marketplace and installs `plugin/` from `plugin/.codex-plugin/plugin.json` (`codex plugin
  marketplace add johnz4021/illuminate`, then `codex plugin add illuminate@illuminate`).
- Publishing: `npm run release` builds `release/`: server, core and facts bundled by esbuild into one file, with the
  plain-JavaScript dependencies bundled in too (their licences in `THIRD_PARTY_LICENSES`), plus the built viewer
  without source maps. Claude Code stops a plugin's server that hasn't started within 30 s, and stopping `npx`
  mid-install leaves a half-written copy it then reuses, so the first download is kept small (~3 MB): only the oxc
  parsers stay dependencies (pinned; npm picks their per-platform native build), the Python, Go, C++ and Swift grammars are
  copied in as just the six tree-sitter files used (`dist/tree-sitter`, the runtime as `.cjs`; `initTreeSitter` looks
  there first; Swift's is kept in `packages/facts/grammars`), and the Agent SDK is an optional peer (a ~250 MB Claude
  Code binary only the standalone CLI uses; `sdkAgent` loads it on first use). Bump `release/package.json`, then each
  plugin the release is for, on its own: Claude Code's is `plugin/.claude-plugin/plugin.json` (its version and its inline `npx` args), plus
  the `npx` command in INSTALL.md's "If it doesn't work" and the skill's troubleshooting step 5; Codex's is
  `plugin/.codex-plugin/plugin.json` (its version) and the `npx` args in `plugin/.codex-mcp.json` (Codex rejects an
  inline object). A plugin left out stays on the version it pins. A release for both: `cd release && npm publish
  --access public`. A release for one plugin only: publish with that plugin's tag (`--tag codex` or `--tag claude-code`,
  `releaseTag` in its `hosts/` file), so npm's `latest` stays what every plugin can update to; otherwise the update
  check tells the other plugin's users about a version their plugin doesn't run. Its own users still hear of it: the
  check goes by the newer of `latest` and their plugin's tag. If `latest` moved by mistake, `npm dist-tag add
  @johnz4021/illuminate@<previous> latest` puts it back. Publish before pushing: the plugins come from GitHub, their server from npm.
  `test/updates.test.ts` checks each plugin pins its own version.
- `@illuminate/facts` was carried over from the hackathon harness (`../Speedhacks-project/packages/core`) with its tests.
  The harness is a separate project; don't import from it or edit it from here.
- Test fixtures: `packages/facts/test/{alias-repo,fixture-py,fixture-go,fixture-swift,fixture-c,fixture-metal}` and `packages/core/test/fixtures/care-app`
  (planted missing listener). Its `.env` holds a fake key for the secret-refusal tests.

## How the pieces fit

- **Scan** (`facts/src/scan.ts`): in a git repo `listRepoFiles` is what git tracks or would track, so nothing a
  `.gitignore` names (virtual environments, build output) is read; elsewhere it walks the folder. The head start leaves
  tests and fixtures out, and in a repo with more than 150 files of functions it drops the function list: illuminate
  doesn't try to out-search Claude, it only tries not to get in the way.
- **Swift** (`facts/src/facts/swift.ts`, `swift-link.ts`): files of a module see each other without importing, so calls
  are linked by module (package manifest, XcodeGen, Xcode target folders, else one app) and by the type a method is
  called on. A call that fits several declarations stays unlinked, and so does one whose receiver only the compiler
  could type (`.init(…)` as an argument, most closures' `$0`, overloads told apart by type alone). What such a call could
  reach, by its name and arguments, goes in `FileFacts.maybe`, which only the checker reads: an arrow whose cited line
  makes such a call is confirmed with the proof `name`, and its bubble says so. A proposed call is never `done` by name,
  and on a map of a change such an arrow goes by its lines. What the grammar can't read is blanked before parsing
  (`readable`). A second overload of a name in a file carries its labels (`Oven.init(racks:)`), so the
  checker pairs overloads by signature when it compares with a commit. There is no language server (asking the compiler
  is the person's choice, see The compiler): the grammar loads with the others, and V8 optimising it the first time a Swift file is parsed takes about 450 MB for a few seconds
  (`node --liftoff-only` avoids that; the flag does nothing once Node is running).
- **C, C++ and Objective-C** (`facts/src/facts/c-family.ts`, `objc.ts`, `c-family-link.ts`): one grammar (C++) reads them
  all. Neither tree-sitter's C++ nor its Objective-C grammar reads a `.mm` file, so `readObjc` first swaps what is only
  Objective-C for C++ of the same length (`[till ring:3]` for a call), and offsets stay. Nothing runs the preprocessor:
  macros that would be misread are blanked (`plainDeclarations`), and when a file still has errors, `readable` also
  blanks attributes and reads the first side of each `#if`. A file sees what it includes, however many steps away, and a
  header also what the files that include it had included. Names leave namespaces out (`Oven.Bake`), an Objective-C
  method is its selector (`Till.ring:times:`), and a second overload carries its types (`Oven.Heat(string)`). Calls are
  linked by the written type of what they are made on. Overloads are told apart by how many arguments they take and no
  further, and templates aren't worked out: what such a call could reach goes in `maybe`, as in Swift. A declaration in a
  header carries the symbol that is its code (`SymbolFact.body`); calls lead to the code, and the checker reads the two
  as one (`bodyOf`, `partsOf` in `check.ts`), so a box may name either, and a class in a header has its methods wherever
  they are written. Compared with clang's index on open-source projects: of the calls written in leveldb 96% are linked,
  4% are a `maybe` and none are missing, and 99.6% of the links agree; AFNetworking and SDWebImage are within a few
  points of that; in template-heavy spdlog 63% are linked and 9% missing, or 43% and 29% with the fmt library it bundles.
- **Between Swift and Objective-C or C** (`facts/src/facts/swift-objc.ts`; `inC` in `swift-link.ts`, `inSwift` in
  `c-family-link.ts`): the compiler renames what one side calls on the other (`sellLoaf:` is `sell(_:)`, `bake(loaf:)` is
  `bakeWithLoaf:`). `isSelector` says whether a call and a selector can be the same by those rules, so such a call is
  always a `maybe`, never a link, looked for only where the caller's own language has nothing (or, for a delegate or
  subclass, beside what it has). It covers calls, making an object, C functions in headers, and Swift reading a property
  whose getter is written out. Not followed: names given by hand (`NS_SWIFT_NAME`, `@objc(…)`), setting a property, and
  Swift calling C++. In the two mixed open-source projects it was measured on, it finds 59 of the 93 calls the compiler
  shows between the languages; the rest are left to the compiler.
- **Metal** (`facts/src/facts/metal.ts`, `metal-link.ts`, `metal-slots.ts`): read with the C++ grammar, from `.metal`
  files, the headers they include, and strings in Swift, C++ and Objective-C that hold shaders (`holdsMetal`): the file
  is parsed again with everything but the string blanked (`onlyShader`), so a shader in a string has its real lines and
  is a symbol of the file it is in (`SymbolFact.metal`). Metal and the app's code never call each other, so they are
  linked apart: a shader in a string sees only itself. What ties the two is a string with the shader's name
  (`makeFunction(name: "bake")`, or the app's own `pipeline("bake")`): a `maybe` marked `shader`, confirmed with the
  proof `name` when the cited line has the name in quotes. Of several shaders with one name, the one in the same file is
  meant, else in what it includes, else the nearest. `metal-slots.ts` finds the buffer, texture, sampler and threadgroup
  numbers a shader uses (`[[buffer(1)]]`) that the app never sets on the encoder that runs it. That is a likely bug in the
  code, not in the map: it is shown in the arrow's bubble and told to Claude, and changes no status. A false alarm is worse
  than silence there, so it goes by what it knows: every mention of the pipeline in the file has to be one of a few plain
  kinds (`Holders`), every number written out, and everything done with the encoder one of Metal's own methods. Anywhere
  else it says nothing. Add to those kinds only what can't mean something else. A number that is set and the shader
  doesn't have does no harm, and is only told beside one that is missing. Kernels made by macros aren't read. Compared
  with the Metal compiler on MetalPetal: every one of its 298 shader functions is read. Of the 481 calls linked between
  shaders, the compiler confirms 470, contradicts none and says nothing about 11 (a struct made without a value).
- **The compiler** (`server/src/compiler.ts`, `compile-commands.ts`, `compiler-index-reader.ts`,
  `facts/src/facts/compiler-index.ts`, `core/src/compiled.ts`, `viewer/src/compiler-card.tsx`): optional, for Swift, C, C++
  and Objective-C calls the code alone can't settle. An arrow the checker marks `askCompiler` offers it in its bubble,
  which shows what would run before a second click runs it (`POST /api/compiler`, only one of the builds `buildsIn`
  lists; one at a time). It builds with `swift build` or `xcodebuild`, unsigned; for a CMake project it runs `cmake`
  alone, and for that or a `compile_commands.json` it then has clang read each file (`-fsyntax-only`, 8 at a time), which
  takes seconds where a build takes minutes. A Swift build and a Mac's clang leave the same index, in which a call from
  Swift to Objective-C has the same id on both sides; a small C program that the toolchain's own clang compiles reads it.
  Only Apple's and Swift's clang write that index, so on Linux C, C++ and Objective-C need no Swift: a second small C
  program (`libclang-reader.ts`) parses each file with `libclang` and prints the same facts, with any clang that has its
  `libclang` beside it (`clang-tools.ts`; on Ubuntu the packages `clang` and `libclang-dev`, the one thing to install). A
  Mac whose developer tools hold no Swift falls back to Homebrew's LLVM. Both programs are source in the package as text, so there is no
  native dependency. On Linux `swiftc` is asked where its toolchain is (`linuxUsr`), since swiftly puts only a launcher
  on the PATH, and `swift build`'s index is looked for in each place its build systems use (`swiftStore`). On leveldb the two give the same calls and rule out the same ones, except that `libclang` also reads
  the headers of the repo that its build names as system ones. What it says is saved per file with the
  hash of what was compiled in `~/.cache/illuminate/builds/<hash of the repo's path>/`, outside the repo so results can't
  arrive in a commit; deleting that folder only means building again. `factsFor` in `check.ts` adds it to the facts
  while the files on both ends of a call are still as compiled: a call only the compiler shows is confirmed with the
  proof `compiler`, one it says goes elsewhere is not confirmed and says where, and what the build leaves
  open stays matched by name: a call to a protocol (which type runs isn't known until then), a C, C++ or Objective-C
  function that is only handed over (`every(ring)`), and most
  calls in a C++ template (clang names what it can see there, or goes by the type the template is made for by default).
  It rules a call out only when it says what is meant at every place the caller writes that name, so not where `#if`
  left code out, in most macros, or by most names in a template; nor, by a call of a virtual method, a class that is or
  follows a template (clang doesn't say what those override); and never a C++ constructor (`std::make_shared<Oven>(3)` names only the type), an Objective-C method (any class can
  have it), or anything in a file whose build failed (`partial`): the compiler indexes code with errors in it too, without
  the calls it couldn't work out. A new overload in a third file can change what a call means without changing either end; that isn't
  noticed until the next build. On a map of a change, a call only the compiler shows goes by its lines, since only one
  version was compiled. The page checks its map again when a build ends. Building may write `Package.resolved` in the
  repo; `keepResolved` puts it back. An Xcode scheme is built without its tests, so test files stay unsettled there.
  Metal has a build of its own (`SHADERS`, `metal-shaders.ts`), offered on a map that cites shaders where Xcode has its
  Metal compiler: it reads every `.metal` file, and every shader in a string written out as a file of its own in the cache
  folder, and runs nothing of the project. What it says is saved apart (`shaders` in `calls.json`), since the app's build
  says nothing of the shaders in the same file, and settles only calls from one shader to another
  (`askCompiler: 'metal'`): no compiler knows which shader a name in quotes means. `illume compile` runs it after the
  app's build, unless `--project` or `--scheme` picks one. It reads shaders without what the project's build sets, so it
  confirms calls and never rules one out (`not` is empty). Each shader is worked out with only the files it includes
  (`includesIn`), since to the compiler functions of one name in two shaders are the same one, and nothing is saved of a shader whose `#include` could mean
  another file or that Swift fills in as it runs (`\(size)`). A shader that includes a file outside the repo or a secret
  one isn't given to it; where a macro says which file, that can't be told beforehand, so nothing is saved of it and no
  error in a file that isn't the repo's is shown. Errors in a string with no `#include <metal_…>` aren't reported: it is usually a part that the app
  puts together with others.
- **Make** (`server/src/maker.ts`): `headStart` (a `@illuminate/facts` scan, `hints.ts`) seeds the prompt, including every
  function name by file exactly as the checker knows it (`symbolIndex`) → `Agent` returns JSON against `MAP_SCHEMA` →
  `parseMap` → `check`. Unconfirmed claims get up to two repair rounds on the same session that return only changes
  (`MAP_PATCH_SCHEMA`, applied with `patchMap` in `core/src/edit.ts`), since writing the map is most of a map's time;
  a draft that can't be read at all is re-sent whole. The best-checked map wins. Prompts live in `prompts.ts`, output
  schemas in `schemas.ts`.
- **Symbol names** (`facts/src/facts/extract.ts`): functions inside functions are `outer.inner`, methods of an object a
  factory returns are `factory.member`; calls made in them belong to them (the checker's `within` treats `outer.inner`
  as part of `outer`, so maps citing the outer function still check).
- **Ask** (`explainer.ts`): one request per follow-up (`answerPrompt` in `prompts.ts`). Claude gets the map, what the
  checker found, the code around its citations (`citedExcerpts`, plain code), the conversation and the repo's other
  maps, with read-only tools, and is told to answer straight away when that is enough and to read only what is missing
  (a timing and blind-grading test found this as fast as the old map-first try and as precise as always reading; the
  old two steps answered vaguely from the map when they should have looked). A fresh session each time: the prompt
  carries the conversation. The answer always comes (`concept`); anything else is an optional extra beside it, in any
  combination: `add` (more drawn on this map, via `addToMap` in `core/src/edit.ts`, written to the same box and arrow
  rules as the map, `DRAWING_RULES` in `prompts.ts`, with a budget of a few boxes; more detail on anything already on
  the map is drawn here, never a new map), `ways`, `propose`, `fix`, `screens`, `notes`, `split` (a box drawn as its kinds,
  see Kinds of a box), and `suggest`, a map of its own
  (a different part of the app, or the whole inside of a box or area). Code decides what of it is shown: additions that
  don't pass `check` are dropped, not shown as unconfirmed; a suggestion naming a box or area the code finds `openable`
  becomes Go inside (`inside`, `insideArea`; see Inside a box), one naming a box or area too small is left out, and any
  other becomes an `offer` of a new map (or of a saved one that covers it, only while that map is still current: it
  checks clean and no file it cites changed since its commit, uncommitted work included, `stillCurrent` in `fresh.ts`;
  otherwise the same suggestion is offered as a new map), linked back through `meta.parent` when taken
  up (the boxes on this map it touches, `near`, from Claude, else the selection, else the one box the answer focuses
  on, are saved with it). Maps next to each other, not inside: any map made from another (a suggestion,
  "make a new map of…", New map while on a map) shows "Came from" on its canvas's left edge, and a map shows every map
  made from it on its right edge (`grown` in `insides`), named by the suggestion's `title`, at a size that reads at any
  zoom, styled like an inside map's edge chips (`RelatedEdges` in `submap-view.tsx`); pointing at one lights the boxes it
  starts from (`near`); a long list scrolls in place. In Codex's chat the person takes a suggestion up by asking, and
  the map Codex then starts for that exact question is taken up as the suggestion (the server's `startMap`), so it is
  linked the same way. An on-canvas doorway off the box was tried first: it shrank with the map and was missed. Going
  between them slides sideways (`goBeside` in `app.tsx`, the direction passed in sessionStorage), where an inside zooms. No
  suggestion is shown when the reply already drew on the map. Claude picks the suggestion's `kind` of map (flow, journey,
  timeline), and the person's own words win, read by code (`kinds.ts`: a kind they name, or asking for a new map, which
  then always gets one, even with something selected). People aren't asked to choose a kind (testers wouldn't know the
  words): the reply says in plain words what will be drawn, and they steer it by asking. The suggestion shows as one
  button under the reply (`SuggestLine` in `panel.tsx`), named by Claude's few-word `title` (or the question cut short):
  Open the saved map that covers it, else + New map; Claude is told not to point to other maps in its text, since the
  button does. Go inside is one button too, in the bubble and under a reply (`InsideCard`). Claude Code doesn't report what Claude read, so the answer
  says (`readCode`), only to label the reply "From the map" or "Looked in the code". The page times each job from when the server
  started it (`startedAt`, so a reload keeps counting: "Claude Code is working · 12s"), and each reply keeps how long it
  took (`ms`), shown after that label. Answers saved before this have an
  offer and no `concept`: they show the old card, with an answer in words (`wordsOnly`) as its other choice. An answer
  can draw a way through what is already on the map (a role, a case, an error path): new boxes carry its `branch`, and
  boxes and arrows already there are named in the answer's `ways`, kept on the answer and drawn only while its layer is
  shown (`visibleMap` in `state.ts`), never written into the map.
- **Viewer layout**: the top bar only says which map this is (switcher, New map, Stop) and, in words, whether it still
  matches the code ("✓ Every part is in the code", or "6 parts of this map don't match the code"), with proposals
  counted apart ("2 of 3 proposed changes done"). The dock along
  the bottom (`dock.tsx`) starts the walkthrough, and holds the question box while the conversation is closed; zoom is
  the wheel or trackpad. The walkthrough runs in a bubble on the map (`tour.tsx`), its text and buttons together; the
  panel steps aside meanwhile (unless it has an error or Claude's progress) and the camera leaves room for the bubble.
  The Conversation button still shows then: it opens the panel beside the walkthrough (`peek` in `state.ts`) without
  ending it, and the stop is fitted into the narrower map; "Show on the map" on a reply is what ends the walkthrough.
  "Ask about this step" puts the stop in the question box as a chip (removable, like a selection); a question asked with it
  starts with the step's name for Claude (`step.ts`), and the conversation shows that under the question instead.
- **Conversation** (`panel.tsx`): the panel is the conversation on a map. Each turn is the question, then the reply
  (short Markdown shaped to the question, direct answer first: the map does the explaining, and boxes carry their code), then what came with it: a
  fix, the offer of a new map, or what it added (hideable). The reply lit on the map is drawn dark; "Show on the map"
  relights an earlier one. While it's open the question box sits at its bottom (one box, never two). It opens for an
  answer, Claude's progress or an error; closed, a button in the bottom-right corner reopens it (`history.tsx`).
  It follows the newest turn (`follow.ts`): its start sits at the top, and stays there while code under replies loads,
  until the person scrolls; a Latest button brings it back when the newest turn is out of view.
  A selected box or arrow is described in a bubble beside it on the map (`bubble.tsx`, which places it in screen space
  on the side with room, keeps it above the dock, and moves the camera once if the box or bubble wouldn't fit; a grip
  on its far bottom corner resizes it, remembered in localStorage), never
  in the panel; during the walkthrough it takes the place of the walkthrough bubble until it's closed. Drag its
  left edge to resize it (`resize.tsx`, kept in localStorage); when the map area changes width, the camera keeps its
  middle in the middle. Claude gets the last six turns (`conversationSoFar` in `prompts.ts`) with every question.
  Whatever Claude writes as prose (replies, box explanations, walkthrough stops, fix summaries) is shown as Markdown
  through `markdown.tsx`: a small subset, built as React elements, never HTML strings; links open only for http(s).
  Step boxes are `NODE_W`×`NODE_H` in `layout.ts`, which must match `.step` in `styles.css`.
- **Viewer navigation** (`viewer/src/nav.ts`): moving between maps and home is in-page (`history.pushState`), and
  in-app `<a href>` clicks are taken over, so the page never reloads. A download (`download` attribute, or a `blob:`
  link, which has the page's origin too) is left to the browser, and the export's download link is never put on the
  page: taken over, it sent Export to the home page.
- **The walkthrough starts by itself** (`startsTour` in `viewer/src/toured.ts`): testers missed it and read the map
  alone, which is harder, and a one-time pointer to it didn't fix that. So it starts the first time a map opens in
  this browser (on no map whose walkthrough was taken here, kept in localStorage, `illuminate-toured`), never on
  reopening, switching maps or arriving through a box's inside. Its first stop answers the question, so the bubble
  calls it "Overview" and numbers the stops after it from 1 (`tour.tsx`). It isn't onboarding: it is each map's own
  reading order.
- **First-time hints** (`viewer/src/hint.tsx`): a small dark bubble points at a control once, ever (kept in
  localStorage, `illuminate-hints-seen`; it counts as seen as soon as it shows, and on that map stays until the
  control is used or the bubble closed). At most one at a time: when someone leaves a walkthrough that started by
  itself, one says the dock is where to take it again; the first map with versions (a change or a proposal, one hint
  for both) points at its switch once that hint is put away (MapScreen decides the order, `hintable` on MapGraph). No
  tours, no other onboarding.
- **An empty `/illuminate`** (the skill): Claude glances at the repo (git status and log, the README, saved maps) and
  asks what to map with up to four questions for this repo (AskUserQuestion in Claude Code, a short list in Codex),
  uncommitted changes first, before calling `illuminate_map`.
- **Arrow label words** (the `label` rule in `MAP_RULES`): an arrow reads as a sentence, "<from box> <label> <to box>",
  so a label says who does the next step when it isn't the box the arrow leaves ("then Alice claims", not "claims with
  secret" after a box about Bob).
- **An arrow is a handoff, not an order** (`DRAWING_RULES`, and `then` in `EVIDENCE_RULES`): an arrow means the box it
  leaves hands its result to the next, or starts it; running after it is not an arrow. Steps run from a list (or called
  in a row) are drawn from what each works from, so two that each read only the input sit side by side and both feed
  what uses them. A tester's search API (tags and a small model, both read the request, both feed ranking) was drawn
  as tags → model → ranking, and passed the check: a `then` arrow is confirmed by its cited line alone. On a stand-in
  repo run from a stage list, 3 of 3 maps chained them before this rule, 0 of 5 after.
- **Every way in, and wrappers** (`MAP_RULES`): when what they ask about can happen more than one way, Claude draws each
  way to where they meet. A wrapper gets no box of its own: it folds into the box it serves (like any step that hands
  on), and when it fills in or changes what it passes (the owner, a mode), that box's explanation says so and cites
  the wrapper's line, so its code opens with the box. Both are Claude's judgement, not checked.
- **Export** (`viewer/src/export.ts`, `export-menu.tsx`): the top bar's Export button saves the map as a picture for
  documentation: SVG or PNG (drawn from the SVG at 2×, through a `data:` URL since the page's CSP allows only those
  images), light or dark, transparent background, named after the map. It is drawn from the same layout and arrow
  paths as the page (`layoutMap`, `linkGeometry`, `placeLabels`), as the map is (what answers added included). A
  label with no room becomes a number on its arrow, listed under the picture with the arrow's two boxes; a key says
  what dotted, red dashed, purple dashed and `?` mean when the map has them; "Add each box's explanation" lists every
  box's `explain`. Ways through keep their colours (boxes, arrows, labels, and proposals on a way dashed in its colour)
  with a "Ways through" key. A journey keeps its look: screens as cards, actions as pills, choices as diamonds, stage
  names over the first box of each stage, and no code. Wireframes are left out: at documentation size they shrink past
  reading, and they are HTML. The footer says what the check proved, like the top bar ("every part is in the code", or
  how many didn't match), and when. Nothing leaves the machine: the browser saves the file. On a map with versions
  (Before / After / Both on a map of a change; Now / With the change / each option / Both on a proposal), the menu
  has a Version row set to the one on show (MapGraph reports it with `onVersion`), the picture draws that version
  (faint outlines for what isn't in it, change colours and badges, proposals' looks), says which it is under the
  picture, and the file name says it too. Which version shows what lives in `viewer/src/views.ts` (`marksIn`), used
  by the page and the export alike.
- **Choosing the layout** (`chooseLayout` and `layoutRouted` in `viewer/src/layout.ts`, `viewer/src/score.ts`,
  `viewer/src/paths.ts`): an area map is laid out three ways and drawn with the one that scores best. The candidates:
  `columns` (`layoutColumns`: each area's steps in columns, areas left to right, rings for loops; the arrows are
  curves drawn between box sides afterwards) and `routed-down` / `routed-right` (`layoutRouted`: one ELK pass with the
  areas as containers, arrows routed around boxes in straight runs, each with its own spot on its box, labels on their
  arrows with room made for them, ways in first). `score.ts` measures each the way the map draws it (the same
  `linkGeometry` and `placeLabels` the map uses): arrows under a box, arrows on top of each other, hidden labels,
  labels on boxes, crossings, long detours, and how much the map shrinks to fit a laptop's map area (1400×620), costing
  much more past 0.6 (`READABLE`), where its words can no longer be read; lower wins, ties go to the earlier candidate. A long map (one none of the three fits on a laptop without shrinking) gets a
  fourth, `chapters` (`viewer/src/chapters.ts`): the left-to-right layout's areas wrapped onto rows like lines of text,
  breaking only between areas, each row laid out by ELK on its own; the arrows between rows are routed there in
  straight runs around boxes and area titles, each with its own spot and lane (`routeAround`). It is scored like the
  rest, so it is drawn only when it reads better; nothing to click, the map is all there. All code, no model: the same
  map always gets the same layout, in ~110 ms (median; ~0.9 s for the biggest). With answer additions, the choice is made on the map as first drawn and the
  additions are fitted onto it (Layers), so it never changes. Routed points are cleaned up: ends snapped onto their
  box's side, steps under 10 px lined up, sub-pixel differences treated as straight (`cornered` would draw them as
  turns). Journeys and timelines lay themselves out as before. `layout.chosen` says which won and how each scored.
- **Gaps between areas** (`gapLabel` in `viewer/src/layout.ts`; the columns layout): the area layout tells ELK the widest label on the
  arrows between each pair of areas, so a gap with a long label widens to fit it (with a margin each side) and the rest
  stay at 120px. ELK counts a label only when it has text, and leaves 120px on both sides of it, hence the arithmetic.
- **Loops** (`loopsBack` and `loopCycle` in `viewer/src/layout.ts`): an arrow that goes back to an earlier step (by
  `timeColumns`: to a box that comes no later than its own) closes a loop. It is always dotted. On a routed layout it
  takes its route like any arrow; on the columns layout (`paths.ts` decides, for the map and the scorer alike) it is a round
  half-ellipse over two boxes in a row (or out to the right of two boxes in a column), not a straight arrow; with its
  ends a row and a column apart, an arc would drop behind the boxes between them, so it keeps its usual path, dotted. A loop of 3
  to 8 boxes in one or two areas is laid out as a ring instead (`ringsOf`: its boxes in facing columns either side of
  the gap between its areas, bowed out), and its arrows keep their usual paths, dotted where they go back. Two boxes
  going back and forth stay as they are. Of a ring's two areas, the one first in the flow goes on the left; a first
  ELK run with stand-in sizes (area order depends only on the arrows) says whether the layout would put them so anyway,
  and only if not is the arrow back left out of it, since leaving arrows out can reorder other areas. A ring stays
  one when an answer adds to the map. Selecting a loop
  arrow lights the whole round trip, and its bubble names the steps. Found by code, so the format is unchanged;
  journeys and timelines route their own arrows.
- **Pointing** (`pointAt` in `graph.tsx`): after a 150ms pause, pointing at a box or an arrow lights just that box or
  arrow; pointing at any arrow of a loop lights the whole round trip. Nothing dims, and whatever else is lit (an
  answer's path, a walkthrough stop) stays as it is. It's a `pointed` class put straight on the elements, not React
  state: changing the arrows React Flow draws rebuilds all of them, and an arrow rebuilt under the cursor makes the
  cursor blink.
- **Arrow labels** (`viewer/src/labels.ts`): once a layout is drawn, each label is checked against the boxes and the
  labels placed before it, and slides along its own arrow to the first clear spot; with none it becomes a small "⋯" pill
  (kept off boxes and other labels where it fits) that shows its words when pointed at or when the arrow is selected. A missing connection's label is placed first and never becomes a dot; area titles
  are avoided when possible. Arrows sit under boxes (`zIndexMode="manual"`: areas 0, arrows 1, boxes 3), so a line
  can pass under a box but never across its words.
- **Layers** (viewer): what each answer added (`answer.added`, and the ways it drew, `answer.ways`) can be hidden. The layout puts the original map down
  first and fits additions around it (rows below in existing areas, new areas to the right), so known boxes never move.
  On a routed layout the arrows it had keep their routes (moved down with their areas when both ends moved alike;
  otherwise drawn as curves), and the new arrows are curves.
- **Hosts** (`server/src/hosts/`): `common.ts` has the tools both agents get (`SHARED_TOOLS`) and `HostAdapter`, what
  an agent's file provides: its settings, its tools, how new work reaches it between turns (`announce`), its own tool
  calls, and what it is told at each point. `channel.ts` makes one adapter per agent and picks one per call from the
  client's name (`hostIdOf` in `host.ts`). The instructions text is one for both, since it is sent before the client is
  known: the shared part in `channel.ts`, then each agent's headed part from its file.
- **Channel** (`channel.ts`, `bridge.ts`, `hosts/claude-code.ts`; `illume channel`): illuminate as a Claude Code channel, an MCP server over
  stdio that runs the local server with a bridge `Agent`, so the user's own Claude Code session does the model work. A
  request goes to a tool call that is waiting (`illuminate_map` and `illuminate_submit` wait for what comes next, so a
  map is made in one turn). Between turns Claude keeps an `illuminate_listen` call open: Claude Code moves a call
  running past two minutes to the background and wakes the session when it returns, so questions asked on the map
  reach the session without the channel flag. Claude Code drops a call quiet for 30 minutes even while it sends
  progress, so a listening call returns after 25 minutes and Claude starts another; five quiet ones in a row (about two
  hours) and Claude is told to stop until the person asks.
  In Claude Code, only when nothing is listening is a request pushed as a channel message and fetched with `illuminate_next`. Output is
  validated with the zod schema behind each output schema (`validatorFor` in `schemas.ts`) and problems go back to
  Claude. The session's own tools are used, so read-only and the secret guard are instructions there, not enforced.
  A session started without `--dangerously-load-development-channels` drops that push without telling anyone, so a
  request nobody picks up says so on the map after 30 s and fails after 5 min (`NOT_PICKED_UP`, `NEVER_PICKED_UP`).
- **Codex** (`hosts/codex.ts`, `hosts/codex-queue.ts`, `hosts/codex-reply.ts`): Codex identifies itself as `codex-mcp-client` and opens maps in the
  default browser. The skill passes the project path and the current chat ID from `printenv CODEX_THREAD_ID`
  to `illuminate_map` or `illuminate_open`. With a paired chat, the page
  has a question box. Between turns the bridge queues a ticket in that chat. Codex claims it with
  `illuminate_next`, submits its work, and the checked answer appears on the map. Pairing later updates open
  pages over their WebSockets, keeping their URLs and running jobs. Opening or making a map from another chat on the same connection directs future page questions there.
  Chat questions work with or without pairing. A chat is paired only if its Codex is 0.149.0 or later (`QUEUE_SINCE`, read from the version Codex gives when it connects: an older chat leaves a queued turn waiting forever) and a CLI with `codex queue` is found (the Codex that started illuminate, found through its parent processes, else PATH's, else the ChatGPT app's on macOS; on Windows, each from `where.exe codex`, and since Node runs no `.cmd`, npm's `codex.cmd` as the `codex.js` it starts, through Node: `windowsCommand`). Without pairing, the page directs the person to the chat, and says why when they can change it (`whyChat`: their Codex is too old, or none new enough was found); a new-map offer there is asked for in the chat too, since nothing would pick up work started on the page. `illuminate_ask` uses the map URL or the most
  recently used map, including the selection or walkthrough step reported by the page. `chatReply` returns the
  checked answer and cited lines for Codex to post there. Fix approvals stay on the page.
  Codex has no background listening call. Tool waits return within 40 s, and requests over 28k characters
  come in parts through `illuminate_more`. `PREVIEW_AGENT=codex npm run preview` shows the unpaired page, `PREVIEW_AGENT=codex-old` the page for a Codex too old.
- **Proposals** (`Proposal` in `core/src/format.ts`, `asProposal` in `core/src/check.ts`): asked how something would
  change, Claude draws the code as it is and the change on top (`PROPOSAL_RULES` in `prompts.ts`). An addition is
  `pending` until the facts show its `symbol`, call, request or import, then `done` and simply confirmed; a change or
  removal is `pending` while its cited code is there and `done` once it isn't. So re-checking the same map after the
  agent builds the change shows what got built, with nothing stored. A proposal the code already settles when the map
  is being written (`settledProposals`) was misread: the maker sends it back and the explainer doesn't draw it. In an
  answer, new proposed boxes go in `add` and existing ones are marked through `propose`. A `then` arrow or a box with
  no `symbol` can't be detected as built and stays proposed. A sketch element may be `proposed`, and the checker drops that mark once the file has its text.
  A map with something still proposed gets a switch in its key (`PlanKey` in `graph.tsx`, `viewer/src/plan.ts`): Now
  (what is proposed is a faint shadow), With the change (what is new is solid with a "New" badge, what would go is a
  shadow), or Both (the change drawn on top, dashed: the default). When the proposals are on two or more ways through,
  each option is a view of its own, and the other option's parts are shadows. Like Before / After, nothing moves.
- **Changes** (`since` and `removed` in `core/src/format.ts`, `core/src/base.ts`, `server/src/changes.ts`,
  `CHANGE_RULES` in `prompts.ts`): asked what a change did, Claude draws the code as it is now and sets `since` to the
  commit to compare with ("HEAD" for work not committed yet). The maker pins that to a full hash (`pinned` in
  `maker.ts`), so the map shows the same change after a commit. `check()` reads the old version through git
  (`createBaseReader`: same secret and path rules, nothing checked out) and puts `change` on each claim: a box that
  names a function is `added` if the function wasn't there and `changed` if its signature or body hash differs (with
  the lines, `lineDiff`); a box that names none goes by its cited lines; an arrow is `added` when the facts didn't
  show it then, or a line that proves it is new. A `removed` box or arrow cites the code as it was, and is confirmed
  only if it checks out against the old version and is gone now. The head start lists what differs from the last
  commit, by file and function (`recentChanges`), which is how the CLI's Claude, with no shell, knows where to look.
  The comparison is with a commit, so it can't tell who made a change: uncommitted work from before a task counts
  too. The viewer draws a key on the map with a Before / After / Both switch (`ChangeKey` in `graph.tsx`): Both is
  the code now with removed parts drawn in; Before and After draw what isn't in that version as a shadow (a faint dashed outline, class `ghost`), so no box moves and the map keeps its shape. Claude is
  told to draw the unchanged steps the change plugs into, so the change reads against something.
  A changed box may carry `before` and `after` (a few words each, written by Claude): the Before and After views show
  them in place of its code line, and its bubble shows both, so the two views read differently even when nothing was
  added or removed; they are shown only on a box the checker marks changed. When a changed box does something different enough that its
  name would be wrong for the old code, Claude may also give `nameBefore`, its name then, which the Before view (page
  and export) shows as its title; most boxes leave it out. A box that names no function is new when
  none of its cited lines were there and none of the new ones is inside a function the commit had (`inOldCode`), so
  new code in an old file is "added", not "changed". `since` is pinned to where the work started (`forkPoint`: the
  commit itself when it comes before HEAD, where this branch left it for another branch, so "main" works for a pull
  request even after main moves on).
  `npm run preview` makes a change to its copy and maps it for a question with "changed" in it.
- **Journeys** (`JOURNEY_RULES` in `prompts.ts`, `view: 'journey'` in the format, `layoutJourney` in `viewer/src/layout.ts`,
  `JourneyNode` in `graph.tsx`): asked what a person sees or goes through, Claude draws only screens, actions and
  choices (`kind`: `screen`, `action`, `choice`), with whatever runs behind a screen folded into one arrow. Every box
  and arrow still cites code and is checked the same. The viewer draws it as a user flow: one line left to right, no
  area boxes (a stage's name sits over its first box), a diamond for a choice, a pill for an action, and no code on
  the boxes (select one to see it). A journey is one main path with branches: a box or arrow off the main path names
  its `branch` in the person's words (none = main path; drawing only, the checker ignores it). With any branch,
  `layoutBranches` puts the main path on one straight line that never wraps, each branch below the step it leaves
  from (starting halfway to the next step, so arrows from later steps pass between its boxes), stacked without
  overlapping, and works out every arrow's path (`routes`). Branches get one of five colours (`journey.css`) in the
  order they leave the main path, with a key at the top left under the change key. Without branches the old layout
  is used unchanged. `npm run preview` returns the journey fixture (`care-app.journey.json`, three branches) for a
  question with "journey" or "go through" in it, or set `PREVIEW_QUESTION`.
- **Ways through** (`BRANCH_RULES` in `prompts.ts`, `branch` in the format, `branchNames` in `viewer/src/layout.ts`,
  `BranchKey` in `graph.tsx`): any map, not only a journey, can name the ways through it on their boxes and arrows (two
  ways in that meet later, an error path, the options of a change to compare: "A: …", "B: …"); what the ways share
  carries none. Drawing only, the checker ignores it. Each way gets one of five colours (`journey.css`) and the key
  says "Shared" for the rest ("Main path" on a journey). A journey also places its branches (`layoutBranches`); every
  other layout leaves positions alone and only names them for the key. A proposed box on a way keeps its dashed look
  and badge, in that way's colour, so options can be told apart. Clicking a way in the key shows it alone: the other ways
  go faint as shadows (ghost `off` in `views.ts`, so nothing moves) and what they share stays; clicking it again shows
  them all, and pointing at one lights its path (`BranchKey` in `graph.tsx`). The export draws what is shown. It began
  as a switch per way, for comparing a plan's options, but people mostly want to see one path, which took clicking every
  other one.
- **Inside a box** (`core/src/inside.ts`, `insideSection` in `prompts.ts`, `POST /api/maps/<id>/inside`,
  `viewer/src/submap.ts`, `submap-view.tsx`): a box, or a whole area, can open into a map of its own inside. An area's
  title is a button that selects it (`areas` in the selection, a chip in the question box); it opens when its boxes
  (two or more) reach enough together (`openableAreas`), is saved with `meta.parent.area`, and its edge arrows are the
  ones that cross its border. The inside map's question is the one they typed, if they asked in words, else written
  from the box. Clicking "Draw what's inside" is the person's call; what the map looks like is Claude's (the kind
  picked when it was offered goes to the maker, `kindSection`; from the button, the maker decides). Once drawn, an
  inside is reused whatever is asked: questions go on the inside map itself. Which boxes can is code,
  never a model (`openable`): the box's function (its `symbol`, or the one around its first cited line) followed a
  couple of calls deep through the call facts, counting functions of 5+ lines not already on the map; 3 or more, or a
  function of 40+ lines itself, and it opens. Measured on the saved maps, that is about 6 boxes in 10 of an overview
  map, so a box that can open says so only in its bubble ("Draw what's inside", about a minute); the person clicks,
  never the model. The server makes it like any map, with a question written from the box (`insideQuestion`) and a
  section saying where it starts and ends on the outer map, its code, and what it calls; it is saved with
  `meta.parent.box` (no format change), and each map's payload says which boxes open, which insides are drawn and
  which are being drawn (`insides`, also sent as an `insides` event). A drawn one shows "⤵ Map inside" on its box and
  a preview in its bubble; Go inside (or a double-click) grows the box's outline to fill the canvas while the map
  zooms in, and the inside map shows the outer map's arrows into and out of the box faintly at its edges, beside
  where it starts and ends (its leftmost and rightmost boxes, so a journey's main path or a timeline's lane), with a
  breadcrumb back. Esc (with nothing else open), the breadcrumb, an edge chip or the browser's back button goes out:
  the canvas shrinks back into the box. Going out steps back through history when we came in, so back and forward
  don't loop. Reduced motion cuts instead. In an agent's chat (Codex unpaired) the bubble says to ask there instead.
- **Kinds of a box** (`variantsOf` in `core/src/inside.ts`, `kindsSection` in `prompts.ts`, `viewer/src/variants.tsx`):
  extending a box has two meanings, so its bubble has two buttons that work alike: Draw what's inside (how it works,
  a map of its own) and Show variations ("kinds" in the code: the several like things it stands for, its agents, kinds
  of message, plans),
  which a tester's "agents" box opened into the machinery around instead of the agents. Show variations is offered where
  code guesses the box stands for several kinds (`variantsOf`, sent in `insides.variants`: a `switch` with 3+ named
  cases, 3+ functions it calls sharing a first or last word, 3+ self-named entries in a list, or 3+ values compared
  against one field that isn't a state; measured on two repos' saved maps, these found all 16 real cases and about as
  many false ones, so it only suggests). Pressing it asks about the box with `expand: 'kinds'`, which only tells Claude what was asked
  (`kindsSection`) and passes the guessed names to look at; how to draw them is Claude's judgement, with the tools
  every answer has, so typing the question gets the same as pressing (Claude Code and Codex alike). Those include
  `split`, the box's variations in its place (a box per variation in `add`; the server accepts it only if they checked
  out and are in the box's area, else they stay as ordinary additions), whose description carries the drawing
  principles: the box's own arrows stay on it, so add arrows only where one differs; a way of its own only for one
  reached from or leading to a different part of the map; more than about 5 grouped into families; `ways` when they take
  different paths through boxes already there; words when they barely differ. Up to 8 boxes for it. Numbered rules
  for which form to pick were tried first and dropped: the tools and principles are enough. A list of kinds on the box
  was tried first: it read as a longer description, not a bigger map, and Claude reached for it instead of drawing.
  While the answer is shown, a split box is drawn as a frame around its kinds (`splitsOf` in `state.ts`, `FRAME` and
  `Splits` in `layout.ts`, the frame in `graph.tsx` and the export): its name on top, its kinds stacked inside where it
  stood, only what was below it in its area moved down, and its own arrows kept on the frame, so Claude adds arrows only
  where a kind differs. Making the box give way and its kinds repeat its arrows drew the same arrow once per kind, which
  tangled the map. Variations inside a frame are shorter boxes (`FRAME.kind`: name and code line), and arrows that two or more
  of them share (to the same box, or from it) are drawn once, from the frame, naming each (`sharedArrows` in `state.ts`;
  the map keeps every arrow). Past about 5, Claude groups them into families. A variation gets a way through of its own only when it is reached from or leads to a
  different part of the map (otherwise every split filled the key with colours). The newest variations answer for a box
  wins the map (`supersededKinds` in `state.ts`): earlier ones for it are hidden, stay in the conversation, and showing
  one again hides the others, so Ask again replaces instead of piling up. Afterwards the button shows or
  hides that answer (`kindsOf`, set by the button or by any answer that drew a box's variations in its place), with no
  new request, and Ask again asks afresh (hiding what was drawn). Journeys have none. In an agent's chat (Codex unpaired) the
  bubble says what to ask there. `npm run preview` answers it on the rules box by splitting it.
- **Timelines** (`TIMELINE_RULES` in `prompts.ts`, `view: 'timeline'` in the format, `layoutLanes` in
  `viewer/src/layout.ts`): Claude's call, like a journey, for parties that take turns where the order between them is
  the point (a handshake, a login through an outside service, a payment and its webhook, a swap across chains). Each
  area is a lane across the whole map, one under the other, and each box sits in its area's lane, in its column in
  time (`timeColumns`: how many steps after the start it is, following the arrows; loops are broken where they turn
  back, so only an arrow that goes back points left). A flow that comes back to a place reads in order instead of
  zigzagging, which the area layout can't avoid. Boxes in one lane are joined side to side, and labels wrap to fit
  between them (`.lanes .link-label`). Not used for one-way flows (the area layout already reads in order, and lanes
  only make the map wider) or for maps built around one function that calls the rest (arrows there say who calls
  whom, not when).
- **Screens** (`core/src/screens.ts`, `server/src/screens.ts`, `viewer/src/screen.tsx`): a box may carry an optional
  `screen`, and the model decides when one helps (`SCREEN_RULES` in `prompts.ts`). The usual one is a `wireframe`:
  the map defines each page once in `pages` (regions in five fixed slots: top, left, main, right, bottom; each region
  names its file and a few elements), and a box shows its page with its own region and element marked. `checkPage`
  confirms each region's file is the page's file or one it imports (however many steps) and that every element's
  text is in that file; a region that fails is left off. Which slot a region is in can't be checked, so the drawing
  says the layout is approximate. Nothing has to be running for a wireframe. In a box's bubble it is laid out at a
  page's width and scaled to fit, like a thumbnail (`FitWireframe` in `screen.tsx`; dragging the bubble wider grows it
  up to full size), and its styles are in `viewer/src/wireframe.css`. The
  walkthrough bubble shows no pictures: the boxes it lights up carry theirs. The other kinds: `capture` (a screenshot
  illuminate took itself with the installed Chrome, headless, clean profile, only of localhost pages or HTML files in
  the repo; saved with a record under `.illuminate/screens/`), `image` (a repo image the cited code names) and `sketch`
  (one component's visible things as a list, every element's text in its markup file; now only asked for on proposals,
  where it can show elements that aren't there yet). `check()` reports them under `report.screens`, not as
  claims: a screen that fails is not shown, and the box stays. The channel offers `illuminate_screens` (what the repo
  can show) and `illuminate_capture` (returns the image for Claude to look at). illuminate never starts the app. The
  CLI's Agent SDK session has no capture tool yet, so there it can only use `image` and `sketch`.
- **Code** (`core/src/code.ts`, `viewer/src/code.tsx`, `code.css`, `editor.ts`): selecting a box or arrow lists its
  cited lines as chips, each ✓ once checked; clicking one opens its code right under it (one at a time, nothing
  remembered, so each box starts as its list), headed by the function's name and Open in your editor, since the chip
  names the file. The code is the function it names, or the one its cited line is in (whole when short, the lines around the
  citation when long, plain lines for a language the facts don't parse), with cited lines marked, coloured by language (`highlight.ts`, Prism tokens built as React elements; a language
  it doesn't list shows plain). With the code open the bubble starts bigger (600px, CSS `:has`). `codeOf` builds it
  on request (`GET /api/maps/<id>/code?item=`), locating lines with the checker's own `checkEvidence`, and
  `when=before` reads the commit a map of a change is compared with. An answer
  adds to the map only when seeing it drawn helps answer the question; Claude decides (going deeper into one box as a
  whole is Go inside, see Inside a box). And each
  block links to the person's editor (`vscode://file/…:line`; the choice is kept in localStorage), so illuminate
  never has to be an editor. An answer may carry `notes` (a citation plus a sentence about that line, `RawNote` in
  `schemas.ts`): `checkNotes` keeps the ones whose line is found when the answer comes in, and `codeForNotes` checks
  them again each time they are shown under the reply, folded away behind "Show the N lines in the code" until
  opened (`AnswerCode` in `code.tsx`): open at once, a few notes each opening a whole function buried a short reply. Nothing about code is stored except those notes.
- **Updates** (`server/src/updates.ts`): the release build stamps the version in (`__ILLUMINATE_VERSION__`); a checkout
  has none and never checks. Otherwise illuminate asks npm for its version tags at most once a day (the newer of `latest` and the agent's own `releaseTag`) (cached in
  `~/.cache/illuminate/`, off with `ILLUMINATE_NO_UPDATE_CHECK` or in CI) and says a newer one at most once a day: the
  channel adds it to the first `illuminate_map` result for Claude to mention (the plugin starts it with `--via plugin`, so
  Claude offers the two plugin commands and runs them only if the person says yes; how to update is each agent's own,
  `updateAdvice` in its `hosts/` file), the CLI prints it. It never updates
  anything itself. Claude Code's own plugin auto-update is off by default for third-party marketplaces; the README says
  how to turn it on.
- **Fix** (`fixes.ts`): `proposeFix` records file hashes → `applyFix` writes only if they still match →
  `connectAfterFix` draws the new edge and closes the gaps it fills → `undoFix`.
- **Serve** (`server.ts`, `store.ts`): maps persist as `<repo>/.illuminate/maps/<id>.json`, with their answers and where
  each fix stands. Jobs are in memory only. Undo works from memory too, so it ends with the server; `applyFix` also
  writes the files as they were to `.illuminate/fixes/<fix id>/originals.json` (kept out of git), which nothing reads: it
  is for putting them back by hand, and Undo deletes it. Binds 127.0.0.1, requires a token, checks Host and Origin; the
  viewer gets job progress over the WebSocket. Open WebSockets also count as open tabs: with `autoStop` (the CLI and the
  channel set it; the channel after 5 s) the server stops itself once none are open and no job is running, and `POST /api/stop` is the page's Stop
  button. Tabs learn it stopped from WebSocket close code 4000 (`STOPPED_CLOSE_CODE`), so every page must keep one
  open; they then try `window.close()` (browsers allow it only for a tab with one page of history) and otherwise say
  illuminate stopped. In the channel, a stopped page server ends any listening call (Claude is told not to listen
  again until asked), and the MCP server stays connected so the next illuminate call starts a new page server.
- Server tests use `scriptedAgent` and `copyCareApp` from `packages/server/test/helpers.ts`; follow that pattern
  rather than mocking the SDK.
