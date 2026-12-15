/** Read a value from recorded CLI arguments. Commander accepts both forms and keeps the last value. */
export function argvValue(args: readonly string[], flag: string): string | undefined {
  for (let i = args.length - 1; i >= 0; i--) {
    if (args[i] === flag) return args[i + 1];
    if (args[i].startsWith(flag + '=')) return args[i].slice(flag.length + 1);
  }
  return undefined;
}
