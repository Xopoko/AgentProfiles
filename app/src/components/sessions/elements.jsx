import React from 'react';
import { BookOpen, CheckCheck, Clock, PencilLine, Search, Terminal, Wrench } from 'lucide-react';
import { t, locale } from '../../i18n/index.js';

const kinds = {
  read: [BookOpen, 'var(--chart-1)'], search: [Search, 'var(--chart-3)'],
  edit: [PencilLine, 'var(--chart-6)'], run: [Terminal, 'var(--chart-4)'],
  verify: [CheckCheck, 'var(--chart-2)'], wait: [Clock, 'var(--text-3)'], tool: [Wrench, 'var(--chart-5)'],
};
export const color = (kind) => kinds[kind][1];
export const kindLabel = (kind) => t('sessions.' + (kind === 'search' ? 'searchKind' : kind));

let clock;
export function time(at) {
  if (!clock || clock.locale !== locale()) {
    clock = { locale: locale(), format: new Intl.DateTimeFormat(locale(), {
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    }).format };
  }
  return at ? clock.format(at) : '—';
}

export function KindIcon({ kind, size = 16 }) {
  const Icon = kinds[kind][0];
  return <Icon size={size} color={color(kind)} aria-hidden="true" />;
}

export function IconButton({ icon: Icon, name, ...props }) {
  const label = t('sessions.' + name);
  return (
    <button type="button" className="icon-btn" title={label} aria-label={label} {...props}>
      <Icon size={17} aria-hidden="true" />
    </button>
  );
}
