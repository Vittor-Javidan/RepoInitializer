import {
  DEFAULT_CONFIGURATION,
  isReadinessMode,
  type AppConfiguration,
  type TerminalCardStatus,
  type ReadinessMode,
  type TerminalConfiguration,
  type TerminalRunState,
  type TerminalStateUpdate
} from "../shared/configuration";

const MAX_TERMINAL_OUTPUT_CHARS = 50_000;
let nextTerminalId = 0;
let cards: HTMLElement[] = [];
const stageRoot = getElement<HTMLDivElement>("#stages");
const emptyState = getElement<HTMLDivElement>("#empty-state");
const startupToggle = getElement<HTMLInputElement>("#startup-toggle");
const autoStartTerminalsToggle = getElement<HTMLInputElement>("#auto-start-terminals-toggle");
const restartAllToggle = getElement<HTMLInputElement>("#restart-all-toggle");
const startButton = getElement<HTMLButtonElement>("#start-terminals");
const saveButton = getElement<HTMLButtonElement>("#save-button");
const toast = getElement<HTMLDivElement>("#toast");
const toastMessage = getElement<HTMLSpanElement>("#toast-message");
let terminalRunState: TerminalRunState = "idle";
let toastTimer: number | undefined;

function addTerminal(): void {
  const nextOrder = cards.reduce((max, card) => Math.max(max, getOrder(card)), 0) + 1;
  const card = createCommandCard({
    path: "",
    command: "",
    repositoryUrl: "",
    order: nextOrder,
    readiness: "port",
    readinessValue: ""
  });
  cards.push(card);
  renderStages();
  markUnsaved();
  getCardField<HTMLInputElement>(card, "path").focus();
}

function appendTerminalOutput(card: HTMLElement, chunk: string): void {
  const output = getElement<HTMLPreElement>("[data-terminal-output]", card);
  const wasAtBottom = output.scrollHeight - output.scrollTop <= output.clientHeight + 1;
  const updatedOutput = `${output.textContent ?? ""}${chunk}`;
  output.textContent = updatedOutput.length > MAX_TERMINAL_OUTPUT_CHARS
    ? updatedOutput.slice(-MAX_TERMINAL_OUTPUT_CHARS)
    : updatedOutput;
  if (wasAtBottom) {
    output.scrollTop = output.scrollHeight;
  }
}

function bindEvents(): void {
  getElement<HTMLButtonElement>("#add-terminal").addEventListener("click", addTerminal);
  startButton.addEventListener("click", () => {
    if (terminalRunState === "running" || terminalRunState === "starting") {
      void stopTerminals();
    } else if (terminalRunState === "idle") {
      void startTerminals();
    }
  });
  window.repoInitializer.onTerminalStateChange(handleTerminalStateUpdate);

  stageRoot.addEventListener("input", (event: Event) => {
    const target = event.target;
    if (!(target instanceof HTMLInputElement || target instanceof HTMLSelectElement)) {
      return;
    }
    const card = target.closest<HTMLElement>("[data-command-card]");
    if (!card) {
      return;
    }
    target.setCustomValidity("");
    if (target.matches('[data-field="path"]')) {
      updateCardTitle(card);
    }
    if (target.matches('[data-field="order"]')) {
      renderStages();
    }
    markUnsaved();
  });

  stageRoot.addEventListener("change", (event: Event) => {
    const target = event.target;
    if (!(target instanceof HTMLInputElement || target instanceof HTMLSelectElement)) {
      return;
    }
    const card = target.closest<HTMLElement>("[data-command-card]");
    if (!card) {
      return;
    }
    if (target.matches('[data-field="readiness"]')) {
      getCardField<HTMLInputElement>(card, "readiness-value").value = "";
      updateReadiness(card);
    }
    if (target.matches('[data-field="order"]')) {
      renderStages();
    }
    markUnsaved();
  });

  stageRoot.addEventListener("click", (event: MouseEvent) => {
    const target = event.target;
    if (!(target instanceof Element)) {
      return;
    }
    const removeButton = target.closest<HTMLButtonElement>('[data-action="remove"]');
    const card = removeButton?.closest<HTMLElement>("[data-command-card]");
    if (!removeButton || !card) {
      return;
    }
    const name = getElement<HTMLHeadingElement>("[data-card-title]", card).textContent ?? "terminal";
    if (!window.confirm(`Remover o terminal "${name}" desta configuração?`)) {
      return;
    }
    cards = cards.filter((item) => item !== card);
    card.remove();
    renderStages();
    markUnsaved();
    showToast("Terminal removido da configuração.");
  });

  startupToggle.addEventListener("change", () => {
    updateStartupCaption();
    markUnsaved();
  });
  autoStartTerminalsToggle.addEventListener("change", markUnsaved);
  restartAllToggle.addEventListener("change", markUnsaved);

  saveButton.addEventListener("click", () => {
    void saveConfiguration();
  });

  document.addEventListener("keydown", (event: KeyboardEvent) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
      event.preventDefault();
      void saveConfiguration();
    }
  });
}

