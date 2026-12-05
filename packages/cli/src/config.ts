// SPDX-License-Identifier: MIT
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export function configDir(): string {
  return process.env.CRONLATCH_CONFIG_DIR ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "cronlatch");
}

export interface CliConfig { url?: string; token?: string }
export interface InstanceState {
  name: string;
  url: string | null;
  adminToken: string;
  encryptionKey: string;
  createdAt: string;
  lastDeployAt: string | null;
  version: string | null;
  /** Extra plain-text variables from `deploy --var`, declared again on every deploy. */
  vars?: Record<string, string>;
  /** Names (never values) of extra secrets from `deploy --secret`. */
  secretNames?: string[];
}

export function readJson<T>(path: string): T | null {
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

/** Write a file only the current user can read (0600, directory 0700). */
export function writePrivate(path: string, data: string) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, data, { mode: 0o600 });
  try { chmodSync(path, 0o600); } catch { /* Windows */ }
}

export const configPath = () => join(configDir(), "config.json");
export const instancePath = (name: string) => join(configDir(), "instances", `${name}.json`);

export function loadConfig(): CliConfig { return readJson<CliConfig>(configPath()) ?? {}; }
export function saveConfig(c: CliConfig) { writePrivate(configPath(), JSON.stringify(c, null, 2) + "\n"); }
export function loadInstance(name: string): InstanceState | null { return readJson<InstanceState>(instancePath(name)); }
export function saveInstance(s: InstanceState) { writePrivate(instancePath(s.name), JSON.stringify(s, null, 2) + "\n"); }

/** Flags beat environment variables, which beat the saved config. */
export function resolveTarget(flags: { url?: string; token?: string }): { url: string | undefined; token: string | undefined } {
  const saved = loadConfig();
  return {
    url: flags.url ?? process.env.CRONLATCH_URL ?? saved.url,
    token: flags.token ?? process.env.CRONLATCH_TOKEN ?? saved.token,
  };
}
