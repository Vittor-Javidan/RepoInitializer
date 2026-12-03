import { contextBridge, ipcRenderer } from "electron";
import type { RepoInitializerApi } from "../shared/configuration";

const repoInitializerApi: RepoInitializerApi = {
  loadConfiguration: async () => ipcRenderer.invoke("configuration:load"),
  saveConfiguration: async (configuration) => {
    await ipcRenderer.invoke("configuration:save", configuration);
  }
};

contextBridge.exposeInMainWorld("repoInitializer", repoInitializerApi);
