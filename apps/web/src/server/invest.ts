import {
  allocation,
  isAssetClass,
  isHoldingCurrency,
  normalizeSymbol,
  parseDecimal,
  summarizePortfolio,
  addDecimals,
  minorToDecimal,
  subtractDecimals,
  takeOldestFirst,
  valueMinor,
  type AssetClass,
  cleanFundFacts,
  FundFactsError,
  type FundFacts,
  type Rates,
} from '@hearthside/core'
import type { Db, InstrumentRow, InvestmentAccountRow, MemberRow } from '@hearthside/db'
import { blindIndex, schema } from '@hearthside/db'
import { and, asc, desc, eq, inArray, isNull, or, sql, type SQL } from 'drizzle-orm'
import { cleanName } from './http'
import { canEdit } from './ledger'
import { audit, AuthError, type Tx } from './repo'

const {
  investmentAccounts,
  instruments,
  holdings,
  instrumentPrices,
  investmentTransactions,
  members,
} = schema

type Conn = Db | Tx

export type InvestmentVisibility = InvestmentAccountRow['visibility']
const VISIBILITIES: readonly InvestmentVisibility[] = ['household', 'private']

/** Investment accounts this member may see: shared ones, and private ones they added or hold. */
function visibleTo(member: MemberRow): SQL {
  return and(
    eq(investmentAccounts.householdId, member.householdId),
    or(
      eq(investmentAccounts.visibility, 'household'),
      eq(investmentAccounts.ownerId, member.id),
      eq(investmentAccounts.holderId, member.id),
    ),
  )!
}

/** The member an investment account belongs to. */
export function investmentHolder(a: Pick<InvestmentAccountRow, 'holderId' | 'ownerId'>): string {
  return a.holderId ?? a.ownerId
}

/** Whoever added the account, whoever holds it, or the household owner may change it. */
export function mayManage(
  member: Pick<MemberRow, 'id' | 'role'>,
  account: Pick<InvestmentAccountRow, 'holderId' | 'ownerId'>,
): boolean {
  if (!canEdit(member)) return false
  return member.role === 'owner' || account.ownerId === member.id || account.holderId === member.id
}

function assertManage(member: MemberRow, account: InvestmentAccountRow) {
  if (!mayManage(member, account))
    throw new AuthError('not_allowed', 'Only the person whose account this is can change it')
}

async function assertHolder(db: Conn, member: MemberRow, holderId: string) {
  const [row] = await db
    .select({ id: members.id })
    .from(members)
    .where(
      and(
        eq(members.id, holderId),
        eq(members.householdId, member.householdId),
        isNull(members.removedAt),
      ),
    )
  if (!row) throw new AuthError('not_found', 'That person isn’t in this home')
}

function checkVisibility(value: unknown): InvestmentVisibility {
  if (!VISIBILITIES.includes(value as InvestmentVisibility))
    throw new AuthError('not_allowed', 'Pick who can see it')
  return value as InvestmentVisibility
}

function checkCurrency(value: unknown): string {
  if (!isHoldingCurrency(value)) throw new AuthError('not_allowed', 'Pick a currency from the list')
  return value
}

function optionalText(value: unknown, max = 60): string | null {
  if (value === undefined || value === null || value === '') return null
  const text = cleanName(value, max)
  if (!text) throw new AuthError('not_allowed', `Keep it under ${max} characters`)
  return text
}

// ---------- Accounts ----------

export async function listInvestmentAccounts(db: Conn, member: MemberRow) {
  return db
    .select()
    .from(investmentAccounts)
    .where(visibleTo(member))
    .orderBy(asc(investmentAccounts.createdAt))
}

export async function getVisibleInvestmentAccount(db: Conn, member: MemberRow, id: string) {
  const [row] = await db
    .select()
    .from(investmentAccounts)
    .where(and(visibleTo(member), eq(investmentAccounts.id, id)))
  if (!row) throw new AuthError('not_found', 'That account isn’t here')
  return row
}

export interface InvestmentAccountInput {
  name: unknown
  provider?: unknown
  currency: unknown
  visibility: unknown
  /** Whose account it is, when that isn't the member adding it. */
  holderId?: unknown
}

