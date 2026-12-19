import { expect, test, type Browser, type Page } from '@playwright/test'
import { makePdf } from '../../../packages/core/src/import/fixtures'

// These steps share one database (the first home and its people) and run in order
// against a fresh database. Chromium only: it has a virtual passkey device.
test.describe.configure({ mode: 'serial', retries: 0 })
test.skip(({ browserName }) => browserName !== 'chromium', 'needs the CDP virtual authenticator')

async function withPasskeyDevice(page: Page) {
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('WebAuthn.enable')
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  })
  return page
}

async function newDevice(browser: Browser) {
  const context = await browser.newContext()
  return withPasskeyDevice(await context.newPage())
}

let owner: Page
let recoveryCode: string

test('the first visitor sets up the home with a passkey', async ({ browser }) => {
  owner = await newDevice(browser)
  await owner.goto('/')
  await expect(owner).toHaveURL(/\/setup$/)
  await owner.getByLabel('Name of your home').fill('The Test Home')
  await owner.getByLabel('Your name').fill('Alex')
  await owner.getByRole('button', { name: 'Create passkey' }).click()

  const codes = owner.getByTestId('recovery-codes').getByRole('listitem')
  await expect(codes).toHaveCount(10)
  recoveryCode = (await codes.first().textContent())!.trim()
  expect(recoveryCode).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/)

  await owner.getByRole('button', { name: 'I’ve saved them' }).click()

  // Welcome steps: about you, accounts, invite, done.
  await expect(owner).toHaveURL(/\/welcome$/)
  await expect(owner.getByRole('heading', { name: 'Welcome, Alex' })).toBeVisible()
  await expect(owner.getByText('Step 1 of 4')).toBeVisible()
  await owner.getByLabel('Name of your home').fill('The Test Home')
  await owner.getByRole('combobox', { name: 'Show amounts in' }).selectOption('USD')
  await owner.getByRole('button', { name: 'Continue' }).click()

  await expect(owner.getByRole('heading', { name: 'Your accounts' })).toBeVisible()
  await owner.getByRole('link', { name: 'Skip for now' }).click()

  await expect(owner.getByRole('heading', { name: 'Invite your home' })).toBeVisible()
  await expect(owner.getByText('Just you for now.')).toBeVisible()
  await owner.getByRole('link', { name: 'Back' }).click()
  await expect(owner.getByRole('heading', { name: 'Your accounts' })).toBeVisible()
  await owner.goBack()
  await owner.getByRole('link', { name: 'Just me for now' }).click()

  await expect(owner.getByRole('heading', { name: 'All set' })).toBeVisible()
  await expect(owner.getByTestId('welcome-summary')).toContainText('A second passkey')
  await owner.getByRole('button', { name: 'Go to my home' }).click()
  await expect(owner.getByRole('heading', { name: 'Hi Alex' })).toBeVisible()
  await expect(owner.getByText('Your home', { exact: true })).toBeVisible()

  // Once done, home no longer sends you to the welcome steps.
  await owner.reload()
  await expect(owner.getByRole('heading', { name: 'Hi Alex' })).toBeVisible()
})

test('setup is closed once the home exists', async ({ page }) => {
  await page.goto('/setup')
  await expect(page).toHaveURL(/\/login$/)
  const res = await page.request.post('/api/auth/setup/options', {
    data: { householdName: 'Another', name: 'Mallory' },
  })
  expect(res.ok()).toBe(false)
})

test('signing out and back in with the same passkey', async () => {
  await owner.goto('/settings')
  await owner.getByRole('button', { name: 'Sign out' }).click()
  await expect(owner).toHaveURL(/\/login$/)

  await owner.goto('/settings')
  await expect(owner).toHaveURL(/\/login$/)

  await owner.getByRole('button', { name: 'Sign in with passkey' }).click()
  await expect(owner.getByRole('heading', { name: 'Hi Alex' })).toBeVisible()
})

test('a device without a known passkey cannot sign in', async ({ browser }) => {
  const stranger = await newDevice(browser)
  await stranger.goto('/login')
  await stranger.getByRole('button', { name: 'Sign in with passkey' }).click()
  await expect(stranger.getByRole('alert').filter({ hasText: /\S/ })).toBeVisible()
  await expect(stranger).toHaveURL(/\/login$/)
  await stranger.context().close()
})

async function invite(role: 'adult' | 'viewer') {
  await owner.goto('/settings')
  await owner.reload()
  await owner
    .getByRole('radio', {
      name: role === 'adult' ? 'Connect accounts and see shared data' : 'Only view shared data',
    })
    .check()
  await owner.getByRole('button', { name: 'Create invite link' }).click()
  const url = (await owner.getByTestId('invite-url').textContent())!.trim()
  expect(url).toMatch(/\/invite\/[\w-]+$/)
  return url
}

async function approve(name: string) {
  await owner.goto('/')
  await expect(owner.getByText(/waiting for your approval/)).toBeVisible()
  await owner.getByRole('link', { name: 'Review in Settings' }).click()
  const waiting = owner.getByTestId('pending-members')
  await expect(waiting).toContainText(name)
  await expect(owner.getByTestId('member-list')).not.toContainText(name)
  await waiting.getByRole('button', { name: `Approve ${name}` }).click()
  await expect(owner.getByTestId('pending-members')).toHaveCount(0)
  await expect(owner.getByTestId('member-list')).toContainText(name)
}

async function join(
  browser: Browser,
  url: string,
  name: string,
  welcome: (page: Page) => Promise<void>,
) {
  const page = await newDevice(browser)
  await page.goto(url)
  await expect(page.getByRole('heading', { name: 'Join The Test Home' })).toBeVisible()
  await page.getByLabel('Your name').fill(name)
  await page.getByRole('button', { name: 'Create passkey and join' }).click()
  await expect(page.getByTestId('recovery-codes').getByRole('listitem')).toHaveCount(10)
  await page.getByRole('button', { name: 'I’ve saved them' }).click()

  // New members wait for the owner before they see anything.
  await expect(page).toHaveURL(/\/pending$/)
  await expect(page.getByTestId('pending-status')).toHaveText('Pending approval')
  await expect(page.getByText('The Test Home')).toHaveCount(0)
  for (const path of ['/', '/transactions', '/accounts', '/settings', '/welcome']) {
    await page.goto(path)
    await expect(page).toHaveURL(/\/pending$/)
  }
  await approve(name)
  await page.getByRole('button', { name: 'Check again' }).click()
  await expect(page).toHaveURL(/\/welcome$/)
  await expect(page.getByRole('heading', { name: `Welcome, ${name}` })).toBeVisible()
  // Until they finish or skip the welcome steps, home sends them back.
  await page.goto('/')
  await expect(page).toHaveURL(/\/welcome$/)
  await welcome(page)
  await expect(page.getByRole('heading', { name: `Hi ${name}` })).toBeVisible()
  return page
}

