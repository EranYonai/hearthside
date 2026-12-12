'use client'

import type { CategoryIconName, Minor } from '@hearthside/core'
import {
  Button,
  CategoryIcon,
  Notice,
  TransactionList,
  TransactionRow,
  type Category,
} from '@hearthside/ui'
import { ListChecks, Tag as TagIcon, X } from 'lucide-react'
import { useRouter } from 'next/navigation'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { useAction } from '@/lib/use-action'
import {
  addTagAction,
  categorizeNowAction,
  dismissAlertAction,
  removeTagAction,
  setCategoryAction,
} from './actions'

export interface TxView {
  id: string
  description: string
  meta: string
  /** The account's card color, shown as a dot before the meta line. */
  accountColor: string | null
  minor: Minor
  category: string | null
  label: string
  icon: CategoryIconName
  /** Filed by the categorizer rather than a person or a rule. */
  auto?: boolean
  /** Why it's worth a second look, if it is. */
  alert?: string
  original?: { minor: Minor; currency: string }
  installment?: { n: number; total: number }
  /** Ids of its tags. */
  tags: string[]
}

export interface TagChoice {
  id: string
  name: string
}

type TagNames = ReadonlyMap<string, string>

function tagText(tx: TxView, names: TagNames) {
  return tx.tags
    .map((id) => names.get(id))
    .filter(Boolean)
    .map((n) => `#${n}`)
    .join(' ')
}

function rowProps(tx: TxView, names: TagNames) {
  const tagged = tagText(tx, names)
  return {
    category: tx.icon as Category,
    merchant: tx.description,
    meta: `${tx.alert ? `⚠ ${tx.alert} · ` : ''}${tagged ? `${tagged} · ` : ''}${tx.label}${tx.auto ? ' (auto)' : ''} · ${tx.meta}`,
    ...(tx.accountColor ? { metaColor: tx.accountColor } : {}),
    minor: tx.minor,
    ...(tx.original ? { original: tx.original } : {}),
    ...(tx.installment ? { installment: tx.installment } : {}),
  }
}

/**
 * The row and bulk sheets. Long words (a merchant, a tag, a category name) wrap instead of
 * pushing past the sheet's edge on a narrow phone.
 */
const sheetClass =
  'm-auto w-[min(28rem,calc(100%-2rem))] overflow-x-hidden rounded-lg border border-line bg-surface-1 px-3 py-4 text-ink sm:p-4 shadow-sheet [overflow-wrap:anywhere] backdrop:bg-black/40'

export interface CategoryChoice {
  slug: string
  label: string
  icon: CategoryIconName
}

/**
 * The Activity list. Editors tap a row to change its category or tags, or switch to Select to
 * tag many rows at once.
 */
