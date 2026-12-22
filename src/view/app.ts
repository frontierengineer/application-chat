import type {
  OpenRequest,
  PanelValues,
  PanelContext,
  Result,
  Runtime,
  Session,
  Worker,
} from '../../../application';
import type { Attachment } from '../attachments.ts';
import { type Target, fieldsOf, fieldsOfNew, inTarget, onChatShown, openFile, openInChat, requestFor, requestForNew } from '../link.ts';
import { type ChatPrompt, type ChatRecord, type PromptChatOutput, applicationId, chatKey, newId, projectLabel, sessionName } from '../shared.ts';
import { losesRules, spokenPrompt } from '../spoken.ts';
import { failure, text } from '../text.ts';
import { watchStore } from '../watching.ts';
import { type ChatHandle, Conversation, type ConversationHost, type Width } from './conversation.ts';
import { ds, h, icon, info, style } from './dom.ts';
import { ago } from './format.ts';
import { NewChatForm, type NewChatDefaults } from './new-chat.ts';
import { css } from './styles.ts';

/** The Chats panel shows the list, the Chat panel one chat, and the compact panel one, then the other. */
export type Layout = 'list' | 'conversation' | 'compact';
// What a panel shows. A new chat's form carries the id its chat takes once it starts.
type Selection = { kind: 'chat'; id: string } | { kind: 'session'; id: string } | { kind: 'new'; id: string } | null;

// How long after the Deck could not keep a tab's name it is given again.
const TITLE_AGAIN_MILLISECONDS = 1000;

// How often a chat still starting is asked after, as the Host may have stopped under its start.
const START_ASKED_MILLISECONDS = 15_000;

// How the list shows the chats: in a group per project, the default, each most recently active first; all of them by
// when each was last active or created, or by name; or in a group per runtime or per worker. The Surface keeps the
// choice.
type ListOrder = 'project' | 'active' | 'created' | 'title' | 'runtime' | 'worker';
const LIST_ORDERS: readonly ListOrder[] = ['project', 'active', 'created', 'title', 'runtime', 'worker'];

// The Design System's frontier-list as this view hands it what it lists, in the shapes its document gives.
type ListGroup = { key: string; title: string };
type ListItem = {
  key: string;
  title: string;
  detail?: string;
  badge?: { text: string; tone?: string; state?: string };
  info: string;
  values: Record<string, ListGroup | number | string | null>;
};
type FrontierList = HTMLElement & { orders: { name: string; title: string; by: 'group' | 'newest' | 'alphabetical'; none?: string; info?: string }[]; items: ListItem[] };

export class ChatApp {
  private readonly context: PanelContext;
  private readonly layout: Layout;
  private readonly chats = new Map<string, ChatRecord>();
  private readonly sessions = new Map<string, Session>();
  private runtimes: Runtime[] = [];
  private workers: Worker[] = [];
  // Each project's name as it is now, which heads its group, by id.
  private projectNames = new Map<string, string>();
  private listOrder: ListOrder;
  // The chat or session the list last showed as chosen, undefined before it first drew; one chosen since, from
  // anywhere, has its group opened once.
  private listShown: Target | null | undefined = undefined;
  private selection: Selection = null;
  private filter = '';
  private conversation: Conversation | null = null;
  private form: NewChatForm | null = null;
  private loaded = false;
  // The chat last marked as shown to the person, until it is marked as left.
  private redrawQueued = false;
  private readonly list: FrontierList;
  private readonly sidebar: HTMLElement;
  private readonly listNew: HTMLElement;
  private readonly listEmpty: HTMLElement;
  private readonly root: HTMLElement;
  private readonly pending = new Map<string, string>();
  // The files each started chat's first prompt went with, held here only, until its agent has them or refused them.
  private readonly pendingFiles = new Map<string, readonly Attachment[]>();
  // The conversations of sessions no chat runs that this view sent the rules for real time; a chat's record keeps its own.
  private readonly rulesSent = new Set<string>();
  private runtimesAsked = 0;
  private drafts: Record<string, string>;
  private draftTimer = 0;
  private startTimer = 0;
  private tabTitle: string | null = null;
  private closing = false;
  // What the approvals badge last said, so it is told only of a change.
  private approvalsShown: string | null = null;

