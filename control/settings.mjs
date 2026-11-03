import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';

const fields = {
  defaultModel: ['model', 'KILO2API_DEFAULT_MODEL'],
  allowedModels: ['allowedModels', 'KILO2API_ALLOWED_MODELS'],
  maxConcurrent: ['maxConcurrent', 'KILO2API_MAX_CONCURRENT', 1, 256],
  timeoutMs: ['timeoutMs', 'KILO2API_TIMEOUT_MS', 1000, 1800000],
  autoCompactionThreshold: ['thresholdTokens', 'KILO2API_COMPACTION_THRESHOLD_TOKENS', 0, 2000000],
  retainMessages: ['retainMessages', 'KILO2API_COMPACTION_RETAIN_MESSAGES', 1, 1000],
  maxRunningRuntimes: ['maxRunningRuntimes', 'KILO2API_MAX_RUNNING_RUNTIMES', 1, 64],
  accountImportLimit: ['accountImportLimit', 'KILO2API_IMPORT_MAX_ACCOUNTS', 1, 500],
};

function publicError(status) {
  return Object.assign(new Error(status === 400 ? 'Invalid settings' : 'Settings unavailable'), {
    status, code: status === 400 ? 'INVALID_SETTINGS' : 'SETTINGS_UNAVAILABLE',
  });
}

function normalizeModel(value) {
  if (typeof value !== 'string') throw publicError(400);
  const model = value.replace(/^openai\//, '');
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(model)) throw publicError(400);
  return model;
}

async function atomicWrite(envFile, content) {
  const temporary = join(dirname(envFile), `.settings-${randomUUID()}.tmp`);
  let handle;
  let created = false;
  try {
    handle = await fs.open(temporary, 'wx', 0o600);
    created = true;
    await handle.writeFile(content);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await fs.rename(temporary, envFile);
  } finally {
    if (handle) await handle.close().catch(() => {});
    if (created) await fs.unlink(temporary).catch(() => {});
  }
}

function renderEnv(original, assignments) {
  // Latin-1 is a reversible byte mapping, so unrelated bytes need not be valid UTF-8.
  const source = original.toString('latin1');
  const newline = source.includes('\r\n') ? '\r\n' : '\n';
  const seen = new Set();
  let multilineQuote = '';
  let rendered = source.split(/(?<=\n)/).map((line) => {
    const continuation = Boolean(multilineQuote);
    const match = /^([ \t]*(?:export[ \t]+)?)([A-Za-z_][A-Za-z0-9_]*)([ \t]*=[ \t]*)([^\r\n]*)(\r?\n)?$/.exec(line);
    if (!continuation && !match) return line;
    const value = continuation ? line : match[4];
    let quote = multilineQuote;
    let comment = value.length;
    for (let i = 0; i < value.length; i++) {
      const char = value[i];
      if (char === '\\' && quote === '"') { i++; continue; }
      if (quote) {
        if (char === quote) quote = '';
      } else if (!continuation && i === 0 && (char === '"' || char === "'" || char === '`')) {
        quote = char;
      } else if (char === '#') {
        comment = i;
        break;
      }
    }
    multilineQuote = quote;
    if (continuation || !assignments.has(match[2])) return line;
    // Refuse ambiguous multiline target assignments rather than alter other lines.
    if (quote) throw publicError(503);
    const [, prefix, key, equals, , ending = ''] = match;
    seen.add(key);
    const whitespace = /[ \t]*$/.exec(value.slice(0, comment))[0];
    return `${prefix}${key}${equals}${assignments.get(key)}${whitespace}${value.slice(comment)}${ending}`;
  }).join('');
  if (multilineQuote) throw publicError(503);
  for (const [key, value] of assignments) {
    if (seen.has(key)) continue;
    if (rendered && !rendered.endsWith('\n')) rendered += newline;
    rendered += `${key}=${value}${newline}`;
  }
  return Buffer.from(rendered, 'latin1');
}

export function createSettingsManager({ config, envFile, onApply = () => {} }) {
  let queue = Promise.resolve();
  function read() {
    return {
      defaultModel: config.model,
      allowedModels: config.allowedModels == null ? null : [...config.allowedModels],
      maxConcurrent: config.maxConcurrent,
      timeoutMs: config.timeoutMs,
      autoCompactionThreshold: config.thresholdTokens,
      retainMessages: config.retainMessages,
      maxRunningRuntimes: config.maxRunningRuntimes === undefined ? 8 : config.maxRunningRuntimes,
      accountImportLimit: config.accountImportLimit === undefined ? 500 : config.accountImportLimit,
    };
  }

  async function update(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body) || !Object.keys(body).length) {
      throw publicError(400);
    }
    const patch = {};
    const assignments = new Map();
    for (const [name, input] of Object.entries(body)) {
      if (!Object.hasOwn(fields, name)) throw publicError(400);
      const [key, , min, max] = fields[name];
      let value = input;
      if (name === 'defaultModel') {
        value = normalizeModel(value);
      } else if (name === 'allowedModels') {
        if (!Array.isArray(value) || value.length > 500) throw publicError(400);
        value = [...new Set(Array.from(value, normalizeModel))];
      } else if (!Number.isSafeInteger(value) || value < min || value > max) {
        throw publicError(400);
      }
      if (name === 'autoCompactionThreshold' && value !== 0 &&
          (typeof config.compactionKey !== 'string' || config.compactionKey.length < 32)) {
        throw publicError(400);
      }
      patch[key] = value;
      assignments.set(fields[name][1], name === 'allowedModels' ? JSON.stringify(value) : value);
    }
    const updated = Object.keys(body);
    const operation = queue.then(async () => {
      const allowedModels = patch.allowedModels ?? config.allowedModels;
      const defaultModel = patch.model ?? config.model;
      if (allowedModels?.length && !allowedModels.includes(defaultModel)) {
        if (!Object.hasOwn(patch, 'allowedModels') || Object.hasOwn(patch, 'model')) {
          throw publicError(400);
        }
        patch.model = allowedModels[0];
        assignments.set(fields.defaultModel[1], patch.model);
        updated.push('defaultModel');
      }
      try {
        const original = await fs.readFile(envFile);
        const prepared = renderEnv(original, assignments);
        await atomicWrite(envFile, prepared);
        try {
          await onApply({ ...patch });
        } catch {
          await atomicWrite(envFile, original);
          throw publicError(503);
        }
        Object.assign(config, patch);
        return { settings: read(), updated };
      } catch {
        throw publicError(503);
      }
    });
    queue = operation.catch(() => {});
    return operation;
  }

  return { read, update };
}
