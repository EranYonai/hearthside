import { isUsable, mapColumns } from './columns'
import type { Sheet } from './table'

export interface Word {
  text: string
  x: number
  right: number
  y: number
  /** Font size in points, when the PDF says. */
  size?: number
}

/** Header words that start a statement table, in English or Hebrew exports. */
const HEADER_HINTS = [/^date$/i, /^debit$/i, /^credit$/i, /^תאריך$/, /^חובה$/, /^זכות$/, /^סכום$/]
const DEFAULT_SIZE = 8
/** Gap between words (in points) that separates two header cells. */
const CELL_GAP = 12
const LINE_TOLERANCE = 2.5

async function loadPdfJs() {
  // Register the worker in-process so no separate worker file has to be served.
  // @ts-expect-error -- pdf.js ships no typings for its worker module
  const worker: unknown = await import('pdfjs-dist/legacy/build/pdf.worker.mjs')
  ;(globalThis as { pdfjsWorker?: unknown }).pdfjsWorker = worker
  return import('pdfjs-dist/legacy/build/pdf.mjs')
}

async function pageWords(bytes: Uint8Array): Promise<Word[][]> {
  const pdfjs = await loadPdfJs()
  const task = pdfjs.getDocument({
    data: bytes.slice(),
    disableFontFace: true,
    useSystemFonts: false,
    verbosity: 0,
  })
  const doc = await task.promise
  try {
    const pages: Word[][] = []
    for (let p = 1; p <= Math.min(doc.numPages, 200); p++) {
      const page = await doc.getPage(p)
      const content = await page.getTextContent()
      const words: Word[] = []
      for (const item of content.items) {
        if (!('str' in item) || !item.str.trim()) continue
        const [, , , , x, y] = item.transform as number[]
        const size = item.height || Math.abs((item.transform as number[])[3] ?? 0) || undefined
        words.push({
          text: item.str.trim(),
          x: x!,
          right: x! + item.width,
          y: y!,
          ...(size ? { size } : {}),
        })
      }
      pages.push(words)
      page.cleanup()
    }
    return pages
  } finally {
    await task.destroy()
  }
}

/** Group words into lines (top to bottom), each sorted left to right. */
export function toLines(words: readonly Word[]): Word[][] {
  const sorted = [...words].sort((a, b) => b.y - a.y || a.x - b.x)
  const lines: Word[][] = []
  for (const w of sorted) {
    const line = lines.at(-1)
    if (line && Math.abs(line[0]!.y - w.y) <= LINE_TOLERANCE) line.push(w)
    else lines.push([w])
  }
  for (const line of lines) line.sort((a, b) => a.x - b.x)
  return lines
}

interface Column {
  label: string
  left: number
  right: number
}

const HEBREW = /[\u0590-\u05ff]/

/** Hebrew statements run right to left: their columns line up on the right edge. */
function isRtl(line: readonly Word[]): boolean {
  return line.filter((w) => HEBREW.test(w.text)).length * 2 > line.length
}

/** Hebrew text comes out with mirrored brackets in some PDFs: ")ללא" is "(ללא". */
function unmirror(text: string): string {
  return HEBREW.test(text) ? text.replace(/[()]/g, (c) => (c === '(' ? ')' : '(')) : text
}

/** Join words in reading order: right to left when they are Hebrew. */
function joinWords(words: readonly Word[], rtl = words.some((w) => HEBREW.test(w.text))): string {
  const ordered = [...words].sort((a, b) => (rtl ? b.x - a.x : a.x - b.x))
  return ordered.map((w) => (rtl ? unmirror(w.text) : w.text)).join(' ')
}

function sizeOf(words: readonly Word[]): number {
  return Math.max(...words.map((w) => w.size ?? 0), 0) || DEFAULT_SIZE
}

/** Merge header words into cells: "Balance" "(NIS)" stays one column. */
function headerColumns(line: readonly Word[]): Column[] {
  const cols: Column[] = []
  for (const w of line) {
    const last = cols.at(-1)
    if (last && w.x - last.right < CELL_GAP) {
      last.label += ` ${w.text}`
      last.right = w.right
    } else cols.push({ label: w.text, left: w.x, right: w.right })
  }
  return cols
}

