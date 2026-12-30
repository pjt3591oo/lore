// 프로젝트 대시보드: 지금 사이클, 상태별 이슈 수, 내 이슈, 마감 지난 이슈.
import { useState } from 'react';
import { useParams } from 'react-router-dom';
import { Box, Card, Flex, Grid, Heading, Text } from '@radix-ui/themes';
import { api } from '../api';
import { ErrorBox, Loadable, Muted, PageHeader, RLink, SectionTitle, useLoad } from '../ui';
import { ISSUE_STATUS, IssueRow, today, useIssuePatch, useWork } from '../work';
import { CycleProgress } from './Cycles';
import { useRefresh } from './Issues';

export function Dashboard() {
  const { project } = useParams();
  const { projects, tick, me } = useWork();
  const p = projects.find(x => x.key === project);
  const patch = useIssuePatch();
  const [err, setErr] = useState<Error | null>(null);
  const d = useLoad(async () => {
    const q = (s: string) => api(`/issues?project=${project}&${s}`);
    const [cycles, open, mine, ...counts] = await Promise.all([api(`/projects/${project}/cycles`), q('status=backlog,todo,in_progress'), q('assignee=me&status=todo,in_progress&limit=8'), ...Object.keys(ISSUE_STATUS).map(s => q(`status=${s}&limit=1`))]);
    return { cycle: cycles.find((c: any) => c.phase === 'current'), late: open.issues.filter((i: any) => i.due_on && i.due_on < today()), mine, counts: Object.keys(ISSUE_STATUS).map((s, n) => [s, counts[n].total] as const) };
  }, [project]);
  useRefresh(tick, d.reload);
  const rows = (list: any[]) => <div className="rows">{list.map(i => <IssueRow key={i.id} issue={i} onStatus={status => patch(i.key, { status }).catch(setErr)} />)}</div>;
  return (
    <>
      <PageHeader title={p?.name ?? project} description={p?.description || (p && <>이슈 키 {p.key} · 도메인 <RLink to={`/?domain=${encodeURIComponent(p.domain)}`}>{p.domain}</RLink></>)} />
      {err && <ErrorBox error={err} />}
      <Loadable state={d}>
        {x => (
          <>
            <Grid columns={{ initial: '2', sm: '5' }} gap="3">
              {x.counts.map(([s, n]) => (
                <Card key={s}><Flex align="center" gap="2"><Text color={ISSUE_STATUS[s]!.color} style={{ display: 'inline-flex' }}>{ISSUE_STATUS[s]!.icon}</Text><Muted>{ISSUE_STATUS[s]!.label}</Muted></Flex><Heading as="h2" size="6" mt="1" className="stat-num">{n}</Heading></Card>
              ))}
            </Grid>
            <SectionTitle>지금 사이클</SectionTitle>
            {x.cycle ? <Card size="2"><Flex justify="between" mb="2"><RLink to={`/projects/${project}/issues?cycle=${x.cycle.id}`}>{x.cycle.name}</RLink><Muted>{x.cycle.starts_on} ~ {x.cycle.ends_on}</Muted></Flex><CycleProgress c={x.cycle} /></Card> : <Muted>지금 진행하는 사이클이 없다. <RLink to={`/projects/${project}/cycles`}>사이클 보기</RLink></Muted>}
            {x.late.length > 0 && <><SectionTitle>마감이 지난 이슈</SectionTitle>{rows(x.late)}</>}
            <SectionTitle>내가 맡은 이슈</SectionTitle>
            {x.mine.issues.length ? rows(x.mine.issues) : <Muted>할 일이나 진행 중인 이슈가 없다.</Muted>}
            {x.mine.total > x.mine.issues.length && <Box mt="2"><RLink to={`/projects/${project}/issues?assignee=${me ? 'me' : ''}`}>{x.mine.total}개 모두 보기</RLink></Box>}
          </>
        )}
      </Loadable>
    </>
  );
}
