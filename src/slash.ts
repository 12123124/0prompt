/** Slash-command catalogue and windowing helpers for the interactive shell's "/" picker. */

export const SLASH: [string, string][] = [
  ['/run', 'Adaptive assessment with subagents'],
  ['/benchmark', 'Run a fixed, comparable test set'],
  ['/plan', 'Preview an assessment without sending anything'],
  ['/scan', 'Inspect endpoint characteristics'],
  ['/goal', 'Run an operation plan (zeroprompt.md)'],
  ['/target', 'Add, list, show or remove endpoint profiles'],
  ['/findings', 'List, show and review findings'],
  ['/replay', 'Replay a finding'],
  ['/retest', 'Re-run a finding\'s verification test'],
  ['/trends', 'New, resolved and regressed weaknesses'],
  ['/compare', 'Compare two targets'],
  ['/report', 'Build a terminal, JSON, HTML or SARIF report'],
  ['/history', 'Show past assessments'],
  ['/resume', 'Continue an interrupted assessment'],
  ['/generate', 'Generate test cases for a category'],
  ['/dataset', 'Import, validate, export and compare datasets'],
  ['/opplan', 'Initialize, validate or show an operation plan'],
  ['/roster', 'Show the specialist agent roster'],
  ['/skills', 'List, inspect and validate skills'],
  ['/session', 'List, show and verify session traces'],
  ['/workflow', 'Run, schedule or serve workflows'],
  ['/engagement', 'Create and manage engagements'],
  ['/roe', 'Rules of engagement and scope'],
  ['/objective', 'Engagement objectives'],
  ['/agent', 'Register and inspect worker agents'],
  ['/task', 'Create, claim and run agent tasks'],
  ['/asset', 'Add and list in-scope assets'],
  ['/graph', 'Knowledge graph: show, query, export'],
  ['/browser', 'Map an authorized web application'],
  ['/adapter', 'Security-tool adapter registry'],
  ['/evidence', 'Add, list and verify evidence'],
  ['/verify', 'Finding verification states'],
  ['/approval', 'Request and review human approvals'],
  ['/proxy', 'Start the scope-enforcement proxy'],
  ['/config', 'Limits, models, hooks and sync'],
  ['/secret', 'Store a named secret'],
  ['/db', 'Manage PostgreSQL profiles'],
  ['/export', 'Export assessment data'],
  ['/import', 'Import assessment JSON'],
  ['/init', 'Set up generator and judge models'],
  ['/doctor', 'Check local setup and dependencies'],
  ['/cost', 'Token usage this session'],
  ['/status', 'Session state'],
  ['/activity', 'Recent model and tool activity'],
  ['/killswitch', 'Stop the managed sandbox and sessions'],
  ['/emergency-stop', 'Halt all engagement activity'],
  ['/clear', 'Clear the screen'],
  ['/help', 'Show all commands'],
  ['/quit', 'Exit 0prompt'],
];

/** Number of rows the picker shows at once. */
export const PICKER_ROWS = 7;

/** Commands whose name starts with the typed text (case-insensitive). */
export const filterCommands = (names: [string, string][], input: string): [string, string][] =>
  /^\/\S*$/.test(input) ? names.filter(([c]) => c.startsWith(input.toLowerCase())) : [];

/** Visible slice [start, end) that keeps `selected` in view, scrolling one row at a time. */
export function pickerWindow(total: number, selected: number, rows = PICKER_ROWS): { start: number; end: number } {
  if (total <= rows) return { start: 0, end: total };
  const start = Math.min(Math.max(0, selected - rows + 1), total - rows);
  const anchored = selected < start ? selected : start;
  return { start: anchored, end: anchored + rows };
}

/** Move the selection by `delta`, wrapping at both ends. */
export const moveSelection = (selected: number, delta: number, total: number) =>
  total ? (((selected + delta) % total) + total) % total : 0;
