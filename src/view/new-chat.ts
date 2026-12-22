import type {
  AgentDefinitionSummary,
  AvailableModelVersion,
  Field,
  FieldValues,
  PermissionMode,
  Project,
  ProjectWorkspace,
  Runtime,
  RuntimeOnWorker,
  SurfaceContext,
  Worker,
} from '../../../application';
import type { Attachment } from '../attachments.ts';
import { type CreateChatInput, type CreateChatOutput, applicationId, isPermissionMode, offeredModes, permissionModeKey } from '../shared.ts';
import { failedToast } from '../text.ts';
import { attachmentsOf, drawChips, takeFiles } from './attaching.ts';
import { ds, h, icon, info, say } from './dom.ts';
import type { ViewEnvironment } from './environment.ts';
import { modelPicker, showStars, withoutStars } from './models.ts';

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

function settingInput(field: Field, value: string | number | boolean | undefined): HTMLElement {
  if (field.type === 'select' && Array.isArray(field.choices)) {
    return h('select', { name: field.key },
      ...(field.choices as readonly { value: string; label?: string }[]).map((choice) => h('option', { value: choice.value, selected: choice.value === (value ?? field.default) }, choice.label ?? choice.value)));
  }
  if (field.type === 'boolean') return h('input', { type: 'checkbox', name: field.key, checked: Boolean(value ?? field.default) });
  if (field.type === 'number') return h('input', { type: 'number', name: field.key, value: String(value ?? field.default ?? '') });
  return h('input', { type: 'text', name: field.key, value: String(value ?? field.default ?? '') });
}

// What the Work in list's choice of a branch that exists is worth, which no workspace's id is.
const EXISTING_BRANCH = 'existing-branch';

let fieldCounter = 0;

// A question mark whose words show on hover and, pressed, in a popover beside it; the popover's id is what a
// control names in aria-describedby, so a screen reader hears the words with it.
function about(id: string, text: string, label: string): { button: HTMLElement; popover: HTMLElement } {
  const popover = h('div', { id: `${id}-about`, class: 'about', popover: 'auto', style: `position-anchor: --${id}-about` }, text);
  const button = h('button', { type: 'button', class: 'about-button', 'data-variant': 'ghost', 'data-size': 'small', 'aria-label': label, title: text, ...info(label, text), popovertarget: popover.id, style: `anchor-name: --${id}-about` }, icon('help'));
  return { button, popover };
}

// A field's label, its control, and a hint after it. What a setting is for is behind a question mark beside its label.
// The control says what it does in the info bar, titled by the field's label.
function field(label: string, shown: HTMLElement, said: string, help?: string | null, aboutText?: { text: string; label: string } | null): HTMLElement {
  fieldCounter += 1;
  say(shown, label, said);
  // A combobox is labelled through the select it holds, which names its field.
  const control = shown.localName === 'frontier-combobox' ? shown.querySelector('select') ?? shown : shown;
  const id = control.id || `field-${fieldCounter}`;
  control.id = id;
  const helpElement = help ? h('small', { id: `${id}-help` }, help) : null;
  const question = aboutText ? about(id, aboutText.text, aboutText.label) : null;
  const described = [helpElement?.id, question?.popover.id].filter(Boolean).join(' ');
  if (described) control.setAttribute('aria-describedby', described);
  else control.removeAttribute('aria-describedby');
  return h('div', { class: 'field' }, h('div', { class: 'field-label' }, h('label', { for: id }, label), question?.button, question?.popover), shown, helpElement);
}

// A select whose options a person filters by typing, for a list that can be long.
function searchable(select: HTMLSelectElement, placeholder: string, empty: string): HTMLElement {
  return ds('frontier-combobox', { placeholder, empty }, select);
}

