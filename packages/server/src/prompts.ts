// Every prompt illuminate sends. The reader is semi-technical: they can follow a diagram but don't hold the system in
// their head. Plain English first; code names belong in the "code" depth.
import { settledProposals, type CheckReport, type CodeMap, type VariantCandidates } from '@illuminate/core';
import { kindSection, type MapKind } from './kinds';

const EVIDENCE_RULES = [
  '## Evidence rules (a program checks every claim; anything it can\'t confirm is shown as unconfirmed)',
  '- Every box and arrow that is in the code cites at least one line: `file` (repo-relative), `line` (1-based), and `text` copied exactly from that line. A distinctive fragment of 10–80 characters works best.',
  '- A box that is a function or method gets `symbol`: "<file>#<name>", named the way the checker names it: methods as Class.method, object members as obj.member ("src/db.ts#db.update"), a function inside another function as outer.inner, and a function in the object a factory returns as factory.member. In C++ leave the namespace out ("src/oven.cc#Oven.Bake", not bakery::Oven::Bake), in Objective-C use the whole selector ("Till.m#Till.ring:times:"), and in both name the file with the function\'s code, not the header that declares it. A Metal shader is named the same way in the file it is written in, also when that is a string in the app\'s code ("src/kernels.h#bake"); the arrow to it from the function that names it in quotes is `calls`, citing that line. When a list of functions by file is given, copy the name from it. If you aren\'t sure of the name, leave `symbol` out: the box is still checked by its cited line.',
  '- Arrow `kind`: `calls` when a function in the from box literally calls the function in the to box; `request` when an HTTP call in the from box hits a route handled by the to box; `imports`; `then` for anything else that hands on (an event, a result passed along through shared state), never for order alone. The checker verifies calls, request and imports against the code, so use them only when literally true.',
  '- Never cite or read secret files (.env, keys).',
];

/**
 * How boxes and arrows are written, on a map Claude makes and on anything an answer adds to one, so what is added later
 * reads like the rest. The whole-map rules (`MAP_RULES`) add how big a map is and what it follows.
 */
const DRAWING_RULES = [
  '- Leave plumbing off the map unless the question is about it: a request arriving, a job being started, a result being saved, an update being sent to the screen. Fold each into the box it serves and say it in that box\'s `explain` or on the arrow.',
  '- When several steps in a row just hand on to the next (a route that calls a handler that calls a service), they are one box, cited at the step that matters. If one of them fills in or changes what it passes along (who the owner is, a mode turned on or off, a value worked out from the caller), say that in the box\'s `explain` and cite its line too.',
  '- When the answer is a list of like things (five kinds of rule, four checks), that is one box naming the group, or at most the two or three that differ in a way the question cares about; put the rest in `explain`.',
  '- Before returning, go through the boxes one at a time: if the answer would be the same without it, drop or merge it.',
  '- Box `name`: plain English, at most 30 characters ("Patient marked enrolled", not "markConverted()").',
  '- `explain` for every box: just `concept`, 1–2 plain sentences, no jargon, saying what this step does. The box already shows its function and file, so leave those out.',
  '- Arrow `label`: a few words saying how one step leads to the next ("sends request", "calls", "announces", "every night"). People read an arrow as a sentence, "<from box> <label> <to box>", so the label\'s subject is the box it leaves. When someone else does the next step, say who or what sets it off ("then Alice claims", "once paid"), never only what the next box does.',
  '- An arrow says the box it leaves hands its result to the box it points at, or starts it. Running after it is not an arrow. When code runs steps one after another (a list of stages, calls in a row), draw each arrow from where that step gets what it works from, not from the step before it: steps that each work only from what came in sit side by side, each with its own arrow from it, and whatever uses their results gets an arrow from each. Say the order in words, in `explain` or the walkthrough, when it matters.',
  '- Code that exists but isn\'t reached from the start can still be boxes. Don\'t draw arrows that don\'t exist.',
  '- An `absence` is a break in the flow you were asked about: a step on that path should lead to the next one and doesn\'t (something is announced that nothing listens for, a job that nothing ever starts). Most maps have none, and a map without one is complete. Don\'t go looking for one, and don\'t use one for a design choice or guarantee ("X never calls Y", "nothing here edits files"): say that in a box\'s explanation or the walkthrough instead. Don\'t record small mismatches beside the question (a command the docs don\'t mention, an unused option).',
  '- When there is a break, record it: the `claim` in plain words, the two boxes it should connect (`between`), and the exact `search` that proves nothing is there (`pattern`, `regex`, optional `paths` globs covering every file where the missing piece could live), with `matches` set to the count that search returns (usually 0). Run that search yourself with Grep first.',
];
/** What kind of box a step is, on any map but a journey (which has its own kinds). */
const KIND_RULE = '- `kind`: entry (a way in), step, store (table, queue, cache), external (outside service), job (scheduled or background work).';

const MAP_RULES = [
  '## What a good map is',
  '- It follows what happens, in order, from where it starts (a button, a route, a job, a command) to where it ends (a table write, an email, an outside API), or to where it stops.',
  '- 2–6 `areas` named in product language (Patients, Billing, Background jobs), not folder names.',
  '- Aim for 6–8 boxes (`nodes`); 12 is a hard ceiling, reached only when the question asks about several things at once. A map is an answer, not an inventory: someone should be able to hold it in their head. Each box is one step a person would recognize and that the answer turns on.',
  '- When what they ask about can happen more than one way (two ways to sign up, a request through the server and a direct call, two modes), draw each way to where they meet, unless they asked about one of them. Someone new to the code needs to know the others exist. Each way can be a box or two.',
  ...DRAWING_RULES,
  KIND_RULE,
];

