import { NextResponse } from "next/server";
import { COOKIE, cleanName, clientIp, makeSession, passcodeMatches } from "@/lib/auth";
import { getStore } from "@/lib/store";
import { LIMITS } from "@/lib/types";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const body = (await request.json().catch(() => null)) as { name?: unknown; passcode?: unknown } | null;
  const name = cleanName(body?.name);
  const passcode = typeof body?.passcode === "string" ? body.passcode : "";
  if (!name) return NextResponse.json({ error: "Enter your name." }, { status: 400 });

  const store = getStore();
  const ip = clientIp(request);
  if ((await store.failedLogins(ip)) >= LIMITS.failedLoginsMax) {
    return NextResponse.json({ error: "Too many wrong passcodes. Try again in 10 minutes." }, { status: 429 });
  }
  if (!passcodeMatches(passcode)) {
    await store.failedLogin(ip);
    return NextResponse.json({ error: "That passcode is wrong." }, { status: 401 });
  }

  const session = makeSession(name);
  const response = NextResponse.json({ name });
  response.cookies.set(COOKIE, session.value, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: session.maxAge,
  });
  return response;
}

export async function DELETE() {
  const response = NextResponse.json({ ok: true });
  response.cookies.delete(COOKIE);
  return response;
}
