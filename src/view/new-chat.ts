import type {
  AgentDefinitionSummary,
  AvailableModelVersion,
  Field,
  FieldValues,
  Project,
  ProjectWorkspace,
  Runtime,
  SurfaceContext,
  Worker,
} from '../../../application';
import { type CreateChatInput, type CreateChatOutput, applicationId } from '../shared.ts';
import { ds, fill, h, icon, info, say } from './dom.ts';
import type { ViewEnvironment } from './environment.ts';

export interface NewChatDefaults {
  runtimeId?: string;
  workerId?: string;
}

export interface NewChatHost extends ViewEnvironment {
  context: SurfaceContext;
  layout: 'wide' | 'compact';
  defaults(): NewChatDefaults;
  saveDefaults(defaults: NewChatDefaults): void;
  // The id the chat takes: the one this form's tab was opened on.
  chatId: string;
  created(chatId: string, prompt: string): void;
  // The runtimes as this form last listed them, so the list beside it names them too.
  runtimesListed(runtimes: Runtime[]): void;
  cancel: (() => void) | null;
}

interface Data {
  runtimes: Runtime[];
  workers: Worker[];
  projects: Project[];
  definitions: AgentDefinitionSummary[];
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
  private data: Data = { runtimes: [], workers: [], projects: [], definitions: [] };
  private runtimeId = '';
  private workerId = '';
  private modelId = '';
  private settings: FieldValues = {};
  private projectMode: 'none' | 'project' = 'none';
  private busy = false;
  private readonly prompt = h('textarea', { name: 'prompt', rows: '5' });
  private readonly title = h('input', { type: 'text', name: 'title' });
  private readonly readiness = h('div', { class: 'message', 'data-tone': 'warning', role: 'status' });
  private readonly problem = h('div', { class: 'message', 'data-tone': 'danger', role: 'alert' });
  private readonly summaryText = h('span', { class: 'summary-text' });
  private readonly options = h('details', { class: 'options' });
  private readonly optionsBody = h('div', { class: 'grid' });
  private readonly projectBody = h('fieldset', {});
  private readonly start = h('button', { type: 'submit', 'data-variant': 'primary' });
  private readonly form: HTMLFormElement;
  private readonly project = h('select', { name: 'project' });
  // A new worktree of the project, as '', or the id of a workspace of it to share.
  private readonly workspace = h('select', { name: 'workspace' });
  private readonly workName = h('input', { type: 'text', name: 'workName', maxlength: '30', autocomplete: 'off', spellcheck: 'false' });
  private readonly definition = h('select', { name: 'agentDefinition' });
  private readonly definitionField: HTMLElement;
  private readonly projectField: HTMLElement;

