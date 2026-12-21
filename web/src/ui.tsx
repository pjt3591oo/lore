// 공통 UI. 디자인 시스템은 Radix Themes를 쓴다(docs/design.md "디자인 시스템").
import { useEffect, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { Link as RouterLink } from 'react-router-dom';
import { Badge, Box, Callout, Flex, Heading, Link, Skeleton, Table, Text } from '@radix-ui/themes';
import { ExclamationTriangleIcon, InfoCircledIcon } from '@radix-ui/react-icons';
import { ApiError } from './api';

export const TYPE_LABEL: Record<string, string> = {
  fact: '사실', term: '용어', procedure: '절차', decision: '결정', case: '사례', rule: '규칙', skill: '스킬', prompt: '프롬프트'
};
export const STATUS_LABEL: Record<string, string> = {
  draft: '작성 중', proposed: '검토 대기', active: '현행', deprecated: '폐기', superseded: '대체됨',
  pending: '검토 대기', approved: '승인', rejected: '반려', auto_approved: '자동 승인', withdrawn: '철회'
};
export const ACTION_LABEL: Record<string, string> = { create: '신규', update: '수정', deprecate: '폐기' };

type BadgeColor = NonNullable<ComponentProps<typeof Badge>['color']>;

// 유형은 색으로 구분하고, 상태는 의미(정상·주의·위험)로 색을 정한다.
const TYPE_COLOR: Record<string, BadgeColor> = {
  fact: 'blue', term: 'cyan', procedure: 'indigo', decision: 'violet', case: 'amber', rule: 'crimson', skill: 'teal', prompt: 'grass'
};
const STATUS_COLOR: Record<string, BadgeColor> = {
  active: 'green', approved: 'green', auto_approved: 'green', pending: 'amber', proposed: 'amber', draft: 'gray',
  deprecated: 'red', superseded: 'red', rejected: 'red'
};

/** 비동기 로드 훅. deps가 바뀌면 다시 부른다. */
export function useLoad<T>(fn: () => Promise<T>, deps: unknown[]): { data?: T; error?: ApiError | Error; loading: boolean; reload: () => void } {
  const [state, setState] = useState<{ data?: T; error?: Error; loading: boolean }>({ loading: true });
  const [n, setN] = useState(0);
  const lastN = useRef(n);
  useEffect(() => {
    let alive = true;
    // 다시 불러오기(reload)는 이전 화면을 유지하고, 조건이 바뀌면 이전 결과를 지워 로딩을 보여 준다.
    const keep = lastN.current !== n;
    lastN.current = n;
    setState(s => ({ data: keep ? s.data : undefined, loading: true }));
    fn().then(
      data => alive && setState({ data, loading: false }),
      error => alive && setState({ error, loading: false })
    );
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, n]);
  return { ...state, reload: () => setN(x => x + 1) };
}

export function Loadable<T>({ state, children }: { state: { data?: T; error?: Error; loading: boolean }; children: (d: T) => ReactNode }) {
  if (state.error) return <ErrorBox error={state.error} />;
  if (state.data === undefined)
    return (
      <Flex direction="column" gap="2" my="3" aria-label="불러오는 중">
        <Skeleton height="20px" width="60%" />
        <Skeleton height="20px" width="85%" />
        <Skeleton height="20px" width="40%" />
      </Flex>
    );
  return <>{children(state.data)}</>;
}

export function ErrorBox({ error }: { error: Error }) {
  const hint = error instanceof ApiError ? error.hint : '';
  return (
    <Callout.Root color="red" my="3" role="alert">
      <Callout.Icon>
        <ExclamationTriangleIcon />
      </Callout.Icon>
      <Callout.Text>
        {error.message}
        {hint && (
          <Text as="div" size="1" color="gray" mt="1">
            {hint}
          </Text>
        )}
      </Callout.Text>
    </Callout.Root>
  );
}

export function Notice({ children, color = 'blue' }: { children: ReactNode; color?: BadgeColor }) {
  return (
    <Callout.Root color={color} variant="surface" my="3">
      <Callout.Icon>
        <InfoCircledIcon />
      </Callout.Icon>
      <Callout.Text>{children}</Callout.Text>
    </Callout.Root>
  );
}

export function TypeBadge({ type }: { type: string }) {
  return (
    <Badge color={TYPE_COLOR[type] ?? 'gray'} variant="soft" radius="full">
      {TYPE_LABEL[type] ?? type}
    </Badge>
  );
}

/** requested: 다른 단위의 변경으로 재검토 요청이 붙어 있다(없으면 재검토 기한이 지난 것) */
export function StatusBadge({ status, stale, requested }: { status: string; stale?: boolean; requested?: boolean }) {
  return (
    <>
      <Badge color={STATUS_COLOR[status] ?? 'gray'} variant="soft" radius="full">
        {STATUS_LABEL[status] ?? status}
      </Badge>
      {stale && (
        <Badge color="orange" variant="outline" radius="full" title={requested ? '다른 단위의 변경으로 재검토가 요청됐다' : '재검토 기한이 지났다'}>
          재검토 필요
        </Badge>
      )}
    </>
  );
}

/** react-router 이동을 Radix 링크 모양으로 */
export function RLink({ to, children, color }: { to: string; children: ReactNode; color?: BadgeColor }) {
  return (
    <Link asChild color={color}>
      <RouterLink to={to}>{children}</RouterLink>
    </Link>
  );
}

export function UnitLink({ id, title }: { id: string; title: string }) {
  return <RLink to={`/units/${id}`}>{title}</RLink>;
}

/** 페이지 제목과 설명, 오른쪽 동작 */
export function PageHeader({ title, description, actions }: { title: ReactNode; description?: ReactNode; actions?: ReactNode }) {
  return (
    <Flex justify="between" align="start" gap="4" mb="5" wrap="wrap">
      <Box>
        <Heading size="7" weight="bold">
          {title}
        </Heading>
        {description && (
          <Text as="p" color="gray" size="2" mt="1" style={{ maxWidth: 720 }}>
            {description}
          </Text>
        )}
      </Box>
      {actions && (
        <Flex gap="2" align="center">
          {actions}
        </Flex>
      )}
    </Flex>
  );
}

/** 섹션 제목 */
export function SectionTitle({ children, description }: { children: ReactNode; description?: ReactNode }) {
  return (
    <Box mt="6" mb="3">
      <Heading as="h2" size="4">
        {children}
      </Heading>
      {description && (
        <Text as="p" size="2" color="gray" mt="1">
          {description}
        </Text>
      )}
    </Box>
  );
}

/** 라벨이 붙은 입력 칸 */
export function Field({ label, hint, children }: { label: ReactNode; hint?: ReactNode; children: ReactNode }) {
  return (
    <Flex direction="column" gap="1" asChild>
      <label>
        <Text size="2" weight="medium">
          {label}
          {hint && (
            <Text color="gray" weight="regular">
              {' '}
              {hint}
            </Text>
          )}
        </Text>
        {children}
      </label>
    </Flex>
  );
}

/** 표가 비었을 때 한 줄 */
export function EmptyRow({ cols, children = '없음' }: { cols: number; children?: ReactNode }) {
  return (
    <Table.Row>
      <Table.Cell colSpan={cols}>
        <Text color="gray">{children}</Text>
      </Table.Cell>
    </Table.Row>
  );
}

export function Muted({ children, size = '2' }: { children: ReactNode; size?: '1' | '2' | '3' }) {
  return (
    <Text color="gray" size={size}>
      {children}
    </Text>
  );
}

export function fmtDate(s?: string | null) {
  if (!s) return '';
  const d = new Date(s);
  return isNaN(d.getTime()) ? s : d.toLocaleString('ko-KR', { dateStyle: 'medium', timeStyle: 'short' });
}

export function actorText(a?: { kind: string; user: string | null; client?: string } | null) {
  if (!a) return '';
  if (a.kind === 'agent') return `${a.user} · ${a.client}`;
  if (a.kind === 'system') return `시스템(${a.user ?? ''})`;
  return a.user ?? '';
}

/** 줄 단위 차이(LCS). 변경 전후 비교에 쓴다. */
export function lineDiff(a: string, b: string): { op: ' ' | '-' | '+'; line: string }[] {
  // 빈 값은 줄이 없는 것으로 본다(신규 제안에서 빈 '-' 줄이 보이지 않게)
  const x = a === '' ? [] : a.split('\n');
  const y = b === '' ? [] : b.split('\n');
  const n = x.length;
  const m = y.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i]![j] = x[i] === y[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
  const out: { op: ' ' | '-' | '+'; line: string }[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (x[i] === y[j]) {
      out.push({ op: ' ', line: x[i]! });
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) out.push({ op: '-', line: x[i++]! });
    else out.push({ op: '+', line: y[j++]! });
  }
  while (i < n) out.push({ op: '-', line: x[i++]! });
  while (j < m) out.push({ op: '+', line: y[j++]! });
  return out;
}

export function Diff({ before, after }: { before: string; after: string }) {
  const d = lineDiff(before, after);
  if (before === after) return <pre className="code diff">{after}</pre>;
  return (
    <pre className="code diff">
      {d.map((l, i) => (
        <div key={i} className={l.op === '+' ? 'add' : l.op === '-' ? 'del' : ''}>
          <span className="op">{l.op}</span>
          {l.line}
        </div>
      ))}
    </pre>
  );
}

/** 마크다운을 가볍게 렌더한다(제목, 목록, 코드, 굵게, 링크). 본문은 데이터로만 보여 준다. */
export function Markdown({ text }: { text: string }) {
  const blocks: ReactNode[] = [];
  const lines = text.split('\n');
  let i = 0;
  const inline = (s: string, k: number) => {
    const parts: ReactNode[] = [];
    const re = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\(https?:\/\/[^)\s]+\))/g;
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(s))) {
      parts.push(s.slice(last, m.index));
      const t = m[0];
      if (t.startsWith('**')) parts.push(<strong key={k + '-' + m.index}>{t.slice(2, -2)}</strong>);
      else if (t.startsWith('`')) parts.push(<code key={k + '-' + m.index}>{t.slice(1, -1)}</code>);
      else {
        const mm = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(t)!;
        parts.push(<a key={k + '-' + m.index} href={mm[2]} target="_blank" rel="noreferrer noopener">{mm[1]}</a>);
      }
      last = m.index + t.length;
    }
    parts.push(s.slice(last));
    return parts;
  };
  while (i < lines.length) {
    const l = lines[i]!;
    if (l.startsWith('```')) {
      const buf: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.startsWith('```')) buf.push(lines[i++]!);
      i++;
      blocks.push(<pre key={i} className="code">{buf.join('\n')}</pre>);
    } else if (/^#{1,4} /.test(l)) {
      const lvl = l.match(/^#+/)![0].length;
      const H = (`h${Math.min(lvl + 2, 6)}`) as 'h3';
      blocks.push(<H key={i}>{inline(l.replace(/^#+ /, ''), i)}</H>);
      i++;
    } else if (/^(\d+\.|-|\*) /.test(l)) {
      const ordered = /^\d+\./.test(l);
      const items: ReactNode[] = [];
      while (i < lines.length && /^(\d+\.|-|\*) /.test(lines[i]!)) {
        items.push(<li key={i}>{inline(lines[i]!.replace(/^(\d+\.|-|\*) /, ''), i)}</li>);
        i++;
      }
      blocks.push(ordered ? <ol key={i}>{items}</ol> : <ul key={i}>{items}</ul>);
    } else if (l.trim() === '') i++;
    else {
      const buf: string[] = [];
      while (i < lines.length && lines[i]!.trim() !== '' && !/^(#|```|\d+\. |- |\* )/.test(lines[i]!)) buf.push(lines[i++]!);
      blocks.push(<p key={i}>{inline(buf.join(' '), i)}</p>);
    }
  }
  return <div className="md">{blocks}</div>;
}