function createCommandCard(command: TerminalConfiguration): HTMLElement {
  const template = getElement<HTMLTemplateElement>("#command-template");
  const clone = template.content.firstElementChild?.cloneNode(true);
  if (!(clone instanceof HTMLElement)) {
    throw new Error("Não foi possível criar o cartão de terminal.");
  }
  clone.dataset.terminalId = String(++nextTerminalId);
  getCardField<HTMLInputElement>(clone, "path").value = command.path;
  getCardField<HTMLInputElement>(clone, "command").value = command.command;
  getCardField<HTMLInputElement>(clone, "repository-url").value = command.repositoryUrl;
  getCardField<HTMLInputElement>(clone, "order").value = String(command.order);
  getCardField<HTMLSelectElement>(clone, "readiness").value = command.readiness;
  getCardField<HTMLInputElement>(clone, "readiness-value").value = command.readinessValue;
  updateCardTitle(clone);
  updateReadiness(clone);
  return clone;
}

function formatCount(value: number): string {
  return String(value).padStart(2, "0");
}

function getCardField<T extends HTMLInputElement | HTMLSelectElement>(
  card: HTMLElement,
  name: string
): T {
  const field = card.querySelector<T>(`[data-field="${name}"]`);
  if (!field) {
    throw new Error(`O campo "${name}" não foi encontrado no cartão.`);
  }
  return field;
}

function getElement<T extends HTMLElement>(selector: string, root: ParentNode = document): T {
  const element = root.querySelector<T>(selector);
  if (!element) {
    throw new Error(`O elemento "${selector}" não foi encontrado.`);
  }
  return element;
}

function getFormConfiguration(): AppConfiguration {
  return {
    startupEnabled: startupToggle.checked,
    autoStartTerminals: autoStartTerminalsToggle.checked,
    restartAllOnFailure: restartAllToggle.checked,
    commands: cards.map((card) => ({
      path: getCardField<HTMLInputElement>(card, "path").value.trim(),
      command: getCardField<HTMLInputElement>(card, "command").value.trim(),
      repositoryUrl: getCardField<HTMLInputElement>(card, "repository-url").value.trim(),
      order: Number(getCardField<HTMLInputElement>(card, "order").value),
      readiness: getReadiness(card),
      readinessValue: getCardField<HTMLInputElement>(card, "readiness-value").value.trim()
    }))
  };
}

function getOrder(card: HTMLElement): number {
  const order = Number(getCardField<HTMLInputElement>(card, "order").value);
  return Number.isInteger(order) && order > 0 ? order : 1;
}

function getReadiness(card: HTMLElement): ReadinessMode {
  const readiness = getCardField<HTMLSelectElement>(card, "readiness").value;
  if (!isReadinessMode(readiness)) {
    throw new TypeError("O critério de prontidão selecionado é inválido.");
  }
  return readiness;
}

