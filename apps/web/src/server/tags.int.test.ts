import { randomBytes } from 'node:crypto'
import { parseStatement } from '@hearthside/core'
import { createDb, initEncryption, migrateDb } from '@hearthside/db'
import { sql as raw } from 'drizzle-orm'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  commitImport,
  createAccount,
  filterRange,
  listTransactions,
  monthlySpending,
  prepareImport,
  totals,
} from './ledger'
import { acceptInvite, AuthError, createHousehold, createInvite, type NewPasskey } from './repo'
import {
  addTag,
  cleanTagName,
  deleteTag,
  findOrCreateTag,
  listTags,
  removeTag,
  renameTag,
  tagsOf,
  tagSummaries,
} from './tags'

const url = process.env.TEST_DATABASE_URL
const client = url ? createDb(url, { max: 2 }) : undefined
const db = client?.db as NonNullable<typeof client>['db']

let n = 0
const passkey = (): NewPasskey => ({
  id: `tags-cred-${++n}`,
  publicKey: 'pk',
  counter: 0,
  transports: [],
  deviceType: 'singleDevice',
  backedUp: false,
  name: 'Phone',
})

// Synthetic entries over two months.
const header = ['תאריך עסקה', 'שם בית העסק', 'סכום חיוב', 'פירוט נוסף']
const rows = parseStatement(
  [
    {
      name: 'S',
      rows: [
        header,
        ['28/09/2026', 'Island Guesthouse', '900', ''],
        ['01/10/2026', 'Beach Noodle Stand', '60', ''],
        ['02/10/2026', 'Ferry Tickets', '140', ''],
        ['10/10/2026', 'Corner Grocer', '200', ''],
      ],
    },
  ],
  { spendingIsPositive: true },
).transactions

