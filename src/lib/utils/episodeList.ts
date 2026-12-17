/** The same limit the server enforces (MAX_EPISODES in subtitleJobsCore.ts): the server checks again, this only tells the user sooner. */
export const MAX_LIST_EPISODES = 500;
const MAX_EPISODE_NUMBER = 99999;

export type EpisodeListResult = { ok: true; episodes: number[] } | { ok: false; error: string };

/**
 * "3, 7, 12-14" -> [3, 7, 12, 13, 14]. Numbers are separated by commas, spaces, semicolons or new lines; a range is "12-14" (or "12 to 14").
 * Doubles are dropped and the list is sorted, as the server does.
 */
export function parseEpisodeList(text: string): EpisodeListResult {
  const src = text.toLowerCase().replace(/[–—]/g, "-").replace(/\s*(?:-|\bto\b)\s*/g, "-");
  const parts = src.split(/[\s,;]+/).filter(Boolean);
  if (parts.length === 0) return { ok: false, error: "Type the episode numbers, for example: 3, 7, 12-14" };
  const found = new Set<number>();
  for (const part of parts) {
    const m = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(part);
    if (!m) return { ok: false, error: `"${part}" isn't an episode number or a range like 12-14.` };
    const a = Number(m[1]);
    const b = m[2] === undefined ? a : Number(m[2]);
    if (a < 1 || b < 1 || a > MAX_EPISODE_NUMBER || b > MAX_EPISODE_NUMBER) return { ok: false, error: `Episode numbers go from 1 to ${MAX_EPISODE_NUMBER}.` };
    if (b < a) return { ok: false, error: `"${part}" goes backwards. Write it as ${b}-${a}.` };
    if (b - a + 1 > MAX_LIST_EPISODES) return { ok: false, error: `At most ${MAX_LIST_EPISODES} episodes per job.` };
    for (let n = a; n <= b; n++) found.add(n);
    if (found.size > MAX_LIST_EPISODES) return { ok: false, error: `At most ${MAX_LIST_EPISODES} episodes per job.` };
  }
  return { ok: true, episodes: [...found].sort((x, y) => x - y) };
}

/** [3, 7, 12, 13, 14] -> "3, 7, 12–14" (runs of three or more are joined; a run of two is written out). */
export function formatEpisodeList(episodes: number[]): string {
  const out: string[] = [];
  for (let i = 0; i < episodes.length; ) {
    let j = i;
    while (j + 1 < episodes.length && episodes[j + 1] === episodes[j]! + 1) j++;
    out.push(j - i >= 2 ? `${episodes[i]}–${episodes[j]}` : episodes.slice(i, j + 1).join(", "));
    i = j + 1;
  }
  return out.join(", ");
}
