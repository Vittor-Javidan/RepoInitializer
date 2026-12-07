import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { mock, test } from "node:test";
import type { AppConfiguration, TerminalStateUpdate } from "../shared/configuration";

interface FakeChild extends EventEmitter {
  stdout: PassThrough;
  stderr: PassThrough;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  pid: number;
  receivedSignals: (NodeJS.Signals | undefined)[];
  kill: (signal?: NodeJS.Signals) => boolean;
}

interface RepositoryScenario {
  localHead: string;
  remoteHead: string;
  operations: string[];
  keepTerminalAlive?: boolean;
  terminalChild?: FakeChild;
  ctrlCScript?: string;
  taskkillArgs?: string[];
  onLocalHeadRead?: () => void;
}

interface TerminalStateSource {
  onStateChange: (listener: (update: TerminalStateUpdate) => void) => () => void;
}

const EMPTY_CONFIGURATION: AppConfiguration = {
  startupEnabled: false,
  autoStartTerminals: false,
  restartAllOnFailure: false,
  commands: []
};
const LOCAL_HEAD = "a".repeat(40);
const REMOTE_HEAD = "b".repeat(40);
const WINDOWS_CTRL_C_EXIT_CODE = 0xC000013A;
let activeScenario: RepositoryScenario | undefined;
let nextPid = 1000;

function createFakeChildProcess(
  output: string,
  exitCode = 0,
  onClosed?: () => void,
  keepAlive = false,
  beforeClose?: () => void
): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  child.pid = nextPid;
  child.receivedSignals = [];
  nextPid += 1;
  child.kill = (signal) => {
    if (child.exitCode !== null) {
      return false;
    }
    child.receivedSignals.push(signal);
    const processExitCode = signal === "SIGINT" ? WINDOWS_CTRL_C_EXIT_CODE : 0;
    child.exitCode = processExitCode;
    child.stdout.end();
    child.stderr.end();
    setImmediate(() => child.emit("close", processExitCode, null));
    return true;
  };

  setImmediate(() => {
    if (output) {
      child.stdout.write(output);
    }
    if (keepAlive) {
      return;
    }
    beforeClose?.();
    child.stdout.end();
    child.stderr.end();
    child.exitCode = exitCode;
    child.emit("close", exitCode, null);
    if (onClosed) {
      setImmediate(onClosed);
    }
  });
  return child;
}

function createRepositoryConfiguration(workingDirectory: string): AppConfiguration {
  return {
    startupEnabled: false,
    autoStartTerminals: false,
    restartAllOnFailure: false,
    commands: [{
      path: workingDirectory,
      command: "exit 0",
      repositoryUrl: "mock://remote",
      order: 1,
      readiness: "exit",
      readinessValue: "0"
    }]
  };
}

async function createWorkingDirectory(): Promise<string> {
  const workingDirectory = await mkdtemp(join(tmpdir(), "repoinitializer-unit-"));
  await writeFile(
    join(workingDirectory, "package.json"),
    JSON.stringify({ name: "repoinitializer-test", version: "1.0.0" })
  );
  return workingDirectory;
}

function mockSpawn(executable: string, args: string[]): FakeChild {
  const scenario = activeScenario;
  assert.ok(scenario, "O cenário do teste precisa estar configurado.");

  let output = "";
  let keepAlive = false;
  if (executable === "powershell.exe") {
    scenario.operations.push("ctrl+c");
    const encodedCommandIndex = args.indexOf("-EncodedCommand");
    const encodedCommand = args[encodedCommandIndex + 1];
    assert.ok(encodedCommand, "O comando para enviar Ctrl+C precisa estar codificado.");
    scenario.ctrlCScript = Buffer.from(encodedCommand, "base64").toString("utf16le");
    return createFakeChildProcess("", 0, undefined, false, () => {
      scenario.terminalChild?.kill("SIGINT");
    });
  }
  if (executable === "taskkill.exe") {
    scenario.operations.push("taskkill");
    scenario.taskkillArgs = args;
    return createFakeChildProcess("", 0, () => {
      scenario.terminalChild?.kill();
    });
  }
  if (executable === "git") {
    switch (args[0]) {
      case "ls-remote":
        scenario.operations.push("ls-remote");
        output = `ref: refs/heads/main HEAD\n${scenario.remoteHead}\tHEAD\n`;
        break;
      case "rev-parse":
        scenario.operations.push("rev-parse");
        output = `${scenario.localHead}\n`;
        return createFakeChildProcess(output, 0, scenario.onLocalHeadRead);
      case "fetch":
        scenario.operations.push("fetch");
        break;
      case "pull":
        scenario.operations.push("pull");
        scenario.localHead = scenario.remoteHead;
        break;
      default:
        assert.fail(`Comando Git inesperado: ${args[0] ?? "vazio"}`);
    }
  } else if (executable === "npm" || args[3] === "npm install") {
    scenario.operations.push("npm install");
  } else {
    scenario.operations.push("terminal");
    keepAlive = scenario.keepTerminalAlive ?? false;
    output = keepAlive ? "server ready" : output;
  }
  const child = createFakeChildProcess(output, 0, undefined, keepAlive);
  if (keepAlive) {
    scenario.terminalChild = child;
  }
  return child;
}

