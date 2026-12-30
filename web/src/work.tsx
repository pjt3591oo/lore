// 작업 관리 화면이 함께 쓰는 것: 고른 프로젝트, 이슈 상태·우선순위 표시, 새 이슈 창, 단축키.
import { createContext, useContext, useEffect, useId, useState, type ReactNode } from 'react';
import { Link as RouterLink, useLocation, useNavigate } from 'react-router-dom';
import { Avatar, Badge, Button, Dialog, DropdownMenu, Flex, Grid, IconButton, Select, Text, TextArea, TextField, Tooltip } from '@radix-ui/themes';
import { CheckCircledIcon, CircleBackslashIcon, CircleIcon, CrossCircledIcon, DotsHorizontalIcon, DoubleArrowUpIcon, ChevronUpIcon, ChevronDownIcon, MinusIcon, TimerIcon } from '@radix-ui/react-icons';
import { api } from './api';
import { ErrorBox, Field, useLoad } from './ui';

export interface Me { user: string; groups: string[]; scopes: string[]; can_propose?: boolean; auth: string; admin: boolean }
export interface Project { key: string; name: string; description: string; domain: string; open_issues: number; can_manage: boolean; archived_at: string | null }

export const STATUS_ORDER = ['in_progress', 'todo', 'backlog', 'done', 'canceled'];
export const ISSUE_STATUS: Record<string, { label: string; color: any; icon: ReactNode }> = {
  backlog: { label: '백로그', color: 'gray', icon: <CircleBackslashIcon /> },
  todo: { label: '할 일', color: 'gray', icon: <CircleIcon /> },
  in_progress: { label: '진행 중', color: 'amber', icon: <TimerIcon /> },
  done: { label: '완료', color: 'green', icon: <CheckCircledIcon /> },
  canceled: { label: '취소', color: 'gray', icon: <CrossCircledIcon /> }
};
export const PRIORITY: { label: string; color: any; icon: ReactNode }[] = [
  { label: '없음', color: 'gray', icon: <DotsHorizontalIcon /> },
  { label: '긴급', color: 'red', icon: <DoubleArrowUpIcon /> },
  { label: '높음', color: 'orange', icon: <ChevronUpIcon /> },
  { label: '보통', color: 'blue', icon: <MinusIcon /> },
  { label: '낮음', color: 'gray', icon: <ChevronDownIcon /> }
];
export const today = () => new Date().toLocaleDateString('en-CA');

interface Ctx {
  me: Me;
  /** 보관하지 않은 프로젝트 */
  projects: Project[];
  archived: Project[];
  loaded: boolean;
  current?: Project;
  setCurrent: (key: string) => void;
  reloadProjects: () => void;
  newIssue: (prefill?: Record<string, any>) => void;
  /** 이슈가 바뀔 때마다 오르는 수. 목록이 다시 불러올 때를 안다. */
  tick: number;
  changed: () => void;
}
const WorkContext = createContext<Ctx>(null as unknown as Ctx);
export const useWork = () => useContext(WorkContext);

