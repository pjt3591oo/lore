// 설정: 도메인과 소유자, 권한 그룹, 액세스 토큰 발급, 클라이언트별 연결 안내
import { useState } from 'react';
import { AlertDialog, Badge, Box, Button, Callout, Card, Checkbox, Code, Flex, Grid, IconButton, Table, Tabs, Text, TextField, Tooltip } from '@radix-ui/themes';
import { CheckIcon, CopyIcon, InfoCircledIcon, Pencil1Icon } from '@radix-ui/react-icons';
import { api } from '../api';
import { EmptyRow, ErrorBox, Field, Loadable, Muted, Notice, PageHeader, SectionTitle, fmtDate, useLoad } from '../ui';

export function Settings({ me }: { me: { user: string; admin: boolean; can_propose?: boolean; token_id?: string } }) {
  const cfg = useLoad(() => api('/config'), []);
  return (
    <>
      <PageHeader title="설정" description="도메인과 소유자, 권한 그룹, 액세스 토큰, 클라이언트 연결 방법을 관리한다." />
      <Domains admin={me.admin} />
      {me.admin && <Principals self={me.user} />}
      <Tokens me={me} />
      <Loadable state={cfg}>{(c: any) => <ConnectGuide url={c.mcp_url} oauth={!!c.oauth} />}</Loadable>
    </>
  );
}

function Domains({ admin }: { admin: boolean }) {
  const d = useLoad(() => api('/domains'), []);
  const [f, setF] = useState({ path: '', owner: '', read: '', description: '' });
  const [err, setErr] = useState<Error | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  return (
    <section>
      <SectionTitle description="하위 도메인은 읽기 그룹을 비우면 상위 권한을 상속한다. 최상위에서 비우면 전 직원(all)이 읽는다.">도메인과 소유자</SectionTitle>
      <Loadable state={d}>
        {(rows: any[]) => (
          <Table.Root variant="surface">
            <Table.Header>
              <Table.Row>
                <Table.ColumnHeaderCell>경로</Table.ColumnHeaderCell>
                <Table.ColumnHeaderCell>소유자</Table.ColumnHeaderCell>
                <Table.ColumnHeaderCell>읽기 그룹</Table.ColumnHeaderCell>
                <Table.ColumnHeaderCell>설명</Table.ColumnHeaderCell>
                <Table.ColumnHeaderCell />
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {rows.map(r => (
                <Table.Row key={r.path} align="center">
                  <Table.RowHeaderCell>
                    <Code variant="ghost">{r.path}</Code>
                  </Table.RowHeaderCell>
                  <Table.Cell>{r.owner}</Table.Cell>
                  <Table.Cell>
                    <Flex gap="1" align="center" wrap="wrap">
                      {r.effective_read_groups.map((g: string) => (
                        <Badge key={g} color="gray" variant="soft">
                          {g}
                        </Badge>
                      ))}
                      {!r.read_groups && <Muted size="1">{r.path.includes('/') ? '상속' : '기본'}</Muted>}
                    </Flex>
                  </Table.Cell>
                  <Table.Cell>
                    <Muted>{r.description}</Muted>
                  </Table.Cell>
                  <Table.Cell justify="end">
                    <IconButton
                      size="1"
                      variant="ghost"
                      aria-label={`${r.path} 고치기`}
                      onClick={() => setF({ path: r.path, owner: r.owner, read: (r.read_groups ?? []).join(', '), description: r.description ?? '' })}
                    >
                      <Pencil1Icon />
                    </IconButton>
                  </Table.Cell>
                </Table.Row>
              ))}
            </Table.Body>
          </Table.Root>
        )}
      </Loadable>
      <Card mt="3" size="2">
        <form
          onSubmit={async e => {
            e.preventDefault();
            setErr(null);
            setWarnings([]);
            try {
              const r = await api('/domains', { method: 'POST', body: { path: f.path, owner: f.owner, read_groups: f.read ? f.read.split(',').map(s => s.trim()).filter(Boolean) : null, description: f.description } });
              setWarnings(r.warnings ?? []);
              setF({ path: '', owner: '', read: '', description: '' });
              d.reload();
            } catch (x) {
              setErr(x as Error);
            }
          }}
        >
          <Grid columns={{ initial: '1', sm: '2', md: '4' }} gap="3" align="end">
            <Field label="경로">
              <TextField.Root placeholder="finance/tax" value={f.path} onChange={e => setF({ ...f, path: e.target.value })} required />
            </Field>
            <Field label="소유자" hint="사용자 또는 그룹">
              <TextField.Root value={f.owner} onChange={e => setF({ ...f, owner: e.target.value })} required />
            </Field>
            <Field label="읽기 그룹" hint="쉼표, 비우면 상속">
              <TextField.Root value={f.read} onChange={e => setF({ ...f, read: e.target.value })} />
            </Field>
            <Field label="설명">
              <TextField.Root value={f.description} onChange={e => setF({ ...f, description: e.target.value })} />
            </Field>
          </Grid>
          <Flex justify="end" mt="3">
            <Button type="submit">{admin ? '추가·수정' : '하위 도메인 추가·내 도메인 수정'}</Button>
          </Flex>
        </form>
        {warnings.map(w => (
          <Notice key={w} color="amber">
            {w}
          </Notice>
        ))}
        {err && <ErrorBox error={err} />}
      </Card>
    </section>
  );
}