test('the owner invites an adult and a viewer', async ({ browser }) => {
  const adultUrl = await invite('adult')
  const sam = await join(browser, adultUrl, 'Sam', async (page) => {
    // Adults: about you, their own accounts, done. No invite step.
    await expect(page.getByText('Step 1 of 3')).toBeVisible()
    await expect(page.getByLabel('Name of your home')).toHaveCount(0)
    await page.getByRole('button', { name: 'Continue' }).click()
    await expect(page.getByRole('region', { name: 'Import a statement' })).toBeVisible()
    await page.getByText('Add an account by hand').click()
    await page.getByLabel('Account name').fill('Sam card')
    await page.getByRole('button', { name: 'Add account' }).click()
    await expect(page.getByTestId('account-list')).toContainText('Sam card')
    await page.getByRole('link', { name: 'Continue' }).click()
    await expect(page.getByTestId('welcome-summary')).toContainText('1 account added')
    await page.getByRole('button', { name: 'Go to my home' }).click()
  })
  await expect(sam.getByText('Our home', { exact: true })).toBeVisible()

  // Invites work once.
  const again = await newDevice(browser)
  await again.goto(adultUrl)
  await expect(again.getByRole('button', { name: 'Create passkey and join' })).toHaveCount(0)
  await again.context().close()

  const viewerUrl = await invite('viewer')
  const kid = await join(browser, viewerUrl, 'Robin', async (page) => {
    // Viewers only look, so they can skip straight past everything.
    await expect(page.getByText('Step 1 of 2')).toBeVisible()
    await page.getByRole('button', { name: 'Skip the rest' }).click()
  })

  // Only the owner manages members.
  await kid.goto('/settings')
  await expect(kid.getByRole('button', { name: 'Create invite link' })).toHaveCount(0)
  await sam.context().close()
  await kid.context().close()

  await owner.goto('/settings')
  const members = owner.getByTestId('member-list').getByRole('listitem')
  await expect(members).toHaveCount(3)
  await expect(members.filter({ hasText: 'Sam' })).toContainText('Adult')
  await expect(members.filter({ hasText: 'Robin' })).toContainText('Viewer')
})

test('the owner can decline someone who joined by invite', async ({ browser }) => {
  const url = await invite('viewer')
  const page = await newDevice(browser)
  await page.goto(url)
  await page.getByLabel('Your name').fill('Stranger')
  await page.getByRole('button', { name: 'Create passkey and join' }).click()
  await page.getByRole('button', { name: 'I’ve saved them' }).click()
  await expect(page).toHaveURL(/\/pending$/)

  // Nothing to read from the import endpoint either.
  const res = await page.request.post('/api/import', {
    multipart: { file: { name: 'a.csv', mimeType: 'text/csv', buffer: Buffer.from('x') } },
  })
  expect(res.status()).toBe(403)

  await owner.goto('/settings')
  const waiting = owner.getByTestId('pending-members')
  await waiting.getByRole('button', { name: 'Decline Stranger' }).click()
  await waiting.getByRole('button', { name: 'Decline Stranger' }).click()
  await expect(owner.getByTestId('pending-members')).toHaveCount(0)
  await expect(owner.getByTestId('member-list')).not.toContainText('Stranger')

  // Their session ends with it.
  await page.goto('/settings')
  await expect(page).toHaveURL(/\/login$/)
  await page.context().close()
})

test('a recovery code signs in once and asks for a new passkey', async ({ browser }) => {
  const phone = await newDevice(browser)
  await phone.goto('/login')
  await phone.getByRole('link', { name: 'Lost your passkey? Use a recovery code' }).click()
  await phone.getByLabel('Recovery code').fill(recoveryCode.toLowerCase())
  await phone.getByRole('button', { name: 'Continue' }).click()
  await expect(phone.getByRole('heading', { name: 'Welcome back, Alex' })).toBeVisible()

  // Until a passkey is added, the rest of the app stays closed.
  await phone.goto('/')
  await expect(phone).toHaveURL(/\/recovered$/)

  await phone.getByRole('button', { name: 'Add a passkey' }).click()
  await expect(phone).toHaveURL(/\/settings$/)
  await expect(phone.getByText('9 of 10 unused.')).toBeVisible()
  await expect(phone.getByText('Add a second passkey')).toHaveCount(0)
  await phone.context().close()

  // The same code does not work twice.
  const other = await newDevice(browser)
  await other.goto('/recover')
  await other.getByLabel('Recovery code').fill(recoveryCode)
  await other.getByRole('button', { name: 'Continue' }).click()
  await expect(other.getByRole('alert').filter({ hasText: /\S/ })).toBeVisible()
  await other.context().close()
})

const csv = [
  'Card statement for card ending 4821',
  'תאריך עסקה,שם בית העסק,סכום חיוב,פירוט נוסף',
  '05/10/2026,Corner Bakery,42.50,',
  '06/10/2026,Corner Bakery,18.00,',
  '07/10/2026,Home Store,100.00,תשלום 1 מתוך 6',
  '',
  ',סה"כ,160.50,',
].join('\n')

async function drop(page: Page, name: string, buffer: Buffer, mimeType: string) {
  await page.goto('/import')
  await page.getByLabel('File to import').setInputFiles({ name, mimeType, buffer })
  return page.getByTestId('import-preview')
}

