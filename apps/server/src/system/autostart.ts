import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { getRepoRoot } from '../config/env.js';

export interface AutostartStatus {
  available: boolean;
  installed: boolean;
  method: string;
  name: string;
  artifactPath?: string;
  platform: string;
}

interface ServiceLibModule {
  getOsServiceStatus: (repoRoot: string, platform?: string) => Omit<AutostartStatus, 'available'>;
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

function isRunningInDocker(): boolean {
  if (process.env.OURANAMAIL_DOCKER === '1') return true;
  try {
    return fs.existsSync('/.dockerenv');
  } catch {
    return false;
  }
}

function unavailableStatus(): AutostartStatus {
  return {
    available: false,
    installed: false,
    method: 'unavailable',
    name: '',
    platform: process.platform,
  };
}

async function loadServiceLib(repoRoot: string): Promise<ServiceLibModule | null> {
  if (isRunningInDocker()) return null;
  const libPath = path.join(repoRoot, 'scripts', 'service-lib.mjs');
  if (!fs.existsSync(libPath)) return null;
  const modUrl = pathToFileURL(libPath).href;
  return (await import(modUrl)) as ServiceLibModule;
}

export async function getAutostartStatusForRepo(
  repoRoot = getRepoRoot()
): Promise<AutostartStatus> {
  const lib = await loadServiceLib(repoRoot);
  if (!lib) return unavailableStatus();
  return {
    available: true,
    ...lib.getOsServiceStatus(repoRoot, process.platform),
  };
}

export async function setAutostartEnabledForRepo(
  enabled: boolean,
  repoRoot = getRepoRoot()
): Promise<AutostartStatus> {
  const lib = await loadServiceLib(repoRoot);
  if (!lib) return unavailableStatus();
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
  return {
    available: true,
    ...lib.getOsServiceStatus(repoRoot, process.platform),
  };
}
