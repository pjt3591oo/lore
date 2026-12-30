// 받은편지함: 내가 볼 것(내 이슈 소식, 검토할 제안, 내 제안의 결과, 내 도메인의 재검토 요청)을 볼 때마다 모은다.
// 저장하는 것은 읽음·미루기·보관 상태뿐이다. 항목 키에 사건을 넣어, 새 소식이 생기면 다시 안 읽음으로 나타난다.
import { db } from '../db.js';
import { loadDomains, ownsDomain, readableDomains } from './access.js';
import { listProposals } from './proposals.js';
import { maskReviewRequests } from './units.js';
import type { Principal } from './types.js';

const DAYS = 30;

export interface InboxItem {
  item: string;
  kind: 'issue' | 'review' | 'decided' | 'request';
  title: string;
  detail: string;
  link: string;
  at: string;
  /** 이 항목에 묶인 소식 수 */
  count: number;
  unread: boolean;
  snoozed_until: string | null;
}

type Raw = Omit<InboxItem, 'unread' | 'snoozed_until'>;

const STATUS: Record<string, string> = { backlog: '백로그', todo: '할 일', in_progress: '진행 중', done: '완료', canceled: '취소' };
const FIELD: Record<string, string> = { title: '제목', description: '설명', priority: '우선순위', labels: '라벨', parent: '상위 이슈', blocked_by: '막는 이슈', cycle: '사이클', due_on: '마감일', estimate: '추정', unit_ids: '관련 지식' };
const DECISION: Record<string, string> = { approved: '승인됐다', auto_approved: '자동 승인됐다', rejected: '반려됐다' };

function describe(action: string, d: any, me: string): string {
  if (action === 'issue_comment') return d.mentions?.includes(me) ? '댓글에서 나를 불렀다' : '댓글을 남겼다';
  if (action === 'issue_create') return d.assignee === me ? '나에게 맡겼다' : '이슈를 만들었다';
  const ch = d.changes ?? {};
  const out: string[] = [];
  if (ch.assignee) out.push(ch.assignee[1] === me ? '나에게 맡겼다' : `담당자를 ${ch.assignee[1] ?? '없음'}(으)로 바꿨다`);
  if (ch.status) out.push(`상태를 ${STATUS[ch.status[1]] ?? ch.status[1]}(으)로 바꿨다`);
  const rest = Object.keys(ch).filter(k => FIELD[k]).map(k => FIELD[k]);
  if (rest.length) out.push(`${rest.join(', ')} 항목을 고쳤다`);
  return out.join(', ');
}