export class NewChatForm {
  readonly element: HTMLElement;
  private readonly body: HTMLElement;
  private readonly host: NewChatHost;
  // The person chose the worker or the runtime, which a report of either changing leaves as it is.
  private picked = false;
  // What the form was last drawn from, but for the stars, and the model's select as it was drawn.
  private shown = '';
  private modelSelect: HTMLSelectElement | null = null;
  private data: Data = { runtimes: [], workers: [], projects: [], definitions: [], permissionMode: null };
  private runtimeId = '';
  private workerId = '';
  private modelId = '';
  private settings: FieldValues = {};
  // '' for no project.
  private projectId = '';
  // '' for a new worktree of the project, or the id of a workspace of it to share.
  private workspaceId = '';
  // Whether the new worktree is to be on a branch that exists, the one the branch field names.
  private onExisting = false;
  // The local branches of each project asked about, by its id.
  private readonly branches = new Map<string, readonly string[]>();
  // The permission mode the person chose in this form; null until they choose one.
  private permissionMode: PermissionMode | null = null;
  // The Surface's last choices are taken once, as the form first loads; after that the form keeps the person's own.
  private remembered = false;
  private busy = false;
  // The files the first prompt goes with, as the person attached them.
  private attachments: Attachment[] = [];
  private readonly prompt = h('textarea', { name: 'prompt', rows: '5' });
  private readonly chips = ds('frontier-row', { wrap: true, gap: '2', class: 'chips' });
  private readonly attachButton = h('button', { type: 'button', 'data-variant': 'ghost', 'data-size': 'small' });
  private readonly fileInput = h('input', { type: 'file', multiple: true, class: 'visually-hidden', tabindex: '-1' });
  private readonly title = h('input', { type: 'text', name: 'title' });
  private readonly readiness = h('div', { class: 'readiness', role: 'status' });
  private readonly setup = h('p', { class: 'setup' });
  private readonly problem = h('div', { class: 'message', 'data-tone': 'danger', role: 'alert' });
  // Where it runs and which agent, in that order, as a person settles them: the worker first, since it decides
  // which projects and which ready runtimes there are.
  private readonly pickers = h('div', { class: 'pickers' });
  private readonly options = h('details', { class: 'options' });
  private readonly optionsBody = h('div', { class: 'grid' });
  private readonly start = h('button', { type: 'submit', 'data-variant': 'primary' });
  private readonly form: HTMLFormElement;
  private readonly project = h('select', { name: 'project' });
  private readonly workspace = h('select', { name: 'workspace' });
  private readonly workName = h('input', { type: 'text', name: 'workName', maxlength: '30', autocomplete: 'off', spellcheck: 'false' });
  private readonly branchChoices = h('datalist', { id: 'new-chat-branches' });
  private readonly branch = h('input', { type: 'text', name: 'branch', list: 'new-chat-branches', autocomplete: 'off', spellcheck: 'false' });
  private readonly definition = h('select', { name: 'agentDefinition' });
  private readonly definitionField: HTMLElement;
  private readonly projectField: HTMLElement;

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
    this.workName.placeholder = t('new.work_name_placeholder');
    this.branch.placeholder = t('new.branch_placeholder');
    this.definitionField = searchable(this.definition, t('new.find'), t('new.no_match'));
    this.projectField = searchable(this.project, t('new.find'), t('new.no_match'));
    this.project.addEventListener('change', () => {
      this.projectId = this.project.value;
      this.workspaceId = '';
      this.onExisting = false;
      this.branch.value = '';
      this.draw();
    });
    this.workspace.addEventListener('change', () => {
      this.onExisting = this.workspace.value === EXISTING_BRANCH;
      this.workspaceId = this.onExisting ? '' : this.workspace.value;
      if (this.onExisting) void this.loadBranches();
      this.draw();
    });
    this.options.append(h('summary', info(t('new.more_options'), t('info.options')), h('strong', {}, t('new.more_options'))), this.optionsBody);
    this.form = h('form', { 'aria-labelledby': 'new-chat-heading' },
      h('h2', { id: 'new-chat-heading' }, t('new.heading')),
      field(t('new.prompt'), this.prompt, t('info.prompt')),
      ds('frontier-row', { wrap: true, gap: '2' }, this.attachButton, this.fileInput, this.chips),
      this.pickers,
      this.readiness,
      this.setup,
      this.options,
      this.branchChoices,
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
    this.chooseDefaults();
    const shown = JSON.stringify([
      this.data.runtimes.map((runtime) => [runtime.id, runtime.title, runtime.permissionModes, this.data.workers.map((worker) => {
        const report = runtime.on(worker.id);
        return report && { ...report, models: withoutStars(report.models) };
      })]),
      this.data.workers.map((worker) => [worker.id, worker.title(), worker.isConnected()]), this.data.projects, this.data.definitions, this.data.permissionMode,
    ]);
    if (shown === this.shown && this.modelSelect !== null) {
      showStars(this.modelSelect, this.versions());
      return;
    }
    this.shown = shown;
    if (!this.remembered && this.data.runtimes.length > 0 && this.data.workers.length > 0) {
      this.remembered = true;
      this.rememberChoices();
    }
    this.draw();
  }

