// 검토 큐: 자동 검사 결과, 변경 전후 비교, 승인·수정 후 승인·반려. 새 지식 제안도 여기서 한다.
import { useState, type ReactNode } from 'react';
import { Link as RouterLink, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Badge, Box, Button, Card, Checkbox, Code, Dialog, Flex, Grid, Heading, Link, ScrollArea, SegmentedControl, Select, Table, Text, TextArea, TextField } from '@radix-ui/themes';
import { CheckIcon, Cross2Icon, Pencil1Icon, PlusIcon } from '@radix-ui/react-icons';
import { api } from '../api';
import { ACTION_LABEL, EmptyRow, ErrorBox, Field, Loadable, Muted, Notice, PageHeader, RLink, STATUS_LABEL, SectionTitle, StatusBadge, TYPE_LABEL, TypeBadge, actorText, fmtDate, useLoad } from '../ui';
import { FieldDiff } from './UnitDetail';
import { IssueKeyInput } from '../work';

const RELATION_LABEL: Record<string, string> = { duplicate: '같은 대상', contradicts: '모순', related: '관련(모순 없음)', unrelated: '무관' };
const STATUSES = ['pending', 'approved', 'auto_approved', 'rejected', 'withdrawn', 'all'];

export function ReviewQueue({ canPropose = true }: { canPropose?: boolean }) {
  const [sp, setSp] = useSearchParams();
  const status = sp.get('status') ?? 'pending';
  const list = useLoad(() => api('/proposals' + (status === 'all' ? '' : `?status=${status}`)), [status]);
  return (
    <>
      <PageHeader
        title="검토 큐"
        description="에이전트와 사람이 낸 제안이 자동 검사를 거쳐 여기에 쌓인다. 도메인 소유자가 승인하면 새 버전이 된다."
        actions={
          canPropose && (
          <Dialog.Root defaultOpen={sp.get('new') === '1'}>
            <Dialog.Trigger>
              <Button>
                <PlusIcon /> 새 지식 제안
              </Button>
            </Dialog.Trigger>
            <Dialog.Content maxWidth="720px">
              <Dialog.Title>새 지식 제안</Dialog.Title>
              <Dialog.Description size="2" color="gray" mb="4">
                하나의 주제만 담고, 다른 문서 없이 읽어도 이해되게 쓴다.
              </Dialog.Description>
              <ProposeForm issue={sp.get('issue') ?? ''} />
            </Dialog.Content>
          </Dialog.Root>
          )
        }
      />
      <SegmentedControl.Root value={status} onValueChange={v => setSp({ status: v })} mb="4">
        {STATUSES.map(s => (
          <SegmentedControl.Item key={s} value={s}>
            {s === 'all' ? '전체' : STATUS_LABEL[s]}
          </SegmentedControl.Item>
        ))}
      </SegmentedControl.Root>
      <Loadable state={list}>
        {(rows: any[]) => (
          <>
          {rows.length >= (status === 'pending' ? 500 : 100) && (
            <Notice color="amber">
              {status === 'pending'
                ? `검토 대기가 많아 ${rows.length}건만 보인다.`
                : `최근 ${rows.length}건만 보인다.`}
            </Notice>
          )}
          {status === 'pending' && rows.length > 0 && <Muted size="1">내가 검토할 수 있는 제안을 앞에, 오래 기다린 것부터 보인다.</Muted>}
          <Table.Root variant="surface">
            <Table.Header>
              <Table.Row>
                <Table.ColumnHeaderCell>제안</Table.ColumnHeaderCell>
                <Table.ColumnHeaderCell>대상</Table.ColumnHeaderCell>
                <Table.ColumnHeaderCell>도메인</Table.ColumnHeaderCell>
                <Table.ColumnHeaderCell>제안자</Table.ColumnHeaderCell>
                <Table.ColumnHeaderCell>자동 검사</Table.ColumnHeaderCell>
                <Table.ColumnHeaderCell>시각</Table.ColumnHeaderCell>
                <Table.ColumnHeaderCell>상태</Table.ColumnHeaderCell>
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {rows.map(r => (
                <Table.Row key={r.id} align="center">
                  <Table.RowHeaderCell>
                    <Link asChild><RouterLink data-row to={`/review/${r.id}`}>{ACTION_LABEL[r.action]}</RouterLink></Link>
                  </Table.RowHeaderCell>
                  <Table.Cell>
                    <Text weight="medium">{r.target_title ?? r.unit?.title ?? ''}</Text>
                  </Table.Cell>
                  <Table.Cell>
                    <Muted>{r.domain}</Muted>
                  </Table.Cell>
                  <Table.Cell>{actorText(r.proposed_by)}</Table.Cell>
                  <Table.Cell>
                    <CheckBadges checks={r.checks} outdated={r.outdated} />
                  </Table.Cell>
                  <Table.Cell className="nowrap">{fmtDate(r.created_at)}</Table.Cell>
                  <Table.Cell>
                    <Flex gap="1" wrap="wrap">
                      <StatusBadge status={r.status} />
                      {r.can_review && (
                        <Badge color="indigo" variant="solid" radius="full">
                          내 검토
                        </Badge>
                      )}
                    </Flex>
                  </Table.Cell>
                </Table.Row>
              ))}
              {rows.length === 0 && <EmptyRow cols={7}>검토할 제안이 없다</EmptyRow>}
            </Table.Body>
          </Table.Root>
          </>
        )}
      </Loadable>
    </>
  );
}

