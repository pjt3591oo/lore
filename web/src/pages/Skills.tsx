// 스킬과 프롬프트: 목록, 버전, 게시와 회수, 스킬 폴더 내려받기, 사용 통계
import { Badge, Button, Code, Flex, Table, Text, Tooltip } from '@radix-ui/themes';
import { DownloadIcon } from '@radix-ui/react-icons';
import { api, getToken } from '../api';
import { EmptyRow, Loadable, Muted, PageHeader, RLink, SectionTitle, fmtDate, useLoad } from '../ui';

async function download(name: string) {
  const res = await fetch(`/api/skills/${encodeURIComponent(name)}/download`, { headers: { authorization: `Bearer ${getToken()}` } });
  const blob = await res.blob();
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${name}.zip`;
  a.click();
  URL.revokeObjectURL(a.href);
}

function Clients({ list }: { list: string[] }) {
  if (!list.length) return <Muted size="1">-</Muted>;
  return (
    <Flex gap="1" wrap="wrap">
      {list.map(c => (
        <Badge key={c} color="gray" variant="surface" size="1">
          {c}
        </Badge>
      ))}
    </Flex>
  );
}

export function Skills() {
  const s = useLoad(() => api('/skills'), []);
  return (
    <>
      <PageHeader
        title="스킬과 프롬프트"
        description="게시는 검토 큐의 승인으로, 회수는 폐기 제안으로 한다. 모든 클라이언트는 lore_skill_get으로, Skills 확장을 지원하는 클라이언트는 skills/list로 같은 스킬을 받는다."
      />
      <Loadable state={s}>
        {(d: any) => (
          <>
            <SectionTitle>스킬</SectionTitle>
            <Table.Root variant="surface">
              <Table.Header>
                <Table.Row>
                  <Table.ColumnHeaderCell>이름</Table.ColumnHeaderCell>
                  <Table.ColumnHeaderCell>설명</Table.ColumnHeaderCell>
                  <Table.ColumnHeaderCell>버전</Table.ColumnHeaderCell>
                  <Table.ColumnHeaderCell>파일</Table.ColumnHeaderCell>
                  <Table.ColumnHeaderCell justify="end">호출</Table.ColumnHeaderCell>
                  <Table.ColumnHeaderCell>클라이언트</Table.ColumnHeaderCell>
                  <Table.ColumnHeaderCell />
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {d.skills.map((x: any) => (
                  <Table.Row key={x.id} align="center">
                    <Table.RowHeaderCell>
                      <Flex gap="2" align="center">
                        <RLink to={`/units/${x.id}`}>
                          <Code variant="ghost">{x.name}</Code>
                        </RLink>
                        {x.has_scripts && (
                          <Tooltip content="scripts/가 있어 바뀔 때마다 보안 검토를 거친다">
                            <Badge color="amber" size="1">
                              scripts
                            </Badge>
                          </Tooltip>
                        )}
                      </Flex>
                    </Table.RowHeaderCell>
                    <Table.Cell>
                      <Text size="2">{x.summary}</Text>
                    </Table.Cell>
                    <Table.Cell>
                      <Tooltip content={x.versions.map((v: any) => `v${v.version} ${fmtDate(v.at)}`).join(' · ')}>
                        <Badge radius="full" variant="soft">
                          v{x.version}
                        </Badge>
                      </Tooltip>
                    </Table.Cell>
                    <Table.Cell>
                      <Muted size="1">{x.files.join(', ')}</Muted>
                    </Table.Cell>
                    <Table.Cell justify="end">{x.calls}</Table.Cell>
                    <Table.Cell>
                      <Clients list={x.clients} />
                    </Table.Cell>
                    <Table.Cell>
                      <Button size="1" variant="soft" onClick={() => download(x.name)}>
                        <DownloadIcon /> 폴더
                      </Button>
                    </Table.Cell>
                  </Table.Row>
                ))}
                {d.skills.length === 0 && <EmptyRow cols={7}>게시된 스킬이 없다</EmptyRow>}
              </Table.Body>
            </Table.Root>

            <SectionTitle>프롬프트</SectionTitle>
            <Table.Root variant="surface">
              <Table.Header>
                <Table.Row>
                  <Table.ColumnHeaderCell>이름</Table.ColumnHeaderCell>
                  <Table.ColumnHeaderCell>설명</Table.ColumnHeaderCell>
                  <Table.ColumnHeaderCell>인자</Table.ColumnHeaderCell>
                  <Table.ColumnHeaderCell>버전</Table.ColumnHeaderCell>
                  <Table.ColumnHeaderCell justify="end">호출</Table.ColumnHeaderCell>
                  <Table.ColumnHeaderCell>클라이언트</Table.ColumnHeaderCell>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {d.prompts.map((x: any) => (
                  <Table.Row key={x.id} align="center">
                    <Table.RowHeaderCell>
                      <RLink to={`/units/${x.id}`}>
                        <Code variant="ghost">{x.name}</Code>
                      </RLink>
                    </Table.RowHeaderCell>
                    <Table.Cell>
                      <Text size="2">{x.summary}</Text>
                    </Table.Cell>
                    <Table.Cell>
                      <Flex gap="1" wrap="wrap">
                        {x.arguments.map((a: any) => (
                          <Code key={a.name} size="1" variant="soft" color={a.required ? 'indigo' : 'gray'}>
                            {a.name}
                            {a.required ? '*' : ''}
                          </Code>
                        ))}
                      </Flex>
                    </Table.Cell>
                    <Table.Cell>
                      <Badge radius="full" variant="soft">
                        v{x.version}
                      </Badge>
                    </Table.Cell>
                    <Table.Cell justify="end">{x.calls}</Table.Cell>
                    <Table.Cell>
                      <Clients list={x.clients} />
                    </Table.Cell>
                  </Table.Row>
                ))}
                {d.prompts.length === 0 && <EmptyRow cols={6}>게시된 프롬프트가 없다</EmptyRow>}
              </Table.Body>
            </Table.Root>
          </>
        )}
      </Loadable>
    </>
  );
}
