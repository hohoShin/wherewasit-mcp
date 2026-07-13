import express from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { config } from "./config.js";
import { authInfoOf, bearerAuthMiddlewareFor, protectedResourceMetadata } from "./auth.js";
import { supabaseForToken } from "./supabase.js";
import { buildServer } from "./tools.js";
import { createPhotoUploadRouter } from "./photoUpload.js";
import { createConsentRouter } from "./consent.js";
import { rateLimiter, requestBaseUrl, requestLogger } from "./middleware.js";

/** 명시된 PUBLIC_URL 우선, 없으면 요청 헤더에서 자동 감지 */
const publicUrlOf = (req: express.Request): string => config.publicUrl ?? requestBaseUrl(req);

const app = express();
// 리버스 프록시(TLS 종단) 뒤에서 req.ip가 실제 클라이언트 IP를 가리키도록
app.set("trust proxy", 1);
app.use(requestLogger);
app.use(express.json());

// 헬스체크 (Portainer/리버스 프록시용)
app.get("/healthz", (_req, res) => {
  res.json({ ok: true });
});

// RFC 9728 Protected Resource Metadata — MCP 클라이언트가 인증 서버(Supabase)를 발견하는 경로
// (경로 접미 형태 /.well-known/oauth-protected-resource/mcp 를 요청하는 클라이언트도 있어 둘 다 제공)
app.get(
  ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"],
  (req, res) => {
    res.json(protectedResourceMetadata(publicUrlOf(req)));
  },
);

// 사진 업로드 — MCP 툴이 발급한 1회용 토큰으로 인증 (Bearer 불필요)
app.use("/upload", rateLimiter({ windowMs: 60_000, max: 30 }));
app.use(createPhotoUploadRouter(supabaseForToken));

// OAuth 동의 화면 — Supabase OAuth 서버가 {SITE_URL}/oauth/consent로 위임
app.use(createConsentRouter());

// MCP 엔드포인트 — stateless: 요청마다 서버/트랜스포트를 새로 구성
app.post(
  "/mcp",
  rateLimiter({ windowMs: 60_000, max: 60 }),
  (req, res, next) => bearerAuthMiddlewareFor(publicUrlOf(req))(req, res, next),
  async (req, res) => {
  try {
    const auth = authInfoOf(req);
    const supabase = supabaseForToken(auth.token);
    const server = buildServer(supabase, {
      userId: auth.clientId,
      userJwt: auth.token,
      publicUrl: publicUrlOf(req),
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });

    res.on("close", () => {
      void transport.close();
      void server.close();
    });

    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    console.error("MCP 요청 처리 실패:", error);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal server error" },
        id: null,
      });
    }
  }
});

// stateless 모드에서는 세션 스트림/종료 요청 미지원
const methodNotAllowed = (_req: express.Request, res: express.Response) => {
  res.status(405).json({
    jsonrpc: "2.0",
    error: { code: -32000, message: "Method not allowed." },
    id: null,
  });
};
app.get("/mcp", methodNotAllowed);
app.delete("/mcp", methodNotAllowed);

app.listen(config.port, () => {
  console.log(`wherewasit-mcp listening on :${config.port}`);
  console.log(`  resource:  ${config.publicUrl ?? "(요청 Host 기반 자동 감지)"}/mcp`);
  console.log(`  auth:      ${config.supabaseUrl}/auth/v1`);
});