/**
 * Ways through: a name on the boxes and arrows of one way through, drawn in its own colour with a key. Shared by every
 * kind of map (a journey's branches, two ways in, the options of a proposal); a journey adds how its branches are laid out.
 */
export const BRANCH_RULES = [
  '## Ways through (`branch`, on any kind of map)',
  '- When the answer has more than one way through and the difference matters (two ways in that meet later, an error or cancel path, the options of a change they asked to compare), give every box and arrow that is on only one of them a `"branch"`: a short name for that way in plain words ("Wallet sign-up", "Payment fails", "A: prompt rule"), the same name on every box and arrow of it. What the ways share carries no branch. Each way is drawn in its own colour, with a key.',
  '- Keep to the ways that matter, at most 5. A map with one way through has no branches.',
];

/**
 * A timeline: for parties that take turns, where the order between them is the point. Drawn with a lane per area and
 * time left to right, so a flow that goes back and forth between places reads in order instead of zigzagging.
 */
const TIMELINE_RULES = [
  '## When the answer is parties taking turns (a timeline)',
  '- Set `"view": "timeline"` when the answer is two or more parties or places handing off to each other, back and forth, and the order between them is the point: a protocol or handshake, a login through an outside service, a payment and its webhook, a client and server over a socket, a swap across two chains. It is drawn with one lane per area and time running left to right, so make each area one party or place ("Browser", "Our server", "Google"; "Chain A", "Chain B"), and list the boxes in the order things happen.',
  '- Not for a flow that passes through each place once (the usual map already reads in order), not for how things are organised or what depends on what, and not for what a person sees (that is a journey).',
];

/** A journey: the map told as what a person sees and does, each step still tied to the code that makes it so. */
const JOURNEY_RULES = [
  '## When the question is about what a person sees or does (a journey, a user flow)',
  '- Set `"view": "journey"` on the map: it is then drawn as a user flow, left to right, with no code on the boxes (the code is one click away).',
  '- `kind` here is one of: `screen` (something the person looks at), `action` (something they do that is a step in itself: "Fills in the form", "Pays"), `choice` (a point where they pick between ways forward, named as the question they face: "Buy now or add to bag?"; each arrow out of it is one option, labeled with what they pick). Use a `choice` wherever the path forks on what the person decides, rather than two arrows out of a screen.',
  '- Draw only what the person sees and does. Every box is a screen they look at or something they do on one, in order, named the way they would say it ("Sign-up form", "Email confirmed"). Areas are the stages of the journey as the person lives them ("Choosing", "Paying", "Waiting for it"). Arrows say what the person does or what happens to them next ("taps Sign up", "is sent to").',
  '- Leave out what goes on behind the screen: no boxes for routes, requests, functions, jobs, database writes or other services. When several of those sit between two screens, they are one arrow ("pays, and lands on"), and that arrow cites the code that does it. A step that happens outside the app is a box only if the person sees it (a payment page, an email they get), cited at the line that sends them there or sends it.',
  '- A wait is part of the journey: when the next thing the person sees comes later (an email after a nightly job, an order shipped after approval), say so on the arrow in their terms ("a day later, gets"), and don\'t draw the job.',
  '- Each box and arrow still cites the code that makes it so: the component, the handler, the redirect.',
  '- Show where each step happens: define the pages the journey goes through in `pages`, one for each state of a screen the person sees (see Screens), and give each screen box a wireframe of its page with its own part marked. Steps in the same state share one page. A box whose page can\'t be drawn usefully (nothing recognisable on it, or it isn\'t in this repo) gets no `screen`: no picture is better than a thin one.',
  '- Where the journey stops short (a button that leads nowhere, a result with no screen, nothing ever telling the person what happened), that is a break: record it as an absence.',
  '- One main path, with branches (see Ways through): the main path is what most people do from start to finish, and its boxes and arrows carry no `branch`; each way off it is a branch named in the person\'s words ("Saves for later", "Payment fails"). The main path is drawn on one straight line, left to right, and each branch below the step it leaves from. An arrow that leads from a branch back to the main path carries that branch too.',
  '- A branch leaves from a `choice`, or from any step where things can go another way (an error, a cancel, a link elsewhere). Keep to the branches that matter, at most 5. A journey with only one way through has no branches.',
  '- The walkthrough is told as the person\'s experience too: down the main path first, one stop per screen, then one stop for each branch.',
];

/** Proposals: what the map suggests changing, drawn on top of the code as it is. */
export const PROPOSAL_RULES = [
  '## Proposals (`proposed` on a box or arrow; only when a change is asked for)',
  '- When they ask how something could or should change ("how would we add…", "plan…", "what would it take to…", "propose…"), draw the code as it is, cited and checked as usual, and the change on top of it. A question about how things work today gets no proposals.',
  '- `"proposed": { "kind": "add", "note": "…" }`: a box or arrow that isn\'t in the code yet. It cites nothing, so leave `evidence` out. Give a new box the `symbol` it would have ("<file>#<name>"; the file may be new) and a new arrow its real `kind` (`calls`, `request`, `imports`): that is how the check can tell, later, that it has been built. An arrow to or from a new box is itself an addition.',
  '- `"kind": "change"` or `"remove"`: code that is there today and would be changed or deleted. Cite it like any other claim.',
  '- `note`: one plain sentence saying what would change and why.',
  '- Every new box must connect, through arrows, to a box that exists. Keep it small: only the boxes and arrows the change needs.',
  '- When they ask to compare ways of making a change, each option is a way through (see Ways through) named for it ("A: …", "B: …"), drawn as far as where its effect shows (what the person sees, or what the code does differently), so the options can be told apart at a glance.',
  '- On a screen: a box with `proposed` may have a sketch with elements marked `"proposed": true` for what would be added to it, and a new screen is a new box whose sketch is all new.',
  '- A program checks proposals against the code too. Proposing to add what the code already has, or to change or remove what it doesn\'t have, is sent back.',
];

