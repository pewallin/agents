/** Whether this process runs inside a tmux pane (tmux sets $TMUX in every pane it starts). */
export function insideTmux(env: NodeJS.ProcessEnv = process.env): boolean {
  return !!env.TMUX;
}

/**
 * Gives a CLI started without any locale (over ssh from an app opened in the Finder, by a
 * launchd job) a UTF-8 character set for the tmux it runs: tmux without one prints control
 * characters, the scan's field separators, as "_", and `agents list` then found no agent panes.
 * A locale the user set is kept, also one that is not UTF-8.
 */
export function fillInUTF8CharacterSet(env: NodeJS.ProcessEnv = process.env): void {
  if ([env.LC_ALL, env.LC_CTYPE, env.LANG].some((value) => value?.trim())) return;
  env.LC_CTYPE = "C.UTF-8";
}
