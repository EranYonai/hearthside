import { sql } from 'drizzle-orm'
import {
  type AnyPgColumn,
  bigserial,
  boolean,
  check,
  customType,
  date,
  index,
  integer,
  pgTable,
  real,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'

import { decrypt, encrypt } from './crypto'

/**
 * Private values are sealed by the app before they reach Postgres (see crypto.ts), so a dump
 * or a stray query shows ciphertext only. The column name is bound into each value. Encrypted
 * columns can't be searched, sorted or summed in SQL; do that after reading. Exact matches go
 * through a separate keyed-hash column (blindIndex).
 */
function encrypted<T>(column: string, encode: (v: T) => string, decode: (s: string) => T) {
  return (table: string) =>
    customType<{ data: T; driverData: string }>({
      dataType: () => 'text',
      toDriver: (value) => encrypt(encode(value), `${table}.${column}`),
      fromDriver: (value) => decode(decrypt(value, `${table}.${column}`)),
    })(column)
}

const encText = (table: string, column: string) => encrypted<string>(column, String, String)(table)
const encInt = (table: string, column: string) =>
  encrypted<number>(
    column,
    (n) => {
      if (!Number.isSafeInteger(n)) throw new TypeError(`${column} must be a whole number`)
      return String(n)
    },
    Number,
  )(table)
const encJson = <T>(table: string, column: string) =>
  encrypted<T>(
    column,
    (v) => JSON.stringify(v),
    (s) => JSON.parse(s) as T,
  )(table)

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
const ts = (name: string) => timestamp(name, { withTimezone: true })

/** A home. One server can hold many; every private row belongs to one. */
export const households = pgTable('households', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: encText('households', 'name').notNull(),
  /** Investing preferences: target split, emergency months, check-up on or off. */
  investSettings: encJson<{
    stocksTarget?: number
    emergencyMonths?: number
    checkupOn?: boolean
  }>('households', 'invest_settings'),
  /** Public age key derived from the owner's passkey; backups are also encrypted to it. */
  backupRecipient: text('backup_recipient'),
  /** The passkey (credential id, base64url) that derives it. */
  backupCredentialId: text('backup_credential_id'),
  createdAt: createdAt(),
})

export const members = pgTable(
  'members',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    name: encText('members', 'name').notNull(),
    role: text('role', { enum: ['owner', 'adult', 'viewer'] }).notNull(),
    /** ISO 4217 code amounts are shown in. */
    displayCurrency: text('display_currency').notNull().default('ILS'),
    /** Set when the member finishes or skips the welcome steps. */
    onboardedAt: ts('onboarded_at'),
    /** Set when the owner lets an invited member in. Until then they see nothing. */
    approvedAt: ts('approved_at'),
    /** Runs this server: sees invite requests from the public page. */
    serverAdmin: boolean('server_admin').notNull().default(false),
    createdAt: createdAt(),
    removedAt: ts('removed_at'),
  },
  (t) => [
    index('members_household_idx').on(t.householdId),
    check('members_role_check', sql`${t.role} in ('owner', 'adult', 'viewer')`),
  ],
)

export const passkeys = pgTable(
  'passkeys',
  {
    /** Credential id, base64url. */
    id: text('id').primaryKey(),
    memberId: uuid('member_id')
      .notNull()
      .references(() => members.id, { onDelete: 'cascade' }),
    /** COSE public key, base64url. */
    publicKey: text('public_key').notNull(),
    counter: integer('counter').notNull().default(0),
    transports: text('transports')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    deviceType: text('device_type').notNull(),
    backedUp: boolean('backed_up').notNull(),
    name: encText('passkeys', 'name').notNull(),
    createdAt: createdAt(),
    lastUsedAt: ts('last_used_at'),
  },
  (t) => [index('passkeys_member_idx').on(t.memberId)],
)

