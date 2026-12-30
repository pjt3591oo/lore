// 앱 틀: 묶음으로 나눈 왼쪽 메뉴, 위쪽 막대(지금 위치, 통합 검색), 단축키.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link as RouterLink, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { Avatar, Badge, Box, Button, Code, DataList, Dialog, DropdownMenu, Flex, Heading, IconButton, Kbd, Text, TextArea, TextField, Tooltip } from '@radix-ui/themes';
import { ActivityLogIcon, BellIcon, CheckboxIcon, ChevronDownIcon, CountdownTimerIcon, DashboardIcon, ExitIcon, FileTextIcon, GearIcon, HamburgerMenuIcon, LightningBoltIcon, MagnifyingGlassIcon, MixIcon, MoonIcon, PlusIcon, QuestionMarkCircledIcon, ReaderIcon, StackIcon, SunIcon } from '@radix-ui/react-icons';
import { api } from './api';
import { ErrorBox, Field, Loadable, useLoad } from './ui';
import { Palette, type Command } from './Palette';
import { Pick, WorkProvider, busyTyping, moveRow, useWork, type Me } from './work';
import { Explore } from './pages/Explore';
import { UnitDetail } from './pages/UnitDetail';
import { ReviewQueue, ReviewDetail } from './pages/Review';
import { Skills } from './pages/Skills';
import { Usage } from './pages/Usage';
import { Settings } from './pages/Settings';
import { IssueDetail, IssuesPage, MyIssues } from './pages/Issues';
import { CyclesPage } from './pages/Cycles';
import { InboxPage } from './pages/Inbox';
import { Dashboard } from './pages/Dashboard';

export function Logo({ size = 'md' }: { size?: 'md' | 'lg' }) {
  return (
    <Flex align="center" gap="2">
      <Box className={`logo-mark logo-${size}`} aria-hidden>L</Box>
      <Text weight="bold" size={size === 'lg' ? '6' : '4'} style={{ letterSpacing: '-0.01em' }}>Lore</Text>
    </Flex>
  );
}

interface NavItem { to: string; label: string; icon: ReactNode; badge?: number; active: boolean }
interface Props { me: Me; onLogout: () => void; appearance: 'light' | 'dark'; toggleAppearance: () => void }

export function Shell(p: Props) {
  return <WorkProvider me={p.me}><Frame {...p} /></WorkProvider>;
}

