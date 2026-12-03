import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import type {
  RepoInitializerApi,
  TerminalRunState,
  TerminalStateUpdate
} from "../shared/configuration";

const repoInitializerApi: RepoInitializerApi = {
  loadConfiguration: async () => ipcRenderer.invoke("configuration:load"),
  saveConfiguration: async (configuration, terminalIds) => {
    await ipcRenderer.invoke("configuration:save", configuration, terminalIds);
  },
  registerTerminalIds: async (terminalIds) => {
    await ipcRenderer.invoke("terminals:register-ids", terminalIds);
  },
  startTerminals: async (configuration, terminalIds) => {
    await ipcRenderer.invoke("terminals:start", configuration, terminalIds);
  },
  stopTerminals: async () => {
    await ipcRenderer.invoke("terminals:stop");
  },
  getTerminalState: async (): Promise<TerminalRunState> => (
    ipcRenderer.invoke("terminals:state")
  ),
  onTerminalStateChange: (listener) => {
    const handleStateChange = (
      _event: IpcRendererEvent,
      update: TerminalStateUpdate
    ): void => listener(update);
    ipcRenderer.on("terminals:state-change", handleStateChange);
    return () => {
      ipcRenderer.removeListener("terminals:state-change", handleStateChange);
    };
  }
};

contextBridge.exposeInMainWorld("repoInitializer", repoInitializerApi);