  constructor(context: PanelContext, layout: Layout) {
    this.context = context;
    this.layout = layout;
    this.drafts = context.surfacePreferences.get<Record<string, string>>('drafts', {});
    const kept = context.surfacePreferences.get<string>('listOrder', 'project');
    this.listOrder = LIST_ORDERS.find((order) => order === kept) ?? 'project';
    const t = this.t;
    // The groups the person shut, by key, are kept for the Surface too.
    const shut = context.surfacePreferences.get<string>('listCollapsed', '') ?? '';
    this.list = ds('frontier-list', { label: t('list.label'), order: this.listOrder, 'order-label': t('list.order'), 'order-info': t('info.list_order'), ...(shut === '' ? {} : { collapsed: shut }) }) as FrontierList;
    this.list.orders = [
      { name: 'project', title: t('list.order_project'), by: 'group', none: t('list.no_project'), info: t('info.group_project') },
      { name: 'active', title: t('list.order_active'), by: 'newest' },
      { name: 'created', title: t('list.order_created'), by: 'newest' },
      { name: 'title', title: t('list.order_title'), by: 'alphabetical' },
      { name: 'runtime', title: t('list.order_runtime'), by: 'group', info: t('info.group_runtime') },
      { name: 'worker', title: t('list.order_worker'), by: 'group', info: t('info.group_worker') },
    ];
    this.list.addEventListener('frontier-toggle', (event) => {
      const { key, expanded } = (event as CustomEvent<{ key: string; expanded: boolean }>).detail;
      const others = this.shutGroups().filter((each) => each !== key);
      this.context.surfacePreferences.set('listCollapsed', (expanded ? others : [...others, key]).join(' '));
    });
    this.list.addEventListener('frontier-order', (event) => {
      const chosen = (event as CustomEvent<{ order: string }>).detail.order;
      this.listOrder = LIST_ORDERS.find((value) => value === chosen) ?? 'project';
      this.context.surfacePreferences.set('listOrder', this.listOrder);
      this.drawList();
    });
    this.list.addEventListener('frontier-select', (event) => this.select(selectionOf((event as CustomEvent<{ key: string }>).detail.key)));
    const search = h('input', { type: 'search', placeholder: t('list.search'), 'aria-label': t('list.search'), ...info(t('list.search'), t('info.search')) });
    search.addEventListener('input', () => {
      this.filter = search.value.trim().toLowerCase();
      this.drawList();
    });
    this.listNew = h('button', { type: 'button', 'data-variant': 'primary', 'data-size': 'small', 'aria-description': t('info.new'), ...info(t('list.new'), t('info.new')), onclick: () => this.selectNew() }, icon('plus'), t('list.new'));
    this.listEmpty = ds('frontier-empty', { hidden: true },
      icon('chat'),
      h('h2', {}, t('list.empty')),
      h('button', { type: 'button', 'data-variant': 'primary', 'aria-description': t('info.new'), ...info(t('list.new'), t('info.new')), onclick: () => this.selectNew() }, icon('plus'), t('list.new')),
    );
    this.sidebar = h('nav', { class: 'list-pane', 'aria-label': t('list.label') },
      ds('frontier-stack', { fill: true, gap: '0' },
        ds('frontier-row', { padding: '3' },
          h('h1', {}, t('list.heading')),
          ds('frontier-spacer'),
          this.listNew,
        ),
        ds('frontier-row', { padding: '3', style: 'padding-block-start: 0' }, search),
        ds('frontier-scroll', {}, ds('frontier-stack', { padding: '2', gap: '1' }, this.list, this.listEmpty)),
      ),
    );
    this.root = h('div', { class: `chat ${layout}` });
  }

  readonly t = (token: string, values: Record<string, string | number> = {}): string => text(this.context, token, values);

  private get language(): string {
    return this.context.currentSurface.language();
  }

  async start(): Promise<void> {
    document.documentElement.lang = this.language;
    document.body.append(style(css), this.root);
    this.root.append(h('p', { role: 'status', 'aria-busy': 'true' }, this.t('app.loading')));
    document.addEventListener('keydown', (event) => {
      if (event.altKey && !event.ctrlKey && !event.metaKey && event.key.toLowerCase() === 'n') {
        event.preventDefault();
        this.selectNew();
      }
    });
    watchStore(this.context.store, 'chats/', (change) => void this.reloadChat(change.key, change.kind), () => void this.loadChats().then(() => this.queueRedraw()));
    // The Chats panel marks what the Chat panel in front of its Deck shows.
    if (this.layout === 'list') {
      onChatShown(this.context, (target) => {
        this.selection = selectionOf(target);
        if (this.loaded) this.drawList();
      });
    }
    this.context.sessions.onChanged((change) => void this.reloadSession(change.id, change.kind));
    this.context.runtimes.onChanged(() => void this.reloadRuntimes().then(() => this.form?.load()));
    this.context.workers.onChanged(() => void this.reloadWorkers().then(() => this.form?.load()));
    this.context.projects.onChanged(() => void this.reloadProjects().then(() => this.form?.load()));
    this.context.lifecycle.onFocus(() => this.conversation?.focus());
    this.context.lifecycle.onUnmount(() => {
      this.conversation?.dispose();
      window.clearTimeout(this.startTimer);
      this.flushDrafts();
    });
    await Promise.all([this.loadChats(), this.loadSessions(), this.reloadRuntimes(), this.reloadWorkers(), this.reloadProjects()]);
    this.loaded = true;
    this.drawBadge();
    this.settleStarts();
    if (this.layout === 'list') {
      this.drawAll();
      return;
    }
    this.selection = this.shownFor(this.context.instance.values());
    this.context.instance.onValuesChanged((values) => void this.follow(values));
    this.drawAll();
    this.announce();
  }