/** A map of a change: the code as it is now, compared by the checker with a commit; only what has gone is marked. */
export const CHANGE_RULES = [
  '## When the question is about a change (what changed, what a commit or a task did, "what did you just change")',
  '- Set `"since"` on the map to the commit to compare with: "HEAD" for work that isn\'t committed yet, "HEAD~1" for the last commit, the branch it will merge into for a pull request or a branch ("main", not "HEAD~1": a branch can have many commits; the program compares with where this branch left it), or the commit they name. A question about how things work today gets no `since`.',
  '- Draw the flow the change belongs to as it works now, the map you would draw if they had asked how it works: start where it starts and follow it through, steps that didn\'t change included. The person reads the change against those: a map where every box is new or changed shows no before, and can\'t be told from a map of something else. As a guide, at least a third of the boxes are ones that didn\'t change (the steps the change plugs into, what calls the new code, what it hands on to). Leave out helpers the change added that aren\'t steps of the flow.',
  '- Cite everything as usual. Don\'t mark what is new or different: a program compares every box and arrow with that commit and marks them itself. It compares a box that names its function (`symbol`) as that function, so give new and changed boxes their `symbol`; for anything else, cite a line that is new.',
  '- Code that was deleted is a box or arrow with `"removed": true`. It cites the code as it was at that commit: `file`, `line` and `text` from the old version (`git show <since>:<file>` shows it, when you can run git). An arrow to or from a removed box is removed too. The program checks that it was there then and is gone now, so use it only for code that is really gone, not for code that moved or was renamed.',
  '- In the explanation of each box that changed, say what is different now, in plain words ("Now also tells the listener"), not as a diff.',
  '- Give each box that changed (not one that is new) `before` and `after`: what it did at that commit and what it does now, a few words each (about 30 characters, so it fits on the box), the same kind of words as its name ("Saves the message" / "Also tells the listener"). The map shows them in its Before and After views, so the two read differently; it shows them only on boxes the program finds changed.',
  '- Name each box for what it does now. When a box that changed now does something different enough that its name would be wrong for the code at that commit, also give `nameBefore`: its name then, written like any box name ("Starts a map from a question" for a box now named "Draws the inside of a box"). The Before view shows it in place of the name. Leave it out when one name fits both, which is most boxes.',
  '- If you made the change yourself in this conversation, draw what you changed and what it touches. Other differences from that commit that aren\'t part of it stay off the map.',
  '- The walkthrough says what changed first, then follows the changed path in the order things happen.',
];

/** When a picture of the screen helps, and the three forms the checker accepts. */
export const SCREEN_RULES = [
  '## Screens (`pages` on the map, `screen` on a box; optional, and your call)',
  '- A picture of where a step happens on the screen can ground a map for people who don\'t read code. Add one where the flow touches the screen and seeing it helps: usually the box where it starts (the button or form), sometimes where a result appears. For backend-only questions, add none.',
  '- The usual picture is a wireframe of the whole page, with the part the box is about marked. A page is what the person sees at one moment, defined in the map\'s `pages`: `{ "id": "…", "name": "Patient page", "file": "<the page\'s own component or template>", "regions": [ … ] }`.',
  '- When the same screen changes as they go (loading, then ready; a panel, dialog or bubble opening; an error; a form step), each state they see is its own page, named for it ("Map page, loading", "Map page, with an answer"), listing only what is on screen then. Never put things that are never on screen together in one page: a loading message beside the result it was waiting for, a dialog beside the screen it replaces. Steps in the same state share its page.',
  '- A region is one visible part of the page: `{ "id": "…", "slot": "top" | "left" | "main" | "right" | "bottom", "label": "Top bar", "file": "<the file it comes from>", "elements": [{ "kind": "heading|button|field|link|text|image", "text": "…" }] }`. Give the 3–6 regions a person would recognise the page by, not only the one the step uses. Put each in the slot where it appears on screen, going by the markup and the styles (a bar across the top is `top`, a sidebar is `left` or `right`, the content is `main`). `elements`: up to 6 of the most recognisable things in the region, in the order they appear, each `text` copied exactly from that region\'s file; a region may have none.',
  '- Then on a box: `"screen": { "kind": "wireframe", "page": "<page id>", "region": "<region id>", "highlight": "<text of one element in that region>" }`. Boxes that happen on the same page in the same state use the same page, each marking its own region and element.',
  '- A program checks every page: a region\'s `file` must be the page\'s `file` or one it imports (directly or through other files), every element\'s text must be in its region\'s file, and the box must cite the page\'s code or the code the marked element is in. A region that fails is left off; where regions sit can\'t be checked, so read the layout from the code and don\'t invent parts.',
  '- `{ "kind": "capture", "capture": "<id>", "highlight": "<label>" }`: a real screenshot, in place of a wireframe, when a page is already running on this machine. Only if you have the illuminate_capture tool: it screenshots a running page or an HTML file in the repo, and returns the id. Look at the image first, and don\'t use one that shows a login page, an error or the wrong state. Never start the app yourself.',
  '- `{ "kind": "image", "file": "<path>" }`: an image file in the repo (an icon, a sprite) that the box\'s cited code names.',
  '- `{ "kind": "sketch", "file": "<markup file>", "elements": [ … ], "highlight": "<one element\'s text>" }`: the visible things in one component, as a list. Only for a proposal (see Proposals): it can show elements that aren\'t there yet.',
];

