import { NextRequest, NextResponse } from "next/server";

export const dynamic = "force-dynamic";

const BACKEND_URL = (process.env.BACKEND_INTERNAL_URL || "http://127.0.0.1:8000").replace(/\/$/, "");

export async function GET(
  _: NextRequest,
  context: { params: Promise<{ path: string[] }> }
): Promise<NextResponse> {
  const { path } = await context.params;
  const upstream = await fetch(`${BACKEND_URL}/uploads/${path.join("/")}`, { cache: "no-store" });
  const headers = new Headers();
  const ct = upstream.headers.get("content-type");
  if (ct) headers.set("content-type", ct);
  const buf = await upstream.arrayBuffer();
  return new NextResponse(buf, { status: upstream.status, headers });
}
