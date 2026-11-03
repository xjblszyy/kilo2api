import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as settingsModule from './settings.mjs';

const configFixture = () => ({
  model: 'model-v1', maxConcurrent: 4, timeoutMs: 30000,
  thresholdTokens: 0, retainMessages: 8,
  compactionKey: 'k'.repeat(32), providerSecret: 'private-fixture',
});

async function fixture(t, content = '# fixture\n') {
  const dir = await fs.mkdtemp(join(tmpdir(), 'settings-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const envFile = join(dir, '.env');
  await fs.writeFile(envFile, content, { mode: 0o644 });
  return { dir, envFile, config: configFixture() };
}

test('exports createSettingsManager and projects only public effective settings', () => {
  assert.equal(typeof settingsModule.createSettingsManager, 'function');
  const config = configFixture();
  const manager = settingsModule.createSettingsManager({ config });
  assert.deepEqual(manager.read(), {
    defaultModel: 'model-v1', maxConcurrent: 4, timeoutMs: 30000,
    autoCompactionThreshold: 0, retainMessages: 8,
    maxRunningRuntimes: 8, accountImportLimit: 500, allowedModels: null,
  });
  config.maxRunningRuntimes = 12;
  config.accountImportLimit = 20;
  assert.equal(manager.read().maxRunningRuntimes, 12);
  assert.equal(manager.read().accountImportLimit, 20);
  manager.read().maxConcurrent = 99;
  assert.equal(config.maxConcurrent, 4);
});

test('rejects invalid partial input before file access or apply', async () => {
  let applied = 0;
  const config = configFixture();
  const manager = settingsModule.createSettingsManager({
    config, onApply: () => { applied++; },
  });
  const invalid = [null, [], true, 'x', {}, { unknown: 1 },
    { model: 'x' }, { defaultModel: '' }, { defaultModel: 'a/b' },
    { defaultModel: 'a\nKEY=value' }, { defaultModel: 'a\n' },
    { defaultModel: 'a\r\n' }, { defaultModel: 'a'.repeat(201) },
    { defaultModel: null }, { defaultModel: true },
    { maxConcurrent: 0 }, { maxConcurrent: 257 },
    { timeoutMs: 999 }, { timeoutMs: 1800001 },
    { autoCompactionThreshold: -1 }, { autoCompactionThreshold: 2000001 },
    { retainMessages: 0 }, { retainMessages: 1001 },
    { maxRunningRuntimes: 0 }, { maxRunningRuntimes: 65 },
    { accountImportLimit: 0 }, { accountImportLimit: 501 }];
  for (const key of ['maxConcurrent', 'timeoutMs', 'autoCompactionThreshold',
    'retainMessages', 'maxRunningRuntimes', 'accountImportLimit']) {
    for (const value of [null, '10', true, false, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      invalid.push({ [key]: value });
    }
  }
  for (const body of invalid) {
    await assert.rejects(manager.update(body), (error) => {
      assert.equal(error.status, 400);
      assert.equal(typeof error.code, 'string');
      assert.equal(error.message.includes('private-fixture'), false);
      return true;
    });
  }
  for (const key of [undefined, '', 'x'.repeat(31)]) {
    config.compactionKey = key;
    await assert.rejects(manager.update({ autoCompactionThreshold: 1 }), { status: 400 });
  }
  assert.equal(applied, 0);
  assert.equal(config.maxConcurrent, 4);
});

test('persists all mappings, preserves CRLF, exports, comments, duplicates and secret bytes', async (t) => {
  const original = Buffer.from('# fixture comment\r\nPROVIDER_SECRET="private-fixture#keep"\r\n' +
    ' export KILO2API_DEFAULT_MODEL = "old#value"  # model note\r\n' +
    'KILO2API_MAX_CONCURRENT=2\r\nexport KILO2API_MAX_CONCURRENT=3 # duplicate\r\n' +
    'UNKNOWN = unchanged\r\n# final comment', 'latin1');
  const { envFile, config, dir } = await fixture(t, original);
  const body = {
    defaultModel: 'openai/model-v2:fast', maxConcurrent: 256, timeoutMs: 1800000,
    autoCompactionThreshold: 2000000, retainMessages: 1000,
    maxRunningRuntimes: 64, accountImportLimit: 500,
  };
  let applied;
  const manager = settingsModule.createSettingsManager({ config, envFile, onApply: async (patch) => {
    applied = patch;
    assert.equal(config.model, 'model-v1');
    assert.match(await fs.readFile(envFile, 'utf8'), /KILO2API_DEFAULT_MODEL = model-v2:fast/);
    assert.equal((await fs.stat(envFile)).mode & 0o777, 0o600);
  } });
  const result = await manager.update(body);
  assert.deepEqual(applied, {
    model: 'model-v2:fast', maxConcurrent: 256, timeoutMs: 1800000,
    thresholdTokens: 2000000, retainMessages: 1000,
    maxRunningRuntimes: 64, accountImportLimit: 500,
  });
  assert.deepEqual(result, { settings: { ...body, defaultModel: 'model-v2:fast', allowedModels: null }, updated: Object.keys(body) });
  assert.equal(config.providerSecret, 'private-fixture');
  assert.equal(await fs.readFile(envFile, 'utf8'),
    '# fixture comment\r\nPROVIDER_SECRET="private-fixture#keep"\r\n' +
    ' export KILO2API_DEFAULT_MODEL = model-v2:fast  # model note\r\n' +
    'KILO2API_MAX_CONCURRENT=256\r\nexport KILO2API_MAX_CONCURRENT=256 # duplicate\r\n' +
    'UNKNOWN = unchanged\r\n# final comment\r\n' +
    'KILO2API_TIMEOUT_MS=1800000\r\nKILO2API_COMPACTION_THRESHOLD_TOKENS=2000000\r\n' +
    'KILO2API_COMPACTION_RETAIN_MESSAGES=1000\r\nKILO2API_MAX_RUNNING_RUNTIMES=64\r\n' +
    'KILO2API_IMPORT_MAX_ACCOUNTS=500\r\n');
  assert.deepEqual(await fs.readdir(dir), ['.env']);
});

test('preserves untargeted bytes exactly and reads the file afresh on each update', async (t) => {
  const original = Buffer.concat([Buffer.from('SECRET='), Buffer.from([0xff, 0xfe]),
    Buffer.from('\nKILO2API_MAX_CONCURRENT=4\nKILO2API_TIMEOUT_MS=30000')]);
  const { envFile, config } = await fixture(t, original);
  const manager = settingsModule.createSettingsManager({ config, envFile });
  await manager.update({ maxConcurrent: 1 });
  assert.deepEqual(await fs.readFile(envFile), Buffer.from(original.toString('latin1').replace('CONCURRENT=4', 'CONCURRENT=1'), 'latin1'));
  await fs.appendFile(envFile, '\nEXTERNAL=keep\n');
  await manager.update({ timeoutMs: 1000 });
  assert.deepEqual(await fs.readFile(envFile), Buffer.concat([
    Buffer.from(original.toString('latin1').replace('CONCURRENT=4', 'CONCURRENT=1').replace('TIMEOUT_MS=30000', 'TIMEOUT_MS=1000'), 'latin1'),
    Buffer.from('\nEXTERNAL=keep\n'),
  ]));
});

test('missing env file fails safely without creating a file or applying', async (t) => {
  const { envFile, config, dir } = await fixture(t);
  await fs.unlink(envFile);
  let applied = false;
  const manager = settingsModule.createSettingsManager({ config, envFile, onApply: () => { applied = true; } });
  await assert.rejects(manager.update({ maxConcurrent: 2 }), (error) => {
    assert.equal(error.status, 503);
    assert.equal(error.code, 'SETTINGS_UNAVAILABLE');
    assert.equal(error.message, 'Settings unavailable');
    assert.equal(error.cause, undefined);
    return true;
  });
  assert.equal(applied, false);
  assert.equal(config.maxConcurrent, 4);
  assert.deepEqual(await fs.readdir(dir), []);
});

test('failed rename cleans up temporary file and does not apply or mutate config', async (t) => {
  const original = 'SECRET=private-fixture\n';
  const { envFile, config, dir } = await fixture(t, original);
  let applied = false;
  const rename = t.mock.method(fs, 'rename', async () => { throw new Error(`${envFile}: private-fixture`); });
  const manager = settingsModule.createSettingsManager({ config, envFile, onApply: () => { applied = true; } });
  await assert.rejects(manager.update({ maxConcurrent: 2 }), {
    status: 503, code: 'SETTINGS_UNAVAILABLE', message: 'Settings unavailable',
  });
  assert.equal(rename.mock.callCount(), 1);
  rename.mock.restore();
  assert.equal(applied, false);
  assert.equal(config.maxConcurrent, 4);
  assert.equal(await fs.readFile(envFile, 'utf8'), original);
  assert.deepEqual(await fs.readdir(dir), ['.env']);
});

test('apply failure restores original file bytes without mutating config', async (t) => {
  const original = 'SECRET=private-fixture\r\nexport KILO2API_MAX_CONCURRENT=4';
  const { envFile, config, dir } = await fixture(t, original);
  let applied = 0;
  const manager = settingsModule.createSettingsManager({ config, envFile, onApply: () => {
    applied++;
    throw new Error(`${envFile}: private-fixture`);
  } });
  await assert.rejects(manager.update({ maxConcurrent: 2 }), {
    status: 503, code: 'SETTINGS_UNAVAILABLE', message: 'Settings unavailable',
  });
  assert.equal(applied, 1);
  assert.equal(config.maxConcurrent, 4);
  assert.equal(await fs.readFile(envFile, 'utf8'), original);
  assert.equal((await fs.stat(envFile)).mode & 0o777, 0o600);
  assert.deepEqual(await fs.readdir(dir), ['.env']);
});

test('temporary file is exclusively created private and synced before atomic rename', async (t) => {
  const { envFile, config } = await fixture(t);
  const open = fs.open.bind(fs);
  const rename = fs.rename.bind(fs);
  const events = [];
  t.mock.method(fs, 'open', async (path, flags, mode) => {
    assert.equal(flags, 'wx');
    assert.equal(mode, 0o600);
    assert.notEqual(path, envFile);
    const handle = await open(path, flags, mode);
    const sync = handle.sync.bind(handle);
    t.mock.method(handle, 'sync', async () => { events.push('sync'); await sync(); });
    events.push('open');
    return handle;
  });
  t.mock.method(fs, 'rename', async (from, to) => {
    assert.equal(to, envFile);
    events.push('rename');
    await rename(from, to);
  });
  await settingsModule.createSettingsManager({ config, envFile }).update({ retainMessages: 1 });
  assert.deepEqual(events, ['open', 'sync', 'rename']);
});

test('sync failure cleans up without applying or overwriting original', async (t) => {
  const { envFile, config, dir } = await fixture(t);
  const open = fs.open.bind(fs);
  let synced = 0;
  let applied = 0;
  t.mock.method(fs, 'open', async (...args) => {
    const handle = await open(...args);
    t.mock.method(handle, 'sync', async () => { synced++; throw new Error('fixture failure'); });
    return handle;
  });
  const manager = settingsModule.createSettingsManager({ config, envFile, onApply: () => { applied++; } });
  await assert.rejects(manager.update({ maxConcurrent: 2 }), { status: 503 });
  assert.equal(synced, 1);
  assert.equal(applied, 0);
  assert.equal(config.maxConcurrent, 4);
  assert.equal(await fs.readFile(envFile, 'utf8'), '# fixture\n');
  assert.deepEqual(await fs.readdir(dir), ['.env']);
});

test('serializes concurrent partial updates through apply and returns per-update snapshots', async (t) => {
  const { envFile, config } = await fixture(t);
  const reads = t.mock.method(fs, 'readFile');
  let enter;
  let release;
  const entered = new Promise((resolve) => { enter = resolve; });
  const blocked = new Promise((resolve) => { release = resolve; });
  const patches = [];
  const manager = settingsModule.createSettingsManager({ config, envFile, onApply: async (patch) => {
    patches.push(patch);
    if (patch.maxConcurrent) { enter(); await blocked; }
  } });
  const first = manager.update({ maxConcurrent: 2 });
  await entered;
  const second = manager.update({ timeoutMs: 1000 });
  const readsBeforeRelease = reads.mock.callCount();
  release();
  const results = await Promise.all([first, second]);
  assert.equal(readsBeforeRelease, 1);
  assert.equal(results[0].settings.timeoutMs, 30000);
  assert.equal(results[1].settings.maxConcurrent, 2);
  assert.equal(results[1].settings.timeoutMs, 1000);
  assert.deepEqual(patches, [{ maxConcurrent: 2 }, { timeoutMs: 1000 }]);
  assert.equal(await fs.readFile(envFile, 'utf8'), '# fixture\nKILO2API_MAX_CONCURRENT=2\nKILO2API_TIMEOUT_MS=1000\n');
});

test('a rejected apply does not poison queued updates or overwrite later changes', async (t) => {
  const original = '# fixture\nSECRET=private-fixture\n';
  const { envFile, config } = await fixture(t, original);
  const manager = settingsModule.createSettingsManager({ config, envFile, onApply: (patch) => {
    if (patch.maxConcurrent) throw new Error('fixture failure');
  } });
  const results = await Promise.allSettled([
    manager.update({ maxConcurrent: 2 }), manager.update({ timeoutMs: 1000 }),
  ]);
  assert.equal(results[0].status, 'rejected');
  assert.equal(results[0].reason.status, 503);
  assert.equal(results[1].status, 'fulfilled');
  assert.equal(config.maxConcurrent, 4);
  assert.equal(config.timeoutMs, 1000);
  assert.equal(await fs.readFile(envFile, 'utf8'), `${original}KILO2API_TIMEOUT_MS=1000\n`);
});

test('captures request field names and values before awaiting file I/O', async (t) => {
  const { envFile, config } = await fixture(t);
  const manager = settingsModule.createSettingsManager({ config, envFile });
  const body = { maxConcurrent: 2 };
  const pending = manager.update(body);
  body.maxConcurrent = 99;
  body.providerSecret = 'untrusted';
  const result = await pending;
  assert.deepEqual(result.updated, ['maxConcurrent']);
  assert.equal(result.settings.maxConcurrent, 2);
  assert.equal(config.providerSecret, 'private-fixture');
});

test('accepts all inclusive numeric endpoints and allows compaction disabled without key', async (t) => {
  const { envFile, config } = await fixture(t, '');
  const manager = settingsModule.createSettingsManager({ config, envFile });
  const minimums = {
    maxConcurrent: 1, timeoutMs: 1000, autoCompactionThreshold: 0,
    retainMessages: 1, maxRunningRuntimes: 1, accountImportLimit: 1,
  };
  config.compactionKey = undefined;
  const result = await manager.update(minimums);
  assert.deepEqual(result.settings, { defaultModel: 'model-v1', ...minimums, allowedModels: null });
  config.compactionKey = 'x'.repeat(32);
  await manager.update({
    defaultModel: 'a'.repeat(200), maxConcurrent: 256, timeoutMs: 1800000,
    autoCompactionThreshold: 2000000, retainMessages: 1000,
    maxRunningRuntimes: 64, accountImportLimit: 500,
  });
  assert.equal(manager.read().defaultModel.length, 200);
});

test('does not rewrite assignment-shaped lines inside multiline secret values', async (t) => {
  const original = 'SECRET="first line\nKILO2API_MAX_CONCURRENT=secret-content\nlast line"\n' +
    'OTHER_SECRET=`first\nexport KILO2API_MAX_CONCURRENT=also-secret\nlast`\n' +
    '# KILO2API_MAX_CONCURRENT=comment\nKILO2API_MAX_CONCURRENT=4\n';
  const { envFile, config } = await fixture(t, original);
  await settingsModule.createSettingsManager({ config, envFile }).update({ maxConcurrent: 2 });
  assert.equal(await fs.readFile(envFile, 'utf8'), original.replace('CONCURRENT=4\n', 'CONCURRENT=2\n'));
});

test('refuses to append inside an unterminated quoted value', async (t) => {
  const original = 'SECRET="unfinished\n';
  const { envFile, config } = await fixture(t, original);
  let applied = false;
  const manager = settingsModule.createSettingsManager({ config, envFile, onApply: () => { applied = true; } });
  await assert.rejects(manager.update({ maxConcurrent: 2 }), { status: 503 });
  assert.equal(applied, false);
  assert.equal(await fs.readFile(envFile, 'utf8'), original);
});

test('allowedModels read defaults to unrestricted null and clones explicit lists', () => {
  const config = configFixture();
  const manager = settingsModule.createSettingsManager({ config });
  assert.equal(manager.read().allowedModels, null);
  config.allowedModels = null;
  assert.equal(manager.read().allowedModels, null);
  config.allowedModels = ['model-v1', 'model-v2'];
  const read = manager.read();
  assert.deepEqual(read.allowedModels, config.allowedModels);
  read.allowedModels.push('not-allowed');
  assert.deepEqual(config.allowedModels, ['model-v1', 'model-v2']);
  config.allowedModels = [];
  assert.deepEqual(manager.read().allowedModels, []);
});

test('validates allowedModels arrays strictly before writing or applying', async (t) => {
  const { envFile, config } = await fixture(t);
  let applies = 0;
  const manager = settingsModule.createSettingsManager({ config, envFile, onApply: () => { applies++; } });
  const invalid = [null, false, 1, 'model-v1', {}, [''], [null], [true], [1],
    ['model/v1'], ['openai/'], ['openai/openai/model'], ['model\n'],
    ['model\nKILO2API_MAX_CONCURRENT=256'], ['a'.repeat(201)],
    Array(501).fill('model-v1'), new Array(2)];
  for (const allowedModels of invalid) {
    await assert.rejects(manager.update({ maxConcurrent: 2, allowedModels }), {
      status: 400, code: 'INVALID_SETTINGS', message: 'Invalid settings',
    });
  }
  assert.equal(applies, 0);
  assert.equal(config.maxConcurrent, 4);
  assert.equal(config.allowedModels, undefined);
  assert.equal(await fs.readFile(envFile, 'utf8'), '# fixture\n');
});

test('normalizes and deduplicates allowlists into unquoted JSON reloadable by Node env-file', async (t) => {
  const original = '# preserved\r\nSECRET=private-fixture\r\n' +
    'export KILO2API_ALLOWED_MODELS=["old"] # keep\r\nKILO2API_ALLOWED_MODELS=[]\r\n';
  const { envFile, config } = await fixture(t, original);
  let patch;
  const manager = settingsModule.createSettingsManager({ config, envFile, onApply: (value) => { patch = value; } });
  const input = ['openai/model-v1', 'model-v2:fast', 'model-v1', 'openai/model-v2:fast', 'a'.repeat(200)];
  const normalized = ['model-v1', 'model-v2:fast', 'a'.repeat(200)];
  const result = await manager.update({ allowedModels: input });
  assert.deepEqual(patch, { allowedModels: normalized });
  assert.deepEqual(result.updated, ['allowedModels']);
  assert.deepEqual(result.settings.allowedModels, normalized);
  assert.equal(await fs.readFile(envFile, 'utf8'), '# preserved\r\nSECRET=private-fixture\r\n' +
    `export KILO2API_ALLOWED_MODELS=${JSON.stringify(normalized)} # keep\r\n` +
    `KILO2API_ALLOWED_MODELS=${JSON.stringify(normalized)}\r\n`);
  const reload = async () => {
    const { stdout } = await promisify(execFile)(process.execPath, [
      `--env-file=${envFile}`, '-e',
      'process.stdout.write(JSON.stringify(JSON.parse(process.env.KILO2API_ALLOWED_MODELS)))',
    ], { env: {} });
    return JSON.parse(stdout);
  };
  assert.deepEqual(await reload(), normalized);
  input.push('caller-mutation');
  result.settings.allowedModels.push('read-mutation');
  assert.deepEqual(config.allowedModels, normalized);
  await manager.update({ allowedModels: [] });
  assert.deepEqual(await reload(), []);
  assert.deepEqual(manager.read().allowedModels, []);
  assert.equal(config.model, 'model-v1');
});

test('accepts 500 models before deduplication', async (t) => {
  const { envFile, config } = await fixture(t);
  const manager = settingsModule.createSettingsManager({ config, envFile });
  const allowedModels = ['model-v1', ...Array.from({ length: 499 }, (_, index) => `model-${index}`)];
  const result = await manager.update({ allowedModels });
  assert.deepEqual(result.settings.allowedModels, allowedModels);
});

test('auto-selects first allowed model when the current default is excluded', async (t) => {
  const { envFile, config } = await fixture(t, '# preserved\nKILO2API_DEFAULT_MODEL=model-v1\n');
  let applied;
  const manager = settingsModule.createSettingsManager({ config, envFile, onApply: async (patch) => {
    assert.equal(config.model, 'model-v1');
    assert.equal(config.allowedModels, undefined);
    assert.match(await fs.readFile(envFile, 'utf8'), /KILO2API_DEFAULT_MODEL=model-v3\n/);
    applied = patch;
  } });
  const result = await manager.update({ allowedModels: ['openai/model-v3', 'model-v2', 'model-v3'] });
  assert.deepEqual(applied, { allowedModels: ['model-v3', 'model-v2'], model: 'model-v3' });
  assert.deepEqual(result.updated, ['allowedModels', 'defaultModel']);
  assert.equal(result.settings.defaultModel, 'model-v3');
  assert.deepEqual(config.allowedModels, ['model-v3', 'model-v2']);
  assert.equal(config.model, 'model-v3');
  assert.equal(await fs.readFile(envFile, 'utf8'), '# preserved\nKILO2API_DEFAULT_MODEL=model-v3\n' +
    'KILO2API_ALLOWED_MODELS=["model-v3","model-v2"]\n');
});

test('accepts an explicit normalized default contained in the prospective list', async (t) => {
  const { envFile, config } = await fixture(t);
  config.allowedModels = ['model-v1'];
  const patches = [];
  const manager = settingsModule.createSettingsManager({ config, envFile, onApply: (patch) => { patches.push(patch); } });
  const result = await manager.update({ defaultModel: 'openai/model-v2', allowedModels: ['model-v3', 'openai/model-v2'] });
  assert.deepEqual(result.updated, ['defaultModel', 'allowedModels']);
  assert.deepEqual(patches, [{ model: 'model-v2', allowedModels: ['model-v3', 'model-v2'] }]);
  const next = await manager.update({ defaultModel: 'model-v3' });
  assert.deepEqual(next.updated, ['defaultModel']);
  assert.deepEqual(patches[1], { model: 'model-v3' });
});

test('rejects explicit defaults outside either new or existing lists before reading the file', async (t) => {
  const { envFile, config } = await fixture(t);
  config.allowedModels = ['model-v1'];
  const reads = t.mock.method(fs, 'readFile');
  let applies = 0;
  const manager = settingsModule.createSettingsManager({ config, envFile, onApply: () => { applies++; } });
  for (const body of [
    { defaultModel: 'model-v2' },
    { allowedModels: ['model-v2'], defaultModel: 'model-v1' },
    { defaultModel: 'openai/model-v3', allowedModels: ['openai/model-v2'], maxConcurrent: 2 },
  ]) {
    await assert.rejects(manager.update(body), {
      status: 400, code: 'INVALID_SETTINGS', message: 'Invalid settings',
    });
  }
  assert.equal(reads.mock.callCount(), 0);
  assert.equal(applies, 0);
  assert.equal(config.model, 'model-v1');
  assert.deepEqual(config.allowedModels, ['model-v1']);
  assert.equal(config.maxConcurrent, 4);
});

test('empty allowlist keeps the default and unrelated updates never widen the list', async (t) => {
  const { envFile, config } = await fixture(t);
  const patches = [];
  const manager = settingsModule.createSettingsManager({ config, envFile, onApply: (patch) => { patches.push(patch); } });
  const disabled = await manager.update({ allowedModels: [] });
  assert.equal(disabled.settings.defaultModel, 'model-v1');
  assert.deepEqual(disabled.updated, ['allowedModels']);
  assert.deepEqual(patches[0], { allowedModels: [] });
  await manager.update({ maxConcurrent: 2 });
  assert.deepEqual(manager.read().allowedModels, []);
  assert.deepEqual(patches[1], { maxConcurrent: 2 });
  await manager.update({ allowedModels: ['model-v2', 'model-v1'] });
  assert.equal(config.model, 'model-v1');
  assert.deepEqual(patches[2], { allowedModels: ['model-v2', 'model-v1'] });
  const before = await fs.readFile(envFile, 'utf8');
  await manager.update({ timeoutMs: 1000 });
  assert.deepEqual(config.allowedModels, ['model-v2', 'model-v1']);
  assert.deepEqual(patches[3], { timeoutMs: 1000 });
  assert.equal(await fs.readFile(envFile, 'utf8'), `${before}KILO2API_TIMEOUT_MS=1000\n`);
});

test('cross-field validation uses the committed policy from earlier queued updates', async (t) => {
  const { envFile, config } = await fixture(t);
  const manager = settingsModule.createSettingsManager({ config, envFile });
  const results = await Promise.allSettled([
    manager.update({ allowedModels: ['model-v2'] }),
    manager.update({ defaultModel: 'model-v1' }),
    manager.update({ timeoutMs: 1000 }),
  ]);
  assert.equal(results[0].status, 'fulfilled');
  assert.equal(results[1].status, 'rejected');
  assert.equal(results[1].reason.status, 400);
  assert.equal(results[2].status, 'fulfilled');
  assert.equal(config.model, 'model-v2');
  assert.deepEqual(config.allowedModels, ['model-v2']);
  assert.equal(config.timeoutMs, 1000);
});

test('allowlist apply failure rolls back both policy and auto-selected default', async (t) => {
  const original = '# fixture\nKILO2API_DEFAULT_MODEL=model-v1\nKILO2API_ALLOWED_MODELS=["model-v1"]\n';
  const { envFile, config } = await fixture(t, original);
  config.allowedModels = ['model-v1'];
  let applied;
  const manager = settingsModule.createSettingsManager({ config, envFile, onApply: (patch) => {
    applied = patch;
    throw new Error('fixture failure');
  } });
  await assert.rejects(manager.update({ allowedModels: ['model-v2'] }), { status: 503 });
  assert.deepEqual(applied, { allowedModels: ['model-v2'], model: 'model-v2' });
  assert.equal(config.model, 'model-v1');
  assert.deepEqual(config.allowedModels, ['model-v1']);
  assert.equal(await fs.readFile(envFile, 'utf8'), original);
});
