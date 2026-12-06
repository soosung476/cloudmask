import { NextRequest, NextResponse } from "next/server";

export const dynamic = "force-dynamic";

const BACKEND_URL = (process.env.BACKEND_INTERNAL_URL || "http://127.0.0.1:8000").replace(/\/$/, "");

async function proxyToBackend(
  req: NextRequest,
  context: { params: Promise<{ path: string[] }> }
): Promise<NextResponse> {
  const { path } = await context.params;
  const search = req.nextUrl.search || "";
  const targetUrl = `${BACKEND_URL}/api/${path.join("/")}${search}`;

  const forwardHeaders = new Headers();
  const passThrough = ["authorization", "content-type", "x-device-token", "accept"];
  for (const key of passThrough) {
    const val = req.headers.get(key);
    if (val) forwardHeaders.set(key, val);
  }

  const init: RequestInit = {
    method: req.method,
    headers: forwardHeaders,
    cache: "no-store",
  };

  if (req.method !== "GET" && req.method !== "HEAD") {
    const bodyBuf = await req.arrayBuffer();
    if (bodyBuf.byteLength > 0) {
      init.body = bodyBuf;
    }
  }

  const upstream = await fetch(targetUrl, init);
  const resHeaders = new Headers();
  const contentType = upstream.headers.get("content-type");
  if (contentType) resHeaders.set("content-type", contentType);

  if (upstream.status === 204) {
    return new NextResponse(null, { status: 204, headers: resHeaders });
  }

  const resBuf = await upstream.arrayBuffer();
  return new NextResponse(resBuf, { status: upstream.status, headers: resHeaders });
}

export const GET = proxyToBackend;
export const POST = proxyToBackend;
export const PATCH = proxyToBackend;
export const PUT = proxyToBackend;
export const DELETE = proxyToBackend;