export async function createInvestmentAccount(
  db: Conn,
  member: MemberRow,
  input: InvestmentAccountInput,
) {
  if (!canEdit(member)) throw new AuthError('not_allowed', 'Viewers can’t change data')
  const name = cleanName(input.name)
  if (!name) throw new AuthError('not_allowed', 'Give the account a name, up to 60 characters')
  const holderId = typeof input.holderId === 'string' && input.holderId ? input.holderId : null
  if (holderId && holderId !== member.id) await assertHolder(db, member, holderId)
  const [row] = await db
    .insert(investmentAccounts)
    .values({
      householdId: member.householdId,
      ownerId: member.id,
      holderId: holderId && holderId !== member.id ? holderId : null,
      name,
      provider: optionalText(input.provider),
      currency: checkCurrency(input.currency),
      visibility: checkVisibility(input.visibility),
    })
    .returning()
  await audit(db, {
    householdId: member.householdId,
    memberId: member.id,
    action: 'investment_account.created',
    detail: { accountId: row!.id },
  })
  return row!
}

export async function updateInvestmentAccount(
  db: Conn,
  member: MemberRow,
  id: string,
  input: InvestmentAccountInput,
) {
  const account = await getVisibleInvestmentAccount(db, member, id)
  assertManage(member, account)
  const name = cleanName(input.name)
  if (!name) throw new AuthError('not_allowed', 'Give the account a name, up to 60 characters')
  const holderId = typeof input.holderId === 'string' && input.holderId ? input.holderId : null
  if (holderId) await assertHolder(db, member, holderId)
  const [row] = await db
    .update(investmentAccounts)
    .set({
      name,
      provider: optionalText(input.provider),
      currency: checkCurrency(input.currency),
      visibility: checkVisibility(input.visibility),
      ...(holderId ? { holderId: holderId === account.ownerId ? null : holderId } : {}),
    })
    .where(eq(investmentAccounts.id, id))
    .returning()
  await audit(db, {
    householdId: member.householdId,
    memberId: member.id,
    action: 'investment_account.updated',
    detail: { accountId: id },
  })
  return row!
}

/** Removes the account and its holdings. */
export async function deleteInvestmentAccount(db: Conn, member: MemberRow, id: string) {
  const account = await getVisibleInvestmentAccount(db, member, id)
  assertManage(member, account)
  await db.delete(investmentAccounts).where(eq(investmentAccounts.id, id))
  await audit(db, {
    householdId: member.householdId,
    memberId: member.id,
    action: 'investment_account.deleted',
    detail: { accountId: id },
  })
}

// ---------- Instruments and holdings ----------

export type InstrumentKind = InstrumentRow['kind']

/** Plaintext behind instruments.symbol_key. */
export function instrumentKey(kind: InstrumentKind, symbol: string, currency: string): string {
  return `${kind}|${normalizeSymbol(symbol)}|${currency}`
}

export interface HoldingInput {
  kind: unknown
  /** Ticker or fund number. Ignored for cash, which uses the currency. */
  symbol?: unknown
  name?: unknown
  currency: unknown
  assetClass?: unknown
  units: unknown
  /** Price per unit in `currency`, when the member knows it. */
  price?: unknown
  /** Total paid, in `currency`. */
  cost?: unknown
  /** Price paid per unit, in `currency`; sets the total paid as units × this. */
  paid?: unknown
  /** When it was bought, YYYY-MM-DD; today when left out. Kept with the buy. */
  boughtOn?: unknown
}

interface CleanHolding {
  kind: InstrumentKind
  symbol: string
  name: string
  currency: string
  assetClass: AssetClass
  units: string
  price: string | null
  costMinor: number | null
  /** Price paid per unit, when given. */
  paid: string | null
}

