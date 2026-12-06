// 검토 큐: 자동 검사 결과, 변경 전후 비교, 승인·수정 후 승인·반려. 새 지식 제안도 여기서 한다.
import { useState, type ReactNode } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Badge, Box, Button, Card, Code, Dialog, Flex, Grid, Heading, Link, ScrollArea, SegmentedControl, Select, Table, Text, TextArea, TextField } from '@radix-ui/themes';
import { CheckIcon, Cross2Icon, Pencil1Icon, PlusIcon } from '@radix-ui/react-icons';
import { api } from '../api';
import { ACTION_LABEL, EmptyRow, ErrorBox, Field, Loadable, Muted, Notice, PageHeader, RLink, STATUS_LABEL, SectionTitle, StatusBadge, TYPE_LABEL, TypeBadge, actorText, fmtDate, useLoad } from '../ui';
import { FieldDiff } from './UnitDetail';

const STATUSES = ['pending', 'approved', 'auto_approved', 'rejected', 'all'];

export function ReviewQueue() {
  const [sp, setSp] = useSearchParams();
  const status = sp.get('status') ?? 'pending';
  const list = useLoad(() => api('/proposals' + (status === 'all' ? '' : `?status=${status}`)), [status]);
  return (
    <>
      <PageHeader
        title="검토 큐"
        description="에이전트와 사람이 낸 제안이 자동 검사를 거쳐 여기에 쌓인다. 도메인 소유자가 승인하면 새 버전이 된다."
        actions={
          <Dialog.Root>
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
              <ProposeForm />
            </Dialog.Content>
          </Dialog.Root>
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
                    <RLink to={`/review/${r.id}`}>{ACTION_LABEL[r.action]}</RLink>
                  </Table.RowHeaderCell>
                  <Table.Cell>
                    <Text weight="medium">{r.target_title ?? r.unit?.title ?? ''}</Text>
                  </Table.Cell>
                  <Table.Cell>
                    <Muted>{r.domain}</Muted>
                  </Table.Cell>
                  <Table.Cell>{actorText(r.proposed_by)}</Table.Cell>
                  <Table.Cell>
                    <CheckBadges checks={r.checks} />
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
        )}
      </Loadable>
    </>
  );
}

function CheckBadges({ checks }: { checks: any }) {
  const any = checks.duplicates?.length || checks.conflicts?.length || checks.sensitive?.length || checks.security_review_required || checks.auto_approvable;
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

  const decide = async (decision: string) => {
    setErr(null);
    try {
      const body: any = { decision, note };
      if (decision === 'approve_with_edits') body.edits = edits;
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
                        <Link href={s.url} target="_blank" rel="noreferrer noopener">
                          {s.title}
                        </Link>{' '}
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
                    <CheckRow ok={!p.checks.duplicates.length} label="중복 후보">
                      {p.checks.duplicates.length ? p.checks.duplicates.map((x: string) => <RLink key={x} to={`/units/${x}`}>{x} </RLink>) : <Muted size="1">없음</Muted>}
                    </CheckRow>
                    <CheckRow ok={!p.checks.conflicts.length} label="충돌 후보">
                      {p.checks.conflicts.length ? p.checks.conflicts.map((x: string) => <RLink key={x} to={`/units/${x}`}>{x} </RLink>) : <Muted size="1">없음</Muted>}
                    </CheckRow>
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
                      <Button onClick={() => decide('approve')}>
                        <CheckIcon /> 승인
                      </Button>
                      <Button variant="soft" onClick={() => setEditing(e => !e)}>
                        <Pencil1Icon /> {editing ? '수정 닫기' : '수정 후 승인…'}
                      </Button>
                      <Button variant="soft" color="red" onClick={() => decide('reject')}>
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
                    <Button disabled={!Object.keys(edits).length} onClick={() => decide('approve_with_edits')}>
                      수정 후 승인
                    </Button>
                  </Flex>
                </Flex>
              </Card>
            )}
            {p.status !== 'pending' && (
              <Notice color={p.status === 'rejected' ? 'red' : 'green'}>
                {STATUS_LABEL[p.status]} · {actorText(p.reviewed_by)} · {fmtDate(p.decided_at)} {p.review_note && `· ${p.review_note}`}
                {p.result_version && p.target_id && (
                  <>
                    {' '}
                    · <RLink to={`/units/${p.target_id}`}>v{p.result_version} 보기</RLink>
                  </>
                )}
              </Notice>
            )}
            {err && <ErrorBox error={err} />}
          </article>
        );
      }}
    </Loadable>
  );
}

function ProposeForm() {
  const nav = useNavigate();
  const domains = useLoad(() => api('/domains'), []);
  const [f, setF] = useState({ type: 'fact', title: '', summary: '', body: '', domain: '', owner: '', tags: '', reason: '', srcTitle: '', srcUrl: '' });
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
