// 통합 검색(Ctrl/⌘+K): 이슈와 지식을 함께 찾고, 화면을 옮기고, 명령을 실행한다.
import { useEffect, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { Dialog, Flex, Kbd, Text, TextField, VisuallyHidden } from '@radix-ui/themes';
import { MagnifyingGlassIcon } from '@radix-ui/react-icons';
import { api } from './api';
import { ISSUE_STATUS } from './work';
import { TypeBadge } from './ui';

export interface Command { label: string; hint?: string; run: () => void }
interface Item { id: string; group: string; label: string; right?: ReactNode; run: () => void }

export function Palette({ open, setOpen, commands }: { open: boolean; setOpen: (o: boolean) => void; commands: Command[] }) {
  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Content maxWidth="620px" className="palette" aria-describedby={undefined}>
        <VisuallyHidden><Dialog.Title>통합 검색</Dialog.Title></VisuallyHidden>
        {open && <Body commands={commands} close={() => setOpen(false)} />}
      </Dialog.Content>
    </Dialog.Root>
  );
}

function Body({ commands, close }: { commands: Command[]; close: () => void }) {
  const nav = useNavigate();
  const [q, setQ] = useState('');
  const [found, setFound] = useState<{ q: string; issues: any[]; units: any[]; failed: boolean }>({ q: '', issues: [], units: [], failed: false });
  const [at, setAt] = useState(0);
  const query = q.trim();

  useEffect(() => {
    if (!query) return;
    let alive = true;
    const t = setTimeout(async () => {
      const [i, u] = await Promise.allSettled([api(`/issues?limit=6&q=${encodeURIComponent(query)}`), api(`/search?limit=6&query=${encodeURIComponent(query)}`)]);
      if (!alive) return;
      const units = u.status === 'fulfilled' ? u.value.results ?? u.value.hits ?? [] : [];
      setFound({ q: query, issues: i.status === 'fulfilled' ? i.value.issues : [], units, failed: i.status === 'rejected' || u.status === 'rejected' });
      setAt(0);
    }, 200);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [query]);

  const fresh = found.q === query && !!query;
  const go = (to: string) => () => nav(to);
  const items: Item[] = [
    ...(fresh ? found.issues.map(i => ({ id: i.id, group: '이슈', label: `${i.key} ${i.title}`, right: <Text size="1" color="gray">{ISSUE_STATUS[i.status]!.label}</Text>, run: go(`/issues/${i.key}`) })) : []),
    ...(fresh ? found.units.map((u: any) => ({ id: u.id, group: '지식', label: u.title, right: <TypeBadge type={u.type} />, run: go(`/units/${u.id}`) })) : []),
    ...commands.filter(c => c.label.toLowerCase().includes(query.toLowerCase())).map(c => ({ id: c.label, group: '이동과 명령', label: c.label, right: c.hint && <Kbd size="1">{c.hint}</Kbd>, run: c.run })),
    ...(query ? [{ id: 'all', group: '더 찾기', label: `탐색에서 "${query}" 검색`, run: go(`/?q=${encodeURIComponent(query)}`) }] : [])
  ];
  const cur = Math.min(at, items.length - 1);
  const pick = (i?: Item) => {
    if (!i) return;
    close();
    // 창이 닫힌 뒤에 실행한다(명령이 여는 창과 초점이 엇갈리지 않게)
    setTimeout(i.run);
  };
  useEffect(() => {
    document.getElementById(`palette-${cur}`)?.scrollIntoView({ block: 'nearest' });
  }, [cur]);

  return (
    <>
      <TextField.Root
        size="3" autoFocus value={q} placeholder="이슈, 지식, 명령 찾기" role="combobox" aria-label="이슈, 지식, 명령 찾기" aria-expanded aria-controls="palette-list" aria-activedescendant={`palette-${cur}`}
        onChange={e => { setQ(e.target.value); setAt(0); }}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            setAt((cur + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length);
          } else if (e.key === 'Enter') {
            e.preventDefault();
            // 결과가 아직 오지 않았으면 이전 글자의 결과를 열지 않고 탐색으로 보낸다
            pick(items[cur]);
          }
        }}
      >
        <TextField.Slot><MagnifyingGlassIcon /></TextField.Slot>
      </TextField.Root>
      <div id="palette-list" role="listbox" aria-label="결과" className="palette-list">
        {items.map((i, n) => (
          <div key={i.group + i.id}>
            {items[n - 1]?.group !== i.group && <Text as="div" size="1" color="gray" weight="medium" mt="3" mb="1" ml="2">{i.group}</Text>}
            <div id={`palette-${n}`} role="option" aria-selected={n === cur} className={`palette-item ${n === cur ? 'on' : ''}`} onMouseMove={() => n !== cur && setAt(n)} onClick={() => pick(i)}>
              <Text size="2" truncate>{i.label}</Text>
              {i.right}
            </div>
          </div>
        ))}
      </div>
      <Flex mt="2" gap="3"><Text size="1" color={fresh && found.failed ? 'red' : 'gray'} role="status">{query && !fresh ? '찾는 중…' : fresh && found.failed ? '일부 결과를 불러오지 못했다' : '↑↓ 고르기 · Enter 열기 · Esc 닫기'}</Text></Flex>
    </>
  );
}
