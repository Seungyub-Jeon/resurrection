/*
 * Read <home>/config.json without creating it (core loadConfig() writes the
 * defaults when the file is missing; diagnostic commands must not).
 */
import { existsSync } from 'node:fs';
import { ConfigFileError, homePaths, mergeConfig, parseConfigFile, type ConfigProblem, type HostConfig } from './core/config.js';

export function loadConfigReadOnly(home: string): { config: HostConfig; exists: boolean; unreadable: boolean; problem: ConfigProblem | null } {
  const file = homePaths(home).config;
  if (!existsSync(file)) return { config: mergeConfig(null), exists: false, unreadable: false, problem: null };
  try {
    return { config: mergeConfig(parseConfigFile(file)), exists: true, unreadable: false, problem: null };
  } catch (err) {
    const problem = err instanceof ConfigFileError ? err.problem : { line: null, reason: (err as Error).message, fix: '' };
    return { config: mergeConfig(null), exists: true, unreadable: true, problem };
  }
}