function CheckBadges({ checks, outdated }: { checks: any; outdated?: boolean }) {
  const any =
    outdated || checks.duplicates?.length || checks.conflicts?.length || checks.pending?.length || checks.warnings?.length || checks.referenced_by?.length ||
    checks.sensitive?.length || checks.security_review_required || checks.auto_approvable;
  if (!any)
    return (
      <Badge color="green" variant="soft">
        통과
      </Badge>
    );
  return (
    <Flex gap="1" wrap="wrap">
      {checks.duplicates?.length > 0 && <Badge color="amber">중복 후보 {checks.duplicates.length}</Badge>}
      {checks.conflicts?.length > 0 && <Badge color="amber">충돌 후보 {checks.conflicts.length}</Badge>}
      {/* 유효 기간이 끝난 단위와의 모순처럼 후보에서 뺀 판정은 배지로 내지 않는다 */}
      {checks.judgments?.some((j: any) => j.relation === 'contradicts' && checks.conflicts?.includes(j.id)) && <Badge color="red">모순 판정</Badge>}
      {checks.pending?.length > 0 && <Badge color="amber">대기 중인 다른 제안 {checks.pending.length}</Badge>}
      {checks.referenced_by?.length > 0 && <Badge color="amber">참조하는 단위 {checks.referenced_by.length}</Badge>}
      {checks.warnings?.length > 0 && <Badge color="amber">확인할 점 {checks.warnings.length}</Badge>}
      {outdated && <Badge color="red">기준 버전 지남</Badge>}
      {checks.sensitive?.length > 0 && <Badge color="red">민감정보</Badge>}
      {checks.security_review_required && <Badge color="red">보안 검토</Badge>}
      {checks.auto_approvable && <Badge color="gray">자동 승인 대상</Badge>}
    </Flex>
  );
}

function CheckRow({ ok, label, children }: { ok: boolean; label: string; children: ReactNode }) {
  return (
    <Flex gap="2" align="start">
      <Box mt="1" style={{ color: ok ? 'var(--green-11)' : 'var(--amber-11)' }}>
        {ok ? <CheckIcon /> : <Cross2Icon />}
      </Box>
      <Box>
        <Text size="2" weight="medium">
          {label}
        </Text>
        <Box>{children}</Box>
      </Box>
    </Flex>
  );
}