/**
 * Right-to-left headers sit close together, so only a word space joins two words into one
 * label. Labels read right to left.
 */
function rtlHeaderColumns(line: readonly Word[]): Column[] {
  const gap = sizeOf(line) * 0.3
  const groups: Word[][] = []
  for (const w of line) {
    const last = groups.at(-1)
    if (last && w.x - last.at(-1)!.right < gap) last.push(w)
    else groups.push([w])
  }
  return groups.map((g) => ({ label: joinWords(g, true), left: g[0]!.x, right: g.at(-1)!.right }))
}

function columnsFor(line: readonly Word[], rtl: boolean): Column[] {
  return rtl ? rtlHeaderColumns(line) : headerColumns(line)
}

function isHeader(line: readonly Word[]): boolean {
  if (line.some((w) => /\d/.test(w.text))) return false
  if (HEADER_HINTS.filter((re) => line.some((w) => re.test(w.text))).length < 2) return false
  return isUsable(mapColumns(columnsFor(line, isRtl(line)).map((c) => c.label)))
}

/** Index of the column whose span is closest to the word's centre; -1 when far outside the table. */
function columnFor(cols: readonly Column[], w: Word): number {
  const centre = (w.x + w.right) / 2
  const last = cols.at(-1)!
  if (w.x > last.right + CELL_GAP * 2) return -1
  let best = 0
  let bestDistance = Infinity
  cols.forEach((c, i) => {
    const distance = centre < c.left ? c.left - centre : centre > c.right ? centre - c.right : 0
    if (distance < bestDistance) {
      best = i
      bestDistance = distance
    }
  })
  return best
}

const EDGE_TOLERANCE = 2

/**
 * Right-to-left columns: a word belongs to the first column whose right edge is at or past
 * its own right edge. -1 when it sits outside the table.
 */
function rtlColumnFor(cols: readonly Column[], w: Word): number {
  if (w.right < cols[0]!.left - CELL_GAP * 2) return -1
  return cols.findIndex((c) => w.right <= c.right + EDGE_TOLERANCE)
}

