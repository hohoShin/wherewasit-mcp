import { createRemoteJWKSet, jwtVerify } from "jose";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { Request, RequestHandler } from "express";
import { authIssuer } from "./config.js";

/**
 * Supabase Auth JWKS로 Bearer JWT 서명/issuer 검증.
 * ※ Supabase 프로젝트에 비대칭 JWT 서명 키가 활성화되어 있어야 함
 *   (레거시 HS256 shared secret 방식은 JWKS를 제공하지 않음)
 */
const JWKS = createRemoteJWKSet(
  new URL(`${authIssuer}/.well-known/jwks.json`),
);

async function verifyAccessToken(token: string): Promise<AuthInfo> {
  const { payload } = await jwtVerify(token, JWKS, { issuer: authIssuer });

  if (typeof payload.sub !== "string" || payload.sub.length === 0) {
    throw new Error("토큰에 sub 클레임이 없습니다.");
  }

  // TODO(스파이크 확정 사항): Supabase OAuth Server가 발급하는 토큰의
  // audience/resource 클레임을 확인한 뒤 aud 검증을 추가할 것.
  return {
    token,
    clientId: payload.sub,
    scopes: [],
    expiresAt: payload.exp,
  };
}

/**
 * 401 시 WWW-Authenticate 헤더로 PRM 위치를 안내하는 SDK 미들웨어.
 * baseUrl이 요청마다 달라질 수 있어(PUBLIC_URL 자동 감지) 요청 시점에 구성한다.
 */
export function bearerAuthMiddlewareFor(baseUrl: string): RequestHandler {
  return requireBearerAuth({
    verifier: { verifyAccessToken },
    resourceMetadataUrl: `${baseUrl}/.well-known/oauth-protected-resource`,
  });
}

/** requireBearerAuth가 req.auth에 심어둔 검증 결과 조회 */
export function authInfoOf(req: Request): AuthInfo {
  const auth = (req as Request & { auth?: AuthInfo }).auth;
  if (!auth) {
    throw new Error("인증 미들웨어를 거치지 않은 요청입니다.");
  }
  return auth;
}

/** RFC 9728 Protected Resource Metadata 응답 본문 */
export function protectedResourceMetadata(baseUrl: string) {
  return {
    resource: `${baseUrl}/mcp`,
    authorization_servers: [authIssuer],
    bearer_methods_supported: ["header"],
  } as const;
}