  // What this Panel Instance shows: what its values name, as it was opened on or set in its deck. One whose values
  // name a chat or a session that is gone shows none, rather than another in its place. One whose values name
  // nothing, a panel a person placed, rests on what such a panel last showed on this Surface.
  private shownFor(values: PanelValues): Selection {
    const named = this.followed(values);
    if (named !== null || names(values)) return named;
    let rest = this.context.surfacePreferences.get<Selection>('selection', null);
    if (rest?.kind === 'chat' && !this.chats.has(rest.id)) rest = null;
    if (rest?.kind === 'session' && !this.sessions.has(rest.id)) rest = null;
    if (rest?.kind === 'new') rest = null;
    if (rest === null && this.layout === 'conversation') rest = this.firstChat() ?? { kind: 'new', id: newId() };
    return rest;
  }

  // What values name: a chat Chat has; a chat not started yet, as its form; or a session, shown as the chat that
  // runs it when there is one.
  private followed(values: PanelValues): Selection {
    const chatId = values['chat'];
    if (typeof chatId === 'string' && this.chats.has(chatId)) return { kind: 'chat', id: chatId };
    if (typeof chatId === 'string' && chatId !== '' && values['new'] === true) return { kind: 'new', id: chatId };
    if (typeof chatId === 'string' && chatId !== '') return null;
    const sessionId = values['sessionId'];
    if (typeof sessionId !== 'string' || sessionId === '') return null;
    const chat = [...this.chats.values()].find((entry) => entry.sessionId === sessionId);
    if (chat) return { kind: 'chat', id: chat.id };
    return this.sessions.has(sessionId) ? { kind: 'session', id: sessionId } : null;
  }

  private firstChat(): Selection {
    const first = this.sortedChats()[0];
    return first ? { kind: 'chat', id: first.id } : null;
  }

  // Every chat as the store keeps it now, those it no longer keeps forgotten.
  private async loadChats(): Promise<void> {
    const keys = await this.context.store.list('chats/');
    if (!keys.ok) return;
    const kept = new Set(keys.value.map((key) => key.slice('chats/'.length)));
    for (const id of [...this.chats.keys()]) if (!kept.has(id)) this.chats.delete(id);
    await Promise.all(keys.value.map((key) => this.reloadChat(key, 'written', false)));
  }

  private async reloadChat(key: string, kind: 'written' | 'deleted', draw = true): Promise<void> {
    const id = key.slice('chats/'.length);
    if (kind === 'deleted') this.chats.delete(id);
    else {
      const chat = await this.context.store.getJson<ChatRecord>(key);
      if (chat.ok && chat.value) this.chats.set(id, chat.value);
      else if (chat.ok) this.chats.delete(id);
    }
    if (draw) this.queueRedraw();
  }

  private async loadSessions(): Promise<void> {
    const sessions = await this.context.sessions.list();
    if (!sessions.ok) return;
    this.sessions.clear();
    for (const session of sessions.value) this.sessions.set(session.id, session);
  }

  private async reloadSession(id: string, kind: 'added' | 'changed' | 'removed'): Promise<void> {
    if (kind === 'removed') this.sessions.delete(id);
    else {
      const session = await this.context.sessions.get(id);
      if (session.ok) this.sessions.set(id, session.value);
    }
    this.queueRedraw();
  }

  private async reloadRuntimes(): Promise<void> {
    this.runtimesAsked = Date.now();
    const runtimes = await this.context.runtimes.list();
    if (runtimes.ok) this.runtimes = runtimes.value;
    this.queueRedraw();
  }

  private async reloadWorkers(): Promise<void> {
    const workers = await this.context.workers.list();
    if (workers.ok) this.workers = workers.value;
    this.queueRedraw();
  }

  private async reloadProjects(): Promise<void> {
    const projects = await this.context.projects.list();
    if (projects.ok) this.projectNames = new Map(projects.value.map((project) => [project.id, project.name]));
    this.queueRedraw();
  }

  // The values this Panel Instance was handed, as when a single Target shows another chat in it, or as a person
  // set them: a chat made a moment ago is read before it is shown.
  private async follow(values: PanelValues): Promise<void> {
    const chatId = values['chat'];
    if (typeof chatId === 'string' && chatId !== '' && !this.chats.has(chatId)) await this.reloadChat(chatKey(chatId), 'written', false);
    const sessionId = values['sessionId'];
    if (typeof sessionId === 'string' && sessionId !== '' && !this.sessions.has(sessionId)) await this.reloadSession(sessionId, 'added');
    this.display(this.shownFor(values));
  }

  // What this panel shows is kept in its own values, so the Chats panel of its Deck marks it and the Deck keeps
  // it; values that name a chat that is gone stay, true to what the tab was opened on. Its tab is named by what
  // it shows.
  private announce(): void {
    if (this.layout === 'list') return;
    this.nameTab();
    const values = this.context.instance.values();
    if (this.selection === null && names(values) && this.followed(values) === null) return;
    const fields = this.selection?.kind === 'new' ? fieldsOfNew(this.selection.id) : fieldsOf(targetOf(this.selection), this.chatSessionOf(this.selection));
    if ((values.chat ?? '') === fields.chat && (values.sessionId ?? '') === fields.sessionId && (values.new ?? false) === fields.new) return;
    void this.context.panel.setValues(fields);
  }

