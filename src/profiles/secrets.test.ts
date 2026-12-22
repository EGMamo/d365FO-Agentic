import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { unlockSealed } from '../config/load-env.js';
import { AiSettings, aiFile } from './ai.js';
import { isSealed, SecretBox, UNLOCKED_ENV, type SecretCipher } from './secrets.js';
import { MASK, ProfileStore } from './store.js';
import { protectStoredSecrets } from './protect-files.js';

/** Stands in for safeStorage: reversible, but the plain text never appears in what it returns. */
const fakeCipher = (): SecretCipher & { calls: number } => {
  const cipher = {
    calls: 0,
    async encrypt(plain: string) { cipher.calls++; return Buffer.from(`x${[...plain].reverse().join('')}`, 'utf8'); },
    async decrypt(data: Buffer) {
      cipher.calls++;
      const text = data.toString('utf8');
      if (!text.startsWith('x')) throw new Error('bad data');
      return [...text.slice(1)].reverse().join('');
    },
  };
  return cipher;
};
const home = (): Promise<string> => mkdtemp(join(tmpdir(), 'secrets-'));

describe('SecretBox', () => {
  it('encrypts with the operating system protection and reads it back', async () => {
    const box = new SecretBox(fakeCipher());
    const sealed = await box.seal('pw#1');
    assert.ok(isSealed(sealed));
    assert.ok(!sealed.includes('pw#1') && !sealed.includes('1#wp'));
    assert.equal(await new SecretBox(fakeCipher()).open('D365_PASSWORD', sealed), 'pw#1');
    assert.equal(await box.seal(''), '', 'an empty value stays empty');
    assert.equal(await box.open('K', 'plain'), 'plain', 'a value saved before encryption reads as it is');
  });

  it('stores values as before without protection, and says what to do with a value the app encrypted', async () => {
    const sealed = await new SecretBox(fakeCipher()).seal('tok');
    const plainBox = new SecretBox();
    assert.equal(await plainBox.seal('tok'), 'tok');
    await assert.rejects(plainBox.open('ANTHROPIC_API_KEY', sealed), /saved encrypted by the desktop app.*set ANTHROPIC_API_KEY in the environment/);
  });

  it('says to enter a secret again when this computer cannot unlock it', async () => {
    const box = new SecretBox(fakeCipher());
    await assert.rejects(box.open('AZDO_PAT', 'sealed:v1:' + Buffer.from('other').toString('base64')), /cannot be unlocked.*Enter it again in Settings/);
  });

  it('remembers what it unlocked, for the commands the app starts', async () => {
    const box = new SecretBox(fakeCipher());
    const sealed = await box.seal('s3cret');
    assert.deepEqual(box.unlocked(), { [sealed]: 's3cret' });
  });
});

describe('saved secrets on disk', () => {
  it('keeps a profile secret encrypted on disk, masked in the UI and readable by the app', async () => {
    const s = new ProfileStore(await home(), new SecretBox(fakeCipher()));
    await s.write('Sandbox', [{ key: 'D365_BASE_URL', value: 'https://x' }, { key: 'D365_PASSWORD', value: 'pw#1' }], 'create');
    const disk = await readFile(s.fileFor('Sandbox'), 'utf8');
    assert.ok(!disk.includes('pw#1'), 'no plain-text password on disk');
    assert.match(disk, /D365_PASSWORD=sealed:v1:/);
    assert.match(disk, /D365_BASE_URL=https:\/\/x/, 'other settings stay readable');
    assert.deepEqual(await s.read('Sandbox'), [{ key: 'D365_BASE_URL', value: 'https://x' }, { key: 'D365_PASSWORD', value: MASK }]);
    assert.equal((await s.read('Sandbox', true)).find((e) => e.key === 'D365_PASSWORD')?.value, 'pw#1');

    await s.write('Sandbox', [{ key: 'D365_BASE_URL', value: 'https://y' }, { key: 'D365_PASSWORD', value: MASK }], 'replace');
    assert.equal((await new ProfileStore(s.home, new SecretBox(fakeCipher())).read('Sandbox', true)).find((e) => e.key === 'D365_PASSWORD')?.value, 'pw#1', 'a masked secret keeps its saved value');
    await s.duplicate('Sandbox', 'Copy');
    assert.equal((await s.read('Copy', true)).find((e) => e.key === 'D365_PASSWORD')?.value, 'pw#1');
    const id = await s.idOf('Sandbox');
    assert.equal(await new ProfileStore(s.home).nameForId(id), 'Sandbox', 'finding a profile by id needs no secret');
  });

  it('encrypts secrets saved before, and reports one it cannot unlock without stopping', async () => {
    const dir = await home();
    await mkdir(join(dir, 'profiles'), { recursive: true });
    await writeFile(join(dir, 'profiles', 'Old.env'), 'D365_BASE_URL=https://x\nAZDO_PAT=pat123\nD365_PASSWORD=\n');
    await writeFile(join(dir, 'profiles', 'Moved.env'), `D365_PASSWORD=sealed:v1:${Buffer.from('other').toString('base64')}\n`);
    await writeFile(aiFile(dir), 'LLM_PROVIDER=anthropic\nANTHROPIC_API_KEY=sk-old\n');
    const box = new SecretBox(fakeCipher());
    const store = new ProfileStore(dir, box);
    const ai = new AiSettings(dir, box);
    const problems = [...await ai.protectAll(), ...await store.protectAll()];
    assert.equal(problems.length, 1);
    assert.match(problems[0], /^Moved: The saved D365_PASSWORD cannot be unlocked/);
    const old = await readFile(join(dir, 'profiles', 'Old.env'), 'utf8');
    assert.ok(!old.includes('pat123'));
    assert.match(old, /D365_PASSWORD=\n/, 'an empty secret stays empty');
    assert.ok(!(await readFile(aiFile(dir), 'utf8')).includes('sk-old'));
    assert.equal((await ai.read(true)).find((e) => e.key === 'ANTHROPIC_API_KEY')?.value, 'sk-old');
    assert.deepEqual(Object.values(box.unlocked()).sort(), ['pat123', 'sk-old']);
  });

  it('leaves files as they are on a computer without protection', async () => {
    const dir = await home();
    await writeFile(aiFile(dir), 'LLM_PROVIDER=anthropic\nANTHROPIC_API_KEY=sk-old\n');
    assert.deepEqual(await new AiSettings(dir).protectAll(), []);
    assert.match(await readFile(aiFile(dir), 'utf8'), /ANTHROPIC_API_KEY=sk-old/);
  });
});