function waitForRepositoryUpdate(manager: TerminalStateSource): Promise<TerminalStateUpdate> {
  return new Promise((resolve, reject) => {
    let unsubscribe = (): void => undefined;
    const timeout = setTimeout(() => {
      unsubscribe();
      reject(new Error("A atualização do repositório não terminou."));
    }, 5_000);
    unsubscribe = manager.onStateChange((update) => {
      if (update.message === "Atualização dos repositórios Git concluída.") {
        clearTimeout(timeout);
        unsubscribe();
        resolve(update);
      } else if (update.isError) {
        clearTimeout(timeout);
        unsubscribe();
        reject(new Error(update.message ?? "A atualização do repositório falhou."));
      }
    });
  });
}

mock.module("node:child_process", { exports: { spawn: mockSpawn } });

type TerminalManagerModule = typeof import("./terminal-manager.js");
const { TerminalManager } = await import(
  new URL("./terminal-manager.ts", import.meta.url).href
) as TerminalManagerModule;

test("Atualiza o repositório ao abrir quando há mudanças remotas", async () => {
  const workingDirectory = await createWorkingDirectory();
  const manager = new TerminalManager();
  activeScenario = {
    localHead: LOCAL_HEAD,
    remoteHead: REMOTE_HEAD,
    operations: []
  };
  const updateCompleted = waitForRepositoryUpdate(manager);

  try {
    manager.configureRepositoryMonitoring(
      createRepositoryConfiguration(workingDirectory),
      ["initial-update"]
    );
    await updateCompleted;

    assert.deepEqual(
      activeScenario.operations.filter((operation) => (
        operation === "fetch" || operation === "pull" || operation === "npm install"
      )),
      ["fetch", "pull", "npm install"]
    );
    assert.equal(activeScenario.localHead, activeScenario.remoteHead);
  } finally {
    manager.configureRepositoryMonitoring(EMPTY_CONFIGURATION);
    activeScenario = undefined;
    await rm(workingDirectory, { recursive: true, force: true });
  }
});

test("Pula a atualização quando o repositório já está atualizado", async () => {
  const workingDirectory = await createWorkingDirectory();
  const manager = new TerminalManager();
  let resolveLocalHeadRead = (): void => undefined;
  const localHeadRead = new Promise<void>((resolve) => {
    resolveLocalHeadRead = resolve;
  });
  activeScenario = {
    localHead: REMOTE_HEAD,
    remoteHead: REMOTE_HEAD,
    operations: [],
    onLocalHeadRead: resolveLocalHeadRead
  };

  try {
    manager.configureRepositoryMonitoring(
      createRepositoryConfiguration(workingDirectory),
      ["already-current"]
    );
    await localHeadRead;
    await new Promise<void>((resolve) => setImmediate(resolve));

    assert.deepEqual(activeScenario.operations, ["ls-remote", "rev-parse"]);
    assert.equal(manager.getState(), "idle");
  } finally {
    manager.configureRepositoryMonitoring(EMPTY_CONFIGURATION);
    activeScenario = undefined;
    await rm(workingDirectory, { recursive: true, force: true });
  }
});

