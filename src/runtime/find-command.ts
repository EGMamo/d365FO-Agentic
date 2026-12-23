import { existsSync } from 'node:fs';
import { win32 } from 'node:path';

/**
 * Starting `az` and `npx` on Windows. They are `.cmd` files there, which need a shell, and the shell looks in the
 * working folder before PATH. So the program is looked up here, in the absolute folders of PATH only, and started by
 * its full path. Other systems never look in the working folder and are left as they are.
 */

type Env = Record<string, string | undefined>;

/** Windows names are case-insensitive, which only `process.env` itself knows. */
function read(env: Env, name: string): string | undefined {
  const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : env[key];
}

const PROGRAMS = ['.exe', '.cmd', '.bat'];
const sameFolder = (a: string, b: string): boolean => win32.resolve(a).toLowerCase() === win32.resolve(b).toLowerCase();

/** The full path of a program on Windows, or undefined when no folder of PATH has it. */
export function findWindowsCommand(name: string, env: Env = process.env, cwd: string = process.cwd(), exists: (path: string) => boolean = existsSync): string | undefined {
  for (const entry of (read(env, 'PATH') ?? '').split(';')) {
    const dir = entry.trim().replace(/^"(.*)"$/, '$1');
    // `C:tools` and `\tools` depend on the current folder or drive, so a drive or a share must be part of it.
    if (!/^(?:[a-z]:[\\/]|\\\\)/i.test(dir) || sameFolder(dir, cwd)) continue;
    const found = PROGRAMS.map((ext) => win32.join(dir, name + ext)).find(exists);
    if (found) return found;
  }
  return undefined;
}

/** The Windows command shell, by its full path. */
export function systemCmd(env: Env = process.env): string {
  return win32.join(read(env, 'SystemRoot') || 'C:\\Windows', 'System32', 'cmd.exe');
}

/** Keeps the shell, and the batch file it runs, from looking for programs in the working folder. */
export const NO_WORKING_FOLDER = { NoDefaultCurrentDirectoryInExePath: '1' } as const;

export interface CommandLaunch {
  command: string;
  args: string[];
  /** The shell to start it with, or false for none. */
  shell: string | false;
  /** To add to the child's environment. */
  env: Record<string, string>;
}

function quoted(arg: string): string {
  if (/["\r\n\0]/.test(arg)) throw new Error(`The argument ${JSON.stringify(arg)} cannot be passed to a Windows command.`);
  if (arg && !/[^\w\-./:\\@,]/.test(arg)) return arg;
  // A backslash before the closing quote would escape it.
  return `"${arg.replace(/\\+$/, '$&$&')}"`;
}

/** How to start `name` with `spawn`, or undefined when it is not installed (Windows only; elsewhere `spawn` says so). */
export function commandLaunch(
  name: string,
  args: string[],
  opts: { platform?: NodeJS.Platform; env?: Env; cwd?: string; exists?: (path: string) => boolean } = {},
): CommandLaunch | undefined {
  if ((opts.platform ?? process.platform) !== 'win32' || win32.isAbsolute(name)) return { command: name, args, shell: false, env: {} };
  const env = opts.env ?? process.env;
  const found = findWindowsCommand(name, env, opts.cwd, opts.exists);
  if (!found) return undefined;
  if (/\.exe$/i.test(found)) return { command: found, args, shell: false, env: { ...NO_WORKING_FOLDER } };
  return { command: `"${found}"`, args: args.map(quoted), shell: systemCmd(env), env: { ...NO_WORKING_FOLDER } };
}