export function ActivityList({
  views,
  editable,
  options,
  tags,
}: {
  views: readonly TxView[]
  editable: boolean
  options: readonly CategoryChoice[]
  tags: readonly TagChoice[]
}) {
  const names: TagNames = new Map(tags.map((t) => [t.id, t.name]))
  const [selecting, setSelecting] = useState(false)
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set())
  const dialog = useRef<HTMLDialogElement>(null)
  const [note, setNote] = useState<string>()
  const { pending, error, run } = useAction()
  // Rows that left the list (a filter changed) can't stay picked.
  const visible = new Set(views.map((v) => v.id))
  const chosen = [...picked].filter((id) => visible.has(id))
  const toggle = (id: string) =>
    setPicked((p) => {
      const next = new Set(p)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  const onChosen = new Set(views.filter((v) => picked.has(v.id)).flatMap((v) => v.tags))
  const add = (tag: { id: string } | { name: string }) =>
    run(async () => {
      const result = await addTagAction(chosen, tag)
      if (result.ok) {
        dialog.current?.close()
        setNote(`Tagged ${chosen.length} with #${result.tag.name}.`)
        setPicked(new Set())
        setSelecting(false)
      }
      return result
    })
  const remove = (tagId: string) =>
    run(async () => {
      const result = await removeTagAction(chosen, tagId)
      if (result.ok) {
        dialog.current?.close()
        setNote(`Took #${names.get(tagId) ?? 'tag'} off ${result.removed}.`)
        setPicked(new Set())
        setSelecting(false)
      }
      return result
    })

  return (
    <div className="grid gap-2">
      {editable && views.length > 0 && (
        <div className="flex flex-wrap items-center gap-2" data-testid="select-bar">
          {selecting ? (
            <>
              <span className="text-body-strong" aria-live="polite">
                {chosen.length} selected
              </span>
              <Button
                variant="ghost"
                onClick={() =>
                  setPicked(chosen.length === views.length ? new Set() : new Set(visible))
                }
              >
                {chosen.length === views.length ? 'Select none' : 'Select all shown'}
              </Button>
              <Button
                disabled={!chosen.length}
                onClick={() => {
                  setNote(undefined)
                  dialog.current?.showModal()
                }}
              >
                <TagIcon aria-hidden size={18} />
                Tag
              </Button>
              <Button
                variant="secondary"
                onClick={() => {
                  setSelecting(false)
                  setPicked(new Set())
                }}
              >
                Done
              </Button>
            </>
          ) : (
            <Button
              variant="secondary"
              onClick={() => {
                setNote(undefined)
                setSelecting(true)
              }}
            >
              <ListChecks aria-hidden size={18} />
              Select
            </Button>
          )}
        </div>
      )}
      {note && <Notice tone="positive">{note}</Notice>}
      <TransactionList className="-mx-2" data-testid="transactions">
        {views.map((tx) =>
          selecting ? (
            <TransactionRow
              key={tx.id}
              {...rowProps(tx, names)}
              selected={picked.has(tx.id)}
              onSelect={() => toggle(tx.id)}
              selectLabel={`${tx.description}, ${tx.meta}`}
            />
          ) : editable ? (
            <EditableRow key={tx.id} tx={tx} options={options} tags={tags} names={names} />
          ) : (
            <TransactionRow key={tx.id} {...rowProps(tx, names)} />
          ),
        )}
      </TransactionList>
      <dialog ref={dialog} aria-labelledby="bulk-tag-title" className={sheetClass}>
        <h2 id="bulk-tag-title" className="mb-3 font-display text-heading">
          Tag {chosen.length} {chosen.length === 1 ? 'transaction' : 'transactions'}
        </h2>
        <TagPicker tags={tags} pending={pending} onPick={add} />
        {onChosen.size > 0 && (
          <div className="mt-4 grid gap-2">
            <h3 className="text-caption text-ink-muted">Take a tag off these</h3>
            <ul className="flex flex-wrap gap-2">
              {[...onChosen].map((id) => (
                <li key={id}>
                  <TagChip
                    name={names.get(id) ?? ''}
                    removeLabel={`Take #${names.get(id) ?? ''} off ${chosen.length}`}
                    disabled={pending}
                    onRemove={() => remove(id)}
                  />
                </li>
              ))}
            </ul>
          </div>
        )}
        {error && <Notice tone="negative">{error}</Notice>}
        <div className="mt-3 flex flex-wrap gap-2">
          <Button variant="secondary" onClick={() => dialog.current?.close()}>
            Cancel
          </Button>
        </div>
      </dialog>
    </div>
  )
}

/** Pick an existing tag, or type a new one. */
export function TagPicker({
  tags,
  exclude,
  pending,
  onPick,
}: {
  tags: readonly TagChoice[]
  exclude?: readonly string[]
  pending: boolean
  onPick: (tag: { id: string } | { name: string }) => void
}) {
  const [name, setName] = useState('')
  const shown = tags.filter((t) => !exclude?.includes(t.id))
  return (
    <div className="grid gap-2">
      {shown.length > 0 && (
        <ul className="flex flex-wrap gap-2" aria-label="Your tags">
          {shown.map((t) => (
            <li key={t.id}>
              <button
                type="button"
                disabled={pending}
                onClick={() => onPick({ id: t.id })}
                className="flex min-h-11 items-center rounded-pill border border-line px-3 hover:bg-surface-2"
              >
                <bdi>#{t.name}</bdi>
              </button>
            </li>
          ))}
        </ul>
      )}
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          e.stopPropagation()
          if (name.trim()) {
            onPick({ name })
            setName('')
          }
        }}
      >
        <label className="min-w-0 flex-1">
          <span className="sr-only">New tag</span>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={40}
            placeholder="New tag, e.g. Summer-trip-2026"
            className="min-h-11 w-full min-w-0 rounded-md border border-line bg-surface-2 px-3"
          />
        </label>
        <Button type="submit" variant="secondary" disabled={pending || !name.trim()}>
          Add
        </Button>
      </form>
    </div>
  )
}