  // The tab says the chat's name, as it is now; a new chat's form says so; the list and no chat leave it the
  // panel's own title.
  private nameTab(): void {
    if (this.layout === 'list') return;
    const title = this.selection?.kind === 'new' ? this.t('new.heading') : this.titleOf(this.selection);
    const clipped = title.length > 120 ? `${title.slice(0, 119).trimEnd()}…` : title;
    if (clipped === this.tabTitle) return;
    this.tabTitle = clipped;
    // A name the Deck could not keep is given again a moment on, unless the tab was named again meanwhile.
    void this.context.panel.setTitle(clipped).then((kept) => {
      if (kept.ok || kept.unavailable || !kept.retriable || this.tabTitle !== clipped) return;
      this.tabTitle = null;
      setTimeout(() => this.nameTab(), TITLE_AGAIN_MILLISECONDS);
    });
  }

  // What this tab showed is gone, or the person gave it up: a tab a Target holds closes itself, and a panel a
  // person placed, which only they remove, shows no chat. The compact panel has its list to go back to.
  private async leave(): Promise<void> {
    if (this.layout === 'conversation' && !this.closing) {
      this.closing = true;
      const closed = await this.context.panel.close();
      if (closed.ok) return;
      this.closing = false;
    }
    if (this.closing) return;
    this.display(null);
  }

  private chatSessionOf(selection: Selection): string | null {
    return selection?.kind === 'chat' ? this.chats.get(selection.id)?.sessionId ?? null : null;
  }

  private titleOf(selection: Selection): string {
    if (selection?.kind === 'chat') return this.chats.get(selection.id)?.title ?? '';
    if (selection?.kind === 'session') {
      const session = this.sessions.get(selection.id);
      return session ? this.sessionTitle(session) : '';
    }
    return '';
  }

  // What a session no chat runs is called: its name, or from a Frontier that names none, its runtime's.
  private sessionTitle(session: Session): string {
    return session.name?.() ?? this.t('list.session_title', { runtime: this.runtimeTitle(session.runtimeId) });
  }

  // A chat's session is named as the chat is; a name Frontier did not keep leaves the chat's own name standing.
  private async nameSession(chatId: string, title: string): Promise<void> {
    const sessionId = this.chats.get(chatId)?.sessionId ?? null;
    const session = sessionId === null ? undefined : this.sessions.get(sessionId);
    if (!session?.rename) return;
    const renamed = await session.rename(sessionName(title));
    if (!renamed.ok) void this.context.logger.warn('A chat\'s session was not renamed with it', { chatId, reason: renamed.message });
  }

  private requestOf(selection: Exclude<Selection, null>): OpenRequest | Promise<OpenRequest> {
    if (selection.kind === 'new') return requestForNew(this.context, this.t('new.heading'));
    return requestFor(targetOf(selection) ?? '', this.titleOf(selection), this.chatSessionOf(selection));
  }

  private queueRedraw(): void {
    if (!this.loaded || this.redrawQueued) return;
    this.redrawQueued = true;
    queueMicrotask(() => {
      this.redrawQueued = false;
      this.drawList();
      this.refreshMain();
      this.drawBadge();
      this.settleStarts();
    });
  }

  // Asks the Host after each chat that says it is starting, now and every while until none does: it ends a start that
  // Frontier stopped under, which nothing else would, and leaves one that runs.
  private settleStarts(): void {
    const starting = [...this.chats.values()].filter((chat) => chat.starting);
    if (starting.length === 0 || this.startTimer !== 0) return;
    for (const chat of starting) void this.call('settle-start', { chatId: chat.id });
    this.startTimer = window.setTimeout(() => {
      this.startTimer = 0;
      this.settleStarts();
    }, START_ASKED_MILLISECONDS);
  }

  // Whether a session is one a chat is starting: until the chat has it, it is listed as that chat alone.
  private isStarting(session: Session): boolean {
    return !session.isActive() && [...this.chats.values()].some((chat) => chat.starting && chat.sessionId === null
      && chat.runtimeId === session.runtimeId && chat.workerId === session.workerId && session.createdAt >= chat.starting.since);
  }

  // The approvals badge, which a person may pin to the workstation's badge dock: how many of Chat's chats have an agent
  // waiting for their approval, in warning tone, and nothing at none. Pressed, it opens the one that waited longest.
  private drawBadge(): void {
    // From the Host's record alone, which every view of Chat on the Surface reads alike, so none undoes what another set.
    const waiting = [...this.chats.values()].filter((chat) => (chat.sessionId ? this.sessions.get(chat.sessionId)?.pendingPermissions() ?? 0 : 0) > 0).length;
    const text = waiting > 0 ? String(waiting) : '';
    if (text === this.approvalsShown) return;
    this.approvalsShown = text;
    void this.context.badges.update('approvals', { text, variant: waiting > 0 ? 'warning' : null });
  }

  // Writes a change to a chat's record over the one read, as another write may have come first.
  private async changeChat(chatId: string, change: (chat: ChatRecord) => ChatRecord): Promise<Result> {
    const entry = await this.context.store.getJsonEntry<ChatRecord>(chatKey(chatId));
    if (!entry.ok) return entry;
    if (!entry.value) return failure(this.t('app.chat_gone'), false);
    const saved = await this.context.store.putJsonEntry({ key: chatKey(chatId), value: change(entry.value.value), revision: entry.value.revision });
    return saved.ok ? { ok: true, value: undefined } : saved;
  }