export function cleanHolding(input: HoldingInput): CleanHolding {
  const kind = input.kind === 'cash' ? 'cash' : input.kind === 'security' ? 'security' : null
  if (!kind) throw new AuthError('not_allowed', 'Pick what kind of holding it is')
  const currency = checkCurrency(input.currency)
  const units = parseDecimal(input.units)
  if (!units) throw new AuthError('not_allowed', 'Enter how many units, like 12.5')
  const cost = input.cost === undefined || input.cost === '' ? null : parseDecimal(input.cost)
  if (cost === null && input.cost !== undefined && input.cost !== '')
    throw new AuthError('not_allowed', 'Enter what you paid as a number')
  const paid = input.paid === undefined || input.paid === '' ? null : parseDecimal(input.paid)
  if (paid === null && input.paid !== undefined && input.paid !== '')
    throw new AuthError('not_allowed', 'Enter what you paid per unit as a number')
  const costMinor =
    cost !== null ? valueMinor(cost, '1') : paid !== null ? valueMinor(units, paid) : null
  if (kind === 'cash')
    return {
      kind,
      symbol: currency,
      name: `Cash (${currency})`,
      currency,
      assetClass: 'cash',
      units,
      price: null,
      costMinor: null,
      paid: null,
    }
  const symbol = typeof input.symbol === 'string' ? normalizeSymbol(input.symbol) : ''
  if (!symbol || symbol.length > 20)
    throw new AuthError('not_allowed', 'Enter the ticker or fund number')
  // No name means "use what we know": the stored one, a looked-up one, or the ticker.
  const blank = input.name === undefined || (typeof input.name === 'string' && !input.name.trim())
  const name = blank ? '' : cleanName(input.name, 100)
  if (name === undefined)
    throw new AuthError('not_allowed', 'Give the holding a name, up to 100 characters')
  if (!isAssetClass(input.assetClass))
    throw new AuthError('not_allowed', 'Pick what kind of asset it is')
  const price = input.price === undefined || input.price === '' ? null : parseDecimal(input.price)
  if (price === null && input.price !== undefined && input.price !== '')
    throw new AuthError('not_allowed', 'Enter the price as a number')
  return {
    kind,
    symbol,
    name,
    currency,
    assetClass: input.assetClass,
    units,
    price,
    costMinor,
    paid,
  }
}

async function upsertInstrument(
  db: Conn,
  member: MemberRow,
  h: CleanHolding,
  /** Imports guess the name and asset type; don't overwrite what a member set. */
  keepExisting = false,
) {
  const symbolKey = blindIndex(instrumentKey(h.kind, h.symbol, h.currency))
  const [row] = await db
    .insert(instruments)
    .values({
      householdId: member.householdId,
      kind: h.kind,
      symbol: h.symbol,
      symbolKey,
      name: h.name || h.symbol,
      currency: h.currency,
      assetClass: h.assetClass,
    })
    .onConflictDoUpdate({
      target: [instruments.householdId, instruments.symbolKey],
      set: keepExisting
        ? { symbolKey: sql`excluded.symbol_key` }
        : { ...(h.name ? { name: h.name } : {}), assetClass: h.assetClass },
    })
    .returning()
  return row!
}

/**
 * Add a holding by hand, or change one. With `mode: 'add'` (the add form) a holding the account
 * already has grows by the new units and what was paid for them, so a second buy of the same
 * ticker adds to the first. With `mode: 'replace'` (the edit form) the units are set as typed.
 */
