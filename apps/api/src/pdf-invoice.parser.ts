import { Worker } from 'node:worker_threads';
import type { ParsedInvoiceData, ParsedItem } from './scanner.service.js';
import { positiveIntFromEnv } from './gmail.util.js';

/**
 * Local (no AI) PDF invoice reader: extracts the PDF text layer with pdf.js (via `pdf-parse`)
 * and pulls invoice fields out with rules. Covers Ecuador SRI RIDEs and generic commercial
 * invoices (US / Europe / China, mostly English labels). Scanned PDFs (images without a text
 * layer) are not supported — they raise `PdfNoTextError`.
 */

/** Thrown when the PDF has no usable text layer (typically a scanned image). */
export class PdfNoTextError extends Error {
  constructor() {
    super('PDF has no text layer (scanned image)');
    this.name = 'PdfNoTextError';
  }
}

/** Thrown when a PDF exceeds `MAX_PDF_BYTES` or takes longer than `PDF_PARSE_TIMEOUT_MS` to read. */
export class PdfTooLargeError extends Error {
  constructor(detail: string) {
    super(`PDF is too large to read automatically (${detail})`);
    this.name = 'PdfTooLargeError';
  }
}

/** The read hit `PDF_PARSE_TIMEOUT_MS`. Not cached: it may only have been slow because the CPU was busy. */
export class PdfTimeoutError extends PdfTooLargeError {
  constructor() {
    super(`took over ${PDF_PARSE_TIMEOUT_MS} ms`);
    this.name = 'PdfTimeoutError';
  }
}

const MIN_TEXT_CHARS = 20;

/** Limits so one big or slow PDF cannot hold up a scan (the read itself runs in a worker thread). */
export const MAX_PDF_BYTES = positiveIntFromEnv('MAX_PDF_BYTES', 15 * 1024 * 1024);
export const MAX_PDF_PAGES = positiveIntFromEnv('MAX_PDF_PAGES', 6);
export const PDF_PARSE_TIMEOUT_MS = positiveIntFromEnv('PDF_PARSE_TIMEOUT_MS', 10_000);

/**
 * Pages to read from a PDF with `total` pages: all of them up to `MAX_PDF_PAGES`, otherwise the
 * first two (issuer, number, date) and the last two (totals). `undefined` means every page.
 */
export function pagesToRead(total: number, maxPages = MAX_PDF_PAGES): number[] | undefined {
  if (total <= maxPages) return undefined;
  return [...new Set([1, 2, total - 1, total])].filter((p) => p >= 1 && p <= total);
}

/**
 * Worker-thread source. pdf.js never yields to the event loop while it parses, so a timer on the
 * main thread cannot stop it; a worker can be killed. Plain JS (eval) so it also runs under ts-jest.
 * It asks the main thread which pages to read (`pagesToRead`) once it knows the page count.
 */