const TOUR_RULES = [
  '## Walkthrough (`tour`, written last)',
  '- 4–7 stops in the order a newcomer should read them: the answer, then the path, then what it means. If the map has a break, give it a stop where it happens on the path.',
  '- The first stop answers their question outright, in a sentence or two, as you would if they asked you in person ("The welcome email never goes out. The app announces the conversion, but nothing is listening."). Its `title` is the answer in a few words. Don\'t open by describing the map ("This map follows…", "It has three areas…"): they can see it. Focus it on the boxes the answer turns on.',
  '- Each stop: `title`, `text` (2–4 sentences), `focus` (ids of the areas, nodes, edges or absences it\'s about), and optional `terms` it uses that need defining.',
  '- Write the way you would say it to someone at the screen beside you. Each sentence says one thing, in under 20 words, in plain order (who does what). Keep the sentence that says why it matters.',
  '- Split a sentence rather than join its parts with a colon, a semicolon or brackets. Never list more than three things in one sentence.',
  '- The `title` is the stop\'s point in a few words, said as a fact ("Nothing listens for the event"), not a topic ("The event").',
  '- Call boxes by the names the map shows, in everyday words. Leave out how it is built (JSON, ids, schemas, function and file names) unless they asked about the code.',
  '- Not: "When staff convert a patient, the record is updated and an event is emitted (patient.converted); since no listener is registered, the welcome email, which notify() would queue, never goes out." But: "Converting a patient announces it to the rest of the app. Nothing listens for that announcement. So the welcome email never goes out."',
  '- Read each stop back before you return it. If it has to be read twice, rewrite it.',
  '- Point stops only at boxes, arrows and absences you\'re confident in.',
  '- If the map has proposals, give them a stop after the path: what would change, and what stays as it is.',
];

/**
 * What Claude is told when they pressed a box's Show variations button: only what they asked for. How to draw it is
 * Claude's to decide with the tools every answer has (`split`, `ways`, `add`, or words), like any other question.
 */
function kindsSection(id: string, name: string): string[] {
  return [
    `## They pressed Show variations on "${name}" (${id})`,
    'They want to see the several like things this box stands for (its agents, its checks, its modes), as much as their differences call for. Read the code under it first. Drawing nothing is an answer too, when they barely differ: then say so and name them.',
    '',
  ];
}

/** Where the code found the kinds under a box, in words. */
const CANDIDATES_HOW: Record<VariantCandidates['how'], string> = {
  cases: 'a `switch` with a case for each',
  functions: 'a function for each, named alike',
  list: 'a list with an entry for each',
  field: 'it checks one field for each value',
};

/** The question a map of a box's inside answers: written by code from the box, so the same box asks the same thing. */
export function insideQuestion(map: CodeMap, boxId: string): string {
  const box = map.nodes.find((n) => n.id === boxId);
  return `What happens inside "${box?.name ?? boxId}"?`;
}

/**
 * What the map maker is told when the map is the inside of a box on another map (`insideQuestion`): where it starts and
 * ends on that map, the box's own code, and what that code calls (found by a program, `openable` in core).
 */
export function insideSection(map: CodeMap, boxId: string, functions: readonly string[]): string[] {
  const box = map.nodes.find((n) => n.id === boxId);
  if (!box) return [];
  const name = (id: string) => `"${map.nodes.find((n) => n.id === id)?.name ?? id}"`;
  const into = map.edges.filter((e) => e.to === boxId && e.from !== boxId).map((e) => `- ${name(e.from)} ${e.label} it`);
  const out = map.edges.filter((e) => e.from === boxId && e.to !== boxId).map((e) => `- it ${e.label} ${name(e.to)}`);
  const cited = box.evidence.map((e) => `${e.file}:${e.line}`);
  return [
    '## This map is the inside of one box on another map',
    `They opened the box "${box.name}" on the map "${map.question}" to see what happens inside it. The page shows this map in that box's place, with the other map's arrows into and out of it at the edges. So:`,
    "- Draw only what happens inside that box, one level more detailed than the other map. Don't redraw the other map, and don't give its other boxes boxes here.",
    into.length ? `- Start where the box starts, from what comes into it:\n${into.join('\n')}` : "- Start where the box's own code starts.",
    out.length ? `- End where it hands on:\n${out.join('\n')}` : '- End where its own code ends.',
    `- The box's own code: ${[box.symbol, ...cited].filter(Boolean).join(', ')}.`,
    ...(box.explain?.concept ? [`- What the other map says it does: ${box.explain.concept}`] : []),
    ...(functions.length ? [`- What its code calls that the other map doesn't show (found by a program; a starting point, not a list to draw): ${functions.join(', ')}.`] : []),
    '- The usual rules below still hold: 6–8 boxes, each a step a person would recognise, every claim cited.',
  ];
}