export function WorkProvider({ me, children }: { me: Me; children: ReactNode }) {
  const list = useLoad<Project[]>(() => api('/projects'), []);
  const [picked, setPicked] = useState(localStorage.getItem('lore.project') ?? '');
  const [draft, setDraft] = useState<Record<string, any> | null>(null);
  const [tick, setTick] = useState(0);
  const { pathname } = useLocation();
  const every = list.data ?? [];
  const projects = every.filter(p => !p.archived_at);
  // 주소에 프로젝트가 있으면 그 프로젝트가 고른 프로젝트다
  const inPath = /^\/(?:projects\/([A-Z0-9]+)|issues\/([A-Z0-9]+)-\d+)/.exec(pathname);
  const key = inPath?.[1] ?? inPath?.[2] ?? picked;
  const current = every.find(p => p.key === key && (!p.archived_at || !!inPath)) ?? projects[0];
  useEffect(() => {
    if (current && !current.archived_at) localStorage.setItem('lore.project', current.key);
  }, [current?.key]);
  const value: Ctx = {
    me, projects, archived: every.filter(p => p.archived_at), current, tick,
    loaded: !!list.data || !!list.error,
    setCurrent: setPicked,
    reloadProjects: list.reload,
    newIssue: (prefill = {}) => me.can_propose !== false && projects.length > 0 && setDraft(prefill),
    changed: () => setTick(n => n + 1)
  };
  return (
    <WorkContext.Provider value={value}>
      {children}
      <Dialog.Root open={!!draft} onOpenChange={o => !o && setDraft(null)}>
        <Dialog.Content maxWidth="640px">
          <Dialog.Title>새 이슈</Dialog.Title>
          <Dialog.Description size="1" color="gray" mb="3">
            {draft?.parent ? `${draft.parent}의 하위 이슈를 만든다.` : '제목만 있어도 만들 수 있다.'}
          </Dialog.Description>
          {draft && <NewIssue prefill={draft} onDone={() => setDraft(null)} />}
        </Dialog.Content>
      </Dialog.Root>
    </WorkContext.Provider>
  );
}

function NewIssue({ prefill, onDone }: { prefill: Record<string, any>; onDone: () => void }) {
  const { projects, current, changed, reloadProjects } = useWork();
  const nav = useNavigate();
  const [project, setProject] = useState<string>([prefill.project, current?.key].find(k => projects.some(p => p.key === k)) ?? projects[0]!.key);
  const [f, setF] = useState<Record<string, any>>({ title: '', description: '', status: 'todo', priority: 0, assignee: null, cycle_id: null, due_on: null, labels: [], ...prefill, project: undefined });
  const [err, setErr] = useState<Error | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (p: Record<string, any>) => setF(x => ({ ...x, ...p }));
  const save = async () => {
    if (!f.title.trim() || busy) return;
    setBusy(true);
    setErr(null);
    try {
      const r = await api('/issues', { method: 'POST', body: { ...f, project } });
      changed();
      reloadProjects();
      onDone();
      if (!prefill.parent) nav(`/issues/${r.key}`);
    } catch (e) {
      setErr(e as Error);
      setBusy(false);
    }
  };
  return (
    <form
      onSubmit={e => {
        e.preventDefault();
        save();
      }}
      onKeyDown={e => (e.ctrlKey || e.metaKey) && e.key === 'Enter' && (e.preventDefault(), save())}
    >
      <Flex direction="column" gap="3">
        <TextField.Root size="3" autoFocus placeholder="무엇을 해야 하나" aria-label="제목" maxLength={200} value={f.title} onChange={e => set({ title: e.target.value })} />
        <TextArea rows={6} placeholder="설명(선택, 마크다운)" aria-label="설명" value={f.description} onChange={e => set({ description: e.target.value })} />
        <Grid columns={{ initial: '2', sm: '3' }} gap="3">
          <Field label="프로젝트">
            <Pick value={project} disabled={!!prefill.parent} options={projects.map(p => [p.key, `${p.key} · ${p.name}`])} onChange={v => { setProject(v!); set({ assignee: null, cycle_id: null }); }} />
          </Field>
          <Field label="상태"><StatusPick value={f.status} onChange={status => set({ status })} /></Field>
          <Field label="우선순위"><PriorityPick value={f.priority} onChange={priority => set({ priority })} /></Field>
          <Field label="담당자"><AssigneePick project={project} value={f.assignee} onChange={assignee => set({ assignee })} /></Field>
          <Field label="사이클"><CyclePick project={project} value={f.cycle_id} onChange={cycle_id => set({ cycle_id })} /></Field>
          <Field label="마감일"><TextField.Root type="date" value={f.due_on ?? ''} onChange={e => set({ due_on: e.target.value || null })} /></Field>
        </Grid>
        {err && <ErrorBox error={err} />}
        <Flex justify="end" gap="2" align="center">
          <Text size="1" color="gray">Ctrl+Enter로 만들기</Text>
          <Button type="submit" loading={busy} disabled={!f.title.trim()}>이슈 만들기</Button>
        </Flex>
      </Flex>
    </form>
  );
}

