import { randomBytes, randomUUID } from "node:crypto";
import express, { Router } from "express";
import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * 사진 업로드 링크 흐름
 *
 * 사진 바이트는 LLM 컨텍스트를 통과할 수 없으므로, MCP 툴은 1회용 업로드 링크만
 * 발급하고 실제 바이트는 브라우저(또는 curl)가 이 라우터로 직접 전송한다.
 *
 *   request_photo_upload 툴 → 티켓 발급 → GET /upload/:token (업로드 페이지)
 *     → POST /upload/:token (JPEG 수신) → Storage 업로드 + items.photo_path 갱신
 *
 * 저장 규약은 iOS 앱과 동일:
 *   - Storage: item-photos/<user_id>/<UUID>.jpg (RLS 사용자 폴더 격리)
 *   - items.photo_path: "Photos/<UUID>.jpg" → 앱 동기화 엔진이 자동 다운로드
 */

const PHOTO_BUCKET = "item-photos";
const TICKET_TTL_MS = 10 * 60 * 1000;
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

interface UploadTicket {
  itemId: string;
  itemName: string;
  userId: string;
  userJwt: string;
  expiresAt: number;
}

/** 토큰 → 티켓. 단일 프로세스 인메모리 — 재시작하면 링크가 무효화되지만 TTL이 10분이라 허용 */
const tickets = new Map<string, UploadTicket>();

function sweepExpired(): void {
  const now = Date.now();
  for (const [token, ticket] of tickets) {
    if (ticket.expiresAt <= now) tickets.delete(token);
  }
}

export function issueUploadTicket(
  input: Omit<UploadTicket, "expiresAt">,
): { token: string; ttlMinutes: number } {
  sweepExpired();
  const token = randomBytes(32).toString("base64url");
  tickets.set(token, { ...input, expiresAt: Date.now() + TICKET_TTL_MS });
  return { token, ttlMinutes: TICKET_TTL_MS / 60_000 };
}

function ticketOf(token: string): UploadTicket | undefined {
  sweepExpired();
  return tickets.get(token);
}