const DATE_RE = /^\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}$/
/** "סה"כ חיוב לתאריך 02/12/26": the date a card statement is charged. */
const CHARGE_DATE_RE =
  /(?:סה["״]?כ|סך הכל)[^\d]{0,25}?חיוב[^\d]{0,15}?(\d{1,2}[/.]\d{1,2}[/.]\d{2,4})(?!\d)/
const CHARGE_LABEL = 'תאריך חיוב'

interface Table {
  cols: Column[]
  rtl: boolean
  dateCol: number
  textCol: number
  /** Index in rows of the header row, when this table emitted it. */
  headerRow: number | undefined
  /** Y and size of the last header line, while more header lines may follow. */
  headerY: number | undefined
}

function tableFields(table: Table) {
  const map = mapColumns(table.cols.map((c) => c.label))
  table.dateCol = map.date ?? 0
  table.textCol = map.description ?? 1
}

/**
 * Turn the words of a text PDF statement into table rows by where they sit on the page.
 * Columns come from the header line; lines without a date continue the row above.
 * Hebrew (right-to-left) statements may have headers over several lines, and a card
 * statement's charge date, from its total line, is added to each row as a column.
 */
export function wordsToRows(pages: readonly (readonly Word[])[]): string[][] {
  const rows: string[][] = []
  let table: Table | undefined
  let headerEmitted = false
  /** Rows that are table headers, and the labels of the last one kept. */
  const headers: number[] = []
  let lastLabels = ''
  /** A new header is dropped once complete if it repeats the last one (a page break). */
  const settleHeader = () => {
    if (!table || table.headerRow === undefined) return
    const labels = JSON.stringify(rows[table.headerRow])
    if (labels === lastLabels && table.headerRow === rows.length - 1) rows.pop()
    else {
      headers.push(table.headerRow)
      lastLabels = labels
    }
    table.headerRow = undefined
  }
  /** Index of the first row each charge date covers, from the total line below it. */
  const charges: { upTo: number; date: string }[] = []
  let lastRowY: number | undefined
  for (const words of pages) {
    lastRowY = undefined
    for (const line of toLines(words)) {
      const size = sizeOf(line)
      if (isHeader(line)) {
        settleHeader()
        const rtl = isRtl(line)
        table = {
          cols: columnsFor(line, rtl),
          rtl,
          dateCol: 0,
          textCol: 1,
          headerRow: undefined,
          headerY: rtl ? line[0]!.y : undefined,
        }
        tableFields(table)
        // Each table keeps its own header row: a statement can hold tables with different
        // columns (purchases abroad, then local ones).
        table.headerRow = rows.length
        rows.push(table.cols.map((c) => c.label))
        headerEmitted = true
        lastRowY = undefined
        continue
      }
      // More lines of a right-to-left header: "סכום החיוב" over "ב- ₪".
      if (
        table?.headerY !== undefined &&
        table.headerY - line[0]!.y <= size * 1.6 &&
        !line.some((w) => /\d/.test(w.text))
      ) {
        const byCol: Word[][] = table.cols.map(() => [])
        for (const w of line) {
          const i = rtlColumnFor(table.cols, w)
          if (i >= 0) byCol[i]!.push(w)
        }
        byCol.forEach((ws, i) => {
          if (ws.length) table!.cols[i]!.label += ` ${joinWords(ws, true)}`
        })
        table.headerY = line[0]!.y
        tableFields(table)
        if (table.headerRow !== undefined) rows[table.headerRow] = table.cols.map((c) => c.label)
        continue
      }
      settleHeader()
      const text = joinWords(line, isRtl(line))
      const charge = CHARGE_DATE_RE.exec(text)
      if (charge) charges.push({ upTo: rows.length, date: charge[1]! })
      if (!table) {
        // Keep the title block as plain text rows; it names the account.
        if (!headerEmitted) rows.push([text])
        continue
      }
      table.headerY = undefined
      const cellWords: Word[][] = table.cols.map(() => [])
      for (const w of line) {
        const i = table.rtl ? rtlColumnFor(table.cols, w) : columnFor(table.cols, w)
        if (i >= 0) cellWords[i]!.push(w)
      }
      const cells = cellWords.map((ws) =>
        table!.rtl ? (ws.length ? joinWords(ws) : '') : ws.map((w) => w.text).join(' '),
      )
      if (cells.every((c) => !c)) continue
      if (DATE_RE.test(cells[table.dateCol]!)) {
        rows.push(cells)
        lastRowY = line[0]!.y
        continue
      }
      const prev = rows.at(-1)
      if (!prev || !DATE_RE.test(prev[table.dateCol] ?? '')) continue
      const filled = cells.filter(Boolean).length
      if (table.rtl) {
        // A wrapped cell (a long amount, the city under the merchant) sits right below its
        // row; detail lines that run across the table are skipped.
        if (filled > 2 || lastRowY === undefined || lastRowY - line[0]!.y > size * 1.6) continue
        cells.forEach((c, i) => {
          if (c) prev[i] = prev[i] ? `${prev[i]} ${c}` : c
        })
        lastRowY = line[0]!.y
      } else if (cells[table.textCol] && filled === 1) {
        // A wrapped description: add the text to the row above, ignore stray marks.
        prev[table.textCol] = `${prev[table.textCol]} ${cells[table.textCol]}`.trim()
      }
    }
  }
  settleHeader()
  addChargeDates(rows, headers, charges)
  return rows
}

/** Give every row the charge date of the total line that follows it (or the last one). */
function addChargeDates(
  rows: string[][],
  headers: readonly number[],
  charges: readonly { upTo: number; date: string }[],
) {
  if (charges.length === 0) return
  headers.forEach((h, n) => {
    const header = rows[h]!
    if (mapColumns(header).postedDate !== undefined) return
    const width = header.length
    header.push(CHARGE_LABEL)
    const end = headers[n + 1] ?? rows.length
    for (let i = h + 1; i < end; i++) {
      const row = rows[i]!
      const date = (charges.find((c) => c.upTo > i) ?? charges.at(-1)!).date
      while (row.length < width) row.push('')
      row.push(date)
    }
  })
}

export async function readPdf(bytes: Uint8Array, name = 'PDF'): Promise<Sheet[]> {
  return [{ name, rows: wordsToRows(await pageWords(bytes)) }]
}