  private readyOn(runtime: Runtime, workerId: string): boolean {
    return runtime.on(workerId)?.ready ?? false;
  }

  private chooseDefaults(): void {
    const saved = this.host.defaults();
    const connected = this.data.workers.filter((worker) => worker.isConnected());
    const known = (id: string | undefined, list: readonly { id: string }[]) => (id && list.some((item) => item.id === id) ? id : '');
    const runtimeId = known(this.runtimeId, this.data.runtimes) || known(saved.runtimeId, this.data.runtimes);
    const workerId = known(this.workerId, this.data.workers) || known(saved.workerId, this.data.workers);
    const ready = (runtime: Runtime, worker: Worker) => worker.isConnected() && this.readyOn(runtime, worker.id);
    const remembered = this.data.runtimes.find((runtime) => runtime.id === runtimeId);
    const rememberedWorker = this.data.workers.find((worker) => worker.id === workerId);
    if (remembered && rememberedWorker && (this.picked || ready(remembered, rememberedWorker))) {
      this.runtimeId = remembered.id;
      this.workerId = rememberedWorker.id;
      return;
    }
    const order = remembered ? [remembered, ...this.data.runtimes.filter((runtime) => runtime !== remembered)] : this.data.runtimes;
    const workers = rememberedWorker ? [rememberedWorker, ...connected.filter((worker) => worker !== rememberedWorker)] : connected;
    for (const runtime of order) {
      const worker = workers.find((candidate) => ready(runtime, candidate));
      if (worker) {
        this.runtimeId = runtime.id;
        this.workerId = worker.id;
        return;
      }
    }
    this.runtimeId = runtimeId || this.data.runtimes[0]?.id || '';
    this.workerId = workerId || connected[0]?.id || this.data.workers[0]?.id || '';
  }

  // The model, project and place in it this Surface last started a chat with, where the worker and runtime chosen
  // still offer them; a project that cannot be worked in now, or one on another worker, leaves the chat in none.
  private rememberChoices(): void {
    const saved = this.host.defaults();
    if (saved.model && saved.runtimeId === this.runtimeId && this.offered(saved.model.modelId)) {
      this.modelId = saved.model.modelId;
      this.settings = { ...saved.model.settings };
    }
    const project = this.projectsHere().find((entry) => entry.id === saved.projectId && entry.problem === null);
    if (!project) return;
    this.projectId = project.id;
    const checkout = project.workspaces.find((workspace) => workspace.kind === 'checkout' && workspace.problem === null);
    this.workspaceId = saved.workIn === 'checkout' && checkout ? checkout.id : '';
  }

  private runtime(): Runtime | null {
    return this.data.runtimes.find((runtime) => runtime.id === this.runtimeId) ?? null;
  }

  private worker(): Worker | null {
    return this.data.workers.find((worker) => worker.id === this.workerId) ?? null;
  }

