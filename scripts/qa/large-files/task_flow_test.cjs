// Review -> task flow: pure rules + the real automation against a real Firestore (disposable qa- workspace; nothing else is touched).
// Usage: node task_flow_test.cjs
const fs = require("fs"), path = require("path"), { pathToFileURL } = require("url");
const SRC = path.resolve(__dirname, "../../../src");
const H = path.resolve(__dirname, "flow_h");
fs.mkdirSync(H, { recursive: true });
fs.writeFileSync(`${H}/taskFlow.ts`, fs.readFileSync(`${SRC}/lib/taskFlow.ts`, "utf8"));
fs.writeFileSync(`${H}/core.ts`, fs.readFileSync(`${SRC}/lib/server/taskAutomationCore.ts`, "utf8").replace('"../taskFlow"', '"./taskFlow.ts"'));
fs.writeFileSync(`${H}/package.json`, '{"type":"module"}');
const conv = (rel, out) => fs.writeFileSync(`${H}/${out}`, fs.readFileSync(`${SRC}/${rel}`, "utf8").replace('import "server-only";', "").replace(/"@\/lib\/server\/(\w+)"/g, '"./$1.ts"').replace('"@/lib/constants/routes"', '"./routes.ts"'));
fs.writeFileSync(`${H}/firebaseAdmin.ts`, "export let _db: any; export const setDb = (d: any) => { _db = d; }; export const adminDb = () => _db;");
conv("lib/server/notifications.ts", "notifications.ts"); conv("lib/server/projectAccess.ts", "projectAccess.ts"); conv("lib/server/commentNotify.ts", "commentNotify.ts"); conv("lib/constants/routes.ts", "routes.ts");
const L = require("./qalib.cjs");
const { db, state, check, mkUser, mkWorkspace, purge, now } = L;