export function ReviewDetail() {
  const { id } = useParams();
  const nav = useNavigate();
  const d = useLoad(() => api(`/proposals/${id}`), [id]);
  const [note, setNote] = useState('');
  const [editing, setEditing] = useState(false);
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [err, setErr] = useState<Error | null>(null);
  const [supersede, setSupersede] = useState<string[]>([]);
  const [ack, setAck] = useState(false);

  const decide = async (decision: string) => {
    setErr(null);
    try {
      const body: any = { decision, note };
      if (decision === 'approve_with_edits') body.edits = edits;
      if (decision !== 'reject') {
        if (supersede.length) body.supersede = supersede;
        if (ack) body.acknowledge_conflicts = true;
      }
      const r = await api(`/proposals/${id}/decision`, { method: 'POST', body });
      if (r.unit_id && decision !== 'reject') nav(`/units/${r.unit_id}`);
      else d.reload();
    } catch (x) {
      setErr(x as Error);
    }
  };

  return (
    <Loadable state={d}>
      {(r: any) => {
        const p = r.proposal;
        const editable = ['title', 'summary', 'body'];
        const candidates: string[] = [...new Set<string>([...p.checks.duplicates, ...p.checks.conflicts])];
        // 신규 제안에 후보가 남아 있으면 대체하거나 모순이 없음을 확인해야 승인할 수 있다
        const canSupersede = r.can_review && p.action !== 'deprecate';
        const openCandidates = candidates.filter(x => r.related?.[x]?.status === 'active' && !supersede.includes(x));
        const judgment = (x: string) => (p.checks.judgments ?? []).find((j: any) => j.id === x);
        // 수정은 LLM이 모순·중복으로 판정한 후보만 확인을 받는다(서버 규칙과 같다)
        const ackTargets = p.action === 'update' ? openCandidates.filter(x => ['contradicts', 'duplicate'].includes(judgment(x)?.relation)) : openCandidates;
        const needAck = (p.action === 'create' || p.action === 'update') && ackTargets.length > 0;
        const flagged = openCandidates.filter(x => judgment(x)?.relation === 'contradicts');
        // 앞날부터 시행되는 단위로 대체하면 서버는 대체할 단위를 시행 전날까지 현행으로 두고 시행일에 대체한다
        const startsOn: string | undefined = r.after?.valid_from && r.after.valid_from > new Date().toLocaleDateString('en-CA') ? r.after.valid_from : undefined;
                const dismissed = (p.checks.judgments ?? []).filter((j: any) => !candidates.includes(j.id));
        const candidateList = (ids: string[]) => (
          <Flex direction="column" gap="2" mt="1">
            {ids.map(x => (
              <Box key={x}>
                <RLink to={`/units/${x}`}>{r.related?.[x]?.title ?? x}</RLink>
                {r.related?.[x] && r.related[x].status !== 'active' && <Muted size="1"> ({STATUS_LABEL[r.related[x].status] ?? r.related[x].status})</Muted>}
                {judgment(x) && (
                  <Text as="div" size="1" mt="1">
                    <Badge color={judgment(x).relation === 'contradicts' ? 'red' : 'amber'} mr="1">
                      {RELATION_LABEL[judgment(x).relation] ?? judgment(x).relation}
                    </Badge>
                    {judgment(x).reason}
                  </Text>
                )}
                {r.related?.[x]?.summary && (
                  <Text as="div" size="1" color="gray">
                    {r.related[x].summary}
                  </Text>
                )}
                {canSupersede && r.related?.[x]?.status === 'active' && (
                  <Text as="label" size="1">
                    <Flex gap="2" align="center" mt="1">
                      <Checkbox size="1" checked={supersede.includes(x)} onCheckedChange={v => setSupersede(s => (v === true ? [...s, x] : s.filter(y => y !== x)))} />이 제안으로 대체한다
                    </Flex>
                  </Text>
                )}
              </Box>
            ))}
          </Flex>
        );
        return (
          <article>
            <Flex gap="2" align="center" mb="2" wrap="wrap">
              {p.unit?.type && <TypeBadge type={p.unit.type} />}
              <StatusBadge status={p.status} />
              <Code variant="ghost" color="gray" size="1">
                {p.id}
              </Code>
            </Flex>
            <Heading size="7">
              {ACTION_LABEL[p.action]} 제안{(r.after?.title || r.before?.title) && ` · ${r.after?.title ?? r.before?.title}`}
            </Heading>
            <Text as="p" size="2" color="gray" mt="2">
              {p.domain} · 제안 {actorText(p.proposed_by)} · {fmtDate(p.created_at)}
              {p.target_id && (
                <>
                  {' '}
                  · 대상 <RLink to={`/units/${p.target_id}`}>{r.before?.title ?? p.target_id}</RLink>
                  {p.base_version && ` (v${p.base_version} 기준)`}
                </>
              )}
              {r.issue && <> · 이슈 <RLink to={`/issues/${r.issue.key}`}>{r.issue.key} {r.issue.title}</RLink></>}
            </Text>

            <Grid columns={{ initial: '1', md: '1fr 340px' }} gap="6" mt="5">
              <Box minWidth="0">
                <SectionTitle>이유</SectionTitle>
                <Text as="p" size="3">
                  {p.reason}
                </Text>
                {p.sources?.length > 0 && (
                  <Flex direction="column" gap="1" mt="2">
                    {p.sources.map((s: any, i: number) => (
                      <Text key={i} size="2">
                        {/^https?:/i.test(s.url) ? (
                          <Link href={s.url} target="_blank" rel="noreferrer noopener">
                            {s.title}
                          </Link>
                        ) : (
                          <span>{s.title} ({s.url})</span>
                        )}{' '}
                        <Text color="gray">{s.checked_at}</Text>
                      </Text>
                    ))}
                  </Flex>
                )}
                <SectionTitle>변경 전후</SectionTitle>
                <FieldDiff before={r.before} after={r.after} />
              </Box>

              <Flex direction="column" gap="4">
                <Card size="2">
                  <Text as="div" size="2" weight="bold" mb="3">
                    자동 검사
                  </Text>
                  <Flex direction="column" gap="3">
                    {r.outdated && (
                      <CheckRow ok={false} label="기준 버전 지남">
                        <Text size="1" color="red">
                          제안 뒤에 대상 단위가 바뀌었다. 승인할 수 없으니 반려하고 최신 버전으로 다시 제안받는다.
                        </Text>
                      </CheckRow>
                    )}
                    <CheckRow ok={!p.checks.duplicates.length} label="중복 후보">
                      {p.checks.duplicates.length ? candidateList(p.checks.duplicates) : <Muted size="1">없음</Muted>}
                    </CheckRow>
                    <CheckRow ok={!p.checks.conflicts.length} label="충돌 후보">
                      {p.checks.conflicts.length ? candidateList(p.checks.conflicts) : <Muted size="1">없음</Muted>}
                    </CheckRow>
                    {dismissed.length > 0 && (
                      <CheckRow ok label="판정에서 제외한 후보">
                        <Flex direction="column" gap="1">
                          {dismissed.map((j: any) => (
                            <Text as="div" size="1" key={j.id}>
                              <RLink to={`/units/${j.id}`}>{r.related?.[j.id]?.title ?? j.id}</RLink> <Muted size="1">{RELATION_LABEL[j.relation] ?? j.relation}</Muted>
                              {['contradicts', 'duplicate'].includes(j.relation) && r.related?.[j.id]?.valid_until && r.related[j.id].valid_until < new Date().toLocaleDateString('en-CA') && (
                                <Muted size="1"> · 유효 기간이 {r.related[j.id].valid_until}에 끝나 후보에서 뺐다</Muted>
                              )}
                            </Text>
                          ))}
                        </Flex>
                      </CheckRow>
                    )}
                    {p.checks.judged_by && <Muted size="1">관계 판정: {p.checks.judged_by}. 판정은 참고 자료이고 결정은 검토자가 한다.</Muted>}
                    {p.checks.pending.length > 0 && (
                      <CheckRow ok={false} label="대기 중인 다른 제안">
                        <Flex direction="column">
                          {p.checks.pending.map((x: string) => (
                            <RLink key={x} to={`/review/${x}`}>
                              {x}
                            </RLink>
                          ))}
                        </Flex>
                      </CheckRow>
                    )}
                    {p.checks.referenced_by.length > 0 && (
                      <CheckRow ok={false} label="이 단위를 참조하는 단위">
                        <Flex direction="column">
                          {p.checks.referenced_by.map((x: string) => (
                            <RLink key={x} to={`/units/${x}`}>
                              {r.related?.[x]?.title ?? x}
                            </RLink>
                          ))}
                        </Flex>
                      </CheckRow>
                    )}
                    {p.checks.warnings.length > 0 && (
                      <CheckRow ok={false} label="확인할 점">
                        {p.checks.warnings.map((w: string, i: number) => (
                          <Text as="div" key={i} size="1">
                            {w}
                          </Text>
                        ))}
                      </CheckRow>
                    )}
                    <CheckRow ok={!p.checks.sensitive.length} label="민감정보 패턴">
                      {p.checks.sensitive.length ? (
                        <Flex gap="1" wrap="wrap">
                          {p.checks.sensitive.map((s: any, i: number) => (
                            <Badge key={i} color="red">
                              {s.pattern}: {s.excerpt}
                            </Badge>
                          ))}
                        </Flex>
                      ) : (
                        <Muted size="1">없음</Muted>
                      )}
                    </CheckRow>
                    {p.checks.security_review_required && (
                      <CheckRow ok={false} label="보안 검토">
                        <Text size="1" color="red">
                          scripts/가 바뀐 스킬이다. 보안 검토 그룹이 승인한다.
                        </Text>
                      </CheckRow>
                    )}
                  </Flex>
                </Card>

                {r.can_review && (
                  <Card size="2">
                    <Flex direction="column" gap="3">
                      <Text size="2" weight="bold">
                        결정
                      </Text>
                      <Field label="검토 메모">
                        <TextField.Root value={note} onChange={e => setNote(e.target.value)} placeholder="선택" />
                      </Field>
                      {startsOn && supersede.length > 0 && (
                        <Notice>
                          이 단위는 {startsOn}부터 시행된다. 대체할 {supersede.length}건은 지금 대체하지 않고 시행 전날까지 현행으로 두며(유효 기간 끝을 그날로 줄인다), {startsOn}에 대체한다.
                        </Notice>
                      )}
                      {needAck && (
                        <Text as="label" size="2">
                          <Flex gap="2" align="start">
                            <Checkbox mt="1" checked={ack} onCheckedChange={v => setAck(v === true)} />
                            <Text>
                              {p.action === 'create'
                                ? `대체하지 않는 후보 ${openCandidates.length}건과 내용이 모순되지 않음을 확인했다`
                                : `모순·중복으로 판정된 후보 ${ackTargets.length}건을 확인했다`}
                              {flagged.length > 0 && <Muted size="1"> (모순으로 판정된 {flagged.length}건에는 재검토 요청이 붙는다)</Muted>}
                            </Text>
                          </Flex>
                        </Text>
                      )}
                      <Button data-key="approve" disabled={r.outdated || (needAck && !ack)} onClick={() => decide('approve')}>
                        <CheckIcon /> 승인{supersede.length > 0 && ` (${supersede.length}건 대체)`}
                      </Button>
                      <Button variant="soft" onClick={() => setEditing(e => !e)}>
                        <Pencil1Icon /> {editing ? '수정 닫기' : '수정 후 승인…'}
                      </Button>
                      <Button data-key="reject" variant="soft" color="red" onClick={() => decide('reject')}>
                        <Cross2Icon /> 반려
                      </Button>
                    </Flex>
                  </Card>
                )}
              </Flex>
            </Grid>

            {r.can_review && editing && (
              <Card size="3" mt="5">
                <Flex direction="column" gap="3">
                  <Muted>고친 필드만 반영할 때 제안 내용을 덮어쓴다.</Muted>
                  {editable.map(k => (
                    <Field key={k} label={k}>
                      {k === 'body' ? (
                        <TextArea rows={10} defaultValue={r.after?.[k] ?? ''} onChange={e => setEdits(x => ({ ...x, [k]: e.target.value }))} />
                      ) : (
                        <TextField.Root defaultValue={r.after?.[k] ?? ''} onChange={e => setEdits(x => ({ ...x, [k]: e.target.value }))} />
                      )}
                    </Field>
                  ))}
                  <Flex justify="end">
                    <Button disabled={!Object.keys(edits).length || r.outdated || (needAck && !ack)} onClick={() => decide('approve_with_edits')}>
                      수정 후 승인
                    </Button>
                  </Flex>
                </Flex>
              </Card>
            )}
            {p.status !== 'pending' && (
              <Notice color={p.status === 'rejected' ? 'red' : p.status === 'withdrawn' ? 'gray' : 'green'}>
                {STATUS_LABEL[p.status]} · {actorText(p.reviewed_by)} · {fmtDate(p.decided_at)} {p.review_note && `· ${p.review_note}`}
                {p.result_version && p.target_id && (
                  <>
                    {' '}
                    · <RLink to={`/units/${p.target_id}`}>v{p.result_version} 보기</RLink>
                  </>
                )}
              </Notice>
            )}
            {r.can_withdraw && (
              <Flex justify="end" mt="3">
                <Button
                  variant="soft"
                  color="gray"
                  onClick={async () => {
                    setErr(null);
                    try {
                      await api(`/proposals/${id}/withdraw`, { method: 'POST', body: { note: note || undefined } });
                      d.reload();
                    } catch (x) {
                      setErr(x as Error);
                    }
                  }}
                >
                  내 제안 철회
                </Button>
              </Flex>
            )}
            {err && <ErrorBox error={err} />}
          </article>
        );
      }}
    </Loadable>
  );
}

