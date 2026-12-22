import type {
  AgentDefinitionSummary,
  FieldValues,
  PermissionMode,
  Project,
  Result,
  Runtime,
  SurfaceContext,
  Worker,
} from '../../../application';
import type { Attachment } from '../attachments.ts';
import { type CreateChatInput, type CreateChatOutput, applicationId, isPermissionMode, offeredModes, permissionModeKey } from '../shared.ts';
import { failedToast } from '../text.ts';
import { attachmentsOf, drawChips, takeFiles } from './attaching.ts';
import { ds, h, icon, info, say } from './dom.ts';
import type { ViewEnvironment } from './environment.ts';

// What a Surface last started a chat with, so its next new chat starts the same and most need only a prompt: the
// worker, the runtime and the model on it, and the project and where in it. A form not sent keeps nothing.
export interface NewChatDefaults {
  runtimeId?: string;
  workerId?: string;
  // The model of that runtime, and its settings; null for the agent's default.
  model?: { modelId: string; settings: FieldValues } | null;
  // '' for no project.
  projectId?: string;
  // A new worktree, or the project's own checkout. Another session's worktree is not kept, as it comes and goes.
  workIn?: 'new' | 'checkout';
}

export interface NewChatHost extends ViewEnvironment {
  context: SurfaceContext;
  layout: 'wide' | 'compact';
  defaults(): NewChatDefaults;
  saveDefaults(defaults: NewChatDefaults): void;
  // The id the chat takes: the one this form's tab was opened on.
  chatId: string;
  // The chat started, with the words and the files of its first prompt, which the view holds until the agent has them.
  created(chatId: string, prompt: string, attachments: readonly Attachment[]): void;
  // The runtimes as this form last listed them, so the list beside it names them too.
  runtimesListed(runtimes: Runtime[]): void;
  cancel: (() => void) | null;
}

interface Data {
  runtimes: Runtime[];
  workers: Worker[];
  projects: Project[];
  definitions: AgentDefinitionSummary[];
  // The permission mode the last chat started from this form started in, kept in Chat's store; null for none yet.
  permissionMode: PermissionMode | null;
}

// The Design System's frontier-session-start as this view hands it the installation and reads the choices, in the shapes
// its document gives.
interface SessionStartValue {
  workerId: string;
  runtimeId: string;
  model: { modelId: string; settings: FieldValues } | null;
  runtimeOptions: FieldValues;
  permissionMode: string | null;
  // '' for no project.
  projectId: string;
  // '' for a new worktree of the project, or the id of a workspace of it to share.
  workspaceId: string;
  workName: string;
  // The branch that exists a new worktree is to be on, '' until it is named; null for a new branch or a workspace.
  branch: string | null;
}

interface SessionStartElement extends HTMLElement {
  workers: readonly { id: string; title: string; connected: boolean }[];
  runtimes: readonly unknown[];
  projects: readonly (Project & { branches?: readonly string[] })[];
  get value(): SessionStartValue;
  set value(value: Partial<SessionStartValue>);
  readonly ready: boolean;
  labels: Record<string, string>;
}

