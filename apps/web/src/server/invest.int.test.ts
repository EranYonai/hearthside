import { randomBytes } from 'node:crypto'
import { createDb, initEncryption, migrateDb } from '@hearthside/db'
import { sql as raw } from 'drizzle-orm'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  cleanHolding,
  createInvestmentAccount,
  getHolding,
  holdingBuys,
  deleteInvestmentAccount,
  getVisibleInvestmentAccount,
  importHoldings,
  listHoldings,
  listInvestmentAccounts,
  mayManage,
  portfolio,
  removeHolding,
  saveHolding,
  sellHolding,
  updateInvestmentAccount,
  type HoldingInput,
} from './invest'
import { acceptInvite, AuthError, createHousehold, createInvite, type NewPasskey } from './repo'

const url = process.env.TEST_DATABASE_URL
const client = url ? createDb(url, { max: 2 }) : undefined
const db = client?.db as NonNullable<typeof client>['db']

let n = 0
const passkey = (): NewPasskey => ({
  id: `invest-cred-${++n}`,
  publicKey: 'pk',
  counter: 0,
  transports: [],
  deviceType: 'singleDevice',
  backedUp: false,
  name: 'Phone',
})

async function home() {
  const { member: alex } = await createHousehold(db, {
    householdName: 'Our home',
    ownerName: 'Alex',
    passkey: passkey(),
  })
  const join = async (role: 'adult' | 'viewer', name: string) =>
    (
      await acceptInvite(db, {
        token: (await createInvite(db, alex, role)).token,
        name,
        passkey: passkey(),
      })
    ).member
  return { alex, sam: await join('adult', 'Sam'), robin: await join('viewer', 'Robin') }
}

// Synthetic instruments only.
const fund = {
  kind: 'security',
  symbol: ' tst1 ',
  name: 'Test World Index Fund',
  currency: 'USD',
  assetClass: 'global_stocks',
  units: '10.5',
  price: '100',
}

afterAll(async () => {
  await client?.sql.end()
})