  // A new chat asked for in this panel. Its id is made when its tab opens, or here where it shows in place.
  private selectNew(): void {
    this.select({ kind: 'new', id: newId() });
  }

  // What the person chose in this panel. The Chats panel opens it in a Target of its Deck, where the Chat panel
  // in front then says what it shows. A Chat panel in a Target opens it too, so each tab stays on the chat it
  // was opened on: the tab already on that chat comes forward, or one is added, or a single Target shows it in
  // place of this one. A Chat panel outside every Target, and one whose Deck has nowhere to open, shows it in
  // place. The compact panel's own list is its own view.
  private select(selection: Selection): void {
    void this.go(selection);
  }

  private async go(selection: Selection): Promise<void> {
    if (this.layout === 'list') {
      if (selection === null) return;
      if (selection.kind !== 'new') {
        this.selection = selection;
        this.drawList();
      }
      // Where the Deck has no Target, the Shell says so in this panel's place; anything else that fails is kept.
      const opened = await openInChat(this.context, await this.requestOf(selection));
      if (!opened.ok && !opened.unavailable) void this.context.logger.warn('A chat did not open', { reason: opened.message });
      return;
    }
    if (selection !== null && !sameSelection(selection, this.selection) && await inTarget(this.context)) {
      const opened = await openInChat(this.context, await this.requestOf(selection), this.layout === 'compact' ? 'chat-compact' : 'chat');
      if (opened.ok) return;
    }
    this.display(selection);
  }

  // Shows it in this panel.
  private display(selection: Selection): void {
    const same = JSON.stringify(selection) === JSON.stringify(this.selection);
    this.selection = selection;
    this.context.surfacePreferences.set('selection', selection);
    if (!this.loaded) return;
    if (!same || !this.conversation && !this.form) this.drawAll();
    if (!same) this.announce();
    if (selection?.kind === 'new') this.form?.focus();
    else this.conversation?.focus();
  }

  private sortedChats(): ChatRecord[] {
    return [...this.chats.values()].sort((a, b) => (b.lastPromptAt ?? b.createdAt) - (a.lastPromptAt ?? a.createdAt));
  }

  private runtimeTitle(id: string): string {
    const runtime = this.runtimes.find((entry) => entry.id === id);
    if (runtime) return runtime.title;
    // A runtime offered after this view loaded its list: ask again, at most every ten seconds.
    if (Date.now() - this.runtimesAsked > 10_000) {
      this.runtimesAsked = Date.now();
      void this.reloadRuntimes();
    }
    return this.t('app.unknown_runtime');
  }

  private workerTitle(id: string): string {
    return this.workers.find((worker) => worker.id === id)?.title() ?? this.t('app.unknown_worker');
  }

  private stateOf(session: Session | null, chat: ChatRecord | null): State {
    return stateOf(session, chat, this.t, session ? this.conversation?.waiting(session.id) ?? null : null);
  }


  // A chat's project by its name as it is now, the name it had when the chat started where Frontier no longer knows
  // it; null for a chat in no project.
  private projectName(chat: ChatRecord): string | null {
    if (!chat.project) return null;
    return this.projectNames.get(chat.project.projectId) ?? chat.project.title;
  }

  private projectLabelOf(chat: ChatRecord): string | null {
    const name = this.projectName(chat);
    if (name === null) return null;
    return chat.project?.branch ? `${name} · ${chat.project.branch}` : name;
  }