function getTerminalId(card: HTMLElement): string {
  const terminalId = card.dataset.terminalId;
  if (!terminalId) {
    throw new Error("O identificador do cartão de terminal não foi encontrado.");
  }
  return terminalId;
}

function handleTerminalStateUpdate(update: TerminalStateUpdate): void {
  if (terminalRunState !== update.state) {
    updateTerminalAction(update.state);
  }
  if (update.terminalId) {
    const card = cards.find((item) => item.dataset.terminalId === update.terminalId);
    if (card) {
      if (update.terminalStatus) {
        updateCardStatus(card, update.terminalStatus);
      }
      if (typeof update.output === "string") {
        appendTerminalOutput(card, update.output);
      }
    }
  }
  if (update.message) {
    showToast(update.message, update.isError ?? false);
  }
}

async function initialize(): Promise<void> {
  let configuration: AppConfiguration = DEFAULT_CONFIGURATION;
  try {
    configuration = await window.repoInitializer.loadConfiguration();
  } catch (error) {
    console.error("Não foi possível carregar a configuração local.", error);
    showToast("A configuração não pôde ser lida. Os exemplos foram carregados.", true);
  }
  cards = configuration.commands.map(createCommandCard);
  try {
    await window.repoInitializer.registerTerminalIds(cards.map(getTerminalId));
  } catch (error) {
    console.error("Não foi possível vincular os cartões de terminal.", error);
    showToast("Não foi possível vincular os cartões de terminal ao monitoramento.", true);
  }
  startupToggle.checked = configuration.startupEnabled;
  autoStartTerminalsToggle.checked = configuration.autoStartTerminals;
  restartAllToggle.checked = configuration.restartAllOnFailure;
  updateStartupCaption();
  renderStages();
  bindEvents();
  try {
    updateTerminalAction(await window.repoInitializer.getTerminalState());
  } catch (error) {
    console.error("Não foi possível consultar o estado dos terminais.", error);
    showToast("Não foi possível consultar o estado dos terminais.", true);
  }
  if (configuration.autoStartTerminals && terminalRunState === "idle") {
    await startTerminals();
  }
}

function markSaved(): void {
  saveButton.classList.add("is-saved");
  getElement<HTMLSpanElement>("span", saveButton).textContent = "Configuração salva";
  saveButton.setAttribute("aria-label", "Configuração salva");
}

function markUnsaved(): void {
  saveButton.classList.remove("is-saved");
  getElement<HTMLSpanElement>("span", saveButton).textContent = "Salvar alterações";
  saveButton.setAttribute("aria-label", "Salvar alterações");
}

function renderStages(): void {
  const groups = new Map<number, HTMLElement[]>();
  cards.forEach((card) => {
    const order = getOrder(card);
    if (!groups.has(order)) {
      groups.set(order, []);
    }
    groups.get(order)?.push(card);
  });

  stageRoot.replaceChildren();
  const sortedGroups = Array.from(groups.entries()).sort((left, right) => left[0] - right[0]);
  sortedGroups.forEach(([order, groupCards], index) => {
    const group = document.createElement("section");
    group.className = "stage-group";
    group.setAttribute("aria-label", `Etapa ${order}`);
    group.innerHTML = `
      <div class="stage-rail" aria-hidden="true">
        <span class="stage-number">${formatCount(order)}</span>
        <span class="stage-line"></span>
      </div>
      <div class="stage-content">
        <div class="stage-heading">
          <div class="stage-title-wrap">
            <h3>Etapa ${formatCount(order)}</h3>
            <span class="stage-description"></span>
          </div>
          <span class="stage-count"></span>
        </div>
        <div class="stage-card-list"></div>
      </div>`;

    const description = getElement<HTMLSpanElement>(".stage-description", group);
    if (groupCards.length > 1) {
      description.textContent = "Os terminais desta etapa iniciam em paralelo.";
    } else if (index === 0) {
      description.textContent = "Primeiro terminal da sequência.";
    } else {
      description.textContent = "Aguarda a prontidão das etapas anteriores.";
    }

    const countLabel = groupCards.length === 1
      ? "1 terminal"
      : `${groupCards.length} terminais em paralelo`;
    getElement<HTMLSpanElement>(".stage-count", group).textContent = countLabel;
    const list = getElement<HTMLDivElement>(".stage-card-list", group);
    groupCards.forEach((card) => list.appendChild(card));
    stageRoot.appendChild(group);
  });

  emptyState.hidden = cards.length > 0;
  updateOverview(sortedGroups);
}

