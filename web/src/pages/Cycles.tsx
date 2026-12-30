// 사이클: 기간을 정해 이슈를 묶고 진행률을 본다.
import { useState } from 'react';
import { useParams } from 'react-router-dom';
import { Badge, Button, Card, Dialog, Flex, Heading, Progress, Text, TextField } from '@radix-ui/themes';
import { PlusIcon } from '@radix-ui/react-icons';
import { api } from '../api';
import { ErrorBox, Field, Loadable, PageHeader, RLink, useLoad } from '../ui';
import { Pick, today, useWork } from '../work';
import { Empty } from './Issues';

const PHASE: Record<string, { label: string; color: any }> = { current: { label: '지금', color: 'indigo' }, upcoming: { label: '예정', color: 'gray' }, past: { label: '끝남', color: 'gray' } };
const addDays = (d: string, n: number) => new Date(Date.parse(d + 'T00:00:00Z') + n * 86_400_000).toISOString().slice(0, 10);
const daysLeft = (c: any) => Math.round((Date.parse(c.ends_on) - Date.parse(today())) / 86_400_000);

export function CycleProgress({ c }: { c: any }) {
  const pct = c.total ? Math.round((c.done / c.total) * 100) : 0;
  return (
    <>
      <Flex justify="between" mb="1"><Text size="2" color="gray">{c.total ? `${c.total}개 중 ${c.done}개 완료, ${c.in_progress}개 진행 중` : '이슈 없음'}{c.estimate_total > 0 && ` · ${c.estimate_done}/${c.estimate_total}점`}</Text><Text size="2" weight="medium">{pct}%</Text></Flex>
      <Progress value={pct} aria-label={`${c.name} 진행률`} />
    </>
  );
}

export function CyclesPage() {
  const { project } = useParams();
  const { projects, changed } = useWork();
  const manage = projects.find(p => p.key === project)?.can_manage;
  const list = useLoad<any[]>(() => api(`/projects/${project}/cycles`), [project]);
  const [edit, setEdit] = useState<any | null>(null);
  const [roll, setRoll] = useState<{ from: any; to: string | null } | null>(null);
  const [err, setErr] = useState<Error | null>(null);
  const done = () => { setEdit(null); setRoll(null); setErr(null); list.reload(); changed(); };
  const run = (p: Promise<unknown>) => p.then(done, setErr);
  const open = () => {
    const last = list.data?.[0];
    const starts_on = last && last.ends_on >= today() ? addDays(last.ends_on, 1) : today();
    setErr(null);
    setEdit({ name: `${(list.data?.length ?? 0) + 1}차`, starts_on, ends_on: addDays(starts_on, 13) });
  };
  return (
    <>
      <PageHeader title="사이클" description="기간을 정해 이슈를 묶는다. 한 프로젝트의 사이클은 겹치지 않는다." actions={manage && <Button onClick={open}><PlusIcon /> 새 사이클</Button>} />
      <Loadable state={list}>
        {rows => (
          <Flex direction="column" gap="3">
            {rows.length === 0 && <Empty>아직 사이클이 없다.{!manage && ' 프로젝트가 묶인 도메인의 소유자가 만든다.'}</Empty>}
            {rows.map(c => (
              <Card key={c.id} size="2">
                <Flex justify="between" align="center" mb="2" gap="3" wrap="wrap">
                  <Flex gap="2" align="center" wrap="wrap">
                    <Heading as="h2" size="3"><RLink to={`/projects/${project}/issues?cycle=${c.id}`}>{c.name}</RLink></Heading>
                    <Badge color={PHASE[c.phase]!.color}>{PHASE[c.phase]!.label}</Badge>
                    <Text size="2" color="gray">{c.starts_on} ~ {c.ends_on}{c.phase === 'current' && (daysLeft(c) ? ` · ${daysLeft(c)}일 남음` : ' · 오늘 끝남')}</Text>
                  </Flex>
                  {manage && (
                    <Flex gap="2">
                      {c.phase !== 'upcoming' && c.total > c.done && <Button size="1" variant="soft" onClick={() => { setErr(null); setRoll({ from: c, to: [...rows].reverse().find(x => x.starts_on > c.starts_on)?.id ?? null }); }}>남은 이슈 옮기기</Button>}
                      <Button size="1" variant="soft" color="gray" onClick={() => { setErr(null); setEdit(c); }}>고치기</Button>
                    </Flex>
                  )}
                </Flex>
                <CycleProgress c={c} />
              </Card>
            ))}
          </Flex>
        )}
      </Loadable>
      <Dialog.Root open={!!edit} onOpenChange={o => !o && setEdit(null)}>
        <Dialog.Content maxWidth="420px" aria-describedby={undefined}>
          <Dialog.Title>{edit?.id ? '사이클 고치기' : '새 사이클'}</Dialog.Title>
          {edit && (
            <form onSubmit={e => { e.preventDefault(); const body = { name: edit.name, starts_on: edit.starts_on, ends_on: edit.ends_on }; run(edit.id ? api(`/cycles/${edit.id}`, { method: 'PATCH', body }) : api(`/projects/${project}/cycles`, { method: 'POST', body })); }}>
              <Flex direction="column" gap="3">
                <Field label="이름"><TextField.Root required maxLength={100} value={edit.name} onChange={e => setEdit({ ...edit, name: e.target.value })} /></Field>
                <Field label="시작"><TextField.Root required type="date" value={edit.starts_on} onChange={e => setEdit({ ...edit, starts_on: e.target.value })} /></Field>
                <Field label="끝"><TextField.Root required type="date" min={edit.starts_on} value={edit.ends_on} onChange={e => setEdit({ ...edit, ends_on: e.target.value })} /></Field>
                {err && <ErrorBox error={err} />}
                <Flex justify="end"><Button type="submit">저장</Button></Flex>
              </Flex>
            </form>
          )}
        </Dialog.Content>
      </Dialog.Root>
      <Dialog.Root open={!!roll} onOpenChange={o => !o && setRoll(null)}>
        <Dialog.Content maxWidth="420px">
          <Dialog.Title>남은 이슈 옮기기</Dialog.Title>
          <Dialog.Description size="2" mb="3">{roll?.from.name}에서 끝내지 못한 이슈 {roll && roll.from.total - roll.from.done}개를 옮긴다.</Dialog.Description>
          {roll && (
            <Flex direction="column" gap="3">
              <Field label="옮길 곳"><Pick value={roll.to} none="사이클 없음" onChange={to => setRoll({ ...roll, to })} options={(list.data ?? []).filter(x => x.id !== roll.from.id && x.phase !== 'past').map(x => [x.id, x.name])} /></Field>
              {err && <ErrorBox error={err} />}
              <Flex justify="end"><Button onClick={() => run(api(`/cycles/${roll.from.id}/rollover`, { method: 'POST', body: { to: roll.to } }))}>옮기기</Button></Flex>
            </Flex>
          )}
        </Dialog.Content>
      </Dialog.Root>
    </>
  );
}
