import { app, BrowserWindow, ipcMain } from "electron";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  DEFAULT_CONFIGURATION,
  isAppConfiguration,
  type AppConfiguration
} from "../shared/configuration";

function createDefaultConfiguration(): AppConfiguration {
  return {
    startupEnabled: DEFAULT_CONFIGURATION.startupEnabled,
    commands: DEFAULT_CONFIGURATION.commands.map((command) => ({ ...command }))
  };
}

function createWindow(): BrowserWindow {
  const mainWindow = new BrowserWindow({
    width: 1180,
    height: 860,
    minWidth: 740,
    minHeight: 620,
    backgroundColor: "#f5f7fb",
    title: "RepoInicializer — Inicialização",
    webPreferences: {
      preload: join(__dirname, "../preload/index.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  const rendererUrl = process.env.ELECTRON_RENDERER_URL;
  const loading = rendererUrl
    ? mainWindow.loadURL(rendererUrl)
    : mainWindow.loadFile(join(__dirname, "../renderer/index.html"));

  void loading.catch((error: unknown) => {
    console.error("Não foi possível abrir a janela do RepoInitializer.", error);
  });

  return mainWindow;
}

function getConfigurationPath(): string {
  return join(app.getPath("userData"), "configuration.json");
}

function isFileNotFound(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

async function readConfiguration(): Promise<AppConfiguration> {
  try {
    const contents = await readFile(getConfigurationPath(), "utf8");
    const configuration: unknown = JSON.parse(contents);
    if (!isAppConfiguration(configuration)) {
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
  ipcMain.handle("configuration:save", async (_event, value: unknown): Promise<void> => {
    if (!isAppConfiguration(value)) {
      throw new TypeError("A configuração enviada possui um formato inválido.");
    }
    await writeFile(getConfigurationPath(), JSON.stringify(value, null, 2), "utf8");
  });
}

app.whenReady()
  .then(() => {
    registerIpcHandlers();
    createWindow();
    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow();
      }
    });
  })
  .catch((error: unknown) => {
    console.error("Não foi possível iniciar o RepoInitializer.", error);
    app.quit();
  });

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
