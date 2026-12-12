import type { Minor } from '@hearthside/core'
import { Check } from 'lucide-react'
import type { HTMLAttributes, ReactNode } from 'react'
import { cx } from '../cx'
import { Amount } from './Amount'
import { CategoryIcon, type Category } from './CategoryIcon'

export interface TransactionRowProps {
  category: Category
  /** Merchant exactly as the issuer sent it (often Hebrew). */
  merchant: string
  /** category · source ·last4 · who · date */
  meta: string
  /** A small dot before the meta line, e.g. the account's color. */
  metaColor?: string
  minor: Minor
  original?: { minor: Minor; currency: string }
  installment?: { n: number; total: number }
  pending?: boolean
  /** Makes the row a button, e.g. to change its category. */
  onSelect?: () => void
  /** Accessible name for the button. */
  selectLabel?: string
  /**
   * When set, the row is one of a set being picked: a check shows instead of the category
   * icon, and the button reports whether it is picked.
   */
  selected?: boolean
  /** Rendered inside the row after it, e.g. a dialog or a notice. */
  children?: ReactNode
  className?: string
}

export function TransactionRow({
  category,
  merchant,
  meta,
  metaColor,
  minor,
  original,
  installment,
  pending = false,
  onSelect,
  selectLabel,
  selected,
  children,
  className,
}: TransactionRowProps) {
  const body = (
    <>
      {selected === undefined ? (
        <CategoryIcon category={category} />
      ) : (
        <span
          aria-hidden
          data-testid="row-check"
          className={cx(
            'grid size-9 flex-none place-items-center rounded-pill border-2',
            selected ? 'border-brand bg-brand text-on-brand' : 'border-line',
          )}
        >
          {selected && <Check size={20} strokeWidth={3} />}
        </span>
      )}
      <div className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)]">
        <span className="flex items-center gap-1 overflow-hidden text-body-strong text-ellipsis whitespace-nowrap">
          <bdi className="truncate">{merchant}</bdi>
          {installment && (
            <span className="inline-flex items-center rounded-sm bg-brand-soft px-2 py-px font-display text-[11px]/4 font-semibold text-brand-ink tabular-nums">
              {installment.n}/{installment.total}
            </span>
          )}
        </span>
        <span className="flex items-center gap-1.5 text-caption text-ink-muted">
          {metaColor && (
            <span
              aria-hidden
              className="size-2 flex-none rounded-pill"
              style={{ background: metaColor }}
              data-testid="meta-color"
            />
          )}
          <span className="min-w-0 truncate">{pending ? `Pending · ${meta}` : meta}</span>
        </span>
      </div>
      <div className="text-end">
        <Amount minor={minor} signed original={original} muted={pending} />
      </div>
    </>
  )
  const row = 'flex min-h-11 items-center gap-3 py-2'
  return (
    <li
      data-pending={pending || undefined}
      className={cx(!onSelect && !children && row, className)}
    >
      {onSelect || children ? (
        onSelect ? (
          <button
            type="button"
            onClick={onSelect}
            aria-label={selectLabel}
            aria-pressed={selected}
            className={cx(
              row,
              'w-full rounded-md text-start hover:bg-surface-2 active:bg-surface-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus',
            )}
          >
            {body}
          </button>
        ) : (
          <div className={row}>{body}</div>
        )
      ) : (
        body
      )}
      {children}
    </li>
  )
}

export function TransactionList({
  children,
  className,
  ...rest
}: { children: ReactNode } & HTMLAttributes<HTMLUListElement>) {
  return (
    <ul className={cx('grid grid-cols-[minmax(0,1fr)] divide-y divide-line', className)} {...rest}>
      {children}
    </ul>
  )
}