  private versions(): { label: string; versions: AvailableModelVersion[] }[] {
    return this.runtime()?.on(this.workerId)?.models ?? [];
  }

  private version(): AvailableModelVersion | null {
    return this.versions().flatMap((group) => group.versions).find((entry) => entry.id === this.modelId) ?? null;
  }

  private offered(modelId: string): boolean {
    return this.versions().some((group) => group.versions.some((version) => version.id === modelId));
  }

  // The permission mode the chat starts in: the person's choice here, else the one the last chat started in, else
  // Allow everything, as Frontier's default, of the modes the runtime chosen offers; null where it offers none.
  private chosenPermissionMode(): PermissionMode | null {
    const offered = offeredModes(this.runtime()?.permissionModes);
    return [this.permissionMode, this.data.permissionMode, 'allow' as const].find((mode) => mode !== null && offered.includes(mode)) ?? offered[0] ?? null;
  }

  private projectsHere(): Project[] {
    return this.data.projects.filter((project) => project.workerId === this.workerId);
  }

  // Another worker keeps the runtime, the model where it offers it too, and the project where it has it.
  private chooseWorker(workerId: string): void {
    this.picked = true;
    this.workerId = workerId;
    if (this.modelId !== '' && !this.offered(this.modelId)) {
      this.modelId = '';
      this.settings = {};
    }
    this.draw();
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
    // A control drawn again takes the keyboard back where its old self had it.
    const active = document.activeElement;
    const focused = active instanceof HTMLElement && this.pickers.contains(active) ? active.getAttribute('name') : null;
    const runtime = this.runtime();
    const worker = this.worker();
    const report = runtime?.on(this.workerId) ?? null;
    // An offline worker is shown, with why, and cannot be chosen; one already chosen stays shown as it is.
    const workerSelect = h('select', { name: 'worker' },
      ...this.data.workers.map((entry) => h('option', { value: entry.id, selected: entry.id === this.workerId, disabled: !entry.isConnected() && entry.id !== this.workerId },
        entry.isConnected() ? entry.title() : t('new.worker_offline', { worker: entry.title() }))));
    workerSelect.addEventListener('change', () => this.chooseWorker(workerSelect.value));
    const runtimeSelect = h('select', { name: 'runtime' },
      ...this.data.runtimes.map((entry) => {
        const state = entry.on(this.workerId);
        const suffix = state === null ? t('new.state_unknown') : state.ready ? t('new.state_ready') : t('new.state_not_ready');
        return h('option', { value: entry.id, selected: entry.id === this.runtimeId }, `${entry.title} · ${suffix}`);
      }));
    runtimeSelect.addEventListener('change', () => {
      this.picked = true;
      this.runtimeId = runtimeSelect.value;
      this.modelId = '';
      this.settings = {};
      this.draw();
    });
    const groups = this.versions();
    if (this.modelId !== '' && !this.offered(this.modelId)) {
      this.modelId = '';
      this.settings = {};
    }
    const { select: modelSelect, element: modelField } = modelPicker({
      context: this.host.context, runtimeId: this.runtimeId, groups, chosen: this.modelId, unchosen: t('new.default_model'),
      attributes: { placeholder: t('new.find_model'), empty: t('new.no_model'), 'star-hint': t('model.star_hint') },
      notStarred: (answer) => { this.problem.textContent = failedToast(t, t('failed.star'), answer).text; },
    });
    modelSelect.name = 'model';
    this.modelSelect = modelSelect;
    modelSelect.addEventListener('change', () => {
      this.modelId = modelSelect.value;
      this.settings = {};
      this.draw();
    });
    const version = this.version();
    const settingFields = (version?.settings ?? []).map((setting) => {
      const input = settingInput(setting, this.settings[setting.key]);
      input.addEventListener('change', () => {
        const target = input as HTMLInputElement | HTMLSelectElement;
        this.settings[setting.key] = target instanceof HTMLInputElement && target.type === 'checkbox' ? target.checked : target instanceof HTMLInputElement && target.type === 'number' ? Number(target.value) : target.value;
      });
      return field(setting.label, input, setting.description || t('info.setting'), null, setting.description ? { text: setting.description, label: this.host.t('new.about_setting', { setting: setting.label }) } : null);
    });
    this.pickers.replaceChildren(
      field(t('new.worker'), workerSelect, t('info.worker')),
      ...this.drawProject(),
      field(t('new.runtime'), runtimeSelect, t('info.runtime')),
      field(t('new.model'), modelField, t('info.model'), groups.length === 0 ? t('new.no_models') : null),
      ...settingFields,
      ...this.drawPermissions(),
    );
    const definition = this.definition.value;
    this.definition.replaceChildren(
      h('option', { value: '', selected: definition === '' }, t('new.default_definition')),
      ...this.data.definitions.filter((entry) => entry.id !== 'default').map((entry) => h('option', { value: entry.id, selected: entry.id === definition }, entry.title)));
    this.optionsBody.replaceChildren(
      field(t('new.definition'), this.definitionField, t('info.definition')),
      field(t('new.title'), this.title, t('info.title')),
    );
    this.drawReadiness(runtime, worker, report);
    const project = this.chosenProject();
    const setupCommands = project !== null && this.workspaceId === '' ? project.setupCommands : [];
    this.setup.textContent = setupCommands.length > 0 ? t('new.setup_runs', { commands: setupCommands.join(' · ') }) : '';
    const ready = report?.ready ?? false;
    this.start.disabled = this.busy || !ready || !worker?.isConnected();
    this.start.setAttribute('aria-busy', String(this.busy));
    if (focused !== null) this.pickers.querySelector<HTMLElement>(`[name="${focused}"]`)?.focus();
  }

