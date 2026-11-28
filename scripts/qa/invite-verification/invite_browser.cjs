// Support for the REAL-BROWSER test of the invite verification card. Everything it creates is disposable and prefixed `qa-browser-invite-`:
//   node invite_browser.cjs setup     -> an owner, a disposable workspace + a decoy workspace, and a pending VIEWER invitation for a throwaway e-mail (state in invite_browser_state.json)
//   node invite_browser.cjs status    -> what exists now for the throwaway account (Auth record, memberships in EVERY workspace, invitation state)
//   node invite_browser.cjs link      -> a real Firebase verification link for the throwaway account (what the e-mail would contain)
//   node invite_browser.cjs cleanup   -> removes ONLY the disposable accounts/workspaces/invitation created here (refuses anything not prefixed)
const { db, state, mkUser, mkWorkspace, purge, now, crypto, RUN } = require("../large-files/qalib.cjs");
const path = require("path"), fs = require("fs");
const adminAuth = require(path.resolve(__dirname, "../../../node_modules/firebase-admin/lib/auth/index.js")).getAuth();
const STATE = path.join(__dirname, "invite_browser_state.json");
const PREFIX = "qa-browser-invite-";

(async () => {
  const cmd = process.argv[2];
  if (cmd === "setup") {
    const owner = await mkUser("owner"), owner2 = await mkUser("owner2");
    const { W } = await mkWorkspace("browser-inv", owner);
    const { W: W2 } = await mkWorkspace("browser-decoy", owner2);
    const email = `${PREFIX}${RUN}@example.com`;
    const inviteId = `${PREFIX}${RUN}`;
    await db.doc(`workspace_invites/${inviteId}`).set({ id: inviteId, workspaceId: W, workspaceName: "QA Invite Test Workspace", email, role: "viewer", invitedBy: owner.uid, invitedByName: "QA Owner", status: "pending", expiresAt: new Date(Date.now() + 2 * 864e5).toISOString(), createdAt: now(), updatedAt: now() });
    fs.writeFileSync(STATE, JSON.stringify({ W, W2, inviteId, email, uids: [owner.uid, owner2.uid] }, null, 1));
    console.log(JSON.stringify({ inviteId, email, invitedRole: "viewer", inviteWorkspace: W, decoyWorkspace: W2 }));
    process.exit(0);
  }
  const s = JSON.parse(fs.readFileSync(STATE, "utf8"));
  if (cmd === "status") {
    let u = null; try { u = await adminAuth.getUserByEmail(s.email); } catch { /* not created yet */ }
    const out = { throwawayExists: !!u, emailVerified: u?.emailVerified ?? null, providers: u?.providerData.map((p) => p.providerId) ?? [], memberships: [], invite: (await db.doc(`workspace_invites/${s.inviteId}`).get()).data()?.status };
    if (u) for (const w of [s.W, s.W2]) { const m = await db.doc(`members/${w}_${u.uid}`).get(); out.memberships.push({ workspace: w === s.W ? "invited" : "decoy", exists: m.exists, role: m.data()?.role ?? null, status: m.data()?.status ?? null }); }
    if (u) out.anyOtherMembership = (await db.collection("members").where("userId", "==", u.uid).get()).docs.map((d) => d.data().workspaceId).filter((w) => w !== s.W);
    console.log(JSON.stringify(out, null, 1)); process.exit(0);
  }
  if (cmd === "link") {
    const link = await adminAuth.generateEmailVerificationLink(s.email);
    console.log(link); process.exit(0);
  }
  if (cmd === "cleanup") {
    if (!s.email.startsWith(PREFIX) || !s.inviteId.startsWith(PREFIX)) throw new Error("refusing: not a disposable account");
    try { const u = await adminAuth.getUserByEmail(s.email); await db.doc(`users/${u.uid}`).delete().catch(() => undefined); for (const d of (await db.collection("members").where("userId", "==", u.uid).get()).docs) if (d.data().workspaceId === s.W || d.data().workspaceId === s.W2) await d.ref.delete(); await adminAuth.deleteUser(u.uid); console.log("deleted throwaway account"); } catch (e) { console.log("throwaway account:", e.code || e.message); }
    await db.doc(`workspace_invites/${s.inviteId}`).delete().catch(() => undefined);
    state.workspaces.push(s.W, s.W2); state.users.push(...s.uids);
    await purge(); fs.unlinkSync(STATE); process.exit(0);
  }
})().catch((e) => { console.error(String(e.stack || e.message).slice(0, 500)); process.exit(1); });
