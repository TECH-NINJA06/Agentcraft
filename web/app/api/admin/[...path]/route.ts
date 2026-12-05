import { NextRequest, NextResponse } from "next/server";

const ADMIN_API_URL = process.env.ARENA_ADMIN_API_URL ?? "http://127.0.0.1:8001";

// Only ever forwards the token the operator typed in. The server's own token is never added here:
// that would give admin rights to anyone who can open this website.

async function proxy(
  req: NextRequest,
  context: { params: Promise<{ path: string[] }> }
) {
  const { path } = await context.params;
  const search = req.nextUrl.search;
  const target = `${ADMIN_API_URL}/v1/admin/${path.join("/")}${search}`;

  const token = req.headers.get("x-admin-token");
  if (!token) {
    return NextResponse.json({ detail: "admin token required" }, { status: 401 });
  }
  const headers: Record<string, string> = {
    "X-Admin-Token": token,
  };
  const contentType = req.headers.get("content-type");
  if (contentType) {
    headers["Content-Type"] = contentType;
  }

  const init: RequestInit = {
    method: req.method,
    headers,
    cache: "no-store",
  };

  if (req.method !== "GET" && req.method !== "HEAD") {
    init.body = await req.text();
  }

  try {
    const upstream = await fetch(target, init);
    const body = await upstream.text();
    return new NextResponse(body, {
      status: upstream.status,
      headers: {
        "Content-Type": upstream.headers.get("content-type") ?? "application/json",
      },
    });
  } catch (err) {
    return NextResponse.json(
      { detail: `Admin API unreachable at ${ADMIN_API_URL}: ${String(err)}` },
      { status: 502 }
    );
  }
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ path: string[] }> }
) {
  return proxy(req, context);
}

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ path: string[] }> }
) {
  return proxy(req, context);
}