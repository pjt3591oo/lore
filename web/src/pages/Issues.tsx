// 이슈: 목록과 보드, 내 이슈, 이슈 상세.
import { useState, type ReactNode } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import { Badge, Box, Button, Card, Flex, Grid, Heading, IconButton, SegmentedControl, Select, Text, TextArea, TextField } from '@radix-ui/themes';
import { Cross2Icon, MagnifyingGlassIcon, Pencil1Icon, PlusIcon } from '@radix-ui/react-icons';
import { api } from '../api';
import { ErrorBox, Field, Loadable, Markdown, Muted, Notice, PageHeader, RLink, SectionTitle, StatusBadge, ACTION_LABEL, TypeBadge, actorText, fmtDate, useLoad } from '../ui';
import { AssigneePick, BlockedBadge, CyclePick, DueBadge, ISSUE_STATUS, IssueRow, PRIORITY, Person, PriorityIcon, PriorityPick, STATUS_ORDER, StatusMenu, StatusPick, useIssuePatch, useWork } from '../work';
import { RouterTitle } from './shared';

export function IssuesPage() {
  const { project } = useParams();
  const { tick, me, newIssue } = useWork();
  const [sp, setSp] = useSearchParams();
  const [err, setErr] = useState<Error | null>(null);
  const patch = useIssuePatch();
  const [q, setQ] = useState(sp.get('q') ?? '');
  const f = { label: sp.get('label') ?? '', priority: sp.get('priority') ?? '', assignee: sp.get('assignee') ?? '', cycle: sp.get('cycle') ?? '', q: sp.get('q') ?? '' };
  const board = sp.get('view') === 'board';
  const set = (k: string, v: string) => {
    const n = new URLSearchParams(sp);
    if (v) n.set(k, v);
    else n.delete(k);
    setSp(n, { replace: true });
  };
  const list = useLoad<{ issues: any[]; total: number }>(() => api('/issues?' + new URLSearchParams({ project: project!, ...f })), [project, f.assignee, f.cycle, f.q, f.label, f.priority]);
  useRefresh(tick, list.reload);
  const members = useLoad<string[]>(() => api(`/projects/${project}/members`), [project]);
  const cycles = useLoad<any[]>(() => api(`/projects/${project}/cycles`), [project]);
  const labels = useLoad<string[]>(() => api(`/projects/${project}/labels`), [project]);
  useRefresh(tick, labels.reload);
  const move = (key: string, status: string) => {
    setErr(null);
    patch(key, { status }).catch(setErr);
  };
  return (
    <>
      <PageHeader title="이슈" actions={
        <SegmentedControl.Root value={board ? 'board' : 'list'} onValueChange={v => set('view', v === 'board' ? 'board' : '')}>
          <SegmentedControl.Item value="list">목록</SegmentedControl.Item>
          <SegmentedControl.Item value="board">보드</SegmentedControl.Item>
        </SegmentedControl.Root>
      } />
      <Flex gap="2" mb="4" wrap="wrap">
        <form onSubmit={e => { e.preventDefault(); set('q', q.trim()); }}>
          <TextField.Root value={q} aria-label="이슈 찾기" placeholder="이 프로젝트에서 찾기" onChange={e => { setQ(e.target.value); if (!e.target.value) set('q', ''); }}>
            <TextField.Slot><MagnifyingGlassIcon /></TextField.Slot>
          </TextField.Root>
        </form>
        <Filter label="담당자" value={f.assignee} onChange={v => set('assignee', v)} options={[['me', '나'], ['none', '담당자 없음'], ...(members.data ?? []).filter(m => m !== me.user).map(m => [m, m] as [string, string])]} />
        <Filter label="사이클" value={f.cycle} onChange={v => set('cycle', v)} options={[['none', '사이클 없음'], ...(cycles.data ?? []).map(c => [c.id, c.name] as [string, string])]} />
        <Filter label="우선순위" value={f.priority} onChange={v => set('priority', v)} options={[1, 2, 3, 4, 0].map(n => [String(n), PRIORITY[n]!.label] as [string, string])} />
        {(!!labels.data?.length || f.label) && <Filter label="라벨" value={f.label} onChange={v => set('label', v)} options={[...new Set([...(f.label ? [f.label] : []), ...(labels.data ?? [])])].map(l => [l, l] as [string, string])} />}
      </Flex>
      {err && <ErrorBox error={err} />}
      <Loadable state={list}>
        {d => (
          <>
            {d.total > d.issues.length && <Notice color="amber">이슈 {d.total}개 가운데 {d.issues.length}개만 보인다. 검색이나 필터로 좁힌다.</Notice>}
            {d.issues.length === 0 ? (
              <Empty>{Object.values(f).some(Boolean) ? '조건에 맞는 이슈가 없다.' : '아직 이슈가 없다. 할 일이나 버그, 나중에 할 생각을 적어 둔다.'}
                {me.can_propose !== false && <Button mt="3" onClick={() => newIssue({ project })}><PlusIcon /> 새 이슈</Button>}
              </Empty>
            ) : board ? <Board issues={d.issues} onMove={move} canWrite={me.can_propose !== false} /> : <Grouped issues={d.issues} onMove={move} />}
          </>
        )}
      </Loadable>
    </>
  );
}

