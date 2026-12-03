export type ReadinessMode = "port" | "output" | "exit";

export interface TerminalConfiguration {
  path: string;
  command: string;
  order: number;
  readiness: ReadinessMode;
  readinessValue: string;
}

export interface AppConfiguration {
  startupEnabled: boolean;
  autoStartTerminals: boolean;
  restartAllOnFailure: boolean;
  commands: TerminalConfiguration[];
}

export type TerminalRunState = "idle" | "starting" | "running" | "stopping";
export type TerminalCardStatus = "starting" | "ready" | "failed";

export interface TerminalStateUpdate {
  state: TerminalRunState;
  terminalId?: string;
  terminalStatus?: TerminalCardStatus;
  output?: string;
  message?: string;
  isError?: boolean;
}

export interface RepoInitializerApi {
  loadConfiguration: () => Promise<AppConfiguration>;
  saveConfiguration: (configuration: AppConfiguration) => Promise<void>;
  startTerminals: (configuration: AppConfiguration, terminalIds: string[]) => Promise<void>;
  stopTerminals: () => Promise<void>;
  getTerminalState: () => Promise<TerminalRunState>;
  onTerminalStateChange: (listener: (update: TerminalStateUpdate) => void) => () => void;
}

export const DEFAULT_CONFIGURATION: AppConfiguration = {
  startupEnabled: true,
  autoStartTerminals: false,
  restartAllOnFailure: false,
  commands: [
    {
      path: "E:\\Projetos\\api-local",
      command: "npm run dev",
      order: 1,
      readiness: "port",
      readinessValue: "2999"
    },
    {
      path: "E:\\Projetos\\worker-fila",
      command: "npm run worker",
      order: 1,
      readiness: "output",
      readinessValue: "Worker pronto"
    },
    {
      path: "E:\\Projetos\\painel-web",
      command: "npm run dev",
      order: 2,
      readiness: "port",
      readinessValue: "3000"
    }
  ]
};

export function isAppConfiguration(value: unknown): value is AppConfiguration {
  return isRecord(value)
    && typeof value.startupEnabled === "boolean"
    && typeof value.autoStartTerminals === "boolean"
    && typeof value.restartAllOnFailure === "boolean"
    && Array.isArray(value.commands)
    && value.commands.every(isTerminalConfiguration);
}

export function isReadinessMode(value: unknown): value is ReadinessMode {
  return value === "port" || value === "output" || value === "exit";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTerminalConfiguration(value: unknown): value is TerminalConfiguration {
  return isRecord(value)
    && typeof value.path === "string"
    && typeof value.command === "string"
    && Number.isInteger(value.order)
    && Number(value.order) > 0
    && isReadinessMode(value.readiness)
    && typeof value.readinessValue === "string";
}

export function normalizeAppConfiguration(value: unknown): AppConfiguration | undefined {
  if (
    !isRecord(value)
    || typeof value.startupEnabled !== "boolean"
    || (value.autoStartTerminals !== undefined
      && typeof value.autoStartTerminals !== "boolean")
    || (value.restartAllOnFailure !== undefined
      && typeof value.restartAllOnFailure !== "boolean")
    || !Array.isArray(value.commands)
    || !value.commands.every(isTerminalConfiguration)
  ) {
    return undefined;
  }

  return {
    startupEnabled: value.startupEnabled,
    autoStartTerminals: value.autoStartTerminals === true,
    restartAllOnFailure: value.restartAllOnFailure === true,
    commands: value.commands
  };
}
