/** 환경변수 로드/검증 — service_role 키는 어떤 형태로도 받지 않는다 */

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`환경변수 ${name}이(가) 설정되지 않았습니다.`);
  }
  return value.replace(/\/+$/, "");
}

export const config = {
  supabaseUrl: required("SUPABASE_URL"),
  supabaseAnonKey: required("SUPABASE_ANON_KEY"),
  /** 리버스 프록시 뒤의 외부 공개 URL (RFC 9728 resource 식별자에 사용) */
  publicUrl: required("PUBLIC_URL"),
  port: Number(process.env.PORT ?? 3000),
} as const;

export const authIssuer = `${config.supabaseUrl}/auth/v1`;
export const mcpResourceUrl = `${config.publicUrl}/mcp`;