function ProposeForm({ issue }: { issue: string }) {
  const nav = useNavigate();
  const domains = useLoad(() => api('/domains'), []);
  const [f, setF] = useState({ type: 'fact', title: '', summary: '', body: '', domain: '', owner: '', tags: '', reason: '', issue, srcTitle: '', srcUrl: '' });
  const [err, setErr] = useState<Error | null>(null);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF(x => ({ ...x, [k]: e.target.value }));
  return (
    <form
      onSubmit={async e => {
        e.preventDefault();
        setErr(null);
        if (!f.domain) {
          setErr(new Error('도메인을 고른다.'));
          return;
        }
        try {
          const today = new Date().toISOString().slice(0, 10);
          const sources = [{ title: f.srcTitle, url: f.srcUrl, checked_at: today }];
          const r = await api('/proposals', {
            method: 'POST',
            body: {
              action: 'create',
              unit: { type: f.type, title: f.title, summary: f.summary, body: f.body, domain: f.domain, owner: f.owner, tags: f.tags.split(',').map(s => s.trim()).filter(Boolean), sources },
              reason: f.reason,
              issue: f.issue.trim() || undefined,
              sources
            }
          });
          nav(`/review/${r.proposal_id}`);
        } catch (x) {
          setErr(x as Error);
        }
      }}
    >
      <ScrollArea type="auto" scrollbars="vertical" style={{ maxHeight: '65vh' }}>
        <Flex direction="column" gap="3" pr="3">
          <Grid columns="2" gap="3">
            <Field label="유형">
              <Select.Root value={f.type} onValueChange={v => setF(x => ({ ...x, type: v }))}>
                <Select.Trigger />
                <Select.Content position="popper">
                  {Object.entries(TYPE_LABEL)
                    .filter(([k]) => k !== 'skill' && k !== 'prompt')
                    .map(([k, v]) => (
                      <Select.Item key={k} value={k}>
                        {v}
                      </Select.Item>
                    ))}
                </Select.Content>
              </Select.Root>
            </Field>
            <Field label="도메인">
              <Loadable state={domains}>
                {(ds: any[]) => (
                  <Select.Root value={f.domain || undefined} onValueChange={v => setF(x => ({ ...x, domain: v, owner: x.owner || ds.find(d => d.path === v)?.owner || '' }))}>
                    <Select.Trigger placeholder="고르기" />
                    <Select.Content position="popper">
                      {ds.map(d => (
                        <Select.Item key={d.path} value={d.path}>
                          {d.path}
                        </Select.Item>
                      ))}
                    </Select.Content>
                  </Select.Root>
                )}
              </Loadable>
            </Field>
          </Grid>
          <Field label="제목" hint="단독으로 읽어도 대상이 드러나게">
            <TextField.Root value={f.title} onChange={set('title')} required />
          </Field>
          <Field label="요약" hint={`${f.summary.length}/200 · 검색 결과에 실린다`}>
            <TextField.Root value={f.summary} onChange={set('summary')} maxLength={200} required />
          </Field>
          <Field label="본문" hint="숫자에는 단위와 기준일">
            <TextArea rows={7} value={f.body} onChange={set('body')} required />
          </Field>
          <Grid columns="2" gap="3">
            <Field label="소유자">
              <TextField.Root value={f.owner} onChange={set('owner')} required />
            </Field>
            <Field label="태그" hint="쉼표">
              <TextField.Root value={f.tags} onChange={set('tags')} />
            </Field>
            <Field label="출처 제목">
              <TextField.Root value={f.srcTitle} onChange={set('srcTitle')} required />
            </Field>
            <Field label="출처 URL">
              <TextField.Root type="url" value={f.srcUrl} onChange={set('srcUrl')} required />
            </Field>
          </Grid>
          <Field label="제안 이유">
            <TextField.Root value={f.reason} onChange={set('reason')} required />
          </Field>
          <Field label="해결하는 이슈" hint="선택. 승인되면 이슈가 완료된다">
            <IssueKeyInput value={f.issue} onChange={issue => setF(x => ({ ...x, issue }))} />
          </Field>
          {err && <ErrorBox error={err} />}
        </Flex>
      </ScrollArea>
      <Flex gap="3" mt="4" justify="end">
        <Dialog.Close>
          <Button type="button" variant="soft" color="gray">
            취소
          </Button>
        </Dialog.Close>
        <Button type="submit">제안</Button>
      </Flex>
    </form>
  );
}
