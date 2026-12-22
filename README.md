# Chat

A Frontier Application for talking with agents. It is one of Frontier's Initial
Applications, written against Frontier's Application Interface
(`interfaces/application.d.ts`) like any other Application.

## What it does

Chat contributes four **panels** a person places in a deck. **Chats** lists
the chats and the other public sessions, to find one by its words, its
runtime, worker or project, and start a new one; it fits 240 by 320. It lists
the chats in a group per project, each headed by the project's name as it is
now, with the chats in no project in a group after them; or, as the person
chooses under List by, all of them by when each was last active or was
created or by name, or in a group per runtime or per worker. In a group the
most recently active chat comes first, and a chat's line leaves out what its
group says. A person shuts a group by its heading, and a chat opened from
elsewhere opens its group again. The Surface keeps the choice and the groups
shut. The list is the Design System's
`frontier-list`, so it groups, orders and is worked by keyboard as every
Application's lists are. It opens what is pressed in it, so it is never
itself in a target, the area of a deck a person marks for what opens. **Chat**
shows one chat, its conversation and composer; it needs a keyboard and at
least 320 by 360 pixels, so a phone with a keyboard shows it. **Compact chat**
shows the list or one chat, with targets sized for a finger; it fits 320 by
400 and works by touch. **File** shows a file of the directory a chat works
in, read-only; it fits 240 by 160 and works by touch.

A chat pressed in Chats opens in a target of the same deck, keyed by the
chat's id and titled with its name. In a multi target it is a tab: the tab
already open on that chat comes forward, or a new one is added. In a single
target it takes the place of what the target showed. It opens in the Chat
panel, or in the compact one where the surface cannot show Chat. A new chat
opens the same way, on a fresh id that the chat takes when its first prompt
is sent, so the tab that asked is the tab of the chat it started. A form not
yet sent is opened again rather than a second one beside it.

Each Chat panel shows the chat it was opened on and names its tab by it,
following a rename. In a target, choosing another chat or a new one inside a
Chat panel opens that one, so no tab changes which chat it shows unless a
single target hands it another. A tab whose chat was removed closes itself,
as does a new chat's form that is cancelled; a Chat panel a person placed
outside every target stays, on no chat. A tab's name the deck could not keep
is given again a moment on. A Chat
panel keeps its values true to what it shows, the chat and the session it
runs on, so the deck keeps it, Chats marks the chat in front, and the Sessions
view's Open finds its tab. A Chat panel a person places outside every target
can be set, in its deck, to one chat, or to a public session no chat runs; set to none it shows the last one chosen
in such a panel, and what is chosen in it shows in place. The actions open in
a target of the deck shown, and say why where it has none.

A file the agent named in a chat's conversation, a tool's location, an
edit's file or an attachment, opens when pressed in the person's **file
editor** for it, the one Frontier opens files of that name in, at the line
named, in a target of the same deck, beside the chat. The path is taken as
agents write one: absolute on its worker or relative to the directory the
session works in, its worktree or its folder of its own, with a line after it,
as `:12`, `:12:5` or `#L12`, and with a drive and backslashes on a worker that
runs Windows. A file that is gone is said in a toast, and opens nothing.

It opens in the **File** panel instead, read-only at its line, where no file
editor opens it, where this Frontier has none, and where it lies outside the
session's directory, which the panel says. That tab is keyed by the chat's
session and the file's path in the directory, and named by that path, so
pressing the same file again brings it forward, moves it to the line pressed
and reads it again, as its Reload does. A file that is not text, one cut at
its first mebibyte and a session that was deleted are each said in the panel.

An ended chat's files are read through the session it last ran on, which keeps
them.

No panel of Chat's lists what it opens this way in its `opens`: Frontier never
puts a panel that lists any in a target, which is where a chat is.

The **Chats + Conversation** deck preset places Chats beside a multi target
named Chat, which starts empty.