// The element's words by its own names, each from this token of Chat's.
const sessionStartLabels: Record<string, string> = {
  worker: 'new.worker', project: 'new.project', workspace: 'new.project_workspace', workName: 'new.work_name', runtime: 'new.runtime', model: 'new.model',
  permissions: 'new.permissions', workerOffline: 'new.worker_offline', workerMissing: 'new.worker_missing', workerGone: 'new.worker_gone',
  runtimeGone: 'new.runtime_gone', stateMissing: 'new.state_missing', stateReady: 'new.state_ready', stateNotReady: 'new.state_not_ready',
  stateUnknown: 'new.state_unknown', readyBadge: 'new.state_ready_badge', ready: 'new.ready', notReady: 'new.not_ready', notReported: 'new.not_reported',
  notSignedIn: 'new.not_signed_in', signIn: 'new.sign_in', signInElsewhere: 'new.sign_in_elsewhere', readyElsewhere: 'new.ready_elsewhere',
  useWorker: 'new.use_worker', workerDisconnected: 'new.worker_disconnected', defaultModel: 'new.default_model', findModel: 'new.find_model',
  noModel: 'new.no_model', noModels: 'new.no_models', starHint: 'model.star_hint', noProject: 'new.no_project', noProjects: 'new.no_projects',
  aboutProject: 'new.about_project', about: 'new.about_setting', find: 'new.find', noMatch: 'new.no_match', newBranchFrom: 'new.new_branch_from',
  checkout: 'new.checkout', workNamePlaceholder: 'new.work_name_placeholder', setupRuns: 'new.setup_runs',
  existingBranch: 'new.existing_branch', branch: 'new.branch', branchPlaceholder: 'new.branch_placeholder', info_branch: 'info.branch',
  permission_ask: 'permission.ask', permission_auto: 'permission.auto', permission_allow: 'permission.allow',
  permission_ask_description: 'permission.ask_description', permission_auto_description: 'permission.auto_description',
  permission_allow_description: 'permission.allow_description',
  info_worker: 'info.worker', info_project: 'info.project', info_workspace: 'info.project_workspace', info_workName: 'info.work_name',
  info_runtime: 'info.runtime', info_model: 'info.model', info_setting: 'info.setting', info_option: 'info.runtime_option',
  info_permissions: 'info.permission_mode', info_useWorker: 'info.use_worker', info_signIn: 'info.sign_in',
};

let fieldCounter = 0;

// A field's label and its control, which says what it does in the info bar, titled by the field's label.
function field(label: string, shown: HTMLElement, said: string): HTMLElement {
  fieldCounter += 1;
  say(shown, label, said);
  // A combobox is labelled through the select it holds, which names its field.
  const control = shown.localName === 'frontier-combobox' ? shown.querySelector('select') ?? shown : shown;
  const id = control.id || `field-${fieldCounter}`;
  control.id = id;
  return h('div', { class: 'field' }, h('div', { class: 'field-label' }, h('label', { for: id }, label)), shown);
}

export class NewChatForm {
  readonly element: HTMLElement;
  private readonly body: HTMLElement;
  private readonly host: NewChatHost;
  private data: Data = { runtimes: [], workers: [], projects: [], definitions: [], permissionMode: null };
  // The Surface's last choices are handed over once, as the form first has a runtime and a worker; after that the
  // choices are the person's own.
  private given = false;
  private busy = false;
  // The local branches of each project asked about, by its id, for a new worktree on a branch that exists.
  private readonly branches = new Map<string, readonly string[]>();
  // The files the first prompt goes with, as the person attached them.
  private attachments: Attachment[] = [];
  private readonly prompt = h('textarea', { name: 'prompt', rows: '5' });
  private readonly chips = ds('frontier-row', { wrap: true, gap: '2', class: 'chips' });
  private readonly attachButton = h('button', { type: 'button', 'data-variant': 'ghost', 'data-size': 'small' });
  private readonly fileInput = h('input', { type: 'file', multiple: true, class: 'visually-hidden', tabindex: '-1' });
  private readonly title = h('input', { type: 'text', name: 'title' });
  private readonly problem = h('div', { class: 'message', 'data-tone': 'danger', role: 'alert' });
  // Where it runs, which agent and how far it acts alone, drawn by Frontier as in every form that starts a session:
  // the worker, the project, the runtime, the model, its settings and the permission mode, then whether it is ready.
  private readonly choices = ds('frontier-session-start') as SessionStartElement;
  private readonly options = h('details', { class: 'options' });
  private readonly optionsBody = h('div', { class: 'grid' });
  private readonly start = h('button', { type: 'submit', 'data-variant': 'primary' });
  private readonly form: HTMLFormElement;
  private readonly definition = h('select', { name: 'agentDefinition' });
  private readonly definitionField: HTMLElement;

