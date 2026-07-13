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
  /**
   * 리버스 프록시 뒤의 외부 공개 URL (RFC 9728 resource 식별자에 사용).
   * 미설정 시 요청의 Host/X-Forwarded-* 헤더로 자동 감지 —
   * 배포 후에야 엔드포인트가 나오는 클라우드 플랫폼 대응.
   */
  publicUrl: process.env.PUBLIC_URL?.replace(/\/+$/, ""),
  port: Number(process.env.PORT ?? 3000),
} as const;

export const authIssuer = `${config.supabaseUrl}/auth/v1`;