- **Starting a chat** takes one prompt. Under it, where the chat runs and
  which agent show at once, drawn by the Design System's
  `frontier-session-start`, so they are the same choices, in the same order
  and words, as in every Application's form that starts a session. They come
  in the order a person settles them: the worker,
  which decides the rest; the project, none, the chat then working in a folder
  of its own, or one of the projects on that worker, added in the Projects
  view; where in the project; then the runtime, the model and its settings
  (such as effort), the runtime's own options, which every session of the
  chat starts with, and Permissions: how far the agent acts without asking,
  of the modes the runtime offers, Ask for approval (it asks before every edit
  and command), Auto (it decides what is safe, and asks about the rest, where
  the runtime ties a mode of its agent to it) and Allow everything (it acts
  without asking), what the one chosen means said under it. A new chat starts
  on the mode the last chat started from this form started in, the same on
  every surface, else Allow everything, Frontier's default; every session of
  the chat starts in the mode its record keeps. A worker that is offline is
  shown and cannot be chosen.
  Files can go with the first prompt: attached with Attach files, pasted on
  the prompt or dropped on the form, each shown by its name and size with a
  button that removes it, and sent as the composer sends a prompt's once the
  agent is open, since only then is it known what the agent takes. A file the
  agent does not take sends nothing: the chat starts, and its words and files
  come back to the composer saying which files the agent does not take. The
  chat's record never keeps a file.
  Each Surface starts a new chat as it last started one, the worker, runtime,
  model, project and where in it, where they are still there, so most chats
  need only the prompt; otherwise Chat picks a runtime that is ready on a
  connected worker. An agent definition and a title are under More options. In
  a project the chat works in a new worktree, on a branch from the project's
  base named from the work name the form asks for, which Frontier makes fit for
  a branch and names itself, such as `carve-lantern`, when it is left empty,
  the form saying the project's setup runs there; or that worktree is on a
  branch that exists, one of the project's own to choose or the name of one its
  remote had when it was last fetched; or it shares a workspace of
  the project already there, its own checkout or another session's worktree,
  on that workspace's branch. A project or workspace that cannot be worked in
  now is shown with why and cannot be chosen. Every
  session the chat starts afterwards works in the same place: one resuming
  its conversation where that conversation began, and otherwise in the
  chat's workspace, never a new one. Before the prompt is sent the form says
  whether the runtime is ready on the worker, and when it is not, why, in the
  runtime's words, and on which connected workers it is ready, with a button
  to move the chat to each. One not signed in there is signed in from the
  form, on a workstation, in Frontier's own modal, keeping the prompt and every
  choice; on a touch device the form says where to sign in. A chat that cannot start
  says why in Frontier's words, and names a session kept after its agent did
  not open and the worktree made for it could not be removed, for the person
  to end and delete.
- **A turn streams** as it runs, drawn by the Design System's
  `frontier-transcript`, the same as in every Application: the prompt as a
  bubble at the end of the line, the agent's words as Markdown with its code
  coloured, its thoughts, each tool call as a card of its kind (an edit's diff,
  a command and its output, a read, a search), the plan, and the mode, commands
  and context used in a bar under it. The context drawn is the last real
  one the agent reported: none until it reports one, and a smaller one, as after
  a compaction, takes its place. A context of zero is no report, as OpenCode
  gives it for a turn that was cancelled, that failed or whose provider counted
  no tokens, so it changes the cost alone. The chat's record keeps both as each
  turn ends, so a chat opened again, on any surface or after Frontier restarts,
  shows them at once. They are forgotten when the agent goes on in another
  conversation, and when a turn of `/clear`, `/new` or `/reset` begins. A
  session no chat runs has no record, so it shows them from its next turn. The
  composer shows whether the turn is waiting or running, and for how long. The
  prompt a chat starts with shows at once, and the whole conversation loads
  again from the agent when a turn ends.
- **The next prompt** can be sent while a turn runs. It waits, and a newer one
  replaces it. A queued prompt can be canceled, and a running turn stopped,
  keeping what the agent wrote.
- **Runtime, model, permissions and mode** sit in the composer's bar; the model and mode
  change during a session where the agent allows it. Permissions, left of the
  mode, changes how far the agent acts without asking at once, even in a turn
  that runs, and the chat keeps it, so a session it resumes on starts in it;
  ending it keeps the mode the session ran in, changed here or elsewhere. The model picker is the
  Design System's `frontier-combobox`: typing "deepseek flash" shows every
  DeepSeek Flash model. So are the new chat form's model, agent definition
  and project pickers. Before anything is typed, both model pickers list the
  models the person starred and the one in use, or every model while none is
  starred, each with a star to press; Frontier keeps the stars, the same on
  every device.
- **Attachments**: images, audio and files go with a prompt when the agent
  takes them. Text files go inline when it takes no embedded files. Anything
  the agent does not take is named, and nothing is sent.
- **End** stops the agent, keeping the conversation and the files where
  it worked: the ended session keeps its worktree or folder until it is
  deleted. The next prompt, or Resume, continues it on a fresh session in the
  same place. Removing a chat ends it and leaves its sessions to be
  deleted by the person, as deleting one may discard work nothing else keeps.
- **Other sessions**, such as an agent's sub-agents, are listed among the
  chats, named by their runtime, to watch and prompt.
- **A request for approval**, which the agent makes under Ask for approval and
  Auto, is drawn by the transcript under the tool call it asks about, with a
  button for each of the agent's options, and while one waits the transcript
  says it waits for your approval where it says the agent is working. A press
  answers it; the request leaves the transcript as it settles, answered here or
  on another surface, allowed as the mode became Allow everything, or
  cancelled with its turn. A press another surface beat is said lightly, and
  one Frontier could not deliver says why and leaves the buttons to be pressed
  again. Chats, and the chat's header, mark a chat whose agent waits as Waits
  for approval, before Running. The open chat's header says so as the request
  shows, and stops as it is answered; Chats goes by the Host's record of each
  session, which the worker's report brings a few seconds later.