// ── 고르기 ──
const NONE = '-';
export function Pick({ value, options, onChange, none, disabled }: { value: string | null; options: [string, ReactNode][]; onChange: (v: string | null) => void; none?: string; disabled?: boolean }) {
  return (
    <Select.Root value={value ?? NONE} disabled={disabled} onValueChange={v => onChange(v === NONE ? null : v)}>
      <Select.Trigger style={{ width: '100%' }} />
      <Select.Content position="popper">
        {none && <Select.Item value={NONE}>{none}</Select.Item>}
        {options.map(([k, l]) => <Select.Item key={k} value={k}>{l}</Select.Item>)}
      </Select.Content>
    </Select.Root>
  );
}
type PickProps<T> = { value: T; onChange: (v: T) => void; disabled?: boolean };
export const StatusPick = ({ value, onChange, disabled }: PickProps<string>) => (
  <Pick value={value} disabled={disabled} onChange={v => onChange(v!)} options={['backlog', 'todo', 'in_progress', 'done', 'canceled'].map(s => [s, <Mark key={s} {...ISSUE_STATUS[s]!} />])} />
);
export const PriorityPick = ({ value, onChange, disabled }: PickProps<number>) => (
  <Pick value={String(value)} disabled={disabled} onChange={v => onChange(Number(v))} options={[1, 2, 3, 4, 0].map(n => [String(n), <Mark key={n} {...PRIORITY[n]!} />])} />
);
function Mark({ icon, label, color }: { icon: ReactNode; label: string; color: any }) {
  return <Flex as="span" align="center" gap="2"><Text color={color} style={{ display: 'inline-flex' }}>{icon}</Text>{label}</Flex>;
}
export function AssigneePick({ project, value, onChange, disabled }: PickProps<string | null> & { project: string }) {
  const { me } = useWork();
  const m = useLoad<string[]>(() => api(`/projects/${project}/members`), [project]);
  // 권한이 바뀌어 후보에 없는 지금 담당자도 보이게 한다
  const names = [...new Set([...(value ? [value] : []), ...(m.data ?? [])])].sort((a, b) => Number(b === me.user) - Number(a === me.user));
  return <Pick value={value} none="없음" disabled={disabled} onChange={onChange} options={names.map(n => [n, n === me.user ? `${n} (나)` : n])} />;
}
export function CyclePick({ project, value, onChange, disabled }: PickProps<string | null> & { project: string }) {
  const c = useLoad<any[]>(() => api(`/projects/${project}/cycles`), [project]);
  const rows = (c.data ?? []).filter(x => x.phase !== 'past' || x.id === value);
  return <Pick value={value} none="없음" disabled={disabled} onChange={onChange} options={rows.map(x => [x.id, x.phase === 'current' ? `${x.name} (지금)` : x.name])} />;
}

// ── 이슈 표시 ──
export function StatusMenu({ issue, onChange }: { issue: any; onChange: (status: string) => void }) {
  const { me } = useWork();
  const s = ISSUE_STATUS[issue.status]!;
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger disabled={me.can_propose === false}>
        <IconButton size="1" variant="ghost" color={s.color} aria-label={`${issue.key} 상태: ${s.label}`} title={s.label}>{s.icon}</IconButton>
      </DropdownMenu.Trigger>
      <DropdownMenu.Content>
        {['backlog', 'todo', 'in_progress', 'done', 'canceled'].map(k => <DropdownMenu.Item key={k} onSelect={() => onChange(k)}>{ISSUE_STATUS[k]!.icon} {ISSUE_STATUS[k]!.label}</DropdownMenu.Item>)}
      </DropdownMenu.Content>
    </DropdownMenu.Root>
  );
}

export function PriorityIcon({ value }: { value: number }) {
  const p = PRIORITY[value]!;
  return <Text color={p.color} title={`우선순위 ${p.label}`} aria-label={`우선순위 ${p.label}`} role="img" style={{ display: 'inline-flex' }}>{p.icon}</Text>;
}

