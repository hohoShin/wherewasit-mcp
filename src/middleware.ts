import type { Request, RequestHandler } from "express";

/**
 * PUBLIC_URL 미설정 시 요청 헤더로 공개 베이스 URL 유도.
 * trust proxy 설정 하에 req.protocol은 X-Forwarded-Proto를 따르지만,
 * TLS를 종단하는 프록시가 이 헤더를 안 넘겨주는 플랫폼이 있어(예: 카카오클라우드 PlayMCP)
 * 로컬호스트가 아닌 외부 호스트는 https로 간주한다.
 */
export function requestBaseUrl(req: Request): string {
  const host = req.get("x-forwarded-host")?.split(",")[0].trim() || req.get("host") || "localhost";
  const isLocalHost = /^(localhost|127\.|\[?::1)/.test(host);
  const protocol = isLocalHost ? req.protocol : "https";
  return `${protocol}://${host}`;
}

/** 업로드 토큰 등 민감한 경로 세그먼트를 로그에서 가림 (1회용 토큰 유출 방지) */
function maskPath(path: string): string {
  return path.replace(/^\/upload\/[^/?]+/, "/upload/<token>");
}

/** 요청 한 줄 로깅 — 헬스체크는 소음이라 제외 */
export const requestLogger: RequestHandler = (req, res, next) => {
  if (req.path === "/healthz") return next();
  const start = Date.now();
  res.on("finish", () => {
    const ms = Date.now() - start;
    console.log(
      `${new Date().toISOString()} ${req.ip} ${req.method} ${maskPath(req.originalUrl)} ${res.statusCode} ${ms}ms`,
    );
  });
  next();
};

/**
 * IP별 고정 윈도우 rate limit (인메모리, 단일 인스턴스 전제).
 * 초과 시 429. 윈도우가 지난 버킷은 주기적으로 정리해 메모리 누수를 막는다.
 */
export function rateLimiter(options: { windowMs: number; max: number }): RequestHandler {
  const buckets = new Map<string, { count: number; windowStart: number }>();
  let lastSweep = Date.now();

  return (req, res, next) => {
    const now = Date.now();
    if (now - lastSweep > options.windowMs) {
      for (const [key, bucket] of buckets) {
        if (now - bucket.windowStart > options.windowMs) buckets.delete(key);
      }
      lastSweep = now;
    }

    const key = req.ip ?? "unknown";
    const bucket = buckets.get(key);
    if (!bucket || now - bucket.windowStart > options.windowMs) {
      buckets.set(key, { count: 1, windowStart: now });
      return next();
    }

    bucket.count += 1;
    if (bucket.count > options.max) {
      res.status(429).json({ error: "요청이 너무 많습니다. 잠시 후 다시 시도해주세요." });
      return;
    }
    next();
  };
}
