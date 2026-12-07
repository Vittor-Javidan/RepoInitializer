import { app, BrowserWindow, ipcMain, Menu, nativeImage, Tray } from "electron";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  DEFAULT_CONFIGURATION,
  isAppConfiguration,
  normalizeAppConfiguration,
  type AppConfiguration
} from "../shared/configuration";
import { TerminalManager } from "./terminal-manager";

const terminalManager = new TerminalManager();
let mainWindow: BrowserWindow | undefined;
let tray: Tray | undefined;
let isQuitting = false;
let quitCleanupComplete = false;

function createDefaultConfiguration(): AppConfiguration {
  return {
    startupEnabled: DEFAULT_CONFIGURATION.startupEnabled,
    autoStartTerminals: DEFAULT_CONFIGURATION.autoStartTerminals,
    restartAllOnFailure: DEFAULT_CONFIGURATION.restartAllOnFailure,
    commands: DEFAULT_CONFIGURATION.commands.map((command) => ({ ...command }))
  };
}

function createTray(): void {
  const trayImage = nativeImage.createFromPath(getAssetPath("tray.png"));
  if (trayImage.isEmpty()) {
    throw new Error("Não foi possível carregar o ícone da bandeja do RepoInitializer.");
  }

  tray = new Tray(trayImage);
  tray.setToolTip("RepoInitializer");
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: "Abrir RepoInitializer", click: showMainWindow },
    { type: "separator" },
    { label: "Sair", click: () => app.quit() }
  ]));
  tray.on("click", showMainWindow);
  tray.on("double-click", showMainWindow);
}

function createWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 1180,
    height: 860,
    show: false,
    minWidth: 740,
    minHeight: 620,
    backgroundColor: "#f5f7fb",
    title: "RepoInicializer — Inicialização",
    icon: getAssetPath("app.ico"),
    webPreferences: {
      preload: join(__dirname, "../preload/index.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  const rendererUrl = process.env.ELECTRON_RENDERER_URL;
  const loading = rendererUrl
    ? window.loadURL(rendererUrl)
    : window.loadFile(join(__dirname, "../renderer/index.html"));

  void loading.catch((error: unknown) => {
    console.error("Não foi possível abrir a janela do RepoInitializer.", error);
  });

  window.on("close", (event) => {
    if (process.platform === "win32" && !isQuitting) {
      event.preventDefault();
      window.hide();
    }
  });
  window.once("ready-to-show", () => {
    if (process.platform === "win32" && !window.isDestroyed() && !window.isVisible()) {
      window.show();
      window.minimize();
    }
  });
  mainWindow = window;
  return window;
}

function getAssetPath(fileName: string): string {
  return app.isPackaged
    ? join(process.resourcesPath, "assets", fileName)
    : join(app.getAppPath(), "assets", fileName);
}

function getConfigurationPath(): string {
  return join(app.getPath("userData"), "configuration.json");
}

function isFileNotFound(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function isTerminalIds(value: unknown, commandCount: number): value is string[] {
  return Array.isArray(value)
    && value.length === commandCount
    && value.every((terminalId: unknown) => (
      typeof terminalId === "string" && terminalId.trim().length > 0
    ))
    && new Set(value).size === value.length;
}

async function readConfiguration(): Promise<AppConfiguration> {
  try {
    const contents = await readFile(getConfigurationPath(), "utf8");
    const configuration = normalizeAppConfiguration(JSON.parse(contents));
    if (!configuration) {
      throw new TypeError("O arquivo de configuração possui um formato inválido.");
    }
    return configuration;
  } catch (error) {
    if (isFileNotFound(error)) {
      return createDefaultConfiguration();
    }
    throw error;
  }
}

function registerIpcHandlers(): void {
  ipcMain.handle("configuration:load", () => readConfiguration());
  ipcMain.handle(
    "configuration:save",
    async (_event, value: unknown, terminalIds: unknown): Promise<void> => {
      if (!isAppConfiguration(value)) {
        throw new TypeError("A configuração enviada possui um formato inválido.");
      }
      if (!isTerminalIds(terminalIds, value.commands.length)) {
        throw new TypeError("Os identificadores dos cartões de terminal são inválidos.");
      }
      await writeFile(getConfigurationPath(), JSON.stringify(value, null, 2), "utf8");
      terminalManager.setRestartOnFailure(value.restartAllOnFailure);
      terminalManager.configureRepositoryMonitoring(value, terminalIds);
      synchronizeStartupSetting(value.startupEnabled);
    }
  );
  ipcMain.handle("terminals:register-ids", async (_event, terminalIds: unknown): Promise<void> => {
    const configuration = await readConfiguration();
    if (!isTerminalIds(terminalIds, configuration.commands.length)) {
      throw new TypeError("Os identificadores dos cartões de terminal são inválidos.");
    }
    terminalManager.registerTerminalIds(terminalIds);
  });
  ipcMain.handle("terminals:start", (_event, value: unknown, terminalIds: unknown) => {
    if (!isAppConfiguration(value)) {
      throw new TypeError("A configuração enviada possui um formato inválido.");
    }
    if (!isTerminalIds(terminalIds, value.commands.length)) {
      throw new TypeError("Os identificadores dos cartões de terminal são inválidos.");
    }
    return terminalManager.start(value, terminalIds);
  });
  ipcMain.handle("terminals:stop", () => terminalManager.stop());
  ipcMain.handle("terminals:state", () => terminalManager.getState());
  terminalManager.onStateChange((update) => {
    BrowserWindow.getAllWindows().forEach((window) => {
      if (!window.isDestroyed()) {
        window.webContents.send("terminals:state-change", update);
      }
    });
  });
}

function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    mainWindow = createWindow();
  }
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.show();
  mainWindow.focus();
}

function synchronizeStartupSetting(startupEnabled: boolean): void {
  if (!app.isPackaged || process.platform !== "win32") {
    return;
  }

  app.setLoginItemSettings({
    openAtLogin: startupEnabled,
    path: app.getPath("exe")
  });
}

app.whenReady()
  .then(async () => {
    app.setAppUserModelId("com.brastecno.repoinitializer");
    try {
      const configuration = await readConfiguration();
      terminalManager.configureRepositoryMonitoring(configuration);
      synchronizeStartupSetting(configuration.startupEnabled);
    } catch (error) {
      console.error("Não foi possível configurar a inicialização do RepoInitializer com o Windows.", error);
    }
    registerIpcHandlers();
    if (process.platform === "win32") {
      createTray();
    }
    if (process.platform === "win32") {
      createWindow();
    } else {
      showMainWindow();
    }
    app.on("activate", showMainWindow);
  })
  .catch((error: unknown) => {
    console.error("Não foi possível iniciar o RepoInitializer.", error);
    app.quit();
  });

app.on("before-quit", (event) => {
  if (quitCleanupComplete) {
    return;
  }
  event.preventDefault();
  if (isQuitting) {
    return;
  }
  isQuitting = true;
  void terminalManager.stopForAppExit()
    .catch((error: unknown) => {
      console.error("Não foi possível encerrar os terminais antes de sair.", error);
    })
    .finally(() => {
      quitCleanupComplete = true;
      app.quit();
    });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