(async () => {
  const F = await import(pathToFileURL(`${H}/taskFlow.ts`).href);
  const C = await import(pathToFileURL(`${H}/core.ts`).href);

  // ---------------------------------------------------------------- pure rules
  const DEF = [{ id: "backlog", label: "Backlog" }, { id: "todo", label: "Todo" }, { id: "in_progress", label: "In Progress" }, { id: "review", label: "Review" }, { id: "approved", label: "Approved" }, { id: "completed", label: "Completed", isCompletedStatus: true }];
  check("rules: default statuses resolve by id", ["todo", "review", "approved", "completed"].map((k) => F.resolveFlowStatus(DEF, k)?.id), ["todo", "review", "approved", "completed"]);
  const CUSTOM = [{ id: "a1", label: "To Do" }, { id: "b2", label: "In review" }, { id: "c3", label: "Done", isCompletedStatus: true }];
  check("rules: renamed statuses resolve by label (To Do / In review / Done)", [F.resolveFlowStatus(CUSTOM, "todo")?.id, F.resolveFlowStatus(CUSTOM, "review")?.id, F.resolveFlowStatus(CUSTOM, "completed")?.id, F.resolveFlowStatus(CUSTOM, "approved")], ["a1", "b2", "c3", null]);
  check("rules: flowKeyOf maps ids back, Backlog/unknown -> null", [F.flowKeyOf(DEF, "review"), F.flowKeyOf(DEF, "backlog"), F.flowKeyOf(DEF, "zzz")], ["review", null, null]);
  check("rules: upload/new version/sent -> Review (nothing if already there)", [F.flowPath("uploaded", null), F.flowPath("new_version", "completed"), F.flowPath("sent_for_review", "review")], [["review"], ["review"], []]);
  check("rules: client feedback moves ONLY Review -> To Do", ["review", "todo", "in_progress", "approved", "completed", null].map((c) => F.flowPath("client_feedback", c).join()), ["todo", "", "", "", "", ""]);
  check("rules: approved -> Approved then Completed; completed stays", [F.flowPath("approved", "review"), F.flowPath("approved", "in_progress"), F.flowPath("approved", "completed")], [["approved", "completed"], ["approved", "completed"], []]);
  check("rules: only upload/new version/sent may create a task", ["uploaded", "new_version", "sent_for_review", "client_feedback", "changes_requested", "approved"].map(F.eventCreatesTask), [true, true, true, false, false, false]);

  const AS = [{ id: "no_status", label: "No Status" }, { id: "in_progress", label: "In Progress" }, { id: "needs_review", label: "Needs Review" }, { id: "reviewing", label: "Reviewing" }, { id: "needs_changes", label: "Needs Changes" }, { id: "approved", label: "Approved" }];
  const setA = (taskId, cur) => F.assetStatusToSet(DEF, taskId, AS, cur)?.id ?? null;
  const setT = (cur, assetId) => F.taskStatusToSet(DEF, cur, AS, assetId)?.id ?? null;
  check("mirror: task stage -> the video status that says the same", [setA("review", "no_status"), setA("todo", "needs_review"), setA("in_progress", "needs_changes"), setA("completed", "needs_review"), setA("approved", "needs_review"), setA("backlog", "approved")], ["needs_review", "needs_changes", "in_progress", "approved", "approved", null]);
  check("mirror: no change when the video already says the same (Reviewing~Review, Approved~Approved/Completed)", [setA("review", "reviewing"), setA("approved", "approved"), setA("completed", "approved"), setA("review", "needs_review")], [null, null, null, null]);
  check("mirror: video status -> task stage", [setT("review", "needs_changes"), setT("todo", "in_progress"), setT("in_progress", "needs_review"), setT("review", "approved"), setT("review", "no_status")], ["todo", "in_progress", "review", "completed", null]);
  check("mirror: no ping-pong (each side already agrees with the other)", [setT("completed", "approved"), setT("approved", "approved"), setT("review", "reviewing"), setT("review", "needs_review")], [null, null, null, null]);

  // ---------------------------------------------------------------- the automation against Firestore
  const owner = await mkUser("flow-owner"), m2 = await mkUser("flow-m2"), m3 = await mkUser("flow-m3"), m4 = await mkUser("flow-m4"), outsider = await mkUser("flow-out");
  const { W, P } = await mkWorkspace("flow", owner);
  const t = now();
  const addMember = async (u, name, role) => {
    await db.doc(`members/${W}_${u.uid}`).set({ id: `${W}_${u.uid}`, workspaceId: W, userId: u.uid, role: "member", email: u.email, displayName: name, status: "active", createdAt: t, updatedAt: t });
    await db.doc(`project_members/${P}_${u.uid}`).set({ id: `${P}_${u.uid}`, projectId: P, workspaceId: W, uid: u.uid, role, permissions: [], addedAt: new Date().toISOString(), addedBy: owner.uid, updatedAt: new Date().toISOString() });
  };
  await addMember(owner, "QA owner", "owner"); await addMember(m2, "Editor Two", "member"); await addMember(m3, "Editor Three", "member");
  // a workspace member who is NOT on the project must not be assigned
  await db.doc(`members/${W}_${outsider.uid}`).set({ id: `${W}_${outsider.uid}`, workspaceId: W, userId: outsider.uid, role: "member", email: outsider.email, displayName: "Not on project", status: "active", createdAt: t, updatedAt: t });

  const sent = [];
  const deps = { db, notify: async (ws, uid, key, input) => { sent.push({ ws, uid, key, ...input }); return { created: true }; }, taskLink: (id) => `/tasks/${id}/overview` };
  const G = "grp-1";
  const file = (over = {}) => ({ id: "file-v1", workspaceId: W, projectId: P, fileName: "EP 167.mp4", assetGroupId: G, versionNumber: 1, uploadedBy: { uid: owner.uid, displayName: "QA owner", photoURL: null, email: owner.email }, ...over });
  const ev = (event, f = file(), eventId = "e") => C.applyFlowEvent(deps, { event, file: f, eventId });
  const task = async (g = G) => (await db.doc(`tasks/${C.taskIdForAsset(g)}`).get()).data();
  const activity = async (g = G) => (await db.collection(`tasks/${C.taskIdForAsset(g)}/activity`).get()).docs.map((d) => d.data().message);
  const taskCount = async () => (await db.collection("tasks").where("workspaceId", "==", W).get()).size;
  const v2 = () => file({ id: "file-v2", versionNumber: 2 });
  const v3 = () => file({ id: "file-v3", versionNumber: 3 });

  check("OFF by default: an upload creates nothing", [await ev("uploaded"), await taskCount()], [null, 0]);
  await db.doc(`settings/${W}`).set({ workspaceId: W, taskDefaults: { reviewFlowAutomation: true } });

  // 1 upload -> task in Review, all PROJECT members assigned (owner first), uploader is the reporter, not notified
  const r1 = await ev("uploaded", file(), "up1");
  let tk = await task();
  check("UPLOAD: task created in Review for the asset", [r1?.created, tk?.statusId, tk?.title, tk?.sourceFileId, tk?.reviewFlow, tk?.isCompleted], [true, "review", "EP 167.mp4", "file-v1", true, false]);
  check("UPLOAD: assigned to every project member (owner first), not to non-members", [tk.assignees[0].displayName, tk.assignees.map((a) => a.displayName).sort(), tk.assignee.uid === owner.uid, tk.assignees.some((a) => a.uid === outsider.uid)], ["QA owner", ["Editor Three", "Editor Two", "QA owner"], true, false]);
  check("UPLOAD: uploader is the reporter; the others (not the uploader) are notified once", [tk.reporter.uid === owner.uid, sent.filter((s) => s.type === "task_assigned").map((s) => s.uid).sort()], [true, [m2.uid, m3.uid].sort()]);
  check("UPLOAD: activity trail explains the creation", (await activity()).some((m) => m.includes("created this task automatically")), true);

  // 2 a retried / replayed event changes nothing
  const n0 = sent.length;
  await ev("uploaded", file(), "up1");
  check("RETRY of the same upload: still one task, no duplicate notification", [await taskCount(), sent.length], [1, n0]);

  // 3 client feedback -> To Do; assignees notified
  const r3 = await ev("client_feedback", file(), "cm1");
  tk = await task();
  check("CLIENT COMMENT: Review -> Todo, assignees notified", [r3?.moved, tk.statusId, sent.filter((s) => s.title === "Feedback to address").map((s) => s.uid).sort()], [["todo"], "todo", [owner.uid, m2.uid, m3.uid].sort()]);
  const n3 = sent.length;
  check("ANOTHER comment while in Todo: no move, no notification", [(await ev("client_feedback", file(), "cm2"))?.moved, sent.length], [[], n3]);

  // 4 someone starts the fix by hand: later feedback does not pull them back
  await db.doc(`tasks/${C.taskIdForAsset(G)}`).update({ statusId: "in_progress" });
  check("IN PROGRESS by hand: a new client comment leaves it alone", [(await ev("client_feedback", file(), "cm3"))?.moved, (await task()).statusId], [[], "in_progress"]);

  // 5 new version -> Review, task follows the newest file
  const r5 = await ev("new_version", v2(), "file-v2");
  tk = await task();
  check("NEW VERSION: In Progress -> Review, task points at v2", [r5?.moved, tk.statusId, tk.sourceFileId], [["review"], "review", "file-v2"]);
  check("NEW VERSION: reason is in the activity trail", (await activity()).some((m) => m.includes("version 2 was uploaded")), true);

  // 6 changes requested then sent again
  check("CHANGES REQUESTED: Review -> Todo", [(await ev("changes_requested", v2(), "chg1"))?.moved], [["todo"]]);
  check("SENT FOR REVIEW: Todo -> Review", [(await ev("sent_for_review", v2(), "rnd2"))?.moved], [["review"]]);

  // 7 approved -> Approved -> Completed
  const r7 = await ev("approved", v2(), "appr1");
  tk = await task();
  check("APPROVED: Review -> Approved -> Completed, flagged complete", [r7?.moved, tk.statusId, tk.isCompleted], [["approved", "completed"], "completed", true]);
  const acts = await activity();
  check("APPROVED: both steps are in the trail", [acts.some((m) => m.includes('"Approved"')), acts.some((m) => m.includes('"Completed"'))], [true, true]);
  const n7 = sent.length;
  check("APPROVED again (replay): nothing changes", [(await ev("approved", v2(), "appr1"))?.moved, sent.length], [[], n7]);

  // 8 a new version after completion re-opens it
  const r8 = await ev("new_version", v3(), "file-v3");
  tk = await task();
  check("NEW VERSION after Completed: back to Review, no longer complete", [r8?.moved, tk.statusId, tk.isCompleted], [["review"], "review", false]);

  // 9 members: added later are picked up; a manual reassignment is respected
  await addMember(m4, "Editor Four", "member");
  await ev("sent_for_review", v3(), "rnd3");
  check("NEW MEMBER added to the project is assigned on the next event", (await task()).assignees.map((a) => a.displayName).sort(), ["Editor Four", "Editor Three", "Editor Two", "QA owner"]);
  const only2 = { uid: m2.uid, displayName: "Editor Two", photoURL: null, email: "" };
  await db.doc(`tasks/${C.taskIdForAsset(G)}`).update({ assignee: only2, assignees: [only2], autoAssignees: false });
  await ev("client_feedback", v3(), "cm9");
  tk = await task();
  check("MANUAL reassignment is respected (list not overwritten) while status still follows the flow", [tk.assignees.map((a) => a.displayName), tk.statusId], [["Editor Two"], "todo"]);

  // 10 events about an asset that never had a task do not invent one
  check("FEEDBACK/APPROVAL on an asset with no task: nothing created", [await ev("client_feedback", file({ assetGroupId: "grp-none" }), "x"), await ev("approved", file({ assetGroupId: "grp-none" }), "y"), await taskCount()], [null, null, 1]);

  // 11 many events at once for one asset -> exactly one task
  const race = file({ assetGroupId: "grp-race", id: "file-race" });
  await Promise.all([1, 2, 3, 4, 5].map((i) => ev("uploaded", race, `race${i}`).catch(() => null)));
  check("CONCURRENT uploads of one asset: exactly one task", (await db.collection("tasks").where("workspaceId", "==", W).where("sourceFileId", "==", "file-race").get()).size, 1);

  // 12 an archived task is never touched
  await db.doc(`tasks/${C.taskIdForAsset(G)}`).update({ isArchived: true, statusId: "todo" });
  check("ARCHIVED task is left alone", [await ev("approved", v3(), "appr9"), (await task()).statusId], [null, "todo"]);

  // 13 custom statuses
  const A2 = "grp-custom";
  const fc = () => file({ assetGroupId: A2, id: "fc1" });
  await db.doc(`settings/${W}`).set({ workspaceId: W, taskDefaults: { reviewFlowAutomation: true }, taskOptions: { statuses: [{ id: "s1", label: "To Do" }, { id: "s2", label: "In Review" }, { id: "s3", label: "Done", isCompletedStatus: true }] } });
  await ev("uploaded", fc(), "c1");
  check("CUSTOM statuses: created in 'In Review'", (await task(A2)).statusId, "s2");
  await ev("client_feedback", fc(), "c2");
  check("CUSTOM statuses: feedback -> 'To Do'", (await task(A2)).statusId, "s1");
  await ev("sent_for_review", fc(), "c3");
  const rc = await ev("approved", fc(), "c4");
  check("CUSTOM statuses: no 'Approved' stage -> goes straight to 'Done'", [rc?.moved, (await task(A2)).statusId, (await task(A2)).isCompleted], [["s3"], "s3", true]);
  await db.doc(`settings/${W}`).set({ workspaceId: W, taskDefaults: { reviewFlowAutomation: true }, taskOptions: { statuses: [{ id: "x", label: "Open" }, { id: "y", label: "Closed", isCompletedStatus: true }] } });
  check("a workspace with NO Review stage: nothing is created", [await ev("uploaded", file({ assetGroupId: "grp-norev", id: "fn" }), "n1"), await db.doc(`tasks/${C.taskIdForAsset("grp-norev")}`).get().then((d) => d.exists)], [null, false]);

  // ---------------------------------------------------------------- the video's own Status follows the task
  await db.doc(`settings/${W}`).set({ workspaceId: W, taskDefaults: { reviewFlowAutomation: true } });
  const GS = "grp-status";
  const mkFile = async (id, group, ver, extra = {}) => db.doc(`files/${id}`).set({ id, workspaceId: W, projectId: P, fileName: "EP 200.mp4", assetGroupId: group, versionNumber: ver, isLatestVersion: true, statusId: "no_status", reviewStatus: "none", stageId: "st", uploadedBy: { uid: m2.uid, displayName: "Editor Two" }, ...extra });
  const fstat = async (id) => (await db.doc(`files/${id}`).get()).data().statusId;
  await mkFile("fs1", GS, 1);
  const sf = (n, id = "fs1") => file({ id, assetGroupId: GS, versionNumber: n, fileName: "EP 200.mp4" });
  await ev("uploaded", sf(1), "s-up");
  check("STATUS mirror: upload -> the video's Status becomes 'Needs Review' (task is in Review)", [(await task(GS)).statusId, await fstat("fs1")], ["review", "needs_review"]);
  await ev("client_feedback", sf(1), "s-cm");
  check("STATUS mirror: client feedback -> task Todo AND the video 'Needs Changes'", [(await task(GS)).statusId, await fstat("fs1")], ["todo", "needs_changes"]);
  await db.doc("files/fs1").update({ statusId: "reviewing" });
  await db.doc(`tasks/${C.taskIdForAsset(GS)}`).update({ statusId: "review" });
  await ev("sent_for_review", sf(1), "s-snd");
  check("STATUS mirror: 'Reviewing' is accepted while the task is in Review (not overwritten)", await fstat("fs1"), "reviewing");
  await ev("approved", sf(1), "s-ap");
  check("STATUS mirror: approved -> task Completed AND the video 'Approved'", [(await task(GS)).statusId, await fstat("fs1")], ["completed", "approved"]);
  await db.doc("files/fs1").update({ isLatestVersion: false });
  await mkFile("fs2", GS, 2);
  await ev("new_version", sf(2, "fs2"), "s-v2");
  check("STATUS mirror: new version -> only the NEWEST version is updated ('Needs Review'); the old one stays 'Approved'", [await fstat("fs2"), await fstat("fs1")], ["needs_review", "approved"]);

  // ---------------------------------------------------------------- "new comment" notifications
  const CN = await import(pathToFileURL(`${H}/commentNotify.ts`).href);
  (await import(pathToFileURL(`${H}/firebaseAdmin.ts`).href)).setDb(db);
  await mkFile("fc1", "grp-cm", 1);
  const notes = async (u) => (await db.collection(`workspaces/${W}/notifications/${u.uid}/items`).get()).docs.map((d) => d.data());
  await CN.notifyFileComment({ workspaceId: W, projectId: P, fileId: "fc1", commentId: "c-1", authorUid: owner.uid, authorName: "QA owner", text: "Please fix the intro at 0:12" });
  const [nOwner, nM2, nM3, nOut] = [await notes(owner), await notes(m2), await notes(m3), await notes(outsider)];
  check("COMMENT: everyone on the project is told except the writer; non-members are not", [nOwner.length, nM2.length, nM3.length, nOut.length], [0, 1, 1, 0]);
  check("COMMENT: notification names the video + author, links to it, carries the file id, type file_comment, unread", [nM2[0].title, nM2[0].body.startsWith("QA owner: Please fix"), nM2[0].link.includes("/files/fc1") && nM2[0].link.includes("comment=c-1"), nM2[0].fileId, nM2[0].type, nM2[0].read], ['New comment on "EP 200.mp4"', true, true, "fc1", "file_comment", false]);
  await CN.notifyFileComment({ workspaceId: W, projectId: P, fileId: "fc1", commentId: "c-1", authorUid: owner.uid, authorName: "QA owner", text: "Please fix the intro at 0:12" });
  check("COMMENT: a replayed event does not notify twice", [(await notes(m2)).length, (await notes(m3)).length], [1, 1]);
  await CN.notifyFileComment({ workspaceId: W, projectId: P, fileId: "fc1", commentId: "c-ext", authorUid: null, authorName: "Client Rahul", text: "Logo too small", skipUids: [m2.uid] });
  check("EXTERNAL client comment: the whole team (incl. the owner) is told; the link sender (skipped) is not told twice", [(await notes(owner)).length, (await notes(m3)).length, (await notes(m2)).length], [1, 2, 1]);
  await mkFile("fc2", "grp-cm2", 1, { uploadedBy: { uid: outsider.uid, displayName: "Not on project" } });
  await CN.notifyFileComment({ workspaceId: W, projectId: P, fileId: "fc2", commentId: "c-2", authorUid: owner.uid, authorName: "QA owner", text: "hi" });
  check("COMMENT: an uploader who is no longer on the project is not told", (await notes(outsider)).length, 0);
  const before = (await notes(m3)).length;
  await CN.notifyFileComment({ workspaceId: W, projectId: "other-project", fileId: "fc1", commentId: "c-x", authorUid: owner.uid, authorName: "x", text: "x" });
  check("COMMENT: a file from another project is never announced", (await notes(m3)).length, before);

  console.log(state.failed ? `\n${state.failed} FAILED` : "\nALL PASSED");
  for (const d of (await db.collection("tasks").where("workspaceId", "==", W).get()).docs) await db.recursiveDelete(d.ref);
  await purge(); process.exit(state.failed ? 1 : 0);
})().catch(async (e) => { console.error(String(e.stack || e.message).slice(0, 1200)); try { await purge(); } catch {} process.exit(1); });
