import { LoreError } from './types.js';
import { config } from '../config.js';

const dayFmt = new Map<string, Intl.DateTimeFormat>();
/** 설정한 시간대(LORE_TZ, 기본 Asia/Seoul)의 날짜 YYYY-MM-DD. UTC 날짜를 쓰면 한국에서는 오전 9시 전까지 하루 늦다. */
export function localDate(d: Date = new Date(), timeZone = config.timeZone): string {
  let f = dayFmt.get(timeZone);
  if (!f) dayFmt.set(timeZone, (f = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })));
  return f.format(d);
}

/** 그 시간대에서 그 날(YYYY-MM-DD)이 시작하는 순간(epoch ms). 서머타임으로 시차가 바뀌는 날도 맞춘다. */
export function zonedMidnight(date: string, timeZone = config.timeZone): number {
  const utc = Date.parse(`${date}T00:00:00Z`);
  const offset = (t: number) => {
    const f = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const v = Object.fromEntries(f.formatToParts(new Date(t)).map(p => [p.type, p.value]));
    return Date.UTC(+v.year!, +v.month! - 1, +v.day!, +v.hour!, +v.minute!, +v.second!) - t;
  };
  let t = utc - offset(utc);
  t = utc - offset(t); // 그 순간의 시차로 한 번 더 맞춘다
  return t;
}

/** 키 순서와 무관한 JSON 문자열. jsonb는 키 순서를 바꾸므로 비교에 이것을 쓴다. */
export function stableJson(v: unknown): string {
  return JSON.stringify(v, (_k, val) =>
    val && typeof val === 'object' && !Array.isArray(val) ? Object.fromEntries(Object.entries(val).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : val
  );
}


/**
 * 밖에서 들어온 값의 문자열을 점검하고 NFC로 맞춘다.
 * 널 문자와 짝이 없는 서로게이트는 PostgreSQL이 저장하지 못하므로 미리 거절한다.
 * 자모가 풀린(NFD) 한글은 같은 글자인데도 제목 비교와 키워드 검색에서 어긋나므로 합친다.
 */
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

export function cleanInput<T>(v: T): T {
  if (typeof v === 'string') {
    if (v.includes('\u0000') || LONE_SURROGATE.test(v)) throw new LoreError('invalid_argument', '저장할 수 없는 문자(널 문자나 깨진 유니코드)가 들어 있다.', '해당 문자를 지우고 다시 보낸다.');
    return v.normalize('NFC') as T;
  }
  if (Array.isArray(v)) return v.map(cleanInput) as T;
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, cleanInput(x)])) as T;
  return v;
}