function TagChip({
  name,
  removeLabel,
  disabled,
  onRemove,
}: {
  name: string
  removeLabel: string
  disabled: boolean
  onRemove: () => void
}) {
  return (
    <span className="inline-flex min-h-11 items-center gap-1 rounded-pill bg-brand-soft ps-3 text-brand-ink">
      <bdi>#{name}</bdi>
      <button
        type="button"
        disabled={disabled}
        aria-label={removeLabel}
        onClick={onRemove}
        className="grid size-11 place-items-center rounded-pill"
      >
        <X aria-hidden size={16} />
      </button>
    </span>
  )
}

/** Run the categorizer on everything that has no category yet. */
export function CategorizeNow() {
  const [note, setNote] = useState<string>()
  const { pending, error, run } = useAction()
  const go = () =>
    run(async () => {
      setNote(undefined)
      const result = await categorizeNowAction()
      if (result.ok)
        setNote(
          result.background
            ? 'Categorizing in the background. Refresh in a minute to see the results.'
            : result.waiting
              ? `Filed ${result.filed}. The model isn’t ready yet, so the rest wait for it.`
              : `Filed ${result.filed} ${result.filed === 1 ? 'transaction' : 'transactions'}.`,
        )
      return result
    })
  return (
    <div className="grid justify-items-start gap-2">
      <Button variant="secondary" disabled={pending} onClick={go}>
        {pending ? 'Categorizing…' : 'Categorize now'}
      </Button>
      {note && <Notice tone="positive">{note}</Notice>}
      {error && <Notice tone="negative">{error}</Notice>}
    </div>
  )
}

