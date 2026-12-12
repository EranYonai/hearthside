import type { MemberRow } from '@hearthside/db'
import { blindIndex, schema } from '@hearthside/db'
import { and, eq, inArray, or } from 'drizzle-orm'
import { canEdit, totals } from './ledger'
import { audit, AuthError } from './repo'

const { accounts, tags, transactionTags, transactions } = schema

type Conn = Parameters<typeof audit>[0]

export interface Tag {
  id: string
  name: string
}

/** How many transactions one bulk change may touch. */
export const MAX_TAG_BATCH = 1000
export const MAX_TAGS = 200

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function assertEditor(member: Pick<MemberRow, 'role'>) {
  if (!canEdit(member)) throw new AuthError('not_allowed', 'Viewers can’t change tags')
}

/** Trim what a person typed. Throws AuthError with a message to show. */
export function cleanTagName(name: unknown): string {
  const clean = String(name ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^#+/, '')
    .trim()
  if (!clean) throw new AuthError('not_found', 'Give the tag a name')
  if (clean.length > 40) throw new AuthError('not_found', 'Tags up to 40 characters, please')
  return clean
}

/** Keyed hash of a tag name, so names stay unique (ignoring case) while stored encrypted. */
function nameKey(name: string): string {
  return blindIndex(name.toLocaleLowerCase())
}

/** The household's tags, by name. */
export async function listTags(db: Conn, householdId: string): Promise<Tag[]> {
  const rows = await db
    .select({ id: tags.id, name: tags.name })
    .from(tags)
    .where(eq(tags.householdId, householdId))
  return rows.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
}

async function getOwn(db: Conn, householdId: string, id: string) {
  if (!UUID.test(id)) throw new AuthError('not_found', 'That tag isn’t here')
  const [row] = await db
    .select({ id: tags.id, name: tags.name })
    .from(tags)
    .where(and(eq(tags.householdId, householdId), eq(tags.id, id)))
  if (!row) throw new AuthError('not_found', 'That tag isn’t here')
  return row
}

/** The tag with this name (any case), made if it's new. */
export async function findOrCreateTag(db: Conn, member: MemberRow, name: string): Promise<Tag> {
  assertEditor(member)
  const clean = cleanTagName(name)
  const key = nameKey(clean)
  const [found] = await db
    .select({ id: tags.id, name: tags.name })
    .from(tags)
    .where(and(eq(tags.householdId, member.householdId), eq(tags.nameKey, key)))
  if (found) return found
  if ((await listTags(db, member.householdId)).length >= MAX_TAGS)
    throw new AuthError('not_found', `Up to ${MAX_TAGS} tags`)
  const [made] = await db
    .insert(tags)
    .values({ householdId: member.householdId, name: clean, nameKey: key, createdBy: member.id })
    .onConflictDoNothing()
    .returning({ id: tags.id, name: tags.name })
  if (made) {
    // The name is the household's own text, so the log keeps only the id.
    await audit(db, {
      householdId: member.householdId,
      memberId: member.id,
      action: 'tag.created',
      detail: { id: made.id },
    })
    return made
  }
  // Someone else made it at the same moment.
  const [again] = await db
    .select({ id: tags.id, name: tags.name })
    .from(tags)
    .where(and(eq(tags.householdId, member.householdId), eq(tags.nameKey, key)))
  if (!again) throw new AuthError('not_found', 'Couldn’t save that tag')
  return again
}

export async function renameTag(db: Conn, member: MemberRow, id: string, name: string) {
  assertEditor(member)
  await getOwn(db, member.householdId, id)
  const clean = cleanTagName(name)
  const key = nameKey(clean)
  const [clash] = await db
    .select({ id: tags.id })
    .from(tags)
    .where(and(eq(tags.householdId, member.householdId), eq(tags.nameKey, key)))
  if (clash && clash.id !== id) throw new AuthError('not_found', `“${clean}” is already a tag`)
  await db
    .update(tags)
    .set({ name: clean, nameKey: key })
    .where(and(eq(tags.householdId, member.householdId), eq(tags.id, id)))
  await audit(db, {
    householdId: member.householdId,
    memberId: member.id,
    action: 'tag.renamed',
    detail: { id },
  })
}

/** Remove a tag. Its transactions stay; only the tag comes off them. */
export async function deleteTag(db: Conn, member: MemberRow, id: string) {
  assertEditor(member)
  await getOwn(db, member.householdId, id)
  await db.delete(tags).where(and(eq(tags.householdId, member.householdId), eq(tags.id, id)))
  await audit(db, {
    householdId: member.householdId,
    memberId: member.id,
    action: 'tag.deleted',
    detail: { id },
  })
}

/** Of these ids, the transactions this member can see (shared, or private and theirs). */
async function visibleIds(db: Conn, member: MemberRow, ids: readonly string[]) {
  const unique = [...new Set(ids.map(String))]
  if (unique.length > MAX_TAG_BATCH)
    throw new AuthError('not_found', `Up to ${MAX_TAG_BATCH} transactions at a time`)
  if (!unique.length) return []
  if (!unique.every((id) => UUID.test(id)))
    throw new AuthError('not_found', 'Some of those transactions aren’t here')
  const rows = await db
    .select({ id: transactions.id })
    .from(transactions)
    .innerJoin(accounts, eq(accounts.id, transactions.accountId))
    .where(
      and(
        inArray(transactions.id, unique),
        eq(accounts.householdId, member.householdId),
        or(
          eq(accounts.visibility, 'household'),
          eq(accounts.ownerId, member.id),
          eq(accounts.holderId, member.id),
        ),
      ),
    )
  if (rows.length !== unique.length)
    throw new AuthError('not_found', 'Some of those transactions aren’t here')
  return rows.map((r) => r.id)
}

/** Put a tag (by id, or by name, made if new) on these transactions. */
export async function addTag(
  db: Conn,
  member: MemberRow,
  transactionIds: readonly string[],
  tag: { id: string } | { name: string },
) {
  assertEditor(member)
  const target =
    'id' in tag
      ? await getOwn(db, member.householdId, String(tag.id))
      : await findOrCreateTag(db, member, tag.name)
  const ids = await visibleIds(db, member, transactionIds)
  if (!ids.length) return { tag: target, added: 0 }
  const added = await db
    .insert(transactionTags)
    .values(ids.map((transactionId) => ({ transactionId, tagId: target.id })))
    .onConflictDoNothing()
    .returning({ id: transactionTags.transactionId })
  return { tag: target, added: added.length }
}

/** Take a tag off these transactions. */
export async function removeTag(
  db: Conn,
  member: MemberRow,
  transactionIds: readonly string[],
  tagId: string,
) {
  assertEditor(member)
  await getOwn(db, member.householdId, String(tagId))
  const ids = await visibleIds(db, member, transactionIds)
  if (!ids.length) return { removed: 0 }
  const removed = await db
    .delete(transactionTags)
    .where(and(eq(transactionTags.tagId, tagId), inArray(transactionTags.transactionId, ids)))
    .returning({ id: transactionTags.transactionId })
  return { removed: removed.length }
}

/** Tag ids for each of these transactions. */
export async function tagsOf(
  db: Conn,
  transactionIds: readonly string[],
): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>()
  if (!transactionIds.length) return out
  const rows = await db
    .select({ transactionId: transactionTags.transactionId, tagId: transactionTags.tagId })
    .from(transactionTags)
    .where(inArray(transactionTags.transactionId, [...transactionIds]))
  for (const r of rows) out.set(r.transactionId, [...(out.get(r.transactionId) ?? []), r.tagId])
  return out
}

/** Each tag with what was spent under it and how many transactions carry it, for this member. */
export async function tagSummaries(db: Conn, member: MemberRow) {
  const all = await listTags(db, member.householdId)
  return Promise.all(
    all.map(async (t) => {
      const sum = await totals(db, member, { month: '', tagId: t.id })
      return { ...t, spent: sum.spent, received: sum.received, count: sum.count }
    }),
  )
}
