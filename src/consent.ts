import { Router } from "express";
import { config } from "./config.js";

/**
 * OAuth 동의(consent) 화면
 *
 * Supabase OAuth 서버는 동의 UI를 제공하지 않고 authorization path로 사용자를
 * 리다이렉트한다: {SITE_URL}/oauth/consent?authorization_id=<id>
 * 이 페이지가 그 역할을 맡는다:
 *   1. 세션 확인 — 없으면 이메일 OTP 로그인 (Apple 웹 로그인은 client secret 필요해 보류)
 *   2. supabase.auth.oauth.getAuthorizationDetails()로 요청 클라이언트/스코프 표시
 *   3. approve/deny 후 응답의 redirect_url로 이동
 *
 * supabase-js는 CDN ESM으로 로드하고, 프로젝트 URL/publishable key는
 * 서버 환경변수에서 주입한다 (publishable key는 클라이언트 노출 안전).
 */
export function createConsentRouter(): Router {
  const router = Router();

  router.get("/oauth/consent", (_req, res) => {
    res.type("html").send(consentPage(config.supabaseUrl, config.supabaseAnonKey));
  });

  return router;
}

function consentPage(supabaseUrl: string, anonKey: string): string {
  const clientConfig = JSON.stringify({ supabaseUrl, anonKey });
  return `<!doctype html>
<html lang="ko"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>어디떠라 — 접근 권한 요청</title>
<style>
  body { font-family: -apple-system, "Apple SD Gothic Neo", sans-serif; margin: 0;
         min-height: 100vh; display: flex; align-items: center; justify-content: center;
         background: #f5f5f7; color: #1d1d1f; }
  .card { background: #fff; border-radius: 16px; padding: 32px 24px; max-width: 380px;
          width: 88%; box-shadow: 0 4px 20px rgba(0,0,0,.08); }
  h1 { font-size: 18px; margin: 0 0 8px; text-align: center; }
  p { color: #6e6e73; font-size: 14px; line-height: 1.5; }
  ul { color: #6e6e73; font-size: 14px; padding-left: 20px; }
  input { width: 100%; box-sizing: border-box; padding: 12px 14px; font-size: 15px;
          border: 1px solid #d2d2d7; border-radius: 10px; margin: 6px 0; }
  button { width: 100%; padding: 13px; font-size: 15px; font-weight: 600; border: none;
           border-radius: 10px; cursor: pointer; margin-top: 8px; }
  button.primary { background: #0071e3; color: #fff; }
  button.secondary { background: #e8e8ed; color: #1d1d1f; }
  #status { font-size: 13.5px; min-height: 18px; margin-top: 12px; text-align: center; }
  #status.error { color: #d70015; }
  .hidden { display: none; }
</style></head>
<body>
<div class="card">
  <h1>어디떠라 접근 권한 요청</h1>

  <div id="login" class="hidden">
    <p>계속하려면 어디떠라 계정 이메일로 로그인해주세요.</p>
    <input id="email" type="email" placeholder="이메일 주소" autocomplete="email">
    <button id="sendOtp" class="primary">인증 코드 받기</button>
    <div id="otpBox" class="hidden">
      <input id="otp" inputmode="numeric" placeholder="이메일로 받은 6자리 코드">
      <button id="verifyOtp" class="primary">확인</button>
    </div>
  </div>

  <div id="consent" class="hidden">
    <p><strong id="clientName">앱</strong>이(가) 회원님의 어디떠라 데이터에 접근하려고 합니다.</p>
    <ul id="scopes"></ul>
    <button id="approve" class="primary">허용</button>
    <button id="deny" class="secondary">거부</button>
  </div>

  <div id="status">불러오는 중…</div>
</div>

<script type="module">
import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm";

const CONFIG = ${clientConfig};
const supabase = createClient(CONFIG.supabaseUrl, CONFIG.anonKey);

const $ = (id) => document.getElementById(id);
const show = (id) => $(id).classList.remove("hidden");
const hide = (id) => $(id).classList.add("hidden");
const setStatus = (text, isError = false) => {
  $("status").textContent = text;
  $("status").className = isError ? "error" : "";
};

const authorizationId = new URLSearchParams(location.search).get("authorization_id");
if (!authorizationId) {
  setStatus("잘못된 접근입니다. authorization_id가 없습니다.", true);
  throw new Error("missing authorization_id");
}

async function main() {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) {
    setStatus("");
    show("login");
    return;
  }
  await loadConsent();
}

async function loadConsent() {
  setStatus("요청 정보를 확인하는 중…");
  const { data, error } = await supabase.auth.oauth.getAuthorizationDetails(authorizationId);
  if (error) {
    setStatus("요청 정보를 불러오지 못했습니다: " + error.message, true);
    return;
  }
  $("clientName").textContent = data?.client?.name || data?.client_name || "외부 앱";
  const scopes = (data?.scope || data?.scopes || "").toString().split(/[\\s,]+/).filter(Boolean);
  $("scopes").innerHTML = scopes.length
    ? scopes.map((s) => "<li>" + s + "</li>").join("")
    : "<li>기본 프로필 정보</li>";
  hide("login");
  show("consent");
  setStatus("");
}

$("sendOtp").addEventListener("click", async () => {
  const email = $("email").value.trim();
  if (!email) return setStatus("이메일을 입력해주세요.", true);
  setStatus("인증 코드 전송 중…");
  const { error } = await supabase.auth.signInWithOtp({
    email,
    options: { shouldCreateUser: false },
  });
  if (error) return setStatus("전송 실패: " + error.message + " (앱 가입 시 사용한 이메일인지 확인해주세요)", true);
  show("otpBox");
  setStatus("이메일로 받은 6자리 코드를 입력해주세요.");
});

$("verifyOtp").addEventListener("click", async () => {
  const email = $("email").value.trim();
  const token = $("otp").value.trim();
  setStatus("확인 중…");
  const { error } = await supabase.auth.verifyOtp({ email, token, type: "email" });
  if (error) return setStatus("코드 확인 실패: " + error.message, true);
  await loadConsent();
});

$("approve").addEventListener("click", async () => {
  setStatus("허용 처리 중…");
  const { data, error } = await supabase.auth.oauth.approveAuthorization(authorizationId);
  if (error) return setStatus("실패: " + error.message, true);
  location.href = data.redirect_url ?? data.redirect_to;
});

$("deny").addEventListener("click", async () => {
  const { data, error } = await supabase.auth.oauth.denyAuthorization(authorizationId);
  if (error) return setStatus("실패: " + error.message, true);
  location.href = data.redirect_url ?? data.redirect_to;
});

main();
</script>
</body></html>`;
}
