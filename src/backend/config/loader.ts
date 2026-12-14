import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { ZodError } from 'zod';
import { RawConfigSchema, resolveConfigPaths, type SkyeyeConfig } from './schema';

export class ConfigValidationError extends Error {
  readonly issues: Array<{ path: string; message: string }>;

  constructor(message: string, issues: Array<{ path: string; message: string }>) {
    super(message);
    this.name = 'ConfigValidationError';
    this.issues = issues;
  }
}

export function parseConfigObject(raw: unknown, baseDir: string = process.cwd()): SkyeyeConfig {
  const parsed = RawConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = formatZodError(parsed.error);
    const details = issues.map((i) => `  - ${i.path || '<root>'}: ${i.message}`).join('\n');
    throw new ConfigValidationError(`Invalid Skyeye configuration:\n${details}`, issues);
  }
  return resolveConfigPaths(parsed.data, baseDir);
}

export function parseConfigYaml(yamlText: string, baseDir: string = process.cwd()): SkyeyeConfig {
  let raw: unknown;
  try {
    raw = YAML.parse(yamlText);
  } catch (err) {
    throw new ConfigValidationError(
      `Failed to parse config YAML: ${err instanceof Error ? err.message : String(err)}`,
      [{ path: '<yaml>', message: err instanceof Error ? err.message : String(err) }]
    );
  }
  if (raw === null || raw === undefined || typeof raw !== 'object') {
    throw new ConfigValidationError('Config YAML must be a mapping/object', [
      { path: '<root>', message: 'Expected YAML object' },
    ]);
  }
  return parseConfigObject(raw, baseDir);
}

export function loadConfigFile(configPath: string): SkyeyeConfig {
  const absPath = path.resolve(configPath);
  if (!fs.existsSync(absPath)) {
    throw new Error(`Configuration file not found: ${absPath}`);
  }
  const contents = fs.readFileSync(absPath, 'utf8');
  return parseConfigYaml(contents, path.dirname(absPath));
}

function formatZodError(err: ZodError): Array<{ path: string; message: string }> {
  return err.issues.map((issue) => ({
    path: issue.path.join('.'),
    message: issue.message,
  }));
}
