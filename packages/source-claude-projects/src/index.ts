/** Translate a Claude project's text usage report into bounded observations. */
import { instant, sourceId } from '@usage-accounting/core';
import type { Instant, MeterId, SourceId } from '@usage-accounting/core';
import { names } from '@usage-accounting/vocabulary-model-usage';
import { canEqualSum, parseCount } from './count.js';
import type { StatedCount } from './count.js';

export type { StatedCount } from './count.js';

/** Identifies this kind of evidence. */
export const source: SourceId = sourceId('claude-projects:usage-report');

/** The displayed range of one token meter. */
export interface MeterCount {
  readonly meter: MeterId;
  readonly count: StatedCount;
}

/** What a row's usage belongs to. A title is display text, not a stable identifier. */
export interface ReportSubject {
  readonly kind: 'thread' | 'recurring-task';
  readonly name: string;
  /** Another row of this kind has the same title, so the title does not identify one of them. */
  readonly ambiguous: boolean;
  /** How often a recurring task runs, as displayed. */
  readonly cadence?: string;
}

/** One row's running totals up to the report's as-of instant. Not a ledger line. */
export interface ReportObservation {
  readonly source: SourceId;
  readonly project: string;
  readonly asOf: Instant;
  readonly subject: ReportSubject;
  /** Display names. Several models share the row's counts; the report does not split them. */
  readonly models: readonly string[];
  readonly total: StatedCount;
  readonly meters: readonly MeterCount[];
}

/** Usage that the report says its totals leave out. Its size is unknown, not zero. */
export type ReportGap = 'auto-mode-permission-checks' | 'turns-in-progress';

/** Everything interpreted from one report, with counts of what was not. */
export interface UsageReport {
  readonly project: string;
  readonly asOf: Instant;
  readonly observations: readonly ReportObservation[];
  /** The report's own sum. It restates the rows and must not be added to them. */
  readonly totals?: {
    readonly total: StatedCount;
    readonly meters: readonly MeterCount[];
  };
  /** The same usage by model. It restates the rows and must not be added to them. */
  readonly byModel: ReadonlyArray<{
    readonly model: string;
    readonly meters: readonly MeterCount[];
  }>;
  readonly gaps: readonly ReportGap[];
  readonly skipped: Readonly<Record<string, number>>;
}

/** Text is either a report or is skipped whole, with a reason. */
export type ReadResult =
  | { readonly kind: 'report'; readonly report: UsageReport }
  | { readonly kind: 'skip'; readonly reason: string };

/** The report's labels for the token meters, in display order. */
const meterLabels: ReadonlyArray<readonly [string, MeterId]> = [
  ['in', names.input],
  ['out', names.output],
  ['cache read', names.cacheRead],
  ['cache write', names.cacheWrite],
];

/** Exclusions the closing note is known to state. */
const knownGaps: ReadonlyMap<string, ReportGap> = new Map([
  ['auto mode permission checks', 'auto-mode-permission-checks'],
  ['turns still in progress', 'turns-in-progress'],
]);

const titleLine = /^Project usage report \(([^()]*)\)$/;
const cacheHit = /^cache hit <?[0-9]{1,3}%$/;

type Section = 'models' | 'threads' | 'recurring' | 'unknown';

/** Headings that introduce rows. */
const sections: ReadonlyMap<string, Section> = new Map([
  ['By model:', 'models'],
  ['Threads:', 'threads'],
  ['Recurring:', 'recurring'],
]);

/** Parse all four labelled counts; a missing or repeated meter is not zero. */
function parseMeters(text: string): MeterCount[] | undefined {
  const parts = text.split(' / ');
  if (parts.length !== meterLabels.length) return undefined;
  const meters: MeterCount[] = [];
  for (const [index, [label, meter]] of meterLabels.entries()) {
    const part = parts[index] ?? '';
    if (!part.endsWith(` ${label}`)) return undefined;
    const count = parseCount(part.slice(0, -label.length - 1));
    if (!count) return undefined;
    meters.push({ meter, count });
  }
  return meters;
}

/** A row's interpretation before titles are compared with other rows. */
type Row =
  | { kind: 'skip'; reason: string }
  | {
      kind: 'usage';
      cadence?: string;
      models: string[];
      total: StatedCount;
      meters: MeterCount[];
    };

/** Interpret the models and figures that follow a row's title. */
function parseRow(modelText: string, usage: string, recurring: boolean): Row {
  const malformed: Row = { kind: 'skip', reason: 'malformed-row' };
  const models = modelText.split(',').map((model) => model.trim());
  if (models.includes('')) return malformed;
  const [head = '', ...details] = usage.split(' · ');
  if (/^[—–-](?: tokens)?(?: \([—–-]\))?$/.test(head))
    return { kind: 'skip', reason: 'no-stated-usage' };
  const stated = /^(\S+) tokens \(<?[0-9]{1,3}%\)$/.exec(head)?.[1];
  const total = stated === undefined ? undefined : parseCount(stated);
  if (!total) return malformed;
  let meters: MeterCount[] | undefined;
  let hit = false;
  let cadence: string | undefined;
  for (const detail of details) {
    const parsed = parseMeters(detail);
    if (parsed && !meters) meters = parsed;
    else if (!hit && cacheHit.test(detail)) hit = true;
    // A cadence is words only, so an unfamiliar figure cannot pass as one.
    else if (
      recurring &&
      cadence === undefined &&
      /^\p{L}[\p{L} -]*$/u.test(detail)
    )
      cadence = detail;
    else return malformed;
  }
  if (!meters) return malformed;
  if (
    !canEqualSum(
      total,
      meters.map(({ count }) => count),
    )
  )
    return { kind: 'skip', reason: 'inconsistent-total' };
  return {
    kind: 'usage',
    models,
    total,
    meters,
    ...(cadence === undefined ? {} : { cadence }),
  };
}

