import { isSyncId } from '../sync/layout.ts';
import { field } from './field.ts';

export type Segment = {
  startedAt: number;
  endedAt: number;
};

export type Speaker = 'me' | 'others';

export type TranscriptLine = {
  id: string;
  speaker: Speaker;
  startMs: number;
  endMs: number;
  text: string;
};

// Where a meeting's notes were shared: the note's id and the person or team
// it went to, so the app can show it and open the copy. The target is the
// share target the sharing code knows; the meeting only carries it.
export type SharedCopy = {
  noteId: string;
  target: string;
  kind: 'person' | 'team';
  sharedAt: number;
};

export type Meeting = {
  id: string;
  title: string;
  segments: Segment[];
  finishedAt: number | null;
  transcript: TranscriptLine[];
  summary: string | null;
  summaryEdited: boolean;
  titleEdited: boolean;
  generatedTitle: string | null;
  folder: string | null;
  sharedAs: SharedCopy[];
};

export function startMeeting(id: string, title: string, now: number): Meeting {
  return {
    id,
    title,
    segments: [{ startedAt: now, endedAt: now }],
    finishedAt: null,
    transcript: [],
    summary: null,
    summaryEdited: false,
    titleEdited: false,
    generatedTitle: null,
    folder: null,
    sharedAs: [],
  };
}

export function recordShare(meeting: Meeting, copy: SharedCopy): Meeting {
  return {
    ...meeting,
    sharedAs: [
      ...meeting.sharedAs.filter((entry) => entry.noteId !== copy.noteId),
      copy,
    ],
  };
}

// Documents from before sharing have no such field; an entry this version
// can't read is left out rather than hiding the meeting.
export function sharedCopiesOf(value: unknown): SharedCopy[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const copies: SharedCopy[] = [];
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null) {
      continue;
    }
    const noteId = field(entry, 'noteId');
    const target = field(entry, 'target');
    const kind = field(entry, 'kind');
    const sharedAt = field(entry, 'sharedAt');
    if (
      typeof noteId === 'string' &&
      isSyncId(noteId) &&
      typeof target === 'string' &&
      isSyncId(target) &&
      (kind === 'person' || kind === 'team') &&
      typeof sharedAt === 'number' &&
      Number.isFinite(sharedAt)
    ) {
      copies.push({ noteId, target, kind, sharedAt });
    }
  }
  return copies.sort((a, b) => a.sharedAt - b.sharedAt);
}

export function resumeMeeting(meeting: Meeting, now: number): Meeting {
  if (meeting.finishedAt !== null) {
    throw new Error('A finished meeting cannot be resumed');
  }
  return {
    ...meeting,
    segments: [...meeting.segments, { startedAt: now, endedAt: now }],
  };
}

export function extendMeeting(meeting: Meeting, now: number): Meeting {
  const last = meeting.segments.at(-1);
  if (!last || now <= last.endedAt) {
    return meeting;
  }
  return {
    ...meeting,
    segments: [...meeting.segments.slice(0, -1), { ...last, endedAt: now }],
  };
}

export function finishMeeting(meeting: Meeting, now: number): Meeting {
  return meeting.finishedAt === null
    ? { ...meeting, finishedAt: now }
    : meeting;
}

export function appendTranscript(
  meeting: Meeting,
  lines: TranscriptLine[],
): Meeting {
  const cleaned = lines
    .map((line) => ({ ...line, text: line.text.trim() }))
    .filter(
      (line) =>
        line.text !== '' &&
        Number.isFinite(line.startMs) &&
        Number.isFinite(line.endMs),
    );
  if (cleaned.length === 0) {
    return meeting;
  }
  return {
    ...meeting,
    transcript: [...meeting.transcript, ...cleaned].sort(
      (a, b) => a.startMs - b.startMs,
    ),
  };
}

const maxTitleLength = 80;