describe.skipIf(!url)('investments (Postgres)', () => {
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

  it('keeps private accounts to their owner and holder', async () => {
    const { alex, sam, robin } = await home()
    const shared = await createInvestmentAccount(db, alex, {
      name: 'Shared savings',
      currency: 'ILS',
      visibility: 'household',
    })
    const mine = await createInvestmentAccount(db, sam, {
      name: 'Sam pension',
      provider: 'Some provider',
      currency: 'USD',
      visibility: 'private',
    })
    const forRobin = await createInvestmentAccount(db, alex, {
      name: 'Robin fund',
      currency: 'ILS',
      visibility: 'private',
      holderId: robin.id,
    })

    expect((await listInvestmentAccounts(db, alex)).map((a) => a.id)).toEqual([
      shared.id,
      forRobin.id,
    ])
    expect((await listInvestmentAccounts(db, sam)).map((a) => a.id)).toEqual([shared.id, mine.id])
    expect((await listInvestmentAccounts(db, robin)).map((a) => a.id)).toEqual([
      shared.id,
      forRobin.id,
    ])
    await expect(getVisibleInvestmentAccount(db, alex, mine.id)).rejects.toThrow(AuthError)
    expect(mine.provider).toBe('Some provider')
  })

  it('stores names, units and prices sealed', async () => {
    const { alex } = await home()
    const account = await createInvestmentAccount(db, alex, {
      name: 'Long term',
      currency: 'USD',
      visibility: 'household',
    })
    await saveHolding(db, alex, account.id, { ...fund, cost: '900' })
    const [stored] = (await db.execute(
      raw`select a.name, i.symbol, i.symbol_key, h.units, h.cost_minor, p.price
          from holdings h join instruments i on i.id = h.instrument_id
          join investment_accounts a on a.id = h.account_id
          join instrument_prices p on p.instrument_id = i.id`,
    )) as unknown as Record<string, string>[]
    for (const v of Object.values(stored!)) {
      expect(v).not.toMatch(/Long term|TST1|10\.5|90000|^100$/)
    }
  })

  it('adds, updates and removes holdings, and sums the portfolio', async () => {
    const { alex, sam, robin } = await home()
    const account = await createInvestmentAccount(db, alex, {
      name: 'Long term',
      currency: 'USD',
      visibility: 'household',
    })
    const first = await saveHolding(db, alex, account.id, fund)
    // Editing the same symbol replaces the units rather than adding a second row.
    const again = await saveHolding(
      db,
      alex,
      account.id,
      { ...fund, symbol: 'TST1', units: '12', price: '110' },
      new Date(Date.now() + 1000),
    )
    expect(again.id).toBe(first.id)
    await saveHolding(db, alex, account.id, { kind: 'cash', currency: 'ILS', units: '1,000' })
    await saveHolding(db, alex, account.id, {
      kind: 'security',
      symbol: 'NOPRICE',
      name: 'Unpriced bond fund',
      currency: 'ILS',
      assetClass: 'bonds',
      units: '3',
    })

    const list = await listHoldings(db, sam)
    expect(list.map((h) => [h.symbol, h.units, h.price, h.valueMinor])).toEqual([
      ['TST1', '12', '110', 132000],
      ['ILS', '1000', '1', 100000],
      ['NOPRICE', '3', null, null],
    ])
    expect(list[0]!.priceSource).toBe('manual')

    const p = await portfolio(db, { ...alex, displayCurrency: 'ILS' }, new Map([['USD/ILS', 3.5]]))
    expect(p.summary.totalMinor).toBe(132000 * 3.5 + 100000)
    expect(p.summary.unpriced).toBe(1)
    expect(p.allocation.map((s) => [s.slug, s.percent])).toEqual([
      ['global_stocks', 82],
      ['cash', 18],
    ])
    const noRate = await portfolio(db, { ...alex, displayCurrency: 'ILS' })
    expect(noRate.summary.unconverted).toEqual({ USD: 132000 })

    // Viewers look; adults who don't hold the account can't change it.
    await expect(saveHolding(db, robin, account.id, fund)).rejects.toThrow(AuthError)
    await expect(saveHolding(db, sam, account.id, fund)).rejects.toThrow(AuthError)
    await expect(removeHolding(db, sam, first.id)).rejects.toThrow(AuthError)

    await removeHolding(db, alex, first.id)
    expect((await listHoldings(db, alex)).map((h) => h.symbol)).toEqual(['ILS', 'NOPRICE'])
    await expect(removeHolding(db, alex, first.id)).rejects.toThrow(AuthError)
  })

  it('adds a second buy of the same symbol to the holding instead of replacing it', async () => {
    const { alex } = await home()
    const account = await createInvestmentAccount(db, alex, {
      name: 'Long term',
      currency: 'USD',
      visibility: 'household',
    })
    const add = (input: HoldingInput) => saveHolding(db, alex, account.id, input, new Date(), 'add')
    const first = await add({ ...fund, cost: '1000' })
    const second = await add({ ...fund, units: '4.75', cost: '520.5' })
    expect(second.id).toBe(first.id)
    expect(second.units).toBe('15.25')
    expect(second.costMinor).toBe(152050)
    expect((await listHoldings(db, alex)).map((h) => [h.symbol, h.units])).toEqual([
      ['TST1', '15.25'],
    ])

    // A buy without what was paid leaves the total unknown rather than wrong.
    const third = await add({ ...fund, units: '1' })
    expect([third.units, third.costMinor]).toEqual(['16.25', null])

    // Cash adds up too.
    await add({ kind: 'cash', currency: 'USD', units: '100' })
    const cash = await add({ kind: 'cash', currency: 'USD', units: '50.5' })
    expect(cash.units).toBe('150.5')

    // Editing still sets the units as typed.
    const edited = await saveHolding(
      db,
      alex,
      account.id,
      { ...fund, units: '20', cost: '2000' },
      new Date(),
      'replace',
    )
    expect([edited.units, edited.costMinor]).toEqual(['20', 200000])
  })

  it('keeps each buy with its price and shows how each one has done', async () => {
    const { alex } = await home()
    const account = await createInvestmentAccount(db, alex, {
      name: 'Long term',
      currency: 'USD',
      visibility: 'household',
    })
    const now = new Date('2026-06-01T10:00:00Z')
    const add = (input: HoldingInput) => saveHolding(db, alex, account.id, input, now, 'add')
    const base = {
      kind: 'security',
      symbol: 'TST1',
      name: '',
      currency: 'USD',
      assetClass: 'global_stocks',
    }
    // No name: the ticker stands in. The price paid is the price until a live one arrives.
    const first = await add({ ...base, units: '10', paid: '50', boughtOn: '2026-03-03' })
    await add({ ...base, name: 'Test Fund', units: '5', paid: '65', boughtOn: '2026-05-12' })
    const { holding } = await getHolding(db, alex, first.id)
    expect([holding.name, holding.units, holding.costMinor, holding.price]).toEqual([
      'Test Fund',
      '15',
      82500,
      '50',
    ])

    const { buys, rest } = await holdingBuys(db, holding)
    expect(rest).toBeNull()
    expect(buys.map((b) => [b.on, b.units, b.paid, b.costMinor, b.gainMinor])).toEqual([
      ['2026-05-12', '5', '65', 32500, -7500],
      ['2026-03-03', '10', '50', 50000, 0],
    ])
    expect(buys[0]!.gainRatio).toBeCloseTo(50 / 65 - 1, 10)

    // Units from before buys were kept show as one "earlier" line.
    const edited = await saveHolding(
      db,
      alex,
      account.id,
      { ...base, units: '20', cost: '1000' },
      now,
      'replace',
    )
    const after = await holdingBuys(db, (await getHolding(db, alex, edited.id)).holding)
    expect(after.rest).toEqual({ units: '5', costMinor: 17500 })

    await expect(add({ ...base, units: '1', paid: '1', boughtOn: '2026-07-01' })).rejects.toThrow(
      AuthError,
    )
    await expect(add({ ...base, units: '1', paid: 'abc' })).rejects.toThrow(AuthError)

    // Removing the holding removes its buys.
    await removeHolding(db, alex, first.id)
    const [count] = (await db.execute(
      raw`select count(*)::int as n from investment_transactions where account_id = ${account.id}`,
    )) as unknown as { n: number }[]
    expect(count!.n).toBe(0)
  })

  it('sells units oldest first, keeps each sale and adds the money to cash', async () => {
    const { alex, robin } = await home()
    const account = await createInvestmentAccount(db, alex, {
      name: 'Long term',
      currency: 'USD',
      visibility: 'household',
    })
    const now = new Date('2026-06-01T10:00:00Z')
    const base = {
      kind: 'security',
      symbol: 'TST1',
      name: 'Test Fund',
      currency: 'USD',
      assetClass: 'global_stocks',
    }
    const add = (input: Omit<HoldingInput, 'kind' | 'currency'>) =>
      saveHolding(db, alex, account.id, { ...base, ...input }, now, 'add')
    const held = await add({ units: '10', paid: '50', boughtOn: '2026-03-03' })
    await add({ units: '5', paid: '65', boughtOn: '2026-05-12' })

    // 12 units go: all of the first buy and 2 of the second.
    expect(
      await sellHolding(
        db,
        alex,
        held.id,
        { units: '12', price: '70', soldOn: '2026-05-20', toCash: true },
        now,
      ),
    ).toEqual({ closed: false })
    const { holding } = await getHolding(db, alex, held.id)
    expect([holding.units, holding.costMinor]).toEqual(['3', 19500])
    const lots = await holdingBuys(db, holding)
    expect(lots.rest).toBeNull()
    expect(lots.buys.map((b) => [b.on, b.units, b.boughtUnits, b.paid, b.costMinor])).toEqual([
      ['2026-05-12', '3', '5', '65', 19500],
    ])
    expect(lots.sales.map((x) => [x.on, x.units, x.price, x.amountMinor])).toEqual([
      ['2026-05-20', '12', '70', 84000],
    ])
    const cash = (await listHoldings(db, alex)).find((h) => h.kind === 'cash')
    expect([cash?.units, cash?.currency]).toEqual(['840', 'USD'])

    // More than held, junk, future dates and viewers are refused.
    const sell = (input: Parameters<typeof sellHolding>[3]) =>
      sellHolding(db, alex, held.id, input, now)
    await expect(sell({ units: '4' })).rejects.toThrow(AuthError)
    await expect(sell({ units: '0' })).rejects.toThrow(AuthError)
    await expect(sell({ units: '1', price: 'abc' })).rejects.toThrow(AuthError)
    await expect(sell({ units: '1', soldOn: '2026-07-01' })).rejects.toThrow(AuthError)
    await expect(sellHolding(db, robin, held.id, { units: '1' }, now)).rejects.toThrow(AuthError)
    await expect(sellHolding(db, alex, cash!.id, { units: '1' }, now)).rejects.toThrow(AuthError)

    // Moving the rest out closes the holding; the sales stay on record and the cash is untouched.
    expect(await sell({ units: '3' })).toEqual({ closed: true })
    await expect(getHolding(db, alex, held.id)).rejects.toThrow(AuthError)
    const [sales] = (await db.execute(
      raw`select count(*)::int as n from investment_transactions where account_id = ${account.id} and kind = 'sell'`,
    )) as unknown as { n: number }[]
    expect(sales!.n).toBe(2)
    expect((await listHoldings(db, alex)).map((h) => h.units)).toEqual(['840'])

    // Buying it again starts fresh: the old buys were all sold.
    const again = await add({ units: '2', paid: '80', boughtOn: '2026-05-30' })
    const fresh = await holdingBuys(db, (await getHolding(db, alex, again.id)).holding)
    expect(fresh.rest).toBeNull()
    expect(fresh.buys.map((b) => [b.units, b.paid])).toEqual([['2', '80']])
  })

  it("sells units the buys don't cover first, at the average when their cost isn't known", async () => {
    const { alex } = await home()
    const account = await createInvestmentAccount(db, alex, {
      name: 'Old',
      currency: 'USD',
      visibility: 'household',
    })
    const now = new Date('2026-06-01T10:00:00Z')
    // An edit with no total paid: 10 units, cost unknown, then one buy of 5.
    const held = await saveHolding(db, alex, account.id, { ...fund, units: '10' }, now, 'replace')
    await saveHolding(
      db,
      alex,
      account.id,
      { ...fund, price: undefined, units: '5', paid: '20', boughtOn: '2026-05-01' },
      now,
      'add',
    )
    await sellHolding(db, alex, held.id, { units: '4', price: '30' }, now)
    const { holding } = await getHolding(db, alex, held.id)
    expect([holding.units, holding.costMinor]).toEqual(['11', null])
    const lots = await holdingBuys(db, holding)
    expect(lots.rest).toEqual({ units: '6', costMinor: null })
    expect(lots.buys.map((b) => b.units)).toEqual(['5'])
  })

  it('charges the average cost when an edit left fewer units than the buys', async () => {
    const { alex } = await home()
    const account = await createInvestmentAccount(db, alex, {
      name: 'Edited',
      currency: 'USD',
      visibility: 'household',
    })
    const now = new Date('2026-06-01T10:00:00Z')
    const base = { ...fund, price: undefined }
    const held = await saveHolding(
      db,
      alex,
      account.id,
      { ...base, units: '10', paid: '50', boughtOn: '2026-05-01' },
      now,
      'add',
    )
    // Edited down to 5 units, keeping the $500 paid: each unit now cost $100.
    await saveHolding(db, alex, account.id, { ...base, units: '5' }, now, 'replace')
    await sellHolding(db, alex, held.id, { units: '1', price: '120' }, now)
    const { holding } = await getHolding(db, alex, held.id)
    expect([holding.units, holding.costMinor]).toEqual(['4', 40000])
  })

  it('lets the owner or holder edit and delete an account', async () => {
    const { alex, sam, robin } = await home()
    const account = await createInvestmentAccount(db, sam, {
      name: 'Sam fund',
      currency: 'ILS',
      visibility: 'household',
    })
    expect(mayManage(sam, account)).toBe(true)
    expect(mayManage(alex, account)).toBe(true) // household owner
    expect(mayManage(robin, account)).toBe(false)

    const updated = await updateInvestmentAccount(db, sam, account.id, {
      name: 'Renamed',
      currency: 'EUR',
      visibility: 'private',
      holderId: alex.id,
    })
    expect(updated).toMatchObject({ name: 'Renamed', currency: 'EUR', holderId: alex.id })
    await expect(
      updateInvestmentAccount(db, robin, account.id, {
        name: 'x',
        currency: 'ILS',
        visibility: 'household',
      }),
    ).rejects.toThrow(AuthError)
    await expect(
      createInvestmentAccount(db, robin, { name: 'x', currency: 'ILS', visibility: 'household' }),
    ).rejects.toThrow(AuthError)
    await expect(
      createInvestmentAccount(db, sam, {
        name: 'x',
        currency: 'ILS',
        visibility: 'household',
        holderId: '00000000-0000-0000-0000-000000000000',
      }),
    ).rejects.toThrow(AuthError)

    await saveHolding(db, sam, account.id, { kind: 'cash', currency: 'EUR', units: '5' })
    await deleteInvestmentAccount(db, sam, account.id)
    expect(await listInvestmentAccounts(db, sam)).toEqual([])
    expect(await listHoldings(db, sam)).toEqual([])
  })
})