test('dropping a card statement picks or creates its account and imports it', async () => {
  await owner.goto('/')
  await owner.getByRole('link', { name: 'Import a statement' }).click()

  const preview = await drop(owner, 'visa-october.csv', Buffer.from(csv), 'text/csv')
  await expect(preview.getByRole('region', { name: 'Into Card ·4821' })).toContainText('3 new')
  await expect(preview).toContainText('Creates Card ·4821')
  await expect(preview.getByLabel('spent 42 shekels 50')).toBeVisible()
  await owner.getByRole('button', { name: 'Import 3 transactions' }).click()
  await expect(owner.getByText('Added 3 transactions to Card ·4821')).toBeVisible()
  await owner.getByRole('link', { name: 'See your accounts' }).click()
  await expect(owner.getByTestId('accounts-card')).toContainText('•••• 4821')
  await expect(owner.getByTestId('accounts-card').getByRole('img', { name: 'VISA' })).toBeVisible()

  // The same file again finds the account and adds nothing.
  const again = await drop(owner, 'visa-october.csv', Buffer.from(csv), 'text/csv')
  await expect(again).toContainText('0 new · 3 already here')
  await expect(again).toContainText('Into Card ·4821')
  await expect(again).toContainText('You imported this exact file')
  await expect(owner.getByRole('button', { name: 'Import 0 transactions' })).toBeDisabled()

  await owner.goto('/transactions?month=2026-10')
  await expect(owner.getByRole('heading', { name: 'October 2026' })).toBeVisible()
  await expect(owner.getByTestId('transactions').getByRole('listitem')).toHaveCount(3)
  await expect(owner.getByLabel('Spent in October 2026')).toContainText('₪161')
  // Spending by category as a donut; the months view sets this month against the ones before.
  const donut = owner.getByRole('figure', { name: 'Spending by category' })
  await expect(donut).toContainText('3transactions')
  await owner.getByRole('tab', { name: 'Months' }).click()
  await expect(
    owner.getByRole('figure', { name: 'Spending by month' }).getByRole('link', { name: /^Oct:/ }),
  ).toHaveAttribute('aria-current', 'date')
  await owner.getByRole('tab', { name: 'Categories' }).click()
  await expect(donut).toBeVisible()

  // The keyword list filed the bakery during import; the store waits for the model.
  await expect(owner.getByRole('button', { name: /^Home Store, Uncategorized/ })).toBeVisible()
  await owner
    .getByRole('button', { name: /^Corner Bakery, Groceries/ })
    .first()
    .click()
  await owner.getByRole('dialog').getByRole('button', { name: 'Groceries' }).click()
  await expect(owner.getByText('Also filed 1 other “Corner Bakery” transactions.')).toBeVisible()
  await owner.getByText('More filters').click()
  await owner.getByRole('combobox', { name: 'Category', exact: true }).selectOption('groceries')
  // Picking a filter applies it; there's no Filter button.
  await expect(owner.getByTestId('transactions').getByRole('listitem')).toHaveCount(2)
  // Typing applies after a short pause, and the field keeps focus.
  const search = owner.getByRole('searchbox', { name: 'Search' })
  await search.pressSequentially('Bakery')
  await expect(owner).toHaveURL(/q=Bakery/)
  await expect(search).toBeFocused()
  await expect(search).toHaveValue('Bakery')

  await owner.goto('/')
  await expect(owner.getByLabel('Spent in October')).toContainText('Groceries')

  // A household category of its own, with a keyword, files the store.
  await owner.goto('/settings')
  await owner.getByRole('button', { name: 'New category' }).click()
  await owner.getByLabel('Category name').fill('Decor')
  await owner.getByRole('button', { name: 'home', exact: true }).click()
  await owner.getByLabel(/^Keywords/).fill('home store')
  await owner.getByRole('button', { name: 'Add category' }).click()
  await expect(owner.getByTestId('custom-categories')).toContainText('Decor')
  await owner.goto('/transactions?month=2026-10')
  await expect(owner.getByRole('button', { name: /^Home Store, Decor/ })).toBeVisible()
  // Nothing here looks odd, so the alerts filter is empty.
  await owner.goto('/transactions?month=2026-10&category=alerts')
  await expect(owner.getByText('Nothing here for October 2026.')).toBeVisible()
})

test('a bank statement PDF imports by column position', async () => {
  const xs = [40, 110, 330, 400, 480]
  const row = (y: number, cells: string[]) =>
    cells.flatMap((text, i) => (text ? [{ x: xs[i]!, y, text }] : []))
  const pdf = makePdf([
    [
      { x: 40, y: 790, text: 'Account 12-345-678901' },
      ...row(750, ['Date', 'Transaction', 'Debit', 'Credit', 'Balance (NIS)']),
      ...row(735, ['01/10/2026', 'Salary', '', '16,200.00', '20,000.00']),
      ...row(720, ['03/10/2026', 'Rent', '5,500.00', '', '14,500.00']),
    ],
  ])
  const preview = await drop(owner, 'ops.pdf', Buffer.from(pdf), 'application/pdf')
  await expect(preview).toContainText('Creates Bank account ·8901')
  await expect(preview.getByLabel('received 16200 shekels')).toBeVisible()
  await expect(preview.getByLabel('spent 5500 shekels')).toBeVisible()
  await owner.getByRole('button', { name: 'Import 2 transactions' }).click()
  await expect(owner.getByText('Added 2 transactions to Bank account ·8901')).toBeVisible()

  // Cards and bank accounts have their own views.
  await owner.goto('/transactions?month=2026-10')
  await expect(owner.getByTestId('transactions').getByRole('listitem')).toHaveCount(5)
  await owner
    .getByRole('navigation', { name: 'Account type' })
    .getByRole('link', { name: 'Bank accounts' })
    .click()
  await expect(owner.getByTestId('transactions').getByRole('listitem')).toHaveCount(2)
  await expect(owner.getByLabel('Money out in October 2026')).toContainText('₪5,500')
  await owner
    .getByRole('navigation', { name: 'Account type' })
    .getByRole('link', { name: 'Cards' })
    .click()
  await expect(owner.getByTestId('transactions').getByRole('listitem')).toHaveCount(3)

  // Home outlines each account's share of the month's spending.
  await owner.goto('/')
  const byAccount = owner.getByRole('list', { name: 'By account' })
  await expect(byAccount).toContainText('Bank account ·8901')
  await expect(byAccount).toContainText('Card ·4821')

  // Accounts are grouped by type and can be renamed.
  await owner
    .getByRole('navigation', { name: 'Main' })
    .getByRole('link', { name: 'Accounts' })
    .click()
  await expect(owner.getByTestId('accounts-bank')).toContainText('•••• 8901')
  await owner.getByRole('link', { name: 'Edit Bank account ·8901' }).click()
  await owner.getByLabel('Account name').fill('Household bank')
  await owner.getByRole('button', { name: 'Save' }).click()
  await expect(owner.getByText('Saved.')).toBeVisible()
  await expect(owner.getByRole('heading', { name: 'Household bank' })).toBeVisible()

  // The statement's running balance is the account's balance, and it can be typed in instead.
  const balance = owner.getByRole('region', { name: 'Balance' })
  await expect(balance).toContainText('₪14,500')
  await expect(balance).toContainText('From the statement')
  await balance.getByLabel('Balance today').fill('15,000')
  await balance.getByRole('button', { name: 'Update balance' }).click()
  await expect(balance).toContainText('₪15,000')
  await expect(balance).toContainText('Typed in on')

  // Home adds it to what the home owns; with no exchange rate to USD it says so.
  await owner.goto('/')
  await expect(owner.getByTestId('wealth')).toContainText('Amounts in ILS are left out')

  // Undo removes what that import added.
  await owner.goto('/import')
  await owner.getByRole('button', { name: 'Undo import ops.pdf' }).click()
  await owner.getByRole('button', { name: 'Remove its transactions' }).click()
  await expect(owner.getByRole('button', { name: 'Undo import ops.pdf' })).toHaveCount(0)
  await owner.goto('/transactions?month=2026-10')
  await expect(owner.getByTestId('transactions').getByRole('listitem')).toHaveCount(3)
})

