// SPDX-License-Identifier: Apache-2.0
/** Quote argv for a POSIX shell, so the printed command keeps its argument boundaries. */
export function shellCommand(argv: readonly string[]): string {
  return argv.map((arg) => /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`).join(" ");
}
