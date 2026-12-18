import { NextRequest, NextResponse } from "next/server";
import { verifyRequestAuth, AuthVerificationError } from "@/lib/server/firebaseAdmin";
import { disconnectDrive, driveConnectionEmail } from "@/lib/server/driveConnection";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function authed(request: NextRequest): Promise<{ uid: string } | NextResponse> {
  try {
    return await verifyRequestAuth(request);
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Authentication failed." }, { status: err instanceof AuthVerificationError ? err.status : 401 });
  }
}

/** GET -> whether the CALLING user has connected their Google Drive, and which Google account. Never any token. */
export async function GET(request: NextRequest) {
  const a = await authed(request);
  if (a instanceof NextResponse) return a;
  const email = await driveConnectionEmail(a.uid);
  return NextResponse.json({ connected: email !== null, email }, { headers: { "Cache-Control": "no-store" } });
}

/** DELETE -> disconnects the calling user's own Drive. */
export async function DELETE(request: NextRequest) {
  const a = await authed(request);
  if (a instanceof NextResponse) return a;
  await disconnectDrive(a.uid);
  return NextResponse.json({ success: true });
}