test('the year view shows money in and out and each category', async () => {
  await owner.goto('/transactions?month=2026-10')
  await owner
    .getByRole('navigation', { name: 'Period' })
    .getByRole('link', { name: 'Year' })
    .click()
  await expect(owner.getByRole('heading', { name: '2026' })).toBeVisible()
  // Only the card statement is left after the undo above.
  await expect(owner.getByTestId('year-totals')).toContainText('Spent−₪161')
  await expect(owner.getByLabel(/^Oct: in ₪0, out ₪161, left −₪161$/)).toBeVisible()
  const cats = owner.getByTestId('category-trends')
  await expect(cats.getByRole('listitem').first()).toBeVisible()
  // A category opens its month, filtered, with its recent months as bars.
  await cats.getByRole('link').first().click()
  await expect(owner).toHaveURL(/month=2026-10&category=/)
  await owner
    .getByRole('navigation', { name: 'Period' })
    .getByRole('link', { name: 'Year' })
    .click()
  await owner.getByRole('link', { name: 'Previous year' }).click()
  await expect(owner.getByText('No spending in 2025 yet.')).toBeVisible()

  // Home says how fresh each account's data is.
  await owner.goto('/')
  await expect(owner.getByTestId('freshness')).toContainText('Card ·4821')
  // Import opens from the Add button on any tab and goes back to where it was opened.
  await owner.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Add' }).click()
  await owner
    .getByRole('dialog', { name: 'Add' })
    .getByRole('link', { name: /Import a file/ })
    .click()
  await expect(owner.getByRole('heading', { name: 'Import', exact: true })).toBeVisible()
  await owner.getByRole('link', { name: 'Back to Home' }).click()
  await expect(owner.getByTestId('freshness')).toBeVisible()
  // Settings sits behind your initial at the top.
  await owner.getByRole('banner').getByRole('link', { name: 'Settings' }).click()
  await expect(owner.getByRole('heading', { name: 'Settings' })).toBeVisible()
  // Add forms open from the Add sheet only, and close with Cancel.
  await owner.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Add' }).click()
  await owner
    .getByRole('dialog', { name: 'Add' })
    .getByRole('link', { name: /^Add an account/ })
    .click()
  await expect(owner.getByRole('heading', { name: 'Add an account' })).toBeVisible()
  await owner.getByRole('link', { name: 'Cancel' }).click()
  await expect(owner.getByRole('heading', { name: 'Add an account' })).toHaveCount(0)
  // One statement can't show a repeating payment yet.
  await owner.goto('/recurring')
  await expect(owner.getByRole('heading', { name: 'Fixed costs' })).toBeVisible()
  await expect(owner.getByText(/^Nothing repeats yet/)).toBeVisible()
})

