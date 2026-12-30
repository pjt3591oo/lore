// 탐색: 검색, 유형·도메인·상태 필터, 에이전트가 받는 검색 결과 그대로 보기
import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Badge, Box, Button, Card, Checkbox, Flex, Heading, IconButton, Select, Switch, Text, TextField } from '@radix-ui/themes';
import { ArrowLeftIcon, Cross2Icon, MagnifyingGlassIcon } from '@radix-ui/react-icons';
import { api } from '../api';
import { Loadable, Muted, PageHeader, RLink, StatusBadge, TYPE_LABEL, TypeBadge, useLoad } from '../ui';

export function Explore() {
  const [sp, setSp] = useSearchParams();
  const query = sp.get('q') ?? '';
  const type = sp.get('type') ?? '';
  const domain = sp.get('domain') ?? '';
  const inactive = sp.get('inactive') === '1';
  const [raw, setRaw] = useState(false);
  const [draft, setDraft] = useState(query);
  // 통합 검색이나 메뉴가 주소로 검색어를 바꾸면 입력 칸도 맞춘다
  useEffect(() => setDraft(query), [query]);

  const set = (k: string, v: string) => {
    const n = new URLSearchParams(sp);
    if (v) n.set(k, v);
    else n.delete(k);
    setSp(n);
  };

  const tree = useLoad(() => api('/catalog' + (domain ? `?domain=${encodeURIComponent(domain)}` : '')), [domain]);
  const results = useLoad(
    () =>
      query
        ? api('/search?' + new URLSearchParams({ query, ...(type && { type }), ...(domain && { domain }), ...(inactive && { include_inactive: 'true' }), limit: '25' }))
        : type
          ? api('/catalog?' + new URLSearchParams({ type, ...(domain && { domain }) })).then((c: any) => ({ catalog: c }))
          : Promise.resolve(null),
    [query, type, domain, inactive]
  );

  return (
    <>
      <PageHeader title="탐색" description="에이전트가 lore_search로 받는 결과와 같은 검색이다. 질문을 그대로 넣어도 된다." />
      <div className="explore">
        <aside>
          <Text as="div" size="1" weight="bold" color="gray" mb="2" style={{ textTransform: 'uppercase', letterSpacing: '0.06em' }}>
            도메인
          </Text>
          <Loadable state={tree}>
            {(c: any) => (
              <Flex direction="column" gap="1" className="tree">
                {domain && (
                  <button className="tree-item" onClick={() => set('domain', domain.includes('/') ? domain.slice(0, domain.lastIndexOf('/')) : '')}>
                    <Flex align="center" gap="2">
                      <ArrowLeftIcon /> 위로
                    </Flex>
                  </button>
                )}
                {c.domains.map((d: any) => (
                  <button key={d.path} className={`tree-item ${d.path === domain ? 'on' : ''}`} onClick={() => set('domain', d.path)}>
                    <span>{d.path.split('/').at(-1)}</span>
                    <Badge size="1" color="gray" variant="soft" radius="full">
                      {d.unit_count}
                    </Badge>
                  </button>
                ))}
                {c.domains.length === 0 && (
                  <Box px="2">
                    <Muted size="1">하위 도메인 없음</Muted>
                  </Box>
                )}
              </Flex>
            )}
          </Loadable>
        </aside>

        <Box>
          <form
            onSubmit={e => {
              e.preventDefault();
              set('q', draft.trim());
            }}
          >
            <Flex gap="2" wrap="wrap" align="center">
              <Box flexGrow="1" minWidth="240px">
                <TextField.Root size="3" value={draft} onChange={e => setDraft(e.target.value)} placeholder="질문이나 키워드로 찾기" autoFocus>
                  <TextField.Slot>
                    <MagnifyingGlassIcon height="18" width="18" />
                  </TextField.Slot>
                  {draft && (
                    <TextField.Slot>
                      <IconButton
                        type="button"
                        size="1"
                        variant="ghost"
                        color="gray"
                        aria-label="검색어 지우기"
                        onClick={() => {
                          setDraft('');
                          set('q', '');
                        }}
                      >
                        <Cross2Icon />
                      </IconButton>
                    </TextField.Slot>
                  )}
                </TextField.Root>
              </Box>
              <Select.Root size="3" value={type || 'all'} onValueChange={v => set('type', v === 'all' ? '' : v)}>
                <Select.Trigger aria-label="유형" />
                <Select.Content position="popper">
                  <Select.Item value="all">모든 유형</Select.Item>
                  <Select.Separator />
                  {Object.entries(TYPE_LABEL).map(([k, v]) => (
                    <Select.Item key={k} value={k}>
                      {v}
                    </Select.Item>
                  ))}
                </Select.Content>
              </Select.Root>
              <Button size="3" type="submit">
                검색
              </Button>
            </Flex>
          </form>
          <Flex gap="4" align="center" mt="3" wrap="wrap">
            <Text as="label" size="2">
              <Flex gap="2" align="center">
                <Checkbox checked={inactive} onCheckedChange={c => set('inactive', c === true ? '1' : '')} /> 폐기·대체 포함
              </Flex>
            </Text>
            {domain && (
              <Badge size="2" variant="surface" radius="full">
                도메인 {domain}
                <IconButton size="1" variant="ghost" radius="full" aria-label="도메인 필터 해제" onClick={() => set('domain', '')}>
                  <Cross2Icon width="12" height="12" />
                </IconButton>
              </Badge>
            )}
          </Flex>

          <Box mt="5">
            <Loadable state={results}>
              {(r: any) => {
                if (!r) return <DomainUnits domain={domain} />;
                if (r.catalog) return <UnitList units={r.catalog.units} />;
                return (
                  <>
                    <Flex justify="between" align="center" mb="3" wrap="wrap" gap="2">
                      <Text size="2" color="gray">
                        <Text weight="bold" color="gray" highContrast>
                          {r.results.length}건
                        </Text>{' '}
                        · {r.mode === 'hybrid' ? '키워드 + 의미 검색' : '키워드 검색'}
                      </Text>
                      <Text as="label" size="2" color="gray">
                        <Flex gap="2" align="center">
                          <Switch size="1" checked={raw} onCheckedChange={setRaw} /> 에이전트가 받는 결과 그대로
                        </Flex>
                      </Text>
                    </Flex>
                    {raw ? <pre className="code raw">{JSON.stringify(r, null, 2)}</pre> : <UnitList units={r.results} />}
                    {r.results.length === 0 && (
                      <EmptyState title="찾는 지식이 없다" body="검토 큐에서 새 지식을 제안할 수 있다. 결과 0건 검색어는 사용 로그에 남아 소유자가 본다." />
                    )}
                  </>
                );
              }}
            </Loadable>
          </Box>
        </Box>
      </div>
    </>
  );
}