export const sessions = pgTable(
  'sessions',
  {
    /** SHA-256 of the cookie token, hex. The token itself is never stored. */
    id: text('id').primaryKey(),
    memberId: uuid('member_id')
      .notNull()
      .references(() => members.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
    lastSeenAt: ts('last_seen_at').notNull().defaultNow(),
    expiresAt: ts('expires_at').notNull(),
    /** Signed in with a recovery code: must add a passkey. */
    viaRecovery: boolean('via_recovery').notNull().default(false),
  },
  (t) => [index('sessions_member_idx').on(t.memberId)],
)

export const invites = pgTable(
  'invites',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull(),
    role: text('role', { enum: ['adult', 'viewer'] }).notNull(),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => members.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
    expiresAt: ts('expires_at').notNull(),
    usedAt: ts('used_at'),
    usedBy: uuid('used_by').references(() => members.id, { onDelete: 'set null' }),
    revokedAt: ts('revoked_at'),
  },
  (t) => [uniqueIndex('invites_token_idx').on(t.tokenHash)],
)

/** "Invite a friend": a single-use link that lets someone create their own, separate home. */
export const appInvites = pgTable(
  'app_invites',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tokenHash: text('token_hash').notNull(),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => members.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
    expiresAt: ts('expires_at').notNull(),
    usedAt: ts('used_at'),
    /** The home created with it. */
    usedFor: uuid('used_for').references(() => households.id, { onDelete: 'set null' }),
    revokedAt: ts('revoked_at'),
  },
  (t) => [
    uniqueIndex('app_invites_token_idx').on(t.tokenHash),
    index('app_invites_created_by_idx').on(t.createdBy),
  ],
)

/** "Request an invite" from the public page. */
export const inviteRequests = pgTable(
  'invite_requests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    email: encText('invite_requests', 'email').notNull(),
    /** blindIndex(lowercased email), so one address asks once. */
    emailKey: text('email_key').notNull(),
    createdAt: createdAt(),
    handledAt: ts('handled_at'),
  },
  (t) => [uniqueIndex('invite_requests_email_idx').on(t.emailKey)],
)

export const recoveryCodes = pgTable(
  'recovery_codes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    memberId: uuid('member_id')
      .notNull()
      .references(() => members.id, { onDelete: 'cascade' }),
    codeHash: text('code_hash').notNull(),
    createdAt: createdAt(),
    usedAt: ts('used_at'),
  },
  (t) => [uniqueIndex('recovery_codes_hash_idx').on(t.codeHash)],
)

/** Short-lived WebAuthn challenges, keyed by an httpOnly cookie. */
export const authChallenges = pgTable('auth_challenges', {
  id: text('id').primaryKey(),
  challenge: text('challenge').notNull(),
  purpose: text('purpose', {
    enum: ['setup', 'login', 'invite', 'join', 'add-passkey'],
  }).notNull(),
  payload: encJson<Record<string, unknown>>('auth_challenges', 'payload').notNull(),
  expiresAt: ts('expires_at').notNull(),
})

/** Append-only. */
export const auditLog = pgTable(
  'audit_log',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    householdId: uuid('household_id').references(() => households.id, { onDelete: 'cascade' }),
    memberId: uuid('member_id').references(() => members.id, { onDelete: 'set null' }),
    action: text('action').notNull(),
    detail: encJson<Record<string, unknown>>('audit_log', 'detail').notNull(),
    ip: encText('audit_log', 'ip'),
    /** blindIndex(ip), for rate limits. */
    ipHash: text('ip_hash'),
    createdAt: createdAt(),
  },
  (t) => [index('audit_log_action_time_idx').on(t.action, t.createdAt)],
)

