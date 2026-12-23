"use client";

import React, { useEffect, useState, useMemo, useCallback } from "react";
import Header from "./Header";
import { RoomCard, RoomCardSkeleton } from "./RoomCard";
import NewRoomModal from "./NewRoomModal";
import {
  fetchUserDrawingRooms,
  fetchPublicDrawingRooms,
  deleteDrawingRoom,
  DrawingRoom,
} from "@/services/drawing-room.service";
import { AppUserSession } from "@/services/user.service";
import { executeDashboardDelete, mergeDashboardRoomLists } from "@/lib/batch2Helpers";
import { Search, Plus, PenTool, Globe, User, AlertCircle } from "lucide-react";

interface DashboardBodyProps {
  session: AppUserSession | null;
}

type TabFilter = "all" | "my";

export default function DashboardBody({ session }: DashboardBodyProps) {
  const [discoverRooms, setDiscoverRooms] = useState<DrawingRoom[]>([]);
  const [myRooms, setMyRooms] = useState<DrawingRoom[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [showCreateRoomModal, setShowCreateRoomModal] = useState<boolean>(false);
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [activeTab, setActiveTab] = useState<TabFilter>("all");

  const userId = session?.user?.id;

  const fetchBothRoomLists = useCallback(async (currentUserId?: string) => {
    const publicList = await fetchPublicDrawingRooms();
    const userList = currentUserId ? await fetchUserDrawingRooms(currentUserId) : [];
    return mergeDashboardRoomLists(publicList, userList);
  }, []);

  const loadRooms = useCallback(async () => {
    setLoading(true);
    try {
      const { all, mine } = await fetchBothRoomLists(userId);
      setDiscoverRooms(all);
      setMyRooms(mine);
    } catch (err) {
      console.error("Failed to load rooms:", err);
    } finally {
      setLoading(false);
    }
  }, [fetchBothRoomLists, userId]);

  useEffect(() => {
    let isCancelled = false;

    const run = async () => {
      try {
        const { all, mine } = await fetchBothRoomLists(userId);
        if (!isCancelled) {
          setDiscoverRooms(all);
          setMyRooms(mine);
        }
      } catch (err) {
        console.error("Failed to load rooms:", err);
      } finally {
        if (!isCancelled) {
          setLoading(false);
        }
      }
    };

    void run();

    return () => {
      isCancelled = true;
    };
  }, [fetchBothRoomLists, userId]);

  const handleDeleteRoom = async (roomId: string): Promise<boolean> => {
    setDeleteError(null);
    const result = await executeDashboardDelete({
      userId,
      roomId,
      deleteRoom: deleteDrawingRoom,
    });
    if (result.ok) {
      setDiscoverRooms((prev) => prev.filter((r) => r.id !== roomId));
      setMyRooms((prev) => prev.filter((r) => r.id !== roomId));
      return true;
    }
    if (result.error) {
      setDeleteError(result.error);
    }
    return false;
  };

  const activeRooms = activeTab === "my" ? myRooms : discoverRooms;

  const filteredRooms = useMemo(() => {
    if (!searchQuery.trim()) return activeRooms;
    const q = searchQuery.toLowerCase();
    return activeRooms.filter((r) => r.name.toLowerCase().includes(q));
  }, [activeRooms, searchQuery]);

  return (
    <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8 py-8 space-y-8">
      {/* Workspace Header */}
      <Header
        session={session}
        setShowCreateRoomModal={setShowCreateRoomModal}
        totalRoomsCount={discoverRooms.length}
      />

      {deleteError && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 rounded-xl bg-[#fdf0e7] p-3 text-xs text-[#9c3e1e] border border-[#fbd7c3]"
        >
          <div className="flex items-center gap-2">
            <AlertCircle className="h-4 w-4 shrink-0 text-[#d95b35]" />
            <span>{deleteError}</span>
          </div>
          <button
            type="button"
            onClick={() => setDeleteError(null)}
            className="text-[11px] font-semibold underline hover:text-[#171717]"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Control Bar: Filter Tabs + Search */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 border-b border-[#e8e5df] pb-5">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setActiveTab("all")}
            className={`inline-flex items-center gap-2 rounded-xl px-4 py-2 text-xs font-semibold transition-all ${
              activeTab === "all"
                ? "bg-[#171717] text-[#fffefb] shadow-xs"
                : "text-[#77736d] hover:bg-[#faf8f3] hover:text-[#171717]"
            }`}
          >
            <Globe className="h-3.5 w-3.5" />
            <span>Discover Boards</span>
            <span
              className={`ml-1 rounded-full px-2 py-0.2 text-[10px] ${
                activeTab === "all"
                  ? "bg-white/20 text-white"
                  : "bg-[#faf8f3] text-[#77736d] border border-[#e8e5df]"
              }`}
            >
              {discoverRooms.length}
            </span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab("my")}
            className={`inline-flex items-center gap-2 rounded-xl px-4 py-2 text-xs font-semibold transition-all ${
              activeTab === "my"
                ? "bg-[#171717] text-[#fffefb] shadow-xs"
                : "text-[#77736d] hover:bg-[#faf8f3] hover:text-[#171717]"
            }`}
          >
            <User className="h-3.5 w-3.5" />
            <span>My Boards</span>
            <span
              className={`ml-1 rounded-full px-2 py-0.2 text-[10px] ${
                activeTab === "my"
                  ? "bg-white/20 text-white"
                  : "bg-[#faf8f3] text-[#77736d] border border-[#e8e5df]"
              }`}
            >
              {myRooms.length}
            </span>
          </button>
        </div>

        {/* Search */}
        <div className="relative w-full sm:w-72">
          <Search className="absolute left-3 top-2.5 h-4 w-4 text-[#9c978f]" />
          <input
            type="text"
            placeholder="Search workspaces..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="w-full rounded-xl border border-[#e8e5df] bg-white pl-9 pr-3 py-2 text-xs text-[#171717] placeholder:text-[#9c978f] focus:border-[#171717] focus:outline-hidden transition-colors shadow-2xs"
          />
        </div>
      </div>

      {/* Grid of Drawing Rooms */}
      {loading ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6">
          {Array.from({ length: 6 }).map((_, i) => (
            <RoomCardSkeleton key={i} />
          ))}
        </div>
      ) : filteredRooms.length > 0 ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6">
          {filteredRooms.map((room) => (
            <RoomCard
              key={room.id}
              room={room}
              currentUserId={userId}
              onDeleteRoom={handleDeleteRoom}
            />
          ))}
        </div>
      ) : (
        /* Empty State on Dotted Paper */
        <div className="flex flex-col items-center justify-center rounded-2xl border-2 border-dashed border-[#e8e5df] bg-dotted-grid p-12 text-center shadow-paper">
          <div className="flex h-12 w-12 items-center justify-center rounded-xl bg-[#faf8f3] border border-[#e8e5df] text-[#d95b35] mb-4">
            <PenTool className="h-6 w-6" />
          </div>
          <h3 className="text-base font-bold text-[#171717]">
            {searchQuery ? "No matching boards found" : "Your canvas is clean"}
          </h3>
          <p className="mt-1 text-xs text-[#77736d] max-w-sm leading-relaxed">
            {searchQuery
              ? `We couldn't find any boards matching "${searchQuery}". Try a different search keyword.`
              : "Create your first collaborative drawing room to sketch in real time with live presence and video calling."}
          </p>
          <button
            type="button"
            onClick={() => setShowCreateRoomModal(true)}
            className="mt-6 inline-flex items-center gap-2 rounded-xl bg-[#171717] px-5 py-2.5 text-xs font-semibold text-[#fffefb] hover:bg-[#2b2b2b] shadow-paper transition-all cursor-pointer"
          >
            <Plus className="h-4 w-4 text-[#d95b35]" />
            <span>Create New Board</span>
          </button>
        </div>
      )}

      {/* New Room Modal */}
      <NewRoomModal
        show={showCreateRoomModal}
        setShow={setShowCreateRoomModal}
        loadUserDrawingRooms={loadRooms}
        session={session}
      />
    </div>
  );
}
