import { spawn, type ChildProcess } from "node:child_process";
import { stat } from "node:fs/promises";
import { createConnection } from "node:net";
import type {
  AppConfiguration,
  TerminalConfiguration,
  TerminalRunState,
  TerminalStateUpdate
} from "../shared/configuration";

const PORT_POLL_INTERVAL_MS = 500;
const PORT_PROBE_TIMEOUT_MS = 1_000;
const PROCESS_SHUTDOWN_TIMEOUT_MS = 5_000;
const STARTUP_TIMEOUT_MS = 120_000;

export class TerminalManager {
  private readonly activeProcesses = new Map<ChildProcess, TerminalConfiguration>();
  private readonly listeners = new Set<(update: TerminalStateUpdate) => void>();
  private isStarting = false;
  private startupAbortController: AbortController | undefined;
  private startupPromise: Promise<void> | undefined;
  private state: TerminalRunState = "idle";

  getState(): TerminalRunState {
    return this.state;
  }

  private handleProcessClose(
    child: ChildProcess,
    terminal: TerminalConfiguration,
    code: number | null,
    signal: NodeJS.Signals | null
  ): void {
    this.activeProcesses.delete(child);
    if (this.isStarting || this.state === "stopping") {
      return;
    }

    const detail = signal ? `sinal ${signal}` : `código ${code ?? "desconhecido"}`;
    const isError = code !== 0 || signal !== null;
    this.notify({
      state: this.activeProcesses.size > 0 ? "running" : "idle",
      message: `O comando "${terminal.command}" encerrou (${detail}).`,
      isError
    });
  }

  private notify(update: TerminalStateUpdate): void {
    this.state = update.state;
    this.listeners.forEach((listener) => listener(update));
  }

  onStateChange(listener: (update: TerminalStateUpdate) => void): () => void {
    this.listeners.add(listener);
    listener({ state: this.state });
    return () => {
      this.listeners.delete(listener);
    };
  }

  private async runStart(
    configuration: AppConfiguration,
    controller: AbortController
  ): Promise<void> {
    try {
      const stages = await validateConfiguration(configuration);
      for (const stage of stages) {
        if (controller.signal.aborted) {
          throw new Error("A inicialização dos terminais foi cancelada.");
        }
        await Promise.all(
          stage.map((terminal) => this.startCommand(terminal, controller.signal))
        );
      }
      this.isStarting = false;
      this.notify({ state: this.activeProcesses.size > 0 ? "running" : "idle" });
    } catch (error) {
      const cleanupErrors = await this.stopActiveProcesses();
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

  start(configuration: AppConfiguration): Promise<void> {
    if (process.platform !== "win32") {
      throw new Error("A execução dos terminais está disponível apenas no Windows.");
    }
    if (this.state !== "idle" || this.activeProcesses.size > 0) {
      throw new Error("Já existe uma sequência de terminais em execução.");
    }

    const controller = new AbortController();
    this.startupAbortController = controller;
    this.isStarting = true;
    this.notify({ state: "starting" });
    this.startupPromise = this.runStart(configuration, controller);
    return this.startupPromise;
  }

  private startCommand(
    terminal: TerminalConfiguration,
    signal: AbortSignal
  ): Promise<void> {
    const command = terminal.command.trim();
    const workingDirectory = terminal.path.trim();
    let child: ChildProcess;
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
      throw new Error(
        `Não foi possível iniciar "${command}" em "${workingDirectory}": ${getErrorMessage(error)}`
      );
    }

    this.activeProcesses.set(child, terminal);
    child.on("error", (error) => {
      if (!this.isStarting && this.state !== "stopping") {
        this.notify({
          state: this.activeProcesses.size > 0 ? "running" : "idle",
          message: `Falha no comando "${terminal.command}": ${error.message}`,
          isError: true
        });
      }
    });
    child.once("close", (code, signal) => {
      this.handleProcessClose(child, terminal, code, signal);
    });

    return waitForReadiness(child, terminal, signal);
  }

  async stop(): Promise<void> {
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

  private async stopActiveProcesses(): Promise<string[]> {
    const results = await Promise.allSettled(
      Array.from(this.activeProcesses.keys(), terminateProcessTree)
    );
    return results.flatMap((result) => (
      result.status === "rejected" ? [getErrorMessage(result.reason)] : []
    ));
  }
}

function getCommandStages(commands: TerminalConfiguration[]): TerminalConfiguration[][] {
  const stages = new Map<number, TerminalConfiguration[]>();
  commands.forEach((command) => {
    const group = stages.get(command.order) ?? [];
    group.push(command);
    stages.set(command.order, group);
  });
  return Array.from(stages.entries())
    .sort(([left], [right]) => left - right)
    .map(([, stage]) => stage);
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
  configuration: AppConfiguration
): Promise<TerminalConfiguration[][]> {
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

  return getCommandStages(configuration.commands);
}

function waitForProcessClose(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      child.removeListener("close", onClose);
      reject(new Error(`O processo ${child.pid ?? ""} não encerrou no tempo esperado.`));
    }, PROCESS_SHUTDOWN_TIMEOUT_MS);
    const onClose = (): void => {
      clearTimeout(timeout);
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