export const accounts = pgTable(
  'accounts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => members.id, { onDelete: 'cascade' }),
    /** The member who holds the card or account; null means the owner. */
    holderId: uuid('holder_id').references(() => members.id, { onDelete: 'set null' }),
    name: encText('accounts', 'name').notNull(),
    kind: text('kind', { enum: ['card', 'bank', 'other'] }).notNull(),
    /** Where statements come from (see PROVIDERS in core); null when unknown. */
    provider: encText('accounts', 'provider'),
    /** Card network for card styling, e.g. visa or mastercard. */
    network: encText('accounts', 'network'),
    /** Last four digits of the card or account number. Matched after reading. */
    last4: encText('accounts', 'last4'),
    /** The person's own card color (#RRGGBB); null uses the provider's color. */
    color: encText('accounts', 'color'),
    /** Bank accounts: the latest known balance, from a statement or typed in. */
    balanceMinor: encInt('accounts', 'balance_minor'),
    /** The day that balance is from. */
    balanceOn: date('balance_on', { mode: 'string' }),
    balanceSource: text('balance_source', { enum: ['statement', 'manual'] }),
    /** household: everyone sees it; private: only the owner. */
    visibility: text('visibility', { enum: ['household', 'private'] })
      .notNull()
      .default('household'),
    createdAt: createdAt(),
  },
  (t) => [
    index('accounts_household_idx').on(t.householdId),
    check('accounts_kind_check', sql`${t.kind} in ('card', 'bank', 'other')`),
    check('accounts_visibility_check', sql`${t.visibility} in ('household', 'private')`),
  ],
)

export const importBatches = pgTable(
  'import_batches',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    memberId: uuid('member_id')
      .notNull()
      .references(() => members.id, { onDelete: 'cascade' }),
    fileName: encText('import_batches', 'file_name').notNull(),
    /** blindIndex(SHA-256 of the file), to warn about uploading the same file twice. */
    fileHash: text('file_hash').notNull(),
    added: integer('added').notNull(),
    duplicates: integer('duplicates').notNull(),
    skipped: integer('skipped').notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('import_batches_account_idx').on(t.accountId)],
)

export const transactions = pgTable(
  'transactions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    batchId: uuid('batch_id').references(() => importBatches.id, { onDelete: 'cascade' }),
    occurredOn: date('occurred_on', { mode: 'string' }).notNull(),
    postedOn: date('posted_on', { mode: 'string' }),
    description: encText('transactions', 'description').notNull(),
    /** blindIndex(normalizeDescription(description)), for category rules. */
    descriptionKey: text('description_key').notNull(),
    /** Integer minor units; negative is money out. */
    amountMinor: encInt('transactions', 'amount_minor').notNull(),
    currency: text('currency').notNull().default('ILS'),
    originalMinor: encInt('transactions', 'original_minor'),
    originalCurrency: text('original_currency'),
    installmentN: smallint('installment_n'),
    installmentTotal: smallint('installment_total'),
    reference: encText('transactions', 'reference'),
    notes: encText('transactions', 'notes'),
    category: text('category'),
    /** rule: an "always use this" rule; manual: someone picked it; auto: the categorizer. */
    categorySource: text('category_source', { enum: ['rule', 'manual', 'auto'] }),
    /** For auto: history, keyword or model. */
    categoryVia: text('category_via'),
    /** For auto: 0..1. */
    categoryConfidence: real('category_confidence'),
    /** When the categorizer (with the model) last looked at it. null means it is waiting. */
    categoryCheckedAt: timestamp('category_checked_at', { withTimezone: true }),
    /** Worth a second look: fee, spike or model. See core's AlertReason. */
    alert: text('alert', { enum: ['fee', 'spike', 'model'] }),
    alertConfidence: real('alert_confidence'),
    /** When alerts were last checked with the model. null means waiting. */
    alertCheckedAt: timestamp('alert_checked_at', { withTimezone: true }),
    /** Someone looked and said it's fine. */
    alertDismissedAt: timestamp('alert_dismissed_at', { withTimezone: true }),
    /**
     * Bank rows only: this row pays a card bill. amount: it pays what a card bill adds up to;
     * name: its description names a card company. Kept up to date by linkCardBills.
     */
    cardBill: text('card_bill', { enum: ['amount', 'name'] }),
    /** The card account it pays, when that is a single one. */
    cardBillAccountId: uuid('card_bill_account_id').references(() => accounts.id, {
      onDelete: 'set null',
    }),
    /** What the card statements say the bill is (negative), to compare with what was paid. */
    cardBillExpectedMinor: encInt('transactions', 'card_bill_expected_minor'),
    /** Bank rows only: a payment towards this loan. Kept up to date by linkLoansAndRent. */
    loanId: uuid('loan_id').references((): AnyPgColumn => loans.id, { onDelete: 'set null' }),
    /** Bank rows only: rent received for this property. Kept up to date by linkLoansAndRent. */
    rentPropertyId: uuid('rent_property_id').references((): AnyPgColumn => properties.id, {
      onDelete: 'set null',
    }),
    /** blindIndex(SHA-256 of the duplicate key from the parser). */
    dedupKey: text('dedup_key').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('transactions_dedup_idx').on(t.accountId, t.dedupKey),
    index('transactions_household_date_idx').on(t.householdId, t.occurredOn),
    index('transactions_batch_idx').on(t.batchId),
    index('transactions_description_idx').on(t.householdId, t.descriptionKey),
    index('transactions_alert_pending_idx')
      .on(t.householdId)
      .where(sql`${t.alertCheckedAt} is null`),
    index('transactions_uncategorized_idx')
      .on(t.householdId)
      .where(sql`${t.category} is null and ${t.categoryCheckedAt} is null`),
    check('transactions_card_bill_check', sql`${t.cardBill} in ('amount', 'name')`),
    index('transactions_loan_idx').on(t.loanId),
    index('transactions_rent_idx').on(t.rentPropertyId),
  ],
)