  // Whether the runtime chosen can run a turn on the worker chosen, known before the prompt is sent: ready, or why
  // not in the runtime's own words, with the connected workers where it is ready, to move the chat to one of them.
  private drawReadiness(runtime: Runtime | null, worker: Worker | null, report: RuntimeOnWorker | null): void {
    const t = this.host.t;
    this.readiness.removeAttribute('data-tone');
    if (runtime === null || worker === null) {
      this.readiness.replaceChildren();
      return;
    }
    if (worker.isConnected() && report?.ready) {
      this.readiness.replaceChildren(ds('frontier-badge', { 'data-tone': 'success' }, t('new.state_ready_badge')), h('p', {}, t('new.ready', { runtime: runtime.title, worker: worker.title() })));
      return;
    }
    this.readiness.setAttribute('data-tone', 'warning');
    // An older Frontier signs nothing in, and tells of no runtime that it is not signed in.
    const signedOut = worker.isConnected() && report?.signedIn === false;
    const here = this.host.context.currentSurface.type === 'workstation';
    const said = signedOut
      ? [t('new.not_signed_in', { runtime: runtime.title, worker: worker.title() }), here ? '' : t('new.sign_in_elsewhere')].filter((part) => part !== '').join(' ')
      : !worker.isConnected()
      ? t('new.worker_disconnected', { worker: worker.title() })
      : report
        ? t('new.not_ready', { runtime: runtime.title, worker: worker.title(), reason: report.reason ?? '' })
        : t('new.not_reported', { runtime: runtime.title, worker: worker.title() });
    const elsewhere = this.data.workers.filter((entry) => entry.id !== worker.id && entry.isConnected() && this.readyOn(runtime, entry.id));
    const where = elsewhere.length > 0 ? t('new.ready_elsewhere', { runtime: runtime.title, workers: elsewhere.map((entry) => entry.title()).join(', ') }) : '';
    const moves = elsewhere.map((entry) => h('button', { type: 'button', 'data-size': 'small', ...info(t('new.use_worker', { worker: entry.title() }), t('info.use_worker')), onclick: () => this.chooseWorker(entry.id) }, t('new.use_worker', { worker: entry.title() })));
    if (signedOut && here) {
      const label = t('new.sign_in', { worker: worker.title() });
      moves.unshift(h('button', { type: 'button', 'data-size': 'small', 'data-variant': 'primary', ...info(label, t('info.sign_in')), onclick: () => void this.signIn(runtime.id, worker.id) }, label));
    }
    this.readiness.replaceChildren(h('p', {}, [said, where].filter((part) => part !== '').join(' ')), ...(moves.length > 0 ? [ds('frontier-row', { gap: '2', wrap: true }, ...moves)] : []));
  }

