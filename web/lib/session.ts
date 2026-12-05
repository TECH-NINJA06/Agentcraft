"use client";

import { useCallback, useEffect, useState } from "react";
import { API_URL } from "./api";

export const TOKEN_STORAGE_KEY = "arena_user_token";
/** Where to go after GitHub sends the user back to /portal. */
export const AFTER_LOGIN_KEY = "arena_after_login";
export const GITHUB_CLIENT_ID = process.env.NEXT_PUBLIC_GITHUB_CLIENT_ID ?? "";

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/** fetch against the platform API; throws ApiError with the server's own message. */
export async function api<T = unknown>(path: string, token: string | null, init: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string>) };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (init.body) headers["Content-Type"] = "application/json";
  const res = await fetch(`${API_URL}${path}`, { ...init, headers, cache: "no-store" });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const detail = typeof data.detail === "string" ? data.detail : `HTTP ${res.status}`;
    throw new ApiError(res.status, detail);
  }
  return data as T;
}

/** The signed-in user's token, shared with the Team Portal through localStorage. */
export function useSession() {
  const [token, setToken] = useState<string | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    // localStorage only exists in the browser, so the token is read after the first render.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setToken(localStorage.getItem(TOKEN_STORAGE_KEY));
    setReady(true);
  }, []);

  const signIn = useCallback(async (code: string) => {
    const data = await api<{ token: string }>("/v1/auth/github", null, {
      method: "POST",
      body: JSON.stringify({ code }),
    });
    localStorage.setItem(TOKEN_STORAGE_KEY, data.token);
    setToken(data.token);
    return data.token;
  }, []);

  const signOut = useCallback(() => {
    localStorage.removeItem(TOKEN_STORAGE_KEY);
    setToken(null);
  }, []);

  return { token, ready, signIn, signOut };
}

/** Send the user to GitHub, and back to `returnTo` afterwards. */
export function githubLogin(returnTo: string) {
  localStorage.setItem(AFTER_LOGIN_KEY, returnTo);
  window.location.href = `https://github.com/login/oauth/authorize?client_id=${GITHUB_CLIENT_ID}&scope=user:email`;
}