A chat whose agent has held a request a minute unanswered raises a
notification, "“title” waits for your approval", its body the agent's words for
what it asks to do; a person watching has answered by then and is not pinged.
It is keyed `permission:` and the session's id, so the next request of the
session that waits a minute takes its place and never adds another. Once the
request it tells of is answered, here or elsewhere, or settles, Chat withdraws
it, or raises it again for the request of the session asked last that still
waits a minute or more; ending the chat withdraws it too. One answered
within the minute raises none. Chat follows each chat's session for
this from the chat's first prompt, and again when the chat is resumed, so a
request held since before the Host restarted counts from when it was asked. A
turn that ends raises no notification.

A chat starts its agent in the background, and its record says so, so every
view, on any surface or after a reload, shows it as Starting, with a throbber
in the composer's bar and nothing about an agent that is not running. The
record keeps the last step Frontier said the start took. An agent that has not
connected after 30 seconds is said not to have yet, with that step; nothing is
cancelled, and the message goes as the agent opens. One that does not start
says why at once, in the runtime's or Frontier's words. The Host bundle makes
the start, not the view that asked for it, so closing that view does not stop
it. Frontier stopping does: each view asks after a chat that is starting as it
opens and every 15 seconds, and a start nothing drives any more ends as one
that did not start, to try again, its prompt back in the composer. A session
Frontier had made by then stays among the other sessions.

The **Approvals** badge, which a person may pin to the workstation's badge
dock, counts the chats whose agent waits for approval, in warning tone, and
says nothing at none. Each open Chat panel keeps it, from the Host's record of
the sessions' pending requests, which every panel reads alike. Pressed, it
opens the chat that has waited longest.

Chat's sessions are public, so the Sessions view, agents and other
Applications see them. Everything Chat keeps is in its store, the same on
every surface: the chats under `chats/`, and the permission mode the last chat
started in at `settings/permission-mode`.

### Talking in real time

The microphone button beside Attach turns a chat into a spoken one. Chat
listens through the Speech Transcriber the person set as main and speaks
through the Speech Synthesizer, wherever each is placed; the Transcription and
Speech Applications, Initial Applications, offer them, and their settings tune
them.

- What the person says shows under the composer as it is heard. Once the
  transcriber settles a phrase, after the pause its settings ask for, and a
  quarter second passes with no new speech, it goes as the next prompt. Noise
  the transcriber marks, such as `[BLANK_AUDIO]` or `*sigh*`, is never sent.
