import type { RepoInitializerApi } from "../shared/configuration";

declare global {
  interface Window {
    repoInitializer: RepoInitializerApi;
  }
}

export {};
