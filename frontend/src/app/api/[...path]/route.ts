import { NextRequest, NextResponse } from "next/server";

export const dynamic = "force-dynamic";

const BACKEND_URL = (process.env.BACKEND_INTERNAL_URL || "http://127.0.0.1:8000").replace(/\/$/, "");
const UPSTREAM_TIMEOUT_MS = 15000;

const REQUEST_PASSTHROUGH = [
  "authorization",
  "content-type",
  "x-device-token",
  "accept",
  "accept-language",
  "cookie",
  "user-agent",
];

const RESPONSE_PASSTHROUGH = ["content-type", "cache-control", "retry-after", "www-authenticate"];

function errorJson(status: number, detail: string, code: string) {
  return NextResponse.json(
    { detail, code },
    { status, headers: { "cache-control": "no-store" } }
  );
}

async function proxyToBackend(
  req: NextRequest,
  context: { params: Promise<{ path: string[] }> }
): Promise<NextResponse> {
  const { path } = await context.params;
  const safePath = path.map((seg) => encodeURIComponent(seg)).join("/");
  const targetUrl = `${BACKEND_URL}/api/${safePath}${req.nextUrl.search || ""}`;

  const forwardHeaders = new Headers();
  for (const key of REQUEST_PASSTHROUGH) {
    const val = req.headers.get(key);
    if (val) forwardHeaders.set(key, val);
  }
  // Let the backend know the original client/proto (secure cookies, rate limiting, audit logs).
  const clientIp = req.headers.get("x-forwarded-for") ?? req.headers.get("x-real-ip");
  if (clientIp) forwardHeaders.set("x-forwarded-for", clientIp);
  forwardHeaders.set("x-forwarded-proto", req.nextUrl.protocol.replace(":", ""));
  forwardHeaders.set("x-forwarded-host", req.headers.get("host") ?? req.nextUrl.host);

  const init: RequestInit = {
    method: req.method,
    headers: forwardHeaders,
    cache: "no-store",
    // Follow FastAPI slash redirects server-side: a 307 Location would point at the internal host.
    redirect: "follow",
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  };

  if (req.method !== "GET" && req.method !== "HEAD") {
    try {
      const bodyBuf = await req.arrayBuffer();
      if (bodyBuf.byteLength > 0) init.body = bodyBuf;
    } catch {
      return errorJson(400, "요청 본문을 읽지 못했습니다.", "bad_request_body");
    }
  }

  let upstream: Response;
  try {
    upstream = await fetch(targetUrl, init);
  } catch (err) {
    const timedOut = err instanceof DOMException && (err.name === "TimeoutError" || err.name === "AbortError");
    return errorJson(
      timedOut ? 504 : 502,
      timedOut
        ? "백엔드 서버 응답이 지연되고 있습니다. 잠시 후 다시 시도해 주세요."
        : "백엔드 서버에 연결할 수 없습니다. 잠시 후 다시 시도해 주세요.",
      timedOut ? "upstream_timeout" : "upstream_unavailable"
    );
  }

  const resHeaders = new Headers();
  for (const key of RESPONSE_PASSTHROUGH) {
    const val = upstream.headers.get(key);
    if (val) resHeaders.set(key, val);
  }
  // Forward every Set-Cookie individually (HttpOnly refresh token); a plain get() would
  // comma-join them into one invalid header.
  for (const cookie of upstream.headers.getSetCookie()) {
    resHeaders.append("set-cookie", cookie);
  }
  if (!resHeaders.has("cache-control")) resHeaders.set("cache-control", "no-store");

  if (upstream.status === 204 || upstream.status === 304 || req.method === "HEAD") {
    return new NextResponse(null, { status: upstream.status, headers: resHeaders });
  }

  try {
    const resBuf = await upstream.arrayBuffer();
    return new NextResponse(resBuf, { status: upstream.status, headers: resHeaders });
  } catch {
    return errorJson(502, "백엔드 응답을 읽는 중 연결이 끊어졌습니다.", "upstream_body_error");
  }
}

export const GET = proxyToBackend;
export const HEAD = proxyToBackend;
export const POST = proxyToBackend;
export const PATCH = proxyToBackend;
export const PUT = proxyToBackend;
export const DELETE = proxyToBackend;