const PDF_WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
const { PDFParse } = require(workerData.pdfParsePath);
(async () => {
  const parser = new PDFParse({ data: workerData.data });
  try {
    const { total } = await parser.getInfo();
    parentPort.postMessage({ total });
    const partial = await new Promise((resolve) => parentPort.once('message', resolve));
    const result = await parser.getText(partial ? { partial } : {});
    parentPort.postMessage({ text: result.text || '' });
  } finally {
    await parser.destroy();
  }
})().catch((err) => parentPort.postMessage({ error: String((err && err.message) || err) }));
`;

/** Reads the PDF text layer in a worker that is terminated after `PDF_PARSE_TIMEOUT_MS`. */
function readPdfTextInWorker(buffer: Buffer): Promise<string> {
  return new Promise((resolve, reject) => {
    // A copy, so transferring it to the worker does not detach the caller's buffer.
    const data = new Uint8Array(buffer);
    const worker = new Worker(PDF_WORKER_SOURCE, {
      eval: true,
      workerData: { data, pdfParsePath: require.resolve('pdf-parse') },
      transferList: [data.buffer],
    });
    // Later calls are no-ops: a promise settles once, and terminate() on a dead worker is harmless.
    const finish = (settle: () => void) => {
      clearTimeout(timer);
      void worker.terminate();
      settle();
    };
    const timer = setTimeout(
      () => finish(() => reject(new PdfTimeoutError())),
      PDF_PARSE_TIMEOUT_MS,
    );
    worker.on('message', (msg: { total?: number; text?: string; error?: string }) => {
      if (msg.total !== undefined) worker.postMessage(pagesToRead(msg.total));
      else if (msg.text !== undefined) finish(() => resolve(msg.text!));
      else finish(() => reject(new Error(msg.error)));
    });
    worker.on('error', (err) => finish(() => reject(err)));
    worker.on('exit', (code) => finish(() => reject(new Error(`PDF worker exited with code ${code}`))));
  });
}

export async function extractPdfText(buffer: Buffer): Promise<string> {
  if (buffer.length > MAX_PDF_BYTES) {
    throw new PdfTooLargeError(`${(buffer.length / 1024 / 1024).toFixed(1)} MB`);
  }
  const raw = await readPdfTextInWorker(buffer);
  // pdf-parse appends page separators like "-- 1 of 2 --"; drop them.
  const text = raw.replace(/^-- \d+ of \d+ --$/gm, '').trim();
  if (text.replace(/\s+/g, '').length < MIN_TEXT_CHARS) {
    throw new PdfNoTextError();
  }
  return text;
}

// ---------------------------------------------------------------------------
// Amounts
// ---------------------------------------------------------------------------

/** A number as printed on an invoice: `1,234.56`, `1.234,56`, `1 234,56`, `1234.5`, `100`. */
const AMOUNT_SRC = String.raw`\d{1,3}(?:[.,'  ]\d{3})+(?:[.,]\d{1,6})?|\d+(?:[.,]\d{1,6})?`;

/**
 * Parses a printed amount. With both `.` and `,` present, the last one is the decimal separator.
 * With only one kind, it is a thousands separator when it appears more than once or is followed by
 * exactly 3 digits (`1.234` → 1234); otherwise it is the decimal separator. `decimalHint` forces
 * the decimal separator (SRI RIDEs always use `.`).
 */
export function parseAmount(raw: string, decimalHint?: '.' | ','): number | undefined {
  let s = raw.replace(/[^\d.,-]/g, '');
  if (!/\d/.test(s)) return undefined;
  const negative = s.startsWith('-');
  s = s.replace(/-/g, '');

  let decimal: string | undefined = decimalHint;
  if (!decimal) {
    const lastDot = s.lastIndexOf('.');
    const lastComma = s.lastIndexOf(',');
    if (lastDot >= 0 && lastComma >= 0) {
      decimal = lastDot > lastComma ? '.' : ',';
    } else if (lastDot >= 0 || lastComma >= 0) {
      const sep = lastDot >= 0 ? '.' : ',';
      const occurrences = s.split(sep).length - 1;
      const digitsAfter = s.length - s.lastIndexOf(sep) - 1;
      decimal = occurrences > 1 || digitsAfter === 3 ? undefined : sep;
    }
  }

  const thousands = decimal === '.' ? /,/g : decimal === ',' ? /\./g : /[.,]/g;
  s = s.replace(thousands, '');
  if (decimal === ',') s = s.replace(',', '.');
  const n = Number(s);
  if (!Number.isFinite(n)) return undefined;
  return negative ? -n : n;
}

/** Amounts in `segment`, skipping percentages (`15%`) so `IVA 15% 15.00` yields 15.00. */
function amountsIn(segment: string, decimalHint?: '.' | ','): number[] {
  const re = new RegExp(`(${AMOUNT_SRC})(\\s*%)?`, 'g');
  const out: number[] = [];
  for (const m of segment.matchAll(re)) {
    if (m[2]) continue;
    const n = parseAmount(m[1], decimalHint);
    if (n !== undefined) out.push(n);
  }
  return out;
}

/**
 * Finds the amount printed after a label: the first amount after the label on the same line,
 * or else the first amount on the next line (labels and values in separate columns). Returns the
 * value for the LAST line that matches (totals blocks are at the bottom of the invoice).
 */
function amountAfterLabel(lines: string[], label: RegExp, decimalHint?: '.' | ','): number | undefined {
  let found: number | undefined;
  const re = new RegExp(label.source, label.flags.replace('g', '') + 'g');
  lines.forEach((line, i) => {
    for (const m of line.matchAll(re)) {
      const rest = line.slice(m.index! + m[0].length);
      const sameLine = amountsIn(rest, decimalHint);
      if (sameLine.length > 0) {
        found = sameLine[0];
      } else if (i + 1 < lines.length) {
        const next = amountsIn(lines[i + 1], decimalHint);
        if (next.length > 0) found = next[0];
      }
    }
  });
  return found;
}

/** Tries each label in priority order and returns the first one that yields a value. */
function amountByLabels(lines: string[], labels: RegExp[], decimalHint?: '.' | ','): number | undefined {
  for (const label of labels) {
    const v = amountAfterLabel(lines, label, decimalHint);
    if (v !== undefined) return v;
  }
  return undefined;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

const MONTHS: Record<string, number> = {
  jan: 1, january: 1, ene: 1, enero: 1, januar: 1, janv: 1, janvier: 1,
  feb: 2, february: 2, febrero: 2, februar: 2, fev: 2, fevr: 2, fevrier: 2,
  mar: 3, march: 3, marzo: 3, marz: 3, maerz: 3, mars: 3,
  apr: 4, april: 4, abr: 4, abril: 4, avr: 4, avril: 4,
  may: 5, mayo: 5, mai: 5,
  jun: 6, june: 6, junio: 6, juni: 6, juin: 6,
  jul: 7, july: 7, julio: 7, juli: 7, juil: 7, juillet: 7,
  aug: 8, august: 8, ago: 8, agosto: 8, aout: 8,
  sep: 9, sept: 9, september: 9, septiembre: 9, septembre: 9,
  oct: 10, october: 10, octubre: 10, okt: 10, oktober: 10, octobre: 10,
  nov: 11, november: 11, noviembre: 11, novembre: 11,
  dec: 12, december: 12, dic: 12, diciembre: 12, dez: 12, dezember: 12, decembre: 12,
};

function isoDate(y: number, m: number, d: number): string | undefined {
  if (y < 100) y += 2000;
  if (m < 1 || m > 12 || d < 1 || d > 31 || y < 1990 || y > 2100) return undefined;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCMonth() !== m - 1) return undefined;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

const stripAccents = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '');

/**
 * Finds the first date in `segment`. Numeric `a/b/yyyy` is read as day/month unless `preferMonthFirst`
 * (US invoices), and unambiguous values (> 12) always win.
 */
export function findDate(segment: string, preferMonthFirst = false): string | undefined {
  const s = stripAccents(segment);
  let m: RegExpMatchArray | null;

  // 2026年3月5日 (China)
  if ((m = s.match(/(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/))) return isoDate(+m[1], +m[2], +m[3]);
  // 2026-03-05 / 2026/03/05 / 2026.03.05
  if ((m = s.match(/\b(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\b/))) return isoDate(+m[1], +m[2], +m[3]);
  // 05.03.2026 (Europe: always day first)
  if ((m = s.match(/\b(\d{1,2})\.(\d{1,2})\.(\d{4})\b/))) return isoDate(+m[3], +m[2], +m[1]);
  // 05/03/2026 or 03/05/2026 or 05-03-2026
  if ((m = s.match(/\b(\d{1,2})[/-](\d{1,2})[/-](\d{4}|\d{2})\b/))) {
    const a = +m[1], b = +m[2], y = +m[3];
    if (a > 12) return isoDate(y, b, a);
    if (b > 12) return isoDate(y, a, b);
    return preferMonthFirst ? isoDate(y, a, b) : isoDate(y, b, a);
  }
  // March 5, 2026 / Mar. 5th 2026
  if ((m = s.match(/\b([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/))) {
    const mon = MONTHS[m[1].toLowerCase()];
    if (mon) return isoDate(+m[3], mon, +m[2]);
  }
  // 5 March 2026 / 5-Mar-2026 / 5 de marzo de 2026
  if ((m = s.match(/\b(\d{1,2})(?:st|nd|rd|th)?[\s.-]+(?:de\s+)?([A-Za-z]{3,9})\.?[\s.-]+(?:de\s+)?(\d{4})\b/))) {
    const mon = MONTHS[m[2].toLowerCase()];
    if (mon) return isoDate(+m[3], mon, +m[1]);
  }
  return undefined;
}

function dateAfterLabels(lines: string[], labels: RegExp[], preferMonthFirst: boolean): string | undefined {
  for (const label of labels) {
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(label);
      if (!m) continue;
      const rest = lines[i].slice(m.index! + m[0].length);
      const d = findDate(rest, preferMonthFirst) ?? (i + 1 < lines.length ? findDate(lines[i + 1], preferMonthFirst) : undefined);
      if (d) return d;
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Ecuador (SRI RIDE)
// ---------------------------------------------------------------------------

/** Módulo 11 check digit used by the SRI for the 49-digit clave de acceso. */
function sriCheckDigit(first48: string): number {
  let sum = 0;
  let weight = 2;
  for (let i = first48.length - 1; i >= 0; i--) {
    sum += Number(first48[i]) * weight;
    weight = weight === 7 ? 2 : weight + 1;
  }
  const dv = 11 - (sum % 11);
  return dv === 11 ? 0 : dv === 10 ? 1 : dv;
}

export function isValidClaveAcceso(clave: string): boolean {
  if (!/^\d{49}$/.test(clave)) return false;
  if (sriCheckDigit(clave.slice(0, 48)) !== Number(clave[48])) return false;
  return isoDate(+clave.slice(4, 8), +clave.slice(2, 4), +clave.slice(0, 2)) !== undefined;
}

/** Finds a valid clave de acceso, even when the PDF splits it with spaces or line breaks. */
function findClaveAcceso(text: string): string | undefined {
  const joined = text.replace(/(\d)\s+(?=\d)/g, '$1');
  for (const run of joined.match(/\d{49,}/g) || []) {
    for (let i = 0; i + 49 <= run.length; i++) {
      const candidate = run.slice(i, i + 49);
      if (isValidClaveAcceso(candidate)) return candidate;
    }
  }
  return undefined;
}

const RIDE_MARKERS = /CLAVE\s+DE\s+ACCESO|N[UÚ]MERO\s+DE\s+AUTORIZACI[OÓ]N|R\.?\s*U\.?\s*C\.?\s*[:.]?\s*\d{13}\b/i;

const RIDE_LABEL_LINE = /^(?:R\.?\s*U\.?\s*C|FACTURA|No\.|N[UÚ]MERO|AMBIENTE|EMISI[OÓ]N|CLAVE|FECHA|OBLIGADO|CONTRIBUYENTE|AGENTE|DIRECCI[OÓ]N|\d)/i;

function rideSupplierName(lines: string[]): string | undefined {
  const idx = lines.findIndex(l => /^\s*Dir(?:ecci[oó]n|\.)?\s*Matriz/i.test(l));
  if (idx > 0) {
    for (let i = idx - 1; i >= Math.max(0, idx - 4); i--) {
      const l = lines[i].trim();
      if (l && /[A-Za-zÁÉÍÓÚÑáéíóúñ]{2}/.test(l) && !RIDE_LABEL_LINE.test(l)) return l;
    }
  }
  // Some RIDEs label the issuer explicitly; skip the buyer's "Razón Social / Nombres y Apellidos".
  for (const l of lines) {
    const m = l.match(/^\s*(?:Raz[oó]n\s+Social(?!\s*\/)|Emisor)\s*[:.]\s*(.+)$/i);
    if (m && !/nombres/i.test(l)) return m[1].trim();
  }
  return undefined;
}

/**
 * RIDE detail rows: `code [auxCode] qty description unitPrice discount total`. A row is only
 * accepted when qty × unitPrice − discount ≈ total, which filters out headers and totals lines.
 */
function rideItems(lines: string[]): ParsedItem[] | undefined {
  const items: ParsedItem[] = [];
  const amountToken = /^\d+(?:\.\d+)?$/;
  for (const line of lines) {
    const tokens = line.trim().split(/\s+/);
    if (tokens.length < 6) continue;
    const [p, d, t] = tokens.slice(-3);
    if (![p, d, t].every(x => amountToken.test(x))) continue;
    const price = Number(p), discount = Number(d), total = Number(t);
    for (const qtyPos of [1, 2]) {
      const q = tokens[qtyPos];
      if (!amountToken.test(q) || qtyPos >= tokens.length - 4) continue;
      const qty = Number(q);
      if (qty > 0 && Math.abs(qty * price - discount - total) <= 0.02) {
        const nombre = tokens.slice(qtyPos + 1, -3).join(' ');
        if (/[A-Za-zÁÉÍÓÚÑáéíóúñ]/.test(nombre)) {
          items.push({ nombre, cantidad: qty, precioUnitario: price, total });
        }
        break;
      }
    }
  }
  return items.length > 0 ? items : undefined;
}

/** A document that is not an invoice or credit note (withholding, delivery note, payment, proforma…). */
export class UnsupportedDocumentError extends Error {
  constructor(readonly documentType: string) {
    super(`Unsupported document type: ${documentType}`);
    this.name = 'UnsupportedDocumentError';
  }
}

/** SRI document codes (`codDoc`, digits 9-10 of the clave de acceso) that are not invoices. */
export const SRI_NOT_INVOICE: Record<string, string> = { '05': 'notaDebito', '06': 'guiaRemision', '07': 'comprobanteRetencion' };

function parseEcuadorRide(text: string, lines: string[]): ParsedInvoiceData {
  const claveAcceso = findClaveAcceso(text);
  const codDoc = claveAcceso?.slice(8, 10);
  if (codDoc && SRI_NOT_INVOICE[codDoc]) throw new UnsupportedDocumentError(SRI_NOT_INVOICE[codDoc]);

  let supplierRuc = text.match(/R\.?\s*U\.?\s*C\.?\s*[:.]?\s*(\d{13})\b/i)?.[1];
  let numeroFactura = text.match(/\b(\d{3})-(\d{3})-(\d{9})\b/)?.[0];
  let fechaEmision = dateAfterLabels(lines, [/Fecha\s+(?:de\s+)?Emisi[oó]n/i], false);

  // The clave de acceso encodes date, RUC, series and sequential: trust it over loose text.
  if (claveAcceso) {
    fechaEmision = isoDate(+claveAcceso.slice(4, 8), +claveAcceso.slice(2, 4), +claveAcceso.slice(0, 2)) ?? fechaEmision;
    supplierRuc = claveAcceso.slice(10, 23);
    const serie = claveAcceso.slice(24, 30);
    numeroFactura = `${serie.slice(0, 3)}-${serie.slice(3, 6)}-${claveAcceso.slice(30, 39)}`;
  }

  const subtotal = amountByLabels(lines, [/SUBTOTAL\s+SIN\s+IMPUESTOS/i, /SUBTOTAL\s+\d{1,2}\s*%/i, /\bSUBTOTAL\b/i], '.');
  const iva = amountByLabels(lines, [/\bIVA\s+\d{1,2}\s*%/i, /\bIVA\b/i], '.');
  const total = amountByLabels(lines, [/VALOR\s+TOTAL/i, /IMPORTE\s+TOTAL/i, /TOTAL\s+A\s+PAGAR/i], '.');

  return {
    tipoDocumento: codDoc === '01' ? 'factura' : codDoc === '04' ? 'notaCredito' : undefined,
    claveAcceso,
    supplierRuc,
    supplierName: rideSupplierName(lines),
    numeroFactura,
    fechaEmision,
    subtotal,
    iva,
    total,
    moneda: 'USD',
    items: rideItems(lines),
  };
}

// ---------------------------------------------------------------------------
// Generic / international commercial invoices
// ---------------------------------------------------------------------------

const GRAND_TOTAL_LABELS: RegExp[] = [/价税合计/, /\bgrand\s+total\b/i];
const DUE_LABEL = /\b(?:total|amount)\s+(?:amount\s+)?due\b/i;
const BALANCE_LABEL = /\bbalance\s+(?:amount\s+)?due\b/i;
const INVOICED_LABELS: RegExp[] = [
  /\binvoice\s+(?:total|amount)\b/i,
  /\btotal\s+amount\b/i,
  /\bgesamt(?:betrag|summe)\b|\brechnungsbetrag\b/i,
  /\btotal\s+TTC\b|\bnet\s+[àa]\s+payer\b/i,
  /\btotal\s+a\s+pagar\b|\bimporte\s+total\b/i,
];
const PLAIN_TOTAL_LABEL =
  /(?<!sub[\s-]?)\btotal\b(?!\s*(?:tax|vat|iva|gst|ht\b|net|excl|before|qty|quantity|items?|pcs|units?|discount|weight|cartons?|packages?|cbm|volume))/i;
const PARTLY_PAID_RE = /\b(?:amount\s+paid|payments?\s+(?:received|made|applied)|deposit\s+(?:paid|received)|less\s+(?:payments?|deposit))\b/i;

/** Once part of the invoice is paid, what is due is no longer the invoice total. */
const totalLabels = (text: string): RegExp[] =>
  PARTLY_PAID_RE.test(text)
    ? [...GRAND_TOTAL_LABELS, ...INVOICED_LABELS, PLAIN_TOTAL_LABEL, DUE_LABEL, BALANCE_LABEL]
    : [...GRAND_TOTAL_LABELS, DUE_LABEL, ...INVOICED_LABELS, BALANCE_LABEL, PLAIN_TOTAL_LABEL];

const SUBTOTAL_LABELS: RegExp[] = [
  /\bsub[\s-]?total\b/i,
  /\bnet\s+(?:amount|total)\b|\btotal\s+net\b|\btotal\s+excl(?:\.|uding)?\s*(?:vat|tax)?\b/i,
  /\bnettobetrag\b|\bzwischensumme\b|\bsumme\s+netto\b/i,
  /\btotal\s+HT\b|\bmontant\s+HT\b/i,
  /\bbase\s+imponible\b/i,
];

const TAX_LABELS: RegExp[] = [
  /\btotal\s+(?:tax|vat)\b/i,
  /(?<!\b(?:incl|excl|inkl|zzgl|plus)\.?\s*|\b(?:including|excluding|before|after|ohne|hors)\s+)\b(?:sales\s+tax|vat|tax|gst|mwst\.?|ust\.?|umsatzsteuer|tva|iva)\b(?!\s*(?:id|no\b|no\.|number|num|#|reg|registration|code|identification|exempt|rate\b|invoice))/i,
];

const INVOICE_NUMBER_RE = new RegExp(
  [
    String.raw`发票号码`,
    String.raw`\binvoice\s*(?:no\.?|number|num\.?|nr\.?|#|id)`,
    String.raw`\binv\.?\s*(?:no\.?|#)`,
    String.raw`\b(?:commercial|proforma|tax)\s+invoice\s*(?:no\.?|#|number)?`,
    String.raw`\brechnungs?-?\s*(?:nr\.?|nummer)`,
    String.raw`\bfacture\s*(?:n[°ºo]\.?|num[ée]ro)`,
    String.raw`\bfactura\s*(?:n[°ºo]\.?|n[úu]mero)`,
    String.raw`\binvoice\b`,
  ].join('|'),
  'i',
);

const TAX_ID_RE = new RegExp(
  String.raw`(?:VAT\s*(?:Reg(?:istration)?\.?\s*)?(?:No\.?|Number|ID)|USt-?Id(?:Nr)?\.?|Steuer-?Nr\.?|N[°º]\s*TVA|TVA\s+intracom\w*|Tax\s*(?:ID|No\.?|Number)|EIN|TIN|NIF|CIF|USCC|Unified\s+Social\s+Credit\s+Code|纳税人识别号|统一社会信用代码)` +
    String.raw`[\s.:#/：]*([A-Z]{0,2}[A-Z0-9][A-Z0-9\- ]{5,22}[A-Z0-9])`,
  'i',
);

const COMPANY_SUFFIX_RE =
  /\b(?:Co\.,?\s*Ltd\.?|Ltd\.?|Limited|LLC|L\.L\.C\.|Inc\.?|Corp\.?|Corporation|GmbH|AG|S\.A\.S?\.?|S\.L\.U?\.?|S\.r\.l\.|SRL|B\.V\.|N\.V\.|SAS|SARL|Oy|AB|A\/S|PLC|Pty|有限公司)(?=\s|$|[,.])/i;

const SELLER_LABEL_RE = /^\s*(?:seller|supplier|vendor|exporter|shipper|from|beneficiary|issued\s+by|销售方|销方)\s*[:：]?\s*/i;
/** Payment details such as "Beneficiary Account Number: …", which are not the seller's name. */
const BANK_DETAIL_RE = /^(?:bank\s*)?(?:(?:account|acct|a\/c)\.?\s*(?:number|no\b|name|holder|#|[:：]|\d|$)|(?:iban|swift|bic|routing|aba)\b|(?:name|address|branch)?\s*(?:[:：]|$))/i;
const BUYER_LABEL_RE = /\b(?:bill(?:ed)?\s+to|ship(?:ped)?\s+to|sold\s+to|invoice\s+to|customer|buyer|consignee|client|recipient|购买方|购方)\b/i;

function genericSupplierName(lines: string[]): string | undefined {
  // 1. Explicit seller label: name on the same line or the next one.
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(SELLER_LABEL_RE);
    if (!m) continue;
    const rest = lines[i].slice(m[0].length).replace(/^(?:名称|name)\s*[:：]\s*/i, '').trim();
    const candidate = rest || lines[i + 1]?.trim();
    if (candidate && /[A-Za-z一-鿿]{2}/.test(candidate) && !candidate.includes('@') && !BANK_DETAIL_RE.test(candidate)) return candidate;
  }
  // 2. First line with a company suffix that is not inside a buyer/ship-to block.
  let buyerBlockUntil = -1;
  for (let i = 0; i < lines.length; i++) {
    if (BUYER_LABEL_RE.test(lines[i])) buyerBlockUntil = i + 3;
    if (i <= buyerBlockUntil) continue;
    const l = lines[i].trim();
    if (/^(?:(?:beneficiary|receiving|intermediary)(?:'s)?\s+)?bank\b.*[:：]/i.test(l)) continue;
    if (COMPANY_SUFFIX_RE.test(l) && l.length <= 120) return l;
  }
  return undefined;
}

function detectCurrency(text: string): string | undefined {
  const code = text.match(/\b(USD|EUR|GBP|CNY|RMB|JPY|CHF|CAD|AUD|HKD|MXN|COP|PEN|CLP)\b/);
  if (code) return code[1] === 'RMB' ? 'CNY' : code[1];
  if (/€/.test(text)) return 'EUR';
  if (/£/.test(text)) return 'GBP';
  if (/[¥￥]|人民币|发票/.test(text)) return 'CNY';
  if (/\$/.test(text)) return 'USD';
  return undefined;
}

const PROFORMA = String.raw`pro[-\s]?forma(?:\s+invoice)?|factura\s+pro-?forma`;
const INVOICE_TITLE_RE = /^(?:(?:commercial|tax|sales)\s+)?invoice$/i;

/** Quotes and orders that look like invoices, told apart by their title: an invoice may mention them. */
function nonInvoiceTitle(lines: string[]): string | undefined {
  if (lines.some((l) => INVOICE_TITLE_RE.test(l))) return undefined;
  if (lines.some((l) => new RegExp(`^(?:${PROFORMA})$`, 'i').test(l))) return 'proforma';
  // The rest may also be references ("Proforma Invoice No. 12") in a document with its own invoice number.
  if (lines.some((l) => /^invoice\s*(?:no\b|number|#)/i.test(l))) return undefined;
  if (lines.some((l) => new RegExp(`^(?:${PROFORMA})\\s*(?:no\\b|number|#|:)`, 'i').test(l))) return 'proforma';
  return lines.some((l) => /^order\s+confirmation\s*(?:$|no\b|number|#|:)/i.test(l)) ? 'orderConfirmation' : undefined;
}

function parseGeneric(text: string, lines: string[]): ParsedInvoiceData {
  const notInvoice = nonInvoiceTitle(lines);
  if (notInvoice) throw new UnsupportedDocumentError(notInvoice);
  const moneda = detectCurrency(text);

  let numeroFactura: string | undefined;
  for (const line of lines) {
    const m = line.match(INVOICE_NUMBER_RE);
    if (!m) continue;
    const rest = line.slice(m.index! + m[0].length);
    const num = rest.match(/^[\s.:#：°º-]*([A-Z0-9][A-Z0-9\-/.]{1,30})/i)?.[1]?.replace(/[.\-/]+$/, '');
    if (num && /\d/.test(num) && !/^date$/i.test(num)) {
      numeroFactura = num;
      break;
    }
  }

  const fechaEmision = dateAfterLabels(
    lines,
    [/开票日期/, /\binvoice\s+date\b|\bdate\s+of\s+(?:issue|invoice)\b|\bissue\s+date\b/i, /\brechnungsdatum\b|\bdate\s+de\s+facture\b|\bfecha\s+(?:de\s+)?emisi[oó]n\b/i, /\bdate\b|\bdatum\b|\bfecha\b/i],
    moneda === 'USD' && !/[€£]/.test(text),
  );

  const taxId = text.match(TAX_ID_RE)?.[1]?.replace(/\s+/g, '');

  return {
    supplierRuc: taxId && (taxId.match(/\d/g) || []).length >= 5 ? taxId : undefined,
    supplierName: genericSupplierName(lines),
    numeroFactura,
    fechaEmision,
    subtotal: amountByLabels(lines, SUBTOTAL_LABELS),
    iva: amountByLabels(lines, TAX_LABELS),
    total: amountByLabels(lines, totalLabels(text)),
    moneda,
  };
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Turns the text of an invoice PDF into `ParsedInvoiceData`. Always tags `origen: 'pdf'` and sets
 * `needsReview` when the total is missing or `subtotal + iva` does not match it (> 1% off).
 */
export function parseInvoiceText(text: string): ParsedInvoiceData {
  const lines = text.split(/\r?\n/).map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const data = RIDE_MARKERS.test(text) ? parseEcuadorRide(text, lines) : parseGeneric(text, lines);

  for (const key of ['subtotal', 'iva', 'total'] as const) {
    if (data[key] !== undefined) data[key] = round2(data[key]!);
  }

  let needsReview = data.total === undefined || data.total <= 0;
  if (!needsReview && data.subtotal !== undefined) {
    const expected = data.subtotal + (data.iva ?? 0);
    if (Math.abs(expected - data.total!) > Math.max(0.02, data.total! * 0.01)) needsReview = true;
  }

  const result: ParsedInvoiceData = { ...data, origen: 'pdf' };
  if (needsReview) result.needsReview = true;
  for (const k of Object.keys(result) as (keyof ParsedInvoiceData)[]) {
    if (result[k] === undefined) delete result[k];
  }
  return result;
}

/** Minimum fields for a PDF result to count as an invoice instead of a failure. */
export function hasMinimumInvoiceFields(data: ParsedInvoiceData): boolean {
  return !!data.total && !!(data.supplierRuc || data.supplierName || data.numeroFactura);
}