describe.skipIf(!url)('tags (Postgres)', () => {
  beforeAll(async () => {
    await db.execute(
      raw`drop schema if exists public cascade; drop schema if exists drizzle cascade; create schema public`,
    )
    await migrateDb(db, join(import.meta.dirname, '../../../../packages/db/migrations'))
    await initEncryption(db, [randomBytes(32)])
  })
  beforeEach(async () => {
    await db.execute(raw`truncate households, audit_log, auth_challenges cascade`)
  })
  afterAll(async () => {
    await client?.sql.end()
  })

  async function home() {
    const { member: alex } = await createHousehold(db, {
      householdName: 'Our home',
      ownerName: 'Alex',
      passkey: passkey(),
    })
    const invite = await createInvite(db, alex, 'viewer')
    const { member: robin } = await acceptInvite(db, {
      token: invite.token,
      name: 'Robin',
      passkey: passkey(),
    })
    const card = await createAccount(db, alex, {
      name: 'Card',
      kind: 'card',
      visibility: 'household',
    })
    await commitImport(db, alex, card, {
      fileName: 'a.csv',
      fileHash: 'a',
      rows: await prepareImport(db, card, rows),
      skipped: 0,
    })
    const all = [
      ...(await listTransactions(db, alex, { month: '2026-09' })),
      ...(await listTransactions(db, alex, { month: '2026-10' })),
    ]
    const id = (d: string) => all.find((r) => r.t.description === d)!.t.id
    return { alex, robin, id }
  }

  it('tags several transactions and totals them across months', async () => {
    const { alex, id } = await home()
    const trip = [id('Island Guesthouse'), id('Beach Noodle Stand'), id('Ferry Tickets')]
    const { tag, added } = await addTag(db, alex, trip, { name: '  #Trip-2026 ' })
    expect(tag.name).toBe('Trip-2026')
    expect(added).toBe(3)
    // Again, and by another spelling: same tag, nothing new.
    expect(await addTag(db, alex, trip, { name: 'trip-2026' })).toMatchObject({
      tag: { id: tag.id },
      added: 0,
    })
    expect(await listTags(db, alex.householdId)).toEqual([{ id: tag.id, name: 'Trip-2026' }])

    const f = { month: '2026-10', tagId: tag.id }
    expect(await listTransactions(db, alex, f)).toHaveLength(3)
    const sum = await totals(db, alex, f)
    expect(sum).toMatchObject({ spent: -110000, count: 3 })
    expect(await monthlySpending(db, alex, { tagId: tag.id }, ['2026-09', '2026-10'])).toEqual([
      { month: '2026-09', spent: -90000 },
      { month: '2026-10', spent: -20000 },
    ])
    // Dates narrow a tag.
    expect(
      await listTransactions(db, alex, { ...f, from: '2026-10-01', to: '2026-10-01' }),
    ).toHaveLength(1)
    expect((await tagsOf(db, [id('Ferry Tickets')])).get(id('Ferry Tickets'))).toEqual([tag.id])
    expect(await tagSummaries(db, alex)).toEqual([
      { id: tag.id, name: 'Trip-2026', spent: -110000, received: 0, count: 3 },
    ])

    expect(await removeTag(db, alex, [id('Ferry Tickets')], tag.id)).toEqual({ removed: 1 })
    expect(await listTransactions(db, alex, f)).toHaveLength(2)
  })

  it('filters by a date range without a tag', async () => {
    const { alex } = await home()
    const list = await listTransactions(db, alex, {
      month: '2026-10',
      from: '2026-09-28',
      to: '2026-10-02',
    })
    expect(list.map((r) => r.t.description).sort()).toEqual([
      'Beach Noodle Stand',
      'Ferry Tickets',
      'Island Guesthouse',
    ])
    expect(filterRange({ month: '2026-10', to: '2026-12-31' })).toEqual([
      '0001-01-01',
      '2027-01-01',
    ])
    expect(() => filterRange({ month: '2026-10', from: '2026-02-30' })).toThrow(AuthError)
  })

  it('renames and deletes a tag, keeping the transactions', async () => {
    const { alex, id } = await home()
    const { tag } = await addTag(db, alex, [id('Corner Grocer')], { name: 'Groceries run' })
    const other = await findOrCreateTag(db, alex, 'Other')
    await expect(renameTag(db, alex, tag.id, 'OTHER')).rejects.toThrow(/already/)
    await renameTag(db, alex, tag.id, 'Weekly shop')
    expect((await listTags(db, alex.householdId)).map((t) => t.name)).toEqual([
      'Other',
      'Weekly shop',
    ])
    await deleteTag(db, alex, tag.id)
    expect(await listTags(db, alex.householdId)).toEqual([other])
    expect(await listTransactions(db, alex, { month: '2026-10' })).toHaveLength(3)
  })

  it('stores names sealed, and keeps viewers and other homes out', async () => {
    const { alex, robin, id } = await home()
    const { tag } = await addTag(db, alex, [id('Corner Grocer')], { name: 'Zanzibar-2031' })
    const dump = JSON.stringify(await db.execute(raw`select * from tags`))
    expect(dump).not.toMatch(/zanzibar/i)

    await expect(addTag(db, robin, [id('Corner Grocer')], { id: tag.id })).rejects.toThrow(
      /Viewers/,
    )
    await expect(deleteTag(db, robin, tag.id)).rejects.toBeInstanceOf(AuthError)
    // Viewers still filter by it.
    expect(await listTransactions(db, robin, { month: '2026-10', tagId: tag.id })).toHaveLength(1)

    const { member: sam } = await createHousehold(db, {
      householdName: 'Next door',
      ownerName: 'Sam',
      passkey: passkey(),
    })
    await expect(addTag(db, sam, [id('Corner Grocer')], { name: 'Mine' })).rejects.toThrow(
      /aren’t here/,
    )
    await expect(addTag(db, sam, [], { id: tag.id })).rejects.toThrow(/isn’t here/)
    await expect(renameTag(db, sam, tag.id, 'x')).rejects.toThrow(/isn’t here/)
    await expect(addTag(db, alex, ['not-an-id'], { id: tag.id })).rejects.toThrow(/aren’t here/)
    expect(await listTransactions(db, sam, { month: '2026-10', tagId: tag.id })).toHaveLength(0)
  })

  it('cleans names', () => {
    expect(cleanTagName('  ##Summer   trip ')).toBe('Summer trip')
    expect(() => cleanTagName(' # ')).toThrow(/name/)
    expect(() => cleanTagName('x'.repeat(41))).toThrow(/40/)
  })
})