describe.skipIf(!url)('holdings import (Postgres)', () => {
  it('adds, updates and removes imported holdings, keeping hand-added ones', async () => {
    await db.execute(raw`truncate households, audit_log, auth_challenges cascade`)
    const { alex, sam } = await home()
    const account = await createInvestmentAccount(db, alex, {
      name: 'Imported',
      currency: 'ILS',
      visibility: 'household',
    })
    await saveHolding(db, alex, account.id, { kind: 'cash', currency: 'ILS', units: '100' })
    // A member's own name and asset type for a symbol survive later imports.
    await saveHolding(db, alex, account.id, {
      kind: 'security',
      symbol: '1111111',
      name: 'My name for it',
      currency: 'ILS',
      assetClass: 'bonds',
      units: '1',
    })
    const row = (symbol: string, units: string, price: string | null = '10') => ({
      symbol,
      name: `Fund ${symbol}`,
      units,
      price: price ?? undefined,
      currency: 'ILS',
      assetClass: 'local_stocks',
    })

    expect(
      await importHoldings(db, alex, account.id, [row('1111111', '5'), row('2222222', '7')], {
        removeMissing: true,
      }),
    ).toEqual({ added: 1, updated: 1, removed: 0 })
    expect(
      await importHoldings(db, alex, account.id, [row('2222222', '8', null)], {
        removeMissing: true,
      }),
    ).toEqual({ added: 0, updated: 1, removed: 1 })

    const list = await listHoldings(db, alex)
    expect(list.map((h) => [h.symbol, h.units, h.price])).toEqual([
      ['ILS', '100', '1'],
      ['2222222', '8', '10'],
    ])
    await importHoldings(db, alex, account.id, [row('1111111', '2')], { removeMissing: false })
    const again = await listHoldings(db, alex)
    expect(again.find((h) => h.symbol === '1111111')).toMatchObject({
      name: 'My name for it',
      assetClass: 'bonds',
    })
    expect(again).toHaveLength(3)

    await expect(
      importHoldings(db, sam, account.id, [row('3', '1')], { removeMissing: false }),
    ).rejects.toThrow(AuthError)
    await expect(
      importHoldings(db, alex, account.id, [], { removeMissing: false }),
    ).rejects.toThrow(AuthError)
    await expect(
      importHoldings(db, alex, account.id, [{ ...row('4', '1'), units: 'x' }], {
        removeMissing: false,
      }),
    ).rejects.toThrow(AuthError)
  })
})

describe('cleanHolding', () => {
  it('validates what the member typed', () => {
    expect(cleanHolding({ ...fund, cost: '1,050.5' })).toMatchObject({
      symbol: 'TST1',
      units: '10.5',
      price: '100',
      costMinor: 105050,
    })
    expect(cleanHolding({ kind: 'cash', currency: 'USD', units: '3' })).toMatchObject({
      symbol: 'USD',
      assetClass: 'cash',
      price: null,
    })
    const bad: Record<string, unknown>[] = [
      { kind: 'crypto' },
      { currency: 'XYZ' },
      { units: '-1' },
      { symbol: '' },
      { name: 'x'.repeat(101) },
      { paid: 'abc' },
      { assetClass: 'crypto' },
      { price: 'abc' },
      { cost: 'abc' },
    ]
    for (const b of bad) expect(() => cleanHolding({ ...fund, ...b } as never)).toThrow(AuthError)
  })
})
