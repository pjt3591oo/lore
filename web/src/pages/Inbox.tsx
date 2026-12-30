// 받은편지함: 내가 볼 소식을 모아 읽음·미루기·보관으로 정리한다.
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Badge, Button, DropdownMenu, Flex, IconButton, SegmentedControl, Text, Tooltip } from '@radix-ui/themes';
import { ArchiveIcon, ClockIcon, EnvelopeClosedIcon, EnvelopeOpenIcon, ResetIcon } from '@radix-ui/react-icons';
import { api } from '../api';
import { ErrorBox, Loadable, PageHeader, fmtDate, useLoad } from '../ui';
import { busyTyping } from '../work';
import { Empty } from './Issues';

const KIND: Record<string, { label: string; color: any }> = { issue: { label: '이슈', color: 'indigo' }, review: { label: '검토', color: 'amber' }, decided: { label: '내 제안', color: 'green' }, request: { label: '재검토', color: 'orange' } };

function morning(days: number) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  d.setHours(9, 0, 0, 0);
  return d.toISOString();
}

export function InboxPage() {
  const [view, setView] = useState('inbox');
  const [err, setErr] = useState<Error | null>(null);
  const box = useLoad<{ items: any[]; unread: number }>(() => api(`/inbox?view=${view}`), [view]);
  const act = async (items: string[], action: string, until?: string) => {
    setErr(null);
    try {
      await api('/inbox', { method: 'POST', body: { items, action, until } });
      box.reload();
      window.dispatchEvent(new Event('lore:inbox'));
    } catch (e) {
      setErr(e as Error);
    }
  };
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      const item = (document.activeElement as HTMLElement | null)?.dataset?.item;
      if (view === 'inbox' && item && e.code === 'KeyE' && !busyTyping(e)) act([item], 'done');
    };
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  });
  const unread = view === 'inbox' ? (box.data?.items ?? []).filter(i => i.unread).map(i => i.item) : [];
  return (
    <>
      <PageHeader title="받은편지함" description="내 이슈의 소식, 검토할 제안, 내 제안의 결과, 재검토 요청이 모인다." actions={unread.length > 0 && <Button variant="soft" onClick={() => act(unread, 'read')}>모두 읽음</Button>} />
      <SegmentedControl.Root value={view} onValueChange={setView} mb="4">
        <SegmentedControl.Item value="inbox">받은 소식</SegmentedControl.Item>
        <SegmentedControl.Item value="snoozed">미룬 소식</SegmentedControl.Item>
        <SegmentedControl.Item value="done">보관함</SegmentedControl.Item>
      </SegmentedControl.Root>
      {err && <ErrorBox error={err} />}
      <Loadable state={box}>
        {d => d.items.length === 0 ? <Empty>{view === 'inbox' ? '볼 소식이 없다.' : view === 'snoozed' ? '미룬 소식이 없다.' : '보관한 소식이 없다.'}</Empty> : (
          <div className="rows">
            {d.items.map(i => (
              <div key={i.item} className={`row inbox-row ${i.unread ? 'unread' : ''}`}>
                <Badge color={KIND[i.kind]!.color}>{KIND[i.kind]!.label}</Badge>
                <Link data-row data-item={i.item} to={i.link} className="row-title plain" onClick={() => i.unread && view === 'inbox' && act([i.item], 'read')}>
                  {i.title}{i.unread && <span className="sr-only"> (안 읽음)</span>}
                  <Text as="div" size="1" color="gray" weight="regular" truncate>{i.detail}{i.count > 1 && ` · 소식 ${i.count}개`}</Text>
                </Link>
                <Text size="1" color="gray" className="nowrap">{i.snoozed_until ? `${fmtDate(i.snoozed_until)}에 다시` : fmtDate(i.at)}</Text>
                <Flex gap="3" align="center">
                  {view === 'inbox' ? (
                    <>
                      <Tooltip content={i.unread ? '읽음으로' : '안 읽음으로'}><IconButton size="1" variant="ghost" color="gray" aria-label={i.unread ? '읽음으로' : '안 읽음으로'} onClick={() => act([i.item], i.unread ? 'read' : 'unread')}>{i.unread ? <EnvelopeOpenIcon /> : <EnvelopeClosedIcon />}</IconButton></Tooltip>
                      <DropdownMenu.Root>
                        <DropdownMenu.Trigger><IconButton size="1" variant="ghost" color="gray" aria-label="미루기" title="미루기"><ClockIcon /></IconButton></DropdownMenu.Trigger>
                        <DropdownMenu.Content>
                          <DropdownMenu.Item onSelect={() => act([i.item], 'snooze', new Date(Date.now() + 3 * 3600_000).toISOString())}>3시간 뒤</DropdownMenu.Item>
                          <DropdownMenu.Item onSelect={() => act([i.item], 'snooze', morning(1))}>내일 아침</DropdownMenu.Item>
                          <DropdownMenu.Item onSelect={() => act([i.item], 'snooze', morning(7))}>일주일 뒤</DropdownMenu.Item>
                        </DropdownMenu.Content>
                      </DropdownMenu.Root>
                      <Tooltip content="보관 (E)"><IconButton size="1" variant="ghost" color="gray" aria-label="보관" onClick={() => act([i.item], 'done')}><ArchiveIcon /></IconButton></Tooltip>
                    </>
                  ) : <Tooltip content="받은 소식으로"><IconButton size="1" variant="ghost" color="gray" aria-label="받은 소식으로" onClick={() => act([i.item], 'restore')}><ResetIcon /></IconButton></Tooltip>}
                </Flex>
              </div>
            ))}
          </div>
        )}
      </Loadable>
    </>
  );
}