export async function saveHolding(
  db: Db,
  member: MemberRow,
  accountId: string,
  input: HoldingInput,
  now = new Date(),
  mode: 'add' | 'replace' = 'replace',
) {
  const account = await getVisibleInvestmentAccount(db, member, accountId)
  assertManage(member, account)
  const h = cleanHolding(input)
  const boughtOn = cleanBoughtOn(input.boughtOn, now)
  return db.transaction(async (tx) => {
    const instrument = await upsertInstrument(tx, member, h)
    const [existing] = await tx
      .select()
      .from(holdings)
      .where(and(eq(holdings.accountId, accountId), eq(holdings.instrumentId, instrument.id)))
      .for('update')
    let row: typeof existing
    if (!existing) {
      ;[row] = await tx
        .insert(holdings)
        .values({
          householdId: member.householdId,
          accountId,
          instrumentId: instrument.id,
          units: h.units,
          costMinor: h.costMinor,
          source: 'manual',
        })
        .returning()
    } else if (mode === 'add') {
      // What was paid in total stays known only when both parts are known.
      const added = h.costMinor
      const costMinor =
        existing.costMinor === null || added === null ? null : existing.costMinor + added
      ;[row] = await tx
        .update(holdings)
        .set({
          units: addDecimals(existing.units, h.units),
          costMinor,
          source: 'manual',
          updatedAt: now,
        })
        .where(eq(holdings.id, existing.id))
        .returning()
    } else {
      ;[row] = await tx
        .update(holdings)
        .set({
          units: h.units,
          // An empty "total paid" keeps what was there.
          ...(h.costMinor === null ? {} : { costMinor: h.costMinor }),
          source: 'manual',
          updatedAt: now,
        })
        .where(eq(holdings.id, existing.id))
        .returning()
    }
    // Each add with a price paid is kept as its own buy, so the holding can show every buy's gain.
    if (mode === 'add' && h.kind === 'security' && h.paid !== null)
      await tx.insert(investmentTransactions).values({
        householdId: member.householdId,
        accountId,
        instrumentId: instrument.id,
        kind: 'buy',
        occurredOn: boughtOn,
        units: h.units,
        amountMinor: -valueMinor(h.units, h.paid),
        currency: h.currency,
        source: 'manual',
      })
    // With no price yet (a symbol the quote source doesn't know), what was paid is the price.
    const price =
      h.price ??
      (mode === 'add' && h.paid !== null && !(await hasPrice(tx, instrument.id)) ? h.paid : null)
    if (price)
      await tx
        .insert(instrumentPrices)
        .values({ instrumentId: instrument.id, price, pricedAt: now, source: 'manual' })
    await audit(tx, {
      householdId: member.householdId,
      memberId: member.id,
      action: 'holding.saved',
      detail: { accountId, holdingId: row!.id, mode: existing ? mode : 'add' },
    })
    return row!
  })
}

function cleanBoughtOn(value: unknown, now: Date, what = 'bought'): string {
  const today = now.toISOString().slice(0, 10)
  if (value === undefined || value === '') return today
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
    Number.isNaN(Date.parse(`${value}T00:00:00Z`))
  )
    throw new AuthError('not_allowed', `Enter the date you ${what} it`)
  if (value > today) throw new AuthError('not_allowed', 'The date can’t be in the future')
  return value
}

async function hasPrice(db: Conn, instrumentId: string) {
  const [row] = await db
    .select({ id: instrumentPrices.id })
    .from(instrumentPrices)
    .where(eq(instrumentPrices.instrumentId, instrumentId))
    .limit(1)
  return !!row
}

/** One buy of a holding, with how it has done against the current price. */
export interface BuyView {
  id: string
  on: string
  /** Units of this buy still held, after sales (oldest buys are sold first). */
  units: string
  /** Units this buy started with. */
  boughtUnits: string
  /** Price paid per unit, exact decimal string. */
  paid: string
  /** What was paid for the units still held. */
  costMinor: number
  /** Value now, and gain against what was paid; null without a current price. */
  valueMinor: number | null
  gainMinor: number | null
  /** Gain as a fraction of what was paid, e.g. 0.12 for +12%. */
  gainRatio: number | null
}

/** One sale, or a move of units out of the account (no price). */
export interface SaleView {
  id: string
  on: string
  units: string
  /** Price per unit it sold at; null when the units were moved out without a sale. */
  price: string | null
  /** What the sale brought in, in the holding's currency; 0 for a move out. */
  amountMinor: number
}

type HoldingLots = Pick<HoldingView, 'accountId' | 'instrumentId' | 'units' | 'costMinor'>

/**
 * What is left of each buy after the sales so far, oldest first, plus any units no buy covers
 * (holdings from before buys were kept, imports, or edits). Sales take the oldest units first,
 * and the uncovered units count as the oldest.
 */