export function DueBadge({ issue }: { issue: any }) {
  if (!issue.due_on) return null;
  const open = !['done', 'canceled'].includes(issue.status);
  const late = open && issue.due_on < today();
  return <Badge color={late ? 'red' : open && issue.due_on === today() ? 'amber' : 'gray'} variant="soft">{late ? '지남 ' : ''}{issue.due_on.slice(5).replace('-', '/')}</Badge>;
}

export function BlockedBadge({ issue }: { issue: any }) {
  return issue.blocked && !['done', 'canceled'].includes(issue.status) ? <Badge color="red" variant="outline">막힘</Badge> : null;
}

/** 이슈 키 칸. 끝나지 않은 이슈를 골라 넣거나 키를 적는다. */
export function IssueKeyInput({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const { projects, current } = useWork();
  const id = useId();
  const list = useLoad<{ issues: any[] }>(() => (projects.length ? api(`/issues?status=in_progress,todo,backlog&limit=100${current ? `&project=${current.key}` : ''}`) : Promise.resolve({ issues: [] })), [current?.key, projects.length]);
  return (
    <>
      <TextField.Root value={value} list={id} placeholder="LORE-12" onChange={e => onChange(e.target.value)} />
      <datalist id={id}>{list.data?.issues.map(i => <option key={i.key} value={i.key}>{i.title}</option>)}</datalist>
    </>
  );
}

export function Person({ name }: { name: string | null }) {
  return (
    <Tooltip content={name ?? '담당자 없음'}>
      <Avatar size="1" radius="full" color={name ? 'indigo' : 'gray'} fallback={name ? name.slice(0, 1).toUpperCase() : '–'} aria-label={name ? `담당자 ${name}` : '담당자 없음'} />
    </Tooltip>
  );
}

export function IssueRow({ issue, onStatus }: { issue: any; onStatus: (status: string) => void }) {
  return (
    <div className="row">
      <PriorityIcon value={issue.priority} />
      <Text size="1" color="gray" className="row-key">{issue.key}</Text>
      <StatusMenu issue={issue} onChange={onStatus} />
      <RouterLink data-row to={`/issues/${issue.key}`} className="row-title plain">{issue.title}</RouterLink>
      <Flex gap="1" align="center" className="row-meta">
        <BlockedBadge issue={issue} />
        {issue.labels.map((l: string) => <Badge key={l} color="gray" variant="surface" radius="full">{l}</Badge>)}
        {issue.cycle_name && <Badge color="indigo" variant="soft">{issue.cycle_name}</Badge>}
        <DueBadge issue={issue} />
      </Flex>
      <Person name={issue.assignee} />
    </div>
  );
}

/** 이슈를 고치고 목록들이 다시 불러오게 한다 */
export function useIssuePatch() {
  const { changed, reloadProjects } = useWork();
  return async (key: string, body: Record<string, unknown>) => {
    await api(`/issues/${key}`, { method: 'PATCH', body });
    changed();
    if ('status' in body) reloadProjects();
  };
}

// ── 단축키 ──
/** 글을 쓰는 중이거나 창·메뉴가 열려 있으면 한 글자 단축키를 받지 않는다 */
export function busyTyping(e: KeyboardEvent): boolean {
  const t = e.target as HTMLElement;
  return e.isComposing || e.ctrlKey || e.metaKey || e.altKey || !!t.closest?.('input, textarea, select, [contenteditable=true]') || !!document.querySelector('[role=dialog], [role=menu], [role=listbox]');
}

/** j/k: 화면의 줄([data-row]) 사이를 옮긴다 */
export function moveRow(delta: number) {
  const rows = [...document.querySelectorAll<HTMLElement>('[data-row]')].filter(r => r.offsetParent);
  if (!rows.length) return;
  const at = rows.findIndex(r => r === document.activeElement);
  const next = rows[at < 0 ? 0 : Math.max(0, Math.min(rows.length - 1, at + delta))]!;
  next.focus();
  next.scrollIntoView({ block: 'nearest' });
}