/** 이슈가 바뀌면(tick) 목록을 다시 불러온다 */
export function useRefresh(tick: number, reload: () => void) {
  const [seen, setSeen] = useState(tick);
  if (seen !== tick) {
    setSeen(tick);
    queueMicrotask(reload);
  }
}

export function Empty({ children }: { children: ReactNode }) {
  return <Flex direction="column" align="center" py="8"><Text as="div" color="gray" align="center">{children}</Text></Flex>;
}

function Filter({ label, value, onChange, options }: { label: string; value: string; onChange: (v: string) => void; options: [string, string][] }) {
  return (
    <Select.Root value={value || 'all'} onValueChange={v => onChange(v === 'all' ? '' : v)}>
      <Select.Trigger aria-label={label} />
      <Select.Content position="popper">
        <Select.Item value="all">{label}: 전체</Select.Item>
        {options.map(([k, l]) => <Select.Item key={k} value={k}>{l}</Select.Item>)}
      </Select.Content>
    </Select.Root>
  );
}

export function Grouped({ issues, onMove }: { issues: any[]; onMove: (key: string, status: string) => void }) {
  return (
    <>
      {STATUS_ORDER.map(s => {
        const rows = issues.filter(i => i.status === s);
        if (!rows.length) return null;
        return (
          <Box key={s} mb="5" asChild>
            <section>
              <Heading as="h2" size="2" mb="1"><Flex align="center" gap="2"><Text color={ISSUE_STATUS[s]!.color} style={{ display: 'inline-flex' }}>{ISSUE_STATUS[s]!.icon}</Text>{ISSUE_STATUS[s]!.label}<Muted size="1">{rows.length}</Muted></Flex></Heading>
              <div className="rows">{rows.map(i => <IssueRow key={i.id} issue={i} onStatus={v => onMove(i.key, v)} />)}</div>
            </section>
          </Box>
        );
      })}
    </>
  );
}

function Board({ issues, onMove, canWrite }: { issues: any[]; onMove: (key: string, status: string) => void; canWrite: boolean }) {
  const [over, setOver] = useState('');
  const canceled = issues.filter(i => i.status === 'canceled').length;
  return (
    <>
    <div className="board">
      {['backlog', 'todo', 'in_progress', 'done'].map(s => {
        const rows = issues.filter(i => i.status === s);
        return (
          <section
            key={s} className={`column ${over === s ? 'over' : ''}`} aria-label={ISSUE_STATUS[s]!.label}
            onDragOver={e => { e.preventDefault(); setOver(s); }}
            onDragLeave={e => !e.currentTarget.contains(e.relatedTarget as Node) && setOver('')}
            onDrop={e => {
              e.preventDefault();
              setOver('');
              const it = issues.find(i => i.key === e.dataTransfer.getData('text/plain'));
              if (it && it.status !== s) onMove(it.key, s);
            }}
          >
            <Heading as="h2" size="2" mb="2">{ISSUE_STATUS[s]!.label} <Muted size="1">{rows.length}</Muted></Heading>
            <Flex direction="column" gap="2">
              {rows.map(i => (
                <Card key={i.id} size="1" draggable={canWrite} onDragStart={e => e.dataTransfer.setData('text/plain', i.key)}>
                  <Flex justify="between" align="center"><Muted size="1">{i.key}</Muted><Person name={i.assignee} /></Flex>
                  <RouterTitle to={`/issues/${i.key}`}>{i.title}</RouterTitle>
                  <Flex gap="2" align="center" mt="2" wrap="wrap">
                    <StatusMenu issue={i} onChange={v => onMove(i.key, v)} /><PriorityIcon value={i.priority} /><DueBadge issue={i} /><BlockedBadge issue={i} />
                    {i.labels.map((l: string) => <Badge key={l} color="gray" variant="surface" radius="full">{l}</Badge>)}
                  </Flex>
                </Card>
              ))}
            </Flex>
          </section>
        );
      })}
    </div>
    {canceled > 0 && <Text as="p" size="1" color="gray" mt="3">취소한 이슈 {canceled}개는 목록에서 본다.</Text>}
    </>
  );
}

