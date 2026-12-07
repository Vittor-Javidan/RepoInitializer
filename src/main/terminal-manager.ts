import { spawn, type ChildProcess } from "node:child_process";
import { stat } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
import type {
  AppConfiguration,
  TerminalConfiguration,
  TerminalRunState,
  TerminalStateUpdate
} from "../shared/configuration";

const PORT_POLL_INTERVAL_MS = 500;
const PORT_PROBE_TIMEOUT_MS = 1_000;
const PROCESS_SHUTDOWN_TIMEOUT_MS = 5_000;
const closedChildProcesses = new WeakSet<ChildProcess>();
const REPOSITORY_POLL_INTERVAL_MS = 60_000;
const GIT_COMMAND_TIMEOUT_MS = 120_000;
const NPM_INSTALL_TIMEOUT_MS = 600_000;
const STARTUP_RETRY_INTERVAL_MS = 60_000;
const STARTUP_TIMEOUT_MS = 120_000;
const WINDOWS_CTRL_C_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class RepoInitializerConsoleControl {
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool FreeConsole();
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool AttachConsole(uint processId);
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool SetConsoleCtrlHandler(IntPtr handler, bool add);
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool GenerateConsoleCtrlEvent(uint ctrlEvent, uint processGroupId);
}
'@
[void][RepoInitializerConsoleControl]::FreeConsole()
if (-not [RepoInitializerConsoleControl]::AttachConsole(__PROCESS_ID__)) {
    [Console]::Error.WriteLine([Runtime.InteropServices.Marshal]::GetLastWin32Error())
    exit 1
}
if (-not [RepoInitializerConsoleControl]::SetConsoleCtrlHandler([IntPtr]::Zero, $true)) {
    [Console]::Error.WriteLine([Runtime.InteropServices.Marshal]::GetLastWin32Error())
    exit 1
}
if (-not [RepoInitializerConsoleControl]::GenerateConsoleCtrlEvent(0, 0)) {
    [Console]::Error.WriteLine([Runtime.InteropServices.Marshal]::GetLastWin32Error())
    exit 1
}
exit 0
`;

interface TerminalRunCommand {
  terminal: TerminalConfiguration;
  terminalId: string;
}

interface RepositoryHead {
  hash: string;
  ref: string;
}

interface RepositoryMonitor {
  terminal: TerminalConfiguration;
  terminalId: string | undefined;
  index: number;
  interval: NodeJS.Timeout | undefined;
  isChecking: boolean;
  lastHash: string | undefined;
}

interface RepositoryUpdateRequest extends RepositoryHead {
  monitor: RepositoryMonitor;
}

class TerminalStartupCleanupError extends Error {}

export class TerminalManager {
  private readonly activeProcesses = new Map<ChildProcess, TerminalRunCommand>();
  private readonly listeners = new Set<(update: TerminalStateUpdate) => void>();
  private readonly activeRepositoryUpdates = new Map<RepositoryMonitor, string>();
  private readonly pendingRepositoryUpdates = new Map<RepositoryMonitor, RepositoryUpdateRequest>();
  private readonly repositoryMonitors = new Set<RepositoryMonitor>();
  private readonly repositoryUpdatesRequired = new Set<RepositoryMonitor>();
  private readonly startupTerminationProcesses = new WeakSet<ChildProcess>();
  private isStarting = false;
  private isCleaningUp = false;
  private isPreparingStartup = false;
  private startupPreparationCancelled = false;
  private recoveryConfiguration: AppConfiguration | undefined;
  private recoveryPromise: Promise<void> | undefined;
  private recoveryTerminalIds: string[] | undefined;
  private recoveryCancelled = false;
  private repositoryConfiguration: AppConfiguration | undefined;
  private repositoryRestartCancelled = false;
  private repositoryUpdatePromise: Promise<void> | undefined;
  private restartAllOnFailure = false;
  private shouldRestartAfterRepositoryUpdate = false;
  private stopPromise: Promise<void> | undefined;
  private startupAbortController: AbortController | undefined;
  private startupPromise: Promise<void> | undefined;
  private state: TerminalRunState = "idle";

  getState(): TerminalRunState {
    return this.state;
  }

  configureRepositoryMonitoring(
    configuration: AppConfiguration,
    terminalIds?: string[]
  ): void {
    if (terminalIds && terminalIds.length !== configuration.commands.length) {
      throw new Error("Os identificadores dos cartões de terminal são inválidos.");
    }

    const previousMonitors = Array.from(this.repositoryMonitors);
    const nextMonitors = new Set<RepositoryMonitor>();
    const newMonitors: RepositoryMonitor[] = [];

    configuration.commands.forEach((terminal, index) => {
      const repositoryUrl = terminal.repositoryUrl.trim();
      if (!repositoryUrl) {
        return;
      }

      const terminalId = terminalIds?.[index];
      const matchesRepository = (monitor: RepositoryMonitor): boolean => (
        monitor.terminal.path === terminal.path
        && monitor.terminal.repositoryUrl.trim() === repositoryUrl
      );
      const existingMonitor = previousMonitors.find((monitor) => (
        !nextMonitors.has(monitor)
        && matchesRepository(monitor)
        && monitor.index === index
        && monitor.terminalId === terminalId
      )) ?? previousMonitors.find((monitor) => (
        !nextMonitors.has(monitor)
        && matchesRepository(monitor)
        && monitor.index === index
      )) ?? previousMonitors.find((monitor) => (
        !nextMonitors.has(monitor)
        && matchesRepository(monitor)
        && monitor.terminalId === terminalId
      )) ?? previousMonitors.find((monitor) => (
        !nextMonitors.has(monitor) && matchesRepository(monitor)
      ));

      if (existingMonitor) {
        existingMonitor.terminal = { ...terminal };
        existingMonitor.terminalId = terminalId ?? existingMonitor.terminalId;
        existingMonitor.index = index;
        nextMonitors.add(existingMonitor);
        return;
      }

      const monitor: RepositoryMonitor = {
        terminal: { ...terminal },
        terminalId,
        index,
        interval: undefined,
        isChecking: false,
        lastHash: undefined
      };
      monitor.interval = setInterval(
        () => void this.pollRepository(monitor),
        REPOSITORY_POLL_INTERVAL_MS
      );
      nextMonitors.add(monitor);
      newMonitors.push(monitor);
    });

    previousMonitors.forEach((monitor) => {
      if (!nextMonitors.has(monitor)) {
        if (monitor.interval) {
          clearInterval(monitor.interval);
        }
        this.activeRepositoryUpdates.delete(monitor);
        this.pendingRepositoryUpdates.delete(monitor);
        this.repositoryUpdatesRequired.delete(monitor);
      }
    });

    this.repositoryMonitors.clear();
    nextMonitors.forEach((monitor) => this.repositoryMonitors.add(monitor));
    newMonitors.forEach((monitor) => void this.pollRepository(monitor));

    this.repositoryConfiguration = {
      ...configuration,
      commands: configuration.commands.map((terminal) => ({ ...terminal }))
    };
    this.recoveryConfiguration = this.repositoryConfiguration;
    if (terminalIds) {
      this.recoveryTerminalIds = [...terminalIds];
    }
    this.restartAllOnFailure = configuration.restartAllOnFailure;
  }

  registerTerminalIds(terminalIds: string[]): void {
    if (
      !this.repositoryConfiguration
      || terminalIds.length !== this.repositoryConfiguration.commands.length
    ) {
      throw new Error("Os identificadores dos cartões de terminal são inválidos.");
    }

    this.recoveryTerminalIds = [...terminalIds];
    this.repositoryMonitors.forEach((monitor) => {
      monitor.terminalId = terminalIds[monitor.index];
    });
  }

  private async pollRepository(monitor: RepositoryMonitor): Promise<void> {
    if (!this.repositoryMonitors.has(monitor) || monitor.isChecking) {
      return;
    }

    monitor.isChecking = true;
    try {
      const head = await getRepositoryHead(monitor.terminal.repositoryUrl.trim());
      if (!this.repositoryMonitors.has(monitor)) {
        return;
      }
      if (monitor.lastHash === undefined) {
        const localHash = await getLocalRepositoryHead(monitor.terminal.path.trim());
        if (!this.repositoryMonitors.has(monitor)) {
          return;
        }
        if (
          localHash !== head.hash
          || this.repositoryUpdatesRequired.has(monitor)
        ) {
          this.queueRepositoryUpdate({ monitor, ...head });
        } else {
          monitor.lastHash = head.hash;
        }
        return;
      }

      if (head.hash !== monitor.lastHash) {
        this.queueRepositoryUpdate({ monitor, ...head });
      }
    } catch (error) {
      if (this.repositoryMonitors.has(monitor)) {
        this.notify({
          state: this.state,
          message: `Não foi possível consultar o repositório Git configurado para "${monitor.terminal.path}": ${getErrorMessage(error)}`,
          isError: true
        });
      }
    } finally {
      monitor.isChecking = false;
    }
  }

  private queueRepositoryUpdate(update: RepositoryUpdateRequest): void {
    if (!this.repositoryMonitors.has(update.monitor)) {
      return;
    }

    if (
      this.activeRepositoryUpdates.get(update.monitor) === update.hash
      || this.pendingRepositoryUpdates.get(update.monitor)?.hash === update.hash
    ) {
      return;
    }

    this.pendingRepositoryUpdates.set(update.monitor, update);
    this.repositoryUpdatesRequired.add(update.monitor);
    if (this.state === "starting" || this.state === "running") {
      this.shouldRestartAfterRepositoryUpdate = true;
      this.repositoryRestartCancelled = false;
    }
    if (this.repositoryUpdatePromise) {
      return;
    }

    this.startRepositoryUpdateWorker();
  }

  private startRepositoryUpdateWorker(): void {
    if (this.repositoryUpdatePromise) {
      return;
    }

    const updatePromise = this.processPendingRepositoryUpdates();
    this.repositoryUpdatePromise = updatePromise;
    void updatePromise.then(
      () => this.finishRepositoryUpdateWorker(updatePromise),
      (error: unknown) => {
        this.notify({
          state: this.activeProcesses.size > 0 ? "running" : "idle",
          message: `Falha ao atualizar os repositórios Git: ${getErrorMessage(error)}`,
          isError: true
        });
        this.finishRepositoryUpdateWorker(updatePromise);
      }
    );
  }

  private finishRepositoryUpdateWorker(updatePromise: Promise<void>): void {
    if (this.repositoryUpdatePromise !== updatePromise) {
      return;
    }
    this.repositoryUpdatePromise = undefined;
    if (this.pendingRepositoryUpdates.size > 0) {
      this.startRepositoryUpdateWorker();
    }
  }

  private async processPendingRepositoryUpdates(): Promise<void> {
    const stopRequired = this.activeProcesses.size > 0
      || this.state === "starting"
      || this.state === "running"
      || this.state === "stopping";

    try {
      if (stopRequired) {
        await this.stopForRepositoryUpdate();
      }

      this.resetTerminalStatuses();
      this.notify({
        state: "updating",
        message: "Alteração remota detectada. Atualizando os repositórios Git."
      });

      while (this.pendingRepositoryUpdates.size > 0) {
        const updates = Array.from(this.pendingRepositoryUpdates.values());
        this.pendingRepositoryUpdates.clear();
        await Promise.allSettled(
          updates.map((update) => this.updateRepository(update))
        );
      }

      if (this.repositoryUpdatesRequired.size > 0) {
        this.notify({
          state: this.activeProcesses.size > 0 ? "running" : "idle",
          message: "Uma ou mais atualizações Git falharam. Os terminais permanecerão parados e haverá nova tentativa no próximo ciclo.",
          isError: true
        });
        return;
      }

      const shouldRestart = this.shouldRestartAfterRepositoryUpdate
        && !this.repositoryRestartCancelled;
      this.shouldRestartAfterRepositoryUpdate = false;
      if (shouldRestart) {
        const configuration = this.recoveryConfiguration;
        const terminalIds = this.recoveryTerminalIds;
        if (!configuration || !terminalIds) {
          this.notify({
            state: "idle",
            message: "Os repositórios foram atualizados, mas não foi possível reiniciar os terminais.",
            isError: true
          });
          return;
        }

        this.notify({
          state: "idle",
          message: "Todos os repositórios foram atualizados. Reiniciando os terminais."
        });
        await this.startInternal(configuration, terminalIds, true);
        return;
      }

      this.notify({
        state: "idle",
        message: "Atualização dos repositórios Git concluída."
      });
    } catch (error) {
      this.pendingRepositoryUpdates.clear();
      if (!this.repositoryRestartCancelled) {
        this.notify({
          state: this.activeProcesses.size > 0 ? "running" : "idle",
          message: `Não foi possível concluir a atualização dos repositórios Git: ${getErrorMessage(error)}`,
          isError: true
        });
      }
    } finally {
    }
  }

  private async updateRepository(update: RepositoryUpdateRequest): Promise<void> {
    const { monitor, ref, hash } = update;
    if (!this.repositoryMonitors.has(monitor)) {
      return;
    }

    const repositoryUrl = monitor.terminal.repositoryUrl.trim();
    const workingDirectory = monitor.terminal.path.trim();
    const forwardOutput = (chunk: string): void => {
      this.appendRepositoryOutput(monitor, chunk);
    };

    this.activeRepositoryUpdates.set(monitor, hash);
    if (monitor.terminalId) {
      this.notifyTerminalUpdate(monitor.terminalId, { terminalStatus: "updating" });
    }
    let updateSucceeded = false;
    try {
      this.appendRepositoryOutput(
        monitor,
        `\r\n[RepoInitializer] Alteração remota detectada (${hash.slice(0, 8)}). Atualizando o repositório.\r\n> git fetch ${ref}\r\n`
      );
      await runGitCommand(
        ["fetch", "--no-progress", "--", repositoryUrl, ref],
        workingDirectory,
        forwardOutput
      );
      this.appendRepositoryOutput(monitor, `\r\n> git pull ${ref}\r\n`);
      await runGitCommand(
        ["pull", "--no-edit", "--no-progress", "--", repositoryUrl, ref],
        workingDirectory,
        forwardOutput
      );
      this.appendRepositoryOutput(monitor, "\r\n[RepoInitializer] Fetch e pull concluídos.\r\n");

      if (await hasPackageJson(workingDirectory)) {
        this.appendRepositoryOutput(monitor, "\r\n> npm install\r\n");
        await runNpmInstall(workingDirectory, forwardOutput);
        this.appendRepositoryOutput(monitor, "\r\n[RepoInitializer] Dependências npm instaladas.\r\n");
      } else {
        this.appendRepositoryOutput(
          monitor,
          "\r\n[RepoInitializer] package.json não encontrado; npm install ignorado.\r\n"
        );
      }

      updateSucceeded = true;
      if (this.repositoryMonitors.has(monitor)) {
        monitor.lastHash = hash;
        if (!this.pendingRepositoryUpdates.has(monitor)) {
          this.repositoryUpdatesRequired.delete(monitor);
        }
      }
    } catch (error) {
      this.appendRepositoryOutput(
        monitor,
        `\r\n[RepoInitializer] Falha ao atualizar o repositório: ${getErrorMessage(error)}\r\n`
      );
      throw error;
    } finally {
      if (this.activeRepositoryUpdates.get(monitor) === hash) {
        this.activeRepositoryUpdates.delete(monitor);
      }
      if (monitor.terminalId) {
        this.notifyTerminalUpdate(monitor.terminalId, {
          terminalStatus: updateSucceeded ? "idle" : "failed"
        });
      }
    }
  }

  private appendRepositoryOutput(monitor: RepositoryMonitor, output: string): void {
    if (monitor.terminalId) {
      this.notifyTerminalUpdate(monitor.terminalId, { output });
    }
  }

  private handleProcessClose(
    child: ChildProcess,
    terminal: TerminalConfiguration,
    terminalId: string,
    code: number | null,
    signal: NodeJS.Signals | null
  ): void {
    this.activeProcesses.delete(child);
    const isStartupTermination = this.startupTerminationProcesses.delete(child);
    if (
      this.isCleaningUp
      || this.state === "stopping"
      || this.startupAbortController?.signal.aborted
      || isStartupTermination
    ) {
      return;
    }

    const reachedExpectedExit = terminal.readiness === "exit" && code === 0 && signal === null;
    const detail = signal ? `sinal ${signal}` : `código ${code ?? "desconhecido"}`;
    this.notifyTerminalUpdate(terminalId, {
      terminalStatus: reachedExpectedExit ? "ready" : "failed",
      output: `\r\n[RepoInitializer] ${reachedExpectedExit
        ? `Terminal encerrado com sucesso (${detail}).`
        : `Erro no encerramento do terminal (${detail}).`}\r\n`
    });
    if (this.isStarting) {
      return;
    }

    if (!reachedExpectedExit && this.restartAllOnFailure && !this.recoveryCancelled) {
      this.scheduleRestartAfterFailure(terminal, detail);
      return;
    }

    this.notify({
      state: this.activeProcesses.size > 0 ? "running" : "idle",
      message: reachedExpectedExit
        ? `O comando "${terminal.command}" terminou com sucesso (${detail}).`
        : `O comando "${terminal.command}" encerrou (${detail}) sem manter o resultado esperado.`,
      isError: !reachedExpectedExit
    });
  }

  private notify(update: TerminalStateUpdate): void {
    this.state = update.state;
    this.listeners.forEach((listener) => listener(update));
  }

  private notifyTerminalUpdate(
    terminalId: string,
    update: Pick<TerminalStateUpdate, "output" | "terminalStatus">
  ): void {
    const terminalUpdate: TerminalStateUpdate = {
      state: this.state,
      terminalId,
      ...update
    };
    this.listeners.forEach((listener) => listener(terminalUpdate));
  }

  private resetTerminalStatuses(terminalIds?: string[]): void {
    (terminalIds ?? this.recoveryTerminalIds ?? []).forEach((terminalId) => {
      this.notifyTerminalUpdate(terminalId, { terminalStatus: "idle" });
    });
  }

  onStateChange(listener: (update: TerminalStateUpdate) => void): () => void {
    this.listeners.add(listener);
    listener({ state: this.state });
    return () => {
      this.listeners.delete(listener);
    };
  }

  private async restartAllAfterFailure(
    terminal: TerminalConfiguration,
    detail: string
  ): Promise<void> {
    this.notify({
      state: "stopping",
      message: `O terminal "${terminal.command}" encerrou (${detail}). Reiniciando todos os terminais em ordem.`,
      isError: true
    });
    this.isCleaningUp = true;
    const cleanupErrors = await this.stopActiveProcesses();
    this.isCleaningUp = false;
    if (cleanupErrors.length > 0) {
      this.notify({
        state: this.activeProcesses.size > 0 ? "running" : "idle",
        message: `Não foi possível reiniciar todos os terminais: ${cleanupErrors.join(" ")}`,
        isError: true
      });
      return;
    }
    if (this.recoveryCancelled) {
      this.notify({ state: "idle" });
      return;
    }

    const configuration = this.recoveryConfiguration;
    const terminalIds = this.recoveryTerminalIds;
    if (!configuration || !terminalIds) {
      this.notify({
        state: "idle",
        message: "Não foi possível recuperar a configuração dos terminais.",
        isError: true
      });
      return;
    }

    this.notify({ state: "idle" });
    try {
      await this.start(configuration, terminalIds);
    } catch (error) {
      if (!this.recoveryCancelled) {
        this.notify({
          state: this.activeProcesses.size > 0 ? "running" : "idle",
          message: `Não foi possível reiniciar os terminais: ${getErrorMessage(error)}`,
          isError: true
        });
      }
    }
  }

  private async runStart(
    configuration: AppConfiguration,
    terminalIds: string[],
    controller: AbortController
  ): Promise<void> {
    try {
      const stages = await validateConfiguration(configuration, terminalIds);
      for (const stage of stages) {
        if (controller.signal.aborted) {
          throw new Error("A inicialização dos terminais foi cancelada.");
        }
        const stageStarts = stage.map((command) => (
          this.startCommandWithRetry(command, controller.signal)
        ));
        try {
          await Promise.all(stageStarts);
        } catch (error) {
          if (!controller.signal.aborted) {
            controller.abort();
          }
          await Promise.allSettled(stageStarts);
          throw error;
        }
      }
      this.isStarting = false;
      this.notify({ state: this.activeProcesses.size > 0 ? "running" : "idle" });
    } catch (error) {
      this.isCleaningUp = true;
      const cleanupErrors = await this.stopActiveProcesses();
      this.isCleaningUp = false;
      this.isStarting = false;
      this.notify({ state: this.activeProcesses.size > 0 ? "running" : "idle" });
      const cleanupMessage = cleanupErrors.length > 0
        ? ` Não foi possível encerrar todos os processos: ${cleanupErrors.join(" ")}`
        : "";
      throw new Error(`${getErrorMessage(error)}${cleanupMessage}`);
    } finally {
      if (this.startupAbortController === controller) {
        this.startupAbortController = undefined;
        this.startupPromise = undefined;
      }
    }
  }

  private scheduleRestartAfterFailure(
    terminal: TerminalConfiguration,
    detail: string
  ): void {
    if (
      this.recoveryPromise
      || !this.recoveryConfiguration
      || !this.recoveryTerminalIds
    ) {
      return;
    }

    const recoveryPromise = this.restartAllAfterFailure(terminal, detail);
    this.recoveryPromise = recoveryPromise;
    void recoveryPromise.then(
      () => {
        if (this.recoveryPromise === recoveryPromise) {
          this.recoveryPromise = undefined;
        }
      },
      (error: unknown) => {
        this.notify({
          state: this.activeProcesses.size > 0 ? "running" : "idle",
          message: `Falha ao reiniciar os terminais: ${getErrorMessage(error)}`,
          isError: true
        });
        if (this.recoveryPromise === recoveryPromise) {
          this.recoveryPromise = undefined;
        }
      }
    );
  }

  setRestartOnFailure(enabled: boolean): void {
    this.restartAllOnFailure = enabled;
    if (this.recoveryConfiguration) {
      this.recoveryConfiguration = {
        ...this.recoveryConfiguration,
        restartAllOnFailure: enabled
      };
    }
  }

  private async synchronizeRepositoriesBeforeStart(): Promise<void> {
    const monitors = Array.from(this.repositoryMonitors);
    const results = await Promise.allSettled(monitors.map(async (monitor) => {
      const head = await getRepositoryHead(monitor.terminal.repositoryUrl.trim());
      if (!this.repositoryMonitors.has(monitor)) {
        return;
      }

      const localHash = await getLocalRepositoryHead(monitor.terminal.path.trim());
      if (!this.repositoryMonitors.has(monitor)) {
        return;
      }

      if (
        localHash !== head.hash
        || this.repositoryUpdatesRequired.has(monitor)
      ) {
        this.queueRepositoryUpdate({ monitor, ...head });
      } else {
        monitor.lastHash = head.hash;
      }
    }));

    while (this.repositoryUpdatePromise) {
      await this.repositoryUpdatePromise;
    }

    const failures = results.flatMap((result, index) => (
      result.status === "rejected" && this.repositoryMonitors.has(monitors[index])
        ? [`"${monitors[index].terminal.path}": ${getErrorMessage(result.reason)}`]
        : []
    ));
    if (failures.length > 0) {
      throw new Error(
        `Não foi possível verificar se os repositórios Git estão atualizados: ${failures.join("; ")}`
      );
    }

    if (this.repositoryUpdatesRequired.size > 0) {
      const paths = Array.from(this.repositoryUpdatesRequired)
        .map((monitor) => `"${monitor.terminal.path}"`);
      throw new Error(
        `Não foi possível atualizar os repositórios Git: ${paths.join(", ")}.`
      );
    }
  }

  start(configuration: AppConfiguration, terminalIds: string[]): Promise<void> {
    return this.startInternal(configuration, terminalIds, false);
  }

  private async startInternal(
    configuration: AppConfiguration,
    terminalIds: string[],
    fromRepositoryUpdate: boolean
  ): Promise<void> {
    if (process.platform !== "win32") {
      throw new Error("A execução dos terminais está disponível apenas no Windows.");
    }
    if (this.isPreparingStartup) {
      throw new Error("Já existe uma inicialização de terminais em andamento.");
    }
    if (
      (this.state !== "idle" && this.state !== "updating")
      || this.activeProcesses.size > 0
    ) {
      throw new Error("Já existe uma sequência de terminais em execução.");
    }
    if (terminalIds.length !== configuration.commands.length) {
      throw new Error("Os identificadores dos cartões de terminal são inválidos.");
    }

    this.configureRepositoryMonitoring(configuration, terminalIds);
    this.recoveryCancelled = false;
    this.restartAllOnFailure = configuration.restartAllOnFailure;
    this.recoveryConfiguration = {
      ...configuration,
      commands: configuration.commands.map((terminal) => ({ ...terminal }))
    };
    this.recoveryTerminalIds = [...terminalIds];
    this.resetTerminalStatuses(terminalIds);

    if (!fromRepositoryUpdate && this.repositoryMonitors.size > 0) {
      this.isPreparingStartup = true;
      this.startupPreparationCancelled = false;
      if (this.state !== "updating") {
        this.notify({
          state: "updating",
          message: "Verificando se os repositórios Git estão atualizados antes de iniciar os terminais."
        });
      }

      try {
        await this.synchronizeRepositoriesBeforeStart();
        if (this.startupPreparationCancelled) {
          throw new Error("A inicialização dos terminais foi cancelada.");
        }
      } catch (error) {
        this.notify({ state: "idle" });
        throw error;
      } finally {
        this.isPreparingStartup = false;
      }

      this.notify({ state: "idle" });
    }

    const controller = new AbortController();
    this.startupAbortController = controller;
    this.isStarting = true;
    this.notify({ state: "starting" });
    this.startupPromise = this.runStart(configuration, terminalIds, controller);
    return this.startupPromise;
  }

  private startCommand(
    terminal: TerminalConfiguration,
    terminalId: string,
    signal: AbortSignal
  ): Promise<void> {
    const command = terminal.command.trim();
    const workingDirectory = terminal.path.trim();
    let child: ChildProcess;
    this.notifyTerminalUpdate(terminalId, { terminalStatus: "starting" });
    try {
      child = spawn(
        process.env.ComSpec ?? "cmd.exe",
        ["/d", "/s", "/c", command],
        {
          cwd: workingDirectory,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"]
        }
      );
    } catch (error) {
      this.notifyTerminalUpdate(terminalId, { terminalStatus: "failed" });
      throw new Error(
        `Não foi possível iniciar "${command}" em "${workingDirectory}": ${getErrorMessage(error)}`
      );
    }

    this.activeProcesses.set(child, { terminal, terminalId });
    const forwardOutput = (chunk: Buffer): void => {
      this.notifyTerminalUpdate(terminalId, { output: chunk.toString("utf8") });
    };
    child.stdout?.on("data", forwardOutput);
    child.stderr?.on("data", forwardOutput);
    child.on("error", (error) => {
      if (
        this.state !== "stopping"
        && !this.isCleaningUp
        && !this.startupAbortController?.signal.aborted
      ) {
        this.notifyTerminalUpdate(terminalId, { terminalStatus: "failed" });
      }
      if (!this.isStarting && this.state !== "stopping") {
        this.notify({
          state: this.activeProcesses.size > 0 ? "running" : "idle",
          message: `Falha no comando "${terminal.command}": ${error.message}`,
          isError: true
        });
      }
    });
    child.once("close", (code, signal) => {
      closedChildProcesses.add(child);
      child.stdout?.removeListener("data", forwardOutput);
      child.stderr?.removeListener("data", forwardOutput);
      this.handleProcessClose(child, terminal, terminalId, code, signal);
    });

    return waitForReadiness(child, terminal, signal)
      .then(() => {
        this.notifyTerminalUpdate(terminalId, { terminalStatus: "ready" });
      })
      .catch(async (error: unknown) => {
        if (!signal.aborted && this.state !== "stopping" && !this.isCleaningUp) {
          this.notifyTerminalUpdate(terminalId, { terminalStatus: "failed" });
        }
        if (
          child.exitCode === null
          && child.signalCode === null
          && child.pid !== undefined
        ) {
          this.startupTerminationProcesses.add(child);
          try {
            await terminateProcessTree(child);
            this.notifyTerminalUpdate(terminalId, {
              terminalStatus: signal.aborted || this.state === "stopping" ? "idle" : "failed",
              output: `\r\n[RepoInitializer] Terminal encerrado com sucesso após falha na inicialização: ${getErrorMessage(error)}\r\n`
            });
          } catch (cleanupError) {
            const message = `Não foi possível encerrar o terminal após falha na inicialização: ${getErrorMessage(cleanupError)}`;
            this.notifyTerminalUpdate(terminalId, {
              terminalStatus: "failed",
              output: `\r\n[RepoInitializer] ${message}\r\n`
            });
            throw new TerminalStartupCleanupError(
              `A tentativa falhou (${getErrorMessage(error)}) e ${message}.`
            );
          }
        }
        throw error;
      });
  }

  private async startCommandWithRetry(
    { terminal, terminalId }: TerminalRunCommand,
    signal: AbortSignal
  ): Promise<void> {
    while (!signal.aborted) {
      try {
        await this.startCommand(terminal, terminalId, signal);
        return;
      } catch (error) {
        if (signal.aborted || error instanceof TerminalStartupCleanupError) {
          throw error;
        }
        this.notify({
          state: "starting",
          message: `O terminal "${terminal.command}" falhou ao iniciar: ${getErrorMessage(error)}. Nova tentativa em 1 minuto.`,
          isError: true
        });
        await waitForRetry(signal);
      }
    }
    throw new Error("A inicialização dos terminais foi cancelada.");
  }

  async stop(): Promise<void> {
    return this.stopInternal(false);
  }

  async stopForAppExit(): Promise<void> {
    this.recoveryCancelled = true;
    this.repositoryRestartCancelled = true;
    this.shouldRestartAfterRepositoryUpdate = false;
    this.startupPreparationCancelled = true;

    const startupController = this.startupAbortController;
    const startupPromise = this.startupPromise;
    startupController?.abort();

    this.notify({ state: "stopping" });
    const errors = await this.stopActiveProcesses(true);
    if (startupPromise) {
      try {
        await startupPromise;
      } catch (error) {
        if (!startupController?.signal.aborted) {
          throw error;
        }
      }
    }
    if (this.recoveryPromise) {
      await this.recoveryPromise;
    }

    const remainingErrors = await this.stopActiveProcesses(true);
    const allErrors = [...errors, ...remainingErrors];
    const state = this.activeProcesses.size > 0 ? "running" : "idle";
    if (allErrors.length > 0) {
      const message = `Não foi possível encerrar todos os terminais: ${allErrors.join(" ")}`;
      this.notify({ state, message, isError: true });
      throw new Error(message);
    }
    this.notify({ state });
  }

  private async stopForRepositoryUpdate(): Promise<void> {
    return this.stopInternal(true);
  }

  private stopInternal(forRepositoryUpdate: boolean): Promise<void> {
    if (!forRepositoryUpdate && this.isPreparingStartup) {
      this.startupPreparationCancelled = true;
    }
    if (!forRepositoryUpdate && this.repositoryUpdatePromise) {
      this.repositoryRestartCancelled = true;
      this.shouldRestartAfterRepositoryUpdate = false;
    }
    if (this.stopPromise) {
      return this.stopPromise;
    }

    const stopPromise = this.performStop();
    this.stopPromise = stopPromise;
    void stopPromise.then(
      () => {
        if (this.stopPromise === stopPromise) {
          this.stopPromise = undefined;
        }
      },
      () => {
        if (this.stopPromise === stopPromise) {
          this.stopPromise = undefined;
        }
      }
    );
    return stopPromise;
  }

  private async performStop(): Promise<void> {
    this.recoveryCancelled = true;
    if (this.isStarting) {
      const controller = this.startupAbortController;
      controller?.abort();
      if (this.startupPromise) {
        try {
          await this.startupPromise;
        } catch (error) {
          if (!controller?.signal.aborted) {
            throw error;
          }
        }
      }
    }
    if (this.recoveryPromise) {
      await this.recoveryPromise;
    }
    if (this.activeProcesses.size === 0) {
      this.notify({ state: "idle" });
      return;
    }

    this.notify({ state: "stopping" });
    const errors = await this.stopActiveProcesses();
    const state = this.activeProcesses.size > 0 ? "running" : "idle";
    if (errors.length > 0) {
      const message = `Não foi possível encerrar todos os terminais: ${errors.join(" ")}`;
      this.notify({ state, message, isError: true });
      throw new Error(message);
    }
    this.notify({ state });
  }

  private async stopActiveProcesses(forceTreeTermination = false): Promise<string[]> {
    const processes = Array.from(this.activeProcesses.entries());
    const results = await Promise.allSettled(
      processes.map(([child]) => (
        forceTreeTermination ? terminateProcessTree(child) : sendProcessInterrupt(child)
      ))
    );
    return results.flatMap((result, index) => {
      const { terminal, terminalId } = processes[index][1];
      if (result.status === "fulfilled") {
        this.notifyTerminalUpdate(terminalId, {
          terminalStatus: "idle",
          output: "\r\n[RepoInitializer] Terminal encerrado com sucesso.\r\n"
        });
        return [];
      }

      const message = forceTreeTermination
        ? `Não foi possível encerrar a árvore de processos de "${terminal.command}": ${getErrorMessage(result.reason)}`
        : `Não foi possível encerrar "${terminal.command}" com Ctrl+C: ${getErrorMessage(result.reason)}`;
      this.notifyTerminalUpdate(terminalId, {
        terminalStatus: "failed",
        output: `\r\n[RepoInitializer] ${message}\r\n`
      });
      return [message];
    });
  }
}

function getCommandStages(
  commands: TerminalConfiguration[],
  terminalIds: string[]
): TerminalRunCommand[][] {
  const stages = new Map<number, TerminalRunCommand[]>();
  commands.forEach((terminal, index) => {
    const command: TerminalRunCommand = {
      terminal,
      terminalId: terminalIds[index]
    };
    const group = stages.get(terminal.order) ?? [];
    group.push(command);
    stages.set(terminal.order, group);
  });
  return Array.from(stages.entries())
    .sort(([left], [right]) => left - right)
    .map(([, stage]) => stage);
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function getLocalRepositoryHead(workingDirectory: string): Promise<string> {
  const output = await runGitCommand(["rev-parse", "--verify", "HEAD"], workingDirectory);
  const hash = output.trim();
  if (!hash) {
    throw new Error("O repositório local não informou um commit para HEAD.");
  }
  return hash;
}

async function getRepositoryHead(repositoryUrl: string): Promise<RepositoryHead> {
  const output = await runGitCommand([
    "ls-remote",
    "--symref",
    "--",
    repositoryUrl,
    "HEAD"
  ]);
  const hash = output.match(/^([0-9a-f]+)\s+HEAD$/m)?.[1];
  const ref = output.match(/^ref:\s+(refs\/heads\/\S+)\s+HEAD$/m)?.[1] ?? "HEAD";
  if (!hash) {
    throw new Error("O repositório remoto não informou um commit para HEAD.");
  }
  return { hash, ref };
}

async function hasPackageJson(workingDirectory: string): Promise<boolean> {
  try {
    return (await stat(join(workingDirectory, "package.json"))).isFile();
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

function runGitCommand(
  args: string[],
  cwd?: string,
  onOutput?: (chunk: string) => void
): Promise<string> {
  const commandName = args[0] ?? "comando";
  return runProcessCommand(
    "git",
    args,
    cwd,
    onOutput,
    `git ${commandName}`,
    GIT_COMMAND_TIMEOUT_MS
  );
}

function runNpmInstall(
  cwd: string,
  onOutput?: (chunk: string) => void
): Promise<string> {
  const isWindows = process.platform === "win32";
  return runProcessCommand(
    isWindows ? process.env.ComSpec ?? "cmd.exe" : "npm",
    isWindows ? ["/d", "/s", "/c", "npm install"] : ["install"],
    cwd,
    onOutput,
    "npm install",
    NPM_INSTALL_TIMEOUT_MS
  );
}

function runProcessCommand(
  executable: string,
  args: string[],
  cwd: string | undefined,
  onOutput: ((chunk: string) => void) | undefined,
  commandName: string,
  timeoutMs: number
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      cwd,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GCM_INTERACTIVE: "never",
        GIT_ALLOW_PROTOCOL: "file:git:http:https:ssh"
      }
    });
    let stdout = "";
    let settled = false;
    let timedOut = false;
    let timeout: NodeJS.Timeout | undefined;

    const finish = (error?: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (timeout) {
        clearTimeout(timeout);
      }
      if (error) {
        reject(error);
      } else {
        resolve(stdout);
      }
    };
    const forwardStdout = (chunk: Buffer): void => {
      const text = chunk.toString("utf8");
      if (!onOutput) {
        stdout += text;
      } else {
        onOutput(text);
      }
    };

    child.stdout?.on("data", forwardStdout);
    child.stderr?.on("data", (chunk: Buffer) => onOutput?.(chunk.toString("utf8")));
    child.once("error", (error) => {
      finish(new Error(`Não foi possível iniciar ${commandName}: ${error.message}`));
    });
    child.once("close", (code, signal) => {
      closedChildProcesses.add(child);
      if (timedOut) {
        finish(new Error(`O comando ${commandName} excedeu o limite de tempo.`));
        return;
      }
      if (code !== 0) {
        const detail = signal ? `sinal ${signal}` : `código ${code ?? "desconhecido"}`;
        finish(new Error(`O comando ${commandName} terminou com ${detail}.`));
        return;
      }
      finish();
    });

    timeout = setTimeout(() => {
      if (child.exitCode !== null || child.signalCode !== null) {
        return;
      }
      timedOut = true;
      void terminateProcessTree(child).catch((error: unknown) => {
        finish(new Error(
          `O comando ${commandName} excedeu o limite de tempo e não pôde ser encerrado: ${getErrorMessage(error)}`
        ));
      });
    }, timeoutMs);
  });
}

function isPortReady(port: number): Promise<boolean> {
  const probe = (host: string): Promise<boolean> => new Promise((resolve) => {
    const socket = createConnection({ host, port });
    const finish = (ready: boolean): void => {
      socket.destroy();
      resolve(ready);
    };
    socket.setTimeout(PORT_PROBE_TIMEOUT_MS, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });

  return Promise.all([probe("127.0.0.1"), probe("::1")])
    .then((results) => results.some(Boolean));
}

function runTaskkill(pid: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const taskkill = spawn(
      "taskkill.exe",
      ["/PID", String(pid), "/T", "/F"],
      { windowsHide: true, stdio: "ignore" }
    );
    taskkill.once("error", (error) => {
      reject(new Error(`Não foi possível encerrar o processo ${pid}: ${error.message}`));
    });
    taskkill.once("close", (code) => resolve(code ?? 1));
  });
}

async function sendProcessInterrupt(child: ChildProcess): Promise<void> {
  if (closedChildProcesses.has(child)) {
    return;
  }

  if (child.exitCode === null && child.signalCode === null) {
    if (process.platform === "win32") {
      if (child.pid === undefined) {
        throw new Error("O processo não possui um identificador válido.");
      }
      await sendWindowsCtrlC(child.pid);
    } else if (!child.kill("SIGINT")) {
      throw new Error(`Não foi possível interromper o processo ${child.pid ?? ""}.`);
    }
  }

  await waitForProcessClose(child);
}

function sendWindowsCtrlC(pid: number): Promise<void> {
  const script = WINDOWS_CTRL_C_SCRIPT.replace("__PROCESS_ID__", String(pid));
  const encodedScript = Buffer.from(script, "utf16le").toString("base64");
  return new Promise((resolve, reject) => {
    const controlProcess = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodedScript],
      { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] }
    );
    let errorOutput = "";
    controlProcess.stderr?.on("data", (chunk: Buffer) => {
      errorOutput += chunk.toString("utf8");
    });
    controlProcess.once("error", (error) => {
      reject(new Error(`Não foi possível iniciar o envio de Ctrl+C ao processo ${pid}: ${error.message}`));
    });
    controlProcess.once("close", (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      const detail = errorOutput.trim() || `código ${code ?? "desconhecido"}`;
      reject(new Error(`Não foi possível enviar Ctrl+C ao processo ${pid}: ${detail}`));
    });
  });
}

async function terminateProcessTree(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) {
    return;
  }

  if (process.platform === "win32") {
    const exitCode = await runTaskkill(child.pid);
    if (exitCode !== 0 && child.exitCode === null && child.signalCode === null) {
      child.kill();
    }
    await waitForProcessClose(child);
    if (exitCode !== 0) {
      throw new Error(
        `O Windows não conseguiu encerrar toda a árvore do processo ${child.pid} (código ${exitCode}).`
      );
    }
    return;
  }

  if (!child.kill()) {
    throw new Error(`Não foi possível encerrar o processo ${child.pid}.`);
  }
  await waitForProcessClose(child);
}

async function validateConfiguration(
  configuration: AppConfiguration,
  terminalIds: string[]
): Promise<TerminalRunCommand[][]> {
  if (configuration.commands.length === 0) {
    throw new Error("Adicione pelo menos um terminal antes de iniciar.");
  }

  for (const terminal of configuration.commands) {
    const path = terminal.path.trim();
    if (!path) {
      throw new Error("Informe o caminho da pasta de cada projeto.");
    }
    if (!terminal.command.trim()) {
      throw new Error(`Informe o comando do terminal na pasta "${path}".`);
    }
    if (
      terminal.readiness === "port"
      && (!Number.isInteger(Number(terminal.readinessValue))
        || Number(terminal.readinessValue) < 1
        || Number(terminal.readinessValue) > 65535)
    ) {
      throw new Error(`A porta de prontidão configurada para "${path}" é inválida.`);
    }
    if (terminal.readiness === "output" && !terminal.readinessValue.trim()) {
      throw new Error(`Informe o texto de prontidão configurado para "${path}".`);
    }

    let details: Awaited<ReturnType<typeof stat>>;
    try {
      details = await stat(path);
    } catch (error) {
      throw new Error(`Não foi possível acessar a pasta "${path}": ${getErrorMessage(error)}`);
    }
    if (!details.isDirectory()) {
      throw new Error(`O caminho configurado não é uma pasta: "${path}".`);
    }
  }

  return getCommandStages(configuration.commands, terminalIds);
}

function waitForProcessClose(child: ChildProcess): Promise<void> {
  if (closedChildProcesses.has(child)) {
    return Promise.resolve();
  }

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      child.removeListener("close", onClose);
      reject(new Error(`O processo ${child.pid ?? ""} não encerrou no tempo esperado.`));
    }, PROCESS_SHUTDOWN_TIMEOUT_MS);
    const onClose = (): void => {
      clearTimeout(timeout);
      closedChildProcesses.add(child);
      resolve();
    };
    child.once("close", onClose);
  });
}

function waitForReadiness(
  child: ChildProcess,
  terminal: TerminalConfiguration,
  signal: AbortSignal
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let outputBuffer = "";
    let pollTimer: NodeJS.Timeout | undefined;
    let timeout: NodeJS.Timeout | undefined;
    const expectedOutput = terminal.readinessValue.trim();
    const cleanup = (): void => {
      if (timeout) {
        clearTimeout(timeout);
      }
      if (pollTimer) {
        clearTimeout(pollTimer);
      }
      child.removeListener("error", handleError);
      child.removeListener("close", handleClose);
      signal.removeEventListener("abort", handleAbort);
      child.stdout?.removeListener("data", handleOutput);
      child.stderr?.removeListener("data", handleOutput);
    };
    const finish = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve();
    };
    const fail = (error: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(error);
    };
    const handleError = (error: Error): void => {
      fail(
        new Error(
          `Não foi possível iniciar "${terminal.command}" em "${terminal.path}": ${error.message}`
        )
      );
    };
    const handleAbort = (): void => {
      fail(new Error("A inicialização dos terminais foi cancelada."));
    };
    const handleClose = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (terminal.readiness === "exit" && code === 0) {
        finish();
        return;
      }

      const detail = signal ? `sinal ${signal}` : `código ${code ?? "desconhecido"}`;
      const message = terminal.readiness === "exit"
        ? `O comando "${terminal.command}" terminou com ${detail}.`
        : `O comando "${terminal.command}" encerrou com ${detail} antes de atingir a prontidão.`;
      fail(new Error(message));
    };
    const handleOutput = (chunk: Buffer): void => {
      const combinedOutput = outputBuffer + chunk.toString("utf8");
      if (combinedOutput.includes(expectedOutput)) {
        finish();
        return;
      }
      outputBuffer = expectedOutput.length > 1
        ? combinedOutput.slice(-(expectedOutput.length - 1))
        : "";
    };
    const checkPort = (): void => {
      const port = Number(terminal.readinessValue);
      void isPortReady(port).then((ready) => {
        if (settled) {
          return;
        }
        if (ready) {
          finish();
          return;
        }
        pollTimer = setTimeout(checkPort, PORT_POLL_INTERVAL_MS);
      });
    };

    child.once("error", handleError);
    child.once("close", handleClose);
    signal.addEventListener("abort", handleAbort, { once: true });
    if (terminal.readiness === "output") {
      child.stdout?.on("data", handleOutput);
      child.stderr?.on("data", handleOutput);
    }
    timeout = setTimeout(() => {
      const criterion = terminal.readiness === "port"
        ? `a porta ${expectedOutput || terminal.readinessValue}`
        : terminal.readiness === "output"
          ? `o texto "${expectedOutput}"`
          : "o encerramento bem-sucedido";
      fail(new Error(
        `O critério ${criterion} não foi atingido em ${STARTUP_TIMEOUT_MS / 1000} segundos.`
      ));
    }, STARTUP_TIMEOUT_MS);
    if (signal.aborted) {
      handleAbort();
      return;
    }
    if (terminal.readiness === "port") {
      checkPort();
    }
  });
}

function waitForRetry(signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const finish = (error?: Error): void => {
      clearTimeout(timeout);
      signal.removeEventListener("abort", handleAbort);
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    };
    const handleAbort = (): void => {
      finish(new Error("A inicialização dos terminais foi cancelada."));
    };
    const timeout = setTimeout(() => finish(), STARTUP_RETRY_INTERVAL_MS);
    signal.addEventListener("abort", handleAbort, { once: true });
    if (signal.aborted) {
      handleAbort();
    }
  });
}
