import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { getRepoRoot } from '../config/env.js';

export interface AutostartStatus {
  installed: boolean;
  method: string;
  name: string;
  artifactPath?: string;
  platform: string;
}

interface ServiceLibModule {
  getOsServiceStatus: (repoRoot: string, platform?: string) => AutostartStatus;
  installOsService: (
    repoRoot: string,
    platform?: string,
    nodePath?: string,
    opts?: { loadImmediately?: boolean }
  ) => { ok: boolean; error?: string };
  uninstallOsService: (
    repoRoot: string,
    platform?: string,
    opts?: { stopNow?: boolean }
  ) => { ok: boolean; removed?: boolean };
}

async function loadServiceLib(repoRoot: string): Promise<ServiceLibModule> {
  const libPath = path.join(repoRoot, 'scripts', 'service-lib.mjs');
  const modUrl = pathToFileURL(libPath).href;
  return (await import(modUrl)) as ServiceLibModule;
}

export async function getAutostartStatusForRepo(
  repoRoot = getRepoRoot()
): Promise<AutostartStatus> {
  const lib = await loadServiceLib(repoRoot);
  return lib.getOsServiceStatus(repoRoot, process.platform);
}

export async function setAutostartEnabledForRepo(
  enabled: boolean,
  repoRoot = getRepoRoot()
): Promise<AutostartStatus> {
  const lib = await loadServiceLib(repoRoot);
  if (enabled) {
    // Do not kill/reload the already-running server mid-request; just install the login service artifact
    const res = lib.installOsService(repoRoot, process.platform, process.execPath, {
      loadImmediately: false,
    });
    if (!res.ok) {
      throw new Error(res.error || 'Failed to enable auto-start');
    }
  } else {
    // Remove the login service artifact without killing the currently serving process
    lib.uninstallOsService(repoRoot, process.platform, { stopNow: false });
  }
  return lib.getOsServiceStatus(repoRoot, process.platform);
}