async function lotsNow(db: Conn, holding: HoldingLots) {
  const rows = await db
    .select()
    .from(investmentTransactions)
    .where(
      and(
        eq(investmentTransactions.accountId, holding.accountId),
        eq(investmentTransactions.instrumentId, holding.instrumentId),
        inArray(investmentTransactions.kind, ['buy', 'sell']),
      ),
    )
    .orderBy(asc(investmentTransactions.occurredOn), asc(investmentTransactions.createdAt))
  const buys = rows
    .filter((r) => r.kind === 'buy' && r.units)
    .map((r) => ({ id: r.id, on: r.occurredOn, units: r.units!, costMinor: -r.amountMinor }))
  const sales = rows
    .filter((r) => r.kind === 'sell' && r.units)
    .map((r): SaleView => ({
      id: r.id,
      on: r.occurredOn,
      units: r.units!,
      price: r.amountMinor > 0 ? unitPrice(r.amountMinor, r.units!) : null,
      amountMinor: r.amountMinor,
    }))
  const sold = sales.reduce((sum, x) => addDecimals(sum, x.units), '0')
  const tracked = buys.reduce((sum, b) => addDecimals(sum, b.units), '0')
  const earlier = subtractDecimals(addDecimals(holding.units, sold), tracked)
  const lots: { id: string; on: string; units: string; costMinor: number | null }[] = [
    ...(earlier && earlier !== '0' ? [{ id: '', on: '', units: earlier, costMinor: null }] : []),
    ...buys,
  ]
  const left = takeOldestFirst(lots, sold).left
  const kept = left.filter((l) => l.id !== '') as typeof buys
  const restUnits = left.find((l) => l.id === '')?.units ?? null
  const keptCost = kept.reduce((sum, b) => sum + b.costMinor, 0)
  const restCost =
    restUnits === null || holding.costMinor === null || holding.costMinor < keptCost
      ? null
      : holding.costMinor - keptCost
  return {
    /** False when the holding was edited below what its buys add up to; their costs don't fit. */
    fits: earlier !== null,
    buys: kept,
    bought: new Map(buys.map((b) => [b.id, b.units])),
    rest: restUnits === null ? null : { units: restUnits, costMinor: restCost },
    sales,
  }
}

/** The buys still held for a holding, newest first, the units no buy covers, and the sales. */
export async function holdingBuys(
  db: Conn,
  holding: HoldingLots & Pick<HoldingView, 'price'>,
): Promise<{
  buys: BuyView[]
  rest: { units: string; costMinor: number | null } | null
  sales: SaleView[]
}> {
  const lots = await lotsNow(db, holding)
  const buys = lots.buys
    .map((b): BuyView => {
      const boughtUnits = lots.bought.get(b.id)!
      const valueNow = holding.price === null ? null : valueMinor(b.units, holding.price)
      return {
        id: b.id,
        on: b.on,
        units: b.units,
        boughtUnits,
        paid: unitPrice(b.costMinor, b.units),
        costMinor: b.costMinor,
        valueMinor: valueNow,
        gainMinor: valueNow === null ? null : valueNow - b.costMinor,
        gainRatio: valueNow === null || b.costMinor <= 0 ? null : valueNow / b.costMinor - 1,
      }
    })
    .reverse()
  return { buys, rest: lots.rest, sales: [...lots.sales].reverse() }
}

/** Minor units ÷ units, as a decimal string with up to 4 places. */
function unitPrice(costMinor: number, units: string): string {
  const n = costMinor / 100 / Number(units)
  return parseDecimal(n.toFixed(4)) ?? '0'
}

export interface SaleInput {
  units: unknown
  /** Price per unit it sold at; empty when the units were moved out without selling. */
  price?: unknown
  /** YYYY-MM-DD; today when left out. */
  soldOn?: unknown
  /** Add what the sale brought in to the account's cash in the holding's currency. */
  toCash?: unknown
}

/**
 * Sell units of a holding, or move them out of the account. The sale is kept, the units go
 * down, and what was paid goes down by the cost of the units sold (oldest first). Selling every
 * unit closes the holding; its buys and sales stay on record.
 */