export function MyIssues() {
  const { tick } = useWork();
  const [closed, setClosed] = useState(false);
  const [err, setErr] = useState<Error | null>(null);
  const patch = useIssuePatch();
  const list = useLoad<{ issues: any[] }>(() => api('/issues?assignee=me' + (closed ? '' : '&status=backlog,todo,in_progress')), [closed]);
  useRefresh(tick, list.reload);
  return (
    <>
      <PageHeader title="내 이슈" description="모든 프로젝트에서 내가 맡은 이슈." actions={<Button variant="soft" color="gray" onClick={() => setClosed(c => !c)}>{closed ? '끝난 이슈 숨기기' : '끝난 이슈도 보기'}</Button>} />
      {err && <ErrorBox error={err} />}
      <Loadable state={list}>{d => (d.issues.length ? <Grouped issues={d.issues} onMove={(k, status) => patch(k, { status }).catch(setErr)} /> : <Empty>맡은 이슈가 없다.</Empty>)}</Loadable>
    </>
  );
}

const FIELD: Record<string, string> = { title: '제목', status: '상태', priority: '우선순위', assignee: '담당자', labels: '라벨', parent: '상위 이슈', blocked_by: '막는 이슈', cycle: '사이클', due_on: '마감일', estimate: '추정' };
function changeText(ch: Record<string, any>): string {
  const show = (k: string, v: any) => (v == null || (Array.isArray(v) && !v.length) ? '없음' : k === 'status' ? ISSUE_STATUS[v]?.label ?? v : k === 'priority' ? PRIORITY[v]?.label : Array.isArray(v) ? v.join(', ') : v);
  return Object.entries(ch).map(([k, v]) => (v === true ? `${k === 'description' ? '설명' : '관련 지식'} 고침` : `${FIELD[k] ?? k}: ${show(k, v[0])} → ${show(k, v[1])}`)).join(' · ');
}