function EditableRow({
  tx,
  options,
  tags,
  names,
}: {
  tx: TxView
  options: readonly CategoryChoice[]
  tags: readonly TagChoice[]
  names: TagNames
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [remember, setRemember] = useState(true)
  const [note, setNote] = useState<string>()
  const { pending, error, run } = useAction()

  const choose = (category: string | null) =>
    run(async () => {
      const result = await setCategoryAction(tx.id, category, remember && category !== null)
      if (result.ok) {
        dialog.current?.close()
        if (result.also > 0)
          setNote(`Also filed ${result.also} other “${tx.description}” transactions.`)
      }
      return result
    })

  const addTag = (tag: { id: string } | { name: string }) =>
    run(async () => addTagAction([tx.id], tag))
  const dropTag = (tagId: string) => run(async () => removeTagAction([tx.id], tagId))

  return (
    <TransactionRow
      {...rowProps(tx, names)}
      onSelect={() => {
        setNote(undefined)
        dialog.current?.showModal()
      }}
      selectLabel={`${tx.description}, ${tx.label}${tagText(tx, names) ? `, ${tagText(tx, names)}` : ''}. Change category or tags`}
    >
      {note && <Notice tone="positive">{note}</Notice>}
      <dialog ref={dialog} aria-labelledby={`cat-${tx.id}`} className={sheetClass}>
        <h2 id={`cat-${tx.id}`} className="mb-3 font-display text-heading">
          Category for <bdi>{tx.description}</bdi>
        </h2>
        <ul className="grid grid-cols-1 gap-2 min-[22rem]:grid-cols-2">
          {options.map((c) => (
            <li key={c.slug}>
              <button
                type="button"
                disabled={pending}
                aria-pressed={tx.category === c.slug}
                onClick={() => choose(c.slug)}
                className="flex min-h-11 w-full items-center gap-1.5 rounded-md border border-line px-1.5 text-start aria-pressed:border-brand aria-pressed:bg-brand-soft"
              >
                <CategoryIcon
                  category={c.icon}
                  active={tx.category === c.slug}
                  className="size-7 flex-none"
                />
                <span className="min-w-0 hyphens-auto">{c.label}</span>
              </button>
            </li>
          ))}
        </ul>
        <label className="mt-3 flex min-h-11 items-center gap-2">
          <input
            type="checkbox"
            checked={remember}
            onChange={(e) => setRemember(e.target.checked)}
          />
          <span>
            Always use this for “<bdi>{tx.description}</bdi>”
          </span>
        </label>
        <section className="mt-4 grid gap-2" aria-labelledby={`tags-${tx.id}`}>
          <h3 id={`tags-${tx.id}`} className="text-caption text-ink-muted">
            Tags
          </h3>
          {tx.tags.length > 0 && (
            <ul className="flex flex-wrap gap-2">
              {tx.tags.map((id) => (
                <li key={id}>
                  <TagChip
                    name={names.get(id) ?? ''}
                    removeLabel={`Remove #${names.get(id) ?? ''}`}
                    disabled={pending}
                    onRemove={() => dropTag(id)}
                  />
                </li>
              ))}
            </ul>
          )}
          <TagPicker tags={tags} exclude={tx.tags} pending={pending} onPick={addTag} />
        </section>
        {tx.alert && (
          <Notice tone="warning">
            Worth a second look: {tx.alert}.{' '}
            <Button
              variant="ghost"
              disabled={pending}
              onClick={() =>
                run(async () => {
                  const result = await dismissAlertAction(tx.id)
                  if (result.ok) dialog.current?.close()
                  return result
                })
              }
            >
              Looks fine
            </Button>
          </Notice>
        )}
        {error && <Notice tone="negative">{error}</Notice>}
        <div className="mt-3 flex flex-wrap gap-2">
          {tx.category && (
            <Button variant="ghost" disabled={pending} onClick={() => choose(null)}>
              Clear category
            </Button>
          )}
          <Button variant="secondary" onClick={() => dialog.current?.close()}>
            Cancel
          </Button>
        </div>
      </dialog>
    </TransactionRow>
  )
}

/**
 * The Activity filters: a change applies at once (a pick right away, typing after a short pause),
 * without a Filter button. Enter applies typing straight away.
 */
export function AutoFilterForm({ children }: { children: ReactNode }) {
  const router = useRouter()
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const apply = (form: HTMLFormElement) => {
    clearTimeout(timer.current)
    const params = new URLSearchParams()
    for (const [key, value] of new FormData(form)) {
      if (typeof value === 'string' && value !== '') params.set(key, value)
    }
    router.replace(`/transactions?${params}`, { scroll: false })
  }
  useEffect(() => () => clearTimeout(timer.current), [])
  return (
    <form
      className="grid grid-cols-[minmax(0,1fr)] gap-2"
      action="/transactions"
      role="search"
      onSubmit={(e) => {
        e.preventDefault()
        apply(e.currentTarget)
      }}
      onChange={(e) => {
        const form = e.currentTarget
        clearTimeout(timer.current)
        if ((e.target as HTMLElement).tagName === 'SELECT') apply(form)
        else timer.current = setTimeout(() => apply(form), 450)
      }}
    >
      {children}
    </form>
  )
}