function resetTerminalCard(card: HTMLElement): void {
  card.classList.remove("is-starting", "is-ready", "is-failed");
  getElement<HTMLSpanElement>("[data-terminal-status]", card).textContent =
    "Configurado para inicialização";
  getElement<HTMLPreElement>("[data-terminal-output]", card).textContent = "";
}

async function saveConfiguration(): Promise<void> {
  if (!validateBeforeSave()) {
    return;
  }

  try {
    await window.repoInitializer.saveConfiguration(getFormConfiguration(), cards.map(getTerminalId));
  } catch (error) {
    console.error("Não foi possível salvar a configuração local.", error);
    showToast("Falha ao salvar a configuração neste aplicativo.", true);
    return;
  }

  markSaved();
  showToast("Configuração salva neste aplicativo.");
}

function showToast(message: string, isError = false): void {
  if (toastTimer !== undefined) {
    window.clearTimeout(toastTimer);
  }
  toastMessage.textContent = message;
  toast.classList.toggle("is-error", isError);
  toast.setAttribute("aria-live", isError ? "assertive" : "polite");
  toast.classList.add("is-visible");
  toastTimer = window.setTimeout(() => toast.classList.remove("is-visible"), 3200);
}

async function startTerminals(): Promise<void> {
  if (!validateBeforeSave()) {
    return;
  }

  const configuration = getFormConfiguration();
  try {
    await window.repoInitializer.saveConfiguration(configuration, cards.map(getTerminalId));
    markSaved();
    cards.forEach(resetTerminalCard);
    await window.repoInitializer.startTerminals(configuration, cards.map(getTerminalId));
    showToast("Os terminais atenderam aos critérios de prontidão.");
  } catch (error) {
    console.error("Não foi possível iniciar os terminais.", error);
    showToast(
      error instanceof Error ? error.message : "Não foi possível iniciar os terminais.",
      true
    );
  }
}

async function stopTerminals(): Promise<void> {
  try {
    await window.repoInitializer.stopTerminals();
    showToast("Terminais parados.");
  } catch (error) {
    console.error("Não foi possível parar os terminais.", error);
    showToast(
      error instanceof Error ? error.message : "Não foi possível parar os terminais.",
      true
    );
  }
}

function updateCardStatus(card: HTMLElement, status: TerminalCardStatus): void {
  const labels: Record<TerminalCardStatus, string> = {
    starting: "Inicializando terminal",
    ready: "Resultado esperado alcançado",
    failed: "Resultado esperado não alcançado"
  };
  card.classList.remove("is-starting", "is-ready", "is-failed");
  card.classList.add(`is-${status}`);
  getElement<HTMLSpanElement>("[data-terminal-status]", card).textContent = labels[status];
}

function updateCardTitle(card: HTMLElement): void {
  const path = getCardField<HTMLInputElement>(card, "path").value.trim();
  const lastSegment = path.split(/[\\/]/).filter(Boolean).pop();
  const title = lastSegment ? lastSegment.replace(/[_-]+/g, " ") : "Novo terminal";
  getElement<HTMLHeadingElement>("[data-card-title]", card).textContent = title;
}

function updateOverview(groups: Array<[number, HTMLElement[]]>): void {
  const maxParallel = groups.reduce((max, [, groupCards]) => Math.max(max, groupCards.length), 0);
  getElement<HTMLElement>("#metric-terminals").textContent = formatCount(cards.length);
  getElement<HTMLElement>("#metric-stages").textContent = formatCount(groups.length);
  getElement<HTMLElement>("#metric-parallel").textContent = formatCount(maxParallel);
  getElement<HTMLElement>("#metric-parallel-label").textContent = maxParallel === 1
    ? "Máximo em uma etapa"
    : "Em paralelo na mesma etapa";
}