test('tags several transactions at once, filters by the tag and shows its total', async () => {
  await owner.goto('/transactions?month=2026-10')
  const list = owner.getByTestId('transactions')
  await expect(list.getByRole('listitem')).toHaveCount(3)
  await owner.getByRole('button', { name: 'Select', exact: true }).click()
  await list.getByRole('button').nth(0).click()
  await list.getByRole('button').nth(1).click()
  await expect(list.getByRole('button', { pressed: true })).toHaveCount(2)
  await expect(owner.getByText('2 selected')).toBeVisible()
  await owner.getByRole('button', { name: 'Tag', exact: true }).click()
  const sheet = owner.getByRole('dialog', { name: 'Tag 2 transactions' })
  await sheet.getByRole('textbox', { name: 'New tag' }).fill('Trip-test')
  await sheet.getByRole('button', { name: 'Add' }).click()
  await expect(owner.getByText('Tagged 2 with #Trip-test.')).toBeVisible()
  await expect(list.getByText(/#Trip-test · /)).toHaveCount(2)

  // The tag filter covers all dates, with its own total.
  await owner.getByText('More filters').click()
  await owner.getByRole('combobox', { name: 'Tag' }).selectOption({ label: '#Trip-test' })
  await expect(owner.getByRole('heading', { name: '#Trip-test' })).toBeVisible()
  await expect(list.getByRole('listitem')).toHaveCount(2)
  await expect(owner.getByLabel('Spent on #Trip-test')).toBeVisible()

  // One row's sheet takes a tag off.
  await list.getByRole('button').first().click()
  await owner.getByRole('dialog').getByRole('button', { name: 'Remove #Trip-test' }).click()
  await expect(list.getByRole('listitem')).toHaveCount(1)

  // Settings lists it; deleting it leaves the transactions.
  await owner.goto('/settings')
  const tags = owner.getByTestId('tag-list')
  await expect(tags).toContainText('#Trip-test')
  await expect(tags).toContainText('1 transaction')
  await tags.getByRole('button', { name: 'Delete #Trip-test' }).click()
  await tags.getByRole('button', { name: 'Delete tag' }).click()
  await expect(owner.getByTestId('tag-list')).toHaveCount(0)
  await owner.goto('/transactions?month=2026-10')
  await expect(list.getByRole('listitem')).toHaveCount(3)
})

test('budgets set a monthly limit per category and show progress', async () => {
  await owner.goto('/')
  await owner.getByTestId('home-budgets').getByRole('link', { name: 'Set budgets' }).click()
  await expect(owner.getByRole('heading', { name: 'Budgets' })).toBeVisible()
  await owner.goto('/budgets?month=2026-10')
  await expect(owner.getByRole('heading', { name: 'October 2026' })).toBeVisible()
  await expect(owner.getByText('No budgets yet')).toBeVisible()

  const add = owner.getByRole('region', { name: 'Add a budget' })
  await add.getByLabel('Category').selectOption('groceries')
  await add.getByLabel('A month').fill('1000')
  await add.getByRole('button', { name: 'Add budget' }).click()
  const line = owner.locator('[data-testid="budget-line"][data-category="groceries"]')
  await expect(line).toContainText(/of\s*₪1,000/)
  await expect(line.getByTestId('budget-left')).toContainText('left')
  await expect(owner.getByTestId('budget-total')).toContainText('Left to spend')
  await expect(line.getByRole('meter', { name: 'Groceries budget used' })).toHaveAttribute(
    'data-status',
    'ok',
  )

  // A small limit goes over, in red.
  await line.getByRole('button', { name: 'Change the Groceries budget' }).click()
  await line.getByLabel('Groceries, a month').fill('10')
  await line.getByRole('button', { name: 'Save' }).click()
  await expect(line.getByTestId('budget-left')).toContainText('over')
  await expect(line.getByRole('meter')).toHaveAttribute('data-status', 'over')
  await expect(owner.getByTestId('budget-total')).toContainText('Over budget')

  // Home and the category's month in Activity show it too.
  await owner.goto('/')
  await expect(owner.getByTestId('home-budgets')).toContainText('Groceries')
  await owner.goto('/transactions?month=2026-10&category=groceries')
  await expect(owner.getByTestId('category-budget')).toContainText(/of\s*₪10\b/)

  // Removing it brings back the empty state; a fresh one stays for the phone-width check.
  await owner.goto('/budgets?month=2026-10')
  await line.getByRole('button', { name: 'Change the Groceries budget' }).click()
  await line.getByRole('button', { name: 'Remove' }).click()
  await expect(owner.getByText('No budgets yet')).toBeVisible()
  await add.getByLabel('Category').selectOption('groceries')
  await add.getByLabel('A month').fill('500')
  await add.getByRole('button', { name: 'Add budget' }).click()
  await expect(line).toContainText(/of\s*₪500/)
})

test('investment accounts and hand-entered holdings add up on the Invest tab', async () => {
  await owner
    .getByRole('navigation', { name: 'Main' })
    .getByRole('link', { name: 'Invest' })
    .click()
  await expect(owner.getByRole('heading', { name: 'Investments' })).toBeVisible()

  // Synthetic names and symbols only.
  await owner.getByLabel('Account name').fill('Long-term savings')
  await owner.getByLabel('Account currency').selectOption('USD')
  await owner.getByRole('button', { name: 'Add account' }).click()
  await expect(owner.getByRole('heading', { name: 'Long-term savings' })).toBeVisible()

  const add = owner.getByRole('region', { name: 'Add a holding by hand' })
  await add.getByLabel('Ticker or fund number').fill('tst1')
  // The quote source is off here, so the lookup finds nothing and asks for the name.
  await add.getByLabel('Ticker or fund number').blur()
  await add.getByLabel('Name (optional)').fill('Test World Index')
  await add.getByLabel('Units').fill('10')
  await add.getByLabel('Price you paid per unit in USD (optional)').fill('100.50')
  await add.getByRole('button', { name: 'Add holding' }).click()
  await expect(owner.getByTestId('holdings')).toContainText('Test World Index')
  await expect(owner.getByTestId('holdings')).toContainText('$1,005')

  // The form folds away once the account has a holding.
  if (!(await add.getByLabel('Units').isVisible()))
    await add.getByText('Add a holding by hand').click()
  await add.getByLabel('Cash in the account').check()
  await add.getByLabel('Currency', { exact: true }).selectOption('ILS')
  await add.getByLabel('Amount').fill('500')
  await add.getByRole('button', { name: 'Add holding' }).click()
  await expect(owner.getByTestId('holdings').getByRole('listitem')).toHaveCount(2)

  // The overview shows the display currency and sets apart what it can't convert yet.
  await owner.getByRole('link', { name: 'Investments' }).click()
  await expect(owner.getByTestId('investment-accounts')).toContainText('Long-term savings')
  await expect(owner.getByTestId('investment-accounts')).toContainText('2 holdings')
  await expect(owner.getByTestId('unconverted')).toContainText('₪500')
  await expect(owner.getByTestId('allocation')).toContainText('Global stocks 100%')

  // The quick switch changes the display currency (the same setting as in Settings).
  const switcher = owner.getByRole('radiogroup', { name: 'Show values in' })
  await switcher.getByRole('radio', { name: 'ILS' }).click()
  await expect(switcher.getByRole('radio', { name: 'ILS' })).toBeChecked()
  await expect(owner.getByTestId('unconverted')).toContainText('$1,005')
  await switcher.getByRole('radio', { name: 'USD' }).click()
  await expect(owner.getByTestId('unconverted')).toContainText('₪500')

  // A holdings file (synthetic) dropped on the Import page finds the account on its own.
  const first = await drop(
    owner,
    'holdings.csv',
    Buffer.from('Symbol,Name,Quantity,Price,Currency\nTSTZ,Test Bond Fund,4,25,USD\n'),
    'text/csv',
  )
  await expect(first.getByTestId('holdings-preview')).toContainText('Test Bond Fund')
  await expect(first).toContainText('Into Long-term savings')
  await owner.getByRole('button', { name: 'Import 1 holding' }).click()
  await expect(owner.getByText('Long-term savings: added 1, updated 0, removed 0.')).toBeVisible()
  await owner.getByRole('link', { name: 'See holdings' }).click()
  await expect(owner.getByTestId('holdings').getByRole('listitem')).toHaveCount(3)
  await expect(owner.getByTestId('holdings')).toContainText('Test Bond Fund')

  // Investment accounts also show on the Accounts tab, next to cards and banks.
  await owner
    .getByRole('navigation', { name: 'Main' })
    .getByRole('link', { name: 'Accounts' })
    .click()
  const tiles = owner.getByTestId('accounts-investment')
  await expect(tiles).toContainText('Long-term savings')
  await tiles.getByRole('link', { name: 'Edit Long-term savings' }).click()
  await expect(owner.getByLabel('Account name')).toHaveValue('Long-term savings')

  // Money put in is recorded per account and feeds the trends page.
  const moves = owner.getByRole('region', { name: 'Money in and out' })
  await moves.getByLabel('What was it').selectOption('deposit')
  await moves.getByLabel('Amount in USD').fill('1,000')
  await moves.getByRole('button', { name: 'Add' }).click()
  await expect(owner.getByTestId('movements')).toContainText('Deposit')
  await expect(owner.getByTestId('movements')).toContainText('+$1,000')

  // Opened from Accounts, so back goes to Accounts.
  await owner.getByRole('link', { name: 'Back to Accounts' }).click()
  await expect(owner.getByTestId('accounts-investment')).toBeVisible()
  await owner
    .getByRole('navigation', { name: 'Main' })
    .getByRole('link', { name: 'Invest' })
    .click()
  // A tab starts fresh: no back button on it.
  await expect(owner.getByTestId('back')).toHaveCount(0)
  await owner.getByRole('link', { name: 'Trends' }).click()
  await expect(owner.getByRole('heading', { name: 'Trends' })).toBeVisible()
  await expect(owner.getByTestId('trend-empty')).toContainText('recorded once a day')
  await owner.getByRole('navigation', { name: 'Range' }).getByRole('link', { name: 'All' }).click()
  await expect(owner.getByTestId('years')).toContainText('$1,000')
  // Changing the range doesn't trap back on the same page.
  await owner.getByRole('link', { name: 'Back to Investments' }).click()
  await expect(owner.getByRole('heading', { name: 'Investments' })).toBeVisible()

  // The same file again updates the same account.
  await drop(
    owner,
    'holdings.csv',
    Buffer.from('Symbol,Name,Quantity,Price,Currency\nTSTZ,Test Bond Fund,6,25,USD\n'),
    'text/csv',
  )
  await owner.getByRole('button', { name: 'Import 1 holding' }).click()
  await expect(owner.getByText('Long-term savings: added 0, updated 1, removed')).toBeVisible()

  // Each holding has a page with its position, price history and fund facts.
  await owner
    .getByRole('navigation', { name: 'Main' })
    .getByRole('link', { name: 'Invest' })
    .click()
  await owner.getByTestId('investment-accounts').getByRole('link').first().click()
  await owner.getByTestId('holdings').getByText('Test World Index').click()
  await owner
    .getByRole('link', { name: 'Buys, sales, price history and fund facts' })
    .first()
    .click()
  await expect(owner.getByRole('heading', { name: 'Test World Index' })).toBeVisible()
  await expect(owner.getByTestId('portfolio-share')).toContainText('%')
  await owner.getByText('Edit fund facts').click()
  await owner.getByLabel('Yearly fee (%)').fill('0.07')
  await owner.getByLabel('Document 1 name').fill('Prospectus')
  await owner.getByLabel('Document 1 link').fill('https://example.com/prospectus.pdf')
  await owner.getByRole('button', { name: 'Save fund facts' }).click()
  await expect(owner.getByTestId('fund-facts')).toContainText('0.07%')
  await expect(
    owner.getByTestId('fund-documents').getByRole('link', { name: 'Prospectus' }),
  ).toHaveAttribute('href', 'https://example.com/prospectus.pdf')

  // Selling some units keeps the sale, takes them from the oldest buy, and adds the money to cash.
  await owner.getByText('Sell or move out').click()
  const sell = owner.getByTestId('sell-form')
  await sell.getByLabel('Units').fill('4')
  await sell.getByLabel('Price per unit in USD').fill('110')
  await sell.getByRole('button', { name: 'Record sale' }).click()
  await expect(owner.getByTestId('sales')).toContainText('4 sold at')
  await expect(owner.getByTestId('sales')).toContainText('$440')
  await expect(owner.getByTestId('buys')).toContainText('6 of 10 left')
  await owner.getByTestId('back').click()
  await expect(owner.getByTestId('holdings')).toContainText('Cash (USD)')

  // The check-up gives gentle observations and keeps the household's plan.
  await owner.goto('/invest/checkup')
  await expect(owner.getByRole('heading', { name: 'Check-up' })).toBeVisible()
  await expect(owner.getByTestId('checkup')).toContainText('Fees look low')
  await expect(owner.getByText('General education, not financial advice')).toBeVisible()
  await owner.getByLabel('Target split').fill('60')
  await expect(owner.getByTestId('split-label')).toHaveText('60% stocks / 40% bonds and cash')
  await owner.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(owner.getByTestId('checkup')).toContainText('60/40 target')
  await owner.goto('/invest')
  await expect(owner.getByRole('main').getByRole('link', { name: /Check-up/ })).toBeVisible()

  // A file from a broker we know, with an account number, adds its own account.
  const broker = await drop(
    owner,
    'positions.csv',
    Buffer.from(
      'Interactive Brokers\nAccount U7654321\n\nSymbol,Description,Quantity,Last Price,Currency\nTSTY,Test Growth ETF,2,40,USD\n',
    ),
    'text/csv',
  )
  await expect(broker).toContainText('Creates investment account Interactive Brokers ·4321 (USD)')
  await owner.getByRole('button', { name: 'Import 1 holding' }).click()
  await expect(owner.getByText('Interactive Brokers ·4321: added 1')).toBeVisible()
})

test('property and loans count toward what the home owns', async () => {
  await owner.goto('/invest')
  const estate = owner.getByTestId('estate')
  await expect(estate).toContainText('Add a home you own')

  // Synthetic names and numbers only.
  await owner.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Add' }).click()
  await owner
    .getByRole('dialog', { name: 'Add' })
    .getByRole('link', { name: 'Add a property' })
    .click()
  const addProperty = owner.getByRole('form', { name: 'Add a property' })
  await addProperty.getByLabel('Name').fill('Test flat')
  await addProperty.getByLabel('Currency').selectOption('USD')
  await addProperty.getByLabel('What it’s worth').fill('500,000')
  await addProperty.getByLabel('Price paid (optional)').fill('400,000')
  await addProperty.getByLabel('Bought on').fill('2020-01-01')
  await addProperty.getByRole('button', { name: 'Add property' }).click()
  await expect(owner.getByRole('heading', { name: 'Test flat' })).toBeVisible()
  await expect(owner.getByTestId('property-value')).toContainText('$500,000')
  await expect(owner.getByTestId('property-equity')).toContainText('$500,000')

  // The Add sheet opens the loan form on Invest.
  await owner.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Add' }).click()
  await owner.getByRole('dialog', { name: 'Add' }).getByRole('link', { name: 'Add a loan' }).click()
  const addLoan = owner.getByRole('form', { name: 'Add a loan' })
  await addLoan.getByLabel('Name').fill('Test mortgage')
  await addLoan.getByLabel('Currency').selectOption('USD')
  await addLoan.getByLabel('Amount borrowed').fill('200,000')
  await addLoan.getByLabel('Yearly rate, %').fill('4')
  await addLoan.getByLabel('Term, years').fill('25')
  // Started today, so nothing is paid back yet.
  await addLoan.getByLabel('Started on').fill(new Date().toISOString().slice(0, 10))
  await addLoan.getByLabel('Secured on (optional)').selectOption({ label: 'Test flat' })
  await addLoan.getByRole('button', { name: 'Add loan' }).click()
  await expect(owner.getByRole('heading', { name: 'Test mortgage' })).toBeVisible()
  await expect(owner.getByTestId('loan-balance')).toContainText('$200,000')
  // 200,000 over 25 years at 4%.
  await expect(owner.getByTestId('loan-payment')).toContainText('$1,056')

  // The lender's statement puts the balance right.
  await owner.getByText('Correct the balance').click()
  await owner.getByLabel('Balance the lender reports').fill('199,000')
  await owner.getByRole('button', { name: 'Update balance' }).click()
  await expect(owner.getByTestId('loan-balance')).toContainText('$199,000')

  await owner.getByRole('link', { name: 'Test flat' }).click()
  await expect(owner.getByTestId('property-equity')).toContainText('$301,000')

  // Home: what we own less what we owe.
  await owner.goto('/')
  await expect(owner.getByTestId('wealth-net')).toContainText('$199,000 in loans')
  await expect(owner.getByTestId('wealth-owed')).toContainText('Test mortgage')
  await expect(owner.getByTestId('wealth-accounts')).toContainText('Test flat')

  // Hide numbers masks the new amounts too, then shows them again.
  await owner.getByRole('button', { name: 'Hide numbers' }).click()
  await expect(owner.getByTestId('wealth-owed')).not.toContainText('$199,000', {
    useInnerText: true,
  })
  await expect(owner.getByTestId('wealth-net')).not.toContainText('$199,000', {
    useInnerText: true,
  })
  await owner.getByRole('button', { name: 'Show numbers' }).click()
  await expect(owner.getByTestId('wealth-owed')).toContainText('$199,000')
})

test('no page is wider than a phone screen', async ({ browser }) => {
  // The owner's session on a phone: the bottom bar and every page must fit from 320px up.
  const storageState = await owner.context().storageState()
  const accounts = await owner
    .goto('/accounts')
    .then(() => owner.locator('a[href^="/accounts/"]').first().getAttribute('href'))
  const invest = await owner
    .goto('/invest')
    .then(() =>
      owner.getByTestId('investment-accounts').getByRole('link').first().getAttribute('href'),
    )
  await owner.goto(invest!)
  const holding = await owner.locator('a[href^="/invest/holding/"]').first().getAttribute('href')
  await owner.goto('/invest')
  const property = await owner.locator('a[href^="/invest/property/"]').first().getAttribute('href')
  const loan = await owner.locator('a[href^="/invest/loan/"]').first().getAttribute('href')
  const paths = [
    '/',
    '/invest',
    invest!,
    holding!,
    property!,
    loan!,
    '/invest/checkup',
    '/invest/trends',
    '/transactions',
    '/transactions?month=2026-10',
    '/transactions?from=2026-10-01&to=2026-10-31',
    '/budgets?month=2026-10',
    '/accounts',
    accounts!,
    '/import',
    '/settings',
  ]
  // A long tag on a row: its caption and the Tag filter must still fit.
  const longTag = 'A-very-long-tag-name-without-spaces-26'
  await owner.goto('/transactions?month=2026-10')
  await owner.getByTestId('transactions').getByRole('button').first().click()
  await owner.getByRole('dialog').getByRole('textbox', { name: 'New tag' }).fill(longTag)
  await owner.getByRole('dialog').getByRole('button', { name: 'Add' }).click()
  await expect(owner.getByText(`#${longTag} · `)).toBeVisible()
  await owner.keyboard.press('Escape')
  await owner.getByText('More filters').click()
  await owner.getByRole('combobox', { name: 'Tag' }).selectOption({ label: `#${longTag}` })
  await expect(owner.getByRole('heading', { name: `#${longTag}` })).toBeVisible()
  paths.push(new URL(owner.url()).pathname + new URL(owner.url()).search)
  for (const width of [320, 375, 390, 430]) {
    const context = await browser.newContext({
      viewport: { width, height: 740 },
      isMobile: true,
      hasTouch: true,
      deviceScaleFactor: 2,
      storageState,
    })
    const phone = await context.newPage()
    for (const path of paths) {
      await phone.goto(path)
      await expect(phone.getByRole('navigation', { name: 'Main' })).toBeVisible()
      const report = await phone.evaluate(overflowReport)
      expect.soft(report, `${path} at ${width}px`).toEqual({ width, scrollWidth: width, wider: [] })
    }
    // Activity's filters and a row's category sheet.
    await phone.goto('/transactions?month=2026-10')
    await phone.getByText('More filters').click()
    const filters = await phone.evaluate(overflowReport)
    expect.soft(filters, `filters at ${width}px`).toEqual({ width, scrollWidth: width, wider: [] })
    await phone.getByTestId('transactions').getByRole('button').first().dispatchEvent('click')
    const sheet = phone.getByRole('dialog')
    await expect(sheet).toBeVisible()
    const spill = await sheet.evaluate((dialog) => {
      const edge = dialog.getBoundingClientRect()
      const out = [...dialog.querySelectorAll('*')]
        .filter((el) => {
          const r = el.getBoundingClientRect()
          return r.width > 1 && (r.right > edge.right + 0.5 || el.scrollWidth > el.clientWidth + 1)
        })
        .map((el) => `${el.tagName.toLowerCase()} ${el.textContent?.trim().slice(0, 30)}`)
      return { scroll: dialog.scrollWidth - dialog.clientWidth, out: out.slice(0, 8) }
    })
    expect.soft(spill, `category sheet at ${width}px`).toEqual({ scroll: 0, out: [] })
    await context.close()
  }
  await owner.goto('/transactions?month=2026-10')
  await owner.getByTestId('transactions').getByRole('button').first().click()
  await owner
    .getByRole('dialog')
    .getByRole('button', { name: `Remove #${longTag}` })
    .click()
  await expect(owner.getByText(`#${longTag} · `)).toHaveCount(0)
})

/** Runs in the page: the page width, and any element that reaches past the screen's edges. */
function overflowReport() {
  const width = window.innerWidth
  const clipsX = (el: Element) => {
    const o = getComputedStyle(el).overflowX
    return o !== 'visible' && el !== document.body && el !== document.documentElement
  }
  const wider: string[] = []
  for (const el of document.body.querySelectorAll('*')) {
    const r = el.getBoundingClientRect()
    if (r.width === 0 || (r.right <= width + 0.5 && r.left >= -0.5)) continue
    let parent = el.parentElement
    let clipped = false
    while (parent && !clipped) {
      clipped = clipsX(parent)
      parent = parent.parentElement
    }
    if (clipped) continue
    const name = `${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}.${String(el.className).slice(0, 60)}`
    wider.push(
      `${name} [${Math.round(r.left)}..${Math.round(r.right)}] ${el.textContent?.trim().slice(0, 30) ?? ''}`,
    )
  }
  return { width, scrollWidth: document.documentElement.scrollWidth, wider: wider.slice(0, 8) }
}

// Near the end, so its account does not change the counts the tests above check.
test('rows can be left out of an import, and stay out next time', async () => {
  const file = [
    'Card statement for card ending 5930',
    'תאריך עסקה,שם בית העסק,סכום חיוב',
    '11/10/2026,Book Nook,30.00,',
    '12/10/2026,Mistaken Charge,99.00,',
    '13/10/2026,Tea House,12.00,',
  ].join('\n')
  const preview = await drop(owner, 'other-card.csv', Buffer.from(file), 'text/csv')
  await expect(preview).toContainText('3 new')
  await preview.getByRole('button', { name: 'Leave Mistaken Charge out of the import' }).click()
  await expect(preview).toContainText('2 new · 1 left out')
  await owner.getByRole('button', { name: 'Import 2 transactions' }).click()
  await expect(owner.getByText('Added 2 transactions to Card ·5930, left out 1.')).toBeVisible()

  // The same file again remembers the row that was left out; it can be put back.
  const again = await drop(owner, 'other-card.csv', Buffer.from(file), 'text/csv')
  await expect(again).toContainText('0 new · 2 already here · 1 left out')
  await expect(owner.getByRole('button', { name: 'Import 0 transactions' })).toBeDisabled()
  await again.getByRole('button', { name: 'Put Mistaken Charge back in the import' }).click()
  await expect(owner.getByRole('button', { name: 'Import 1 transaction' })).toBeEnabled()
})

test('settings show the app version and sign-in activity', async () => {
  await owner.goto('/settings')
  await expect(owner.getByTestId('app-version')).toHaveText(/^Hearthside v\d+\.\d+\.\d+/)
  await expect(owner.getByRole('region', { name: 'Recent sign-in activity' })).toBeVisible()

  // The profile lives in Settings too, and the welcome steps can be shown again.
  await expect(owner.getByRole('combobox', { name: 'Show amounts in' })).toHaveValue('USD')
  await owner.getByRole('combobox', { name: 'Show amounts in' }).selectOption('ILS')
  await owner.getByRole('button', { name: 'Save' }).click()
  await expect(owner.getByText('Saved.')).toBeVisible()
  await owner.getByRole('button', { name: 'Show the welcome steps again' }).click()
  await expect(owner).toHaveURL(/\/welcome$/)
  await owner.goto('/')
  await expect(owner).toHaveURL(/\/welcome$/)
  await owner.getByRole('button', { name: 'Skip the rest' }).click()
  await expect(owner.getByRole('heading', { name: 'Hi Alex' })).toBeVisible()
})

test('a signed-out visitor sees the public page and can ask for an invite', async ({ browser }) => {
  const visitor = await browser.newPage()
  await visitor.goto('/')
  await expect(
    visitor.getByRole('heading', { name: /One home,\s*one clear picture/ }),
  ).toBeVisible()
  await visitor.getByLabel('Get an invite').fill('friend@example.com')
  await visitor.getByRole('button', { name: 'Request an invite' }).click()
  await expect(visitor.getByText(/We’ll email you an invite link/)).toBeVisible()
  await visitor.getByRole('link', { name: 'Sign in', exact: true }).click()
  await expect(visitor).toHaveURL(/\/login$/)
  await visitor.context().close()

  // The owner of the first home runs the server and sees the request.
  await owner.goto('/settings')
  await expect(owner.getByTestId('invite-requests')).toContainText('friend@example.com')

  // Email is off in tests, so answering shows the link to copy and says it wasn't emailed.
  await owner.getByRole('button', { name: 'Send invite' }).click()
  await expect(owner.getByTestId('request-not-emailed')).toBeVisible()
  await expect(owner.getByTestId('request-invite-url')).toContainText('/join/')
})

test('a friend invite starts a separate home', async ({ browser }) => {
  await owner.goto('/settings')
  await owner.getByRole('button', { name: 'Create a friend invite link' }).click()
  const url = (await owner.getByTestId('friend-invite-url').textContent())!.trim()
  expect(url).toMatch(/\/join\/[\w-]+$/)
  const path = new URL(url).pathname

  // It isn't a home invite.
  const wrong = await browser.newPage()
  await wrong.goto(path.replace('/join/', '/invite/'))
  await expect(wrong.getByRole('heading', { name: 'This invite has expired' })).toBeVisible()
  await wrong.context().close()

  const friend = await newDevice(browser)
  await friend.goto(path)
  await expect(friend.getByRole('heading', { name: 'Create your own home' })).toBeVisible()
  await friend.getByLabel('Name of your home').fill('Friend Home')
  await friend.getByLabel('Your name').fill('Jordan')
  await friend.getByRole('button', { name: 'Create passkey and home' }).click()
  await expect(friend.getByTestId('recovery-codes').getByRole('listitem')).toHaveCount(10)
  await friend.getByRole('button', { name: 'I’ve saved them' }).click()
  await expect(friend.getByRole('heading', { name: 'Welcome, Jordan' })).toBeVisible()

  // Jordan owns a home of their own and sees nobody from the first home.
  await friend.goto('/settings')
  await expect(friend.getByTestId('member-list')).toContainText('Jordan')
  await expect(friend.getByTestId('member-list')).not.toContainText('Alex')
  await expect(friend.getByTestId('invite-requests')).toHaveCount(0)

  // The link works once.
  const again = await newDevice(browser)
  await again.goto(path)
  await expect(again.getByRole('heading', { name: 'This invite has expired' })).toBeVisible()
  await again.context().close()
  await friend.context().close()

  // And the first home is unchanged.
  await owner.goto('/settings')
  await expect(owner.getByTestId('member-list')).not.toContainText('Jordan')
  await expect(owner.getByText('1 friend has started a home.')).toBeVisible()
  await owner.context().close()
})