test("Espera a atualização antes de iniciar os terminais", async (context) => {
  if (process.platform !== "win32") {
    context.skip("O início dos terminais é compatível apenas com Windows.");
  }

  const workingDirectory = await createWorkingDirectory();
  const manager = new TerminalManager();
  activeScenario = {
    localHead: LOCAL_HEAD,
    remoteHead: REMOTE_HEAD,
    operations: []
  };

  try {
    await manager.start(
      createRepositoryConfiguration(workingDirectory),
      ["start-after-update"]
    );

    const fetchIndex = activeScenario.operations.indexOf("fetch");
    const pullIndex = activeScenario.operations.indexOf("pull");
    const installIndex = activeScenario.operations.indexOf("npm install");
    const terminalIndex = activeScenario.operations.indexOf("terminal");
    assert.ok(fetchIndex >= 0);
    assert.ok(fetchIndex < pullIndex);
    assert.ok(pullIndex < installIndex);
    assert.ok(installIndex < terminalIndex);
    assert.equal(activeScenario.localHead, activeScenario.remoteHead);
  } finally {
    manager.configureRepositoryMonitoring(EMPTY_CONFIGURATION);
    activeScenario = undefined;
    await rm(workingDirectory, { recursive: true, force: true });
  }
});

test("Encerra o servidor com Ctrl+C sem acusar falha", async (context) => {
  if (process.platform !== "win32") {
    context.skip("O início dos terminais é compatível apenas com Windows.");
  }

  const workingDirectory = await createWorkingDirectory();
  const manager = new TerminalManager();
  const updates: TerminalStateUpdate[] = [];
  const unsubscribe = manager.onStateChange((update) => updates.push(update));
  const scenario: RepositoryScenario = {
    localHead: LOCAL_HEAD,
    remoteHead: REMOTE_HEAD,
    operations: [],
    keepTerminalAlive: true
  };
  activeScenario = scenario;

  try {
    await manager.start({
      ...EMPTY_CONFIGURATION,
      commands: [{
        path: workingDirectory,
        command: "node server.js",
        repositoryUrl: "",
        order: 1,
        readiness: "output",
        readinessValue: "server ready"
      }]
    }, ["server"]);

    const terminalChild = scenario.terminalChild;
    assert.ok(terminalChild);
    await manager.stop();
    await new Promise<void>((resolve) => setImmediate(resolve));

    assert.equal(manager.getState(), "idle");
    assert.deepEqual(scenario.operations, ["terminal", "ctrl+c"]);
    assert.deepEqual(terminalChild.receivedSignals, ["SIGINT"]);
    assert.ok(scenario.ctrlCScript?.includes("GenerateConsoleCtrlEvent(0, 0)"));
    const terminalOutput = updates.map((update) => update.output ?? "").join("");
    assert.match(terminalOutput, /Terminal encerrado com sucesso\./);
    assert.doesNotMatch(terminalOutput, /Erro no encerramento do terminal/);
  } finally {
    unsubscribe();
    activeScenario = undefined;
    scenario.terminalChild?.kill();
    await rm(workingDirectory, { recursive: true, force: true });
  }
});

test("Encerra os processos filhos antes de sair", async (context) => {
  if (process.platform !== "win32") {
    context.skip("O encerramento da árvore de processos é compatível apenas com Windows.");
  }

  const workingDirectory = await createWorkingDirectory();
  const manager = new TerminalManager();
  const scenario: RepositoryScenario = {
    localHead: LOCAL_HEAD,
    remoteHead: REMOTE_HEAD,
    operations: [],
    keepTerminalAlive: true
  };
  activeScenario = scenario;

  try {
    await manager.start({
      ...EMPTY_CONFIGURATION,
      commands: [{
        path: workingDirectory,
        command: "node server.js",
        repositoryUrl: "",
        order: 1,
        readiness: "output",
        readinessValue: "server ready"
      }]
    }, ["shutdown"]);

    const terminalChild = scenario.terminalChild;
    assert.ok(terminalChild);
    await manager.stopForAppExit();

    assert.equal(manager.getState(), "idle");
    assert.deepEqual(scenario.operations, ["terminal", "taskkill"]);
    assert.deepEqual(
      scenario.taskkillArgs,
      ["/PID", String(terminalChild.pid), "/T", "/F"]
    );
    assert.equal(terminalChild.exitCode, 0);
  } finally {
    activeScenario = undefined;
    scenario.terminalChild?.kill();
    await rm(workingDirectory, { recursive: true, force: true });
  }
});