- The agent is told of it. Each spoken turn carries a short mark that the
  person said it aloud and the reply is read aloud, and the first one of a
  conversation also the rules: answer at once with a short sentence, before
  thinking or using a tool, then do the work, then give the answer; write only
  words and normal punctuation, with every number, date, symbol and path
  spelled out as it is read, and put what is long or visual in a file. A typed
  turn carries nothing, so leaving real time needs no word. See
  [What the agent is told](#what-the-agent-is-told).
- Press it on as many surfaces as you like. They are then one conversation:
  what you say is heard by whichever surface you are nearest, shows on all of
  them and is sent once, and the reply is spoken where you were. Talking again
  anywhere stops it. Pressing the button again stops that surface alone.
- Each turn's reply is spoken as it streams, word by word, as one
  interruptible utterance: code blocks, tables and markdown marks are not
  said, a link is said by its words. Thoughts and tool calls are not spoken.
- What the agent has said is spoken to its last word as soon as it goes on to
  think, use a tool or ask, or ends its turn. Agents do not say that their words
  are over before that, so where it goes quiet for 0.7 seconds at the end of a
  sentence, that sentence is spoken then. A quiet inside a sentence waits.
- Speaking over the reply pauses it at once. If the transcriber hears words,
  the rest of the reply is dropped, the agent's turn is cancelled, and what
  the person said goes as the next prompt. A cough lets it play on.
- While the agent waits for your approval, nothing you say is sent, nor does
  it cancel the turn: a spoken yes to a command you have not seen is no choice.
  The status under the composer says to answer the request on screen, words
  heard meanwhile are said not to be sent, and talk carries on once the
  request is answered.
- A microphone, transcriber or synthesizer that cannot be had is said under
  the composer in the platform's words; typing works throughout. Pressing the
  button again lets go of the microphone and stops the reply.

#### What the agent is told

The Application Interface gives a prompt no system or developer message, and a
part of it no audience. So the mark and the rules follow the person's words in a
`<system-reminder>` block, the form agents know as their harness speaking and
not the person. The block is in the same text part as those words, since an
agent reports each part of a prompt as a turn of its own. Chat leaves it out of
every prompt it draws, live and when the conversation is loaded again; another
view of the same session shows the prompt as the agent was given it.

The chat's record keeps in which of the agent's conversations the rules were
sent, so a reload, another surface, ending the chat and a restart do not send them
again. They go again with the next spoken turn when the agent began another
conversation, when a prompt was `/compact`, `/clear`, `/new` or `/reset`, and
when the context the agent reports falls to less than half the most it has
held, as when it compacts by itself. Another model in the same conversation is
given the rules with the rest of it. Rules in a queued turn count once the agent
begins it. A public session no chat runs has no record, so each view sends it
the rules once, and again after such a command.

## Its methods, actions and option source

The host bundle's methods do the work, and the views are a thin layer over them.
Agents and other Applications call them too.

| Method | What it does |
| --- | --- |
| `create-chat` | Starts a chat on a runtime and worker, in a new worktree of a project, a workspace of one shared, or a folder of its own, in a permission mode the runtime offers, optionally on an id the caller chose, and sends its first prompt. |
| `prompt-chat` | Sends a prompt, resuming an ended chat first; `spoken` says the person said it in real time. |
| `resume-chat` | Starts an ended chat again on a fresh session. |
| `settle-start` | Ends a start Frontier stopped under, and leaves one that still runs; the views call it. |
| `end-chat` | Stops a chat's agent, keeping the conversation and the files where it worked. `release-chat` is its older name. |
| `remove-chat` | Ends a chat and removes it from Chat. |
| `list-chats` | Every chat, most recently prompted first. |

Actions, for the Command Palette and for agents as tools: `new-chat` (Alt+N),
`start-chat`, `open-chat`, `prompt-chat`, `release-chat` and `open-approval`,
which the Approvals badge runs. `release-chat` is titled End chat, and keeps the
id that key bindings hold. The `chats` option source lists the chats for
their inputs.

## Layout

| Path | What |
| --- | --- |
| `contributions.json` | The Application as data. |
| `host.ts`, `src/host/chats.ts` | The methods, and the notification of a chat waiting for approval. |
| `surface.ts`, `src/actions.ts` | The surface registration and its actions, the chat waiting longest for approval among them. |
| `src/link.ts` | How a chat, and a file the agent named, is opened in a target of the deck, on which key, values and title, and how Chats learns what the Chat panels show. |
| `src/view/` | The panels: the list, the new chat form, the conversation and the composer, and a file the agent named. |
| `src/view/models.ts` | The model picker of the new chat form and the composer, and its stars. |
| `src/spoken.ts` | What the agent is told of a turn spoken in real time, and leaving it out of the prompts drawn. |
| `src/view/usage.ts` | The context and cost the agent last truly reported. |
| `src/view/realtime.ts`, `src/view/speakable.ts` | Talking in real time: listening, settling and sending what was said, speaking the reply, and what of it is said aloud. |
| `src/shared.ts` | The chat record and the methods' input and output. |
| `translations.json` | Every word a person reads, by token. |
| `test/` | Unit tests of the methods, the prompt and real-time talk, and browser tests of the views. `test/streams.json` holds the events, in their order, that OpenCode and Claude Code streamed and replayed against a stand-in model server; their pace is that server's, not a model's. |

The views are plain semantic HTML and the Design System's `frontier-*`
elements: the open chat is a stack of a header row, a `frontier-scroll`
holding the `frontier-transcript`, and the composer as a `frontier-card`;
states are `frontier-badge`s, empty views `frontier-empty`, the chat's actions
a `frontier-menu`, long lists `frontier-combobox`es. Chat's own CSS
is only the arrangement, all of it in tokens, with the Soft radius: controls
and list entries take the control radius, bubbles and cards the large one,
panes and bars stay square, badges and dots round.

## Checking it

```sh
npm ci
npm test
```

It type-checks the sources against a Frontier checkout's Application Interface,
runs the tests, and bundles each entry file the way the Host does. It looks for
the checkout at `../../frontier`, or at `FRONTIER_REPO`, and drives the views in
Chromium with the checkout's Playwright and the checkout's own Design System,
its stylesheet and Behaviors, as a view frame holds them; without them the
browser tests fail rather than skip. Set `CHAT_SCREENSHOTS` to a directory to
keep screenshots of the views.

To see it in Frontier's Electron application, from a Frontier checkout:

```sh
bash modcon/scripts/tool.sh ui --remake --applications <a directory holding this repository and a Runtime>
```

Its build carries the committed `HEAD` of each Application in that
directory as an Initial Application. A Runtime Application (Claude Code or
OpenCode, with its CLI on the worker) is needed for an agent to answer.

## License

MIT