/** The question a map of an area's inside answers, written by code like `insideQuestion`. */
export function areaInsideQuestion(map: CodeMap, areaId: string): string {
  const area = map.areas.find((a) => a.id === areaId);
  return `What happens in "${area?.label ?? areaId}", step by step?`;
}

/**
 * What the map maker is told when the map is the inside of a whole area on another map: its boxes (what this map
 * goes into more detail on), the arrows that cross its border, and what its code calls that the other map doesn't show.
 */
export function areaInsideSection(map: CodeMap, areaId: string, functions: readonly string[]): string[] {
  const area = map.areas.find((a) => a.id === areaId);
  if (!area) return [];
  const inArea = new Set(map.nodes.filter((n) => n.area === areaId).map((n) => n.id));
  const name = (id: string) => `"${map.nodes.find((n) => n.id === id)?.name ?? id}"`;
  const boxes = map.nodes.filter((n) => inArea.has(n.id)).map((n) => `- "${n.name}"${n.symbol ? ` (${n.symbol})` : ''}${n.explain?.concept ? `: ${n.explain.concept}` : ''}`);
  const into = map.edges.filter((e) => inArea.has(e.to) && !inArea.has(e.from)).map((e) => `- ${name(e.from)} ${e.label} ${name(e.to)}`);
  const out = map.edges.filter((e) => inArea.has(e.from) && !inArea.has(e.to)).map((e) => `- ${name(e.from)} ${e.label} ${name(e.to)}`);
  return [
    '## This map is the inside of one area on another map',
    `They opened the area "${area.label}" on the map "${map.question}" to see it in more detail. The page shows this map in that area's place, with the other map's arrows into and out of the area at the edges. So:`,
    '- Draw that part of the app one level more detailed than the other map: its steps, and what happens between and inside them. Don\'t redraw the rest of the other map.',
    `- On the other map, the area has these boxes:\n${boxes.join('\n')}`,
    into.length ? `- Start where things come into the area:\n${into.join('\n')}` : '- Start where the area\'s first step starts.',
    out.length ? `- End where it hands on:\n${out.join('\n')}` : '- End where its last step ends.',
    ...(functions.length ? [`- What its code calls that the other map doesn't show (found by a program; a starting point, not a list to draw): ${functions.join(', ')}.`] : []),
    '- The usual rules below still hold: 6–8 boxes, each a step a person would recognise, every claim cited.',
  ];
}

export function makerPrompt(question: string, headStart: string, inside: readonly string[] = [], kind: MapKind | null = null): string {
  return [
    'You make a map that answers a question about this codebase, for someone semi-technical. Explore with Read, Grep and Glob, then return the map as JSON. You cannot edit anything.',
    '',
    `## The question\n"${question}"`,
    '',
    ...(inside.length ? [...inside, ''] : []),
    ...(kind ? [...kindSection(kind), ''] : []),
    ...MAP_RULES,
    '',
    ...BRANCH_RULES,
    '',
    ...TIMELINE_RULES,
    '',
    ...JOURNEY_RULES,
    '',
    ...EVIDENCE_RULES,
    '',
    ...PROPOSAL_RULES,
    '',
    ...CHANGE_RULES,
    '',
    ...SCREEN_RULES,
    '',
    ...TOUR_RULES,
    '',
    '## Head start (from a quick automatic scan; it may be incomplete)',
    headStart,
    '',
    'Return the map: `version` 1, the `question`, `areas`, `nodes`, `edges`, `absences`, `tour` (and `view` or `since` when the rules above call for them).',
  ].join('\n');
}

export function shapeRepairPrompt(problems: readonly string[]): string {
  return [
    'The map you returned has problems that stop it from being drawn:',
    ...problems.map((p) => `- ${p}`),
    '',
    'Return the complete corrected map.',
  ].join('\n');
}

/** What a repair prompt needs to suggest real names: the function names the code facts know in a file. */
export type SymbolsIn = (file: string) => readonly string[];

const NO_SYMBOL = /^the code has no symbol (.+)#(.+)$/;
/** "the code has no symbol a.ts#save" → the same reason, plus the names in a.ts that end in `save` (or a few names). */
function withSuggestion(reason: string, symbolsIn: SymbolsIn | undefined): string {
  const m = NO_SYMBOL.exec(reason);
  if (!m || !symbolsIn) return reason;
  const [, file, name] = m as unknown as [string, string, string];
  // `bakery::Oven::Bake` and `-[Till ring:]` are how C++ and Objective-C write their own names.
  const last = name.replace(/^[-+]?\[\w+\s+(.+)\]$/, '$1').split(/\.|::/).at(-1)!;
  const names = symbolsIn(file);
  const close = names.filter((n) => [last, `${last}:`].some((x) => n === x || n.endsWith(`.${x}`)) || n.includes(`.${last}:`));
  if (close.length) return `${reason} (in that file it's ${close.slice(0, 3).map((n) => `${file}#${n}`).join(' or ')})`;
  return names.length ? `${reason} (that file has: ${names.slice(0, 12).join(', ')})` : reason;
}