function Frame({ me, onLogout, appearance, toggleAppearance }: Props) {
  const { pathname, search } = useLocation();
  const nav = useNavigate();
  const { projects, archived, current, loaded, setCurrent, newIssue, tick } = useWork();
  const [palette, setPalette] = useState(false);
  const [help, setHelp] = useState(false);
  const [menu, setMenu] = useState(false);
  const [creating, setCreating] = useState(false);
  const [unread, setUnread] = useState(0);
  const base = current && `/projects/${current.key}`;
  const decisions = current && `/?type=decision&domain=${encodeURIComponent(current.domain)}`;
  const canWrite = me.can_propose !== false;

  useEffect(() => setMenu(false), [pathname, search]);
  useEffect(() => {
    const load = () => document.visibilityState === 'visible' && api('/inbox').then(r => setUnread(r.unread), () => {});
    load();
    const t = setInterval(load, 60_000);
    window.addEventListener('lore:inbox', load);
    return () => {
      clearInterval(t);
      window.removeEventListener('lore:inbox', load);
    };
  }, [pathname, tick]);

  const onDecisions = pathname === '/' && !!decisions && new URLSearchParams(search).get('type') === 'decision' && new URLSearchParams(search).get('domain') === current!.domain;
  const groups: { title?: string; items: NavItem[] }[] = [
    {
      items: [
        { to: '/inbox', label: '받은편지함', icon: <BellIcon />, badge: unread, active: pathname === '/inbox' },
        { to: '/my-issues', label: '내 이슈', icon: <CheckboxIcon />, active: pathname === '/my-issues' }
      ]
    },
    ...(base
      ? [{
          title: '작업 관리',
          items: [
            { to: base, label: '대시보드', icon: <DashboardIcon />, active: pathname === base },
            { to: `${base}/issues`, label: '이슈', icon: <StackIcon />, active: pathname === `${base}/issues` || pathname.startsWith('/issues/') },
            { to: `${base}/cycles`, label: '사이클', icon: <CountdownTimerIcon />, active: pathname === `${base}/cycles` },
            { to: decisions!, label: '기술 결정', icon: <MixIcon />, active: onDecisions }
          ]
        }]
      : []),
    {
      title: '지식',
      items: [
        { to: '/', label: '탐색', icon: <FileTextIcon />, active: (pathname === '/' && !onDecisions) || pathname.startsWith('/units') },
        { to: '/review', label: '검토 큐', icon: <ReaderIcon />, active: pathname.startsWith('/review') },
        { to: '/skills', label: '스킬과 프롬프트', icon: <LightningBoltIcon />, active: pathname.startsWith('/skills') }
      ]
    },
    {
      title: '운영',
      items: [
        { to: '/usage', label: '사용 로그', icon: <ActivityLogIcon />, active: pathname.startsWith('/usage') },
        { to: '/settings', label: '설정', icon: <GearIcon />, active: pathname.startsWith('/settings') }
      ]
    }
  ];
  const here = groups.flatMap(g => g.items.map(i => ({ ...i, group: g.title }))).find(i => i.active);

  // 단축키. 한글 입력 상태에서도 통하도록 글자가 아니라 자판 위치(code)로 본다.
  const go: Record<string, string | undefined> = { KeyN: '/inbox', KeyM: '/my-issues', KeyI: base && `${base}/issues`, KeyC: base && `${base}/cycles`, KeyD: base, KeyE: '/', KeyR: '/review' };
  const goRef = useRef(go);
  goRef.current = go;
  const newRef = useRef(newIssue);
  newRef.current = newIssue;
  useEffect(() => {
    let g = 0;
    const on = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.code === 'KeyK') {
        e.preventDefault();
        setPalette(o => !o);
        return;
      }
      if (busyTyping(e)) return;
      if (e.key === '?') return setHelp(true);
      if (e.shiftKey) return;
      if (Date.now() - g < 1200) {
        g = 0;
        const to = goRef.current[e.code];
        if (to) {
          e.preventDefault();
          nav(to);
        }
        return;
      }
      if (e.code === 'KeyG') g = Date.now();
      else if (e.code === 'KeyC') {
        e.preventDefault();
        newRef.current();
      } else if (e.code === 'KeyJ' || e.code === 'KeyK') moveRow(e.code === 'KeyJ' ? 1 : -1);
      else if (e.code === 'KeyA' || e.code === 'KeyR') document.querySelector<HTMLElement>(`[data-key=${e.code === 'KeyA' ? 'approve' : 'reject'}]`)?.focus();
    };
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  }, [nav]);

  const commands: Command[] = [
    ...(canWrite && projects.length ? [{ label: '새 이슈 만들기', hint: 'C', run: () => newIssue() }] : []),
    { label: '받은편지함', hint: 'G N', run: () => nav('/inbox') },
    { label: '내 이슈', hint: 'G M', run: () => nav('/my-issues') },
    ...(base ? [{ label: '대시보드', hint: 'G D', run: () => nav(base) }, { label: '이슈', hint: 'G I', run: () => nav(`${base}/issues`) }, { label: '사이클', hint: 'G C', run: () => nav(`${base}/cycles`) }] : []),
    { label: '탐색', hint: 'G E', run: () => nav('/') },
    { label: '검토 큐', hint: 'G R', run: () => nav('/review') },
    { label: '스킬과 프롬프트', run: () => nav('/skills') },
    { label: '사용 로그', run: () => nav('/usage') },
    { label: '설정', run: () => nav('/settings') },
    ...projects.filter(p => p.key !== current?.key).map(p => ({ label: `프로젝트 바꾸기: ${p.name}`, run: () => nav(`/projects/${p.key}`) })),
    { label: appearance === 'dark' ? '밝은 화면으로' : '어두운 화면으로', run: toggleAppearance },
    { label: '단축키 보기', hint: '?', run: () => setHelp(true) }
  ];

  return (
    <div className="shell">
      <aside className={`sidebar ${menu ? 'open' : ''}`}>
        <Box px="2" pb="3"><RouterLink to="/" className="plain" aria-label="Lore 처음으로"><Logo /></RouterLink></Box>
        <DropdownMenu.Root>
          <DropdownMenu.Trigger>
            <button className="project-btn">
              <Box minWidth="0">
                <Text as="div" size="1" color="gray">프로젝트</Text>
                <Text as="div" size="2" weight="medium" truncate>{current?.name ?? (loaded ? '프로젝트 없음' : '…')}</Text>
              </Box>
              <ChevronDownIcon />
            </button>
          </DropdownMenu.Trigger>
          <DropdownMenu.Content style={{ minWidth: 220 }}>
            {projects.map(p => (
              <DropdownMenu.Item key={p.key} shortcut={p.key} onSelect={() => { setCurrent(p.key); nav(`/projects/${p.key}`); }}>{p.name}</DropdownMenu.Item>
            ))}
            {archived.length > 0 && (
              <DropdownMenu.Sub>
                <DropdownMenu.SubTrigger>보관한 프로젝트</DropdownMenu.SubTrigger>
                <DropdownMenu.SubContent>{archived.map(p => <DropdownMenu.Item key={p.key} shortcut={p.key} onSelect={() => nav(`/projects/${p.key}`)}>{p.name}</DropdownMenu.Item>)}</DropdownMenu.SubContent>
              </DropdownMenu.Sub>
            )}
            {projects.length > 0 && canWrite && <DropdownMenu.Separator />}
            {canWrite ? <DropdownMenu.Item onSelect={() => setCreating(true)}><PlusIcon /> 프로젝트 만들기</DropdownMenu.Item> : !projects.length && <DropdownMenu.Item disabled>볼 수 있는 프로젝트가 없다</DropdownMenu.Item>}
          </DropdownMenu.Content>
        </DropdownMenu.Root>
        <nav aria-label="주 메뉴">
          {groups.map((g, n) => (
            <Box key={n} mt="4">
              {g.title && <Text as="div" size="1" color="gray" weight="medium" mb="1" ml="2">{g.title}</Text>}
              {g.items.map(i => (
                <RouterLink key={i.label} to={i.to} className={`side-item ${i.active ? 'on' : ''}`} aria-current={i.active ? 'page' : undefined}>
                  {i.icon}<span>{i.label}</span>
                  {!!i.badge && <Badge ml="auto" size="1" radius="full" variant="solid">{i.badge > 99 ? '99+' : i.badge}</Badge>}
                </RouterLink>
              ))}
            </Box>
          ))}
        </nav>
      </aside>
      {menu && <div className="scrim" onClick={() => setMenu(false)} />}
      <div className="shell-main">
        <header className="topbar">
          <Flex align="center" gap="3" height="56px" px="5">
            <IconButton className="menu-btn" variant="ghost" color="gray" aria-label="메뉴" aria-expanded={menu} onClick={() => setMenu(o => !o)}><HamburgerMenuIcon /></IconButton>
            <Text size="2" truncate>
              {here?.group && <Text color="gray">{here.group === '작업 관리' ? current?.name : here.group} / </Text>}
              <Text weight="medium">{here?.label}</Text>
            </Text>
            <Flex align="center" gap="3" ml="auto">
              <Button variant="surface" color="gray" onClick={() => setPalette(true)} aria-label="통합 검색">
                <MagnifyingGlassIcon /> <span className="wide">통합 검색 <Kbd size="1" ml="2">{/Mac/.test(navigator.platform) ? '⌘' : 'Ctrl'} K</Kbd></span>
              </Button>
              {canWrite && projects.length > 0 && <Button onClick={() => newIssue()} aria-label="새 이슈"><PlusIcon /> <span className="wide">새 이슈</span></Button>}
              <Tooltip content="단축키"><IconButton className="wide" variant="ghost" color="gray" aria-label="단축키" onClick={() => setHelp(true)}><QuestionMarkCircledIcon /></IconButton></Tooltip>
              <Tooltip content={appearance === 'dark' ? '밝은 화면' : '어두운 화면'}>
                <IconButton variant="ghost" color="gray" onClick={toggleAppearance} aria-label="화면 밝기 전환">{appearance === 'dark' ? <SunIcon /> : <MoonIcon />}</IconButton>
              </Tooltip>
              <DropdownMenu.Root>
                <DropdownMenu.Trigger>
                  <button className="avatar-btn" aria-label="내 계정"><Avatar size="2" radius="full" fallback={me.user.slice(0, 1).toUpperCase()} color="indigo" variant="soft" /></button>
                </DropdownMenu.Trigger>
                <DropdownMenu.Content align="end" style={{ minWidth: 220 }}>
                  <Box px="2" py="1">
                    <Flex align="center" gap="2"><Text weight="medium">{me.user}</Text>{me.admin && <Badge size="1" color="indigo">관리자</Badge>}</Flex>
                    <Text as="div" size="1" color="gray" mt="1">{me.groups.join(', ') || '그룹 없음'}</Text>
                    <Text as="div" size="1" color="gray">{me.auth === 'oauth' ? 'OAuth' : '액세스 토큰'} · {me.scopes.join(', ')}</Text>
                  </Box>
                  <DropdownMenu.Separator />
                  <DropdownMenu.Item color="red" onSelect={onLogout}><ExitIcon /> 로그아웃</DropdownMenu.Item>
                </DropdownMenu.Content>
              </DropdownMenu.Root>
            </Flex>
          </Flex>
        </header>
        <main className="page">
          <Routes>
            <Route path="/" element={<Explore />} />
            <Route path="/units/:id" element={<UnitDetail />} />
            <Route path="/review" element={<ReviewQueue canPropose={canWrite} />} />
            <Route path="/review/:id" element={<ReviewDetail />} />
            <Route path="/skills" element={<Skills />} />
            <Route path="/usage" element={<Usage />} />
            <Route path="/settings" element={<Settings me={me} />} />
            <Route path="/inbox" element={<InboxPage />} />
            <Route path="/my-issues" element={<MyIssues />} />
            <Route path="/projects/:project" element={<Dashboard />} />
            <Route path="/projects/:project/issues" element={<IssuesPage />} />
            <Route path="/projects/:project/cycles" element={<CyclesPage />} />
            <Route path="/projects" element={<Navigate to={base ?? '/'} replace />} />
            <Route path="/issues/:key" element={<IssueDetail key={pathname} />} />
            <Route path="*" element={<Heading size="5">찾는 화면이 없다</Heading>} />
          </Routes>
        </main>
      </div>
      <Palette open={palette} setOpen={setPalette} commands={commands} />
      <Dialog.Root open={creating} onOpenChange={setCreating}>
        <Dialog.Content maxWidth="480px">
          <Dialog.Title>프로젝트 만들기</Dialog.Title>
          <Dialog.Description size="2" color="gray" mb="4">프로젝트는 도메인 하나에 묶인다. 그 도메인을 읽을 수 있는 사람이 이슈를 보고 고친다.</Dialog.Description>
          <NewProject onDone={() => setCreating(false)} />
        </Dialog.Content>
      </Dialog.Root>
      <Dialog.Root open={help} onOpenChange={setHelp}>
        <Dialog.Content maxWidth="420px" aria-describedby={undefined}>
          <Dialog.Title>단축키</Dialog.Title>
          <DataList.Root size="2">
            {[['Ctrl/⌘ K', '통합 검색'], ['C', '새 이슈'], ['J / K', '다음 줄 / 이전 줄'], ['Enter', '고른 줄 열기'], ['E', '받은편지함에서 고른 소식 보관'], ['A / R', '검토 화면에서 승인 / 반려 단추로 가기(Enter로 확정)'], ['G 다음 N', '받은편지함'], ['G 다음 M', '내 이슈'], ['G 다음 D', '대시보드'], ['G 다음 I', '이슈'], ['G 다음 C', '사이클'], ['G 다음 E', '탐색'], ['G 다음 R', '검토 큐']].map(([k, v]) => (
              <DataList.Item key={k}><DataList.Label><Code>{k}</Code></DataList.Label><DataList.Value>{v}</DataList.Value></DataList.Item>
            ))}
          </DataList.Root>
        </Dialog.Content>
      </Dialog.Root>
    </div>
  );
}