  // The chats and the public sessions no chat runs, as the list groups and orders them: each by its project, when last
  // active and created, its name, runtime and worker. A line under a name leaves out what its group already says.
  private drawList(): void {
    const t = this.t;
    const now = Date.now();
    const order = this.listOrder;
    const matches = (value: string) => this.filter === '' || value.toLowerCase().includes(this.filter);
    const item = (selection: Selection, title: string, detail: (string | null)[], state: State, values: ListItem['values']): ListItem => ({
      key: targetOf(selection) ?? '',
      title,
      detail: detail.filter(Boolean).join(' · '),
      badge: { text: state.label, tone: tones[state.state], state: state.state },
      info: t(selection?.kind === 'chat' ? 'info.open_chat' : 'info.open_session'),
      values,
    });
    const place = (id: string, name: string | null) => (name === null ? null : { key: id, title: name });
    const chats = [...this.chats.values()]
      .filter((chat) => matches(`${chat.title} ${this.runtimeTitle(chat.runtimeId)} ${this.workerTitle(chat.workerId)} ${this.projectLabelOf(chat) ?? ''}`))
      .map((chat) => {
        const session = chat.sessionId ? this.sessions.get(chat.sessionId) ?? null : null;
        const active = chat.lastPromptAt ?? chat.createdAt;
        return item({ kind: 'chat', id: chat.id }, chat.title, [
          order === 'runtime' ? this.workerTitle(chat.workerId) : this.runtimeTitle(chat.runtimeId),
          order === 'project' ? chat.project?.branch ?? null : this.projectLabelOf(chat),
          ago(order === 'created' ? chat.createdAt : active, now, this.language),
        ], this.stateOf(session, chat), {
          project: place(chat.project?.projectId ?? '', this.projectName(chat)),
          active,
          created: chat.createdAt,
          title: chat.title,
          runtime: { key: chat.runtimeId, title: this.runtimeTitle(chat.runtimeId) },
          worker: { key: chat.workerId, title: this.workerTitle(chat.workerId) },
        });
      });
    const chatSessions = new Set([...this.chats.values()].map((chat) => chat.sessionId).filter(Boolean));
    const sessions = [...this.sessions.values()]
      .filter((session) => !chatSessions.has(session.id) && !this.isStarting(session) && session.visibility === 'public' && matches(`${this.sessionTitle(session)} ${this.runtimeTitle(session.runtimeId)} ${this.workerTitle(session.workerId)}`))
      .map((session) => {
        const title = this.sessionTitle(session);
        const projectId = session.projectId();
        const project = projectId === null ? null : this.projectNames.get(projectId) ?? projectId;
        const active = session.lastPromptAt() ?? session.createdAt;
        return item({ kind: 'session', id: session.id }, title, [
          order === 'worker' ? null : this.workerTitle(session.workerId),
          order === 'project' ? null : project,
          ago(order === 'created' ? session.createdAt : active, now, this.language),
        ], this.stateOf(session, null), {
          project: place(projectId ?? '', project),
          active,
          created: session.createdAt,
          title,
          runtime: { key: session.runtimeId, title: this.runtimeTitle(session.runtimeId) },
          worker: { key: session.workerId, title: this.workerTitle(session.workerId) },
        });
      });
    this.list.items = [...chats, ...sessions];
    const selected = targetOf(this.selection);
    if (selected !== null && this.listShown !== undefined && selected !== this.listShown) this.open(chats.concat(sessions).find((each) => each.key === selected));
    this.listShown = selected;
    if (selected === null) this.list.removeAttribute('selected');
    else this.list.setAttribute('selected', selected);
    this.list.setAttribute('empty', t('list.no_match'));
    const none = this.filter === '' && chats.length + sessions.length === 0;
    this.list.hidden = none;
    this.listNew.hidden = none;
    this.listEmpty.hidden = !none;
  }

  private shutGroups(): string[] {
    return (this.list.getAttribute('collapsed') ?? '').split(' ').filter((each) => each !== '');
  }

  // The list never opens a group by itself: a chat chosen from elsewhere, such as one opened in the Deck or just
  // started, opens the group it is in, as the list now groups, where this panel shows the list.
  private open(item: ListItem | undefined): void {
    if (this.layout === 'conversation') return;
    const group = item?.values[this.listOrder];
    if (group === null || typeof group !== 'object') return;
    const shut = this.shutGroups();
    if (!shut.includes(group.key)) return;
    const others = shut.filter((each) => each !== group.key);
    if (others.length === 0) this.list.removeAttribute('collapsed');
    else this.list.setAttribute('collapsed', others.join(' '));
    this.context.surfacePreferences.set('listCollapsed', others.join(' '));
  }

  private conversationHost(): ConversationHost {
    return {
      t: this.t,
      language: this.language,
      layout: this.layout === 'compact' ? 'compact' : 'wide',
      copy: async (value) => (await this.context.clipboard.copy(value)).ok,
      speech: { transcription: this.context.speechTranscription, synthesis: this.context.speechSynthesis },
      back: () => this.select(null),
      newChat: () => this.selectNew(),
      pending: (key) => this.pending.get(key) ?? null,
      pendingFiles: (key) => this.pendingFiles.get(key) ?? [],
      settled: (key) => {
        this.pending.delete(key);
        this.pendingFiles.delete(key);
      },
      runtimeTitle: (id) => this.runtimeTitle(id),
      workerTitle: (id) => this.workerTitle(id),
      draft: (key) => this.drafts[key] ?? '',
      saveDraft: (key, value) => {
        if (value === '') delete this.drafts[key];
        else this.drafts[key] = value;
        window.clearTimeout(this.draftTimer);
        this.draftTimer = window.setTimeout(() => this.flushDrafts(), 500);
      },
      width: () => (this.context.surfacePreferences.get<Width>('width', 'column') === 'fill' ? 'fill' : 'column'),
      setWidth: (width) => this.context.surfacePreferences.set('width', width),
      promptName: async (title, value) => {
        const answer = await this.context.modals.prompt({ title, fields: [{ type: 'text', key: 'title', label: this.t('conversation.title_field'), default: value, required: true }], submitLabel: this.t('conversation.rename_submit') });
        return answer.ok && answer.value ? String(answer.value.title ?? '') : null;
      },
      confirm: async (title, message, label) => {
        const answer = await this.context.modals.confirm({ title, message, confirmLabel: label, danger: true });
        return answer.ok && answer.value === true;
      },
      // An older Frontier gives no toasts, and the act finishes there all the same.
      toast: (toast) => void this.context.toasts?.show(toast),
      openFile: (session, file) => openFile(this.context, session, file),
      waitingChanged: () => this.queueRedraw(),
      context: this.context,
    };
  }

  private flushDrafts(): void {
    this.context.surfacePreferences.set('drafts', this.drafts);
  }

  private call<T>(methodId: string, input: Record<string, unknown>): Promise<Result<T>> {
    return this.context.methods.call<T>(applicationId, methodId, input);
  }