function EmptyState({ title, body }: { title: string; body: string }) {
  return (
    <Card variant="surface" size="3">
      <Flex direction="column" align="center" gap="1" py="4">
        <Heading size="3">{title}</Heading>
        <Text size="2" color="gray" align="center">
          {body}
        </Text>
      </Flex>
    </Card>
  );
}

function DomainUnits({ domain }: { domain: string }) {
  const s = useLoad(() => (domain ? api(`/catalog?domain=${encodeURIComponent(domain)}`) : Promise.resolve(null)), [domain]);
  if (!domain) return <EmptyState title="무엇을 찾나" body="검색하거나 왼쪽에서 도메인을 고른다." />;
  return <Loadable state={s}>{(c: any) => (c.units.length ? <UnitList units={c.units} /> : <EmptyState title="직접 속한 단위가 없다" body="하위 도메인을 골라 본다." />)}</Loadable>;
}

function UnitList({ units }: { units: any[] }) {
  return (
    <Flex direction="column" gap="3">
      {units.map(u => (
        <Card key={u.id} className="unit-card" size="2">
          <Flex direction="column" gap="1">
            <Flex align="center" gap="2" wrap="wrap">
              <TypeBadge type={u.type} />
              <Text size="3" weight="bold">
                <RLink to={`/units/${u.id}`} color="gray">
                  <Text highContrast>{u.title}</Text>
                </RLink>
              </Text>
              {u.status && <StatusBadge status={u.status} stale={u.stale} requested={!!u.review_requested} />}
              {!u.status && u.stale && <StatusBadge status="active" stale />}
              {u.in_effect === false && (
                <Badge color="amber" variant="soft" title={`유효 기간 ${u.valid_from ?? ''} ~ ${u.valid_until ?? ''}`}>
                  {u.stale && u.valid_until ? `${u.valid_until}까지였음` : `${u.valid_from}부터 시행`}
                </Badge>
              )}
            </Flex>
            <Text size="2" color="gray">
              {u.summary}
            </Text>
            <Flex gap="3" mt="1">
              <Text size="1" color="gray">
                {u.domain}
              </Text>
              {u.score !== undefined && (
                <Text size="1" color="gray">
                  점수 {u.score}
                </Text>
              )}
              {u.name && (
                <Text size="1" color="gray">
                  {u.name}
                </Text>
              )}
            </Flex>
          </Flex>
        </Card>
      ))}
    </Flex>
  );
}
