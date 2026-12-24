"use client";

import React, { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import Navbar from "@/components/Navbar";
import DashboardBody from "@/components/dashboard/DashboardBody";
import { getUserSession, AppUserSession } from "@/services/user.service";
import { supabase, isSupabaseConfigured } from "@/lib/initSupabase";
import { resolveDashboardSession } from "@/lib/batch2Helpers";
import Spinner from "@/components/videos/Spinner";
import { Layers } from "lucide-react";

export default function DashboardPage() {
  const router = useRouter();
  const [session, setSession] = useState<AppUserSession | null>(null);
  const [isAuthenticating, setIsAuthenticating] = useState(true);

  const generateUserColor = () => {
    const colors = [
      "#d95b35", // terracotta
      "#2563eb", // blue
      "#059669", // emerald
      "#d97706", // amber
      "#7c3aed", // violet
      "#db2777", // pink
      "#0891b2", // cyan
    ];
    return colors[Math.floor(Math.random() * colors.length)];
  };

  const createUsernameFromEmail = (email: string) => {
    try {
      return email?.split("@")[0] || `Creator_${Math.floor(Math.random() * 1000)}`;
    } catch {
      return `Creator_${Math.floor(Math.random() * 1000)}`;
    }
  };

  useEffect(() => {
    let isCancelled = false;

    const initSession = async () => {
      const result = await resolveDashboardSession({
        getSession: getUserSession,
        isSupabaseConfigured,
        updateUserMetadata: (data) => supabase.auth.updateUser({ data }),
        createUsernameFromEmail,
        generateUserColor,
        isCancelled: () => isCancelled,
        onWarn: (message, detail) => console.warn(message, detail),
        onError: (message, err) => console.error(message, err),
      });

      if (result.status === "cancelled") return;
      if (result.status === "redirect") {
        router.push(result.redirectTo);
        return;
      }

      setSession(result.session);
      setIsAuthenticating(false);
    };

    void initSession();

    return () => {
      isCancelled = true;
    };
  }, [router]);

  if (isAuthenticating) {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center bg-[#fffefb] gap-4">
        <div className="flex h-12 w-12 items-center justify-center rounded-xl bg-[#171717] text-[#fffefb] shadow-sm">
          <Layers className="h-6 w-6 text-[#d95b35]" />
        </div>
        <div className="flex items-center gap-2.5 text-xs font-semibold text-[#77736d]">
          <Spinner className="h-4 w-4 text-[#d95b35]" />
          <span>Opening your workspace...</span>
        </div>
      </div>
    );
  }

  return (
    <main className="min-h-screen bg-[#fffefb] flex flex-col">
      <Navbar session={session} />
      <DashboardBody session={session} />
    </main>
  );
}
