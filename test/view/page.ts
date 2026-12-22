import type { AvailableModel, SurfaceContext, ToastInput } from '../../../application';
import { registration as host } from '../../host.ts';
import { registration as surface } from '../../surface.ts';
import translations from '../../translations.json';
import { type FakeSession, FakeInstallation, fakeProject } from '../fake-installation.ts';

const installation = new FakeInstallation();
installation.clock = Date.now();
installation.host = host;
const pending: { session: FakeSession; turnId: string }[] = [];
installation.agent = (session, turnId) => {
  pending.push({ session, turnId });
  session.emit({ type: 'thinking', id: `${turnId}-think`, delta: 'Reading the test file first.', partial: true, text: null, timestamp: installation.now() });
};
const models: AvailableModel[] = [
  { label: 'Claude Opus', versions: [{ id: 'opus', label: 'Opus 5.5', contextWindow: 200000, settings: [{ type: 'select', key: 'effort', label: 'Effort', description: 'How hard the model thinks before it answers.', choices: [{ value: 'low', label: 'Low' }, { value: 'high', label: 'High' }] }] }] },
  { label: 'Claude Sonnet', versions: [{ id: 'sonnet', label: 'Sonnet 5.5', contextWindow: 200000, settings: [] }] },
  { label: 'DeepSeek', versions: [{ id: 'deepseek-v4-flash', label: 'V4 Flash', contextWindow: 128000, settings: [] }, { id: 'deepseek-v4-flash-thinking', label: 'V4 Flash, thinking', contextWindow: 128000, settings: [] }, { id: 'deepseek-v4-pro', label: 'V4 Pro', contextWindow: 128000, settings: [] }] },
];
installation.workers.push({ id: 'w1', title: 'Laptop', connected: true }, { id: 'w2', title: 'Build server', connected: true });
installation.addRuntime('github.com/frontierengineer/application-claude-code', 'Claude Code', ['w1', 'w2'], models);
installation.runtimes[0]!.permissionModes = ['ask', 'auto', 'allow'];
installation.addRuntime('github.com/frontierengineer/application-opencode', 'OpenCode', ['w1']);
installation.runtimes[1]!.reports.w2 = { ready: false, reason: 'OpenCode is not installed on this worker yet. It is installed automatically.', models: [] };
// On the Laptop, a project with its own checkout, a worktree another session works in and one gone from the disk, and a
// project whose directory is gone.
const frontier = fakeProject('frontier', 'w1', '/repo', ['fix-login', 'old-branch']);
frontier.workspaces[1]!.sessionIds.push('session-elsewhere');
frontier.workspaces[2]!.problem = 'Its directory is gone from Laptop.';
frontier.setupCommands = ['npm ci'];
frontier.branches = ['main', 'fix-login', 'old-branch', 'release-2'];
installation.projects.push(frontier, { ...fakeProject('gone', 'w1', '/gone'), problem: 'Its directory is gone from Laptop.' });

function live(): { session: FakeSession; turnId: string } | undefined {
  while (pending.length > 0 && pending[0]!.session.turn?.turnId !== pending[0]!.turnId) pending.shift();
  return pending[0];
}

// The Surface's microphone and speaker as Chat sees them: a person speaking is `hear`, each utterance opened is
// kept with what was written to it and all it had been written at each flush, and `liveAnswer` is what listening
// answers when it cannot.
type Heard = (event: unknown) => void;
const speech = {
  listening: [] as { handler: Heard; cancelled: boolean }[],
  utterances: [] as { written: string[]; flushed: string[]; ended: boolean; cancelled: boolean; handler: Heard }[],
  liveAnswer: null as unknown,
  hear: (...events: unknown[]) => { const live = speech.listening.at(-1); if (live && !live.cancelled) for (const event of events) live.handler(event); },
  utterance: (index: number, event: unknown) => speech.utterances[index]?.handler(event),
};
const speechContext = {
  speechTranscription: {
    live: async (_options: unknown, handler: Heard) => {
      if (speech.liveAnswer) return speech.liveAnswer;
      const live = { handler, cancelled: false };
      speech.listening.push(live);
      return { ok: true, value: { judgesTurns: false, flush: async () => ({ ok: true, value: undefined }), stop: async () => ({ ok: true, value: undefined }), cancel: () => { live.cancelled = true; } } };
    },
  },
  speechSynthesis: {
    voices: async () => ({ ok: true, value: [] }),
    speak: async (_options: unknown, handler: Heard) => {
      const spoken = { written: [] as string[], flushed: [] as string[], ended: false, cancelled: false, handler };
      speech.utterances.push(spoken);
      return { ok: true, value: {
        write: async (text: string) => { spoken.written.push(text); return { ok: true, value: undefined }; },
        flush: async () => { spoken.flushed.push(spoken.written.join('')); return { ok: true, value: undefined }; },
        end: async () => { spoken.ended = true; return { ok: true, value: undefined }; },
        cancel: () => { spoken.cancelled = true; },
      } };
    },
  },
};

