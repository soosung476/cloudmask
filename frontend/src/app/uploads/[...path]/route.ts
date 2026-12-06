import { NextRequest, NextResponse } from "next/server";

export const dynamic = "force-dynamic";

const BACKEND_URL = (process.env.BACKEND_INTERNAL_URL || "http://127.0.0.1:8000").replace(/\/$/, "");
const UPSTREAM_TIMEOUT_MS = 15000;

export async function GET(
  _: NextRequest,
  context: { params: Promise<{ path: string[] }> }
): Promise<NextResponse> {
  const { path } = await context.params;
  if (path.some((seg) => seg === ".." || seg === "." || seg.includes("\\"))) {
    return NextResponse.json({ detail: "잘못된 경로입니다." }, { status: 400 });
  }
  const safePath = path.map((seg) => encodeURIComponent(seg)).join("/");

  let upstream: Response;
  try {
    upstream = await fetch(`${BACKEND_URL}/uploads/${safePath}`, {
      cache: "no-store",
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch {
    return NextResponse.json(
      { detail: "업로드 파일 서버에 연결할 수 없습니다.", code: "upstream_unavailable" },
      { status: 502, headers: { "cache-control": "no-store" } }
    );
  }

  const headers = new Headers();
  headers.set("x-content-type-options", "nosniff");
  const ct = upstream.headers.get("content-type");
  if (ct) headers.set("content-type", ct);
  // User-uploaded SVG logos must never execute script when opened directly.
  headers.set("content-security-policy", "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox");
  const etag = upstream.headers.get("etag");
  if (etag) headers.set("etag", etag);
  const lastModified = upstream.headers.get("last-modified");
  if (lastModified) headers.set("last-modified", lastModified);
  headers.set("cache-control", upstream.ok ? "public, max-age=3600" : "no-store");

  try {
    const buf = await upstream.arrayBuffer();
    return new NextResponse(buf, { status: upstream.status, headers });
  } catch {
    return NextResponse.json(
      { detail: "업로드 파일을 읽는 중 연결이 끊어졌습니다.", code: "upstream_body_error" },
      { status: 502, headers: { "cache-control": "no-store" } }
    );
  }
}