export async function sellHolding(
  db: Db,
  member: MemberRow,
  holdingId: string,
  input: SaleInput,
  now = new Date(),
): Promise<{ closed: boolean }> {
  const [found] = await db
    .select({ accountId: holdings.accountId })
    .from(holdings)
    .where(and(eq(holdings.id, holdingId), eq(holdings.householdId, member.householdId)))
  if (!found) throw new AuthError('not_found', 'That holding isn’t here')
  const account = await getVisibleInvestmentAccount(db, member, found.accountId)
  assertManage(member, account)
  const units = parseDecimal(input.units)
  if (!units || units === '0') throw new AuthError('not_allowed', 'Enter how many units, like 12.5')
  const blankPrice = input.price === undefined || input.price === ''
  const price = blankPrice ? null : parseDecimal(input.price)
  if (!blankPrice && price === null)
    throw new AuthError('not_allowed', 'Enter the price as a number')
  const soldOn = cleanBoughtOn(input.soldOn, now, 'sold')
  return db.transaction(async (tx) => {
    const [h] = await tx.select().from(holdings).where(eq(holdings.id, holdingId)).for('update')
    if (!h) throw new AuthError('not_found', 'That holding isn’t here')
    const [instrument] = await tx
      .select()
      .from(instruments)
      .where(eq(instruments.id, h.instrumentId))
    if (instrument!.kind !== 'security')
      throw new AuthError('not_allowed', 'Change cash by editing it, or add money in or out')
    const left = subtractDecimals(h.units, units)
    if (left === null)
      throw new AuthError('not_allowed', `You hold ${h.units} units, so you can sell up to that`)

    // What was paid for the units sold: oldest first, or the average when that isn't known.
    let costMinor: number | null = null
    if (h.costMinor !== null && left !== '0') {
      const lots = await lotsNow(tx, h)
      const taken = !lots.fits
        ? null
        : takeOldestFirst([...(lots.rest ? [lots.rest] : []), ...lots.buys], units).costMinor
      const average = Math.round((h.costMinor * Number(units)) / Number(h.units))
      costMinor = Math.max(0, h.costMinor - (taken ?? average))
    }

    const amountMinor = price === null ? 0 : valueMinor(units, price)
    await tx.insert(investmentTransactions).values({
      householdId: member.householdId,
      accountId: h.accountId,
      instrumentId: h.instrumentId,
      kind: 'sell',
      occurredOn: soldOn,
      units,
      amountMinor,
      currency: instrument!.currency,
      source: 'manual',
    })
    if (left === '0') await tx.delete(holdings).where(eq(holdings.id, h.id))
    else
      await tx
        .update(holdings)
        .set({ units: left, costMinor, updatedAt: now })
        .where(eq(holdings.id, h.id))

    if (input.toCash === true && amountMinor > 0) {
      const cash = await upsertInstrument(
        tx,
        member,
        cleanHolding({
          kind: 'cash',
          currency: instrument!.currency,
          units: minorToDecimal(amountMinor),
        }),
      )
      const [existing] = await tx
        .select()
        .from(holdings)
        .where(and(eq(holdings.accountId, h.accountId), eq(holdings.instrumentId, cash.id)))
        .for('update')
      if (existing)
        await tx
          .update(holdings)
          .set({ units: addDecimals(existing.units, minorToDecimal(amountMinor)), updatedAt: now })
          .where(eq(holdings.id, existing.id))
      else
        await tx.insert(holdings).values({
          householdId: member.householdId,
          accountId: h.accountId,
          instrumentId: cash.id,
          units: minorToDecimal(amountMinor),
          costMinor: null,
          source: 'manual',
        })
    }
    await audit(tx, {
      householdId: member.householdId,
      memberId: member.id,
      action: 'holding.sold',
      detail: { accountId: h.accountId, holdingId: h.id, closed: left === '0' },
    })
    return { closed: left === '0' }
  })
}

/**
 * Bring an account in line with a holdings file: add or update each row and, with
 * `removeMissing`, drop imported holdings the file no longer lists. Hand-added ones stay.
 */
