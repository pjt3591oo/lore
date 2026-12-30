// 단위 상세: 본문, 메타데이터, 출처, 관계, 버전 간 차이, 이 단위를 읽은 호출 이력
import { useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { Badge, Box, Button, Card, Code, DataList, Flex, Grid, Heading, IconButton, Link, Separator, Table, Tabs, Text, TextArea, TextField, Tooltip } from '@radix-ui/themes';
import { CopyIcon, ExternalLinkIcon, FileIcon } from '@radix-ui/react-icons';
import { api } from '../api';
import { UnitIssues } from './Issues';
import { IssueKeyInput } from '../work';
import { ACTION_LABEL, Diff, EmptyRow, ErrorBox, Field, Loadable, Markdown, Muted, Notice, RLink, STATUS_LABEL, SectionTitle, StatusBadge, TypeBadge, actorText, fmtDate, useLoad } from '../ui';

const EXTRA_LABELS: Record<string, string> = {
  aliases: '동의어', preconditions: '전제 조건', steps: '단계', exceptions: '예외', decided_at: '결정일', decided_by: '결정자',
  alternatives: '검토한 대안', rationale: '근거', occurred_at: '발생일', outcome: '결과', level: '수준', applies_to: '적용 대상',
  skill_name: '스킬 이름', prompt_name: '프롬프트 이름', arguments: '인자', template: '템플릿'
};

function fieldText(v: any) {
  if (!Array.isArray(v)) return String(v);
  if (typeof v[0] === 'object') return v.map((a: any) => `${a.name}${a.required ? '*' : ''}`).join(', ');
  return v.join(', ');
}

export function UnitDetail() {
  const { id } = useParams();
  const [tab, setTab] = useState<'body' | 'history' | 'reads' | 'edit'>('body');
  const unit = useLoad(() => api(`/units/${id}`), [id]);
  const nav = useNavigate();
  const history = useLoad(() => (tab === 'history' ? api(`/units/${id}/history`) : Promise.resolve(null)), [id, tab]);
  const [copied, setCopied] = useState(false);

  return (
    <Loadable state={unit}>
      {(r: any) => {
        const u = r.unit;
        const extras = Object.keys(EXTRA_LABELS).filter(k => u[k] !== undefined && k !== 'template');
        return (
          <article>
            <Flex gap="2" align="center" mb="2" wrap="wrap">
              <TypeBadge type={u.type} />
              <StatusBadge status={u.status} stale={u.stale} requested={!!u.review_requested} />
              <Text size="2" color="gray">
                {u.domain}
              </Text>
            </Flex>
            <Heading size="8" weight="bold" style={{ letterSpacing: '-0.02em' }}>
              {u.title}
            </Heading>
            <Text as="p" size="4" color="gray" mt="2" style={{ maxWidth: 760 }}>
              {u.summary}
            </Text>
            {u.review_requested && (
              <Notice color="amber">
                {u.review_requested.hidden ? (
                  <>
                    {u.review_requested.copy
                      ? '같은 내용을 다루던, 읽을 수 없는 단위가 폐기돼'
                      : u.review_requested.relation === 'depends_on'
                        ? '이 단위가 기대던, 읽을 수 없는 단위가 폐기·대체되거나 유효 기간이 끝나'
                        : '읽을 수 없는 단위와 어긋난다고 판정돼'}{' '}
                    재검토를 기다린다.
                  </>
                ) : u.review_requested.copy ? (
                  <>
                    같은 대상을 같은 내용으로 다루던 단위가 폐기돼 재검토를 기다린다. 이 단위도 아직 맞는지 확인한다.{' '}
                    <RLink to={`/units/${u.review_requested.by_unit}`}>폐기된 단위 보기</RLink>
                  </>
                ) : u.review_requested.relation === 'depends_on' ? (
                  <>
                    이 단위가 기대던 단위가 폐기·대체되거나 유효 기간이 끝나 재검토를 기다린다. <RLink to={`/units/${u.review_requested.by_unit}`}>그 단위 보기</RLink>
                  </>
                ) : u.review_requested.recheck ? (
                  <>
                    반영한 뒤 다시 판정해 보니 다른 단위{u.review_requested.relation === 'duplicate' ? '와 같은 대상을 다룬다' : '와 어긋난다'}. 재검토를 기다린다.{' '}
                    <RLink to={`/units/${u.review_requested.by_unit}`}>그 단위 보기</RLink>
                  </>
                ) : (
                  <>
                    다른 단위의 개정과 어긋난다고 판정돼 재검토를 기다린다. <RLink to={`/units/${u.review_requested.by_unit}`}>개정된 단위 보기</RLink>
                  </>
                )}
                {u.review_requested.reason && (
                  <>
                    <br />
                    {u.review_requested.reason}
                  </>
                )}
                <br />
                내용을 고치거나, 지금 내용이 맞으면 아래 버튼으로 확인을 남긴다. 어느 쪽이든 다시 반영되면 요청이 사라진다.
                {r.can_edit && (
                  <Flex justify="end" mt="2">
                    <Button
                      size="1"
                      variant="soft"
                      onClick={async () => {
                        try {
                          const res = await api(`/units/${u.id}/edit`, { method: 'POST', body: { unit: {}, reason: '재검토: 지금 내용이 맞다', base_version: u.version } });
                          if (res.status === 'pending') nav(`/review/${res.proposal_id}`);
                          else unit.reload();
                        } catch (x) {
                          alert((x as Error).message);
                        }
                      }}
                    >
                      지금 내용이 맞다
                    </Button>
                  </Flex>
                )}
              </Notice>
            )}
            {u.status === 'superseded' && u.superseded_by && (
              <Notice color="amber">
                이 단위는 대체됐다. <RLink to={`/units/${u.superseded_by}`}>대체 단위 보기</RLink>
              </Notice>
            )}
            <Flex align="center" gap="2" mt="3">
              <Text size="1" color="gray">
                인용
              </Text>
              <Code variant="ghost" size="2">
                {r.cite}
              </Code>
              <Tooltip content={copied ? '복사했다' : '복사'}>
                <IconButton
                  size="1"
                  variant="ghost"
                  color="gray"
                  aria-label="인용 복사"
                  onClick={() => {
                    navigator.clipboard.writeText(r.cite).then(() => setCopied(true));
                  }}
                >
                  <CopyIcon />
                </IconButton>
              </Tooltip>
            </Flex>

            <Tabs.Root value={tab} onValueChange={v => setTab(v as typeof tab)} mt="5">
              <Tabs.List>
                <Tabs.Trigger value="body">본문</Tabs.Trigger>
                <Tabs.Trigger value="history">버전과 감사 로그</Tabs.Trigger>
                <Tabs.Trigger value="reads">읽은 호출 {r.reads.length > 0 && <Badge ml="1" size="1" radius="full">{r.reads.length}</Badge>}</Tabs.Trigger>
                {r.can_edit && u.type !== 'skill' && <Tabs.Trigger value="edit">고치기</Tabs.Trigger>}
              </Tabs.List>

              <Box pt="5">
                <Tabs.Content value="body">
                  <Grid columns={{ initial: '1', md: '1fr 300px' }} gap="6">
                    <Box minWidth="0">
                      {u.truncated ? <Muted>본문이 길어 생략됐다.</Muted> : <Markdown text={u.body} />}
                      {u.template && (
                        <>
                          <SectionTitle>템플릿</SectionTitle>
                          <pre className="code">{u.template}</pre>
                        </>
                      )}
                      {u.files && (
                        <>
                          <SectionTitle>파일</SectionTitle>
                          <Flex direction="column" gap="1">
                            {u.files.map((f: any) => (
                              <Flex key={f.path} align="center" gap="2">
                                <FileIcon color="gray" />
                                <Code variant="ghost">{f.path}</Code>
                              </Flex>
                            ))}
                          </Flex>
                        </>
                      )}
                      {r.linked?.length > 0 && (
                        <>
                          <SectionTitle>관계</SectionTitle>
                          <Flex direction="column" gap="2">
                            {r.linked.map((l: any) => (
                              <Flex key={l.id} gap="2" align="baseline" wrap="wrap">
                                <Badge color="gray" variant="surface">
                                  {l.rel}
                                </Badge>
                                <RLink to={`/units/${l.id}`}>{l.title}</RLink>
                                {/* 기대는 단위가 폐기됐거나 기간이 끝났으면 링크 목록에서도 바로 보이게 한다 */}
                                {l.status !== 'active' ? (
                                  <Badge color="gray" variant="soft">
                                    {STATUS_LABEL[l.status] ?? l.status}
                                  </Badge>
                                ) : (
                                  l.in_effect === false && (
                                    <Badge color="gray" variant="soft" title={`유효 기간 ${l.valid_from ?? ''} ~ ${l.valid_until ?? ''}`}>
                                      {l.valid_until && l.valid_until < new Date().toLocaleDateString('en-CA') ? '기간 끝남' : '시행 전'}
                                    </Badge>
                                  )
                                )}
                                <Text size="2" color="gray">
                                  {l.summary}
                                </Text>
                              </Flex>
                            ))}
                          </Flex>
                        </>
                      )}
                      <UnitIssues unit={u} />
                    </Box>

                    <Flex direction="column" gap="4">
                      <Card size="2">
                        <DataList.Root orientation="vertical" size="2">
                          <DataList.Item>
                            <DataList.Label>버전</DataList.Label>
                            <DataList.Value>v{u.version}</DataList.Value>
                          </DataList.Item>
                          <DataList.Item>
                            <DataList.Label>소유</DataList.Label>
                            <DataList.Value>{u.owner}</DataList.Value>
                          </DataList.Item>
                          <DataList.Item>
                            <DataList.Label>마지막 검토</DataList.Label>
                            <DataList.Value>{u.reviewed_at}</DataList.Value>
                          </DataList.Item>
                          {(u.valid_from || u.valid_until) && (
                            <DataList.Item>
                              <DataList.Label>유효 기간</DataList.Label>
                              <DataList.Value>
                                <Flex gap="2" align="center" wrap="wrap">
                                  {u.valid_from ?? ''} ~ {u.valid_until ?? ''}
                                  {(() => {
                                    const today = new Date().toLocaleDateString('en-CA');
                                    if (u.valid_from && today < u.valid_from) return <Badge color="amber" variant="soft">시행 전</Badge>;
                                    if (u.valid_until && today > u.valid_until) return <Badge color="gray" variant="soft">기간 끝남</Badge>;
                                    return <Badge color="green" variant="soft">시행 중</Badge>;
                                  })()}
                                </Flex>
                              </DataList.Value>
                            </DataList.Item>
                          )}
                          {extras.map(k => (
                            <DataList.Item key={k}>
                              <DataList.Label>{EXTRA_LABELS[k]}</DataList.Label>
                              <DataList.Value>{fieldText(u[k])}</DataList.Value>
                            </DataList.Item>
                          ))}
                          {u.tags.length > 0 && (
                            <DataList.Item>
                              <DataList.Label>태그</DataList.Label>
                              <DataList.Value>
                                <Flex gap="1" wrap="wrap">
                                  {u.tags.map((t: string) => (
                                    <Badge key={t} color="gray" variant="soft" radius="full">
                                      {t}
                                    </Badge>
                                  ))}
                                </Flex>
                              </DataList.Value>
                            </DataList.Item>
                          )}
                          <DataList.Item>
                            <DataList.Label>읽기 권한</DataList.Label>
                            <DataList.Value>{u.access.read.join(', ')}</DataList.Value>
                          </DataList.Item>
                          <DataList.Item>
                            <DataList.Label>작성</DataList.Label>
                            <DataList.Value>
                              {actorText(u.created_by)} · {fmtDate(u.created_at)}
                            </DataList.Value>
                          </DataList.Item>
                          <DataList.Item>
                            <DataList.Label>마지막 수정</DataList.Label>
                            <DataList.Value>
                              {actorText(u.updated_by)} · {fmtDate(u.updated_at)}
                            </DataList.Value>
                          </DataList.Item>
                        </DataList.Root>
                      </Card>
                      <Card size="2">
                        <Text as="div" size="2" weight="bold" mb="2">
                          출처
                        </Text>
                        <Flex direction="column" gap="2">
                          {u.sources.map((s: any, i: number) => (
                            <Box key={i}>
                              {/^https?:/.test(s.url) ? (
                                <Link href={s.url} target="_blank" rel="noreferrer noopener" size="2">
                                  {s.title} <ExternalLinkIcon style={{ verticalAlign: '-2px' }} />
                                </Link>
                              ) : (
                                <Text size="2">{s.title}</Text>
                              )}
                              <Text as="div" size="1" color="gray">
                                확인 {s.checked_at}
                              </Text>
                            </Box>
                          ))}
                        </Flex>
                      </Card>
                    </Flex>
                  </Grid>
                </Tabs.Content>

                <Tabs.Content value="history">
                  <History state={history} />
                </Tabs.Content>

                <Tabs.Content value="reads">
                  <Table.Root variant="surface">
                    <Table.Header>
                      <Table.Row>
                        <Table.ColumnHeaderCell>시각</Table.ColumnHeaderCell>
                        <Table.ColumnHeaderCell>사용자</Table.ColumnHeaderCell>
                        <Table.ColumnHeaderCell>클라이언트</Table.ColumnHeaderCell>
                        <Table.ColumnHeaderCell>도구</Table.ColumnHeaderCell>
                      </Table.Row>
                    </Table.Header>
                    <Table.Body>
                      {r.reads.map((x: any, i: number) => (
                        <Table.Row key={i}>
                          <Table.Cell>{fmtDate(x.at)}</Table.Cell>
                          <Table.Cell>{x.user_name}</Table.Cell>
                          <Table.Cell>{x.client}</Table.Cell>
                          <Table.Cell>
                            <Code variant="ghost">{x.tool}</Code>
                          </Table.Cell>
                        </Table.Row>
                      ))}
                      {r.reads.length === 0 && <EmptyRow cols={4}>아직 없다</EmptyRow>}
                    </Table.Body>
                  </Table.Root>
                </Tabs.Content>

                <Tabs.Content value="edit">
                  <EditForm
                    unit={u}
                    onDone={() => {
                      setTab('body');
                      unit.reload();
                    }}
                  />
                </Tabs.Content>
              </Box>
            </Tabs.Root>
          </article>
        );
      }}
    </Loadable>
  );
}

function History({ state }: { state: any }) {
  const [sel, setSel] = useState<number | null>(null);
  return (
    <Loadable state={state}>
      {(h: any) => {
        if (!h) return null;
        const vs = h.versions;
        return (
          <>
            <Table.Root variant="surface">
              <Table.Header>
                <Table.Row>
                  <Table.ColumnHeaderCell>버전</Table.ColumnHeaderCell>
                  <Table.ColumnHeaderCell>반영</Table.ColumnHeaderCell>
                  <Table.ColumnHeaderCell>제안</Table.ColumnHeaderCell>
                  <Table.ColumnHeaderCell>검토</Table.ColumnHeaderCell>
                  <Table.ColumnHeaderCell>이유</Table.ColumnHeaderCell>
                  <Table.ColumnHeaderCell />
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {vs.map((v: any, i: number) => (
                  <Table.Row key={v.version} align="center">
                    <Table.RowHeaderCell>
                      <Badge variant={i === 0 ? 'solid' : 'soft'} radius="full">
                        v{v.version}
                      </Badge>
                    </Table.RowHeaderCell>
                    <Table.Cell className="nowrap">{fmtDate(v.created_at)}</Table.Cell>
                    <Table.Cell>{actorText(v.proposed_by)}</Table.Cell>
                    <Table.Cell>{actorText(v.reviewed_by)}</Table.Cell>
                    <Table.Cell>
                      {v.redacted ? <Muted>읽을 수 없는 도메인에 있던 버전이다</Muted> : v.proposal_id ? <RLink to={`/review/${v.proposal_id}`}>{v.reason}</RLink> : v.reason}
                    </Table.Cell>
                    <Table.Cell>
                      {i < vs.length - 1 && !v.redacted && !vs[i + 1].redacted && (
                        <Button size="1" variant={sel === i ? 'solid' : 'soft'} onClick={() => setSel(sel === i ? null : i)}>
                          이전과 비교
                        </Button>
                      )}
                    </Table.Cell>
                  </Table.Row>
                ))}
              </Table.Body>
            </Table.Root>
            {sel !== null && vs[sel + 1] && (
              <>
                <SectionTitle>
                  v{vs[sel + 1].version} → v{vs[sel].version}
                </SectionTitle>
                <FieldDiff before={vs[sel + 1].snapshot} after={vs[sel].snapshot} />
              </>
            )}
            <SectionTitle>감사 로그</SectionTitle>
            <Table.Root variant="surface" size="1">
              <Table.Body>
                {h.audit.map((a: any, i: number) => (
                  <Table.Row key={i}>
                    <Table.Cell className="nowrap">{fmtDate(a.at)}</Table.Cell>
                    <Table.Cell>
                      <Code variant="soft">{a.action}</Code>
                    </Table.Cell>
                    <Table.Cell>{actorText(a.actor)}</Table.Cell>
                    <Table.Cell>
                      <Muted size="1">{a.target}</Muted>
                    </Table.Cell>
                  </Table.Row>
                ))}
              </Table.Body>
            </Table.Root>
          </>
        );
      }}
    </Loadable>
  );
}

export function FieldDiff({ before, after }: { before: any; after: any }) {
  const flat = (u: any) => (u ? { ...u, ...(u.extra ?? {}) } : {});
  const b = flat(before);
  const a = flat(after);
  const skip = new Set(['id', 'version', 'created_at', 'updated_at', 'created_by', 'updated_by', 'extra', 'search_text', 'embedding', 'embedded_version', 'access', 'stale', 'review_requested']);
  const keys = [...new Set([...Object.keys(b), ...Object.keys(a)])].filter(k => !skip.has(k));
  const str = (v: unknown) => (v === undefined || v === null ? '' : typeof v === 'string' ? v : JSON.stringify(v, null, 2));
  const changed = keys.filter(k => str(b[k]) !== str(a[k]));
  if (!changed.length) return <Muted>필드 변경 없음</Muted>;
  return (
    <Flex direction="column" gap="3">
      {changed.map(k => (
        <Box key={k}>
          <Code variant="ghost" size="1" color="gray">
            {k}
          </Code>
          <Diff before={str(b[k])} after={str(a[k])} />
        </Box>
      ))}
    </Flex>
  );
}

function EditForm({ unit, onDone }: { unit: any; onDone: () => void }) {
  const [title, setTitle] = useState(unit.title);
  const [summary, setSummary] = useState(unit.summary);
  const [body, setBody] = useState(unit.body);
  const [tags, setTags] = useState(unit.tags.join(', '));
  const [reason, setReason] = useState('');
  const [issue, setIssue] = useState('');
  const [err, setErr] = useState<Error | null>(null);
  const [res, setRes] = useState<any>(null);
  return (
    <Card size="3" style={{ maxWidth: 820 }}>
      <form
        onSubmit={async e => {
          e.preventDefault();
          setErr(null);
          try {
            const patch: Record<string, unknown> = {};
            if (title !== unit.title) patch.title = title;
            if (summary !== unit.summary) patch.summary = summary;
            if (body !== unit.body) patch.body = body;
            const t = tags.split(',').map((s: string) => s.trim()).filter(Boolean);
            if (t.join(',') !== unit.tags.join(',')) patch.tags = t;
            const r = await api(`/units/${unit.id}/edit`, { method: 'POST', body: { unit: patch, reason, base_version: unit.version, issue: issue.trim() || undefined } });
            setRes(r);
            if (r.status !== 'pending') onDone();
          } catch (x) {
            setErr(x as Error);
          }
        }}
      >
        <Flex direction="column" gap="4">
          <Muted>직접 고쳐도 제안 → 검사 → 반영 흐름을 거쳐 버전 이력과 감사 로그에 남는다.</Muted>
          <Field label="제목">
            <TextField.Root value={title} onChange={e => setTitle(e.target.value)} />
          </Field>
          <Field label="요약" hint={`${summary.length}/200`}>
            <TextField.Root value={summary} maxLength={200} onChange={e => setSummary(e.target.value)} />
          </Field>
          <Field label="본문">
            <TextArea rows={14} value={body} onChange={e => setBody(e.target.value)} resize="vertical" />
          </Field>
          <Field label="태그" hint="쉼표로 구분">
            <TextField.Root value={tags} onChange={e => setTags(e.target.value)} />
          </Field>
          <Separator size="4" />
          <Field label="변경 이유">
            <TextField.Root value={reason} required onChange={e => setReason(e.target.value)} />
          </Field>
          <Field label="해결하는 이슈" hint="선택. 반영되면 이슈가 완료된다">
            <IssueKeyInput value={issue} onChange={setIssue} />
          </Field>
          <Flex justify="end">
            <Button type="submit">반영</Button>
          </Flex>
          {res?.status === 'pending' && (
            <Notice>
              {ACTION_LABEL.update} 제안이 검토 큐에 올라갔다. <RLink to={`/review/${res.proposal_id}`}>제안 보기</RLink>
              {res.held_by?.length > 0 && (
                <>
                  <br />
                  검사에 걸린 점이 있어 바로 반영하지 않았다. 고친 뒤 다시 내거나, 검토 화면에서 확인하고 승인한다.
                  <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                    {res.held_by.map((h: string) => (
                      <li key={h}>{h}</li>
                    ))}
                  </ul>
                  <Flex justify="end" mt="2">
                    <Button
                      size="1"
                      variant="soft"
                      onClick={async () => {
                        setErr(null);
                        try {
                          await api(`/proposals/${res.proposal_id}/decision`, { method: 'POST', body: { decision: 'approve', note: '뷰 페이지에서 소유자가 검사 결과를 확인하고 반영' } });
                          setRes(null);
                          onDone();
                        } catch (x) {
                          setErr(x as Error);
                        }
                      }}
                    >
                      확인했다, 그대로 반영
                    </Button>
                  </Flex>
                </>
              )}
            </Notice>
          )}
          {err && <ErrorBox error={err} />}
        </Flex>
      </form>
    </Card>
  );
}