const preferences = new Map<string, unknown>();
const clipboard: string[] = [];
const toasts: ToastInput[] = [];
const modalAnswers: unknown[] = [];
const signIns: { runtimeId: string; workerId: string }[] = [];
// Every update of a badge, as the Surface's badge dock was told it.
const badgeUpdates: { badgeId: string; text?: string; variant?: string | null }[] = [];
// The Shell's Deck, as a panel of Chat sees it: the Chats panel placed beside a Target, single or multi, that
// holds what is opened. `open` brings forward the tab opened on the key or adds one, or in a single Target hands
// the panel there the key, the values and the title; each instance keeps its key and its title; setValues merges
// and setTitle names the tab; onChange is told of every change. Only the tab in front of the Target is in the
// document, as only it is seen.
type Values = Record<string, unknown>;
type SurfaceType = 'workstation' | 'touch';
interface Instance { instanceId: string; panelId: string; values: Values; front: boolean; key: string; title: string; targetId: string; heard: ((values: Values) => void)[]; root: Element | null }
const TARGET = 'target-1';
const deck = {
  // null for a Deck with no Target.
  mode: null as 'single' | 'multi' | null,
  surface: 'workstation' as SurfaceType,
  instances: [] as Instance[],
  opened: [] as { panelId: string; key: string; values: Values | null; title: string; answer: unknown }[],
  titled: [] as { instanceId: string; title: string }[],
  // How many times naming a tab next answers that the Deck could not be kept.
  titlesUnkept: 0,
  closed: [] as string[],
  // The endings an installed File Editor opens; null where this Frontier opens no files in File Editors.
  editors: [] as string[] | null,
  // Each file a File Editor opened, as it was asked for.
  edited: [] as { sessionId: string; path: string; line?: number }[],
  changeWatchers: [] as ((panels: unknown[]) => void)[],
  minted: 0,
  // What the Target's row of tabs says.
  tabs: () => deck.instances.filter((instance) => instance.targetId !== '').map(({ panelId, key, title, front }) => ({ panelId, key, title: title || panelTitles[panelId], front })),
};
const panelTitles: Record<string, string> = { chats: 'Chats', chat: 'Chat', 'chat-compact': 'Compact chat', file: 'File' };
const listed = () => deck.instances.map(({ instanceId, panelId, values, front, key, title, targetId }) => ({ instanceId, panelId, values: { ...values }, front, key, title: title || panelTitles[panelId], targetId, targetMode: targetId === '' ? '' : deck.mode ?? '' }));
const changed = () => { const panels = listed(); for (const watcher of deck.changeWatchers) watcher(panels); };
const hand = (instance: Instance, values: Values) => {
  instance.values = { ...values };
  for (const handler of instance.heard) handler({ ...instance.values });
};
// Draws the Target: the tab in front is in the document, after the panels placed outside it.
const arrange = () => {
  for (const instance of deck.instances) {
    if (instance.targetId === '' || instance.root === null) continue;
    if (instance.front) document.body.append(instance.root);
    else instance.root.remove();
  }
};
const bring = (instance: Instance) => {
  for (const each of deck.instances) if (each.targetId === instance.targetId) each.front = each === instance;
  arrange();
};

function mount(type: SurfaceType, panelId: 'chats' | 'chat' | 'chat-compact' | 'file', place: { values?: Values; key?: string; title?: string; targetId?: string } = {}): Instance {
  deck.minted += 1;
  const self: Instance = { instanceId: `instance-${deck.minted}`, panelId, values: { ...place.values }, front: true, key: place.key ?? '', title: place.title ?? '', targetId: place.targetId ?? '', heard: [], root: null };
  deck.instances.push(self);
  const mounted = surface.panels[panelId].mount(surfaceContext(type, self) as never);
  // The view puts its root in the document before it first waits.
  self.root = document.body.lastElementChild;
  void mounted;
  if (self.targetId !== '') bring(self);
  return self;
}