/**
 * Rows a member took out of an import. Later imports of the same rows leave them out too,
 * until someone puts them back.
 */
export const importExclusions = pgTable(
  'import_exclusions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    /** Same keyed hash as transactions.dedup_key. */
    dedupKey: text('dedup_key').notNull(),
    createdBy: uuid('created_by').references(() => members.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('import_exclusions_dedup_idx').on(t.accountId, t.dedupKey)],
)

/**
 * Free-form labels that sit next to categories, e.g. a trip. A transaction can carry several.
 * Names are the household's own text, so they are sealed; name_key keeps them unique.
 */
export const tags = pgTable(
  'tags',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    name: encText('tags', 'name').notNull(),
    /** blindIndex(lowercased name). */
    nameKey: text('name_key').notNull(),
    createdBy: uuid('created_by').references(() => members.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('tags_name_idx').on(t.householdId, t.nameKey)],
)

export const transactionTags = pgTable(
  'transaction_tags',
  {
    transactionId: uuid('transaction_id')
      .notNull()
      .references(() => transactions.id, { onDelete: 'cascade' }),
    tagId: uuid('tag_id')
      .notNull()
      .references(() => tags.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.transactionId, t.tagId] }),
    index('transaction_tags_tag_idx').on(t.tagId),
  ],
)

/** "Always file this description under that category." */
export const categoryRules = pgTable(
  'category_rules',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    /** Same keyed hash as transactions.description_key. */
    match: text('match').notNull(),
    category: text('category').notNull(),
    createdBy: uuid('created_by').references(() => members.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('category_rules_match_idx').on(t.householdId, t.match)],
)

/** "This isn't a fixed cost": payees a household took off the fixed costs list. */
export const recurringDismissals = pgTable(
  'recurring_dismissals',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    /** Same keyed hash as transactions.description_key. */
    payeeKey: text('payee_key').notNull(),
    createdBy: uuid('created_by').references(() => members.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('recurring_dismissals_payee_idx').on(t.householdId, t.payeeKey)],
)

/** A monthly spending limit for one category, shared by the household. */
export const budgets = pgTable(
  'budgets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    /** Category slug: built-in, or a household category's "c-" slug. */
    category: text('category').notNull(),
    limitMinor: encInt('budgets', 'limit_minor').notNull(),
    updatedBy: uuid('updated_by').references(() => members.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('budgets_category_idx').on(t.householdId, t.category)],
)

