import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { issueUploadTicket } from "./photoUpload.js";

/** 요청 사용자 컨텍스트 — 사진 업로드 티켓 발급에 필요 */
export interface ServerContext {
  /** JWT sub 클레임 (= Supabase user id) */
  userId: string;
  /** 검증된 사용자 JWT 원문 */
  userJwt: string;
  /** 업로드 링크의 베이스 URL */
  publicUrl: string;
}

interface ItemRow {
  id: string;
  name: string;
  item_description: string | null;
  category: string | null;
  tags: string[];
  photo_path: string | null;
  purchased_at: string | null;
  price: number | null;
  expires_at: string | null;
  warranty_expires_at: string | null;
  barcode: string | null;
  created_at: string;
  locations: { name: string } | null;
  containers: { name: string } | null;
}

const ITEM_SELECT =
  "id, name, item_description, category, tags, photo_path, purchased_at, price, " +
  "expires_at, warranty_expires_at, barcode, created_at, locations(name), containers(name)";

/** "거실 > TV장 왼쪽 서랍" 형태의 위치 경로 */
function locationPath(row: ItemRow): string {
  const parts = [row.locations?.name, row.containers?.name].filter(Boolean);
  return parts.length > 0 ? parts.join(" > ") : "위치 미지정";
}

function formatItemLine(row: ItemRow, index?: number): string {
  const prefix = index !== undefined ? `${index + 1}. ` : "";
  const extras: string[] = [];
  if (row.category) extras.push(`카테고리: ${row.category}`);
  if (row.tags.length > 0) extras.push(`태그: ${row.tags.map((t) => `#${t}`).join(" ")}`);
  if (row.item_description) extras.push(`메모: ${row.item_description}`);

  let line = `${prefix}${row.name} — ${locationPath(row)} (id: ${row.id})`;
  if (extras.length > 0) line += `\n   ${extras.join(" · ")}`;
  return line;
}

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

/** timestamptz 문자열을 KST 기준 YYYY-MM-DD로 변환 (UTC 그대로 자르면 하루 밀림) */
function kstDate(timestamp: string): string {
  return new Date(new Date(timestamp).getTime() + KST_OFFSET_MS).toISOString().slice(0, 10);
}

/** YYYY-MM-DD 입력을 KST 자정 timestamptz로 정규화 — iOS 앱의 로컬 자정 정규화와 맞춤 */
function kstMidnight(date: string | null | undefined): string | null {
  return date ? `${date}T00:00:00+09:00` : null;
}

function formatItemDetail(row: ItemRow): string {
  return [
    `이름: ${row.name}`,
    `위치: ${locationPath(row)}`,
    row.category ? `카테고리: ${row.category}` : null,
    row.tags.length > 0 ? `태그: ${row.tags.map((t) => `#${t}`).join(" ")}` : null,
    row.item_description ? `메모: ${row.item_description}` : null,
    row.purchased_at ? `구매일: ${kstDate(row.purchased_at)}` : null,
    row.price != null ? `구매 가격: ${row.price.toLocaleString("ko-KR")}원` : null,
    row.expires_at ? `유통기한: ${kstDate(row.expires_at)}` : null,
    row.warranty_expires_at ? `보증기한: ${kstDate(row.warranty_expires_at)}` : null,
    row.barcode ? `바코드: ${row.barcode}` : null,
    `등록일: ${kstDate(row.created_at)}`,
    `id: ${row.id}`,
  ]
    .filter(Boolean)
    .join("\n");
}

/** PostgREST or() 필터의 예약 문자를 공백으로 치환 (인젝션/파싱 오류 방지) */
function sanitizeForOrFilter(query: string): string {
  return query.replace(/[,%().{}"'\\]/g, " ").replace(/\s+/g, " ").trim();
}

function textResult(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

function errorText(text: string) {
  return { content: [{ type: "text" as const, text }], isError: true };
}

function errorResult(error: { message: string }) {
  return errorText(`조회 중 오류가 발생했습니다: ${error.message}`);
}

/** YYYY-MM-DD 형태의 날짜 입력 (timestamptz 컬럼에 그대로 전달) */
const dateString = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD 형식이어야 합니다");

const normalizeName = (s: string) => s.trim().toLowerCase();

/**
 * 이름으로 행 매칭 — 정확 일치 → 부분 일치(양방향 포함) → 토큰 일치(질의의 모든 단어가
 * 이름에 포함, 예: "TV장 서랍" → "TV장 왼쪽 서랍") 순으로 시도.
 * 후보가 여럿이면 candidates로 반환해 호출부가 재질문하게 한다.
 */
function matchByName<T extends { name: string }>(
  rows: T[],
  query: string,
): { match?: T; candidates?: T[] } {
  const q = normalizeName(query);
  const tiers: ((name: string) => boolean)[] = [
    (name) => name === q,
    (name) => name.includes(q) || q.includes(name),
    (name) => q.split(/\s+/).every((token) => name.includes(token)),
  ];
  for (const predicate of tiers) {
    const hits = rows.filter((r) => predicate(normalizeName(r.name)));
    if (hits.length === 1) return { match: hits[0] };
    if (hits.length > 1) return { candidates: hits };
  }
  return {};
}

interface ResolvedPlace {
  locationId: string | null;
  containerId: string | null;
}

/**
 * 위치/수납공간 이름을 id로 해석.
 * - 수납공간만 지정되면 그 수납공간이 속한 위치를 자동으로 따라간다.
 * - 못 찾으면 등록된 이름 목록을 담은 안내 문구를 반환한다.
 */
async function resolvePlace(
  supabase: SupabaseClient,
  locationName: string | undefined,
  containerName: string | undefined,
): Promise<ResolvedPlace | { errorMessage: string }> {
  let locationId: string | null = null;

  if (locationName) {
    const { data, error } = await supabase
      .from("locations")
      .select("id, name")
      .is("deleted_at", null);
    if (error) return { errorMessage: `위치 조회 중 오류가 발생했습니다: ${error.message}` };

    const rows = data ?? [];
    const { match, candidates } = matchByName(rows, locationName);
    if (candidates) {
      return {
        errorMessage: `'${locationName}'에 해당하는 위치가 여러 개입니다: ${candidates.map((r) => r.name).join(", ")}. 정확한 이름으로 다시 지정해주세요.`,
      };
    }
    if (!match) {
      const available = rows.map((r) => r.name).join(", ") || "없음";
      return {
        errorMessage: `'${locationName}' 위치를 찾지 못했습니다. 등록된 위치: ${available}`,
      };
    }
    locationId = match.id;
  }

  let containerId: string | null = null;

  if (containerName) {
    let query = supabase
      .from("containers")
      .select("id, name, location_id")
      .is("deleted_at", null);
    if (locationId) query = query.eq("location_id", locationId);
    const { data, error } = await query;
    if (error) return { errorMessage: `수납공간 조회 중 오류가 발생했습니다: ${error.message}` };

    const rows = data ?? [];
    const { match, candidates } = matchByName(rows, containerName);
    if (candidates) {
      return {
        errorMessage: `'${containerName}'에 해당하는 수납공간이 여러 개입니다: ${candidates.map((r) => r.name).join(", ")}. 정확한 이름으로 다시 지정해주세요.`,
      };
    }
    if (!match) {
      const scope = locationName ? `'${locationName}' 위치의 수납공간` : "등록된 수납공간";
      const available = rows.map((r) => r.name).join(", ") || "없음";
      return {
        errorMessage: `'${containerName}' 수납공간을 찾지 못했습니다. ${scope}: ${available}`,
      };
    }
    containerId = match.id;
    if (!locationId) locationId = match.location_id;
  }

  return { locationId, containerId };
}

/** 요청 사용자의 Supabase 클라이언트로 스코프된 MCP 서버 생성 (stateless — 요청마다 새로 구성) */
export function buildServer(supabase: SupabaseClient, ctx: ServerContext): McpServer {
  const server = new McpServer(
    {
      name: "wherewasit",
      version: "0.1.0",
    },
    {
      instructions: [
        "사용자의 집 안 물건 위치 기록 앱 '어디떠라(WhereWasIt)'의 개인 데이터에 접근한다.",
        '- "~어디 뒀지?" → find_item으로 검색하고 위치 경로를 답한다. 상세 정보는 get_item_detail.',
        '- "~에 넣었어/뒀어" 같은 서술형 발화도 물건 등록(register_item) 또는 이동(update_item) 요청으로 해석한다.',
        "- 물건 등록은 register_item, 수정/이동은 update_item. 위치와 수납공간은 id가 아니라 이름으로 지정하며,",
        "  사용자가 말한 위치가 모호하면 list_locations로 등록된 이름을 먼저 확인한다.",
        "- 없는 위치/수납공간은 register_location, register_container로 만들 수 있다.",
        "- update_item은 전달한 필드만 바꾸고, null을 주면 그 필드를 비운다.",
        "- 사진 첨부는 request_photo_upload로 1회용 업로드 링크를 발급해 사용자에게 그대로 전달한다.",
        "  채팅에 첨부된 이미지를 툴 인자로 넘길 수는 없다.",
        "- 날짜는 YYYY-MM-DD 형식이며 한국 시간(KST) 기준으로 저장된다.",
      ].join("\n"),
    },
  );

  server.registerTool(
    "find_item",
    {
      title: "물건 찾기",
      description:
        "집 안 물건을 이름/메모/태그로 검색하고 보관 위치 경로를 반환합니다. " +
        '예: "드라이버" → "드라이버 세트 — 거실 > TV장 왼쪽 서랍"',
      inputSchema: {
        query: z.string().min(1).describe("찾을 물건의 이름, 태그 또는 메모 키워드"),
      },
    },
    async ({ query }) => {
      const q = sanitizeForOrFilter(query);
      if (!q) return textResult("검색어가 비어 있습니다.");

      const { data, error } = await supabase
        .from("items")
        .select(ITEM_SELECT)
        .is("deleted_at", null)
        .or(`name.ilike.%${q}%,item_description.ilike.%${q}%,tags.cs.{"${q}"}`)
        .limit(20);

      if (error) return errorResult(error);
      const rows = (data ?? []) as unknown as ItemRow[];
      if (rows.length === 0) {
        return textResult(`'${query}'에 해당하는 물건을 찾지 못했습니다.`);
      }
      const lines = rows.map((row, i) => formatItemLine(row, i));
      return textResult(`'${query}' 검색 결과 ${rows.length}건:\n\n${lines.join("\n")}`);
    },
  );

  server.registerTool(
    "list_locations",
    {
      title: "위치 목록",
      description: "등록된 모든 위치와 각 위치의 수납공간 목록을 반환합니다.",
      inputSchema: {},
    },
    async () => {
      const [locationsResult, containersResult] = await Promise.all([
        supabase
          .from("locations")
          .select("id, name")
          .is("deleted_at", null)
          .order("created_at", { ascending: true }),
        supabase
          .from("containers")
          .select("id, name, location_id")
          .is("deleted_at", null)
          .order("created_at", { ascending: true }),
      ]);

      if (locationsResult.error) return errorResult(locationsResult.error);
      if (containersResult.error) return errorResult(containersResult.error);

      const locations = locationsResult.data ?? [];
      const containers = containersResult.data ?? [];
      if (locations.length === 0) {
        return textResult("등록된 위치가 없습니다.");
      }

      const lines = locations.map((location) => {
        const children = containers
          .filter((c) => c.location_id === location.id)
          .map((c) => `  - ${c.name}`);
        return [`■ ${location.name}`, ...children].join("\n");
      });
      return textResult(`등록된 위치 ${locations.length}곳:\n\n${lines.join("\n")}`);
    },
  );

  server.registerTool(
    "get_item_detail",
    {
      title: "물건 상세",
      description: "물건 id로 상세 정보(위치 경로, 메모, 구매 정보 등)를 조회합니다.",
      inputSchema: {
        item_id: z.string().uuid().describe("find_item 결과에 포함된 물건 id (UUID)"),
      },
    },
    async ({ item_id }) => {
      const { data, error } = await supabase
        .from("items")
        .select(ITEM_SELECT)
        .eq("id", item_id)
        .is("deleted_at", null)
        .maybeSingle();

      if (error) return errorResult(error);
      if (!data) return textResult("해당 id의 물건을 찾지 못했습니다.");

      return textResult(formatItemDetail(data as unknown as ItemRow));
    },
  );

  server.registerTool(
    "register_item",
    {
      title: "물건 등록",
      description:
        "새 물건을 등록합니다. 위치/수납공간은 이름으로 지정하며(list_locations로 확인 가능), " +
        '수납공간만 지정하면 해당 위치가 자동으로 연결됩니다. 예: "건전지를 거실 TV장 왼쪽 서랍에 등록"',
      inputSchema: {
        name: z.string().min(1).describe("물건 이름"),
        location_name: z
          .string()
          .optional()
          .describe('보관 위치 이름 (예: "거실"). 생략 시 위치 미지정으로 등록'),
        container_name: z
          .string()
          .optional()
          .describe('수납공간 이름 (예: "TV장 왼쪽 서랍")'),
        description: z.string().optional().describe("메모"),
        category: z.string().optional().describe("카테고리"),
        tags: z.array(z.string()).optional().describe("태그 목록 (# 없이)"),
        price: z.number().nonnegative().optional().describe("구매 가격(원)"),
        purchased_at: dateString.optional().describe("구매일 (YYYY-MM-DD)"),
        expires_at: dateString.optional().describe("유통기한 (YYYY-MM-DD)"),
        warranty_expires_at: dateString.optional().describe("보증기한 (YYYY-MM-DD)"),
        barcode: z.string().optional().describe("바코드 번호"),
      },
    },
    async (args) => {
      const place = await resolvePlace(supabase, args.location_name, args.container_name);
      if ("errorMessage" in place) return errorText(place.errorMessage);

      const { data, error } = await supabase
        .from("items")
        .insert({
          id: randomUUID(),
          name: args.name.trim(),
          location_id: place.locationId,
          container_id: place.containerId,
          item_description: args.description ?? null,
          category: args.category ?? null,
          tags: args.tags ?? [],
          price: args.price ?? null,
          purchased_at: kstMidnight(args.purchased_at),
          expires_at: kstMidnight(args.expires_at),
          warranty_expires_at: kstMidnight(args.warranty_expires_at),
          barcode: args.barcode ?? null,
        })
        .select(ITEM_SELECT)
        .single();

      if (error) return errorText(`등록 중 오류가 발생했습니다: ${error.message}`);

      const row = data as unknown as ItemRow;
      return textResult(`물건을 등록했습니다.\n\n${formatItemDetail(row)}`);
    },
  );

  server.registerTool(
    "update_item",
    {
      title: "물건 수정",
      description:
        "물건 정보를 수정하거나 다른 위치로 이동합니다. 전달한 필드만 변경되며, " +
        "null을 전달하면 해당 필드를 비웁니다. 위치만 바꾸면 기존 수납공간 연결은 해제됩니다.",
      inputSchema: {
        item_id: z.string().uuid().describe("find_item 결과에 포함된 물건 id (UUID)"),
        name: z.string().min(1).optional().describe("새 이름"),
        location_name: z
          .string()
          .optional()
          .describe("이동할 위치 이름. 수납공간 없이 위치만 지정하면 수납공간 연결이 해제됨"),
        container_name: z
          .string()
          .nullable()
          .optional()
          .describe("이동할 수납공간 이름. null이면 수납공간 연결 해제"),
        description: z.string().nullable().optional().describe("메모 (null이면 삭제)"),
        category: z.string().nullable().optional().describe("카테고리 (null이면 삭제)"),
        tags: z.array(z.string()).optional().describe("태그 전체 교체 (빈 배열이면 모두 제거)"),
        price: z.number().nonnegative().nullable().optional().describe("구매 가격(원, null이면 삭제)"),
        purchased_at: dateString.nullable().optional().describe("구매일 (YYYY-MM-DD, null이면 삭제)"),
        expires_at: dateString.nullable().optional().describe("유통기한 (YYYY-MM-DD, null이면 삭제)"),
        warranty_expires_at: dateString.nullable().optional().describe("보증기한 (YYYY-MM-DD, null이면 삭제)"),
        barcode: z.string().nullable().optional().describe("바코드 번호 (null이면 삭제)"),
      },
    },
    async ({ item_id, ...args }) => {
      const { data: current, error: fetchError } = await supabase
        .from("items")
        .select("id")
        .eq("id", item_id)
        .is("deleted_at", null)
        .maybeSingle();
      if (fetchError) return errorResult(fetchError);
      if (!current) return textResult("해당 id의 물건을 찾지 못했습니다.");

      const patch: Record<string, unknown> = {};
      if (args.name !== undefined) patch.name = args.name.trim();
      if (args.description !== undefined) patch.item_description = args.description;
      if (args.category !== undefined) patch.category = args.category;
      if (args.tags !== undefined) patch.tags = args.tags;
      if (args.price !== undefined) patch.price = args.price;
      if (args.purchased_at !== undefined) patch.purchased_at = kstMidnight(args.purchased_at);
      if (args.expires_at !== undefined) patch.expires_at = kstMidnight(args.expires_at);
      if (args.warranty_expires_at !== undefined) patch.warranty_expires_at = kstMidnight(args.warranty_expires_at);
      if (args.barcode !== undefined) patch.barcode = args.barcode;

      if (args.location_name !== undefined || args.container_name !== undefined) {
        const place = await resolvePlace(
          supabase,
          args.location_name,
          args.container_name ?? undefined,
        );
        if ("errorMessage" in place) return errorText(place.errorMessage);

        // 위치만 이동하면 기존 수납공간은 새 위치와 어긋나므로 연결 해제
        if (args.location_name !== undefined) patch.location_id = place.locationId;
        if (args.container_name !== undefined) {
          patch.container_id = place.containerId;
          // 수납공간만 지정된 경우 그 수납공간의 위치를 따라감
          if (place.locationId !== null) patch.location_id = place.locationId;
        } else if (args.location_name !== undefined) {
          patch.container_id = null;
        }
      }

      if (Object.keys(patch).length === 0) {
        return textResult("변경할 내용이 없습니다. 수정할 필드를 함께 전달해주세요.");
      }

      const { data, error } = await supabase
        .from("items")
        .update(patch)
        .eq("id", item_id)
        .is("deleted_at", null)
        .select(ITEM_SELECT)
        .single();

      if (error) return errorText(`수정 중 오류가 발생했습니다: ${error.message}`);

      const row = data as unknown as ItemRow;
      return textResult(`물건 정보를 수정했습니다.\n\n${formatItemDetail(row)}`);
    },
  );

  server.registerTool(
    "register_location",
    {
      title: "위치 등록",
      description:
        "새 보관 위치를 등록합니다 (예: 거실, 창고). container_names로 수납공간들을 함께 만들 수 있습니다. " +
        '예: "베란다에 수납장이랑 공구함 만들어줘"',
      inputSchema: {
        name: z.string().min(1).describe('위치 이름 (예: "베란다")'),
        container_names: z
          .array(z.string().min(1))
          .optional()
          .describe('함께 만들 수납공간 이름 목록 (예: ["수납장", "공구함"])'),
      },
    },
    async ({ name, container_names }) => {
      const { data: existing, error: listError } = await supabase
        .from("locations")
        .select("id, name")
        .is("deleted_at", null);
      if (listError) return errorResult(listError);

      const trimmed = name.trim();
      if ((existing ?? []).some((l) => normalizeName(l.name) === normalizeName(trimmed))) {
        return errorText(`'${trimmed}' 위치가 이미 있습니다. list_locations로 확인해보세요.`);
      }

      const locationId = randomUUID();
      const { error: insertError } = await supabase
        .from("locations")
        .insert({ id: locationId, name: trimmed });
      if (insertError) return errorText(`위치 등록 중 오류가 발생했습니다: ${insertError.message}`);

      const containers = (container_names ?? []).map((c) => c.trim()).filter(Boolean);
      if (containers.length > 0) {
        const { error: containerError } = await supabase.from("containers").insert(
          containers.map((c) => ({ id: randomUUID(), location_id: locationId, name: c })),
        );
        if (containerError) {
          return errorText(
            `위치 '${trimmed}'는 만들었지만 수납공간 등록에 실패했습니다: ${containerError.message}`,
          );
        }
      }

      const lines = [`'${trimmed}' 위치를 등록했습니다.`];
      if (containers.length > 0) {
        lines.push(`수납공간: ${containers.join(", ")}`);
      }
      return textResult(lines.join("\n"));
    },
  );

  server.registerTool(
    "register_container",
    {
      title: "수납공간 등록",
      description: '기존 위치에 수납공간을 추가합니다. 예: "거실에 TV장 오른쪽 서랍 추가해줘"',
      inputSchema: {
        location_name: z.string().min(1).describe('수납공간이 속할 위치 이름 (예: "거실")'),
        name: z.string().min(1).describe('수납공간 이름 (예: "TV장 오른쪽 서랍")'),
      },
    },
    async ({ location_name, name }) => {
      const place = await resolvePlace(supabase, location_name, undefined);
      if ("errorMessage" in place) return errorText(place.errorMessage);

      const { data: siblings, error: listError } = await supabase
        .from("containers")
        .select("id, name")
        .eq("location_id", place.locationId)
        .is("deleted_at", null);
      if (listError) return errorResult(listError);

      const trimmed = name.trim();
      if ((siblings ?? []).some((c) => normalizeName(c.name) === normalizeName(trimmed))) {
        return errorText(`'${location_name}'에 '${trimmed}' 수납공간이 이미 있습니다.`);
      }

      const { error: insertError } = await supabase
        .from("containers")
        .insert({ id: randomUUID(), location_id: place.locationId, name: trimmed });
      if (insertError) return errorText(`수납공간 등록 중 오류가 발생했습니다: ${insertError.message}`);

      return textResult(`'${location_name}' 위치에 '${trimmed}' 수납공간을 추가했습니다.`);
    },
  );

  server.registerTool(
    "request_photo_upload",
    {
      title: "사진 업로드 링크",
      description:
        "물건에 사진을 첨부할 수 있는 1회용 업로드 링크를 발급합니다 (10분 유효). " +
        "사용자가 브라우저에서 링크를 열어 사진을 선택하면 물건에 첨부되고 " +
        "iOS 앱 동기화 시 모든 기기에 반영됩니다. 기존 사진이 있으면 교체됩니다.",
      inputSchema: {
        item_id: z.string().uuid().describe("find_item 결과에 포함된 물건 id (UUID)"),
      },
    },
    async ({ item_id }) => {
      const { data, error } = await supabase
        .from("items")
        .select("id, name")
        .eq("id", item_id)
        .is("deleted_at", null)
        .maybeSingle();
      if (error) return errorResult(error);
      if (!data) return textResult("해당 id의 물건을 찾지 못했습니다.");

      const { token, ttlMinutes } = issueUploadTicket({
        itemId: item_id,
        itemName: data.name,
        userId: ctx.userId,
        userJwt: ctx.userJwt,
      });
      const url = `${ctx.publicUrl}/upload/${token}`;
      return textResult(
        [
          `'${data.name}' 사진 업로드 링크 (${ttlMinutes}분 유효, 1회용):`,
          url,
          "",
          "브라우저(휴대폰 가능)에서 링크를 열어 사진을 선택하면 자동으로 첨부됩니다.",
          "터미널에서 올리려면:",
          `curl -X POST -H "Content-Type: image/jpeg" --data-binary @사진.jpg "${url}"`,
        ].join("\n"),
      );
    },
  );

  return server;
}
