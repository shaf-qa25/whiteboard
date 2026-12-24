import { isSupabaseConfigured, supabase } from "../lib/initSupabase";
import { getAuthHeaders } from "./user.service";

export const DRAWING_ROOM_TABLE = "drawing-rooms";
export const DEMO_ROOM_ID = "demo-room-101";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface DrawingRoom {
  id: string;
  name: string;
  owner: string;
  isPublic: boolean;
  isPasswordProtected?: boolean;
  drawing?: string | null;
  created_at: string;
  updated_at?: string;
  // NOTE: Password fields are never exposed to the client
}

export interface FetchRoomResult {
  room: DrawingRoom | null;
  isPrivateForbidden?: boolean;
  isPasswordProtected?: boolean;
}

const LOCAL_ROOMS_KEY = "collabboard_local_rooms";

const isLocalOnlyRoomId = (id: string): boolean => {
  return id === DEMO_ROOM_ID || id.startsWith("room_");
};

const getLocalRooms = (): DrawingRoom[] => {
  if (typeof window === "undefined") return [];
  const stored = localStorage.getItem(LOCAL_ROOMS_KEY);
  if (!stored) {
    const sample: DrawingRoom = {
      id: DEMO_ROOM_ID,
      name: "Team Brainstorming & Architecture",
      owner: "system",
      isPublic: true,
      isPasswordProtected: false,
      created_at: new Date().toISOString(),
      drawing: null,
    };
    localStorage.setItem(LOCAL_ROOMS_KEY, JSON.stringify([sample]));
    return [sample];
  }
  try {
    return JSON.parse(stored);
  } catch {
    return [];
  }
};

const saveLocalRooms = (rooms: DrawingRoom[]) => {
  if (typeof window !== "undefined") {
    localStorage.setItem(LOCAL_ROOMS_KEY, JSON.stringify(rooms));
  }
};

/**
 * Creates a drawing room via the secure server-side API (with bcrypt password hashing).
 * Never silently swallows server errors into fake local-only rooms.
 */
export const createDrawingRoom = async (
  name: string,
  userId: string,
  isPublic: boolean = true,
  password?: string
): Promise<DrawingRoom[] | null> => {
  if (typeof window !== "undefined") {
    const authHeaders = await getAuthHeaders();
    const res = await fetch("/api/room/create", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...authHeaders,
      },
      body: JSON.stringify({ name, userId, isPublic, password }),
    });

    if (!res.ok) {
      const errorData = await res.json().catch(() => ({}));
      throw new Error(
        typeof errorData?.message === "string" && errorData.message
          ? errorData.message
          : "Failed to create room"
      );
    }

    const data = await res.json();
    if (!data?.room) {
      throw new Error("Server did not return the created room");
    }

    const rooms = getLocalRooms();
    rooms.unshift(data.room);
    saveLocalRooms(rooms);
    return [data.room];
  }

  return null;
};

/**
 * Fetches user drawing rooms with sanitized fields (omits password)
 */
export const fetchUserDrawingRooms = async (userId: string): Promise<DrawingRoom[]> => {
  if (isSupabaseConfigured) {
    try {
      const { data, error } = await supabase
        .from(DRAWING_ROOM_TABLE)
        .select("id, name, owner, isPublic, isPasswordProtected, created_at, updated_at")
        .eq("owner", userId)
        .order("created_at", { ascending: false });

      if (!error && data) {
        // Merge with local rooms created on this device (so guest-created private rooms appear in their own dashboard)
        const localRooms = getLocalRooms().filter((r) => r.owner === userId);
        const map = new Map<string, DrawingRoom>();
        (data as DrawingRoom[]).forEach((r) => map.set(r.id, r));
        localRooms.forEach((r) => {
          if (!map.has(r.id)) {
            map.set(r.id, r);
          }
        });
        return Array.from(map.values());
      }
    } catch (err) {
      console.warn("Supabase fetchUserDrawingRooms error:", err);
    }
  }

  const rooms = getLocalRooms();
  return rooms.filter((r) => r.owner === userId || r.owner === "system");
};

/**
 * Fetches public drawing rooms with sanitized fields (omits password)
 */
export const fetchPublicDrawingRooms = async (): Promise<DrawingRoom[]> => {
  if (isSupabaseConfigured) {
    try {
      const { data, error } = await supabase
        .from(DRAWING_ROOM_TABLE)
        .select("id, name, owner, isPublic, isPasswordProtected, created_at, updated_at")
        .eq("isPublic", true)
        .order("created_at", { ascending: false });

      if (!error && data) {
        return data as DrawingRoom[];
      }
    } catch (err) {
      console.warn("Supabase fetchPublicDrawingRooms error:", err);
    }
  }

  const rooms = getLocalRooms();
  return rooms.filter((r) => r.isPublic);
};

