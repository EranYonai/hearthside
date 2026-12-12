'use server'

import { requireDb } from '@/lib/db'
import { runAction } from '@/server/action'
import { resetCategorizer, scheduleCategorize } from '@/server/categorize'
import { canEdit, dismissAlert, setCategory } from '@/server/ledger'
import { AuthError } from '@/server/repo'
import { requireSession } from '@/server/session'
import { addTag, removeTag } from '@/server/tags'

export async function setCategoryAction(id: string, category: string | null, remember: boolean) {
  const { member } = await requireSession()
  return runAction(['/transactions', '/'], async () => {
    if (category !== null && typeof category !== 'string')
      throw new AuthError('not_found', 'Unknown category')
    return setCategory(requireDb(), member, id, category, remember)
  })
}

/** File entries that have no category yet, using rules, past choices, keywords and the model. */
export async function categorizeNowAction() {
  const { member } = await requireSession()
  return runAction(['/transactions', '/'], async () => {
    if (!canEdit(member)) throw new AuthError('not_allowed', 'Viewers can’t change data')
    const db = requireDb()
    await resetCategorizer(db, member.householdId, 'uncategorized')
    const job = scheduleCategorize(db, member.householdId)
    // Small batches finish here; big ones keep going after the answer.
    const done = await Promise.race([job, new Promise<null>((r) => setTimeout(r, 8000, null))])
    return done
      ? { filed: done.filed, waiting: done.waiting, background: false }
      : { filed: 0, waiting: false, background: true }
  })
}

/** The person checked an alert and it's fine. */
export async function dismissAlertAction(id: string) {
  const { member } = await requireSession()
  return runAction(['/transactions', '/'], async () => {
    await dismissAlert(requireDb(), member, String(id))
    return {}
  })
}

/** Put a tag on transactions: an existing one by id, or a new one by name. */
export async function addTagAction(ids: string[], tag: { id: string } | { name: string }) {
  const { member } = await requireSession()
  return runAction(['/transactions', '/settings'], async () => {
    if (!Array.isArray(ids)) throw new AuthError('not_found', 'Pick some transactions')
    const which =
      tag && typeof tag === 'object' && 'id' in tag
        ? { id: String(tag.id) }
        : { name: String((tag as { name?: unknown })?.name ?? '') }
    const { tag: t, added } = await addTag(requireDb(), member, ids.map(String), which)
    return { tag: t, added }
  })
}

export async function removeTagAction(ids: string[], tagId: string) {
  const { member } = await requireSession()
  return runAction(['/transactions', '/settings'], async () => {
    if (!Array.isArray(ids)) throw new AuthError('not_found', 'Pick some transactions')
    return removeTag(requireDb(), member, ids.map(String), String(tagId))
  })
}
