export interface Batch2Session {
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

export interface Batch2RoomSummary {
  id: string;
  name: string;
  owner: string;
  isPublic: boolean;
  isPasswordProtected?: boolean;
  drawing?: string | null;
  created_at: string;
  updated_at?: string;
}

export interface Batch2RoomOwner {
  id?: string;
  user_metadata?: {
    userName?: string;
    userColor?: string;
  };
}

/**
 * Signs the user out and waits for completion before forcing a hard navigation
 * to `/login` so Next.js 16 `<Activity>` caches and in-memory state are purged.
 */
export async function performSignOut(deps: {
  closeMenu?: () => void;
  signOut: () => Promise<void>;
  navigateHard: (url: string) => void;
}): Promise<void> {
  deps.closeMenu?.();
  await deps.signOut();
  deps.navigateHard("/login");
}

export type DashboardSessionResult<TSession extends Batch2Session = Batch2Session> =
  | { status: "cancelled" }
  | { status: "redirect"; redirectTo: string }
  | { status: "authenticated"; session: TSession };

/**
 * Initializes the dashboard session with cancellation guards, non-blocking
 * initial metadata persistence for registered users, and token preservation.
 */
export async function resolveDashboardSession<TSession extends Batch2Session>(deps: {
  getSession: () => Promise<TSession | null>;
  isSupabaseConfigured: boolean;
  updateUserMetadata: (data: { userName: string; userColor: string }) => Promise<{ error?: { message: string } | null }>;
  createUsernameFromEmail: (email: string) => string;
  generateUserColor: () => string;
  isCancelled: () => boolean;
  onWarn?: (message: string, detail?: unknown) => void;
  onError?: (message: string, err: unknown) => void;
}): Promise<DashboardSessionResult<TSession>> {
  try {
    const currentSession = await deps.getSession();
    if (deps.isCancelled()) {
      return { status: "cancelled" };
    }

    if (!currentSession?.user) {
      return { status: "redirect", redirectTo: "/login?redirect=/dashboard" };
    }

    const meta = currentSession.user.user_metadata || {};
    const isNewUser = !meta.userName || !meta.userColor;

    if (isNewUser) {
      const userName = meta.userName || deps.createUsernameFromEmail(currentSession.user.email || "");
      const userColor = meta.userColor || deps.generateUserColor();

      if (deps.isSupabaseConfigured && !meta.isGuest) {
        try {
          const { error } = await deps.updateUserMetadata({ userName, userColor });
          if (error) {
            deps.onWarn?.("Failed to persist initial user metadata:", error.message);
          }
        } catch (metaErr) {
          deps.onWarn?.("Error updating initial user metadata:", metaErr);
        }
      }

      if (deps.isCancelled()) {
        return { status: "cancelled" };
      }

      const updatedSession: TSession = {
        ...currentSession,
        user: {
          ...currentSession.user,
          user_metadata: {
            ...meta,
            userName,
            userColor,
          },
        },
      };
      return { status: "authenticated", session: updatedSession };
    }

    return { status: "authenticated", session: currentSession };
  } catch (err) {
    deps.onError?.("Session verification error:", err);
    if (deps.isCancelled()) {
      return { status: "cancelled" };
    }
    return { status: "redirect", redirectTo: "/login?redirect=/dashboard" };
  }
}

/**
 * Deduplicates user and public rooms for the Discover tab while keeping the
 * user's own list separate so both tab counts stay accurate.
 */
export function mergeDashboardRoomLists<TRoom extends { id: string }>(
  publicList: TRoom[],
  userList: TRoom[]
): { all: TRoom[]; mine: TRoom[] } {
  const map = new Map<string, TRoom>();
  for (const room of [...userList, ...publicList]) {
    map.set(room.id, room);
  }
  return {
    all: Array.from(map.values()),
    mine: userList,
  };
}

export async function executeDashboardDelete(deps: {
  userId?: string;
  roomId: string;
  deleteRoom: (roomId: string, userId: string) => Promise<boolean>;
}): Promise<{ ok: boolean; error: string | null }> {
  if (!deps.userId) {
    return { ok: false, error: null };
  }
  const ok = await deps.deleteRoom(deps.roomId, deps.userId);
  if (ok) {
    return { ok: true, error: null };
  }
  return {
    ok: false,
    error: "Could not delete this board. Please verify you own it and try again.",
  };
}

export function isRoomOwner(roomOwner: string, currentUserId?: string): boolean {
  return Boolean(currentUserId && roomOwner === currentUserId && roomOwner !== "system");
}

export async function runDeleteWithCleanup(deps: {
  roomId: string;
  onDeleteRoom: (roomId: string) => Promise<boolean> | boolean | void;
  setIsDeleting: (deleting: boolean) => void;
}): Promise<void> {
  deps.setIsDeleting(true);
  try {
    await deps.onDeleteRoom(deps.roomId);
  } finally {
    deps.setIsDeleting(false);
  }
}

export function validateNewRoomInput(input: {
  roomName: string;
  userId?: string;
  hasPassword: boolean;
  password: string;
}): string | null {
  if (!input.roomName.trim()) {
    return "Please provide a room title.";
  }

  if (!input.userId) {
    return "Your session is not ready. Please sign in again.";
  }

  if (input.hasPassword) {
    if (!input.password || input.password.trim().length === 0) {
      return "Room password cannot be empty or contain only whitespace.";
    }
    if (input.password.length < 4) {
      return "Room password must be at least 4 characters long.";
    }
    if (input.password.length > 100) {
      return "Room password must be 100 characters or less.";
    }
  }

  return null;
}

export function shouldCloseModalOnKeyDown(key: string, isCreatingRoom: boolean): boolean {
  return key === "Escape" && !isCreatingRoom;
}

export type RoomUnlockResult<TRoom extends Batch2RoomSummary = Batch2RoomSummary> =
  | { status: "ignored" }
  | {
      status: "unlocked";
      room: TRoom;
      accessTicket: string | null;
      owner: Batch2RoomOwner | null;
    }
  | {
      status: "error";
      message: string;
      accessTicket: string | null;
    };

/**
 * Verifies a room password (preserving intentional leading/trailing whitespace)
 * and keeps the unlock gate locked with a retryable error if post-unlock room
 * metadata fetching fails for a private password-protected board.
 */
export async function performRoomUnlock<TRoom extends Batch2RoomSummary>(deps: {
  roomId: string;
  enteredPassword: string;
  userId?: string;
  currentRoom: TRoom | null;
  verifyPassword: (
    roomId: string,
    password: string,
    userId?: string
  ) => Promise<{
    success: boolean;
    message?: string;
    accessTicket?: string | null;
    drawing?: string | null;
  }>;
  fetchRoom: (
    roomId: string,
    userId?: string,
    ticket?: string
  ) => Promise<{ room: TRoom | null }>;
  fetchOwner: (ownerId: string) => Promise<{ user?: Batch2RoomOwner | null } | null>;
}): Promise<RoomUnlockResult<TRoom>> {
  if (!deps.enteredPassword.trim()) {
    return { status: "ignored" };
  }

  try {
    const res = await deps.verifyPassword(
      deps.roomId,
      deps.enteredPassword,
      deps.userId
    );

    if (!res.success) {
      return {
        status: "error",
        accessTicket: null,
        message: res.message || "Incorrect passcode. Please try again.",
      };
    }

    const issuedTicket = res.accessTicket || null;

    if (deps.currentRoom) {
      return {
        status: "unlocked",
        accessTicket: issuedTicket,
        room: { ...deps.currentRoom, drawing: res.drawing ?? deps.currentRoom.drawing },
        owner: null,
      };
    }

    const unlocked = await deps.fetchRoom(
      deps.roomId,
      deps.userId,
      issuedTicket || undefined
    );

    if (!unlocked.room) {
      return {
        status: "error",
        accessTicket: issuedTicket,
        message:
          "Passcode verified, but room details could not be loaded right now. Please try again.",
      };
    }

    let owner: Batch2RoomOwner | null = null;
    if (unlocked.room.owner) {
      const ownerProfile = await deps.fetchOwner(unlocked.room.owner);
      if (ownerProfile?.user) {
        owner = ownerProfile.user;
      }
    }

    return {
      status: "unlocked",
      accessTicket: issuedTicket,
      room: unlocked.room,
      owner,
    };
  } catch {
    return {
      status: "error",
      accessTicket: null,
      message: "Failed to verify passcode. Please try again.",
    };
  }
}