function Principals({ self }: { self: string }) {
  const p = useLoad(() => api('/principals'), []);
  const [name, setName] = useState('');
  const [groups, setGroups] = useState('');
  return (
    <section>
      <SectionTitle description="OAuth로 로그인하면 IdP 그룹으로 자동 갱신된다. 개인 액세스 토큰만 쓰는 사용자는 여기서 지정한다.">권한 그룹</SectionTitle>
      <Loadable state={p}>
        {(rows: any[]) => (
          <Table.Root variant="surface">
            <Table.Body>
              {rows.map(r => (
                <Table.Row key={r.name} align="center">
                  <Table.RowHeaderCell>{r.name}</Table.RowHeaderCell>
                  <Table.Cell>
                    <Flex gap="1" wrap="wrap">
                      {r.groups.map((g: string) => (
                        <Badge key={g} color="gray" variant="soft">
                          {g}
                        </Badge>
                      ))}
                    </Flex>
                  </Table.Cell>
                  <Table.Cell justify="end">
                    <IconButton
                      size="1"
                      variant="ghost"
                      aria-label={`${r.name} 그룹 고치기`}
                      onClick={() => {
                        setName(r.name);
                        setGroups(r.groups.join(', '));
                      }}
                    >
                      <Pencil1Icon />
                    </IconButton>
                    {r.name !== self && (
                    <AlertDialog.Root>
                      <AlertDialog.Trigger>
                        <Button size="1" variant="ghost" color="red" ml="3">
                          비활성화
                        </Button>
                      </AlertDialog.Trigger>
                      <AlertDialog.Content maxWidth="440px">
                        <AlertDialog.Title>{r.name}을(를) 비활성화할까?</AlertDialog.Title>
                        <AlertDialog.Description size="2">
                          이 사람의 액세스 토큰을 모두 회수하고 그룹을 비운다. 퇴사·이동한 사람에게 쓴다. OAuth로 다시 로그인하면 IdP의 그룹을 다시 받는다.
                        </AlertDialog.Description>
                        <Flex gap="3" mt="4" justify="end">
                          <AlertDialog.Cancel>
                            <Button variant="soft" color="gray">
                              취소
                            </Button>
                          </AlertDialog.Cancel>
                          <AlertDialog.Action>
                            <Button
                              color="red"
                              onClick={async () => {
                                await api(`/principals/${encodeURIComponent(r.name)}/disable`, { method: 'POST' });
                                p.reload();
                              }}
                            >
                              비활성화
                            </Button>
                          </AlertDialog.Action>
                        </Flex>
                      </AlertDialog.Content>
                    </AlertDialog.Root>
                    )}
                  </Table.Cell>
                </Table.Row>
              ))}
            </Table.Body>
          </Table.Root>
        )}
      </Loadable>
      <form
        onSubmit={async e => {
          e.preventDefault();
          await api(`/principals/${encodeURIComponent(name)}`, { method: 'PUT', body: { groups: groups.split(',').map(s => s.trim()).filter(Boolean) } });
          p.reload();
        }}
      >
        <Flex gap="3" mt="3" align="end" wrap="wrap">
          <Box flexGrow="1" minWidth="160px">
            <Field label="사용자">
              <TextField.Root value={name} onChange={e => setName(e.target.value)} required />
            </Field>
          </Box>
          <Box flexGrow="2" minWidth="220px">
            <Field label="그룹" hint="쉼표">
              <TextField.Root value={groups} onChange={e => setGroups(e.target.value)} />
            </Field>
          </Box>
          <Button type="submit">저장</Button>
        </Flex>
      </form>
    </section>
  );
}

