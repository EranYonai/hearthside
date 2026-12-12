'use client'

import { Amount, Button, Notice } from '@hearthside/ui'
import { Pencil, Trash2 } from 'lucide-react'
import Link from 'next/link'
import { useState } from 'react'
import { useAction } from '@/lib/use-action'
import { deleteTagAction, renameTagAction } from './actions'

export interface TagSummaryView {
  id: string
  name: string
  spent: number
  count: number
}

const fieldClass = 'min-h-11 w-full min-w-0 rounded-md border border-line bg-surface-2 px-3'

/** The household's tags, each with its total. Editors rename or delete them here. */
export function TagManager({
  tags,
  editable,
}: {
  tags: readonly TagSummaryView[]
  editable: boolean
}) {
  if (!tags.length)
    return (
      <p className="text-caption text-ink-muted">
        No tags yet. In Activity, tap Select, pick some transactions and choose Tag.
      </p>
    )
  return (
    <ul className="grid divide-y divide-line" data-testid="tag-list">
      {tags.map((t) => (
        <TagLine key={t.id} tag={t} editable={editable} />
      ))}
    </ul>
  )
}

function TagLine({ tag, editable }: { tag: TagSummaryView; editable: boolean }) {
  const [mode, setMode] = useState<'view' | 'rename' | 'delete'>('view')
  const [name, setName] = useState(tag.name)
  const { pending, error, run } = useAction()

  if (mode === 'rename')
    return (
      <li className="py-2">
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            run(
              () => renameTagAction(tag.id, name),
              () => setMode('view'),
            )
          }}
        >
          <label className="min-w-0 flex-1">
            <span className="sr-only">New name for #{tag.name}</span>
            <input
              value={name}
              maxLength={40}
              onChange={(e) => setName(e.target.value)}
              className={fieldClass}
            />
          </label>
          <Button type="submit" disabled={pending || !name.trim()}>
            Save
          </Button>
          <Button variant="ghost" onClick={() => setMode('view')}>
            Cancel
          </Button>
        </form>
        {error && <Notice tone="negative">{error}</Notice>}
      </li>
    )

  return (
    <li className="grid gap-2 py-2">
      <div className="flex min-h-11 items-center gap-2">
        <Link href={`/transactions?tag=${tag.id}`} className="grid min-w-0 flex-1">
          <bdi className="truncate text-body-strong text-brand-ink">#{tag.name}</bdi>
          <span className="text-caption text-ink-muted">
            {tag.count} {tag.count === 1 ? 'transaction' : 'transactions'}
          </span>
        </Link>
        <Amount minor={tag.spent} whole />
        {editable && mode === 'view' && (
          <>
            <Button
              variant="ghost"
              aria-label={`Rename #${tag.name}`}
              onClick={() => {
                setName(tag.name)
                setMode('rename')
              }}
            >
              <Pencil aria-hidden />
            </Button>
            <Button
              variant="ghost"
              aria-label={`Delete #${tag.name}`}
              onClick={() => setMode('delete')}
            >
              <Trash2 aria-hidden />
            </Button>
          </>
        )}
      </div>
      {mode === 'delete' && (
        <Notice tone="warning">
          Delete #<bdi>{tag.name}</bdi>? Its transactions stay; only the tag comes off them.{' '}
          <span className="mt-2 flex flex-wrap gap-2">
            <Button disabled={pending} onClick={() => run(() => deleteTagAction(tag.id))}>
              Delete tag
            </Button>
            <Button variant="secondary" onClick={() => setMode('view')}>
              Keep it
            </Button>
          </span>
        </Notice>
      )}
      {error && <Notice tone="negative">{error}</Notice>}
    </li>
  )
}
