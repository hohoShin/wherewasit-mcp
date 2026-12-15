# wherewasit-mcp

> **상태:** Kakao PlayMCP에 등록된 원격 MCP 서버입니다. 연동 대상인 iOS 앱은 미출시 개인 프로젝트이며, 학습과 포트폴리오 목적으로 공개합니다. 라이선스는 [MIT](LICENSE)입니다.

[WhereWasIt](https://github.com/hohoShin/WhereWasIt) (어디떠라 — 집 안 물건 위치 기록 iOS 앱)의 원격 MCP 서버.

Claude 등 AI 클라이언트에서 "드라이버 어디 뒀지?"라고 물으면 사용자의 물건 위치를 조회해 답할 수 있게 한다.

전체 구현 계획: 앱 레포의 [docs/v1.2-implementation-plan.md](https://github.com/hohoShin/WhereWasIt/blob/main/docs/v1.2-implementation-plan.md) Phase B 참고.

## 아키텍처

- **Node.js 22 + TypeScript** — `@modelcontextprotocol/sdk` **1.29.0 (pin)** + Express, Streamable HTTP transport (stateless)
  - SDK v2(2026-07-28 출시 예정)로는 정식 릴리스 후 공식 codemod(`v1-to-v2`)로 이행
- **인증**: Supabase Auth를 OAuth 2.1 Authorization Server로 사용, 이 서버는 **Resource Server**
  - RFC 9728 Protected Resource Metadata(`/.well-known/oauth-protected-resource`) 제공
  - Bearer 토큰을 Supabase JWKS(`jose`)로 서명·issuer 검증 (SDK `requireBearerAuth` 미들웨어)
  - 검증된 사용자 JWT를 `supabase-js`의 `accessToken` 옵션으로 pass-through → **사용자 격리는 DB의 RLS가 강제**
  - `service_role` 키는 어디에도 사용하지 않음
- **배포**: 자체 DigitalOcean 서버 — Docker 이미지를 **Portainer 스택**으로 배포
  - Claude 커넥터는 HTTPS 필수 → 리버스 프록시에 서브도메인 + TLS 연결 (예: `mcp.<도메인>` → `:3000`)

## 노출 툴

| 툴 | 동작 |
|---|---|
| `find_item(query)` | 이름/메모/태그로 물건 검색, 위치 경로 반환 (예: "거실 > TV장 왼쪽 서랍") |
| `list_locations()` | 등록된 위치와 각 위치의 수납공간 목록 |
| `get_item_detail(item_id)` | 물건 상세 정보 |
| `register_item(name, ...)` | 새 물건 등록 — 위치/수납공간을 **이름**으로 지정 (수납공간만 지정하면 위치 자동 연결), 메모·카테고리·태그·가격·구매일·유통기한·보증기한·바코드 지원 |
| `update_item(item_id, ...)` | 물건 수정/이동 — 전달한 필드만 변경, `null`로 필드 비우기, 위치만 바꾸면 수납공간 연결 해제 |
| `register_location(name, container_names?)` | 새 위치 등록 (수납공간들 일괄 생성 가능), 중복 이름 거부 |
| `register_container(location_name, name)` | 기존 위치에 수납공간 추가 |
| `request_photo_upload(item_id)` | 사진 첨부용 **1회용 업로드 링크** 발급 (10분 유효) — 아래 "사진 업로드" 참고 |

등록/수정 시 `id`는 서버가 `randomUUID()`로 생성하고(스키마에 DB default 없음),
`updated_at`은 DB 트리거가 서버 시각으로 세팅하므로 iOS 앱의 pull 커서 동기화에 그대로 잡힌다.
날짜 입력(`purchased_at`/`expires_at`/`warranty_expires_at`)은 **KST 자정**으로 정규화해 저장하고
표시도 KST 기준 날짜로 변환한다 — iOS 앱의 로컬 자정 정규화(`Date+Korean.startOfDayLocal`)와 일치.

### 사진 업로드

사진 바이트는 LLM 컨텍스트를 통과할 수 없으므로(툴 인자는 모델이 생성하는 JSON),
`request_photo_upload` 툴은 **1회용 업로드 링크**만 발급하고 실제 바이트는 브라우저/curl이
서버(`src/photoUpload.ts`)로 직접 전송한다.

```
request_photo_upload(item_id)                # 티켓 발급 (인메모리, TTL 10분, 256bit 토큰)
  → GET  /upload/:token                      # 업로드 페이지 (사진 선택, canvas로 JPEG 0.8 재인코딩)
  → POST /upload/:token  (image/jpeg, ≤10MB) # Storage 업로드 + items.photo_path 갱신
```

- 저장 규약은 iOS 앱과 동일: Storage `item-photos/<user_id>/<UUID>.jpg`,
  `items.photo_path = "Photos/<UUID>.jpg"` → **앱 동기화 엔진이 자동으로 각 기기에 다운로드**
- 방어: 토큰 1회용(업로드 시도 시 즉시 소모) + TTL, JPEG 매직 바이트 검사, 10MB 제한,
  Storage/DB 접근은 티켓에 보관한 사용자 JWT로 수행되어 RLS 격리 유지
- 기존 사진 교체 시 이전 원격 객체는 best-effort로 삭제
- 터미널 사용자는 `curl -X POST -H "Content-Type: image/jpeg" --data-binary @사진.jpg <링크>`
- 티켓이 인메모리라 서버 재시작 시 발급된 링크는 무효 (단일 인스턴스 전제)

## 로컬 개발

```bash
cp .env.example .env   # Supabase 접속 정보 입력
npm install
npm run dev            # tsx watch
```

## 배포 (Portainer)

1. **Supabase 사전 조건**
   - WhereWasIt 앱과 같은 프로젝트 사용 (스키마/RLS는 앱 레포 `supabase/migrations/` 적용됨)
   - **비대칭 JWT 서명 키 활성화** (Dashboard > Settings > JWT Keys) — 레거시 HS256 방식은 JWKS 미제공
   - **OAuth Server + Dynamic Client Registration 활성화** (Dashboard > Authentication > OAuth Server) — redirect URI 화이트리스트 설정
2. Portainer > Stacks > Add stack > **Repository**에 이 레포 지정 (`docker-compose.yml` 사용)
3. 환경변수 입력: `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `PUBLIC_URL`(예: `https://mcp.example.com`)
   - `PUBLIC_URL`은 **선택** — 미설정 시 요청의 Host/X-Forwarded-* 헤더로 자동 감지하므로,
     배포 후에야 엔드포인트가 나오는 플랫폼이면 비워두고 시작해도 된다.
     주소 확정 후에는 명시를 권장 (Host 헤더 위조 표면 제거)
4. 리버스 프록시에서 `PUBLIC_URL` 서브도메인 → 컨테이너 `:3000` 연결 (TLS 필수)
5. Claude.ai > Settings > Connectors > Add custom connector에 `https://mcp.<도메인>/mcp` 등록
   → Supabase 로그인(Sign in with Apple)으로 인증 왕복 확인 ← **최우선 스파이크**

## 운영 주의사항: Apple client secret 6개월 만료

Claude 커넥터 인증은 Supabase 로그인 페이지의 **웹 Apple 로그인**을 거치는데,
Apple은 웹 OAuth용 client secret으로 **.p8 개인키로 서명한 JWT**를 요구하며
유효기간이 **최대 6개월**이다. 만료되면 커넥터의 Apple 로그인이 실패한다.

- **.p8 키 발급**: Apple Developer > Certificates, Identifiers & Profiles > Keys에서
  "Sign in with Apple" 키 생성 후 다운로드. **재다운로드 불가**이므로 안전한 곳에 보관
  (분실 시 키를 새로 만들어야 함)
- **secret 생성**: 보관한 .p8 키로 client secret JWT 생성
  ([Supabase Apple 가이드](https://supabase.com/docs/guides/auth/social-login/auth-apple)의 생성 도구 참고)
- **갱신 절차 (6개월마다)**: 새 secret JWT 생성 → Supabase Dashboard >
  Authentication > Providers > Apple의 Secret Key 교체 — .p8 키가 있으면 몇 분 작업
- **캘린더에 6개월 주기 리마인더 등록 권장**
- 참고: iOS 앱의 네이티브 로그인(`signInWithIdToken`)은 secret을 쓰지 않으므로
  만료돼도 앱 로그인은 영향 없음 (커넥터의 웹 로그인만 영향)

## 상태

- [x] B-1: 스켈레톤 — Express + Streamable HTTP + JWKS 인증 미들웨어 + 툴 3종 + Docker
- [ ] B-2: DO 서버 Portainer 스택 배포 + HTTPS 서브도메인 연결
- [ ] B-3: Supabase OAuth AS 연동 + Claude 커넥터 인증 왕복 검증 ← 최우선 스파이크
  - [ ] 토큰 audience/resource 클레임 확인 후 aud 검증 추가 (`src/auth.ts` TODO)
- [ ] B-4: RLS 격리 테스트 (2계정)
- [x] B-5: rate limit / 로깅 — IP별 고정 윈도우(/mcp 60회/분, /upload 30회/분, 인메모리),
  요청 한 줄 로깅(업로드 토큰 마스킹, healthz 제외), `trust proxy` 설정