function CopyButton({ text, label = '복사' }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <Tooltip content={done ? '복사했다' : label}>
      <IconButton
        size="1"
        variant="ghost"
        color={done ? 'green' : 'gray'}
        aria-label={label}
        onClick={() =>
          navigator.clipboard.writeText(text).then(() => {
            setDone(true);
            setTimeout(() => setDone(false), 1500);
          })
        }
      >
        {done ? <CheckIcon /> : <CopyIcon />}
      </IconButton>
    </Tooltip>
  );
}

function Tokens({ me }: { me: { user: string; admin: boolean; can_propose?: boolean; token_id?: string } }) {
  const t = useLoad(() => api('/tokens'), []);
  const [label, setLabel] = useState('');
  const [propose, setPropose] = useState(false);
  const [issued, setIssued] = useState<string | null>(null);
  const [err, setErr] = useState<Error | null>(null);
  return (
    <section>
      <SectionTitle description="OAuth를 쓰기 어려운 클라이언트용이다. 90일 동안 유효하고(토큰으로 로그인해 발급하면 그 토큰의 만료일을 넘지 않는다), 읽기와 제안 권한을 나눠 발급한다.">액세스 토큰</SectionTitle>
      <Loadable state={t}>
        {(rows: any[]) => (
          <Table.Root variant="surface">
            <Table.Header>
              <Table.Row>
                <Table.ColumnHeaderCell>이름</Table.ColumnHeaderCell>
                <Table.ColumnHeaderCell>권한</Table.ColumnHeaderCell>
                <Table.ColumnHeaderCell>만료</Table.ColumnHeaderCell>
                <Table.ColumnHeaderCell>마지막 사용</Table.ColumnHeaderCell>
                <Table.ColumnHeaderCell>상태</Table.ColumnHeaderCell>
                <Table.ColumnHeaderCell />
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {rows.map(r => (
                <Table.Row key={r.id} align="center">
                  <Table.RowHeaderCell>{r.label}</Table.RowHeaderCell>
                  <Table.Cell>
                    <Flex gap="1">
                      {r.scopes.map((s: string) => (
                        <Badge key={s} color={s === 'propose' ? 'indigo' : 'gray'} variant="soft">
                          {s}
                        </Badge>
                      ))}
                    </Flex>
                  </Table.Cell>
                  <Table.Cell className="nowrap">{fmtDate(r.expires_at)}</Table.Cell>
                  <Table.Cell className="nowrap">{fmtDate(r.last_used_at) || <Muted size="1">-</Muted>}</Table.Cell>
                  <Table.Cell>
                    <Badge color={r.state === 'active' ? 'green' : 'gray'} variant="soft">
                      {{ active: '사용 중', revoked: '회수됨', expired: '만료' }[r.state as string] ?? r.state}
                    </Badge>
                  </Table.Cell>
                  <Table.Cell justify="end">
                    {r.state === 'active' && (
                      <AlertDialog.Root>
                        <AlertDialog.Trigger>
                          <Button size="1" variant="ghost" color="red">
                            회수
                          </Button>
                        </AlertDialog.Trigger>
                        <AlertDialog.Content maxWidth="420px">
                          <AlertDialog.Title>토큰을 회수할까?</AlertDialog.Title>
                          <AlertDialog.Description size="2">
                            “{r.label}” 토큰을 쓰는 클라이언트는 바로 연결이 끊긴다.
                            {r.id === me.token_id && ' 지금 이 화면에 로그인한 토큰이라 회수하면 로그아웃된다.'}
                            {rows.some(x => x.parent_id === r.id && x.state === 'active') && ' 이 토큰으로 로그인해 발급한 토큰도 함께 회수된다.'} 되돌릴 수 없다.
                          </AlertDialog.Description>
                          <Flex gap="3" mt="4" justify="end">
                            <AlertDialog.Cancel>
                              <Button variant="soft" color="gray">
                                취소
                              </Button>
                            </AlertDialog.Cancel>
                            <AlertDialog.Action>
                              <Button
                                color="red"
                                onClick={async () => {
                                  await api(`/tokens/${r.id}`, { method: 'DELETE' });
                                  // 로그인한 토큰을 회수했으면 로그인 화면으로 돌아간다
                                  if (r.id === me.token_id) location.reload();
                                  else t.reload();
                                }}
                              >
                                회수
                              </Button>
                            </AlertDialog.Action>
                          </Flex>
                        </AlertDialog.Content>
                      </AlertDialog.Root>
                    )}
                  </Table.Cell>
                </Table.Row>
              ))}
              {rows.length === 0 && <EmptyRow cols={6}>발급한 토큰이 없다</EmptyRow>}
            </Table.Body>
          </Table.Root>
        )}
      </Loadable>
      <form
        onSubmit={async e => {
          e.preventDefault();
          setErr(null);
          try {
            const r = await api('/tokens', { method: 'POST', body: { label, scopes: propose ? ['read', 'propose'] : ['read'] } });
            setIssued(r.token);
            setLabel('');
            t.reload();
          } catch (x) {
            setErr(x as Error);
          }
        }}
      >
        <Flex gap="3" mt="3" align="end" wrap="wrap">
          <Box flexGrow="1" minWidth="220px">
            <Field label="이름">
              <TextField.Root placeholder="내 노트북 Codex" value={label} onChange={e => setLabel(e.target.value)} required />
            </Field>
          </Box>
          <Text as="label" size="2" mb="2">
            <Flex gap="2" align="center">
              <Checkbox checked={propose} disabled={me.can_propose === false} onCheckedChange={c => setPropose(c === true)} /> 제안 권한
            </Flex>
          </Text>
          <Button type="submit">발급 ({me.user})</Button>
        </Flex>
      </form>
      {issued && (
        <Callout.Root color="green" mt="3">
          <Callout.Icon>
            <InfoCircledIcon />
          </Callout.Icon>
          <Callout.Text>
            지금 한 번만 보인다. 복사해 둔다.
            <Flex align="center" gap="2" mt="2">
              <Code className="token" size="2">
                {issued}
              </Code>
              <CopyButton text={issued} label="토큰 복사" />
            </Flex>
          </Callout.Text>
        </Callout.Root>
      )}
      {err && <ErrorBox error={err} />}
    </section>
  );
}

