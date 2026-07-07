import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";

interface ItemRow {
  id: string;
  name: string;
  item_description: string | null;
  category: string | null;
  tags: string[];
  photo_path: string | null;
  purchased_at: string | null;
  price: number | null;
  created_at: string;
  locations: { name: string } | null;
  containers: { name: string } | null;
}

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

/** PostgREST or() 필터의 예약 문자를 공백으로 치환 (인젝션/파싱 오류 방지) */
function sanitizeForOrFilter(query: string): string {
  return query.replace(/[,%().{}"'\\]/g, " ").replace(/\s+/g, " ").trim();
}

function textResult(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

function errorResult(error: { message: string }) {
  return {
    content: [{ type: "text" as const, text: `조회 중 오류가 발생했습니다: ${error.message}` }],
    isError: true,
  };
}

/** 요청 사용자의 Supabase 클라이언트로 스코프된 MCP 서버 생성 (stateless — 요청마다 새로 구성) */
export function buildServer(supabase: SupabaseClient): McpServer {
  const server = new McpServer({
    name: "wherewasit",
    version: "0.1.0",
  });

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
        .select(
          "id, name, item_description, category, tags, photo_path, purchased_at, price, created_at, locations(name), containers(name)",
        )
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
        .select(
          "id, name, item_description, category, tags, photo_path, purchased_at, price, created_at, locations(name), containers(name)",
        )
        .eq("id", item_id)
        .is("deleted_at", null)
        .maybeSingle();

      if (error) return errorResult(error);
      if (!data) return textResult("해당 id의 물건을 찾지 못했습니다.");

      const row = data as unknown as ItemRow;
      const lines = [
        `이름: ${row.name}`,
        `위치: ${locationPath(row)}`,
        row.category ? `카테고리: ${row.category}` : null,
        row.tags.length > 0 ? `태그: ${row.tags.map((t) => `#${t}`).join(" ")}` : null,
        row.item_description ? `메모: ${row.item_description}` : null,
        row.purchased_at ? `구매일: ${row.purchased_at.slice(0, 10)}` : null,
        row.price != null ? `구매 가격: ${row.price.toLocaleString("ko-KR")}원` : null,
        `등록일: ${row.created_at.slice(0, 10)}`,
      ].filter(Boolean);
      return textResult(lines.join("\n"));
    },
  );

  return server;
}