  // Every choice and the prompt stay as they are while the person signs in, in the Surface's own modal.
  private async signIn(runtimeId: string, workerId: string): Promise<void> {
    this.picked = true;
    const answer = await this.host.context.modals.signIn?.({ runtimeId, workerId });
    if (answer?.ok === false) this.problem.textContent = answer.message;
    else await this.load();
  }

  // How far the agent acts without asking the person, of the modes the runtime offers, what the one chosen means said
  // under it.
  private drawPermissions(): HTMLElement[] {
    const t = this.host.t;
    const chosen = this.chosenPermissionMode();
    if (chosen === null) return [];
    const select = h('select', { name: 'permissionMode' },
      ...offeredModes(this.runtime()?.permissionModes).map((mode) => h('option', { value: mode, selected: mode === chosen, title: t(`permission.${mode}_description`) }, t(`permission.${mode}`))));
    select.addEventListener('change', () => {
      this.permissionMode = isPermissionMode(select.value) ? select.value : null;
      this.draw();
    });
    return [field(t('new.permissions'), select, t('info.permission_mode'), t(`permission.${chosen}_description`))];
  }

  // The project chosen, and the workspace of it chosen, when the chat is to work in a project.
  private chosenProject(): Project | null {
    return this.projectsHere().find((project) => project.id === this.projectId && project.problem === null) ?? null;
  }

  private chosenWorkspace(): ProjectWorkspace | null {
    return this.chosenProject()?.workspaces.find((workspace) => workspace.id === this.workspaceId && workspace.problem === null) ?? null;
  }

  // A project, or a workspace of one, that cannot be worked in now is shown with why, and cannot be chosen.
  private static option(value: string, label: string, problem: string | null, selected: boolean): HTMLElement {
    return h('option', { value, disabled: problem !== null, selected }, problem === null ? label : `${label} · ${problem}`);
  }

  // The local branches of the project chosen, to choose one of; a branch only its remote has is typed. One that a
  // worktree of the project is on already is among its workspaces instead.
  private async loadBranches(): Promise<void> {
    const project = this.chosenProject();
    if (project === null) return;
    const read = await this.host.context.projects.readRepository(project.workerId, project.directory);
    if (read.ok) this.branches.set(project.id, read.value.branches);
    this.drawBranches();
  }

  private drawBranches(): void {
    const project = this.chosenProject();
    const taken = new Set(project?.workspaces.map((workspace) => workspace.branch));
    const free = (project === null ? [] : this.branches.get(project.id) ?? []).filter((branch) => !taken.has(branch));
    this.branchChoices.replaceChildren(...free.map((branch) => h('option', { value: branch })));
  }