export function evidenceRepairPrompt(report: CheckReport, symbolsIn?: SymbolsIn): string {
  const why = (reasons: string[]) => reasons.map((r) => withSuggestion(r, symbolsIn)).join('; ');
  const lines = [
    ...Object.entries(report.nodes).filter(([, c]) => c.status === 'unconfirmed').map(([id, c]) => `- box ${id}: ${why(c.reasons)}`),
    ...Object.entries(report.edges).filter(([, c]) => c.status === 'unconfirmed').map(([id, c]) => `- arrow ${id}: ${why(c.reasons)}`),
    ...settledProposals(report).map((p) =>
      p.kind === 'add'
        ? `- ${p.what} ${p.id}: you propose adding it, but the code already has it. Draw it as code that exists (cite its line, no \`proposed\`), or drop it.`
        : `- ${p.what} ${p.id}: you propose to ${p.kind} it, so it must cite code that is there now: ${why(p.reasons)}`),
    ...Object.entries(report.absences).filter(([, c]) => c.status !== 'confirmed').map(([id, c]) => `- absence ${id}: ${c.reasons.join('; ')}${c.locations.length ? ` (found at ${c.locations.slice(0, 5).map((l) => `${l.file}:${l.line}`).join(', ')})` : ''}`),
  ];
  const screens = Object.entries(report.screens ?? {}).filter(([, c]) => c.status !== 'confirmed').map(([id, c]) => `- screen on box ${id}: ${c.reasons.join('; ')}`);
  return [
    'The checker re-read the code and could not confirm these claims:',
    ...lines,
    ...(screens.length ? ['', 'These screens can\'t be shown either (fix the `screen` on the box, or return the box without it):', ...screens] : []),
    '',
    'Fix only these. For each one, correct it (exact line text, right line number, a real symbol name, the right arrow kind) or drop it if it isn\'t true. If an absence was wrong, the code is connected after all: drop the absence and add that arrow.',
    '',
    'Return only the changes, not the whole map. Put each corrected box, arrow or absence (complete, with all its fields and the same id) and anything new in `nodes`, `edges`, `absences` or `areas`, and the ids of claims to drop in `remove`. Everything you leave out stays as it is.',
  ].join('\n');
}

export function patchRepairPrompt(problems: readonly string[]): string {
  return [
    'Your changes couldn\'t be applied to the map:',
    ...problems.map((p) => `- ${p}`),
    '',
    'Return the corrected changes, in the same form: only what changes, each item complete.',
  ].join('\n');
}

export type SelectionLine = { id: string; label: string };

/** The map, what the checker couldn't confirm, what they selected and their question: shared by both answer prompts. */
function questionContext(map: CodeMap, report: CheckReport, selection: readonly SelectionLine[], question: string): string[] {
  const all = [...Object.entries(report.nodes), ...Object.entries(report.edges), ...Object.entries(report.absences)];
  const unconfirmed = all.filter(([, c]) => c.status === 'unconfirmed').map(([id]) => id);
  const proposals = [...Object.entries(report.nodes), ...Object.entries(report.edges)].flatMap(([id, c]) => (c.proposal ? [`${id} (${c.proposal.kind}: ${c.proposal.state === 'done' ? 'now done in the code' : 'not done yet'})`] : []));
  const slots = Object.entries(report.edges).flatMap(([id, c]) => (c.slots ?? []).map((s) => `${id} (run in ${s.in}, ${s.file}:${s.line}${s.unset.length ? `, never set: ${s.unset.join(', ')}` : ''}${s.extra.length ? `, set but not in the shader: ${s.extra.join(', ')}` : ''})`));
  return [
    '## The map (JSON)',
    JSON.stringify(map),
    unconfirmed.length ? `\nThe checker could not confirm: ${unconfirmed.join(', ')}. Don\'t rely on those without checking.` : '\nThe checker confirmed every claim in the map about the code as it is.',
    ...(proposals.length ? [`These are proposals, not code as it is; the checker says where each stands: ${proposals.join(', ')}.`] : []),
    ...(slots.length ? [`On these arrows, the numbers the app sets for a Metal function's buffers and textures aren't the ones the function has, which is likely a bug: ${slots.join('; ')}.`] : []),
    ...changesContext(report),
    '',
    selection.length ? `## They selected\n${selection.map((s) => `- ${s.id}: ${s.label}`).join('\n')}` : '## They selected nothing (the question is about the whole map)',
    '',
    `## Their question\n"${question}"`,
  ];
}

/** On a map of a change: what the checker found new, different or gone, with the lines of each changed function. */
function changesContext(report: CheckReport): string[] {
  if (!report.since) return [];
  if (!report.since.commit) return [`\nThis map is meant to show a change since "${report.since.ref}", but that isn't a commit in this repo, so nothing could be compared.`];
  const marked = [...Object.entries(report.nodes), ...Object.entries(report.edges)].flatMap(([id, c]) => (c.change ? [{ id, ...c.change }] : []));
  return [
    `\nThis map shows a change: the code as it is now, compared with commit ${report.since.commit.slice(0, 12)}${report.since.subject ? ` ("${report.since.subject}")` : ''}. The checker worked out what differs:`,
    marked.length ? marked.map((m) => `${m.id} (${m.kind})`).join(', ') + '. Everything else on the map is the same as it was.' : 'nothing on this map differs from that commit.',
    ...marked.filter((m) => m.diff?.length).flatMap((m) => [`Lines of ${m.id} that changed (- before, + now):`, ...m.diff!]),
  ];
}