/** Categories a household added on top of the built-in ones. */
export const householdCategories = pgTable(
  'household_categories',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    /** "c-" plus random characters; what transactions and rules store. */
    slug: text('slug').notNull(),
    label: encText('household_categories', 'label').notNull(),
    /** blindIndex(lowercased label), so names stay unique per household. */
    labelKey: text('label_key').notNull(),
    icon: text('icon').notNull(),
    direction: text('direction', { enum: ['out', 'in'] })
      .notNull()
      .default('out'),
    keywords: encJson<string[]>('household_categories', 'keywords').notNull(),
    createdBy: uuid('created_by').references(() => members.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('household_categories_slug_idx').on(t.householdId, t.slug),
    uniqueIndex('household_categories_label_idx').on(t.householdId, t.labelKey),
    check('household_categories_direction_check', sql`${t.direction} in ('out', 'in')`),
  ],
)

// ---------- Investments ----------

/** A brokerage, fund or savings account holding investments. Separate from everyday accounts. */
export const investmentAccounts = pgTable(
  'investment_accounts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => members.id, { onDelete: 'cascade' }),
    /** The member whose account it is; null means the owner. */
    holderId: uuid('holder_id').references(() => members.id, { onDelete: 'set null' }),
    name: encText('investment_accounts', 'name').notNull(),
    /** Who runs the account, as the member typed it. */
    provider: encText('investment_accounts', 'provider'),
    /** The account's base currency. */
    currency: text('currency').notNull().default('ILS'),
    visibility: text('visibility', { enum: ['household', 'private'] })
      .notNull()
      .default('household'),
    createdAt: createdAt(),
  },
  (t) => [
    index('investment_accounts_household_idx').on(t.householdId),
    check('investment_accounts_visibility_check', sql`${t.visibility} in ('household', 'private')`),
  ],
)

/**
 * Something that can be held: a fund, share, bond or a cash balance. Per household, since
 * which instruments a home holds is private; symbols are sealed and matched by blind index.
 */
export const instruments = pgTable(
  'instruments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: ['security', 'cash'] }).notNull(),
    /** Ticker or fund number; the currency code for cash. */
    symbol: encText('instruments', 'symbol').notNull(),
    /** blindIndex(instrumentKey(kind, symbol, currency)). */
    symbolKey: text('symbol_key').notNull(),
    name: encText('instruments', 'name').notNull(),
    /** Currency it is priced in. */
    currency: text('currency').notNull(),
    assetClass: text('asset_class').notNull(),
    /** Symbol at the quote source, when it differs from `symbol`. */
    quoteSymbol: encText('instruments', 'quote_symbol'),
    /** Last close before the current price, for today's change. Exact decimal string. */
    prevClose: encText('instruments', 'prev_close'),
    /** Last time the quote source was asked, and what it said. */
    checkedAt: ts('checked_at'),
    quoteStatus: text('quote_status', { enum: ['ok', 'not_found', 'error'] }),
    /** Fund facts a member typed: yearly fee, index tracked, domicile, document links. */
    facts: encJson<{
      fee: string | null
      index: string | null
      domicile: string | null
      documents: { label: string; url: string }[]
    }>('instruments', 'facts'),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('instruments_symbol_idx').on(t.householdId, t.symbolKey),
    check('instruments_kind_check', sql`${t.kind} in ('security', 'cash')`),
  ],
)

/** How many units of an instrument an account holds right now. */
export const holdings = pgTable(
  'holdings',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    accountId: uuid('account_id')
      .notNull()
      .references(() => investmentAccounts.id, { onDelete: 'cascade' }),
    instrumentId: uuid('instrument_id')
      .notNull()
      .references(() => instruments.id, { onDelete: 'restrict' }),
    /** Exact decimal string. */
    units: encText('holdings', 'units').notNull(),
    /** Total paid, in minor units of the instrument's currency, when known. */
    costMinor: encInt('holdings', 'cost_minor'),
    source: text('source', { enum: ['manual', 'import', 'sync'] }).notNull(),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('holdings_account_instrument_idx').on(t.accountId, t.instrumentId),
    index('holdings_household_idx').on(t.householdId),
  ],
)

/** Price history per instrument, in its currency. Newest row is the current price. */
export const instrumentPrices = pgTable(
  'instrument_prices',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    instrumentId: uuid('instrument_id')
      .notNull()
      .references(() => instruments.id, { onDelete: 'cascade' }),
    /** Exact decimal string. */
    price: encText('instrument_prices', 'price').notNull(),
    pricedAt: ts('priced_at').notNull(),
    source: text('source', { enum: ['manual', 'market', 'import'] }).notNull(),
  },
  (t) => [index('instrument_prices_latest_idx').on(t.instrumentId, t.pricedAt)],
)