/** Interpret the closing note, keeping the exclusions it recognizes beside any it does not. */
function parseNote(text: string): {
  gaps: ReportGap[];
  recognized: boolean;
} {
  const list = /^Totals don['’]t include (.+)\.$/.exec(text)?.[1];
  if (list === undefined) return { gaps: [], recognized: false };
  const gaps = new Set<ReportGap>();
  let recognized = true;
  for (const item of list.split(/, or |, | or /)) {
    const gap = knownGaps.get(item);
    if (gap) gaps.add(gap);
    else recognized = false;
  }
  return { gaps: [...gaps], recognized };
}

/** Interpret one report's text. Performs no I/O and records nothing. */
export function readReport(text: string): ReadResult {
  const lines = text
    .replace(/^\uFEFF/, '')
    .normalize('NFC')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
  const title = titleLine.exec(lines.shift() ?? '');
  if (!title) return { kind: 'skip', reason: 'not-a-report' };
  if (lines.some((line) => titleLine.test(line)))
    return { kind: 'skip', reason: 'multiple-reports' };
  let asOf: Instant;
  try {
    asOf = instant(title[1] ?? '');
  } catch {
    return { kind: 'skip', reason: 'invalid-as-of' };
  }
  const project = /^Project: (.+)$/.exec(lines.shift() ?? '')?.[1];
  if (project === undefined) return { kind: 'skip', reason: 'missing-project' };

  const skipped: Record<string, number> = {};
  const skip = (reason: string): void => {
    skipped[reason] = (skipped[reason] ?? 0) + 1;
  };
  const rows: Array<{
    kind: ReportSubject['kind'];
    name: string;
    row: Row;
  }> = [];
  const byModel: Array<{ model: string; meters: MeterCount[] }> = [];
  const seen = new Set<string>();
  let totals: UsageReport['totals'];
  let gaps: readonly ReportGap[] = [];
  let section: Section | undefined;

  const readRow = (line: string): void => {
    if (section === undefined) {
      skip('unrecognized-line');
    } else if (section === 'unknown') {
      skip('unknown-section');
    } else if (section === 'models') {
      const match = /^- (.+) \([0-9]+\): (.+)$/.exec(line);
      const meters = parseMeters(match?.[2] ?? '');
      if (match?.[1] === undefined || !meters) skip('malformed-row');
      else byModel.push({ model: match[1], meters });
    } else {
      // Titles may contain brackets and colons, so the last bracketed list names the models.
      const match = /^- (.+) \[([^[\]]+)\]: (.+)$/.exec(line);
      if (!match) {
        skip('malformed-row');
        return;
      }
      const [, name = '', models = '', usage = ''] = match;
      const recurring = section === 'recurring';
      rows.push({
        kind: recurring ? 'recurring-task' : 'thread',
        name,
        row: parseRow(models, usage, recurring),
      });
    }
  };

  for (const line of lines) {
    if (line.startsWith('- ')) {
      readRow(line);
      continue;
    }
    if (line.endsWith(':')) {
      section = sections.get(line) ?? 'unknown';
      if (section === 'unknown') skip('unknown-section');
      continue;
    }
    section = undefined;
    const field = /^(Threads|Tokens|Cache hit|Code changes|Note): (.+)$/.exec(
      line,
    );
    if (!field) {
      skip('unrecognized-line');
      continue;
    }
    const [, label = '', value = ''] = field;
    if (seen.has(label)) {
      skip('duplicate-line');
      continue;
    }
    seen.add(label);
    if (label === 'Note') {
      const note = parseNote(value);
      gaps = note.gaps;
      if (!note.recognized) skip('unrecognized-note');
    } else if (label === 'Tokens') {
      const match = /^(\S+) \((.+)\)$/.exec(value);
      const total = parseCount(match?.[1] ?? '');
      const meters = parseMeters(match?.[2] ?? '');
      if (!total || !meters) skip('malformed-line');
      else if (
        !canEqualSum(
          total,
          meters.map(({ count }) => count),
        )
      )
        skip('inconsistent-total');
      else totals = { total, meters };
    }
    // Other fields are derived figures or are not metered consumption.
  }
  if (!seen.has('Note')) skip('missing-note');

  const observations: ReportObservation[] = [];
  for (const { kind, name, row } of rows) {
    if (row.kind === 'skip') {
      skip(row.reason);
      continue;
    }
    observations.push({
      source,
      project,
      asOf,
      subject: {
        kind,
        name,
        ambiguous:
          rows.filter((other) => other.kind === kind && other.name === name)
            .length > 1,
        ...(row.cadence === undefined ? {} : { cadence: row.cadence }),
      },
      models: row.models,
      total: row.total,
      meters: row.meters,
    });
  }
  return {
    kind: 'report',
    report: {
      project,
      asOf,
      observations,
      ...(totals === undefined ? {} : { totals }),
      byModel,
      gaps,
      skipped,
    },
  };
}
