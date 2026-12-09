// The subtitle job API through the real routes (QA_BASE, a local dev server), with a disposable qa- workspace. Usage: QA_BASE=http://localhost:3000 node subtitle_api_test.cjs
const L = require("./qalib.cjs");
const { db, BASE, state, check, tok, post, mkUser, mkWorkspace, purge } = L;

(async () => {
  console.log("target:", BASE);
  const owner = await mkUser("sapi-owner"), admin = await mkUser("sapi-admin"), member = await mkUser("sapi-member"), outsider = await mkUser("sapi-out"), other = await mkUser("sapi-other");
  const { W } = await mkWorkspace("sapi", owner); const { W: W2 } = await mkWorkspace("sapi2", other);
  const t = Date.now();
  for (const [u, role] of [[admin, "admin"], [member, "member"]]) await db.doc(`members/${W}_${u.uid}`).set({ id: `${W}_${u.uid}`, workspaceId: W, userId: u.uid, role, email: u.email, displayName: `QA ${role}`, status: "active", createdAt: t, updatedAt: t });
  const T = Object.fromEntries(await Promise.all([["owner", owner], ["admin", admin], ["member", member], ["outsider", outsider], ["other", other]].map(async ([k, u]) => [k, await tok(u.uid)])));
  const get = async (token, path) => { const r = await fetch(`${BASE}${path}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} }); let body = null; try { body = await r.json(); } catch {} return { status: r.status, body }; };
  const SHEET = "https://docs.google.com/spreadsheets/d/13G7U0b7J-HzXVJlwcQNAU9qlGvNpF6dVK1NzAJh2pMg/edit?gid=0"; // only its SHAPE is used; nothing opens it
  const FOLDER = "https://drive.google.com/drive/folders/1OKII0IKaq3_3YUt-WJ5e2uDEGsBO1g3_";
  const body = { workspaceId: W, showName: "QA Show", sheetUrl: SHEET, folderUrl: FOLDER, mode: "burn", style: "yellow", episodeFrom: 1, episodeTo: 5, parallel: 4 };

  check("no token -> 401 on create, list and detail", [(await post(null, "/api/subtitles/jobs", body)).status, (await get(null, `/api/subtitles/jobs?workspaceId=${W}`)).status, (await get(null, "/api/subtitles/jobs/abcdefghijklmnop1234")).status], [401, 401, 401]);
  check("a signed-in outsider and a plain MEMBER cannot create or list (403)", [(await post(T.outsider, "/api/subtitles/jobs", body)).status, (await post(T.member, "/api/subtitles/jobs", body)).status, (await get(T.member, `/api/subtitles/jobs?workspaceId=${W}`)).status], [403, 403, 403]);
  check("input errors -> 400 with a plain message (workspace, sheet link, folder link, mode, range, parallel)", await Promise.all([{ workspaceId: undefined }, { sheetUrl: "https://evil.example/x" }, { folderUrl: "nope" }, { mode: "ai" }, { episodeFrom: 9, episodeTo: 2 }, { parallel: 99 }].map(async (o) => (await post(T.owner, "/api/subtitles/jobs", { ...body, ...o })).status)), Array(6).fill(400));

  const r = await post(T.owner, "/api/subtitles/jobs", body);
  const jobId = r.body?.job?.id;
  check("owner creates a job: 200, queued, ids parsed from the links (never the raw links), a plain 'not set up yet' note while no worker exists", [r.status, r.body?.job?.status, r.body?.job?.sheetId, r.body?.job?.folderId, r.body?.started, /isn't set up|No subtitle worker/.test(r.body?.job?.message ?? "")], [200, "queued", "13G7U0b7J-HzXVJlwcQNAU9qlGvNpF6dVK1NzAJh2pMg", "1OKII0IKaq3_3YUt-WJ5e2uDEGsBO1g3_", false, true]);
  check("an ADMIN can create too", (await post(T.admin, "/api/subtitles/jobs", { ...body, showName: "By admin" })).status, 200);

  const list = await get(T.owner, `/api/subtitles/jobs?workspaceId=${W}`);
  check("list: this workspace's jobs only, newest first, and says whether a worker is configured", [list.status, list.body.jobs.length, list.body.jobs[0].showName, typeof list.body.workerConfigured], [200, 2, "By admin", "boolean"]);
  const d = await get(T.owner, `/api/subtitles/jobs/${jobId}`);
  check("detail: the job and its episodes (none yet)", [d.status, d.body.job.id === jobId, Array.isArray(d.body.episodes), d.body.episodes.length], [200, true, true, 0]);
  check("another workspace's owner gets 404 (same answer as 'no such job'); a malformed id gets 400", [(await get(T.other, `/api/subtitles/jobs/${jobId}`)).status, (await get(T.owner, "/api/subtitles/jobs/nope")).status, (await get(T.owner, "/api/subtitles/jobs/abcdefghijklmnop1234")).status], [404, 400, 404]);
  check("a plain member cannot read the detail (404)", (await get(T.member, `/api/subtitles/jobs/${jobId}`)).status, 404);
  check("cancel: only a manager; unknown action refused", [(await post(T.member, `/api/subtitles/jobs/${jobId}`, { action: "cancel" })).status, (await post(T.owner, `/api/subtitles/jobs/${jobId}`, { action: "delete" })).status], [404, 400]);
  const c = await post(T.owner, `/api/subtitles/jobs/${jobId}`, { action: "cancel" });
  check("owner cancels the job", [c.status, c.body.job.status, (await get(T.owner, `/api/subtitles/jobs/${jobId}`)).body.job.status], [200, "cancelled", "cancelled"]);

  // the worker's own routes: closed to everyone while no worker identity is configured, and to anyone without the worker's Google token otherwise
  const internal = async (action, token) => (await fetch(`${BASE}/api/internal/subtitle-jobs/${action}`, { method: "POST", headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify({ jobId }) })).status;
  check("worker routes refuse everyone (404 while unconfigured, 401/403/404 never 200): no token, garbage, a signed-in user's token", await Promise.all([internal("claim"), internal("claim", "not.a.token"), internal("complete", T.owner), internal("register", T.owner), internal("config", T.admin)]), Array(5).fill(404));

  console.log(state.failed ? `\n${state.failed} FAILED` : "\nALL PASSED");
  for (const d of (await db.collection("subtitle_jobs").where("workspaceId", "in", [W, W2]).get()).docs) await db.recursiveDelete(d.ref);
  await purge(); process.exit(state.failed ? 1 : 0);
})().catch(async (e) => { console.error(String(e.stack || e.message).slice(0, 1000)); try { for (const d of (await db.collection("subtitle_jobs").get()).docs) if (String(d.data().workspaceId || "").startsWith("qa-")) await db.recursiveDelete(d.ref); await purge(); } catch {} process.exit(1); });