  // Where the agent works: in no project, in a folder of its own; or in a project on the chosen worker, in a new
  // worktree on a branch from the project's base, named from the work name, or on a branch that exists, or in a workspace of the project already
  // there, shared. A worker with no project says so behind a question mark beside the field's label.
  private drawProject(): HTMLElement[] {
    const t = this.host.t;
    const projects = this.projectsHere();
    const usable = projects.filter((project) => project.problem === null);
    if (!usable.some((project) => project.id === this.projectId)) this.projectId = '';
    this.project.replaceChildren(
      h('option', { value: '', selected: this.projectId === '' }, t('new.no_project')),
      ...projects.map((project) => NewChatForm.option(project.id, project.name, project.problem, project.id === this.projectId)),
    );
    this.project.value = this.projectId;
    const fields = [field(t('new.project'), this.projectField, t('info.project'), null, usable.length === 0 ? { text: t('new.no_projects'), label: t('new.about_project') } : null)];
    const project = this.chosenProject();
    if (project === null) {
      this.workspaceId = '';
      this.onExisting = false;
      return fields;
    }
    if (this.chosenWorkspace() === null) this.workspaceId = '';
    this.workspace.replaceChildren(
      h('option', { value: '', selected: this.workspaceId === '' && !this.onExisting }, t('new.new_branch_from', { base: project.base })),
      h('option', { value: EXISTING_BRANCH, selected: this.onExisting }, t('new.existing_branch')),
      ...project.workspaces.map((workspace) => NewChatForm.option(workspace.id, workspace.branch ?? t('new.checkout'), workspace.problem, workspace.id === this.workspaceId)),
    );
    this.workspace.value = this.onExisting ? EXISTING_BRANCH : this.workspaceId;
    fields.push(field(t('new.project_workspace'), this.workspace, t('info.project_workspace')));
    if (this.onExisting) {
      this.drawBranches();
      fields.push(field(t('new.branch'), this.branch, t('info.branch')));
    } else if (this.workspaceId === '') fields.push(field(t('new.work_name'), this.workName, t('info.work_name')));
    return fields;
  }

  private async submit(): Promise<void> {
    if (this.busy) return;
    const t = this.host.t;
    if (this.prompt.value.trim() === '' && this.attachments.length === 0) {
      this.problem.textContent = t('new.prompt_required');
      this.prompt.focus();
      return;
    }
    if (this.onExisting && this.chosenProject() !== null && this.branch.value.trim() === '') {
      this.problem.textContent = t('new.branch_required');
      this.branch.focus();
      return;
    }
    const prompt = this.prompt.value;
    const attachments = [...this.attachments];
    const input: CreateChatInput = { chatId: this.host.chatId, runtimeId: this.runtimeId, workerId: this.workerId, prompt, wait: false };
    if (attachments.length > 0) input.attachments = attachments;
    if (this.title.value.trim() !== '') input.title = this.title.value.trim();
    // Only the settings this model has go with it, though the Surface kept others for one it had before.
    const keys = new Set((this.version()?.settings ?? []).map((setting) => setting.key));
    const settings: FieldValues = Object.fromEntries(Object.entries(this.settings).filter(([key]) => keys.has(key)));
    if (this.modelId !== '') input.model = { modelId: this.modelId, settings };
    if (this.definition.value !== '') input.agentDefinitionId = this.definition.value;
    const permissionMode = this.chosenPermissionMode();
    if (permissionMode !== null) input.permissionMode = permissionMode;
    const project = this.chosenProject();
    const workspace = this.chosenWorkspace();
    if (workspace !== null) input.workspaceId = workspace.id;
    else if (project !== null) {
      input.projectId = project.id;
      if (this.onExisting) input.branch = this.branch.value.trim();
      else if (this.workName.value.trim() !== '') input.workName = this.workName.value.trim();
    }
    this.busy = true;
    this.problem.textContent = '';
    this.draw();
    const answer = await this.host.context.methods.call<CreateChatOutput>(applicationId, 'create-chat', input as unknown as Record<string, unknown>);
    this.busy = false;
    if (answer.ok) {
      this.host.saveDefaults({
        runtimeId: this.runtimeId,
        workerId: this.workerId,
        model: this.modelId === '' ? null : { modelId: this.modelId, settings },
        projectId: project?.id ?? '',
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
      this.workName.value = '';
      this.branch.value = '';
      this.onExisting = false;
      this.attachments = [];
      this.drawChips();
      this.host.created(answer.value.chatId, prompt, attachments);
    } else {
      this.problem.textContent = answer.message;
    }
    this.draw();
  }
}
