import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { commandLaunch, findWindowsCommand, systemCmd } from './find-command.js';

const files = (...paths: string[]) => (p: string) => paths.includes(p);
const env = { Path: '.;tools;;C:\\work;"C:\\Program Files\\Azure\\wbin";C:\\node', PATHEXT: '.COM;.EXE;.BAT;.CMD;.JS', SystemRoot: 'C:\\Windows' };
const AZ = 'C:\\Program Files\\Azure\\wbin\\az.cmd';

describe('findWindowsCommand', () => {
  it('finds a program in the absolute folders of PATH', () => {
    assert.equal(findWindowsCommand('az', env, 'C:\\work', files(AZ)), AZ);
    assert.equal(findWindowsCommand('npx', { PATH: 'C:\\node' }, 'C:\\work', files('C:\\node\\npx.cmd')), 'C:\\node\\npx.cmd');
  });

  it('does not take one from the working folder or a relative entry', () => {
    const planted = files('az.cmd', '.\\az.cmd', 'tools\\az.cmd', 'C:\\work\\az.cmd', 'C:\\work\\tools\\az.cmd');
    assert.equal(findWindowsCommand('az', env, 'C:\\Work\\', planted), undefined);
  });

  it('takes only programs and batch files', () => {
    assert.equal(findWindowsCommand('az', env, 'D:\\', files('C:\\node\\az.js', 'C:\\node\\az')), undefined);
  });
});

describe('commandLaunch', () => {
  const on = (platform: NodeJS.Platform, name: string, args: string[], ...paths: string[]) => commandLaunch(name, args, { platform, env, cwd: 'C:\\work', exists: files(...paths) });

  it('leaves the command alone outside Windows, and an absolute program everywhere', () => {
    assert.deepEqual(on('linux', 'az', ['login']), { command: 'az', args: ['login'], shell: false, env: {} });
    assert.deepEqual(on('win32', 'C:\\app\\app.exe', ['a b']), { command: 'C:\\app\\app.exe', args: ['a b'], shell: false, env: {} });
  });

  it('starts a batch file by its full path through the system shell, with spaces quoted', () => {
    assert.deepEqual(on('win32', 'az', ['account', 'show', 'C:\\My Files\\a&b.json'], AZ), {
      command: `"${AZ}"`, args: ['account', 'show', '"C:\\My Files\\a&b.json"'], shell: 'C:\\Windows\\System32\\cmd.exe', env: { NoDefaultCurrentDirectoryInExePath: '1' },
    });
  });

  it('starts an .exe without a shell', () => {
    const launch = on('win32', 'npx', ['a b'], 'C:\\node\\npx.exe')!;
    assert.deepEqual([launch.command, launch.args, launch.shell], ['C:\\node\\npx.exe', ['a b'], false]);
  });

  it('says when the program is not there', () => {
    assert.equal(on('win32', 'az', []), undefined);
  });

  it('refuses an argument the shell could end early', () => {
    assert.throws(() => on('win32', 'az', ['a" b'], AZ), /cannot be passed/);
    assert.throws(() => on('win32', 'az', ['a\nb'], AZ), /cannot be passed/);
  });
});

describe('systemCmd', () => {
  it('is the shell of the Windows folder', () => {
    assert.equal(systemCmd({ SYSTEMROOT: 'D:\\Win' }), 'D:\\Win\\System32\\cmd.exe');
    assert.equal(systemCmd({}), 'C:\\Windows\\System32\\cmd.exe');
  });
});