function escapeHtml(text: string): string {
  const map: Record<string, string> = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  };
  return text.replace(/[&<>"']/g, (c) => map[c]);
}

/** JPEG 매직 바이트(FF D8 FF) 검사 */
function isJpeg(buffer: Buffer): boolean {
  return buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
}

const PAGE_STYLE = `
  body { font-family: -apple-system, "Apple SD Gothic Neo", sans-serif; margin: 0;
         min-height: 100vh; display: flex; align-items: center; justify-content: center;
         background: #f5f5f7; color: #1d1d1f; }
  .card { background: #fff; border-radius: 16px; padding: 32px 24px; max-width: 360px;
          width: 88%; text-align: center; box-shadow: 0 4px 20px rgba(0,0,0,.08); }
  h1 { font-size: 18px; margin: 0 0 8px; }
  p { color: #6e6e73; font-size: 14px; margin: 0 0 20px; line-height: 1.5; }
  label.pick { display: inline-block; background: #0071e3; color: #fff; border-radius: 10px;
               padding: 12px 28px; font-size: 15px; cursor: pointer; }
  input[type=file] { display: none; }
  #preview { max-width: 100%; border-radius: 12px; margin-bottom: 16px; display: none; }
  #status { margin-top: 16px; font-size: 14px; min-height: 20px; }
  #status.error { color: #d70015; }
`;

function messagePage(title: string, message: string): string {
  return `<!doctype html>
<html lang="ko"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>어디떠라 — ${escapeHtml(title)}</title><style>${PAGE_STYLE}</style></head>
<body><div class="card"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p></div></body></html>`;
}

function uploadPage(itemName: string): string {
  return `<!doctype html>
<html lang="ko"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>어디떠라 — 사진 업로드</title><style>${PAGE_STYLE}</style></head>
<body>
<div class="card">
  <h1>사진 업로드</h1>
  <p><strong>${escapeHtml(itemName)}</strong>에 첨부할 사진을 선택해주세요.</p>
  <img id="preview" alt="미리보기">
  <label class="pick" for="file">사진 선택</label>
  <input id="file" type="file" accept="image/*">
  <div id="status"></div>
</div>
<script>
const fileInput = document.getElementById("file");
const statusEl = document.getElementById("status");
const preview = document.getElementById("preview");

fileInput.addEventListener("change", async () => {
  const file = fileInput.files[0];
  if (!file) return;
  statusEl.className = "";
  try {
    statusEl.textContent = "이미지 변환 중…";
    const jpeg = await toJpeg(file);
    preview.src = URL.createObjectURL(jpeg);
    preview.style.display = "block";
    statusEl.textContent = "업로드 중…";
    const res = await fetch(location.pathname, {
      method: "POST",
      headers: { "Content-Type": "image/jpeg" },
      body: jpeg,
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || "업로드 실패 (" + res.status + ")");
    statusEl.textContent = "완료! 앱이 동기화되면 사진이 표시됩니다. 이 창은 닫아도 됩니다.";
    document.querySelector("label.pick").style.display = "none";
  } catch (e) {
    statusEl.className = "error";
    statusEl.textContent = "오류: " + e.message;
  }
});

// iOS 앱과 동일하게 JPEG(품질 0.8)로 재인코딩, 긴 변 2048px 제한
async function toJpeg(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((ok, err) => {
      const image = new Image();
      image.onload = () => ok(image);
      image.onerror = () => err(new Error("이미지를 읽을 수 없습니다"));
      image.src = url;
    });
    const MAX = 2048;
    const scale = Math.min(1, MAX / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(img.naturalWidth * scale);
    canvas.height = Math.round(img.naturalHeight * scale);
    canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
    return await new Promise((ok, err) =>
      canvas.toBlob((b) => (b ? ok(b) : err(new Error("JPEG 변환 실패"))), "image/jpeg", 0.8),
    );
  } finally {
    URL.revokeObjectURL(url);
  }
}
</script>
</body></html>`;
}

export function createPhotoUploadRouter(
  supabaseForToken: (userJwt: string) => SupabaseClient,
): Router {
  const router = Router();

  router.get("/upload/:token", (req, res) => {
    const ticket = ticketOf(req.params.token);
    if (!ticket) {
      res
        .status(410)
        .type("html")
        .send(
          messagePage(
            "링크가 만료되었습니다",
            "업로드 링크는 10분간 1회만 사용할 수 있습니다. MCP에서 링크를 다시 요청해주세요.",
          ),
        );
      return;
    }
    res.type("html").send(uploadPage(ticket.itemName));
  });

  router.post(
    "/upload/:token",
    express.raw({ type: () => true, limit: MAX_UPLOAD_BYTES }),
    async (req, res) => {
      const ticket = ticketOf(req.params.token);
      if (!ticket) {
        res.status(410).json({
          error: "만료되었거나 이미 사용된 링크입니다. MCP에서 업로드 링크를 다시 요청해주세요.",
        });
        return;
      }

      const body = req.body as unknown;
      if (!Buffer.isBuffer(body) || !isJpeg(body)) {
        res.status(400).json({ error: "JPEG 이미지가 아닙니다. (Content-Type: image/jpeg)" });
        return;
      }

      // 1회용 — 업로드 시도와 동시에 소모 (실패 시 링크 재발급 필요)
      tickets.delete(req.params.token);

      try {
        const supabase = supabaseForToken(ticket.userJwt);
        // iOS 앱 규약: 파일명 <UUID(대문자)>.jpg, 원격은 <user_id>/<파일명>
        const fileName = `${randomUUID().toUpperCase()}.jpg`;
        const remotePath = `${ticket.userId}/${fileName}`;

        const { error: uploadError } = await supabase.storage
          .from(PHOTO_BUCKET)
          .upload(remotePath, body, { contentType: "image/jpeg", upsert: true });
        if (uploadError) {
          res.status(502).json({ error: `사진 저장에 실패했습니다: ${uploadError.message}` });
          return;
        }

        // 교체 전 기존 사진 경로 확보 (성공 후 원격 orphan 정리용)
        const { data: current } = await supabase
          .from("items")
          .select("photo_path")
          .eq("id", ticket.itemId)
          .is("deleted_at", null)
          .maybeSingle();

        const { data: updated, error: updateError } = await supabase
          .from("items")
          .update({ photo_path: `Photos/${fileName}` })
          .eq("id", ticket.itemId)
          .is("deleted_at", null)
          .select("id");

        if (updateError || !updated || updated.length === 0) {
          // 물건이 사라졌으면 방금 올린 파일을 되돌린다 (best-effort)
          await supabase.storage.from(PHOTO_BUCKET).remove([remotePath]);
          res.status(updateError ? 502 : 404).json({
            error: updateError
              ? `물건 정보 갱신에 실패했습니다: ${updateError.message}`
              : "물건을 찾지 못했습니다. 삭제되었을 수 있습니다.",
          });
          return;
        }

        // 교체된 기존 원격 사진 제거 (best-effort — 실패해도 업로드는 성공)
        const oldFileName = current?.photo_path?.split("/").pop();
        if (oldFileName && oldFileName !== fileName) {
          await supabase.storage.from(PHOTO_BUCKET).remove([`${ticket.userId}/${oldFileName}`]);
        }

        res.json({ ok: true, photo_path: `Photos/${fileName}` });
      } catch (error) {
        console.error("사진 업로드 처리 실패:", error);
        res.status(500).json({ error: "서버 오류가 발생했습니다." });
      }
    },
  );

  return router;
}
