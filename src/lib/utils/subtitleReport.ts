import type { SubtitleEpisodeStatus, SubtitleJobStatus, SubtitleRepeat, SubtitleReport, SubtitleReportShow } from "@/types/subtitle.types";

/** The parts of a job and of its episodes that the episode list is made from. */
export interface ReportJob {
  showName: string;
  status: SubtitleJobStatus;
  createdAt: string;
  episodes: { episode: number; status: SubtitleEpisodeStatus; reasons?: string[]; seconds?: number | null; updatedAt: string }[];
}

/** "216-227, 229" for a list of episode numbers. */
export function episodeRanges(numbers: number[]): string {
  const sorted = [...numbers].sort((a, b) => a - b);
  const parts: string[] = [];
  for (let i = 0; i < sorted.length; i++) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j]! + 1) j++;
    parts.push(j > i ? `${sorted[i]}-${sorted[j]}` : `${sorted[i]}`);
    i = j;
  }
  return parts.join(", ");
}

/** 576 -> "9:36", 3725 -> "1:02:05". */
export function clock(seconds: number): string {
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  const two = (n: number) => String(n).padStart(2, "0");
  return h ? `${h}:${two(m)}:${two(s % 60)}` : `${m}:${two(s % 60)}`;
}

/** The length of all the done episodes together, and how many of them have no length on record. */
export function doneLength(show: SubtitleReportShow): { seconds: number; unknown: number } {
  let seconds = 0, unknown = 0;
  for (const n of show.done) {
    if (show.lengths[n]) seconds += show.lengths[n]!;
    else unknown++;
  }
  return { seconds, unknown };
}

const showKey = (name: string) => name.trim().replace(/\s+/g, " ").toLowerCase();

interface Run { status: SubtitleEpisodeStatus; reason: string; seconds: number | null; at: string; live: boolean }

/** A run that made the episode measured the video itself; one that only found it already made has the sheet's figure. */
function lengthOf(runs: Run[]): number | null {
  const good = runs.filter((r) => r.status === "ok" && r.seconds);
  const measured = good.filter((r) => !r.reason.startsWith("Already has a final"));
  return (measured.length ? measured : good).pop()?.seconds ?? null;
}

const CLOSE_SECONDS = 1.5;
const IN_A_ROW = 3;

/**
 * Videos that seem to be there twice, in two shows or under two numbers of one show. Only lengths are compared, and single episodes often share
 * a length by chance, so it takes three episodes in a row with the same lengths. Once two shows line up like that, every match at that spacing counts.
 */
export function findRepeats(shows: SubtitleReportShow[]): SubtitleRepeat[] {
  const found: SubtitleRepeat[] = [];
  for (let i = 0; i < shows.length; i++) {
    for (let j = i; j < shows.length; j++) {
      const a = shows[i]!, b = shows[j]!;
      const bySpacing = new Map<number, number[]>();
      for (const [na, la] of Object.entries(a.lengths)) {
        for (const [nb, lb] of Object.entries(b.lengths)) {
          const spacing = Number(nb) - Number(na);
          if ((i === j && spacing <= 0) || Math.abs(la - lb) > CLOSE_SECONDS) continue;
          const list = bySpacing.get(spacing);
          if (list) list.push(Number(na));
          else bySpacing.set(spacing, [Number(na)]);
        }
      }
      for (const [spacing, numbers] of bySpacing) {
        numbers.sort((x, y) => x - y);
        if (!numbers.some((n, k) => numbers[k + IN_A_ROW - 1] === n + IN_A_ROW - 1)) continue;
        found.push({ a: a.name, b: b.name, episodes: numbers, others: numbers.map((n) => n + spacing), seconds: numbers.reduce((t, n) => t + a.lengths[n]!, 0) });
      }
    }
  }
  return found.sort((x, y) => y.episodes.length - x.episodes.length);
}

/**
 * Every episode once per show, whatever number of jobs ran it: done if any run delivered it, else running if a live job has it in hand, else what its
 * latest run said (flagged, failed, no video). `missing` are the numbers between the show's first and last one that no run has a result for.
 */