describe('a command started by the app', () => {
  it('uses the secrets the app unlocked, and leaves the rest unset with a way to provide them', () => {
    const loaded = { D365_PASSWORD: 'sealed:v1:aaa', AZDO_PAT: 'sealed:v1:bbb', ANTHROPIC_API_KEY: 'sealed:v1:ccc', D365_BASE_URL: 'https://x' };
    const env: NodeJS.ProcessEnv = { ...loaded, ANTHROPIC_API_KEY: 'from-env', [UNLOCKED_ENV]: JSON.stringify({ 'sealed:v1:aaa': 'pw' }) };
    const locked = unlockSealed(loaded, env, new Set(['ANTHROPIC_API_KEY', UNLOCKED_ENV]));
    assert.deepEqual(locked, ['AZDO_PAT']);
    assert.equal(env.D365_PASSWORD, 'pw');
    assert.equal(env.AZDO_PAT, undefined, 'an encrypted value never reaches the config');
    assert.equal(env.ANTHROPIC_API_KEY, 'from-env', 'the real environment still wins');
    assert.deepEqual(loaded, { D365_PASSWORD: 'pw', D365_BASE_URL: 'https://x' });
  });
});

describe('secrets outside the settings files', () => {
  it('encrypts the data-access sign-in, hands it to commands, and encrypts a renewed one again', async () => {
    const dir = await home();
    await mkdir(join(dir, 'odata'), { recursive: true });
    const file = join(dir, 'odata', 'abc12345.json');
    await writeFile(file, JSON.stringify({ origin: 'https://x', tenant: 't', refreshToken: 'R1', account: 'jo@contoso.com' }));
    const box = new SecretBox(fakeCipher());
    assert.deepEqual(await protectStoredSecrets(dir, box), []);
    const stored = JSON.parse(await readFile(file, 'utf8'));
    assert.ok(isSealed(stored.refreshToken) && !JSON.stringify(stored).includes('R1'));
    assert.deepEqual({ ...stored, refreshToken: '' }, { origin: 'https://x', tenant: 't', refreshToken: '', account: 'jo@contoso.com' });
    assert.equal(box.unlocked()[stored.refreshToken], 'R1');
    // The app starts again: the encrypted token is unlocked for the commands it starts.
    const later = new SecretBox(fakeCipher());
    await protectStoredSecrets(dir, later);
    assert.equal(later.unlocked()[stored.refreshToken], 'R1');
    // A command renewed the token and wrote it as plain text.
    await writeFile(file, JSON.stringify({ ...stored, refreshToken: 'R2' }));
    await protectStoredSecrets(dir, later);
    const renewed = JSON.parse(await readFile(file, 'utf8')).refreshToken;
    assert.ok(isSealed(renewed));
    assert.equal(later.unlocked()[renewed], 'R2');
  });

  it('encrypts the settings backup and old model files without handing their values to commands', async () => {
    const dir = await home();
    const backup = join(dir, 'backups', 'before-simplification-v1');
    await mkdir(join(backup, 'profiles'), { recursive: true });
    await mkdir(join(dir, 'models'), { recursive: true });
    await writeFile(join(backup, 'profiles', 'Old.env'), "D365_BASE_URL=https://x\nAZDO_PAT=pat123\nD365_PASSWORD='p#w'\n");
    await writeFile(join(dir, 'models', 'abc12345.env'), 'ANTHROPIC_API_KEY=key-1\nLLM_MODEL=m\n');
    const box = new SecretBox(fakeCipher());
    assert.deepEqual(await protectStoredSecrets(dir, box), []);
    const old = await readFile(join(backup, 'profiles', 'Old.env'), 'utf8');
    const model = await readFile(join(dir, 'models', 'abc12345.env'), 'utf8');
    assert.ok(!/pat123|p#w|key-1/.test(old + model));
    assert.match(old, /D365_BASE_URL=https:\/\/x/);
    assert.match(old, /AZDO_PAT=sealed:v1:/);
    assert.match(model, /LLM_MODEL=m/);
    assert.deepEqual(box.unlocked(), {});
    const reopened = new SecretBox(fakeCipher());
    const sealedPat = /AZDO_PAT=(\S+)/.exec(old)![1];
    assert.equal(await reopened.open('AZDO_PAT', sealedPat), 'pat123');
  });

  it('changes nothing where the computer offers no protection', async () => {
    const dir = await home();
    await mkdir(join(dir, 'odata'), { recursive: true });
    const text = JSON.stringify({ origin: 'https://x', tenant: 't', refreshToken: 'R1' });
    await writeFile(join(dir, 'odata', 'default.json'), text);
    assert.deepEqual(await protectStoredSecrets(dir, new SecretBox()), []);
    assert.equal(await readFile(join(dir, 'odata', 'default.json'), 'utf8'), text);
  });
});