export function IssueDetail() {
  const { key } = useParams();
  const { newIssue, tick, me } = useWork();
  const patch = useIssuePatch();
  const d = useLoad<any>(() => api(`/issues/${key}`), [key]);
  useRefresh(tick, d.reload);
  const [err, setErr] = useState<Error | null>(null);
  const [edit, setEdit] = useState<{ title: string; description: string } | null>(null);
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<{ id: string; body: string } | null>(null);
  const change = async (id: string, body: string | null) => {
    setErr(null);
    try {
      await api(`/issues/${key}/comments/${id}`, body === null ? { method: 'DELETE' } : { method: 'PATCH', body: { body } });
      setEditing(null);
      d.reload();
    } catch (e) {
      setErr(e as Error);
    }
  };
  const save = async (body: Record<string, unknown>) => {
    setErr(null);
    try {
      await patch(key!, body);
      return true;
    } catch (e) {
      setErr(e as Error);
      return false;
    }
  };
  const send = async () => {
    if (!comment.trim() || busy) return;
    setBusy(true);
    setErr(null);
    try {
      await api(`/issues/${key}/comments`, { method: 'POST', body: { body: comment } });
      setComment('');
      d.reload();
    } catch (e) {
      setErr(e as Error);
    }
    setBusy(false);
  };
  return (
    <Loadable state={d}>
      {r => {
        const i = r.issue;
        const ro = !r.can_edit;
        const timeline = [...r.activity.map((a: any) => ({ ...a, sort: a.at })), ...r.comments.map((c: any) => ({ ...c, sort: c.created_at }))].sort((a, b) => a.sort.localeCompare(b.sort));
        return (
          <Grid columns={{ initial: '1', md: 'minmax(0, 1fr) 260px' }} gap="6">
            <Box minWidth="0">
              <Text size="2" color="gray">{i.parent_key && <><RLink to={`/issues/${i.parent_key}`}>{i.parent_key}</RLink> / </>}{i.key}</Text>
              {err && <ErrorBox error={err} />}
              {edit ? (
                <Flex direction="column" gap="3" mt="2">
                  <TextField.Root size="3" aria-label="제목" autoFocus maxLength={200} value={edit.title} onChange={e => setEdit({ ...edit, title: e.target.value })} />
                  <TextArea rows={14} aria-label="설명" value={edit.description} onChange={e => setEdit({ ...edit, description: e.target.value })} />
                  <Flex gap="2" justify="end">
                    <Button variant="soft" color="gray" onClick={() => setEdit(null)}>취소</Button>
                    <Button disabled={!edit.title.trim()} onClick={async () => (await save(edit)) && setEdit(null)}>저장</Button>
                  </Flex>
                </Flex>
              ) : (
                <>
                  <Flex justify="between" align="start" gap="3">
                    <Heading size="7">{i.title}</Heading>
                    {!ro && <Button variant="soft" color="gray" onClick={() => setEdit({ title: i.title, description: i.description })}><Pencil1Icon /> 고치기</Button>}
                  </Flex>
                  {i.description ? <Markdown text={i.description} /> : <Text as="p" color="gray" size="2" mt="3">설명이 없다.</Text>}
                </>
              )}

              {(r.children.length > 0 || !ro) && (
                <>
                  <Flex justify="between" align="end">
                    <SectionTitle>하위 이슈 {r.children.length > 0 && <Muted>{r.children.filter((c: any) => c.status === 'done').length}/{r.children.filter((c: any) => c.status !== 'canceled').length}</Muted>}</SectionTitle>
                    {!ro && <Button mb="3" size="1" variant="soft" onClick={() => newIssue({ parent: i.key, project: i.project_key, cycle_id: i.cycle_id })}><PlusIcon /> 추가</Button>}
                  </Flex>
                  {r.children.length > 0 && <div className="rows">{r.children.map((c: any) => <IssueRow key={c.id} issue={c} onStatus={status => patch(c.key, { status }).catch(setErr)} />)}</div>}
                </>
              )}

              {[['이 이슈를 막는 이슈', r.blocked_by], ['이 이슈가 막는 이슈', r.blocks]].map(([label, list]) => list.length > 0 && (
                <Box key={label}>
                  <SectionTitle>{label}</SectionTitle>
                  {list.map((b: any) => <Flex key={b.key} gap="2" align="center" mb="1"><Text color={ISSUE_STATUS[b.status]!.color} title={ISSUE_STATUS[b.status]!.label} style={{ display: 'inline-flex' }}>{ISSUE_STATUS[b.status]!.icon}</Text><RLink to={`/issues/${b.key}`}>{b.key} {b.title}</RLink></Flex>)}
                </Box>
              ))}

              <SectionTitle>관련 지식</SectionTitle>
              <Units units={r.units} ro={ro} onChange={unit_ids => save({ unit_ids })} />
              {!ro && !['done', 'canceled'].includes(i.status) && <Box mt="3"><RLink to={`/review?new=1&issue=${i.key}`}>이 이슈로 새 지식 제안하기</RLink></Box>}
              {r.proposals.length > 0 && (
                <>
                  <SectionTitle>지식 제안</SectionTitle>
                  {r.proposals.map((p: any) => <Flex key={p.id} gap="2" align="center" mb="1"><StatusBadge status={p.status} /><RLink to={`/review/${p.id}`}>{ACTION_LABEL[p.action]}: {p.reason}</RLink></Flex>)}
                </>
              )}

              <SectionTitle>활동</SectionTitle>
              <Flex direction="column" gap="3">
                {timeline.map((t: any) =>
                  t.body !== undefined ? (
                    <Card key={t.id} size="2"><Flex justify="between" mb="1"><Text size="2" weight="medium">{actorText(t.author)}</Text><Flex gap="3" align="center"><Muted size="1">{fmtDate(t.created_at)}{t.edited_at && ' · 고침'}</Muted>
                      {t.author.user === me.user && !ro && editing?.id !== t.id && (
                        <>
                          <Button size="1" variant="ghost" color="gray" onClick={() => setEditing({ id: t.id, body: t.body })}>고치기</Button>
                          <Button size="1" variant="ghost" color="red" onClick={() => confirm('이 댓글을 지울까요? 되돌릴 수 없습니다.') && change(t.id, null)}>지우기</Button>
                        </>
                      )}</Flex></Flex>
                      {editing?.id === t.id ? (
                        <>
                          <TextArea rows={4} autoFocus aria-label="댓글 고치기" value={editing!.body} onChange={e => setEditing({ id: t.id, body: e.target.value })} />
                          <Flex gap="2" justify="end" mt="2"><Button size="1" variant="soft" color="gray" onClick={() => setEditing(null)}>취소</Button><Button size="1" disabled={!editing!.body.trim()} onClick={() => change(t.id, editing!.body)}>저장</Button></Flex>
                        </>
                      ) : <Markdown text={t.body} />}</Card>
                  ) : (
                    <Text key={t.id} size="1" color="gray">{actorText(t.actor)} · {t.action === 'issue_create' ? '이슈를 만들었다' : changeText(t.detail.changes)}{t.detail.proposal_id && ' (지식 제안에 따라)'} · {fmtDate(t.at)}</Text>
                  )
                )}
                {me.can_propose !== false && (
                  <Box>
                    <TextArea rows={3} aria-label="댓글" placeholder="댓글 남기기(@이름으로 부르기)" value={comment} onChange={e => setComment(e.target.value)} onKeyDown={e => (e.ctrlKey || e.metaKey) && e.key === 'Enter' && send()} />
                    <Flex justify="end" mt="2"><Button loading={busy} disabled={!comment.trim()} onClick={send}>댓글 달기</Button></Flex>
                  </Box>
                )}
              </Flex>
            </Box>

            <Flex direction="column" gap="3" className="props">
              <Field label="상태"><StatusPick disabled={ro} value={i.status} onChange={status => save({ status })} /></Field>
              <Field label="우선순위"><PriorityPick disabled={ro} value={i.priority} onChange={priority => save({ priority })} /></Field>
              <Field label="담당자"><AssigneePick disabled={ro} project={i.project_key} value={i.assignee} onChange={assignee => save({ assignee })} /></Field>
              <Field label="사이클"><CyclePick disabled={ro} project={i.project_key} value={i.cycle_id} onChange={cycle_id => save({ cycle_id })} /></Field>
              <Field label="마감일"><Commit disabled={ro} type="date" value={i.due_on ?? ''} onCommit={v => save({ due_on: v || null })} /></Field>
              <Field label="추정(점수)"><Commit disabled={ro} type="number" value={i.estimate == null ? '' : String(i.estimate)} onCommit={v => save({ estimate: v === '' ? null : Number(v) })} /></Field>
              <Field label="라벨" hint="쉼표로 나눈다"><Commit disabled={ro} value={i.labels.join(', ')} onCommit={v => save({ labels: v.split(',').map(x => x.trim()).filter(Boolean) })} /></Field>
              <Field label="상위 이슈" hint={`키로 적는다(예: ${i.project_key}-1)`}><Commit disabled={ro} value={i.parent_key ?? ''} onCommit={v => save({ parent: v.trim() || null })} /></Field>
              <Field label="막는 이슈" hint="키를 쉼표로 나눈다"><Commit disabled={ro} value={r.blocked_by.map((b: any) => b.key).join(', ')} onCommit={v => save({ blocked_by: v.split(',').map(x => x.trim()).filter(Boolean) })} /></Field>
              <Muted size="1">만든 사람 {actorText(i.created_by)}<br />{fmtDate(i.created_at)}{i.completed_at && <><br />끝난 때 {fmtDate(i.completed_at)}</>}</Muted>
            </Flex>
          </Grid>
        );
      }}
    </Loadable>
  );
}

