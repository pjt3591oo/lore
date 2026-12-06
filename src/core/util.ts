/** 키 순서와 무관한 JSON 문자열. jsonb는 키 순서를 바꾸므로 비교에 이것을 쓴다. */
export function stableJson(v: unknown): string {
  return JSON.stringify(v, (_k, val) =>
    val && typeof val === 'object' && !Array.isArray(val) ? Object.fromEntries(Object.entries(val).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : val
  );
}
