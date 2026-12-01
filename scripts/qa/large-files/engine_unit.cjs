// OFFLINE unit tests for src/lib/uploads/multipartEngine.ts (the real source file) against a simulated server + storage. No network, no Firebase.
// Covers: batched part URLs, URL reuse/age/403 invalidation, monotonic progress (a retried part is not counted twice), stall -> speed decays to 0,
// concurrency honoured, pause/resume and repair rounds still correct.        node scripts/qa/large-files/engine_unit.cjs
const path = require("path");
const { pathToFileURL } = require("url");
let failed = 0, passed = 0;
const check = (name, got, want) => { const ok = JSON.stringify(got) === JSON.stringify(want); ok ? passed++ : failed++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  got=${JSON.stringify(got)} want=${JSON.stringify(want)}`}`); };
const MiB = 1024 * 1024;

(async () => {
  const E = await import(pathToFileURL(path.resolve(__dirname, "../../../src/lib/uploads/multipartEngine.ts")).href);

  /** A simulated server/storage. putPart streams `chunks` progress events; `plan(n, attempt)` can inject failures (after sending some bytes). */
  function world({ size, part, plan = () => null, chunks = 4, delayMs = 0, urlAge = null } = {}) {
    const total = Math.ceil(size / part);
    const held = new Set(), stats = { urlRequests: 0, urlsIssued: 0, requested: [], puts: 0, attempts: {}, maxActive: 0, active: 0 };
    let urlSeq = 0;
    const api = {
      init: async () => ({ sessionId: "s1", fileId: "f1", partSizeBytes: part, totalParts: total, sizeBytes: size, expiresAt: Date.now() + 1e9, resumed: false, uploadedParts: [] }),
      getUrls: async (_sid, nums) => { stats.urlRequests++; stats.urlsIssued += nums.length; stats.requested.push(nums.slice()); return nums.map((n) => ({ partNumber: n, url: `u${n}#${++urlSeq}`, offset: (n - 1) * part, length: n < total ? part : size - part * (total - 1) })); },
      status: async () => ({ status: "active", uploadedParts: Array.from(held) }),
      complete: async () => ({ fileId: "f1", sizeBytes: size }),
      abort: async () => undefined,
      putPart: async (url, body, onProgress, signal) => {
        const n = Number(/^u(\d+)#/.exec(url)[1]);
        stats.puts++; stats.attempts[n] = (stats.attempts[n] || 0) + 1;
        stats.active++; stats.maxActive = Math.max(stats.maxActive, stats.active);
        try {
          const inject = plan(n, stats.attempts[n], url);
          const step = Math.ceil(body.size / chunks);
          for (let sent = step; ; sent += step) {
            if (signal.aborted) throw new DOMException("aborted", "AbortError");
            if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
            onProgress(Math.min(sent, body.size));
            if (inject && sent >= inject.afterBytes) throw inject.error;
            if (sent >= body.size) break;
          }
          held.add(n);
        } finally { stats.active--; }
      },
    };
    return { api, stats, held, total };
  }
  const fast = { sleep: async () => undefined, random: () => 0, tickMs: 0 };

  // 1. batching: 20 parts, concurrency 4, batch 8 -> far fewer URL requests than parts; every part uploaded exactly once
  {
    const w = world({ size: 20 * 5 * MiB, part: 5 * MiB });
    const r = await new E.MultipartUpload(new Blob([new Uint8Array(20 * 5 * MiB)]), w.api, { ...fast, concurrency: 4, urlBatchSize: 8 }).start();
    check("BATCH: all 20 parts uploaded exactly once", [r.partTimings.length, w.stats.puts, w.held.size], [20, 20, 20]);
    check("BATCH: URL requests <= ceil(20/8)+concurrency (was 20 with one request per part)", w.stats.urlRequests <= 3 + 4, true);
    check("BATCH: no URL wasted (every issued URL was used once)", w.stats.urlsIssued, 20);
    check("BATCH: a request never asks for more than the batch size", w.stats.requested.every((x) => x.length <= 8), true);
    console.log(`      URL requests for 20 parts: ${w.stats.urlRequests} (batches: ${JSON.stringify(w.stats.requested.map((x) => x.length))})`);
  }
  // 2. batch size 1 = the old behaviour (one request per part)
  {
    const w = world({ size: 6 * 5 * MiB, part: 5 * MiB });
    await new E.MultipartUpload(new Blob([new Uint8Array(6 * 5 * MiB)]), w.api, { ...fast, concurrency: 3, urlBatchSize: 1 }).start();
    check("BATCH=1: one URL request per part (previous behaviour preserved)", w.stats.urlRequests, 6);
  }
  // 3. concurrency honoured
  {
    const w = world({ size: 16 * 5 * MiB, part: 5 * MiB, delayMs: 2 });
    await new E.MultipartUpload(new Blob([new Uint8Array(16 * 5 * MiB)]), w.api, { ...fast, concurrency: 8 }).start();
    check("CONCURRENCY 8: exactly 8 parts in flight at the peak", w.stats.maxActive, 8);
  }
  // 4. cached URL older than urlMaxAgeMs is not used; a fresh one is fetched
  {
    let clock = 0;
    const w = world({ size: 4 * 5 * MiB, part: 5 * MiB });
    const put = w.api.putPart; w.api.putPart = async (...args) => { await put(...args); clock += 25 * 60 * 1000; }; // each part "takes" 25 min, so every cached URL is stale when its turn comes
    await new E.MultipartUpload(new Blob([new Uint8Array(4 * 5 * MiB)]), w.api, { ...fast, concurrency: 1, urlBatchSize: 8, urlMaxAgeMs: 20 * 60 * 1000, now: () => clock }).start();
    check("URL AGE: URLs older than the limit are re-requested (4 parts -> 4 requests when each is stale on use)", w.stats.urlRequests, 4);
  }
  // 5. 403 on a cached URL -> that URL is dropped and a fresh one is requested; the part still succeeds
  {
    const w = world({ size: 6 * 5 * MiB, part: 5 * MiB, plan: (n, attempt) => (n === 3 && attempt === 1 ? { afterBytes: 0, error: new E.PartUploadError("Storage responded 403", 403, true) } : null) });
    const r = await new E.MultipartUpload(new Blob([new Uint8Array(6 * 5 * MiB)]), w.api, { ...fast, concurrency: 2, urlBatchSize: 8 }).start();
    const part3Urls = w.stats.requested.filter((x) => x.includes(3)).length;
    check("403: part 3 got a FRESH URL after the 403 and completed; one retry counted", [part3Urls >= 2, w.held.has(3), r.retries], [true, true, 1]);
  }
  // 6. monotonic progress: part 2 fails after 75% sent, then succeeds -> bytesUploaded never goes down and ends exactly at size
  {
    const size = 4 * 8 * MiB, part = 8 * MiB;
    const w = world({ size, part, chunks: 4, plan: (n, attempt) => (n === 2 && attempt === 1 ? { afterBytes: 6 * MiB, error: new E.PartUploadError("Network error", 0, true) } : null) });
    const seen = [];
    const r = await new E.MultipartUpload(new Blob([new Uint8Array(size)]), w.api, { ...fast, concurrency: 1 }, { onSnapshot: (s) => seen.push(s.bytesUploaded) }).start();
    const decreases = seen.filter((b, i) => i > 0 && b < seen[i - 1]).length;
    check("MONOTONIC: progress never moved backwards during a retry", decreases, 0);
    check("MONOTONIC: progress never exceeded the file size and ended exactly at it", [Math.max(...seen) <= size, seen[seen.length - 1]], [true, size]);
    check("MONOTONIC: the retried part was really re-sent (2 attempts), 1 retry", [w.stats.attempts[2], r.retries], [2, 1]);
  }
  // 7. stall: no bytes move for a while -> the reported speed decays towards 0 (ticker), instead of freezing at the last value
  {
    let clock = 0; const tick = () => (clock += 1000);
    const size = 2 * 8 * MiB, part = 8 * MiB; let release;
    const gate = new Promise((r) => (release = r));
    const w = world({ size, part, chunks: 8 });
    const put = w.api.putPart;
    w.api.putPart = async (url, body, onProgress, signal) => {
      if (/^u2#/.test(url)) { onProgress(MiB); tick(); await gate; } // part 2 stalls after 1 MiB
      return put(url, body, (b) => { tick(); onProgress(b); }, signal);
    };
    const speeds = [];
    const up = new E.MultipartUpload(new Blob([new Uint8Array(size)]), w.api, { ...fast, concurrency: 1, tickMs: 5, now: () => clock }, { onSnapshot: (s) => speeds.push(s.speedBps) });
    const p = up.start();
    await new Promise((r) => setTimeout(r, 30));
    const beforeStall = speeds.filter((x) => x > 0).slice(-1)[0];
    for (let i = 0; i < 15; i++) { tick(); await new Promise((r) => setTimeout(r, 8)); }
    const duringStall = speeds[speeds.length - 1];
    release(); await p;
    check("STALL: speed during a 15 s stall fell below 10% of the speed before it (not frozen)", [beforeStall > 0, duringStall < beforeStall * 0.1], [true, true]);
  }
  // 8. pause / resume still sends only the missing parts
  {
    const w = world({ size: 10 * 5 * MiB, part: 5 * MiB, delayMs: 3 });
    const up = new E.MultipartUpload(new Blob([new Uint8Array(10 * 5 * MiB)]), w.api, { ...fast, concurrency: 2 });
    const p = up.start().catch((e) => e);
    await new Promise((r) => setTimeout(r, 40)); up.pause();
    const e = await p; const heldAtPause = w.held.size;
    await up.resume();
    check("PAUSE/RESUME: paused cleanly, then finished with every part held once", [e instanceof E.Paused, w.held.size, heldAtPause < 10], [true, 10, true]);
    const resent = Object.entries(w.stats.attempts).filter(([, a]) => a > 1).length;
    check("PAUSE/RESUME: parts finished before the pause were not re-sent (re-sent <= parts in flight at pause)", resent <= 2, true);
  }
  // 9. a missing part found at the end is repaired
  {
    let dropped = false;
    const w = world({ size: 5 * 5 * MiB, part: 5 * MiB });
    const status = w.api.status; w.api.status = async (sid) => { const st = await status(sid); if (!dropped) { dropped = true; w.held.delete(4); return { ...st, uploadedParts: st.uploadedParts.filter((n) => n !== 4) }; } return st; };
    await new E.MultipartUpload(new Blob([new Uint8Array(5 * 5 * MiB)]), w.api, { ...fast, concurrency: 2 }).start();
    check("REPAIR: a part the server lost is re-sent in a repair round", [w.held.size, w.stats.attempts[4]], [5, 2]);
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