  constructor(host: NewChatHost) {
    this.host = host;
    const t = host.t;
    this.prompt.placeholder = t('new.prompt_placeholder');
    this.title.placeholder = t('new.title_placeholder');
    this.start.textContent = t('new.start');
    say(this.start, t('new.start'), t('info.start'));
    this.workName.placeholder = t('new.work_name_placeholder');
    this.definitionField = searchable(this.definition, t('new.find'), t('new.no_match'));
    this.projectField = searchable(this.project, t('new.find'), t('new.no_match'));
    this.project.addEventListener('change', () => {
      this.workspace.value = '';
      this.draw();
    });
    this.workspace.addEventListener('change', () => this.draw());
    this.options.append(h('summary', info(t('new.options'), t('info.options')), h('strong', {}, t('new.options')), this.summaryText), this.optionsBody, this.projectBody);
    this.form = h('form', { 'aria-labelledby': 'new-chat-heading' },
      h('h2', { id: 'new-chat-heading' }, t('new.heading')),
      h('p', { class: 'lead' }, t('new.lead')),
      field(t('new.prompt'), this.prompt, t('info.prompt')),
      this.readiness,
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

  async load(): Promise<void> {
    const context = this.host.context;
    const [runtimes, workers, projects, definitions] = await Promise.all([
      context.runtimes.list(),
      context.workers.list(),
      context.projects.list(),
      context.agentDefinitions.list(),
    ]);
    this.data = {
      runtimes: runtimes.ok ? runtimes.value : [],
      workers: workers.ok ? workers.value : [],
      projects: projects.ok ? projects.value : [],
      definitions: definitions.ok ? definitions.value : [],
    };
    if (runtimes.ok) this.host.runtimesListed(runtimes.value);
    const failed = [runtimes, workers].find((answer) => !answer.ok);
    this.problem.textContent = failed && !failed.ok ? failed.message : '';
    this.chooseDefaults();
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
    if (remembered && rememberedWorker && ready(remembered, rememberedWorker)) {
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

  private runtime(): Runtime | null {
    return this.data.runtimes.find((runtime) => runtime.id === this.runtimeId) ?? null;
  }

  private worker(): Worker | null {
    return this.data.workers.find((worker) => worker.id === this.workerId) ?? null;
  }

  private versions(): { label: string; versions: AvailableModelVersion[] }[] {
    return this.runtime()?.on(this.workerId)?.models ?? [];
  }

  private draw(): void {
    const t = this.host.t;
    if (this.data.runtimes.length === 0 || this.data.workers.length === 0) {
      const runtimesMissing = this.data.runtimes.length === 0;
      this.body.replaceChildren(ds('frontier-stack', { fill: true, justify: 'center' }, ds('frontier-empty', {},
        icon('chat'),
        h('h2', {}, t(runtimesMissing ? 'new.no_runtimes_heading' : 'new.no_workers_heading')),
        h('p', {}, t(runtimesMissing ? 'new.no_runtimes' : 'new.no_workers')),
        h('button', { type: 'button', 'data-variant': 'primary', ...info(t('new.check_again'), t('info.check_again')), onclick: () => void this.load() }, t('new.check_again')),
      )));
      return;
    }
    if (!this.body.contains(this.form)) this.body.replaceChildren(this.form);
    const runtime = this.runtime();
    const worker = this.worker();
    const report = runtime?.on(this.workerId) ?? null;
    const runtimeSelect = h('select', { name: 'runtime' },
      ...this.data.runtimes.map((entry) => {
        const state = entry.on(this.workerId);
        const suffix = state === null ? t('new.state_unknown') : state.ready ? t('new.state_ready') : t('new.state_not_ready');
        return h('option', { value: entry.id, selected: entry.id === this.runtimeId }, `${entry.title} · ${suffix}`);
      }));
    runtimeSelect.addEventListener('change', () => {
      this.runtimeId = runtimeSelect.value;
      this.modelId = '';
      this.settings = {};
      this.draw();
    });
    const workerSelect = h('select', { name: 'worker' },
      ...this.data.workers.map((entry) => h('option', { value: entry.id, selected: entry.id === this.workerId },
        entry.isConnected() ? entry.title() : t('new.worker_offline', { worker: entry.title() }))));
    workerSelect.addEventListener('change', () => {
      this.workerId = workerSelect.value;
      this.modelId = '';
      this.settings = {};
      this.draw();
    });
    const groups = this.versions();
    const modelSelect = h('select', { name: 'model' },
      h('option', { value: '', selected: this.modelId === '' }, t('new.default_model')),
      ...groups.map((group) => h('optgroup', { label: group.label },
        ...group.versions.map((version) => h('option', { value: version.id, selected: version.id === this.modelId }, version.label)))));
    modelSelect.addEventListener('change', () => {
      this.modelId = modelSelect.value;
      this.settings = {};
      this.draw();
    });
    const version = groups.flatMap((group) => group.versions).find((entry) => entry.id === this.modelId);
    const settingFields = (version?.settings ?? []).map((setting) => {
      const input = settingInput(setting, this.settings[setting.key]);
      input.addEventListener('change', () => {
        const target = input as HTMLInputElement | HTMLSelectElement;
        this.settings[setting.key] = target instanceof HTMLInputElement && target.type === 'checkbox' ? target.checked : target instanceof HTMLInputElement && target.type === 'number' ? Number(target.value) : target.value;
      });
      return field(setting.label, input, setting.description || t('info.setting'), null, setting.description ? { text: setting.description, label: this.host.t('new.about_setting', { setting: setting.label }) } : null);
    });
    this.definition.replaceChildren(
      h('option', { value: '' }, t('new.default_definition')),
      ...this.data.definitions.filter((entry) => entry.id !== 'default').map((entry) => h('option', { value: entry.id }, entry.title)));
    this.optionsBody.replaceChildren(
      field(t('new.runtime'), runtimeSelect, t('info.runtime')),
      field(t('new.worker'), workerSelect, t('info.worker')),
      field(t('new.model'), searchable(modelSelect, t('new.find_model'), t('new.no_model')), t('info.model'), groups.length === 0 ? t('new.no_models') : null),
      ...settingFields,
      field(t('new.definition'), this.definitionField, t('info.definition')),
      field(t('new.title'), this.title, t('info.title')),
    );
    this.drawProject();
    const ready = report?.ready ?? false;
    this.readiness.replaceChildren();
    if (runtime && worker && !worker.isConnected()) {
      this.readiness.append(t('new.worker_disconnected', { worker: worker.title() }));
    } else if (runtime && worker && report && !report.ready) {
      this.readiness.append(t('new.not_ready', { runtime: runtime.title, worker: worker.title(), reason: report.reason ?? '' }));
    } else if (runtime && worker && !report) {
      this.readiness.append(t('new.not_reported', { runtime: runtime.title, worker: worker.title() }));
    }
    if (!ready) this.options.open = true;
    this.summaryText.textContent = t('new.summary', {
      runtime: runtime?.title ?? '',
      worker: worker?.title() ?? '',
      model: version?.label ?? t('new.default_model'),
      project: this.projectSummary(),
    });
    this.start.disabled = this.busy || !ready || !worker?.isConnected();
    this.start.setAttribute('aria-busy', String(this.busy));
  }

  // The project chosen, and the workspace of it chosen, when the chat is to work in a project.
  private chosenProject(): Project | null {
    if (this.projectMode !== 'project') return null;
    return this.data.projects.find((project) => project.id === this.project.value && project.workerId === this.workerId) ?? null;
  }

  private chosenWorkspace(): ProjectWorkspace | null {
    return this.chosenProject()?.workspaces.find((workspace) => workspace.id === this.workspace.value) ?? null;
  }

  private projectSummary(): string {
    const t = this.host.t;
    const project = this.chosenProject();
    if (project === null) return t('new.no_project');
    const workspace = this.chosenWorkspace();
    if (workspace === null) return t('new.summary_new_worktree', { project: project.name });
    return `${project.name} · ${workspace.branch ?? t('new.checkout')}`;
  }

  // A project, or a workspace of one, that cannot be worked in now is shown with why, and cannot be chosen.
  private static option(value: string, label: string, problem: string | null, selected: boolean): HTMLElement {
    return h('option', { value, disabled: problem !== null, selected }, problem === null ? label : `${label} · ${problem}`);
  }

  // Where the agent works: in a folder of its own, or in a project on the chosen worker, in a new worktree on a branch
  // named from the work name, or in a workspace of the project already there, shared.
  private drawProject(): void {
    const t = this.host.t;
    const projects = this.data.projects.filter((project) => project.workerId === this.workerId);
    const chosen = this.project.value;
    this.project.replaceChildren(...projects.map((project) => NewChatForm.option(project.id, project.name, project.problem, project.id === chosen)));
    const usable = projects.filter((project) => project.problem === null);
    if (!usable.some((project) => project.id === this.project.value) && usable[0]) this.project.value = usable[0].id;
    if (this.projectMode === 'project' && usable.length === 0) this.projectMode = 'none';
    const project = usable.find((entry) => entry.id === this.project.value) ?? null;
    const shared = this.workspace.value;
    this.workspace.replaceChildren(
      h('option', { value: '', selected: shared === '' }, t('new.new_worktree')),
      ...(project?.workspaces ?? []).map((workspace) => NewChatForm.option(workspace.id, workspace.branch ?? t('new.checkout'), workspace.problem, workspace.id === shared)),
    );
    if (this.workspace.selectedOptions[0]?.disabled !== false) this.workspace.value = '';
    const radio = (mode: 'none' | 'project', label: string, disabled: boolean) => {
      const input = h('input', { type: 'radio', name: 'projectMode', value: mode, checked: this.projectMode === mode, disabled });
      input.addEventListener('change', () => {
        this.projectMode = mode;
        this.draw();
      });
      return h('label', {}, input, ` ${label}`);
    };
    // A worker with no project says so behind a question mark beside the legend, not in a line of its own.
    const question = usable.length === 0 ? about('project-mode', t('new.no_projects'), t('new.about_project')) : null;
    const choices = ds('frontier-row', { wrap: true, gap: '4', role: 'radiogroup', 'aria-labelledby': 'project-legend', 'aria-describedby': question?.popover.id, ...info(t('new.project'), t('info.project_mode')) },
      radio('none', t('new.no_project'), false),
      radio('project', t('new.a_project'), usable.length === 0),
    );
    const inProject = this.projectMode === 'project';
    const fresh = inProject && this.workspace.value === '';
    fill(this.projectBody,
      h('legend', { id: 'project-legend' }, h('span', { class: 'field-label' }, t('new.project'), question?.button, question?.popover)),
      choices,
      inProject ? field(t('new.project'), this.projectField, t('info.project')) : null,
      inProject ? field(t('new.project_workspace'), this.workspace, t('info.project_workspace')) : null,
      fresh ? field(t('new.work_name'), this.workName, t('info.work_name'), t('new.work_name_help')) : null,
    );
  }

  private async submit(): Promise<void> {
    if (this.busy) return;
    const t = this.host.t;
    if (this.prompt.value.trim() === '') {
      this.problem.textContent = t('new.prompt_required');
      this.prompt.focus();
      return;
    }
    const prompt = this.prompt.value;
    const input: CreateChatInput = { chatId: this.host.chatId, runtimeId: this.runtimeId, workerId: this.workerId, prompt, wait: false };
    if (this.title.value.trim() !== '') input.title = this.title.value.trim();
    if (this.modelId !== '') input.model = { modelId: this.modelId, settings: this.settings };
    if (this.definition.value !== '') input.agentDefinitionId = this.definition.value;
    const project = this.chosenProject();
    const workspace = this.chosenWorkspace();
    if (workspace !== null) input.workspaceId = workspace.id;
    else if (project !== null) {
      input.projectId = project.id;
      if (this.workName.value.trim() !== '') input.workName = this.workName.value.trim();
    }
    this.busy = true;
    this.problem.textContent = '';
    this.draw();
    const answer = await this.host.context.methods.call<CreateChatOutput>(applicationId, 'create-chat', input as unknown as Record<string, unknown>);
    this.busy = false;
    if (answer.ok) {
      this.host.saveDefaults({ runtimeId: this.runtimeId, workerId: this.workerId });
      this.prompt.value = '';
      this.title.value = '';
      this.workName.value = '';
      this.host.created(answer.value.chatId, prompt);
    } else {
      this.problem.textContent = answer.message;
    }
    this.draw();
  }
}
