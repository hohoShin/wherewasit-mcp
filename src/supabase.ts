import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { config } from "./config.js";

/**
 * 요청별 Supabase 클라이언트 — 검증된 사용자 JWT를 pass-through.
 * 사용자 격리는 서버 코드가 아니라 DB의 RLS가 강제한다.
 * service_role 키는 절대 사용하지 않는다.
 */
export function supabaseForToken(userJwt: string): SupabaseClient {
  return createClient(config.supabaseUrl, config.supabaseAnonKey, {
    accessToken: async () => userJwt,
  });
}
