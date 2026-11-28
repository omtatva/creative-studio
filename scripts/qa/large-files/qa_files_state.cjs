// READ-ONLY: which QA files exist in the Feedo Integration TEST project (records + storage objects)? Investigates a missing QA record.
const { db, bucket } = require("./qalib.cjs");
(async () => {
  const W = "F6NLL0lFkM40RNhJQUu4", P = "Q9oxDTWRFMWWe74rgLNY";
  const recs = await db.collection("files").where("projectId", "==", P).get();
  console.log(`file records in project ${P}: ${recs.size}`);
  for (const d of recs.docs) { const f = d.data(); console.log(`  ${d.id} ${f.fileName} ${f.sizeBytes} B created=${f.createdAt?._seconds ? new Date(f.createdAt._seconds * 1000).toISOString() : f.createdAt} processing=${f.processing?.status ?? null}`); }
  for (const id of ["lYv8l1J9N63Q3xJAtIOj", "2MRpLxmPUAUzMmFXg8k5", "1fjWL3lQKqimciBid5tp"]) {
    const [files] = await bucket.getFiles({ prefix: `workspaces/${W}/projects/${P}/files/${id}/` });
    console.log(`objects under files/${id}/: ${JSON.stringify(files.map((f) => `${f.name.split(`/files/${id}/`)[1]} (${f.metadata.size} B, updated ${f.metadata.updated})`))}`);
  }
  // activity / audit trail for deletions in this workspace (if any)
  const acts = await db.collection(`workspaces/${W}/activity_logs`).orderBy("createdAt", "desc").limit(15).get().catch(() => ({ docs: [] }));
  for (const d of acts.docs) { const a = d.data(); if (/delet|FEEDO-QA|remov/i.test(JSON.stringify(a))) console.log(`  activity: ${a.createdAt?._seconds ? new Date(a.createdAt._seconds * 1000).toISOString() : a.createdAt} ${a.actorName}: ${a.action}`); }
  process.exit(0);
})();
