import { isSupabaseConfigured, supabase } from "../lib/initSupabase";

export interface AppUserSession {
  user: {
    id: string;
    email?: string;
    user_metadata: {
      userName?: string;
      userColor?: string;
      isGuest?: boolean;
    };
  };
  access_token?: string;
  guestToken?: string;
}

const GUEST_STORAGE_KEY = "collabboard_guest_session";

// Retrieve stored server-signed guest token
export const getGuestToken = (): string | null => {
  if (typeof window === "undefined") return null;
  const stored = localStorage.getItem(GUEST_STORAGE_KEY);
  if (!stored) return null;
  try {
    const session = JSON.parse(stored);
    return typeof session?.guestToken === "string" && session.guestToken
      ? session.guestToken
      : null;
  } catch {
    return null;
  }
};

/**
 * Builds authentication headers for server API calls:
 * - Registered Supabase users: sends `Authorization: Bearer <access_token>`.
 * - Guest users: sends `x-guest-token: <signed_guest_token>`.
 * Never places sensitive tokens in URL query parameters.
 */
export const getAuthHeaders = async (): Promise<Record<string, string>> => {
  if (isSupabaseConfigured) {
    try {
      const { data, error } = await supabase.auth.getSession();
      const accessToken = !error ? data?.session?.access_token : null;
      if (accessToken) {
        return { Authorization: `Bearer ${accessToken}` };
      }
    } catch (err) {
      console.warn("Supabase auth session read failed:", err);
    }
  }

  const guestToken = getGuestToken();
  if (guestToken) {
    return { "x-guest-token": guestToken };
  }

  return {};
};

/**
 * Read-only session lookup for passive surfaces (e.g. landing page).
 * Returns an existing Supabase session or a valid server-signed guest session
 * without minting a new guest token or mutating localStorage.
 */
export const getExistingUserSession = async (): Promise<AppUserSession | null> => {
  if (isSupabaseConfigured) {
    try {
      const { data, error } = await supabase.auth.getSession();
      if (!error && data?.session?.user) {
        return {
          user: data.session.user as unknown as AppUserSession["user"],
          access_token: data.session.access_token,
        };
      }
    } catch (err) {
      console.warn("Supabase auth getSession check failed:", err);
    }
  }

  if (typeof window !== "undefined") {
    try {
      const stored = localStorage.getItem(GUEST_STORAGE_KEY);
      if (!stored) return null;
      const parsed = JSON.parse(stored) as AppUserSession;
      if (
        typeof parsed?.guestToken === "string" &&
        parsed.guestToken.length > 0 &&
        typeof parsed?.user?.id === "string" &&
        parsed.user.id.length > 0
      ) {
        return parsed;
      }
    } catch {
      return null;
    }
  }

  return null;
};

// Retrieve current session (Supabase or server-signed Guest session)
export const getUserSession = async (): Promise<AppUserSession | null> => {
  if (isSupabaseConfigured) {
    try {
      const { data, error } = await supabase.auth.getSession();
      if (!error && data?.session?.user) {
        return {
          user: data.session.user as unknown as AppUserSession["user"],
          access_token: data.session.access_token,
        };
      }
    } catch (err) {
      console.warn("Supabase auth getSession check failed:", err);
    }
  }

  let preferredName: string | undefined;
  let preferredColor: string | undefined;

  // Check local guest session only if it carries a server-signed guestToken
  if (typeof window !== "undefined") {
    const stored = localStorage.getItem(GUEST_STORAGE_KEY);
    if (stored) {
      try {
        const parsed = JSON.parse(stored) as AppUserSession;
        if (parsed?.guestToken && parsed?.user?.id) {
          return parsed;
        }
        // Preserve display preferences while upgrading legacy unsigned session
        preferredName = parsed?.user?.user_metadata?.userName;
        preferredColor = parsed?.user?.user_metadata?.userColor;
        localStorage.removeItem(GUEST_STORAGE_KEY);
      } catch {
        localStorage.removeItem(GUEST_STORAGE_KEY);
      }
    }
  }

  // Acquire server-signed guest identity if not present or legacy unsigned
  try {
    return await createGuestSession(preferredName, preferredColor);
  } catch (err) {
    console.warn("Could not acquire server-signed guest token:", err);
    return null;
  }
};

