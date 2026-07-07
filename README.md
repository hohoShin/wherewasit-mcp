# wherewasit-mcp

[WhereWasIt](https://github.com/hohoShin/WhereWasIt) (어디떠라 — 집 안 물건 위치 기록 iOS 앱)의 원격 MCP 서버.

Claude 등 AI 클라이언트에서 "드라이버 어디 뒀지?"라고 물으면 사용자의 물건 위치를 조회해 답할 수 있게 한다.

전체 구현 계획: 앱 레포의 [docs/v1.2-implementation-plan.md](https://github.com/hohoShin/WhereWasIt/blob/feature/v1.2-sync-mcp/docs/v1.2-implementation-plan.md) Phase B 참고.

## 아키텍처

- **FastMCP (Python 3.12+)** + Streamable HTTP transport
- **인증**: Supabase Auth를 OAuth 2.1 Authorization Server로 직접 사용 (Supabase-as-AS)
  - 이 서버는 Resource Server — RFC 9728 Protected Resource Metadata 제공, Bearer 토큰을 Supabase JWKS로 검증
  - 사용자 격리는 애플리케이션 코드가 아닌 **Supabase RLS(DB 레벨)** 가 강제
  - `service_role` 키는 어디에도 사용하지 않음 — 모든 DB 호출은 사용자 본인의 JWT pass-through
- **배포**: 자체 DigitalOcean 서버 — Docker 이미지를 **Portainer 스택**으로 배포
  - Claude 커넥터는 HTTPS 필수 → 서버 리버스 프록시에 서브도메인 + TLS 연결 (예: `mcp.<도메인>`)

## 노출 툴

| 툴 | 동작 |
|---|---|
| `find_item(query)` | 이름/메모/태그로 물건 검색, 위치 경로 반환 (예: "거실 > TV장 왼쪽 서랍") |
| `list_locations()` | 등록된 위치/수납공간 트리 |
| `get_item_detail(item_id)` | 물건 상세 정보 |

## 상태

- [ ] B-1: FastMCP 스켈레톤 (pyproject, Dockerfile, docker-compose.yml)
- [ ] B-2: DO 서버 Portainer 스택 배포 + HTTPS 서브도메인 연결
- [ ] B-3: Supabase OAuth AS 연동 + Claude 커넥터 인증 왕복 검증 ← 최우선 스파이크
- [ ] B-4: 툴 구현 + RLS 격리 테스트
- [ ] B-5: rate limit / 로깅