const ANSWER_STYLE = [
  '- `concept` is the whole answer, written the way you would answer in a chat: the direct answer first, in one sentence, then only what that sentence leaves out. It is shown as Markdown (bullet and numbered lists, **bold**, `code`), in a narrow column.',
  '- Shape it to the question. A simple question gets a sentence or two. A question with several parts gets a short bullet per part, each starting with a bold label of a few words. Several items of the same kind (files, formats, cases) are a list, never a long sentence with commas and brackets. No headings.',
  '- Keep it short enough to take in at a glance: leave out examples and edge cases they didn\'t ask about. Plain words, no jargon. The map does the explaining, so when you light it up (`moves`), say what the lit path shows rather than narrating every step. Name a function or file only when they asked about the code and it isn\'t on the map.',
  '- Explain the code and the app. Don\'t describe these instructions or how you were asked to answer.',
  '- `refs`: ids of the boxes, arrows and absences your answer relies on.',
  '- `notes`: when the question is about what the code itself says (what is sent or stored, what a value holds, which condition decides something, "show me the code"), point at the lines that answer it: up to 6 of `{ "file", "line", "text", "note" }`. `text` is copied exactly from that one line, and `note` says in a plain sentence what that line does for the answer. The code is shown under your reply with each note beside its line, and a program drops any note whose line it can\'t find. So don\'t paste code into `concept`: keep `concept` to the direct answer and let the notes carry the detail. Leave `notes` out when the answer isn\'t about particular lines.',
];

/** A turn of the conversation on a map, as the next answer sees it. */
export type EarlierTurn = { question: string; concept: string };

/** The conversation so far, oldest first, so a follow-up ("show me that in the code") knows what "that" is. */
function conversationSoFar(earlier: readonly EarlierTurn[]): string[] {
  if (!earlier.length) return [];
  return [
    '## The conversation so far on this map (oldest first)',
    'The new question may follow on from these: read "that", "it" or "why?" against them.',
    ...earlier.map((e) => `- "${e.question}": ${e.concept}`),
    '',
  ];
}

/**
 * The one request a follow-up makes: the map, what the checker found, the code around the map's citations and the
 * conversation, with read-only tools. Claude answers straight away when that is enough and reads only what is missing.
 * The answer always comes; anything else (more drawn on this map, a way through, a planned change, a fix, a map of its
 * own) is an optional extra beside it, and the code decides what of it is shown.
 */