  private handleFor(selection: Selection): ChatHandle | null {
    if (selection?.kind === 'chat') {
      const chat = this.chats.get(selection.id);
      if (!chat) return null;
      const session = () => (chat.sessionId ? this.sessions.get(chat.sessionId) ?? null : null);
      return {
        key: `chat:${chat.id}`,
        record: chat,
        title: () => chat.title,
        runtimeId: chat.runtimeId,
        workerId: chat.workerId,
        meta: () => [this.t('conversation.on_worker', { runtime: this.runtimeTitle(chat.runtimeId), worker: this.workerTitle(chat.workerId) }), projectLabel(chat.project) ?? this.t('conversation.no_project')].join(' · '),
        session,
        models: () => this.runtimes.find((runtime) => runtime.id === chat.runtimeId)?.on(chat.workerId)?.models ?? [],
        permissionModes: () => this.runtimes.find((runtime) => runtime.id === chat.runtimeId)?.permissionModes ?? [],
        keepPermissionMode: (mode) => this.changeChat(chat.id, (current) => ({ ...current, permissionMode: mode })),
        prompt: async (prompt: ChatPrompt, spoken: boolean) => {
          const answer = await this.call<PromptChatOutput>('prompt-chat', { chatId: chat.id, prompt: prompt as unknown, spoken, wait: false });
          if (answer.ok && answer.value.sessionId !== null && !this.sessions.has(answer.value.sessionId)) await this.reloadSession(answer.value.sessionId, 'added');
          return answer;
        },
        end: async () => this.call('end-chat', { chatId: chat.id }),
        resume: async () => {
          const answer = await this.call<{ sessionId: string | null }>('resume-chat', { chatId: chat.id, wait: false });
          if (answer.ok && answer.value.sessionId !== null) await this.reloadSession(answer.value.sessionId, 'added');
          return answer.ok ? { ok: true, value: undefined } : answer;
        },
        rename: async (title: string) => {
          const changed = await this.changeChat(chat.id, (current) => ({ ...current, title }));
          if (changed.ok) await this.nameSession(chat.id, title);
          return changed;
        },
        remove: async () => {
          const answer = await this.call('remove-chat', { chatId: chat.id });
          if (answer.ok) {
            this.chats.delete(chat.id);
            await this.leave();
          }
          return answer.ok ? { ok: true, value: undefined } : answer;
        },
      };
    }
    if (selection?.kind === 'session') {
      const id = selection.id;
      const session = () => this.sessions.get(id) ?? null;
      const first = session();
      if (!first) return null;
      return {
        key: `session:${id}`,
        record: null,
        title: () => this.sessionTitle(session() ?? first),
        runtimeId: first.runtimeId,
        workerId: first.workerId,
        meta: () => this.t('conversation.on_worker', { runtime: this.runtimeTitle(first.runtimeId), worker: this.workerTitle(first.workerId) }),
        session,
        models: () => this.runtimes.find((runtime) => runtime.id === first.runtimeId)?.on(first.workerId)?.models ?? [],
        permissionModes: () => this.runtimes.find((runtime) => runtime.id === first.runtimeId)?.permissionModes ?? [],
        keepPermissionMode: null,
        prompt: async (prompt: ChatPrompt, spoken: boolean) => {
          const live = session();
          if (!live) return failure(this.t('app.session_gone'), false);
          const conversation = live.agentSessionId() ?? live.id;
          const rules = spoken && !this.rulesSent.has(conversation);
          const sent = await live.prompt({ prompt: spoken ? spokenPrompt(prompt, rules) : prompt });
          // A queued turn may never reach the agent, so the rules in it are not counted on.
          if (sent.ok && rules && !sent.value.queued) this.rulesSent.add(conversation);
          if (sent.ok && losesRules(prompt)) this.rulesSent.delete(conversation);
          return sent;
        },
        end: async () => {
          const confirmed = await this.conversationHost().confirm(this.t('conversation.end_session_title'), this.t('conversation.end_session_message'), this.t('conversation.end'));
          if (!confirmed) return { ok: true, value: undefined };
          return this.context.sessions.end(id);
        },
        resume: null,
        rename: first.rename ? async (title: string) => (await session()?.rename?.(title)) ?? failure(this.t('app.session_gone'), false) : null,
        remove: null,
      };
    }
    return null;
  }

  private refreshMain(): void {
    if (this.selection?.kind === 'chat' || this.selection?.kind === 'session') {
      const handle = this.handleFor(this.selection);
      if (!handle) {
        // What it showed is gone: a tab opened on a chat closes rather than show another chat in its place, and
        // a panel a person placed shows none. A session no chat runs may come back, so its tab stays.
        const wasChat = this.selection.kind === 'chat';
        this.selection = null;
        this.drawAll();
        this.announce();
        if (wasChat) void this.leave();
        return;
      }
      this.conversation?.update(handle);
      this.announce();
    } else if (this.selection?.kind === 'new' && this.chats.has(this.selection.id) && !this.pending.has(`chat:${this.selection.id}`)) {
      // The chat this form was to start was started from another view of the same tab.
      this.display({ kind: 'chat', id: this.selection.id });
    } else if (this.selection === null && this.layout === 'conversation') {
      // A chat it was opened on, read once it is there.
      const named = this.followed(this.context.instance.values());
      if (named !== null) this.display(named);
    }
  }

