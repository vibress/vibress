"use client";

import { useEffect, useState } from "react";

export interface HeaderMember {
  id: string;
  email: string;
  name: string | null;
  avatar?: string | null;
  avatarUrl?: string;
}

export const MEMBER_AUTH_CHANGED_EVENT = "vibress:member-auth-changed";

let cachedMember: HeaderMember | null | undefined = undefined;
let inFlightSession: Promise<HeaderMember | null> | null = null;
// Bumped on every invalidation so a stale in-flight response can never
// overwrite the cache after a login/logout change.
let sessionGeneration = 0;
const sessionListeners = new Set<(member: HeaderMember | null) => void>();

function fetchMemberSession(): Promise<HeaderMember | null> {
  if (cachedMember !== undefined) {
    return Promise.resolve(cachedMember);
  }
  if (inFlightSession) {
    return inFlightSession;
  }

  const generation = sessionGeneration;
  const request = fetch("/api/members/v1/session", {
    credentials: "include",
  })
    .then(async (res) => {
      if (!res.ok) return null;
      const data = (await res.json()) as {
        authenticated?: boolean;
        member?: HeaderMember | null;
      } | null;
      const nextMember =
        data?.authenticated && data?.member ? data.member : null;
      if (generation === sessionGeneration) {
        cachedMember = nextMember;
      }
      return nextMember;
    })
    .catch(() => {
      // signed out / offline: keep signed-out UI
      return null;
    })
    .finally(() => {
      if (inFlightSession === request) {
        inFlightSession = null;
      }
    });

  inFlightSession = request;
  return request;
}

/**
 * Clears the cached member session and refreshes any mounted `useMember` subscribers.
 */
export function invalidateMemberSession(): void {
  const generation = ++sessionGeneration;
  cachedMember = undefined;
  inFlightSession = null;
  if (sessionListeners.size > 0) {
    void fetchMemberSession().then((member) => {
      if (generation !== sessionGeneration) return;
      sessionListeners.forEach((listener) => {
        listener(member);
      });
    });
  }
}

const handleAuthChanged = () => {
  invalidateMemberSession();
};

/**
 * Resolves the signed-in member from the session cookie.
 * Returns `null` while loading or when signed out, so SSR markup matches the signed-out state.
 * Deduplicates concurrent and repeated client fetches across components on the same page.
 */
export function useMember(): HeaderMember | null {
  const [member, setMember] = useState<HeaderMember | null>(
    () => cachedMember ?? null,
  );

  useEffect(() => {
    let active = true;
    const listener = (next: HeaderMember | null) => {
      if (active) setMember(next);
    };
    const wasEmpty = sessionListeners.size === 0;
    sessionListeners.add(listener);

    if (wasEmpty && typeof window !== "undefined") {
      window.addEventListener(MEMBER_AUTH_CHANGED_EVENT, handleAuthChanged);
    }

    const generation = sessionGeneration;
    void fetchMemberSession().then((resolved) => {
      if (active && generation === sessionGeneration) setMember(resolved);
    });

    return () => {
      active = false;
      sessionListeners.delete(listener);
      if (sessionListeners.size === 0 && typeof window !== "undefined") {
        window.removeEventListener(
          MEMBER_AUTH_CHANGED_EVENT,
          handleAuthChanged,
        );
      }
    };
  }, []);

  return member;
}