/** 칸을 벗어나거나 Enter를 누르면 저장한다. 저장하지 못하면 원래 값으로 돌아간다. */
function Commit({ value, onCommit, type, disabled }: { value: string; onCommit: (v: string) => Promise<boolean>; type?: 'date' | 'number'; disabled?: boolean }) {
  const [v, setV] = useState<string | null>(null);
  const commit = async () => {
    if (v !== null && v !== value) await onCommit(v);
    setV(null);
  };
  return <TextField.Root type={type} min={type === 'number' ? 0 : undefined} max={type === 'number' ? 100 : undefined} disabled={disabled} value={v ?? value} onChange={e => setV(e.target.value)} onBlur={commit} onKeyDown={e => e.key === 'Enter' && !e.nativeEvent.isComposing && (e.target as HTMLElement).blur()} />;
}

function Units({ units, ro, onChange }: { units: any[]; ro: boolean; onChange: (ids: string[]) => void }) {
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<any[] | null>(null);
  const [err, setErr] = useState<Error | null>(null);
  const ids = units.map(u => u.id);
  return (
    <Flex direction="column" gap="2">
      {units.map(u => (
        <Flex key={u.id} gap="2" align="center"><TypeBadge type={u.type} /><RLink to={`/units/${u.id}`}>{u.title}</RLink>{u.status !== 'active' && <StatusBadge status={u.status} />}
          {!ro && <IconButton size="1" variant="ghost" color="gray" aria-label={`${u.title} 연결 끊기`} onClick={() => onChange(ids.filter(x => x !== u.id))}><Cross2Icon /></IconButton>}
        </Flex>
      ))}
      {ro ? !units.length && <Muted>없음</Muted> : (
        <form onSubmit={async e => { e.preventDefault(); setErr(null); if (q.trim()) try { setHits((await api(`/search?limit=5&query=${encodeURIComponent(q.trim())}`)).results); } catch (x) { setErr(x as Error); } }}>
          <TextField.Root size="2" value={q} aria-label="연결할 지식 찾기" placeholder="지식을 찾아 연결하기 (Enter)" onChange={e => { setQ(e.target.value); setHits(null); }} />
        </form>
      )}
      {err && <ErrorBox error={err} />}
      {hits?.filter(h => !ids.includes(h.id)).map(h => <Flex key={h.id} gap="2" align="center"><Button size="1" variant="soft" onClick={() => { onChange([...ids, h.id]); setHits(null); setQ(''); }}>연결</Button><Text size="2">{h.title}</Text></Flex>)}
      {hits?.length === 0 && <Muted size="1">찾은 지식이 없다.</Muted>}
    </Flex>
  );
}