function Snippet({ code }: { code: string }) {
  return (
    <Box position="relative">
      <pre className="code" style={{ paddingRight: 40 }}>
        {code}
      </pre>
      <Box position="absolute" top="3" right="3">
        <CopyButton text={code} />
      </Box>
    </Box>
  );
}

function ConnectGuide({ url, oauth }: { url: string; oauth: boolean }) {
  return (
    <section>
      <SectionTitle
        description={
          <>
            엔드포인트 <Code>{url}</Code> · {oauth ? 'OAuth 로그인을 지원한다' : '지금은 액세스 토큰만 받는다'}
          </>
        }
      >
        클라이언트별 연결 안내
      </SectionTitle>
      <Card size="2">
        <Tabs.Root defaultValue="claude-code">
          <Tabs.List>
            <Tabs.Trigger value="claude-code">Claude Code</Tabs.Trigger>
            <Tabs.Trigger value="codex">Codex</Tabs.Trigger>
            <Tabs.Trigger value="antigravity">Antigravity</Tabs.Trigger>
            <Tabs.Trigger value="claude-web">Claude 웹·모바일</Tabs.Trigger>
          </Tabs.List>
          <Box pt="3">
            <Tabs.Content value="claude-code">
              <Snippet code={`claude mcp add --transport http lore ${url}${oauth ? '' : ' --header "Authorization: Bearer <토큰>"'}`} />
            </Tabs.Content>
            <Tabs.Content value="codex">
              <Muted size="1">~/.codex/config.toml</Muted>
              <Snippet code={`[mcp_servers.lore]\nurl = "${url}"${oauth ? '' : '\nbearer_token_env_var = "LORE_TOKEN"'}`} />
            </Tabs.Content>
            <Tabs.Content value="antigravity">
              <Muted size="1">mcp_config.json</Muted>
              <Snippet code={JSON.stringify({ mcpServers: { lore: { serverUrl: url, ...(oauth ? {} : { headers: { Authorization: 'Bearer <토큰>' } }) } } }, null, 2)} />
            </Tabs.Content>
            <Tabs.Content value="claude-web">
              <Text as="p" size="2">
                조직 Owner가 관리자 설정의 커넥터에서 위 URL을 추가한다. 공개 엔드포인트와 Anthropic IP 대역 허용이 필요하다(5단계).
              </Text>
            </Tabs.Content>
          </Box>
        </Tabs.Root>
      </Card>
    </section>
  );
}
