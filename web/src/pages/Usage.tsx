// 사용 로그: 도구 호출 이력, 결과 0건 검색어, 자주 읽히는 단위, 재검토 기한이 지난 단위, 클라이언트 연결 실측
import { useState } from 'react';
import { Badge, Box, Card, Code, Flex, Grid, SegmentedControl, Table, Text } from '@radix-ui/themes';
import { api } from '../api';
import { EmptyRow, Loadable, Muted, PageHeader, RLink, SectionTitle, TypeBadge, fmtDate, useLoad } from '../ui';

export function Usage() {
  const [days, setDays] = useState(30);
  const u = useLoad(() => api(`/usage?days=${days}`), [days]);
  const c = useLoad(() => api('/connections'), []);
  return (
    <>
      <PageHeader
        title="사용 로그"
        description="에이전트가 무엇을 찾고 읽었는지 본다. 결과 0건 검색어는 지식이 비어 있는 곳이다."
        actions={
          <SegmentedControl.Root value={String(days)} onValueChange={v => setDays(Number(v))}>
            {[7, 30, 90].map(d => (
              <SegmentedControl.Item key={d} value={String(d)}>
                {d}일
              </SegmentedControl.Item>
            ))}
          </SegmentedControl.Root>
        }
      />
      <Loadable state={u}>
        {(d: any) => (
          <>
            <Grid columns={{ initial: '2', sm: '3', md: '4' }} gap="3">
              {d.by_tool.map((t: any) => (
                <Card key={t.tool} size="2">
                  <Code variant="ghost" size="1" color="gray">
                    {t.tool}
                  </Code>
                  <Text as="div" size="7" weight="bold" className="stat-num" mt="1">
                    {t.n.toLocaleString()}
                  </Text>
                  <Flex gap="2" mt="1">
                    <Muted size="1">평균 {t.avg_ms}ms</Muted>
                    {t.errors > 0 && (
                      <Badge color="red" size="1">
                        오류 {t.errors}
                      </Badge>
                    )}
                  </Flex>
                </Card>
              ))}
            </Grid>
            {d.by_tool.length === 0 && <Muted>호출 기록이 없다</Muted>}

            <SectionTitle description="소유자는 여기서 새 단위를 만들 거리를 찾는다.">결과 0건 검색어</SectionTitle>
            <Table.Root variant="surface">
              <Table.Header>
                <Table.Row>
                  <Table.ColumnHeaderCell>검색어</Table.ColumnHeaderCell>
                  <Table.ColumnHeaderCell>필터</Table.ColumnHeaderCell>
                  <Table.ColumnHeaderCell justify="end">횟수</Table.ColumnHeaderCell>
                  <Table.ColumnHeaderCell>호출자</Table.ColumnHeaderCell>
                  <Table.ColumnHeaderCell>마지막</Table.ColumnHeaderCell>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {d.zero_result_queries.map((z: any, i: number) => (
                  <Table.Row key={i}>
                    <Table.RowHeaderCell>
                      <Text weight="medium">{z.query}</Text>
                    </Table.RowHeaderCell>
                    <Table.Cell>
                      <Muted size="1">{[z.type, z.domain].filter(Boolean).join(' · ') || '-'}</Muted>
                    </Table.Cell>
                    <Table.Cell justify="end">{z.n}</Table.Cell>
                    <Table.Cell>
                      <Muted size="1">
                        {z.user_name} · {z.client}
                      </Muted>
                    </Table.Cell>
                    <Table.Cell className="nowrap">{fmtDate(z.last_at)}</Table.Cell>
                  </Table.Row>
                ))}
                {d.zero_result_queries.length === 0 && <EmptyRow cols={5} />}
              </Table.Body>
            </Table.Root>

            <Grid columns={{ initial: '1', md: '2' }} gap="5">
              <Box>
                <SectionTitle>자주 읽히는 단위</SectionTitle>
                <Table.Root variant="surface" size="1">
                  <Table.Body>
                    {d.top_units.map((t: any) => (
                      <Table.Row key={t.id}>
                        <Table.Cell>
                          <RLink to={`/units/${t.id}`}>{t.title}</RLink>
                        </Table.Cell>
                        <Table.Cell>
                          <Muted size="1">{t.domain}</Muted>
                        </Table.Cell>
                        <Table.Cell justify="end">
                          <Badge radius="full" variant="soft">
                            {t.reads}
                          </Badge>
                        </Table.Cell>
                      </Table.Row>
                    ))}
                    {d.top_units.length === 0 && <EmptyRow cols={3} />}
                  </Table.Body>
                </Table.Root>
              </Box>
              <Box>
                <SectionTitle>
                  재검토가 필요한 단위{d.stale_total > d.stale_units.length && <Muted size="1"> (급한 {d.stale_units.length}개, 전체 {d.stale_total}개)</Muted>}
                </SectionTitle>
                <Table.Root variant="surface" size="1">
                  <Table.Body>
                    {d.stale_units.map((t: any) => (
                      <Table.Row key={t.id}>
                        <Table.Cell>
                          <Flex gap="2" align="center">
                            <TypeBadge type={t.type} /> <RLink to={`/units/${t.id}`}>{t.title}</RLink>
                          </Flex>
                        </Table.Cell>
                        <Table.Cell>
                          <Muted size="1">{t.owner}</Muted>
                        </Table.Cell>
                        <Table.Cell>
                          <Muted size="1">
                            {t.cause === 'requested'
                              ? t.review_requested?.copy
                                ? '같은 내용의 단위가 폐기돼 재검토 요청'
                                : t.review_requested?.relation === 'depends_on'
                                ? '기대던 단위가 바뀌어 재검토 요청'
                                : '다른 단위의 변경으로 재검토 요청'
                              : t.cause === 'expired'
                                ? `유효 기간 ${t.valid_until}에 끝남`
                                : `재검토 기한 ${t.review_due} 지남`}
                          </Muted>
                        </Table.Cell>
                      </Table.Row>
                    ))}
                    {d.stale_units.length === 0 && <EmptyRow cols={3} />}
                  </Table.Body>
                </Table.Root>
              </Box>
            </Grid>

            <SectionTitle>클라이언트별 호출</SectionTitle>
            <Flex gap="3" wrap="wrap">
              {d.by_client.map((x: any) => (
                <Card key={x.client} size="1" style={{ minWidth: 180 }}>
                  <Text as="div" size="2" weight="medium">
                    {x.client}
                  </Text>
                  <Muted size="1">
                    {x.n}회 · 사용자 {x.users}명
                  </Muted>
                </Card>
              ))}
              {d.by_client.length === 0 && <Muted>없음</Muted>}
            </Flex>

            <SectionTitle>최근 도구 호출</SectionTitle>
            <Table.Root variant="surface" size="1">
              <Table.Header>
                <Table.Row>
                  <Table.ColumnHeaderCell>시각</Table.ColumnHeaderCell>
                  <Table.ColumnHeaderCell>사용자</Table.ColumnHeaderCell>
                  <Table.ColumnHeaderCell>클라이언트</Table.ColumnHeaderCell>
                  <Table.ColumnHeaderCell>도구</Table.ColumnHeaderCell>
                  <Table.ColumnHeaderCell>인자</Table.ColumnHeaderCell>
                  <Table.ColumnHeaderCell justify="end">결과</Table.ColumnHeaderCell>
                  <Table.ColumnHeaderCell justify="end">ms</Table.ColumnHeaderCell>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {d.recent_calls.map((x: any, i: number) => (
                  <Table.Row key={i}>
                    <Table.Cell className="nowrap">{fmtDate(x.at)}</Table.Cell>
                    <Table.Cell>{x.user_name}</Table.Cell>
                    <Table.Cell>{x.client}</Table.Cell>
                    <Table.Cell>
                      <Code variant="ghost">{x.tool}</Code>
                    </Table.Cell>
                    <Table.Cell className="args" title={JSON.stringify(x.args)}>
                      {JSON.stringify(x.args)}
                    </Table.Cell>
                    <Table.Cell justify="end">
                      {x.error_code ? (
                        <Badge color="red" size="1">
                          {x.error_code}
                        </Badge>
                      ) : (
                        x.result_count
                      )}
                    </Table.Cell>
                    <Table.Cell justify="end">{x.duration_ms}</Table.Cell>
                  </Table.Row>
                ))}
                {d.recent_calls.length === 0 && <EmptyRow cols={7} />}
              </Table.Body>
            </Table.Root>
          </>
        )}
      </Loadable>

      <SectionTitle description="요청에 실린 프로토콜 개정판, server/discover 호출 여부, 선언한 확장. 분기마다 다시 확인한다.">클라이언트 연결 실측</SectionTitle>
      <Loadable state={c}>
        {(r: any) => (
          <Table.Root variant="surface" size="1">
            <Table.Header>
              <Table.Row>
                <Table.ColumnHeaderCell>클라이언트</Table.ColumnHeaderCell>
                <Table.ColumnHeaderCell justify="end">요청</Table.ColumnHeaderCell>
                <Table.ColumnHeaderCell>개정판</Table.ColumnHeaderCell>
                <Table.ColumnHeaderCell>discover</Table.ColumnHeaderCell>
                <Table.ColumnHeaderCell>확장</Table.ColumnHeaderCell>
                <Table.ColumnHeaderCell>인증</Table.ColumnHeaderCell>
                <Table.ColumnHeaderCell>마지막</Table.ColumnHeaderCell>
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {r.clients.map((x: any) => (
                <Table.Row key={x.client}>
                  <Table.RowHeaderCell>{x.client}</Table.RowHeaderCell>
                  <Table.Cell justify="end">{x.requests}</Table.Cell>
                  <Table.Cell>
                    <Flex gap="1" wrap="wrap">
                      {x.protocol_versions.map((v: string) => (
                        <Code key={v} size="1" variant="soft">
                          {v}
                        </Code>
                      ))}
                    </Flex>
                  </Table.Cell>
                  <Table.Cell>
                    <Badge color={x.server_discover ? 'green' : 'gray'} variant="soft">
                      {x.server_discover ? '예' : '아니오'}
                    </Badge>
                  </Table.Cell>
                  <Table.Cell>
                    <Muted size="1">{x.extensions.join(', ') || '-'}</Muted>
                  </Table.Cell>
                  <Table.Cell>{x.auth.join(', ')}</Table.Cell>
                  <Table.Cell className="nowrap">{fmtDate(x.last_seen)}</Table.Cell>
                </Table.Row>
              ))}
              {r.clients.length === 0 && <EmptyRow cols={7} />}
            </Table.Body>
          </Table.Root>
        )}
      </Loadable>
    </>
  );
}