/**
 * Fetches a single drawing room by ID via the secure server authorization endpoint.
 * Enforces server-side authorization: never falls back to anon Supabase or localStorage
 * for server-managed UUID rooms when the server denies or fails.
 */
export const fetchDrawingRoomById = async (
  id: string,
  _userId?: string,
  ticket?: string
): Promise<FetchRoomResult> => {
  void _userId;

  // Serve built-in demo / legacy local-only non-UUID rooms locally without triggering 400 API errors
  if (isLocalOnlyRoomId(id)) {
    const found = getLocalRooms().find((r) => r.id === id);
    return { room: found ?? null };
  }

  if (!UUID_REGEX.test(id)) {
    return { room: null };
  }

  if (typeof window !== "undefined") {
    try {
      const authHeaders = await getAuthHeaders();
      const res = await fetch(`/api/room/${encodeURIComponent(id)}`, {
        headers: {
          ...authHeaders,
          ...(ticket ? { "x-access-ticket": ticket } : {}),
        },
      });

      if (res.status === 403) {
        const body = await res.json().catch(() => ({}));
        return {
          room: null,
          isPrivateForbidden: true,
          isPasswordProtected: Boolean(body?.isPasswordProtected),
        };
      }

      if (res.ok) {
        const data = await res.json();
        return { room: data?.room ?? null };
      }

      // Fail closed on 400 / 401 / 404 / 500 / 503 — never bypass the server endpoint
      return { room: null };
    } catch (err) {
      console.warn("fetchDrawingRoomById API request failed:", err);
      return { room: null };
    }
  }

  return { room: null };
};

/**
 * Verifies room password safely via the rate-limited server API.
 */
export const verifyRoomPasswordOnServer = async (
  roomId: string,
  password: string,
  userId: string = "guest_user"
): Promise<{ success: boolean; message?: string; accessTicket?: string | null; drawing?: string | null }> => {
  try {
    const authHeaders = await getAuthHeaders();
    const res = await fetch("/api/room/verify-password", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...authHeaders,
      },
      body: JSON.stringify({ roomId, password, userId }),
    });

    const data = await res.json().catch(() => ({}));
    if (res.ok && data.success) {
      return data;
    }
    return { success: false, message: data.message || "Failed to verify room password" };
  } catch {
    return { success: false, message: "Network error while verifying password" };
  }
};

/**
 * Updates room canvas drawing via authorized server endpoint.
 * Never returns fake `true` when the server rejects or fails for a UUID room.
 */
export const updateRoomDrawing = async (
  roomId: string,
  drawing: string,
  userId?: string,
  accessTicket?: string
): Promise<boolean> => {
  if (isLocalOnlyRoomId(roomId)) {
    const rooms = getLocalRooms();
    const room = rooms.find((r) => r.id === roomId);
    if (room) {
      room.drawing = drawing;
      room.updated_at = new Date().toISOString();
      saveLocalRooms(rooms);
      return true;
    }
    return false;
  }

  if (!UUID_REGEX.test(roomId)) {
    return false;
  }

  if (typeof window !== "undefined") {
    try {
      const authHeaders = await getAuthHeaders();
      const res = await fetch(`/api/room/${encodeURIComponent(roomId)}/drawing`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...authHeaders,
          ...(accessTicket ? { "x-access-ticket": accessTicket } : {}),
        },
        body: JSON.stringify({ drawing, userId }),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  return false;
};

/**
 * Deletes drawing room via server ownership check.
 * Never falls back to direct Supabase delete or returns fake `true` on failure.
 */
export const deleteDrawingRoom = async (roomId: string, userId: string): Promise<boolean> => {
  if (isLocalOnlyRoomId(roomId)) {
    const rooms = getLocalRooms();
    const existing = rooms.find((r) => r.id === roomId);
    if (!existing || existing.owner === "system" || existing.owner !== userId) {
      return false;
    }
    saveLocalRooms(rooms.filter((r) => r.id !== roomId));
    return true;
  }

  if (!UUID_REGEX.test(roomId)) {
    return false;
  }

  if (typeof window !== "undefined") {
    try {
      const authHeaders = await getAuthHeaders();
      const res = await fetch(`/api/room/${encodeURIComponent(roomId)}`, {
        method: "DELETE",
        headers: {
          "Content-Type": "application/json",
          ...authHeaders,
        },
        body: JSON.stringify({ userId }),
      });
      if (res.ok) {
        const rooms = getLocalRooms().filter((r) => r.id !== roomId);
        saveLocalRooms(rooms);
        return true;
      }
      return false;
    } catch (err) {
      console.warn("deleteDrawingRoom server API error:", err);
      return false;
    }
  }

  return false;
};
