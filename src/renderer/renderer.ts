import {
  DEFAULT_CONFIGURATION,
  isReadinessMode,
  type AppConfiguration,
  type ReadinessMode,
  type TerminalConfiguration
} from "../shared/configuration";

let cards: HTMLElement[] = [];
const stageRoot = getElement<HTMLDivElement>("#stages");
const emptyState = getElement<HTMLDivElement>("#empty-state");
const startupToggle = getElement<HTMLInputElement>("#startup-toggle");
const saveButton = getElement<HTMLButtonElement>("#save-button");
const toast = getElement<HTMLDivElement>("#toast");
const toastMessage = getElement<HTMLSpanElement>("#toast-message");
let toastTimer: number | undefined;

function addTerminal(): void {
  const nextOrder = cards.reduce((max, card) => Math.max(max, getOrder(card)), 0) + 1;
  const card = createCommandCard({
    path: "",
    command: "",
    order: nextOrder,
    readiness: "port",
    readinessValue: ""
  });
  cards.push(card);
  renderStages();
  markUnsaved();
  getCardField<HTMLInputElement>(card, "path").focus();
}

function bindEvents(): void {
  getElement<HTMLButtonElement>("#add-terminal").addEventListener("click", addTerminal);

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
  getCardField<HTMLInputElement>(clone, "path").value = command.path;
  getCardField<HTMLInputElement>(clone, "command").value = command.command;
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

async function initialize(): Promise<void> {
  let configuration: AppConfiguration = DEFAULT_CONFIGURATION;
  try {
    configuration = await window.repoInitializer.loadConfiguration();
  } catch (error) {
    console.error("Não foi possível carregar a configuração local.", error);
    showToast("A configuração não pôde ser lida. Os exemplos foram carregados.", true);
  }
  cards = configuration.commands.map(createCommandCard);
  startupToggle.checked = configuration.startupEnabled;
  updateStartupCaption();
  renderStages();
  bindEvents();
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

async function saveConfiguration(): Promise<void> {
  if (!validateBeforeSave()) {
    return;
  }

  const configuration: AppConfiguration = {
    startupEnabled: startupToggle.checked,
    commands: cards.map((card) => ({
      path: getCardField<HTMLInputElement>(card, "path").value.trim(),
      command: getCardField<HTMLInputElement>(card, "command").value.trim(),
      order: Number(getCardField<HTMLInputElement>(card, "order").value),
      readiness: getReadiness(card),
      readinessValue: getCardField<HTMLInputElement>(card, "readiness-value").value.trim()
    }))
  };

  try {
    await window.repoInitializer.saveConfiguration(configuration);
  } catch (error) {
    console.error("Não foi possível salvar a configuração local.", error);
    showToast("Falha ao salvar a configuração neste aplicativo.", true);
    return;
  }

  saveButton.classList.add("is-saved");
  getElement<HTMLSpanElement>("span", saveButton).textContent = "Configuração salva";
  saveButton.setAttribute("aria-label", "Configuração salva");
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
    ? "Ativado para esta configuração"
    : "Desativado para esta configuração";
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
