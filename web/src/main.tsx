import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Link as RouterLink, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { Avatar, Badge, Box, Button, Card, Container, DropdownMenu, Flex, Heading, IconButton, Separator, TabNav, Text, TextField, Theme, Tooltip } from '@radix-ui/themes';
import { ExitIcon, LockClosedIcon, MoonIcon, SunIcon } from '@radix-ui/react-icons';
import { ApiError, api, finishOAuth, getToken, logout, setToken, startOAuth } from './api';
import { ErrorBox, Field } from './ui';
import { Explore } from './pages/Explore';
import { UnitDetail } from './pages/UnitDetail';
import { ReviewQueue, ReviewDetail } from './pages/Review';
import { Skills } from './pages/Skills';
import { Usage } from './pages/Usage';
import { Settings } from './pages/Settings';
import 'pretendard/dist/web/variable/pretendardvariable-dynamic-subset.css';
import '@radix-ui/themes/styles.css';
import './style.css';

interface Me {
  user: string;
  groups: string[];
  scopes: string[];
  can_propose?: boolean;
  auth: string;
  admin: boolean;
}

type Appearance = 'light' | 'dark';
const APPEARANCE_KEY = 'lore.appearance';

function initialAppearance(): Appearance {
  const saved = localStorage.getItem(APPEARANCE_KEY);
  if (saved === 'light' || saved === 'dark') return saved;
  return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function Logo({ size = 'md' }: { size?: 'md' | 'lg' }) {
  return (
    <Flex align="center" gap="2">
      <Box className={`logo-mark logo-${size}`} aria-hidden>
        L
      </Box>
      <Text weight="bold" size={size === 'lg' ? '6' : '4'} style={{ letterSpacing: '-0.01em' }}>
        Lore
      </Text>
    </Flex>
  );
}

function Login({ onLogin }: { onLogin: () => void }) {
  const [cfg, setCfg] = useState<{ oauth: { issuer: string; client_id: string } | null } | null>(null);
  const [pat, setPat] = useState('');
  const [showPat, setShowPat] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<Error | null>(null);
  useEffect(() => {
    api('/config').then(setCfg, setErr);
  }, []);
  const oauth = cfg?.oauth ?? null;
  // OAuth가 켜져 있으면 회사 계정 로그인이 기본이다. 액세스 토큰은 OAuth를 못 쓰는 경우를 위한 보조 경로로 접어 둔다.
  const patOpen = cfg !== null && (!oauth || showPat);
  return (
    <Flex className="login-bg" align="center" justify="center" p="4">
      <Card size="4" style={{ width: '100%', maxWidth: 420 }}>
        <Flex direction="column" gap="5">
          <Box>
            <Logo size="lg" />
            <Text as="p" color="gray" size="2" mt="3">
              사내 지식 베이스. 사람은 여기서 보고 검토하고, 에이전트는 MCP로 같은 지식을 읽는다.
            </Text>
          </Box>
          {oauth && (
            <Button
              size="3"
              loading={busy}
              onClick={() => {
                setBusy(true);
                startOAuth(oauth.issuer, oauth.client_id).catch(e => {
                  setBusy(false);
                  setErr(new Error(`인증 서버(${oauth.issuer})에 연결하지 못했다. Keycloak이 떠 있는지 확인한다.`));
                  console.error(e);
                });
              }}
            >
              회사 계정으로 로그인
            </Button>
          )}
          {cfg && !oauth && (
            <Text size="1" color="gray">
              이 서버는 OAuth가 꺼져 있어 액세스 토큰만 받는다. 회사 계정 로그인을 쓰려면 서버를 LORE_OAUTH_ISSUER와 함께 띄운다.
            </Text>
          )}
          {oauth && !showPat && (
            <Flex justify="center">
              <Button variant="ghost" color="gray" size="1" onClick={() => setShowPat(true)}>
                액세스 토큰으로 로그인
              </Button>
            </Flex>
          )}
          {patOpen && (
            <form
              onSubmit={async e => {
                e.preventDefault();
                setToken(pat.trim());
                try {
                  await api('/me');
                  onLogin();
                } catch (x) {
                  setErr(x instanceof ApiError && x.status === 401 ? new Error('토큰이 맞지 않거나 만료·회수됐다. 새로 발급받아 다시 넣는다.') : (x as Error));
                }
              }}
            >
              <Flex direction="column" gap="3">
                {oauth && <Separator size="4" />}
                <Field label="개인 액세스 토큰">
                  <TextField.Root size="3" type="password" value={pat} onChange={e => setPat(e.target.value)} placeholder="lore_pat_…" autoComplete="off" autoFocus={!!oauth}>
                    <TextField.Slot>
                      <LockClosedIcon />
                    </TextField.Slot>
                  </TextField.Root>
                </Field>
                <Button size="3" variant={oauth ? 'soft' : 'solid'} type="submit" disabled={!pat.trim()}>
                  토큰으로 로그인
                </Button>
              </Flex>
            </form>
          )}
          {err && <ErrorBox error={err} />}
        </Flex>
      </Card>
    </Flex>
  );
}

function OAuthCallback({ onLogin }: { onLogin: () => void }) {
  const nav = useNavigate();
  const [err, setErr] = useState<Error | null>(null);
  useEffect(() => {
    finishOAuth().then(back => {
      onLogin();
      nav(back, { replace: true });
    }, setErr);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <Container size="1" p="6">
      {err ? <ErrorBox error={err} /> : <Text color="gray">로그인 중…</Text>}
    </Container>
  );
}

const NAV = [
  { to: '/', label: '탐색', match: (p: string) => p === '/' || p.startsWith('/units') },
  { to: '/review', label: '검토 큐', match: (p: string) => p.startsWith('/review') },
  { to: '/skills', label: '스킬과 프롬프트', match: (p: string) => p.startsWith('/skills') },
  { to: '/usage', label: '사용 로그', match: (p: string) => p.startsWith('/usage') },
  { to: '/settings', label: '설정', match: (p: string) => p.startsWith('/settings') }
];

function Shell({ me, onLogout, appearance, toggleAppearance }: { me: Me; onLogout: () => void; appearance: Appearance; toggleAppearance: () => void }) {
  const { pathname } = useLocation();
  return (
    <>
      <header className="topbar">
        <Container size="4" px="5">
          <Flex align="center" gap="5" height="56px">
            <RouterLink to="/" className="plain" aria-label="Lore 처음으로">
              <Logo />
            </RouterLink>
            <TabNav.Root className="mainnav" size="2">
              {NAV.map(n => (
                <TabNav.Link key={n.to} asChild active={n.match(pathname)}>
                  <RouterLink to={n.to}>{n.label}</RouterLink>
                </TabNav.Link>
              ))}
            </TabNav.Root>
            <Flex align="center" gap="2" ml="auto">
              <Tooltip content={appearance === 'dark' ? '밝은 화면' : '어두운 화면'}>
                <IconButton variant="ghost" color="gray" onClick={toggleAppearance} aria-label="화면 밝기 전환">
                  {appearance === 'dark' ? <SunIcon /> : <MoonIcon />}
                </IconButton>
              </Tooltip>
              <DropdownMenu.Root>
                <DropdownMenu.Trigger>
                  <button className="avatar-btn" aria-label="내 계정">
                    <Avatar size="2" radius="full" fallback={me.user.slice(0, 1).toUpperCase()} color="indigo" variant="soft" />
                  </button>
                </DropdownMenu.Trigger>
                <DropdownMenu.Content align="end" style={{ minWidth: 220 }}>
                  <Box px="2" py="1">
                    <Flex align="center" gap="2">
                      <Text weight="medium">{me.user}</Text>
                      {me.admin && (
                        <Badge size="1" color="indigo">
                          관리자
                        </Badge>
                      )}
                    </Flex>
                    <Text as="div" size="1" color="gray" mt="1">
                      {me.groups.join(', ') || '그룹 없음'}
                    </Text>
                    <Text as="div" size="1" color="gray">
                      {me.auth === 'oauth' ? 'OAuth' : '액세스 토큰'} · {me.scopes.join(', ')}
                    </Text>
                  </Box>
                  <DropdownMenu.Separator />
                  <DropdownMenu.Item asChild>
                    <RouterLink to="/settings">설정</RouterLink>
                  </DropdownMenu.Item>
                  <DropdownMenu.Item color="red" onSelect={onLogout}>
                    <ExitIcon /> 로그아웃
                  </DropdownMenu.Item>
                </DropdownMenu.Content>
              </DropdownMenu.Root>
            </Flex>
          </Flex>
        </Container>
      </header>
      <Container size="4" px="5" py="6" asChild>
        <main>
          <Routes>
            <Route path="/" element={<Explore />} />
            <Route path="/units/:id" element={<UnitDetail />} />
            <Route path="/review" element={<ReviewQueue canPropose={me.can_propose !== false} />} />
            <Route path="/review/:id" element={<ReviewDetail />} />
            <Route path="/skills" element={<Skills />} />
            <Route path="/usage" element={<Usage />} />
            <Route path="/settings" element={<Settings me={me} />} />
            <Route path="*" element={<Heading size="5">찾는 화면이 없다</Heading>} />
          </Routes>
        </main>
      </Container>
    </>
  );
}

function App() {
  const [me, setMe] = useState<Me | null>(null);
  const [checked, setChecked] = useState(false);
  const [appearance, setAppearance] = useState<Appearance>(initialAppearance);
  const load = () => {
    if (!getToken()) {
      setMe(null);
      setChecked(true);
      return;
    }
    api<Me>('/me').then(
      m => {
        setMe(m);
        setChecked(true);
      },
      () => {
        setMe(null);
        setChecked(true);
      }
    );
  };
  useEffect(load, []);
  useEffect(() => {
    document.documentElement.style.colorScheme = appearance;
  }, [appearance]);
  const toggleAppearance = () =>
    setAppearance(a => {
      const n = a === 'dark' ? 'light' : 'dark';
      localStorage.setItem(APPEARANCE_KEY, n);
      return n;
    });

  let body;
  if (location.pathname === '/oauth/callback') body = <OAuthCallback onLogin={load} />;
  else if (!checked) body = null;
  else if (!me) body = <Login onLogin={load} />;
  else
    body = (
      <Shell
        me={me}
        appearance={appearance}
        toggleAppearance={toggleAppearance}
        onLogout={() => {
          logout(me.auth).then(redirected => {
            if (!redirected) setMe(null);
          });
        }}
      />
    );

  return (
    <Theme appearance={appearance} accentColor="indigo" grayColor="slate" radius="medium" scaling="100%" panelBackground="translucent">
      {body}
    </Theme>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter>
      <App />
    </BrowserRouter>
  </StrictMode>
);