async function openPanel(type: SurfaceType, panelId: string, request: { key: string; values?: Values; title?: string }): Promise<unknown> {
  const answer = ((): unknown => {
    if (panelId !== 'chat' && panelId !== 'chat-compact' && panelId !== 'file') return { ok: false, retriable: false, field: 'panelId', message: `Chat offers no Panel called ${panelId}.` };
    if (typeof request.key !== 'string' || request.key === '' || request.key.length > 200) return { ok: false, retriable: false, field: 'key', message: 'A Panel opens on a key of 1 to 200 characters.' };
    if ((request.title ?? '').length > 120) return { ok: false, retriable: false, field: 'title', message: 'A title is at most 120 characters.' };
    if (panelId === 'chat' && type === 'touch') return { ok: false, unavailable: true, message: 'Chat needs a keyboard, and this Surface has none.' };
    if (deck.mode === null) return { ok: false, unavailable: true, message: 'This Deck has no Target for Chat to open in.' };
    const there = deck.instances.filter((instance) => instance.targetId === TARGET);
    const found = there.find((instance) => instance.panelId === panelId && instance.key === request.key);
    if (found) {
      if (request.title) found.title = request.title;
      bring(found);
      if (request.values && JSON.stringify(request.values) !== JSON.stringify(found.values)) hand(found, request.values);
      return { ok: true, value: { instanceId: found.instanceId, targetId: TARGET, created: false } };
    }
    if (deck.mode === 'single' && there[0]?.panelId === panelId) {
      const shown = there[0];
      shown.key = request.key;
      shown.title = request.title ?? '';
      hand(shown, request.values ?? {});
      return { ok: true, value: { instanceId: shown.instanceId, targetId: TARGET, created: false } };
    }
    if (deck.mode === 'single') {
      for (const gone of there) gone.root?.remove();
      deck.instances = deck.instances.filter((instance) => instance.targetId !== TARGET);
    }
    const placed = mount(type, panelId as 'chat' | 'chat-compact' | 'file', { values: request.values ?? {}, key: request.key, title: request.title ?? '', targetId: TARGET });
    return { ok: true, value: { instanceId: placed.instanceId, targetId: TARGET, created: true } };
  })();
  deck.opened.push({ panelId, key: request.key, values: request.values ?? null, title: request.title ?? '', answer });
  changed();
  return answer;
}

// Frontier's own opening of a file: found through its session's worker first, then in the File Editor for its ending.
async function openInEditor(request: { sessionId: string; path: string; line?: number }): Promise<unknown> {
  const session = installation.sessionMap.get(request.sessionId) ?? installation.endedSessions.get(request.sessionId);
  if (session === undefined) return { ok: false, retriable: false, field: 'sessionId', message: `There is no session ${request.sessionId}.` };
  const read = await session.files.read({ path: request.path });
  installation.reads.pop();
  if (!read.ok) return { ...read, field: 'path' };
  if (!(deck.editors ?? []).some((ending) => read.value.path.endsWith(ending))) return { ok: false, unavailable: true, message: `No installed Application has a File Editor for ${read.value.path}` };
  if (deck.mode === null) return { ok: false, unavailable: true, message: 'This Deck has no Target for Board to open in.' };
  deck.edited.push(structuredClone(request));
  return { ok: true, value: { opened: true } };
}