function updateReadiness(card: HTMLElement): void {
  const mode = getReadiness(card);
  const wrapper = getElement<HTMLDivElement>("[data-readiness-value]", card);
  const input = getCardField<HTMLInputElement>(card, "readiness-value");
  const prefix = getElement<HTMLSpanElement>("[data-readiness-prefix]", card);
  const suffix = getElement<HTMLSpanElement>("[data-readiness-suffix]", card);
  const note = getElement<HTMLSpanElement>("[data-readiness-note]", card);

  wrapper.hidden = mode === "exit";
  if (mode === "port") {
    input.type = "number";
    input.min = "1";
    input.max = "65535";
    input.placeholder = "2999";
    input.setAttribute("aria-label", "Porta de prontidão");
    prefix.textContent = "localhost:";
    suffix.textContent = "PORTA";
    note.textContent = "A próxima etapa aguarda esta porta responder em localhost.";
  } else if (mode === "output") {
    input.type = "text";
    input.removeAttribute("min");
    input.removeAttribute("max");
    input.placeholder = "Ex.: Worker pronto";
    input.setAttribute("aria-label", "Texto de prontidão no terminal");
    prefix.textContent = "contém:";
    suffix.textContent = "TEXTO";
    note.textContent = "A próxima etapa aguarda o texto configurado aparecer no output.";
  } else {
    note.textContent = "A próxima etapa inicia quando este comando terminar com sucesso.";
  }
}

function updateStartupCaption(): void {
  getElement<HTMLElement>("#startup-caption").textContent = startupToggle.checked
    ? "O aplicativo abre com o Windows"
    : "O aplicativo não abre com o Windows";
}

function updateTerminalAction(state: TerminalRunState): void {
  terminalRunState = state;
  const labels: Record<TerminalRunState, string> = {
    idle: "Iniciar terminais",
    starting: "Cancelar inicialização",
    running: "Parar terminais",
    stopping: "Parando terminais...",
    updating: "Atualizando repositórios..."
  };
  startButton.disabled = state === "stopping" || state === "updating";
  getElement<HTMLSpanElement>("span", startButton).textContent = labels[state];
  startButton.setAttribute("aria-label", labels[state]);
}

function validateBeforeSave(): boolean {
  for (const card of cards) {
    const path = getCardField<HTMLInputElement>(card, "path");
    const command = getCardField<HTMLInputElement>(card, "command");
    const order = getCardField<HTMLInputElement>(card, "order");
    const mode = getCardField<HTMLSelectElement>(card, "readiness").value;
    const readinessValue = getCardField<HTMLInputElement>(card, "readiness-value");

    [path, command, order, readinessValue].forEach((field) => field.setCustomValidity(""));
    if (!path.value.trim()) {
      path.setCustomValidity("Informe o caminho da pasta do projeto.");
      path.reportValidity();
      return false;
    }
    if (!command.value.trim()) {
      command.setCustomValidity("Informe o comando que será executado.");
      command.reportValidity();
      return false;
    }
    if (!Number.isInteger(Number(order.value)) || Number(order.value) < 1) {
      order.setCustomValidity("A ordem de execução deve ser um número inteiro maior que zero.");
      order.reportValidity();
      return false;
    }
    if (mode === "port" && (
      !Number.isInteger(Number(readinessValue.value))
      || Number(readinessValue.value) < 1
      || Number(readinessValue.value) > 65535
    )) {
      readinessValue.setCustomValidity("Informe uma porta local entre 1 e 65535.");
      readinessValue.reportValidity();
      return false;
    }
    if (mode === "output" && !readinessValue.value.trim()) {
      readinessValue.setCustomValidity("Informe o texto que sinaliza que o terminal está pronto.");
      readinessValue.reportValidity();
      return false;
    }
  }
  return true;
}

void initialize();