// Control characters and direction overrides could hide or reorder what a
// name shows, so they never get into one.
function plainName(text: string): string {
  return text
    .replace(/[\p{Cc}\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function capped(name: string): string {
  const characters = [...name];
  return characters.length > maxTitleLength
    ? `${characters
        .slice(0, maxTitleLength - 1)
        .join('')
        .trimEnd()}…`
    : name;
}

// Models wrap a title in quotes, a "Title:" label, Markdown or thinking
// tags, and end it with a full stop; none of that belongs in a name.
export function cleanTitle(raw: string): string | null {
  const lines = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(
      (line) => line !== '' && !/^(?:meeting\s+)?title\s*:?$/i.test(line),
    );
  const quotes = /^["'“”‘’«»]+|["'“”‘’«»]+$/g;
  const title = plainName(
    (lines[0] ?? '')
      .replace(/^#+\s*/, '')
      .replace(/^\*{1,2}(.*?)\*{1,2}$/, '$1')
      .replace(quotes, '')
      .replace(/^(?:meeting\s+)?title\s*:\s*/i, '')
      .replace(/[.。]+$/, '')
      .replace(quotes, ''),
  );
  return title === '' ? null : capped(title);
}

// A name the user gave wins; then the one the summary model wrote; then the
// one the meeting started with.
export function meetingName(meeting: Meeting): string {
  return meeting.titleEdited
    ? meeting.title
    : (meeting.generatedTitle ?? meeting.title);
}

export function setSummary(
  meeting: Meeting,
  summary: string,
  title: string | null = null,
): Meeting {
  return {
    ...meeting,
    generatedTitle:
      (title === null ? null : cleanTitle(title)) ?? meeting.generatedTitle,
    summary: cleanSummary(summary),
    summaryEdited: false,
  };
}

export function renameMeeting(meeting: Meeting, title: string): Meeting {
  const named = plainName(title);
  if (named === '') {
    throw new Error('A meeting needs a name');
  }
  return { ...meeting, title: capped(named), titleEdited: true };
}

// A folder is only a label, so a name from another device that this version
// can't use files the meeting under no folder instead of hiding the meeting.
export function folderName(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const named = plainName(value.normalize('NFC'));
  return named === '' ? null : capped(named);
}

export function moveToFolder(meeting: Meeting, folder: string | null): Meeting {
  if (folder === null) {
    return { ...meeting, folder: null };
  }
  const named = folderName(folder);
  if (named === null) {
    throw new Error('A folder needs a name');
  }
  return { ...meeting, folder: named };
}

export function editSummary(meeting: Meeting, markdown: string): Meeting {
  const summary = markdown.trim();
  return summary === ''
    ? { ...meeting, summary: null, summaryEdited: false }
    : { ...meeting, summary, summaryEdited: true };
}

export function editTranscriptLine(
  meeting: Meeting,
  lineId: string,
  text: string,
): Meeting {
  const index = meeting.transcript.findIndex((line) => line.id === lineId);
  const line = meeting.transcript[index];
  if (!line) {
    throw new Error('That line is no longer in the transcript');
  }
  const trimmed = text.trim();
  return {
    ...meeting,
    transcript:
      trimmed === ''
        ? meeting.transcript.toSpliced(index, 1)
        : meeting.transcript.with(index, { ...line, text: trimmed }),
  };
}

// The summary is shown under its own "Summary" title, so a model that starts
// with that heading anyway would repeat it.
export function cleanSummary(summary: string): string {
  return summary
    .trim()
    .replace(
      /^(?:#{1,6}\s*)?(?:\*\*)?summary:?(?:\*\*)?:?[ \t]*(?:\r?\n|$)/i,
      '',
    )
    .trim();
}

function speakerLabel(speaker: Speaker): string {
  return speaker === 'me' ? 'Me' : 'Others';
}

export function transcriptText(meeting: Meeting): string {
  return meeting.transcript
    .map((line) => `${speakerLabel(line.speaker)}: ${line.text}`)
    .join('\n');
}

export type MeetingPart = 'summary' | 'transcript';

function formatOffset(ms: number): string {
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = String(totalSeconds % 60).padStart(2, '0');
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${seconds}`
    : `${minutes}:${seconds}`;
}

export function meetingText(meeting: Meeting, part: MeetingPart): string {
  if (part === 'summary') {
    return meeting.summary ?? '';
  }
  return meeting.transcript
    .map(
      (line) =>
        `[${formatOffset(line.startMs)}] ${speakerLabel(line.speaker)}: ${line.text}`,
    )
    .join('\n');
}

function escapeInline(text: string): string {
  return text.replace(/[\\`*_[\]<>#|~]/g, (match) => `\\${match}`);
}

function escapeBlockStart(text: string): string {
  if (/^(#{1,6}(\s|$)|[-+*>](\s|$)|[-=_*]{3,}\s*$)/.test(text)) {
    return `\\${text}`;
  }
  return text.replace(/^(\d+)([.)])(\s|$)/, '$1\\$2$3');
}

function demoteHeadings(markdown: string): string {
  let fenced = false;
  return markdown
    .split('\n')
    .map((line) => {
      if (/^\s{0,3}(```|~~~)/.test(line)) {
        fenced = !fenced;
        return line;
      }
      return fenced ? line : line.replace(/^(#{1,5})([ \t])/, '#$1$2');
    })
    .join('\n');
}

export function meetingMarkdown(meeting: Meeting, when: string): string {
  const parts = [`# ${escapeInline(meetingName(meeting))}`];
  if (meeting.segments.length > 0) {
    const minutes = Math.max(1, Math.round(recordedMs(meeting) / 60_000));
    parts.push(`${when} · ${minutes} min`);
  }
  if (meeting.summary) {
    parts.push('## Summary', demoteHeadings(meeting.summary.trim()));
  }
  if (meeting.transcript.length > 0) {
    parts.push(
      '## Transcript',
      meeting.transcript
        .map(
          (line) =>
            `**${speakerLabel(line.speaker)}** ${formatOffset(line.startMs)}\n\n${escapeBlockStart(escapeInline(line.text))}`,
        )
        .join('\n\n'),
    );
  }
  return `${parts.join('\n\n')}\n`;
}

const fileNameBytes = 200;

function utf8Length(character: string): number {
  const code = character.codePointAt(0) ?? 0;
  return code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
}

function joinsNext(character: string): boolean {
  const code = character.codePointAt(0) ?? 0;
  return (
    code === 0x200d ||
    code === 0xfe0e ||
    code === 0xfe0f ||
    (code >= 0x0300 && code <= 0x036f)
  );
}

function fitBytes(name: string, budget: number): string {
  const kept: string[] = [];
  let used = 0;
  for (const character of name) {
    used += utf8Length(character);
    if (used > budget) {
      break;
    }
    kept.push(character);
  }
  while (kept.length > 0 && joinsNext(kept[kept.length - 1] ?? '')) {
    kept.pop();
  }
  return kept.join('');
}

// Windows refuses these device names as a file's name, whatever follows the dot.
const windowsDevice = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])$/i;

export function markdownFileName(meeting: Meeting): string {
  const cleaned = meetingName(meeting)
    // oxlint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]+/g, ' ')
    .replace(/\s+/g, ' ');
  const name = fitBytes(cleaned, fileNameBytes).replace(/^[\s.]+|[\s.]+$/g, '');
  if (name === '') {
    return 'Meeting.md';
  }
  const device = windowsDevice.test(name.split('.')[0]?.trim() ?? '');
  return `${device ? `Meeting ${name}` : name}.md`;
}

export function meetingStartedAt(meeting: Meeting): number {
  return meeting.segments[0]?.startedAt ?? 0;
}

export function recordedMs(meeting: Meeting): number {
  return meeting.segments.reduce(
    (total, segment) => total + (segment.endedAt - segment.startedAt),
    0,
  );
}

function parseSegment(raw: unknown): Segment | null {
  if (typeof raw !== 'object' || raw === null) {
    return null;
  }
  const startedAt = field(raw, 'startedAt');
  const endedAt = field(raw, 'endedAt');
  if (
    typeof startedAt !== 'number' ||
    typeof endedAt !== 'number' ||
    !Number.isFinite(startedAt) ||
    !Number.isFinite(endedAt) ||
    endedAt < startedAt
  ) {
    return null;
  }
  return { startedAt, endedAt };
}

// Files written before lines had ids get ones derived from their position, so
// reading the same file twice gives the same ids.
function parseLine(
  raw: unknown,
  index: number,
  meetingId: string,
): TranscriptLine | null {
  if (typeof raw !== 'object' || raw === null) {
    return null;
  }
  const id = field(raw, 'id') ?? `${meetingId}-${index}`;
  const speaker = field(raw, 'speaker');
  const startMs = field(raw, 'startMs');
  const endMs = field(raw, 'endMs');
  const text = field(raw, 'text');
  if (
    typeof id !== 'string' ||
    (speaker !== 'me' && speaker !== 'others') ||
    typeof startMs !== 'number' ||
    typeof endMs !== 'number' ||
    typeof text !== 'string'
  ) {
    return null;
  }
  return { id, speaker, startMs, endMs, text };
}

export function parseMeeting(raw: unknown): Meeting | null {
  if (typeof raw !== 'object' || raw === null) {
    return null;
  }
  const id = field(raw, 'id');
  const title = field(raw, 'title');
  const segments = field(raw, 'segments');
  const finishedAt = field(raw, 'finishedAt') ?? null;
  const transcript = field(raw, 'transcript') ?? [];
  const summary = field(raw, 'summary') ?? null;
  const summaryEdited = field(raw, 'summaryEdited') ?? false;
  const titleEdited = field(raw, 'titleEdited') ?? false;
  const generatedTitle = field(raw, 'generatedTitle') ?? null;
  if (
    typeof id !== 'string' ||
    typeof title !== 'string' ||
    !Array.isArray(segments) ||
    !(finishedAt === null || typeof finishedAt === 'number') ||
    !Array.isArray(transcript) ||
    !(summary === null || typeof summary === 'string') ||
    typeof summaryEdited !== 'boolean' ||
    typeof titleEdited !== 'boolean' ||
    !(generatedTitle === null || typeof generatedTitle === 'string')
  ) {
    return null;
  }
  const parsed = segments.map(parseSegment);
  const lines = transcript.map((line, index) => parseLine(line, index, id));
  if (
    parsed.length === 0 ||
    parsed.some((segment) => segment === null) ||
    lines.some((line) => line === null)
  ) {
    return null;
  }
  return {
    id,
    title,
    segments: parsed.filter((segment) => segment !== null),
    finishedAt,
    transcript: lines.filter((line) => line !== null),
    summary,
    summaryEdited,
    titleEdited,
    generatedTitle,
    folder: folderName(field(raw, 'folder')),
    sharedAs: sharedCopiesOf(field(raw, 'sharedAs')),
  };
}
