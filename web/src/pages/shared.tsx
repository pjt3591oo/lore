import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';

/** 카드 안의 제목 링크. j/k로 옮겨 다니는 줄이 된다. */
export function RouterTitle({ to, children }: { to: string; children: ReactNode }) {
  return <Link data-row to={to} draggable={false} className="plain card-title">{children}</Link>;
}