  private drawAll(): void {
    this.conversation?.dispose();
    this.conversation = null;
    this.form = null;
    this.drawList();
    if (this.layout === 'list') {
      this.root.replaceChildren(this.sidebar);
      return;
    }
    let main: HTMLElement;
    const handle = this.handleFor(this.selection);
    if (handle) {
      this.conversation = new Conversation(this.conversationHost(), handle);
      main = this.conversation.element;
    } else if (this.selection?.kind === 'new') {
      const defaults = (): NewChatDefaults => this.context.surfacePreferences.get<NewChatDefaults>('defaults', {});
      this.form = new NewChatForm({
        t: this.t,
        language: this.language,
        copy: async (value) => (await this.context.clipboard.copy(value)).ok,
        context: this.context,
        layout: this.layout === 'compact' ? 'compact' : 'wide',
        defaults,
        saveDefaults: (value) => this.context.surfacePreferences.set('defaults', value),
        runtimesListed: (runtimes) => {
          this.runtimes = runtimes;
          this.runtimesAsked = Date.now();
          this.queueRedraw();
        },
        chatId: this.selection.id,
        // The chat takes the id its form was opened on, so this tab is the chat's: it shows it in place.
        created: (chatId, prompt, attachments) => {
          this.pending.set(`chat:${chatId}`, prompt);
          if (attachments.length > 0) this.pendingFiles.set(`chat:${chatId}`, attachments);
          void this.reloadChat(chatKey(chatId), 'written', false).then(async () => {
            await this.loadSessions();
            this.display({ kind: 'chat', id: chatId });
          });
        },
        // The compact panel goes back to its list, and a tab in a Target closes itself.
        cancel: () => void this.leave(),
      });
      main = this.form.element;
    } else {
      main = h('main', { class: 'main' }, ds('frontier-stack', { fill: true, justify: 'center' }, ds('frontier-empty', {},
        icon('chat'),
        h('h2', {}, gone(this.context.instance.values()) ? this.t('app.chat_gone') : this.t('app.empty_heading')),
        h('button', { type: 'button', 'data-variant': 'primary', 'aria-description': this.t('info.new'), ...info(this.t('list.new'), this.t('info.new')), onclick: () => this.selectNew() }, icon('plus'), this.t('list.new')),
      )));
    }
    if (this.layout === 'compact') this.root.replaceChildren(this.selection === null ? this.sidebar : main);
    else this.root.replaceChildren(main);
  }

}

export function mountChat(context: PanelContext, layout: Layout): Promise<void> {
  return new ChatApp(context, layout).start();
}

// Whether a panel's values name a chat or a session, there or gone.
function names(values: PanelValues): boolean {
  return (typeof values['chat'] === 'string' && values['chat'] !== '') || (typeof values['sessionId'] === 'string' && values['sessionId'] !== '');
}

// Whether values name a chat or session that is no longer there; a new chat's form left unsent names none.
function gone(values: PanelValues): boolean {
  return names(values) && values['new'] !== true;
}

function sameSelection(one: Selection, other: Selection): boolean {
  return one?.kind === other?.kind && one?.id === other?.id;
}

function selectionOf(target: Target | null): Selection {
  if (target === null) return null;
  if (target.startsWith('session:')) return { kind: 'session', id: target.slice('session:'.length) };
  return { kind: 'chat', id: target };
}

function targetOf(selection: Selection): Target | null {
  if (selection === null || selection.kind === 'new') return null;
  return selection.kind === 'session' ? `session:${selection.id}` : selection.id;
}

export type State = { state: 'approval' | 'running' | 'queued' | 'idle' | 'inactive' | 'ended' | 'starting' | 'failed'; label: string };

// waiting is how many requests the session's agent holds as a view heard them, null to take the Host's record's count.
export function stateOf(session: Session | null, chat: ChatRecord | null, t: (token: string) => string, waiting: number | null = null): State {
  if (chat?.starting) return { state: 'starting', label: t('state.starting') };
  if (!session && chat?.startFailure) return { state: 'failed', label: t('state.failed') };
  if (!session) return { state: 'ended', label: t('state.ended') };
  if (!session.isActive()) return { state: 'inactive', label: t('state.inactive') };
  // Its turn runs too, but waiting for the person's approval is what they can act on.
  if ((waiting ?? session.pendingPermissions()) > 0) return { state: 'approval', label: t('state.approval') };
  const turn = session.currentTurn();
  if (turn && turn.startedAt !== null) return { state: 'running', label: t('state.running') };
  if (turn) return { state: 'queued', label: t('state.queued') };
  return { state: 'idle', label: t('state.idle') };
}

const tones: Record<State['state'], string> = { approval: 'warning', running: 'success', queued: 'warning', inactive: 'warning', idle: 'muted', ended: 'muted', starting: 'accent', failed: 'danger' };

export function stateBadge(state: State): HTMLElement {
  return ds('frontier-badge', { 'data-tone': tones[state.state], 'data-state': state.state }, state.label);
}