function surfaceContext(type: SurfaceType, self: Instance): SurfaceContext & { lifecycle: unknown } {
  const ok = { ok: true as const, value: undefined };
  const panelId = self.panelId;
  return {
    ...installation.context(translations.en),
    ...speechContext,
    currentSurface: { id: 'surface-1', title: () => 'Work laptop', type, language: () => 'en-US', inputs: () => (type === 'touch' ? ['touch'] : ['pointer', 'keyboard']) },
    surfacePreferences: {
      get: (key: string, fallback?: unknown) => (preferences.has(key) ? structuredClone(preferences.get(key)) : fallback ?? null),
      set: (key: string, value: unknown) => void preferences.set(key, structuredClone(value)),
      delete: (key: string) => void preferences.delete(key),
    },
    clipboard: { copy: async (text: string) => { clipboard.push(text); return ok; } },
    toasts: { show: async (toast: ToastInput) => { toasts.push(toast); return ok; } },
    cursor: { insertText: async () => ok },
    ...(deck.editors === null ? {} : { fileEditors: { open: openInEditor } }),
    panels: {
      update: async () => ok,
      open: (openedId: string, request: { key: string; values?: Values; title?: string }) => openPanel(type, openedId, request),
      inDeck: async () => ({ ok: true, value: listed() }),
      onChange: (handler: (panels: unknown[]) => void) => { deck.changeWatchers.push(handler); return { unsubscribe() {} }; },
    },
    panel: {
      setValues: async (given: Values) => { self.values = { ...self.values, ...given }; changed(); return ok; },
      setTitle: async (title: string) => {
        if (title.length > 120) return { ok: false, retriable: false, field: 'title', message: 'A title is at most 120 characters.' };
        if (deck.titlesUnkept > 0) {
          deck.titlesUnkept -= 1;
          return { ok: false, retriable: true, message: 'The deck could not be kept.' };
        }
        self.title = title;
        deck.titled.push({ instanceId: self.instanceId, title });
        changed();
        return ok;
      },
      // A tab in the Target leaves the Deck, the tab before it coming forward; one a person placed does not.
      close: async () => {
        if (self.targetId === '') return { ok: false, unavailable: true, message: 'This panel is in no target.' };
        deck.closed.push(self.instanceId);
        const at = deck.instances.indexOf(self);
        deck.instances = deck.instances.filter((instance) => instance !== self);
        self.root?.remove();
        const next = deck.instances.filter((instance) => instance.targetId === self.targetId).at(-1);
        void at;
        if (next) bring(next);
        changed();
        return ok;
      },
    },
    deck: {
      state: { get: async () => ({ ok: true, value: null }), set: async () => ok, watch: () => ({ unsubscribe() {} }) },
      publish: async () => ok,
      subscribe: () => ({ unsubscribe() {} }),
    },
    instance: { panelId, instanceId: self.instanceId, values: () => ({ ...self.values }), onValuesChanged: (handler: (values: Values) => void) => { self.heard.push(handler); return { unsubscribe() {} }; } },
    badges: { update: async (badgeId: string, update: { text?: string; variant?: string | null }) => { badgeUpdates.push({ badgeId, ...update }); return ok; } },
    modals: {
      signIn: async (options: { runtimeId: string; workerId: string }) => {
        signIns.push(options);
        if (type !== 'workstation') return { ok: false, unavailable: true, message: 'A Runtime is signed in from a Workstation.' };
        const answer = (modalAnswers.shift() ?? true) as boolean;
        const report = installation.runtimes.find((runtime) => runtime.id === options.runtimeId)?.reports[options.workerId];
        if (answer && report) Object.assign(report, { ready: true, reason: null, signedIn: true });
        installation.runtimeChanges.emit({ id: options.runtimeId, kind: 'changed' });
        return { ok: true, value: answer };
      },
      open: async () => ok,
      close: async () => ok,
      prompt: async () => ({ ok: true, value: modalAnswers.shift() ?? null }),
      confirm: async () => ({ ok: true, value: (modalAnswers.shift() ?? true) as boolean }),
      busy: async () => ({ ok: true, value: { dismiss: async () => ok } }),
    },
    actions: { invoke: async () => ok },
    artifacts: {}, scheduler: {}, notifications: {},
    lifecycle: { onFocus: () => ({ unsubscribe() {} }), onBlur: () => ({ unsubscribe() {} }), isFocused: () => true, onUnmount: () => ({ unsubscribe() {} }) },
  } as unknown as SurfaceContext & { lifecycle: unknown };
}