/** Money and units moving in an investment account: deposits, trades, income, fees. */
export const investmentTransactions = pgTable(
  'investment_transactions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    accountId: uuid('account_id')
      .notNull()
      .references(() => investmentAccounts.id, { onDelete: 'cascade' }),
    instrumentId: uuid('instrument_id').references(() => instruments.id, {
      onDelete: 'restrict',
    }),
    kind: text('kind', {
      enum: ['deposit', 'withdrawal', 'buy', 'sell', 'dividend', 'interest', 'fee', 'tax'],
    }).notNull(),
    occurredOn: date('occurred_on', { mode: 'string' }).notNull(),
    /** Exact decimal string, for trades. */
    units: encText('investment_transactions', 'units'),
    /** Minor units; negative is money leaving the account's cash. */
    amountMinor: encInt('investment_transactions', 'amount_minor').notNull(),
    currency: text('currency').notNull(),
    source: text('source', { enum: ['manual', 'import', 'sync'] }).notNull(),
    /** blindIndex of the provider's id for the row, to skip repeats. */
    dedupKey: text('dedup_key'),
    createdAt: createdAt(),
  },
  (t) => [
    index('investment_transactions_account_date_idx').on(t.accountId, t.occurredOn),
    uniqueIndex('investment_transactions_dedup_idx').on(t.accountId, t.dedupKey),
    check(
      'investment_transactions_kind_check',
      sql`${t.kind} in ('deposit', 'withdrawal', 'buy', 'sell', 'dividend', 'interest', 'fee', 'tax')`,
    ),
  ],
)

/**
 * One value per investment account per day, in the account's currency, so trends can show how
 * the value moved. Today's row is rewritten as prices change; earlier days stay as they were.
 */
export const portfolioSnapshots = pgTable(
  'portfolio_snapshots',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => investmentAccounts.id, { onDelete: 'cascade' }),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    on: date('on', { mode: 'string' }).notNull(),
    valueMinor: encInt('portfolio_snapshots', 'value_minor').notNull(),
    currency: text('currency').notNull(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('portfolio_snapshots_account_day_idx').on(t.accountId, t.on),
    index('portfolio_snapshots_household_idx').on(t.householdId, t.on),
  ],
)

/**
 * Daily reference exchange rates: one unit of `base` is worth `rate` of `quote`. Public market
 * data, so stored in the clear. The newest day per pair is the current rate.
 */
/**
 * A home or other real estate the household owns. Its value is typed in from time to time;
 * rent arrives in a bank account and is tied to it by an example row (rent_key).
 */
export const properties = pgTable(
  'properties',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => members.id, { onDelete: 'cascade' }),
    /** The member whose property it is; null means the owner. */
    holderId: uuid('holder_id').references(() => members.id, { onDelete: 'set null' }),
    name: encText('properties', 'name').notNull(),
    currency: text('currency').notNull().default('ILS'),
    /** What it's worth now, as the member last typed it. */
    valueMinor: encInt('properties', 'value_minor').notNull(),
    valueOn: date('value_on', { mode: 'string' }).notNull(),
    purchaseMinor: encInt('properties', 'purchase_minor'),
    purchasedOn: date('purchased_on', { mode: 'string' }),
    /** The rent's description key (a blind index, like transactions.description_key). */
    rentKey: text('rent_key'),
    /** The usual monthly rent, positive. */
    rentMinor: encInt('properties', 'rent_minor'),
    visibility: text('visibility', { enum: ['household', 'private'] })
      .notNull()
      .default('household'),
    createdAt: createdAt(),
  },
  (t) => [
    index('properties_household_idx').on(t.householdId),
    check('properties_visibility_check', sql`${t.visibility} in ('household', 'private')`),
  ],
)