function NewProject({ onDone }: { onDone: () => void }) {
  const { me, reloadProjects } = useWork();
  const nav = useNavigate();
  const domains = useLoad<any[]>(() => api('/domains'), []);
  const [f, setF] = useState({ key: '', name: '', domain: '', description: '' });
  const [err, setErr] = useState<Error | null>(null);
  // 서버(ownsDomain)와 같은 규칙: 상위 도메인의 소유자도 된다
  const mine = (domains.data ?? []).filter(d => me.admin || domains.data!.some(o => (o.path === d.path || d.path.startsWith(o.path + '/')) && (o.owner === me.user || me.groups.includes(o.owner))));
  return (
    <Loadable state={domains}>
      {() =>
        mine.length === 0 ? <Text size="2">소유한 도메인이 없다. 도메인 소유자나 관리자에게 프로젝트를 만들어 달라고 한다.</Text> : (
          <form
            onSubmit={async e => {
              e.preventDefault();
              try {
                const r = await api('/projects', { method: 'POST', body: f });
                reloadProjects();
                onDone();
                nav(`/projects/${r.key}`);
              } catch (x) {
                setErr(x as Error);
              }
            }}
          >
            <Flex direction="column" gap="3">
              <Field label="이름"><TextField.Root autoFocus required maxLength={100} value={f.name} onChange={e => setF({ ...f, name: e.target.value })} /></Field>
              <Field label="키" hint="이슈 번호 앞에 붙는다(LORE-12). 나중에 바꿀 수 없다."><TextField.Root required pattern="[A-Z][A-Z0-9]{1,9}" title="영문 대문자로 시작하는 2~10자" value={f.key} onChange={e => setF({ ...f, key: e.target.value.toUpperCase() })} /></Field>
              <Field label="도메인"><Pick value={f.domain || null} none="고르기" options={mine.map(d => [d.path, d.path])} onChange={v => setF({ ...f, domain: v ?? '' })} /></Field>
              <Field label="설명"><TextArea value={f.description} onChange={e => setF({ ...f, description: e.target.value })} /></Field>
              {err && <ErrorBox error={err} />}
              <Flex justify="end"><Button type="submit" disabled={!f.domain}>만들기</Button></Flex>
            </Flex>
          </form>
        )
      }
    </Loadable>
  );
}