/** 지식 단위 화면에 붙는 이슈 목록 */
export function UnitIssues({ unit }: { unit: any }) {
  const { newIssue, projects, tick, me } = useWork();
  const list = useLoad<{ issues: any[] }>(() => api(`/issues?unit=${unit.id}`), [unit.id]);
  useRefresh(tick, list.reload);
  const patch = useIssuePatch();
  const [err, setErr] = useState<Error | null>(null);
  if (!projects.length) return null;
  const rq = unit.review_requested;
  const near = projects.filter(p => unit.domain === p.domain || unit.domain.startsWith(p.domain + '/')).sort((a, b) => b.domain.length - a.domain.length)[0];
  return (
    <>
      <Flex justify="between" align="end">
        <SectionTitle>이슈</SectionTitle>
        {me.can_propose !== false && (
          <Button mb="3" size="1" variant="soft" onClick={() => newIssue({ unit_ids: [unit.id], ...(near ? { project: near.key } : {}), ...(rq ? { title: `재검토: ${unit.title}`.slice(0, 200), description: rq.reason ?? '' } : {}) })}><PlusIcon /> 이슈 만들기</Button>
        )}
      </Flex>
      {err && <ErrorBox error={err} />}
      <Loadable state={list}>{d => (d.issues.length ? <div className="rows">{d.issues.map(i => <IssueRow key={i.id} issue={i} onStatus={status => patch(i.key, { status }).catch(setErr)} />)}</div> : <Muted>이 지식에 걸린 이슈가 없다.</Muted>)}</Loadable>
    </>
  );
}