/**
 * Creates a server-signed guest session. Must be awaited before navigating or
 * calling authenticated API routes so requests never race with an unsigned session.
 */
export const createGuestSession = async (
  name?: string,
  preferredColor?: string
): Promise<AppUserSession> => {
  const res = await fetch("/api/auth/guest-session", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      preferredName: name?.trim() || undefined,
      preferredColor: preferredColor || undefined,
    }),
  });

  if (!res.ok) {
    const errorData = await res.json().catch(() => ({}));
    throw new Error(
      typeof errorData?.message === "string" && errorData.message
        ? errorData.message
        : "Failed to create guest session"
    );
  }

  const serverSession = (await res.json()) as AppUserSession;
  if (!serverSession?.guestToken || !serverSession?.user?.id) {
    throw new Error("Server returned an invalid guest session");
  }

  if (typeof window !== "undefined") {
    localStorage.setItem(GUEST_STORAGE_KEY, JSON.stringify(serverSession));
  }

  return serverSession;
};

// Sign out
export const signOutUser = async (): Promise<void> => {
  if (isSupabaseConfigured) {
    try {
      await supabase.auth.signOut();
    } catch (err) {
      console.error("Error signing out from Supabase:", err);
    }
  }
  if (typeof window !== "undefined") {
    localStorage.removeItem(GUEST_STORAGE_KEY);
  }
};

// Fetch user profile by ID (calls authenticated server profile route)
export const fetchUserById = async (userId: string) => {
  if (typeof window !== "undefined") {
    try {
      const authHeaders = await getAuthHeaders();
      const res = await fetch(`/api/user/profile?userId=${encodeURIComponent(userId)}`, {
        headers: {
          ...authHeaders,
        },
      });
      if (res.ok) {
        const data = await res.json();
        if (data?.user) {
          return { user: data.user };
        }
      }
    } catch {
      // fallback to client-side cache
    }
  }

  // Check if it's the current user or guest in localStorage
  if (typeof window !== "undefined") {
    const current = localStorage.getItem(GUEST_STORAGE_KEY);
    if (current) {
      try {
        const parsed = JSON.parse(current);
        if (parsed.user.id === userId) {
          return { user: parsed.user };
        }
      } catch {
        // ignore
      }
    }

    // Check cached user colors/names
    const registryKey = `collabboard_user_${userId}`;
    const cached = localStorage.getItem(registryKey);
    if (cached) {
      try {
        return { user: JSON.parse(cached) };
      } catch {
        // ignore
      }
    }
  }

  return {
    user: {
      id: userId,
      user_metadata: {
        userName: `User_${userId.slice(0, 4)}`,
        userColor: "#3b82f6",
      },
    },
  };
};

// Register user profile info in local cache for cursor rendering
export const registerUserInRegistry = (userId: string, userName: string, userColor: string) => {
  if (typeof window !== "undefined") {
    const registryKey = `collabboard_user_${userId}`;
    localStorage.setItem(
      registryKey,
      JSON.stringify({
        id: userId,
        user_metadata: { userName, userColor },
      })
    );
  }
};

// Generate Stream video token via backend route with room authorization & access ticket
export const generateUserVideoToken = async (
  userId: string,
  roomId?: string,
  accessTicket?: string | null
) => {
  // Skip server token API for local-only demo/legacy rooms (avoids unnecessary 400 errors)
  if (!roomId || roomId === "demo-room-101" || roomId.startsWith("room_")) {
    return { token: null, username: userId, isConfigured: false };
  }

  try {
    const authHeaders = await getAuthHeaders();
    const res = await fetch("/api/generate-user-video-instance", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...authHeaders,
        ...(accessTicket ? { "x-access-ticket": accessTicket } : {}),
      },
      body: JSON.stringify({ userId, roomId }),
    });

    if (!res.ok) {
      const errorText = await res.text();
      console.warn("Video token API responded with error:", errorText);
      return { token: null, username: userId };
    }

    const data = await res.json();
    return data;
  } catch (error) {
    console.error("Failed to generate user video token:", error);
    return { token: null, username: userId };
  }
};
