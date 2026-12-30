import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, useNavigate } from 'react-router-dom';
import { Box, Button, Card, Container, Flex, Separator, Text, TextField, Theme } from '@radix-ui/themes';
import { LockClosedIcon } from '@radix-ui/react-icons';
import { ApiError, api, finishOAuth, getToken, logout, setToken, startOAuth } from './api';
import { ErrorBox, Field } from './ui';
import { Logo, Shell } from './Shell';
import type { Me } from './work';
import 'pretendard/dist/web/variable/pretendardvariable-dynamic-subset.css';
import '@radix-ui/themes/styles.css';
import './style.css';

type Appearance = 'light' | 'dark';
const APPEARANCE_KEY = 'lore.appearance';

function initialAppearance(): Appearance {
  const saved = localStorage.getItem(APPEARANCE_KEY);
  if (saved === 'light' || saved === 'dark') return saved;
  return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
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