/**
 * Money the household owes and pays back monthly. The balance follows the schedule from the
 * terms (core loans.ts), or from a balance the lender reported. Bank payments are tied to it by
 * an example row (payment_key).
 */
export const loans = pgTable(
  'loans',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    householdId: uuid('household_id')
      .notNull()
      .references(() => households.id, { onDelete: 'cascade' }),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => members.id, { onDelete: 'cascade' }),
    holderId: uuid('holder_id').references(() => members.id, { onDelete: 'set null' }),
    name: encText('loans', 'name').notNull(),
    kind: text('kind', { enum: ['mortgage', 'car', 'personal', 'other'] }).notNull(),
    lender: encText('loans', 'lender'),
    currency: text('currency').notNull().default('ILS'),
    principalMinor: encInt('loans', 'principal_minor').notNull(),
    /** Yearly rate in percent, as typed (e.g. "4.25"). */
    rate: encText('loans', 'rate').notNull(),
    termMonths: integer('term_months').notNull(),
    startOn: date('start_on', { mode: 'string' }).notNull(),
    /** The monthly payment; null works it out from the terms. */
    paymentMinor: encInt('loans', 'payment_minor'),
    /** A balance the lender reported, and its day. */
    balanceMinor: encInt('loans', 'balance_minor'),
    balanceOn: date('balance_on', { mode: 'string' }),
    /** The property it's secured on, for a mortgage. */
    propertyId: uuid('property_id').references(() => properties.id, { onDelete: 'set null' }),
    /** The bank payment's description key (a blind index). */
    paymentKey: text('payment_key'),
    visibility: text('visibility', { enum: ['household', 'private'] })
      .notNull()
      .default('household'),
    createdAt: createdAt(),
  },
  (t) => [
    index('loans_household_idx').on(t.householdId),
    check('loans_kind_check', sql`${t.kind} in ('mortgage', 'car', 'personal', 'other')`),
    check('loans_visibility_check', sql`${t.visibility} in ('household', 'private')`),
  ],
)

export const fxRates = pgTable(
  'fx_rates',
  {
    base: text('base').notNull(),
    quote: text('quote').notNull(),
    on: date('on', { mode: 'string' }).notNull(),
    /** Exact decimal string. */
    rate: text('rate').notNull(),
    source: text('source').notNull(),
    fetchedAt: ts('fetched_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.base, t.quote, t.on] })],
)

/**
 * Data keys, wrapped by the master key. Purpose 'data' seals values (newest active one is used;
 * retired ones only decrypt until rows are re-encrypted); 'index' keys the blind indexes.
 */
export const encryptionKeys = pgTable(
  'encryption_keys',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    purpose: text('purpose', { enum: ['data', 'index'] }).notNull(),
    wrapped: text('wrapped').notNull(),
    /** masterKeyId() of the key that wrapped it. */
    masterKeyId: text('master_key_id').notNull(),
    createdAt: createdAt(),
    retiredAt: ts('retired_at'),
  },
  (t) => [check('encryption_keys_purpose_check', sql`${t.purpose} in ('data', 'index')`)],
)

export type Household = typeof households.$inferSelect
export type MemberRow = typeof members.$inferSelect
export type PasskeyRow = typeof passkeys.$inferSelect
export type SessionRow = typeof sessions.$inferSelect
export type InviteRow = typeof invites.$inferSelect
export type AccountRow = typeof accounts.$inferSelect
export type TransactionRow = typeof transactions.$inferSelect
export type ImportBatchRow = typeof importBatches.$inferSelect
export type HouseholdCategoryRow = typeof householdCategories.$inferSelect
export type TagRow = typeof tags.$inferSelect
export type InvestmentAccountRow = typeof investmentAccounts.$inferSelect
export type InstrumentRow = typeof instruments.$inferSelect
export type HoldingRow = typeof holdings.$inferSelect
export type InvestmentTransactionRow = typeof investmentTransactions.$inferSelect
export type PortfolioSnapshotRow = typeof portfolioSnapshots.$inferSelect
export type PropertyRow = typeof properties.$inferSelect
export type LoanRow = typeof loans.$inferSelect