export async function importHoldings(
  db: Db,
  member: MemberRow,
  accountId: string,
  rows: readonly Omit<HoldingInput, 'kind'>[],
  options: { removeMissing: boolean },
  now = new Date(),
) {
  const account = await getVisibleInvestmentAccount(db, member, accountId)
  assertManage(member, account)
  if (rows.length === 0 || rows.length > 500)
    throw new AuthError('not_allowed', 'A file can have 1 to 500 holdings')
  const clean = rows.map((r) => cleanHolding({ ...r, kind: 'security' }))
  return db.transaction(async (tx) => {
    const before = await tx
      .select({ id: holdings.id, instrumentId: holdings.instrumentId, source: holdings.source })
      .from(holdings)
      .where(eq(holdings.accountId, accountId))
    const seen = new Set<string>()
    let added = 0
    for (const h of clean) {
      const instrument = await upsertInstrument(tx, member, h, true)
      if (seen.has(instrument.id)) continue
      seen.add(instrument.id)
      if (!before.some((b) => b.instrumentId === instrument.id)) added++
      await tx
        .insert(holdings)
        .values({
          householdId: member.householdId,
          accountId,
          instrumentId: instrument.id,
          units: h.units,
          costMinor: h.costMinor,
          source: 'import',
        })
        .onConflictDoUpdate({
          target: [holdings.accountId, holdings.instrumentId],
          set: { units: h.units, source: 'import', updatedAt: now },
        })
      if (h.price)
        await tx
          .insert(instrumentPrices)
          .values({ instrumentId: instrument.id, price: h.price, pricedAt: now, source: 'import' })
    }
    const stale = options.removeMissing
      ? before.filter((b) => b.source === 'import' && !seen.has(b.instrumentId))
      : []
    if (stale.length)
      await tx.delete(holdings).where(
        inArray(
          holdings.id,
          stale.map((b) => b.id),
        ),
      )
    const result = { added, updated: seen.size - added, removed: stale.length }
    await audit(tx, {
      householdId: member.householdId,
      memberId: member.id,
      action: 'holdings.imported',
      detail: { accountId, ...result },
    })
    return result
  })
}

export async function removeHolding(db: Conn, member: MemberRow, holdingId: string) {
  const [row] = await db
    .select({ accountId: holdings.accountId, instrumentId: holdings.instrumentId })
    .from(holdings)
    .where(and(eq(holdings.id, holdingId), eq(holdings.householdId, member.householdId)))
  if (!row) throw new AuthError('not_found', 'That holding isn’t here')
  const account = await getVisibleInvestmentAccount(db, member, row.accountId)
  assertManage(member, account)
  await db.transaction(async (tx) => {
    await tx.delete(holdings).where(eq(holdings.id, holdingId))
    await tx
      .delete(investmentTransactions)
      .where(
        and(
          eq(investmentTransactions.accountId, row.accountId),
          eq(investmentTransactions.instrumentId, row.instrumentId),
          inArray(investmentTransactions.kind, ['buy', 'sell']),
        ),
      )
  })
  await audit(db, {
    householdId: member.householdId,
    memberId: member.id,
    action: 'holding.removed',
    detail: { accountId: row.accountId, holdingId },
  })
}

export interface HoldingView {
  id: string
  accountId: string
  instrumentId: string
  kind: InstrumentKind
  symbol: string
  name: string
  currency: string
  assetClass: AssetClass
  units: string
  costMinor: number | null
  /** Latest price per unit; '1' for cash; null when none is known yet. */
  price: string | null
  pricedAt: Date | null
  priceSource: 'manual' | 'market' | 'import' | null
  /** Value in `currency`, minor units; null without a price. */
  valueMinor: number | null
  /** Change since the last close, in `currency` minor units, for market prices. */
  changeMinor: number | null
  /** What the quote source last said about it (securities only). */
  quoteStatus: InstrumentRow['quoteStatus']
  checkedAt: Date | null
  updatedAt: Date
  quoteSymbol: string | null
  facts: FundFacts | null
}

/** Holdings in the accounts this member may see, with their latest prices. */
export async function listHoldings(
  db: Conn,
  member: MemberRow,
  accountIds?: readonly string[],
): Promise<HoldingView[]> {
  const ids = accountIds ?? (await listInvestmentAccounts(db, member)).map((a) => a.id)
  if (ids.length === 0) return []
  return loadHoldings(db, and(visibleTo(member), inArray(holdings.accountId, [...ids]))!)
}

/** Every holding in a household, whoever can see it. Only for household-wide bookkeeping. */
export async function householdHoldings(db: Conn, householdId: string): Promise<HoldingView[]> {
  return loadHoldings(db, eq(holdings.householdId, householdId))
}

