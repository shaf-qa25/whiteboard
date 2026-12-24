import "server-only";
import { createClient, SupabaseClient } from "@supabase/supabase-js";

let cachedAdminClient: SupabaseClient | null = null;
let cachedConfigKey: string | null = null;

function readAdminConfig(): { supabaseUrl: string; serviceRoleKey: string } | null {
  const rawUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || "";
  const supabaseUrl = rawUrl.replace(/\/rest\/v1\/?$/, "").replace(/\/+$/, "").trim();
  const serviceRoleKey = (
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_SERVICE_ROLE_SECRET ||
    ""
  ).trim();

  if (
    !supabaseUrl ||
    !serviceRoleKey ||
    supabaseUrl.toLowerCase().includes("placeholder") ||
    serviceRoleKey.toLowerCase().includes("placeholder")
  ) {
    return null;
  }

  return { supabaseUrl, serviceRoleKey };
}

/**
 * Server-only memoized Supabase Admin Client singleton.
 * Returns null whenever required configuration is missing or set to placeholders.
 * WARNING: Never import this file into Client Components.
 */
export const getSupabaseServerAdmin = (): SupabaseClient | null => {
  const config = readAdminConfig();
  if (!config) {
    cachedAdminClient = null;
    cachedConfigKey = null;
    return null;
  }

  const configKey = `${config.supabaseUrl}\0${config.serviceRoleKey}`;
  if (cachedAdminClient && cachedConfigKey === configKey) {
    return cachedAdminClient;
  }

  cachedAdminClient = createClient(config.supabaseUrl, config.serviceRoleKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
  });
  cachedConfigKey = configKey;
  return cachedAdminClient;
};