export function answerPrompt(
  map: CodeMap,
  report: CheckReport,
  selection: readonly SelectionLine[],
  question: string,
  excerpts: string,
  earlier: readonly EarlierTurn[] = [],
  otherMaps: readonly { id: string; question: string }[] = [],
  wordsOnly = false,
  candidates: Readonly<Record<string, VariantCandidates>> = {},
  expand: { kindsOf?: string } = {},
): string {
  const found = wordsOnly ? [] : Object.entries(candidates).filter(([id]) => map.nodes.some((n) => n.id === id));
  const kindsBox = wordsOnly ? undefined : map.nodes.find((n) => n.id === expand.kindsOf);
  return [
    'You answer questions about a code map for someone semi-technical. You have Read, Grep and Glob on the repo; you cannot edit anything.',
    '',
    ...questionContext(map, report, selection, question),
    ...(map.view === 'journey' && !wordsOnly ? ['', '## This map is a journey', 'It shows only what a person sees and does. Anything you add must be the same: `kind` is `screen`, `action` or `choice`, and no boxes for what goes on behind the screen. Say that part in words. A box or arrow you add off the main path carries the `branch` it is on (an existing branch\'s name, or a new short one in the person\'s words); one on the main path carries none.'] : []),
    ...(map.since && !wordsOnly ? ['', '## This map shows a change', `It compares the code as it is now with commit ${map.since.slice(0, 12)}, and a program marks what is new or different since then. Anything you add is compared the same way, so don't mark it yourself. Only code that was deleted since that commit gets \`"removed": true\`, citing its lines as they were then (an arrow to or from a removed box is removed too). A box you add that changed since gets \`before\` and \`after\`: what it did then and does now, a few words each; and \`nameBefore\`, its name then, only if its name would be wrong for what it was.`] : []),
    '',
    ...conversationSoFar(earlier),
    '## Code around what the map cites',
    excerpts || '(none)',
    '',
    ...(found.length
      ? [
          '## Kinds the code found under what they selected',
          ...found.map(([id, c]) => `- "${map.nodes.find((n) => n.id === id)!.name}" (${id}): its code picks between ${c.names.map((n) => `\`${n}\``).join(', ')} (${CANDIDATES_HOW[c.how]}).`),
          'This is a guess from the shape of the code: sometimes these are kinds a person would tell apart, sometimes only code that handles each type the same way. Look at the code before drawing them, and name them in plain words.',
          '',
        ]
      : []),
    ...(kindsBox ? kindsSection(kindsBox.id, kindsBox.name) : []),
    ...(wordsOnly ? [] : ['## Other maps in this repo', otherMaps.length ? otherMaps.map((m) => `- ${m.id}: "${m.question}"`).join('\n') : '(none)', '']),
    ...(wordsOnly ? [] : ['## Other maps in this repo', otherMaps.length ? otherMaps.map((m) => `- ${m.id}: "${m.question}"`).join('\n') : '(none)', '']),
    '## Answer first; read only what you need',
    '- If the map and the code above answer the question fully and precisely, answer straight away, without reading anything.',
    '- If the answer depends on code that isn\'t shown (an exact value, a condition, what happens in a case the map doesn\'t draw), read just enough to answer it exactly, then answer.',
    '- Set `readCode` to true if you read any file for this answer.',
    '- Keep each claim to what you have seen. If a wider case (other agents, other steps, other cases) isn\'t shown, leave it out rather than reading more to cover it.',
    ...(wordsOnly ? ['', '## This question is about a different part of the app than the map shows', 'They chose an answer in words rather than a new map. Answer it from the code, and leave out everything but `concept`, `refs`, `moves` and `notes`: nothing will be drawn on this map. Use `refs` and `moves` only for ids on this map that really matter to the answer (often none).'] : []),
    '',
    '## How to answer',
    ...ANSWER_STYLE,
    '- `moves`: `focus` on the most relevant id; `highlight` the ids that make up the path that answers the question.',
    ...(wordsOnly ? [] : [
      '',
      '## What can come with your answer',
      'Always answer in `concept`. Any of these can come with it, in any combination; most answers need none. Each is checked against the code before it is shown, and what fails is left out.',
      '- `add`: more detail drawn on this map (new areas, nodes, edges or absences with evidence; see Drawing on this map below; ids must be new), only when it belongs to the flow this map follows and seeing it drawn helps answer the question. More detail on something already on the map (between two steps, a case it doesn\'t show, a step or two inside a box) is drawn here, not as a map of its own. A fact you can say in words stays in words. Connect new boxes to existing ones with arrows where the code really connects them.',
      '- `split`: when a box stands for several like things (kinds of request, agents, checks, modes) and the question is about them, show them in its place: a box for each in `add`, in that box\'s area, and `{ "box": "<its id>", "into": [their ids] }`. While your answer is shown the box is a frame around them and keeps its own arrows, so add arrows only where one differs from the others (what picks or starts it, where it alone hands on to), citing the code; don\'t repeat for each what they share. Give one its own `branch` only when it is reached from or leads to a different part of the map than the others (and mark that path in `ways`); otherwise the frame groups them. More than about 5: group them into a few families by what they do or where they lead, a box per family naming its members in `explain`. Draw only what the code shows. When they take different paths through boxes already on the map, `ways` shows that better.',
      '- `ways`: when the answer is another way through what the map shows (a kind of user or a role, a case or an input, an error path), draw it as a way through (see Ways through): new boxes and arrows on it carry its `branch`, and boxes and arrows already on the map that it passes through go in `ways` as `{ "id": "<its id>", "branch": "<the same name>" }`. What every way shares carries none. If the map already names other ways, use their names where yours is the same way. They can switch each way on and off, so name it the way they would ("Admin", "Payment fails").',
      '- `propose`: if they ask what a change would look like, how you would do something, or for a plan, without asking you to make it, draw it as proposals (see Proposals). New boxes and arrows go in `add` with `proposed`; for a box or arrow already on the map that would change or go, put `{ "id": "<its id>", "proposed": { "kind": "change" | "remove", "note": "…" } }` in `propose`. Say in the answer what the proposal is; nothing is edited.',
      '- `fix`: only if they ask you to make a change. You can\'t edit, so propose one: illuminate shows it to them on the map, and if they approve, applies exactly your edits and re-checks the map. Describe it as a proposal waiting for their approval, never as something for them to apply by hand. `summary` in plain words; `edits` as exact replacements (`find` copied exactly from the file, occurring once; `replace` is the new text); `creates` for new files. If the fix creates a connection between two boxes, fill `connects` with `from`, `to`, a short `label`, and `evidenceFile` + `evidenceText` (text that will appear in the new code). Keep fixes small and in the style of the surrounding code.',
      '- `screens`: when the question is about what the person sees at a step ("what does this look like?", "where is that button?"), put `{ "node": "<box id>", "screen": { … } }` here, for a box already on the map or one in `add` (see Screens below). A wireframe can only use a page already in the map\'s `pages`; when the map has no page for it, a sketch of the component will do.',
      '- `suggest`: a map of its own, when one would show it better than words or a few boxes added here: a different part of the app that this map doesn\'t touch, or everything inside one box or area as a whole ("walk me through X", "what happens inside X", "what does the person go through in here"). Give `question` and a `title` of 3 to 6 plain words naming it (shown on its button, like "How the update check works"): `question`, for a different part of the app, their question in their own words, filling in only what it needs to make sense on its own (don\'t narrow it); for an inside, what happens inside it. Put the box\'s id in `box` (or the area\'s in `area`) when it is the inside of one on this map. If one of the other maps above already covers it, put that map\'s id in `existingMap`. For a map of its own that carries on from this one or goes deeper into part of it, put the ids of the boxes on this map where it starts, ends or goes deeper in `near`, so the two maps link to each other. Set `kind` to the kind of map that would show it best: `flow` (the usual map of steps across areas), `journey` (what a person sees and does, screen by screen) or `timeline` (parties taking turns, where the order between them is the point). It comes under your answer as a suggestion they can take up, so still answer the question in `concept` as well as you can. It shows as a button under your answer, so do not point to it, or to other maps, in `concept`. When they ask for a new or separate map, always suggest one.',
      '',
      '## Drawing on this map',
      'What you `add` is drawn beside what is already there, so write it the way the map was written:',
      `- As few boxes as answer the question: usually 1 to 3, never more than 4, or 8 for a box\'s variations in \`split\`. A box goes in an area already on the map when it belongs there; add an area only for a part of the app the map has no area for.`,
      '- Connect each new box to a box on the map (directly, or through another new box that is), so it reads as part of the flow.',
      ...DRAWING_RULES,
      ...(map.view === 'journey' ? [] : [KIND_RULE]),
      '',
      ...EVIDENCE_RULES,
      '',
      ...BRANCH_RULES,
      '',
      ...PROPOSAL_RULES,
      '',
      ...SCREEN_RULES,
    ]),
  ].join('\n');
}