async function loadHoldings(db: Conn, where: SQL): Promise<HoldingView[]> {
  const rows = await db
    .select({ holding: holdings, instrument: instruments })
    .from(holdings)
    .innerJoin(instruments, eq(instruments.id, holdings.instrumentId))
    .innerJoin(investmentAccounts, eq(investmentAccounts.id, holdings.accountId))
    .where(where)
  const prices = await latestPrices(
    db,
    rows.filter((r) => r.instrument.kind === 'security').map((r) => r.instrument.id),
  )
  return rows
    .map(({ holding: h, instrument: i }): HoldingView => {
      const p = i.kind === 'cash' ? { price: '1', pricedAt: null, source: null } : prices.get(i.id)
      const price = p?.price ?? null
      const value = price === null ? null : valueMinor(h.units, price)
      const change =
        value !== null && p?.source === 'market' && i.prevClose
          ? value - valueMinor(h.units, i.prevClose)
          : null
      return {
        id: h.id,
        accountId: h.accountId,
        instrumentId: i.id,
        kind: i.kind,
        symbol: i.symbol,
        name: i.name,
        currency: i.currency,
        assetClass: isAssetClass(i.assetClass) ? i.assetClass : 'other',
        units: h.units,
        costMinor: h.costMinor,
        price,
        pricedAt: p?.pricedAt ?? null,
        priceSource: p?.source ?? null,
        valueMinor: value,
        changeMinor: change,
        quoteStatus: i.quoteStatus,
        checkedAt: i.checkedAt,
        updatedAt: h.updatedAt,
        quoteSymbol: i.quoteSymbol,
        facts: i.facts ?? null,
      }
    })
    .sort((a, b) => (b.valueMinor ?? -1) - (a.valueMinor ?? -1) || a.name.localeCompare(b.name))
}

/**
 * Current price per instrument: the newest market price while the quote source knows the
 * instrument (a market close can be older than a price typed in since), else the newest of any.
 */
export async function latestPrices(db: Conn, instrumentIds: readonly string[]) {
  const map = new Map<
    string,
    { price: string; pricedAt: Date; source: 'manual' | 'market' | 'import' }
  >()
  if (instrumentIds.length === 0) return map
  const rows = await db
    .selectDistinctOn([instrumentPrices.instrumentId], {
      instrumentId: instrumentPrices.instrumentId,
      price: instrumentPrices.price,
      pricedAt: instrumentPrices.pricedAt,
      source: instrumentPrices.source,
    })
    .from(instrumentPrices)
    .innerJoin(instruments, eq(instruments.id, instrumentPrices.instrumentId))
    .where(inArray(instrumentPrices.instrumentId, [...new Set(instrumentIds)]))
    .orderBy(
      instrumentPrices.instrumentId,
      desc(sql`${instrumentPrices.source} = 'market' and ${instruments.quoteStatus} = 'ok'`),
      desc(instrumentPrices.pricedAt),
    )
  for (const r of rows)
    map.set(r.instrumentId, { price: r.price, pricedAt: r.pricedAt, source: r.source })
  return map
}

/** Everything the Invest tab shows, in the member's display currency. */
export async function portfolio(db: Conn, member: MemberRow, rates: Rates = new Map()) {
  const accounts = await listInvestmentAccounts(db, member)
  const list = await listHoldings(
    db,
    member,
    accounts.map((a) => a.id),
  )
  const summary = summarizePortfolio(list, member.displayCurrency, rates)
  return { accounts, holdings: list, summary, allocation: allocation(summary.byClass) }
}

/** One holding the member can see, with its account. */
export async function getHolding(db: Conn, member: MemberRow, holdingId: string) {
  const [holding] = await loadHoldings(db, and(visibleTo(member), eq(holdings.id, holdingId))!)
  if (!holding) throw new AuthError('not_found', 'That holding is gone')
  const account = await getVisibleInvestmentAccount(db, member, holding.accountId)
  return { holding, account }
}

/** Save the fund facts for a holding's instrument; whoever manages the account can. */
export async function saveFundFacts(
  db: Conn,
  member: MemberRow,
  holdingId: string,
  input: Parameters<typeof cleanFundFacts>[0],
): Promise<FundFacts> {
  const { holding, account } = await getHolding(db, member, holdingId)
  assertManage(member, account)
  if (holding.kind !== 'security') throw new AuthError('not_allowed', 'Cash has no fund facts')
  let facts: FundFacts
  try {
    facts = cleanFundFacts(input)
  } catch (err) {
    if (err instanceof FundFactsError) throw new AuthError('not_allowed', err.message)
    throw err
  }
  await db.update(instruments).set({ facts }).where(eq(instruments.id, holding.instrumentId))
  return facts
}