export function buildSubtitleReport(jobs: ReportJob[], now = new Date().toISOString()): SubtitleReport {
  const shows = new Map<string, { name: string; namedAt: string; episodes: Map<number, Run[]> }>();
  for (const job of jobs) {
    const key = showKey(job.showName);
    let show = shows.get(key);
    if (!show) shows.set(key, (show = { name: job.showName, namedAt: job.createdAt, episodes: new Map() }));
    else if (job.createdAt > show.namedAt) Object.assign(show, { name: job.showName, namedAt: job.createdAt });   // the newest spelling wins
    const liveJob = job.status === "queued" || job.status === "running";
    for (const e of job.episodes) {
      const runs = show.episodes.get(e.episode) ?? [];
      // A cancelled job can still be finishing the episode it has in hand.
      runs.push({ status: e.status, reason: (e.reasons ?? []).join("; "), seconds: e.seconds ?? null, at: e.updatedAt, live: e.status === "running" || (e.status === "waiting" && liveJob) });
      show.episodes.set(e.episode, runs);
    }
  }

  const list: SubtitleReportShow[] = [];
  for (const show of shows.values()) {
    const done: number[] = [], running: number[] = [], problems: SubtitleReportShow["problems"] = [], known: number[] = [];
    const lengths: Record<number, number> = {};
    for (const [episode, runs] of show.episodes) {
      const results = runs.filter((r) => r.status !== "cancelled" && (r.status !== "waiting" || r.live)).sort((a, b) => (a.at < b.at ? -1 : 1));
      const last = results[results.length - 1];
      if (!last) continue;
      known.push(episode);
      if (results.some((r) => r.status === "ok")) {
        done.push(episode);
        const length = lengthOf(results);
        if (length) lengths[episode] = length;
      }
      else if (results.some((r) => r.live)) running.push(episode);
      else if (last.status === "flagged" || last.status === "failed" || last.status === "no_video") problems.push({ episode, status: last.status, reason: last.reason, at: last.at });
    }
    if (!known.length) continue;
    const have = new Set(known);
    const missing: number[] = [];
    for (let n = Math.min(...known), end = Math.max(...known); n < end; n++) if (!have.has(n)) missing.push(n);
    list.push({ name: show.name, done: done.sort((a, b) => a - b), lengths, running: running.sort((a, b) => a - b), problems: problems.sort((a, b) => a.episode - b.episode), missing });
  }
  list.sort((a, b) => a.name.localeCompare(b.name));
  return { at: now, shows: list, repeats: findRepeats(list) };
}

/** A cell that a spreadsheet won't run as a formula (show names and reasons are typed or reported text). */
const cell = (value: string | number) => {
  const s = String(value);
  return `"${(/^[=+\-@\t\r]/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"`;
};

const STATUS_LABEL = { flagged: "Flagged", failed: "Failed", no_video: "No video" } as const;
const minutes = (seconds: number) => Math.round((seconds / 60) * 100) / 100;

/** The same list as a sheet: one summary line per show, then one line per episode that needs attention. */
export function subtitleReportCsv(report: SubtitleReport): string {
  const sum = (f: (s: SubtitleReportShow) => number) => report.shows.reduce((t, s) => t + f(s), 0);
  const rows: (string | number)[][] = [
    ["Show", "Done", "Done length (h:mm:ss)", "Done minutes", "Done without a length", "Flagged / failed", "Running", "Done episodes", "Flagged / failed episodes", "No record"],
    ...report.shows.map((s) => [s.name, s.done.length, clock(doneLength(s).seconds), minutes(doneLength(s).seconds), doneLength(s).unknown, s.problems.length, s.running.length, episodeRanges(s.done), episodeRanges(s.problems.map((p) => p.episode)), episodeRanges(s.missing)]),
    ["Total", sum((s) => s.done.length), clock(sum((s) => doneLength(s).seconds)), minutes(sum((s) => doneLength(s).seconds)), sum((s) => doneLength(s).unknown), sum((s) => s.problems.length), sum((s) => s.running.length)],
    ...(report.repeats.length
      ? [[], ["Possible same video: show", "Episodes", "Same as show", "Episodes", "Count", "Length (h:mm:ss)"],
          ...report.repeats.map((r) => [r.a, episodeRanges(r.episodes), r.b, episodeRanges(r.others), r.episodes.length, clock(r.seconds)])]
      : []),
    [],
    ["Show", "Done episode", "Length", "Minutes"],
    ...report.shows.flatMap((s) => s.done.map((n) => [s.name, n, s.lengths[n] ? clock(s.lengths[n]!) : "", s.lengths[n] ? minutes(s.lengths[n]!) : ""])),
    [],
    ["Show", "Episode", "Status", "Reason"],
    ...report.shows.flatMap((s) => s.problems.map((p) => [s.name, p.episode, STATUS_LABEL[p.status], p.reason])),
  ];
  return `\ufeff${rows.map((r) => r.map(cell).join(",")).join("\r\n")}`;
}