  constructor(host: NewChatHost) {
    this.host = host;
    const t = host.t;
    this.prompt.placeholder = t('new.prompt_placeholder');
    this.prompt.setAttribute('aria-description', t('info.prompt'));
    this.title.placeholder = t('new.title_placeholder');
    this.start.textContent = t('new.start');
    say(this.start, t('new.start'), t('info.start'));
    this.attachButton.append(icon('attach'), t('composer.attach_label'));
    say(this.attachButton, t('composer.attach_label'), t('info.attach_first'));
    say(this.fileInput, t('composer.attach_label'), t('info.attach_first'));
    this.attachButton.addEventListener('click', () => this.fileInput.click());
    this.fileInput.addEventListener('change', () => {
      void this.addFiles([...(this.fileInput.files ?? [])]);
      this.fileInput.value = '';
    });
    this.definitionField = ds('frontier-combobox', { placeholder: t('new.find'), empty: t('new.no_match') }, this.definition);
    this.choices.labels = Object.fromEntries(Object.entries(sessionStartLabels).map(([name, token]) => [name, t(token)]));
    // An older Frontier signs nothing in, and tells of no runtime that it is not signed in.
    if (host.context.currentSurface.type === 'workstation') this.choices.setAttribute('sign-in', '');
    this.choices.addEventListener('frontier-change', () => {
      void this.loadBranches();
      this.draw();
    });
    this.choices.addEventListener('frontier-sign-in', (event) => void this.signIn((event as CustomEvent<{ runtimeId: string; workerId: string }>).detail));
    this.choices.addEventListener('frontier-star', (event) => void this.star((event as CustomEvent<{ runtimeId: string; modelId: string; starred: boolean }>).detail));
    this.options.append(h('summary', info(t('new.more_options'), t('info.options')), h('strong', {}, t('new.more_options'))), this.optionsBody);
    this.form = h('form', { 'aria-labelledby': 'new-chat-heading' },
      h('h2', { id: 'new-chat-heading' }, t('new.heading')),
      field(t('new.prompt'), this.prompt, t('info.prompt')),
      ds('frontier-row', { wrap: true, gap: '2' }, this.attachButton, this.fileInput, this.chips),
      this.choices,
      this.options,
      this.problem,
      ds('frontier-row', { justify: 'end' },
        host.cancel ? h('button', { type: 'button', 'data-variant': 'ghost', ...info(t('new.cancel'), t('info.cancel')), onclick: () => host.cancel?.() }, t('new.cancel')) : null,
        this.start,
      ),
    );
    this.body = ds('frontier-scroll', {}, this.form);
    this.element = h('main', { class: 'main new-chat' }, ds('frontier-stack', { fill: true, gap: '0' }, this.body));
    this.form.addEventListener('submit', (event) => {
      event.preventDefault();
      void this.submit();
    });
    takeFiles(this.form, this.prompt, (files) => void this.addFiles(files));
    this.prompt.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        void this.submit();
      }
    });
    this.form.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && host.cancel) {
        event.preventDefault();
        host.cancel();
      }
    });
    void this.load();
  }

  focus(): void {
    this.prompt.focus();
  }

  private async addFiles(files: File[]): Promise<void> {
    this.attachments.push(...await attachmentsOf(files));
    this.problem.textContent = '';
    this.drawChips();
  }

  private drawChips(): void {
    drawChips(this.chips, this.attachments, this.host.language, this.host.t, () => this.drawChips(), this.attachButton);
  }

  async load(): Promise<void> {
    const context = this.host.context;
    const [runtimes, workers, projects, definitions, permissionMode] = await Promise.all([
      context.runtimes.list(),
      context.workers.list(),
      context.projects.list(),
      context.agentDefinitions.list(),
      context.store.getJson<unknown>(permissionModeKey),
    ]);
    this.data = {
      runtimes: runtimes.ok ? runtimes.value : [],
      workers: workers.ok ? workers.value : [],
      projects: projects.ok ? projects.value : [],
      definitions: definitions.ok ? definitions.value : [],
      permissionMode: permissionMode.ok && isPermissionMode(permissionMode.value) ? permissionMode.value : null,
    };
    if (runtimes.ok) this.host.runtimesListed(runtimes.value);
    const failed = [runtimes, workers].find((answer) => !answer.ok);
    this.problem.textContent = failed && !failed.ok ? failed.message : '';
    // An older Frontier keeps no stars, and every model is listed there.
    const stars = context.runtimes.setFavorite !== undefined;
    this.choices.workers = this.data.workers.map((worker) => ({ id: worker.id, title: worker.title(), connected: worker.isConnected() }));
    this.choices.runtimes = this.data.runtimes.map((runtime) => ({
      id: runtime.id,
      title: runtime.title,
      permissionModes: offeredModes(runtime.permissionModes),
      options: runtime.options,
      on: Object.fromEntries(this.data.workers.flatMap((worker) => {
        const report = runtime.on(worker.id);
        if (report === null) return [];
        const models = report.models.map((model) => ({ label: model.label, versions: model.versions.map(({ favorite, ...version }) => (stars ? { ...version, favorite: favorite === true } : version)) }));
        return [[worker.id, { ready: report.ready, reason: report.reason, signedIn: report.signedIn, models }]];
      })),
    }));
    this.giveProjects();
    if (!this.given && this.data.runtimes.length > 0 && this.data.workers.length > 0) {
      this.given = true;
      this.choices.value = this.remembered();
    }
    this.draw();
  }

  private giveProjects(): void {
    this.choices.projects = this.data.projects.map((project) => {
      const branches = this.branches.get(project.id);
      return branches === undefined ? project : { ...project, branches };
    });
  }

  // The local branches of the project chosen, once a branch that exists is asked for; a branch only its remote has is
  // typed. One that a worktree of the project is on already is among its workspaces instead.
  private async loadBranches(): Promise<void> {
    const chosen = this.choices.value;
    const project = this.data.projects.find((entry) => entry.id === chosen.projectId);
    if (chosen.branch === null || project === undefined || this.branches.has(project.id)) return;
    const read = await this.host.context.projects.readRepository(project.workerId, project.directory);
    if (!read.ok) return;
    this.branches.set(project.id, read.value.branches);
    this.giveProjects();
  }

  // What this Surface last started a chat with, as the choices the form starts from, and the permission mode the last
  // chat started in. Frontier keeps each where the worker and runtime chosen still offer it.
  private remembered(): Partial<SessionStartValue> {
    const saved = this.host.defaults();
    const project = this.data.projects.find((entry) => entry.id === saved.projectId);
    const checkout = project?.workspaces.find((workspace) => workspace.kind === 'checkout');
    return {
      ...(saved.workerId ? { workerId: saved.workerId } : {}),
      ...(saved.runtimeId ? { runtimeId: saved.runtimeId } : {}),
      ...(saved.model ? { model: { modelId: saved.model.modelId, settings: saved.model.settings } } : {}),
      ...(saved.projectId ? { projectId: saved.projectId, workspaceId: saved.workIn === 'checkout' && checkout ? checkout.id : '' } : {}),
      ...(this.data.permissionMode !== null ? { permissionMode: this.data.permissionMode } : {}),
    };
  }

  private draw(): void {
    const t = this.host.t;
    if (this.data.runtimes.length === 0 || this.data.workers.length === 0) {
      const runtimesMissing = this.data.runtimes.length === 0;
      this.body.replaceChildren(ds('frontier-stack', { fill: true, justify: 'center' }, ds('frontier-empty', {},
        icon('chat'),
        h('h2', {}, t(runtimesMissing ? 'new.no_runtimes_heading' : 'new.no_workers_heading')),
        h('button', { type: 'button', 'data-variant': 'primary', ...info(t('new.check_again'), t('info.check_again')), onclick: () => void this.load() }, t('new.check_again')),
      )));
      return;
    }
    if (!this.body.contains(this.form)) this.body.replaceChildren(this.form);
    const definition = this.definition.value;
    this.definition.replaceChildren(
      h('option', { value: '', selected: definition === '' }, t('new.default_definition')),
      ...this.data.definitions.filter((entry) => entry.id !== 'default').map((entry) => h('option', { value: entry.id, selected: entry.id === definition }, entry.title)));
    this.optionsBody.replaceChildren(
      field(t('new.definition'), this.definitionField, t('info.definition')),
      field(t('new.title'), this.title, t('info.title')),
    );
    this.start.disabled = this.busy || !this.choices.ready;
    this.start.setAttribute('aria-busy', String(this.busy));
  }

  // Every choice and the prompt stay as they are while the person signs in, in the Surface's own modal.
  private async signIn(options: { runtimeId: string; workerId: string }): Promise<void> {
    const answer = await this.host.context.modals.signIn?.(options);
    if (answer?.ok === false) this.problem.textContent = answer.message;
    else await this.load();
  }

  // The star shows once Frontier has kept it, as the runtimes are listed again.
  private async star(star: { runtimeId: string; modelId: string; starred: boolean }): Promise<void> {
    const answer: Result | undefined = await this.host.context.runtimes.setFavorite?.(star.runtimeId, star.modelId, star.starred);
    if (answer === undefined) return;
    if (!answer.ok) this.problem.textContent = failedToast(this.host.t, this.host.t('failed.star'), answer).text;
    else await this.load();
  }

  private async submit(): Promise<void> {
    if (this.busy) return;
    const t = this.host.t;
    if (this.prompt.value.trim() === '' && this.attachments.length === 0) {
      this.problem.textContent = t('new.prompt_required');
      this.prompt.focus();
      return;
    }
    const chosen = this.choices.value;
    if (chosen.branch === '') {
      this.problem.textContent = t('new.branch_required');
      this.choices.querySelector<HTMLElement>('[name="branch"]')?.focus();
      return;
    }
    const prompt = this.prompt.value;
    const attachments = [...this.attachments];
    const input: CreateChatInput = { chatId: this.host.chatId, runtimeId: chosen.runtimeId, workerId: chosen.workerId, prompt, wait: false };
    if (attachments.length > 0) input.attachments = attachments;
    if (this.title.value.trim() !== '') input.title = this.title.value.trim();
    if (chosen.model !== null) input.model = chosen.model;
    if (this.definition.value !== '') input.agentDefinitionId = this.definition.value;
    const permissionMode = isPermissionMode(chosen.permissionMode) ? chosen.permissionMode : null;
    if (permissionMode !== null) input.permissionMode = permissionMode;
    if (Object.keys(chosen.runtimeOptions).length > 0) input.runtimeOptions = chosen.runtimeOptions;
    if (chosen.workspaceId !== '') input.workspaceId = chosen.workspaceId;
    else if (chosen.projectId !== '') {
      input.projectId = chosen.projectId;
      if (chosen.branch !== null) input.branch = chosen.branch;
      else if (chosen.workName !== '') input.workName = chosen.workName;
    }
    this.busy = true;
    this.problem.textContent = '';
    this.draw();
    const answer = await this.host.context.methods.call<CreateChatOutput>(applicationId, 'create-chat', input as unknown as Record<string, unknown>);
    this.busy = false;
    if (answer.ok) {
      const workspace = this.data.projects.find((project) => project.id === chosen.projectId)?.workspaces.find((entry) => entry.id === chosen.workspaceId);
      this.host.saveDefaults({
        runtimeId: chosen.runtimeId,
        workerId: chosen.workerId,
        model: chosen.model,
        projectId: chosen.projectId,
        workIn: workspace?.kind === 'checkout' ? 'checkout' : 'new',
      });
      // The mode is the person's, whichever Surface they start their next chat on, so Chat's store keeps it. A mode not
      // kept leaves the next chat on the one kept before.
      if (permissionMode !== null) {
        this.data.permissionMode = permissionMode;
        void this.host.context.store.putJson({ key: permissionModeKey, value: permissionMode });
      }
      this.prompt.value = '';
      this.title.value = '';
      this.choices.value = { workName: '', branch: null };
      this.attachments = [];
      this.drawChips();
      this.host.created(answer.value.chatId, prompt, attachments);
    } else {
      this.problem.textContent = answer.message;
    }
    this.draw();
  }
}