async function collect(p: Principal): Promise<Raw[]> {
  const readable = await readableDomains(p);
  const domains = await loadDomains();
  const out: Raw[] = [];

  // 내가 만들었거나 맡았거나 댓글을 단 이슈에 다른 사람이 남긴 소식. 이슈마다 하나로 묶는다.
  const events = (
    await db().query(
      `SELECT DISTINCT ON (a.target) a.id, a.at, a.actor, a.action, a.detail, i.title, i.project_key || '-' || i.number AS key,
              count(*) OVER (PARTITION BY a.target)::int AS n
         FROM audit_log a JOIN issues i ON i.id = a.target JOIN projects pj ON pj.key = i.project_key
        WHERE a.action IN ('issue_create','issue_update','issue_comment') AND a.at > now() - make_interval(days => $3)
          AND a.actor->>'user' IS DISTINCT FROM $1 AND pj.domain = ANY($2)
          -- 지운 댓글의 소식은 보이지 않는다
          AND (a.action <> 'issue_comment' OR EXISTS (SELECT 1 FROM issue_comments ic WHERE ic.id = a.detail->>'comment_id'))
          AND (i.assignee = $1 OR i.created_by->>'user' = $1 OR EXISTS (SELECT 1 FROM issue_comments ic WHERE ic.issue_id = i.id AND (ic.author->>'user' = $1 OR $1 = ANY(ic.mentions))))
        ORDER BY a.target, a.id DESC`,
      [p.user, readable, DAYS]
    )
  ).rows;
  for (const e of events)
    out.push({ item: `issue:${e.key}:${e.id}`, kind: 'issue', title: `${e.key} ${e.title}`, detail: `${e.actor?.user ?? '시스템'}: ${describe(e.action, e.detail, p.user)}`, link: `/issues/${e.key}`, at: new Date(e.at).toISOString(), count: e.n });

  for (const pr of await listProposals(p, { status: 'pending' })) {
    if (!pr.can_review || pr.outdated || pr.proposed_by?.user === p.user) continue;
    out.push({ item: `review:${pr.id}`, kind: 'review', title: pr.target_title ?? (pr.unit as any)?.title ?? pr.id, detail: `${pr.proposed_by?.user ?? '시스템'}의 제안이 검토를 기다린다: ${pr.reason}`, link: `/review/${pr.id}`, at: pr.created_at, count: 1 });
  }

  const decided = (
    await db().query(
      `SELECT pr.id, pr.status, pr.review_note, pr.decided_at, COALESCE(u.title, pr.unit->>'title') AS title
         FROM proposals pr LEFT JOIN units u ON u.id = pr.target_id
        WHERE pr.proposed_by->>'user' = $1 AND pr.status IN ('approved','auto_approved','rejected') AND pr.reviewed_by->>'user' IS DISTINCT FROM $1
          AND pr.decided_at > now() - make_interval(days => $3) AND pr.domain = ANY($2) AND (u.id IS NULL OR u.domain = ANY($2))`,
      [p.user, readable, DAYS]
    )
  ).rows;
  for (const d of decided)
    out.push({ item: `decided:${d.id}`, kind: 'decided', title: d.title ?? d.id, detail: `내 제안이 ${DECISION[d.status]}${d.review_note ? `: ${d.review_note}` : ''}`, link: `/review/${d.id}`, at: new Date(d.decided_at).toISOString(), count: 1 });

  // 재검토 요청은 고칠 수 있는 사람(도메인 소유자)에게만 보낸다
  const mine = p.scopes.includes('propose') ? readable.filter(d => ownsDomain(p, domains, d)) : [];
  const units = (await db().query(`SELECT id, title, review_requested FROM units WHERE status = 'active' AND review_requested IS NOT NULL AND domain = ANY($1)`, [mine])).rows;
  for (const u of await maskReviewRequests(p, units, readable))
    out.push({ item: `request:${u.id}:${u.review_requested.at}`, kind: 'request', title: u.title, detail: `재검토 요청: ${u.review_requested.reason}`, link: `/units/${u.id}`, at: new Date(u.review_requested.at).toISOString(), count: 1 });

  return out;
}

export async function inbox(p: Principal, view: 'inbox' | 'snoozed' | 'done' = 'inbox'): Promise<{ items: InboxItem[]; unread: number }> {
  const raw = await collect(p);
  const state = new Map(
    (await db().query('SELECT item, read_at, snoozed_until, done_at FROM inbox_state WHERE user_name = $1 AND item = ANY($2)', [p.user, raw.map(r => r.item)])).rows.map(r => [r.item as string, r])
  );
  const now = Date.now();
  const all = raw.map(r => {
    const s = state.get(r.item);
    const until = s?.snoozed_until ? new Date(s.snoozed_until) : null;
    const place = s?.done_at ? 'done' : until && until.getTime() > now ? 'snoozed' : 'inbox';
    return { ...r, unread: !s?.read_at, snoozed_until: place === 'snoozed' ? until!.toISOString() : null, place };
  });
  const items = all.filter(i => i.place === view).sort((a, b) => b.at.localeCompare(a.at)).map(({ place: _, ...i }) => i);
  return { items, unread: all.filter(i => i.place === 'inbox' && i.unread).length };
}

/** 미루면 안 읽음으로 되돌려, 다시 나타날 때 새 소식처럼 보이게 한다 */
export async function setInboxState(p: Principal, items: string[], action: 'read' | 'unread' | 'done' | 'restore' | 'snooze', until?: string): Promise<void> {
  const set = {
    read: 'read_at = now()',
    unread: 'read_at = NULL',
    done: 'done_at = now(), read_at = now(), snoozed_until = NULL',
    restore: 'done_at = NULL, snoozed_until = NULL',
    snooze: 'snoozed_until = $3, read_at = NULL, done_at = NULL'
  }[action];
  await db().query(`INSERT INTO inbox_state (user_name, item) SELECT $1, unnest($2::text[]) ON CONFLICT DO NOTHING`, [p.user, items]);
  await db().query(`UPDATE inbox_state SET ${set}, updated_at = now() WHERE user_name = $1 AND item = ANY($2)`, action === 'snooze' ? [p.user, items, until] : [p.user, items]);
}