Object.assign(window, {
  installation,
  // What the Surface keeps for Chat, as a person left it: set before a view mounts, it is what that view finds.
  surfacePreferences: { get: (key: string) => preferences.get(key) ?? null, set: (key: string, value: unknown) => void preferences.set(key, structuredClone(value)) },
  clipboard,
  toasts,
  modalAnswers,
  signIns,
  badgeUpdates,
  deck,
  speech,
  // A person setting the fields of the Chat panel in front, in its Deck.
  setPanelValues: (values: Values) => {
    const target = deck.instances.find((instance) => instance.panelId !== 'chats' && instance.front);
    if (!target) return;
    hand(target, { ...target.values, ...values });
    changed();
  },
  // A person pressing a tab of the Target, by what it says.
  pressTab: (title: string) => {
    const tab = deck.instances.find((instance) => instance.targetId !== '' && (instance.title || panelTitles[instance.panelId]) === title);
    if (!tab) return false;
    bring(tab);
    changed();
    return true;
  },
  // Chat's deck preset on a workstation, the Chats panel beside a Target, multi as the preset makes it or single;
  // that deck on a touch Surface, which shows no panel that needs a keyboard; the compact panel alone, the Chat
  // panel alone or the File panel alone, in a Deck with no Target, as a person placed it.
  mountView: async (layout: 'deck' | 'deck-single' | 'deck-touch' | 'compact' | 'phone' | 'file', values: Record<string, unknown> = {}) => {
    if (layout === 'file') {
      mount('workstation', 'file', { values });
      return;
    }
    if (layout === 'compact' || layout === 'phone') {
      deck.surface = 'touch';
      mount('touch', layout === 'compact' ? 'chat-compact' : 'chat', { values });
      return;
    }
    deck.mode = layout === 'deck-single' ? 'single' : 'multi';
    deck.surface = layout === 'deck-touch' ? 'touch' : 'workstation';
    const style = document.createElement('style');
    style.textContent = 'body { display: grid; grid-template-columns: 300px minmax(0, 1fr); }';
    document.head.append(style);
    mount(deck.surface, 'chats');
  },
  stream: (text: string) => {
    const turn = live();
    if (!turn) return false;
    turn.session.emit({ type: 'thinking', id: `${turn.turnId}-think`, delta: '', partial: false, text: 'Reading the test file first.', timestamp: installation.now() });
    turn.session.emit({ type: 'tool_call', callId: `${turn.turnId}-read`, name: 'Read', input: { file_path: '/repo/test/login.test.ts' }, partial: false, toolKind: 'read', status: 'in_progress', locations: [{ path: '/repo/test/login.test.ts', line: null }], content: [], timestamp: installation.now() });
    turn.session.emit({ type: 'tool_result', callId: `${turn.turnId}-read`, output: 'it("logs in", async () => { ... })', isError: false, durationMilliseconds: 840, timestamp: installation.now() });
    turn.session.emit({ type: 'tool_call', callId: `${turn.turnId}-edit`, name: 'Edit', input: { file_path: '/repo/test/login.test.ts' }, partial: false, toolKind: 'edit', status: 'completed', locations: [{ path: '/repo/test/login.test.ts', line: 12 }], content: [{ type: 'diff', path: '/repo/test/login.test.ts', oldText: 'await page.click(login);\nexpect(user).toBe(1);', newText: 'await page.click(login);\nawait page.waitForURL("/home");\nexpect(user).toBe(1);' }], timestamp: installation.now() });
    turn.session.emit({ type: 'plan', entries: [{ content: 'Find the race', priority: 'high', status: 'completed' }, { content: 'Wait for navigation', priority: 'high', status: 'completed' }, { content: 'Run the suite', priority: 'medium', status: 'in_progress' }], timestamp: installation.now() });
    turn.session.emit({ type: 'text', id: `${turn.turnId}-answer`, delta: text.slice(0, 20), partial: true, text: null, timestamp: installation.now() });
    turn.session.emit({ type: 'text', id: `${turn.turnId}-answer`, delta: text.slice(20), partial: true, text: null, timestamp: installation.now() });
    return true;
  },
  // Ends the turn, reporting the context used: a figure of its own when none is given, nothing when it is null.
  finish: (contextUsed?: number | null) => {
    const turn = live();
    if (!turn) return false;
    pending.shift();
    const answer = turn.session.history.filter((event) => event.type === 'text' && event.id === `${turn.turnId}-answer`).map((event) => (event.type === 'text' ? event.delta : '')).join('');
    turn.session.emit({ type: 'text', id: `${turn.turnId}-answer`, delta: '', partial: false, text: answer, timestamp: installation.now() });
    turn.session.finish(turn.turnId, 'end_turn', contextUsed);
    return true;
  },
});
