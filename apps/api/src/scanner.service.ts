import { google, Auth, gmail_v1 } from 'googleapis';
import AdmZip from 'adm-zip';
import * as xml2js from 'xml2js';
import {
  extractPdfText,
  hasMinimumInvoiceFields,
  parseInvoiceText,
  PdfNoTextError,
  PdfTooLargeError,
  PdfTimeoutError,
  SRI_NOT_INVOICE,
  UnsupportedDocumentError,
} from './pdf-invoice.parser.js';
import { GmailReauthRequiredError, isRetryableGmailError, mapWithConcurrency, positiveIntFromEnv, SCAN_CONCURRENCY, withRetry } from './gmail.util.js';

export interface ScanRequest {
  authClient: Auth.OAuth2Client;
  /** Authorized senders: only mail sent by one of these addresses is read. */
  supplierEmails?: string[];
  sinceDate?: string; // ISO date string
  /** Enables the processed-message cache when the service has one. */
  accountEmail?: string;
  /** Aborted when the client disconnects: the scan stops calling Gmail and rejects. */
  signal?: AbortSignal;
}

export interface ScanSentRequest {
  authClient: Auth.OAuth2Client;
  /** Authorized recipients: only mail sent to one of these addresses is read. */
  clientEmails?: string[];
  sinceDate?: string; // ISO date string
  accountEmail?: string;
  signal?: AbortSignal;
}

export interface ParsedItem {
  /** The seller's own product code. Only set from XML, when the document has one. */
  codigo?: string;
  nombre: string;
  cantidad: number;
  precioUnitario: number;
  total?: number;
}

export interface ParsedInvoiceData {
  messageId?: string;
  attachmentId?: string;
  claveAcceso?: string;
  supplierRuc?: string;
  supplierName?: string;
  numeroFactura?: string;
  fechaEmision?: string;
  subtotal?: number;
  iva?: number;
  total?: number;
  moneda?: string;
  items?: ParsedItem[];
  filename?: string;
  senderEmail?: string;
  recipientEmail?: string;
  /** Where the data came from: the structured XML or the PDF's text (rule-based, less reliable). */
  origen?: 'xml' | 'pdf';
  /** Set from XML and from Ecuadorian PDFs with a valid clave de acceso. A credit note's total is positive: subtract it, don't add it. */
  tipoDocumento?: 'factura' | 'notaCredito';
  /** Set on PDF results when the total is missing or does not match subtotal + iva. */
  needsReview?: boolean;
}

/** Reported in `fallidas` for scanned PDFs (no text layer) when the message has no XML invoice. */
export const PDF_NO_TEXT_ERROR = 'PDF has no text layer (scanned image), review this invoice manually';
/** Reported in `fallidas` when a PDF's text has no total or no issuer/number to identify the invoice. */
export const PDF_MISSING_FIELDS_ERROR = 'PDF text is missing the total or the RUC/name/invoice number, review this invoice manually';

/** Reported in `fallidas` when a PDF is over `MAX_PDF_BYTES` or takes too long to read. */
export const PDF_TOO_LARGE_ERROR = 'PDF is too large to read automatically, review this invoice manually';

/** Reported in `fallidas`, followed by the type, for tax documents that are not invoices. */
export const NOT_AN_INVOICE_ERROR = 'Document is not an invoice';

const NOT_INVOICE_DTE = new Set(['50', '52', '56']); // guías de despacho, nota de débito
const NOT_INVOICE_CFDI = new Set(['P', 'T', 'N']); // pago, traslado, nómina
const NOT_INVOICE_ROOTS = new Set([
  'comprobanteretencion', 'guiaremision', 'notadebito', // SRI
  'debitnote', 'despatchadvice', 'receiptadvice', 'applicationresponse', // UBL
  'retenciones', // CFDI de retenciones
]);

/** `/download-pdf` found no PDF, or several and cannot tell which one was asked for. */
export class PdfNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PdfNotFoundError';
  }
}

const baseName = (name: string) => name.split('/').pop() || name;

/** File name without folder, extension or the suffix SRI/e-invoicing systems add to signed XMLs. */
const fileStem = (name: string) =>
  baseName(name).toLowerCase().replace(/\.[^.]*$/, '').replace(/[-_ ]*(?:autorizado|firmado|signed)$/, '');

/** The PDF that goes with the XML `name`: the one with the same name, or else the only PDF of the only XML. */
function pdfFor<T>(pdfs: T[], nameOf: (pdf: T) => string, name: string, xmlCount: number): T | undefined {
  const sameName = pdfs.filter((pdf) => fileStem(nameOf(pdf)) === fileStem(name));
  if (sameName.length > 0) return sameName.length === 1 ? sameName[0] : undefined;
  return pdfs.length === 1 && xmlCount <= 1 ? pdfs[0] : undefined;
}

/** Whether a PDF is the printed version of an invoice already read from the XML. */
function isSameInvoice(pdf: ParsedInvoiceData, xml: ParsedInvoiceData, onlyCandidate: boolean): boolean {
  if (pdf.claveAcceso && xml.claveAcceso) return pdf.claveAcceso === xml.claveAcceso;
  const number = (inv: ParsedInvoiceData) => (inv.numeroFactura ?? '').replace(/[^a-z0-9]/gi, '').toUpperCase().replace(/^0+/, '');
  const [a, b] = [number(pdf), number(xml)];
  if (a && a === b) return true;
  // The PDF may show the number without its series (000123), or be misread: with one PDF per XML an
  // equal total is enough.
  const compatible = onlyCandidate || a.endsWith(b) || b.endsWith(a);
  return compatible && pdf.total === xml.total;
}

export interface FailedInvoice {
  messageId: string;
  filename?: string;
  error: string;
}

export type ScanDirection = 'received' | 'sent';

/** Quality metrics for one scan: how invoices were read and how many need a human. */
export interface ScanSummary {
  mensajes: number;
  xml: number;
  pdf: number;
  needsReview: number;
  duplicados: number;
  cached: number;
  fallidas: number;
  fallidasPorTipo: Record<string, number>;
}

export interface ScanResult {
  facturas: ParsedInvoiceData[];
  fallidas: FailedInvoice[];
  truncated: boolean;
  /** Messages answered from the processed-message cache (no Gmail download). */
  cached: number;
  resumen: ScanSummary;
  /** Received scan only; null when the search failed (unknown, not "none"). */
  omitidos?: SkippedMail | null;
}

/** Mail from authorized senders whose attachments the scan does not read (RAR, photos…). */
export interface SkippedMail {
  correos: { messageId: string; senderEmail: string; archivos: string[] }[];
  truncated: boolean;
}

/** What one message produced; this is what the processed-message cache stores. */
export interface ProcessedMessageResult {
  facturas: ParsedInvoiceData[];
  fallidas: FailedInvoice[];
  /** Real sender (received) or recipients (sent) of the message. */
  addresses: string[];
}

interface ProcessedMessage extends ProcessedMessageResult {
  /** False when a Gmail call failed: the message must be fetched again next time. */
  cacheable: boolean;
}

/** Storage for already processed messages (see `invoice-cache.service.ts`). */
export interface InvoiceCache {
  getMany(accountEmail: string, direction: ScanDirection, messageIds: string[]): Promise<Map<string, ProcessedMessageResult>>;
  saveMany(
    accountEmail: string,
    direction: ScanDirection,
    /** `partial`: something failed, so keep the invoices for downloads but scan the message again. */
    entries: { messageId: string; result: ProcessedMessageResult; partial?: true }[],
  ): Promise<void>;
}

/**
 * Version of the XML/PDF readers. Cached results from another version are ignored, so bump it
 * whenever a parser change should be re-applied to messages that were already scanned.
 */
export const PARSER_VERSION = 6;

const MAX_MESSAGES_PER_SCAN = 500;

/** Only what the scan needs from `messages.get` (headers and the attachment tree). */
// The nested parts are spelled out so that Gmail never sends the text of the email (body.data).
const PART_FIELDS = Array.from({ length: 8 }).reduce<string>(
  (nested) => `filename,mimeType,body/attachmentId${nested && `,parts(${nested})`}`,
  '',
);
const MESSAGE_FIELDS = `id,payload(headers(name,value),${PART_FIELDS})`;

const MAX_SKIPPED_MESSAGES = 100;
// Names, headers and sizes only (never body.data); headers and size tell signature images apart.
const SKIPPED_FIELDS = `payload(${Array.from({ length: 8 }).reduce<string>(
  (nested) => `filename,headers(name,value),body(size)${nested && `,parts(${nested})`}`,
  '',
)})`;
// shortcut: a signature of 50 KB or more is listed as skipped and a smaller photo is not, upgrade if users report either.
const MAX_SIGNATURE_IMAGE_BYTES = 50 * 1024;

/** Limits for ZIP attachments, which are decompressed in memory (zip bomb protection). */
export const MAX_ZIP_ENTRIES = positiveIntFromEnv('MAX_ZIP_ENTRIES', 50);
export const MAX_ZIP_UNCOMPRESSED_BYTES = positiveIntFromEnv('MAX_ZIP_UNCOMPRESSED_BYTES', 30 * 1024 * 1024);

interface ZipFile {
  entryName: string;
  buffer: Buffer;
}

/**
 * Lists the XML and PDF files of a ZIP, refusing archives with too many entries or whose
 * declared uncompressed size is over `MAX_ZIP_UNCOMPRESSED_BYTES`.
 */
export function readZipInvoiceFiles(buffer: Buffer): { xmls: ZipFile[]; pdfs: ZipFile[] } {
  const entries = new AdmZip(buffer).getEntries().filter((e) => !e.isDirectory);
  if (entries.length > MAX_ZIP_ENTRIES) {
    throw new Error(`ZIP has ${entries.length} files, over the limit of ${MAX_ZIP_ENTRIES}`);
  }
  const wanted = entries.filter((e) => ['xml', 'pdf'].includes(e.entryName.split('.').pop()?.toLowerCase() || ''));
  const declared = wanted.reduce((sum, e) => sum + (e.header.size || 0), 0);
  if (declared > MAX_ZIP_UNCOMPRESSED_BYTES) {
    throw new Error(`ZIP content is ${(declared / 1024 / 1024).toFixed(1)} MB uncompressed, over the limit`);
  }

  const xmls: ZipFile[] = [];
  const pdfs: ZipFile[] = [];
  for (const entry of wanted) {
    const data = entry.getData();
    if (data.length > MAX_ZIP_UNCOMPRESSED_BYTES) {
      throw new Error(`ZIP entry ${entry.entryName} is larger than declared, refusing it`);
    }
    const ext = entry.entryName.split('.').pop()?.toLowerCase();
    (ext === 'xml' ? xmls : pdfs).push({ entryName: entry.entryName, buffer: data });
  }
  return { xmls, pdfs };
}

/**
 * Identity of an invoice across messages: the real access key / UUID, issuer + number, or
 * sender + number + total. `undefined` when none is known (such invoices are never treated as duplicates).
 */
export function invoiceKey(inv: ParsedInvoiceData): string | undefined {
  if (inv.claveAcceso) return `clave:${inv.claveAcceso.trim().toUpperCase()}`;
  if (inv.supplierRuc && inv.numeroFactura) {
    return `num:${inv.supplierRuc.replace(/\W/g, '').toUpperCase()}:${inv.numeroFactura.replace(/\s/g, '').toUpperCase()}`;
  }
  if (inv.senderEmail && inv.numeroFactura && inv.total !== undefined) {
    // PDFs often lack the tax id. The total guards against a misread number, and the name against
    // billing platforms that send for several suppliers.
    return `mail:${inv.senderEmail.toLowerCase()}:${inv.supplierName ?? ''}:${inv.numeroFactura.replace(/\s/g, '').toUpperCase()}:${inv.total}`;
  }
  return undefined;
}

/**
 * Drops repeated invoices (forwarded emails, the same invoice loose and inside a ZIP), keeping
 * the first occurrence unless a later one comes from the XML and the kept one from the PDF.
 */
export function dedupeInvoices(facturas: ParsedInvoiceData[]): { unique: ParsedInvoiceData[]; duplicados: number } {
  const unique: ParsedInvoiceData[] = [];
  const indexByKey = new Map<string, number>();
  let duplicados = 0;
  for (const inv of facturas) {
    const key = invoiceKey(inv);
    if (!key) {
      unique.push(inv);
      continue;
    }
    const existing = indexByKey.get(key);
    if (existing === undefined) {
      indexByKey.set(key, unique.length);
      unique.push(inv);
      continue;
    }
    duplicados++;
    if (unique[existing].origen === 'pdf' && inv.origen === 'xml') unique[existing] = inv;
  }
  return { unique, duplicados };
}

/** Addresses of a From/To/Cc header, ignoring display names (which may contain another address). */
export function headerAddresses(value: string): string[] {
  return value
    .replace(/"(?:[^"\\]|\\.)*"/g, '')
    .replace(/\([^()]*\)/g, '')
    .split(',')
    .map((part) => (part.match(/<([^<>]+)>\s*$/)?.[1] ?? part).trim().toLowerCase())
    .filter(Boolean);
}

/** Prefix of the `fallidas` error when Gmail fails to return an attachment's data. */
export const GMAIL_DOWNLOAD_ERROR = 'Gmail download failed';

/** Groups failure messages into stable categories for the summary. */
function failureType(error: string): string {
  if (error.startsWith(GMAIL_DOWNLOAD_ERROR)) return 'gmail';
  if (error.startsWith(NOT_AN_INVOICE_ERROR)) return 'noEsFactura';
  if (error === PDF_NO_TEXT_ERROR) return 'pdfSinTexto';
  if (error === PDF_MISSING_FIELDS_ERROR) return 'pdfSinCampos';
  if (error.startsWith(PDF_TOO_LARGE_ERROR)) return 'pdfDemasiadoGrande';
  if (error.startsWith('Failed to read PDF')) return 'pdfIlegible';
  if (/XML/.test(error)) return 'xmlInvalido';
  if (/ZIP/.test(error)) return 'zipInvalido';
  if (error.startsWith('Failed to retrieve details')) return 'gmail';
  return 'otro';
}

function summarize(
  mensajes: number,
  facturas: ParsedInvoiceData[],
  fallidas: FailedInvoice[],
  duplicados: number,
  cached: number,
): ScanSummary {
  const fallidasPorTipo: Record<string, number> = {};
  for (const f of fallidas) {
    const type = failureType(f.error);
    fallidasPorTipo[type] = (fallidasPorTipo[type] || 0) + 1;
  }
  return {
    mensajes,
    xml: facturas.filter((f) => f.origen === 'xml').length,
    pdf: facturas.filter((f) => f.origen === 'pdf').length,
    needsReview: facturas.filter((f) => f.needsReview).length,
    duplicados,
    cached,
    fallidas: fallidas.length,
    fallidasPorTipo,
  };
}

/**
 * Normalizes an XML date to `YYYY-MM-DD`: drops the time of ISO date-times and turns the
 * `dd/mm/yyyy` (or `dd-mm-yyyy`) form into ISO. Anything else is returned unchanged.
 */
export function normalizeDate(raw: string): string {
  const value = raw.trim();
  const iso = value.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T\s].*)?$/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const dmy = value.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (dmy) return `${dmy[3]}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}`;
  return value;
}

function emptyScanResult(): ScanResult {
  return { facturas: [], fallidas: [], truncated: false, cached: 0, resumen: summarize(0, [], [], 0, 0) };
}

export class ScannerService {
  /** Without a cache every scan downloads and parses every matching message. */
  constructor(private readonly cache?: InvoiceCache) {}

  /**
   * Helper to safely extract string text from xml2js nodes (handling both raw strings and nodes with attributes)
   */
  private getText(val: any): string {
    if (val === null || val === undefined) return '';
    if (typeof val === 'string') return val.trim();
    if (typeof val === 'number') return String(val);
    if (typeof val === 'object') {
      if (val._ !== undefined && val._ !== null) return String(val._).trim();
      if (Array.isArray(val)) return this.getText(val[0]);
      if (Object.keys(val).length === 0) return '';
    }
    return '';
  }

  /** Parses an XML amount, keeping an explicit 0; `undefined` when it is missing or not a number. */
  private amount(raw: string | undefined): number | undefined {
    const value = parseFloat(raw ?? '');
    return Number.isFinite(value) ? value : undefined;
  }

  /**
   * Helper to recursively find a tag or property name in an object (checking both properties and attributes '$')
   */
  private findDeepValue(obj: any, targetKey: string): any {
    if (!obj || typeof obj !== 'object') return null;

    const lowerTarget = targetKey.toLowerCase();

    // 1. Check direct keys of the object
    for (const key in obj) {
      const cleanKey = key.split(':').pop();
      if (cleanKey && cleanKey.toLowerCase() === lowerTarget) {
        const val = obj[key];
        return Array.isArray(val) ? val[0] : val;
      }
    }

    // 2. Check attributes under '$'
    if (obj.$) {
      for (const key in obj.$) {
        const cleanKey = key.split(':').pop();
        if (cleanKey && cleanKey.toLowerCase() === lowerTarget) {
          return obj.$[key];
        }
      }
    }

    // 3. Recurse down children
    for (const key in obj) {
      if (key === '$') continue;
      const val = obj[key];
      if (Array.isArray(val)) {
        for (const item of val) {
          const res = this.findDeepValue(item, targetKey);
          if (res !== null && res !== undefined) return res;
        }
      } else if (typeof val === 'object') {
        const res = this.findDeepValue(val, targetKey);
        if (res !== null && res !== undefined) return res;
      }
    }

    return null;
  }

  /**
   * Extract details array
   */
  private extractItems(obj: any, format: string): ParsedItem[] | undefined {
    const items: ParsedItem[] = [];
    const withCode = (codigo: string | undefined, item: ParsedItem): ParsedItem => (codigo?.trim() ? { codigo: codigo.trim(), ...item } : item);
    const firstText = (node: any, ...keys: string[]) => keys.map((key) => this.getText(this.findDeepValue(node, key))).find(Boolean);

    if (format === 'CFDI') {
      const conceptosParent = this.findDeepValue(obj, 'conceptos');
      if (conceptosParent) {
        const conceptoList = conceptosParent['cfdi:Concepto'] || conceptosParent['Concepto'] || [];
        for (const item of conceptoList) {
          const attrs = item.$ || {};
          const nombre = attrs.Descripcion || attrs.descripcion || '';
          const cantidad = parseFloat(attrs.Cantidad || attrs.cantidad || '1');
          const precioUnitario = parseFloat(attrs.ValorUnitario || attrs.valorunitario || '0');
          const total = parseFloat(attrs.Importe || attrs.importe || String(cantidad * precioUnitario));
          if (nombre) {
            items.push(withCode(attrs.NoIdentificacion || attrs.noIdentificacion, { nombre, cantidad, precioUnitario, total }));
          }
        }
      }
    } else if (format === 'DTE') {
      const documentNode = obj.Documento?.[0] || obj;
      const detalleRaw = documentNode.Detalle || [];
      const detalles = Array.isArray(detalleRaw) ? detalleRaw : [detalleRaw];
      for (const det of detalles) {
        const nombre = this.getText(this.findDeepValue(det, 'nmbitem') || this.findDeepValue(det, 'dscitem'));
        const cantidad = parseFloat(this.getText(this.findDeepValue(det, 'qtyitem')) || '1');
        const precioUnitario = parseFloat(this.getText(this.findDeepValue(det, 'prcitem')) || '0');
        const total = parseFloat(this.getText(this.findDeepValue(det, 'montoitem')) || String(cantidad * precioUnitario));
        if (nombre) {
          items.push(withCode(firstText(det, 'vlrcodigo'), { nombre, cantidad, precioUnitario, total }));
        }
      }
    } else if (format === 'UBL') {
      const invoiceLinesRaw = obj['cac:InvoiceLine'] || obj.InvoiceLine || obj['cac:CreditNoteLine'] || obj.CreditNoteLine || [];
      const lines = Array.isArray(invoiceLinesRaw) ? invoiceLinesRaw : [invoiceLinesRaw];
      for (const line of lines) {
        const itemNode = this.findDeepValue(line, 'item');
        const nombre = this.getText(this.findDeepValue(itemNode, 'description') || this.findDeepValue(itemNode, 'name'));
        const cantidad = parseFloat(this.getText(this.findDeepValue(line, 'invoicedquantity') || this.findDeepValue(line, 'creditedquantity') || this.findDeepValue(line, 'quantity')) || '1');
        
        const priceNode = this.findDeepValue(line, 'price');
        const precioUnitario = parseFloat(this.getText(this.findDeepValue(priceNode, 'priceamount') || this.findDeepValue(line, 'priceamount')) || '0');
        const total = parseFloat(this.getText(this.findDeepValue(line, 'lineextensionamount')) || String(cantidad * precioUnitario));
        
        if (nombre) {
          items.push(withCode(['sellersitemidentification', 'standarditemidentification'].map((key) => firstText(this.findDeepValue(itemNode, key), 'id')).find(Boolean), { nombre, cantidad, precioUnitario, total }));
        }
      }
    } else if (format === 'ECUADOR') {
      const detallesNode = obj.detalles?.[0] || this.findDeepValue(obj, 'detalles');
      const detalleRaw = detallesNode?.detalle || [];
      const detalles = Array.isArray(detalleRaw) ? detalleRaw : [detalleRaw];
      for (const det of detalles) {
        const nombre = this.getText(this.findDeepValue(det, 'descripcion'));
        const cantidad = parseFloat(this.getText(this.findDeepValue(det, 'cantidad')) || '1');
        const precioUnitario = parseFloat(this.getText(this.findDeepValue(det, 'preciounitario')) || '0');
        const total = parseFloat(this.getText(this.findDeepValue(det, 'preciototalsinimpuesto')) || String(cantidad * precioUnitario));
        if (nombre) {
          items.push(withCode(firstText(det, 'codigoprincipal', 'codigointerno', 'codigoauxiliar', 'codigoadicional'), { nombre, cantidad, precioUnitario, total }));
        }
      }
    }

    return items.length > 0 ? items : undefined;
  }

  /**
   * Parses XML invoice data using specific formats (DTE, UBL, CFDI) or generic fallback.
   */
  private async parseXMLInvoice(xmlContent: string): Promise<ParsedInvoiceData | undefined> {
    try {
      // A new parser each time: a reused one never settles when the text has no root element.
      const parse = (xml: string) => new xml2js.Parser({ explicitArray: true, ignoreAttrs: false }).parseStringPromise(xml);
      let result = await parse(xmlContent);

      // Check if there is an authorization envelope wrapping the invoice in CDATA (Ecuador SRI style)
      const comprobanteRaw = this.findDeepValue(result, 'comprobante');
      if (comprobanteRaw) {
        // Some issuers escape the CDATA marks, which then arrive as text.
        const comprobanteStr = this.getText(comprobanteRaw).trim().replace(/^<!\[CDATA\[\s*([\s\S]*?)\s*\]\]>$/, '$1');
        if (comprobanteStr.startsWith('<')) {
          try {
            const innerResult = await parse(comprobanteStr);
            if (innerResult) {
              result = innerResult;
            }
          } catch (innerError) {
            console.error('Failed to parse inner CDATA XML from comprobante:', innerError);
          }
        }
      }

      // Determine format
      let format = 'GENERIC';
      let rootKey = '';
      let tipoDocumento: 'factura' | 'notaCredito' = 'factura';
      for (const key in result) {
        const cleanKey = key.split(':').pop();
        if (cleanKey === 'Invoice' || cleanKey === 'CreditNote') {
          if (cleanKey === 'CreditNote') tipoDocumento = 'notaCredito';
          format = 'UBL';
          rootKey = key;
          break;
        } else if (cleanKey === 'DTE') {
          format = 'DTE';
          rootKey = key;
          break;
        } else if (cleanKey === 'Comprobante') {
          format = 'CFDI';
          rootKey = key;
          break;
        } else if (cleanKey?.toLowerCase() === 'factura' || cleanKey?.toLowerCase() === 'notacredito') {
          if (cleanKey.toLowerCase() === 'notacredito') tipoDocumento = 'notaCredito';
          format = 'ECUADOR';
          rootKey = key;
          break;
        }
      }

      let ruc = '';
      let name = '';
      let total: number | undefined = undefined;
      let items: ParsedItem[] | undefined = [];

      let claveAcceso: string | undefined = undefined;
      let numeroFactura: string | undefined = undefined;
      let fechaEmision: string | undefined = undefined;
      let subtotal: number | undefined = undefined;
      let iva: number | undefined = undefined;
      let moneda: string | undefined = undefined;

      const rootNode = result[rootKey] || result;
      const unsupported = this.unsupportedDocumentType(result, rootNode, format);
      if (unsupported) throw new UnsupportedDocumentError(unsupported);

      if (format === 'DTE') {
        const emisor = rootNode.Documento?.[0]?.Encabezado?.[0]?.Emisor?.[0] || this.findDeepValue(rootNode, 'emisor');
        ruc = this.getText(this.findDeepValue(emisor, 'rutemisor'));
        name = this.getText(this.findDeepValue(emisor, 'rznsoc') || this.findDeepValue(emisor, 'rznsocemisor'));
        
        const totales = rootNode.Documento?.[0]?.Encabezado?.[0]?.Totales?.[0] || this.findDeepValue(rootNode, 'totales');
        total = this.amount(this.getText(this.findDeepValue(totales, 'mnttotal')));
        subtotal = this.amount(this.getText(this.findDeepValue(totales, 'mntneto')));
        iva = this.amount(this.getText(this.findDeepValue(totales, 'iva')));

        const idDoc = rootNode.Documento?.[0]?.Encabezado?.[0]?.IdDoc?.[0] || this.findDeepValue(rootNode, 'iddoc');
        const folio = this.getText(this.findDeepValue(idDoc, 'folio'));
        const tipoDTE = this.getText(this.findDeepValue(idDoc, 'tipodte'));
        if (tipoDTE === '61') tipoDocumento = 'notaCredito';
        claveAcceso = folio && ruc ? `DTE-${ruc}-${tipoDTE || '33'}-${folio}` : undefined;
        numeroFactura = folio || undefined;
        fechaEmision = this.getText(this.findDeepValue(idDoc, 'fchemis')) || undefined;
        moneda = this.getText(this.findDeepValue(idDoc, 'tpomoneda')) || 'CLP';
        
        items = this.extractItems(rootNode, 'DTE');
      } else if (format === 'UBL') {
        const supplierParty = rootNode['cac:AccountingSupplierParty']?.[0] || this.findDeepValue(rootNode, 'accountingsupplierparty');
        const supplierPartyNode = supplierParty?.['cac:Party']?.[0] || this.findDeepValue(supplierParty, 'party');
        
        const partyIdNode = supplierPartyNode?.['cac:PartyIdentification']?.[0] || this.findDeepValue(supplierPartyNode, 'partyidentification');
        ruc = this.getText(this.findDeepValue(partyIdNode, 'id'));
        
        const legalEntityNode = supplierPartyNode?.['cac:PartyLegalEntity']?.[0] || this.findDeepValue(supplierPartyNode, 'partylegalentity');
        name = this.getText(this.findDeepValue(legalEntityNode, 'registrationname') || this.findDeepValue(supplierPartyNode, 'registrationname') || this.findDeepValue(supplierPartyNode, 'name'));
        
        const legalTotal = rootNode['cac:LegalMonetaryTotal']?.[0] || this.findDeepValue(rootNode, 'legalmonetarytotal');
        total = this.amount(this.getText(this.findDeepValue(legalTotal, 'payableamount')));
        subtotal = this.amount(this.getText(this.findDeepValue(legalTotal, 'taxexclusiveamount') || this.findDeepValue(legalTotal, 'lineextensionamount')));

        const taxTotalNode = rootNode['cac:TaxTotal']?.[0] || this.findDeepValue(rootNode, 'taxtotal');
        iva = this.amount(this.getText(this.findDeepValue(taxTotalNode, 'taxamount')));

        claveAcceso = this.getText(rootNode['cbc:UUID']?.[0] || rootNode.UUID?.[0] || rootNode.uuid?.[0]) || undefined;
        numeroFactura = this.getText(rootNode['cbc:ID']?.[0] || rootNode.ID?.[0] || rootNode.id?.[0]) || undefined;
        fechaEmision = this.getText(rootNode['cbc:IssueDate']?.[0] || rootNode.IssueDate?.[0] || rootNode.issuedate?.[0]) || undefined;
        moneda = this.getText(rootNode['cbc:DocumentCurrencyCode']?.[0] || rootNode.DocumentCurrencyCode?.[0] || rootNode.documentcurrencycode?.[0]) || undefined;
        
        items = this.extractItems(rootNode, 'UBL');
      } else if (format === 'CFDI') {
        const emisor = rootNode['cfdi:Emisor']?.[0] || this.findDeepValue(rootNode, 'emisor');
        if (emisor && emisor.$) {
          ruc = emisor.$.Rfc || emisor.$.rfc || '';
          name = emisor.$.Nombre || emisor.$.nombre || '';
        }
        
        if (rootNode.$) {
          total = this.amount(rootNode.$.Total ?? rootNode.$.total);
          subtotal = this.amount(rootNode.$.SubTotal ?? rootNode.$.subtotal);
          moneda = rootNode.$.Moneda || rootNode.$.moneda || undefined;
          // CFDI type E (Egreso) is Mexico's credit note.
          if ((rootNode.$.TipoDeComprobante || rootNode.$.tipoDeComprobante) === 'E') tipoDocumento = 'notaCredito';
          
          const folio = rootNode.$.Folio || rootNode.$.folio || '';
          const serie = rootNode.$.Serie || rootNode.$.serie || '';
          numeroFactura = folio ? (serie ? `${serie}-${folio}` : folio) : undefined;
          fechaEmision = (rootNode.$.Fecha || rootNode.$.fecha || '').split('T')[0] || undefined;
        }

        const tfdNode = this.findDeepValue(rootNode, 'timbrefiscaldigital');
        claveAcceso = (tfdNode?.$?.UUID || tfdNode?.$?.uuid || this.findDeepValue(tfdNode, 'uuid')) || undefined;

        const impuestos = rootNode['cfdi:Impuestos']?.[0] || this.findDeepValue(rootNode, 'impuestos');
        const traslados = impuestos?.['cfdi:Traslados']?.[0]?.['cfdi:Traslado'] || this.findDeepValue(impuestos, 'traslado') || [];
        const trasladosArr = Array.isArray(traslados) ? traslados : [traslados];
        let computedIva: number | undefined;
        for (const tr of trasladosArr) {
          const trAttrs = tr.$ || {};
          const imp = trAttrs.Impuesto || trAttrs.impuesto || '';
          if (imp === '002' || imp.toLowerCase() === 'iva') {
            computedIva = (computedIva ?? 0) + (this.amount(trAttrs.Importe ?? trAttrs.importe) ?? 0);
          }
        }
        iva = computedIva;
        
        items = this.extractItems(rootNode, 'CFDI');
      } else if (format === 'ECUADOR') {
        const infoTributaria = rootNode.infoTributaria?.[0] || this.findDeepValue(rootNode, 'infotributaria');
        ruc = this.getText(this.findDeepValue(infoTributaria, 'ruc'));
        name = this.getText(this.findDeepValue(infoTributaria, 'razonSocial') || this.findDeepValue(infoTributaria, 'nombreComercial'));
        claveAcceso = this.getText(this.findDeepValue(infoTributaria, 'claveacceso')) || undefined;
        
        const estab = this.getText(this.findDeepValue(infoTributaria, 'estab'));
        const ptoEmi = this.getText(this.findDeepValue(infoTributaria, 'ptoemi'));
        const secuencial = this.getText(this.findDeepValue(infoTributaria, 'secuencial'));
        numeroFactura = estab && ptoEmi && secuencial ? `${estab}-${ptoEmi}-${secuencial}` : secuencial || undefined;

        const infoFactura = rootNode.infoFactura?.[0] || rootNode.infoNotaCredito?.[0]
          || this.findDeepValue(rootNode, 'infofactura') || this.findDeepValue(rootNode, 'infonotacredito');
        total = this.amount(this.getText(this.findDeepValue(infoFactura, 'importeTotal') || this.findDeepValue(infoFactura, 'valormodificacion')));
        subtotal = this.amount(this.getText(this.findDeepValue(infoFactura, 'totalsinimpuestos')));
        moneda = this.getText(this.findDeepValue(infoFactura, 'moneda')) || 'USD';

        const rawFecha = this.getText(this.findDeepValue(infoFactura, 'fechaemision'));
        if (rawFecha && rawFecha.includes('/')) {
          const parts = rawFecha.split('/');
          if (parts.length === 3) {
            fechaEmision = `${parts[2]}-${parts[1]}-${parts[0]}`;
          }
        } else {
          fechaEmision = rawFecha || undefined;
        }

        const totalConImpuestos = infoFactura?.totalConImpuestos?.[0] || this.findDeepValue(infoFactura, 'totalconimpuestos');
        const totalImpuesto = totalConImpuestos?.totalImpuesto || this.findDeepValue(totalConImpuestos, 'totalimpuesto') || [];
        const totalImpuestosArr = Array.isArray(totalImpuesto) ? totalImpuesto : [totalImpuesto];
        let ecuIva: number | undefined;
        for (const imp of totalImpuestosArr) {
          const cod = this.getText(this.findDeepValue(imp, 'codigo'));
          if (cod === '2') {
            ecuIva = (ecuIva ?? 0) + (this.amount(this.getText(this.findDeepValue(imp, 'valor'))) ?? 0);
          }
        }
        iva = ecuIva;

        items = this.extractItems(rootNode, 'ECUADOR');
      } else {
        ruc = this.getText(this.findDeepValue(rootNode, 'rutemisor') || this.findDeepValue(rootNode, 'ruc') || this.findDeepValue(rootNode, 'rfc'));
        name = this.getText(this.findDeepValue(rootNode, 'rznsocemisor') || this.findDeepValue(rootNode, 'rznsoc') || this.findDeepValue(rootNode, 'razonsocial') || this.findDeepValue(rootNode, 'name'));
        total = this.amount(this.getText(this.findDeepValue(rootNode, 'mnttotal') || this.findDeepValue(rootNode, 'importetotal') || this.findDeepValue(rootNode, 'total')));
        
        claveAcceso = this.getText(this.findDeepValue(rootNode, 'claveacceso') || this.findDeepValue(rootNode, 'uuid')) || undefined;
        numeroFactura = this.getText(rootNode.Folio || this.findDeepValue(rootNode, 'folio') || this.findDeepValue(rootNode, 'secuencial') || this.findDeepValue(rootNode, 'numerofactura') || this.findDeepValue(rootNode, 'id')) || undefined;
        fechaEmision = this.getText(rootNode.Fecha || this.findDeepValue(rootNode, 'fechaemision') || this.findDeepValue(rootNode, 'fecha') || this.findDeepValue(rootNode, 'issuedate')) || undefined;
        subtotal = this.amount(this.getText(this.findDeepValue(rootNode, 'subtotal') || this.findDeepValue(rootNode, 'totalsinimpuestos')));
        iva = this.amount(this.getText(this.findDeepValue(rootNode, 'iva') || this.findDeepValue(rootNode, 'impuesto') || this.findDeepValue(rootNode, 'taxamount')));
        moneda = this.getText(this.findDeepValue(rootNode, 'moneda') || this.findDeepValue(rootNode, 'documentcurrencycode')) || undefined;
      }

      const response: ParsedInvoiceData = {
        origen: 'xml',
        tipoDocumento,
        claveAcceso: claveAcceso || undefined,
        supplierRuc: ruc || undefined,
        supplierName: name || undefined,
        numeroFactura: numeroFactura || undefined,
        fechaEmision: fechaEmision || undefined,
        subtotal,
        iva,
        total,
        moneda: moneda || undefined,
        items: items || undefined,
      };

      return this.cleanParsedData(response);
    } catch (error) {
      if (error instanceof UnsupportedDocumentError) throw error;
      console.error('Failed to parse XML invoice:', error);
      return undefined;
    }
  }

  /** The type of a known tax document that is not an invoice or credit note, or `undefined`. */
  private unsupportedDocumentType(result: any, rootNode: any, format: string): string | undefined {
    if (format === 'DTE') {
      const tipo = this.getText(this.findDeepValue(rootNode, 'tipodte'));
      return NOT_INVOICE_DTE.has(tipo) ? `DTE ${tipo}` : undefined;
    }
    if (format === 'CFDI') {
      const tipo = rootNode.$?.TipoDeComprobante ?? rootNode.$?.tipoDeComprobante;
      return NOT_INVOICE_CFDI.has(tipo) ? `CFDI ${tipo}` : undefined;
    }
    if (format !== 'GENERIC') return undefined;
    const root = Object.keys(result ?? {})[0]?.split(':').pop() ?? '';
    if (NOT_INVOICE_ROOTS.has(root.toLowerCase())) return root;
    return SRI_NOT_INVOICE[this.getText(this.findDeepValue(this.findDeepValue(result, 'infotributaria'), 'coddoc'))];
  }

  /** Builds `after:YYYY/MM/DD` from `sinceDate`, defaulting to 30 days ago. */
  private afterQuery(sinceDate?: string): string {
    const date = sinceDate ? new Date(sinceDate) : new Date();
    if (!sinceDate) date.setUTCDate(date.getUTCDate() - 30);
    const yyyy = date.getUTCFullYear();
    const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(date.getUTCDate()).padStart(2, '0');
    return ` after:${yyyy}/${mm}/${dd}`;
  }

  public async scan(req: ScanRequest): Promise<ScanResult> {
    if (!req.supplierEmails || req.supplierEmails.length === 0) {
      return { ...emptyScanResult(), omitidos: { correos: [], truncated: false } };
    }

    // (from:email1 OR from:email2 ...) has:attachment {filename:pdf filename:xml filename:zip} after:YYYY/MM/DD
    const fromList = req.supplierEmails.map((email) => `from:${email}`).join(' OR ');
    const query = `(${fromList}) has:attachment {filename:pdf filename:xml filename:zip}${this.afterQuery(req.sinceDate)}`;

    const result = await this.runScan({
      authClient: req.authClient,
      query,
      direction: 'received',
      authorizedEmails: req.supplierEmails,
      accountEmail: req.accountEmail,
      signal: req.signal,
    });
    const skippedQuery = `(${fromList}) has:attachment -filename:pdf -filename:xml -filename:zip${this.afterQuery(req.sinceDate)}`;
    return { ...result, omitidos: await this.findSkipped(req.authClient, skippedQuery, req.supplierEmails, req.signal) };
  }

  /** Secondary search: its failure must not lose the invoices, so it returns null. */
  private async findSkipped(
    authClient: Auth.OAuth2Client,
    query: string,
    authorizedEmails: string[],
    signal?: AbortSignal,
  ): Promise<SkippedMail | null> {
    const authorized = new Set(authorizedEmails.map((email) => email.trim().toLowerCase()));
    const gmail = google.gmail({ version: 'v1', auth: authClient });
    try {
      const { messages, truncated } = await this.listMessages(gmail, query, 'received', signal);
      const ids = messages.map((m) => m.id).filter((id): id is string => !!id);
      const found = await mapWithConcurrency(ids.slice(0, MAX_SKIPPED_MESSAGES), SCAN_CONCURRENCY, async (messageId) => {
        const msg = await withRetry(() => gmail.users.messages.get({ userId: 'me', id: messageId, fields: SKIPPED_FIELDS }), { signal });
        const header = (part: gmail_v1.Schema$MessagePart | undefined, name: string) =>
          part?.headers?.filter((h) => h.name?.toLowerCase() === name).map((h) => h.value || '') ?? [];
        // Same check as processMessage: from: also matches display names.
        const senders = header(msg.data.payload, 'from').flatMap(headerAddresses);
        if (!senders.some((address) => authorized.has(address))) return undefined;

        const attachments: gmail_v1.Schema$MessagePart[] = [];
        const collect = (part: gmail_v1.Schema$MessagePart) => {
          if (part.filename) attachments.push(part);
          part.parts?.forEach(collect);
        };
        if (msg.data.payload) collect(msg.data.payload);
        if (attachments.some((part) => /\.(pdf|xml|zip)$/i.test(part.filename!))) return undefined;

        const archivos = attachments
          .filter((part) => !(
            header(part, 'content-id').length &&
            header(part, 'content-disposition').some((v) => /^\s*inline/i.test(v)) &&
            (part.body?.size ?? 0) < MAX_SIGNATURE_IMAGE_BYTES
          ))
          .map((part) => part.filename!);
        return archivos.length ? { messageId, senderEmail: senders[0], archivos } : undefined;
      });
      signal?.throwIfAborted();
      const correos = found.filter((correo) => correo !== undefined);
      console.log(`${correos.length} correos omitidos`);
      return { correos, truncated: truncated || ids.length > MAX_SKIPPED_MESSAGES };
    } catch (err) {
      if (err instanceof GmailReauthRequiredError || signal?.aborted) throw err;
      console.error('Failed to check for skipped messages:', err);
      return null;
    }
  }

  public async scanSent(req: ScanSentRequest): Promise<ScanResult> {
    if (!req.clientEmails || req.clientEmails.length === 0) {
      return emptyScanResult();
    }

    // in:sent (to:email1 OR to:email2 ...) has:attachment {filename:pdf filename:xml filename:zip} after:YYYY/MM/DD
    const toList = req.clientEmails.map((email) => `to:${email}`).join(' OR ');
    const query = `in:sent (${toList}) has:attachment {filename:pdf filename:xml filename:zip}${this.afterQuery(req.sinceDate)}`;

    return this.runScan({
      authClient: req.authClient,
      query,
      direction: 'sent',
      authorizedEmails: req.clientEmails,
      accountEmail: req.accountEmail,
      signal: req.signal,
    });
  }

  /** Lists the matching messages (paginated, capped at `MAX_MESSAGES_PER_SCAN`). */
  private async listMessages(gmail: gmail_v1.Gmail, query: string, direction: ScanDirection, signal?: AbortSignal) {
    const messages: gmail_v1.Schema$Message[] = [];
    let pageToken: string | undefined = undefined;
    let truncated = false;

    try {
      do {
        const response: any = await withRetry(() => gmail.users.messages.list({
          userId: 'me',
          q: query,
          maxResults: 500,
          pageToken,
        }), { signal });
        if (response.data.messages) {
          messages.push(...response.data.messages);
        }
        pageToken = response.data.nextPageToken || undefined;

        if (messages.length >= MAX_MESSAGES_PER_SCAN) {
          truncated = true;
          break;
        }
      } while (pageToken);
      console.log(`Encontrados ${messages.length} mensajes${direction === 'sent' ? ' enviados' : ''}${truncated ? ' (truncado, hay más)' : ''}`);
    } catch (listError: any) {
      console.error(`Failed to list Gmail ${direction === 'sent' ? 'sent ' : ''}messages:`, listError);
      throw listError;
    }

    return { messages, truncated };
  }

  /**
   * The shared scan flow: list → split cached/new → process new messages with bounded
   * concurrency → cache deterministic results → dedupe → summary.
   */
  private async runScan(params: {
    authClient: Auth.OAuth2Client;
    query: string;
    direction: ScanDirection;
    authorizedEmails: string[];
    accountEmail?: string;
    signal?: AbortSignal;
  }): Promise<ScanResult> {
    const startedAt = Date.now();
    const { authClient, query, direction, accountEmail, signal } = params;
    const authorized = new Set(params.authorizedEmails.map((email) => email.trim().toLowerCase()));
    const gmail = google.gmail({ version: 'v1', auth: authClient });

    console.log(`Searching Gmail${direction === 'sent' ? ' (sent)' : ''} with query: "${query}"`);
    const { messages, truncated } = await this.listMessages(gmail, query, direction, signal);

    const ids = messages.map((m) => m.id).filter((id): id is string => !!id);
    if (ids.length === 0) {
      console.log(`No ${direction === 'sent' ? 'sent ' : ''}messages found matching search criteria.`);
      return emptyScanResult();
    }

    const useCache = !!(this.cache && accountEmail);
    let cachedResults = new Map<string, ProcessedMessageResult>();
    if (useCache) {
      try {
        cachedResults = await this.cache!.getMany(accountEmail!, direction, ids);
        // Cached for another request's list: process it again, which checks the address.
        for (const [id, { addresses }] of cachedResults) {
          if (!addresses.some((address) => authorized.has(address))) cachedResults.delete(id);
        }
      } catch (err) {
        console.error('Failed to read the processed-message cache, scanning everything:', err);
      }
    }

    const pending = ids.filter((id) => !cachedResults.has(id));
    const processed = await mapWithConcurrency(pending, SCAN_CONCURRENCY, async (id) => {
      signal?.throwIfAborted();
      return this.processMessage(gmail, id, direction, authorized, accountEmail, signal);
    });
    signal?.throwIfAborted(); // messages cut off halfway must not be cached or returned
    const processedById = new Map(pending.map((id, i) => [id, processed[i]]));

    if (useCache) {
      const toSave = pending
        .filter((id) => processedById.get(id)!.cacheable || processedById.get(id)!.facturas.length > 0)
        .map((id) => {
          const { facturas, fallidas, addresses, cacheable } = processedById.get(id)!;
          return { messageId: id, result: { facturas, fallidas, addresses }, ...(cacheable ? {} : { partial: true as const }) };
        });
      if (toSave.length > 0) {
        try {
          await this.cache!.saveMany(accountEmail!, direction, toSave);
        } catch (err) {
          console.error('Failed to save the processed-message cache:', err);
        }
      }
    }

    // Keep Gmail's order (newest first) whether a message came from the cache or not.
    const facturas: ParsedInvoiceData[] = [];
    const fallidas: FailedInvoice[] = [];
    for (const id of ids) {
      const result = cachedResults.get(id) ?? processedById.get(id)!;
      facturas.push(...result.facturas);
      fallidas.push(...result.fallidas);
    }

    const { unique, duplicados } = dedupeInvoices(facturas);
    const resumen = summarize(ids.length, unique, fallidas, duplicados, cachedResults.size);
    console.log(
      `Scan${direction === 'sent' ? ' (sent)' : ''} took ${Date.now() - startedAt} ms: ` +
        `${ids.length} messages (${cachedResults.size} cached, ${pending.length} fetched), ` +
        `${resumen.xml} XML, ${resumen.pdf} PDF, ${resumen.needsReview} needsReview, ` +
        `${duplicados} duplicates, ${fallidas.length} failures`,
    );

    return { facturas: unique, fallidas, truncated, cached: cachedResults.size, resumen };
  }

  /**
   * Downloads and parses the invoice attachments of one message. `cacheable` is false when a
   * Gmail call failed (transient), so the message is retried on the next scan.
   */
  private async processMessage(
    gmail: gmail_v1.Gmail,
    messageId: string,
    direction: ScanDirection,
    authorized: Set<string>,
    accountEmail?: string,
    signal?: AbortSignal,
  ): Promise<ProcessedMessage> {
    const messageInvoices: ParsedInvoiceData[] = [];
    const fallidas: FailedInvoice[] = [];
    let cacheable = true;

    const download = async (attachmentId: string): Promise<Buffer | undefined> => {
      try {
        const attachment = await withRetry(() => gmail.users.messages.attachments.get({
          userId: 'me',
          messageId,
          id: attachmentId,
        }), { signal });
        const dataBase64Url = attachment.data.data;
        return dataBase64Url ? Buffer.from(dataBase64Url, 'base64') : undefined;
      } catch (err: any) {
        cacheable = false;
        if (err instanceof GmailReauthRequiredError) throw err;
        throw new Error(`${GMAIL_DOWNLOAD_ERROR}: ${err?.message || String(err)}`);
      }
    };

    try {
      const msg = await withRetry(() => gmail.users.messages.get({
        userId: 'me',
        id: messageId,
        fields: MESSAGE_FIELDS,
      }), { signal });

      const headers = msg.data.payload?.headers || [];
      // Received: the sender is the From address. Sent: the account sent it and the
      // recipient is the (first) To address.
      const addressesOf = (...names: string[]) =>
        headers.filter((h) => names.includes(h.name?.toLowerCase() || '')).flatMap((h) => headerAddresses(h.value || ''));

      // Gmail's from:/to: also match display names and similar addresses, so check the real one
      // before downloading anything. Not cached: another request may authorize this address.
      const counterparts = direction === 'sent' ? addressesOf('to', 'cc', 'bcc') : addressesOf('from');
      if (!counterparts.some((address) => authorized.has(address))) {
        console.log(`Skipping message ${messageId}: its ${direction === 'sent' ? 'recipient' : 'sender'} is not authorized`);
        return { facturas: [], fallidas: [], addresses: counterparts, cacheable: false };
      }

      const senderEmail = direction === 'sent' ? accountEmail : counterparts[0];
      const recipientEmail = direction === 'sent' ? counterparts[0] : undefined;
      const meta = { senderEmail, recipientEmail };
      const tag = (data: ParsedInvoiceData, attachmentId: string, filename: string) => {
        data.messageId = messageId;
        data.attachmentId = attachmentId;
        data.filename = filename;
        data.senderEmail = senderEmail;
        if (recipientEmail) data.recipientEmail = recipientEmail;
        return data;
      };

      // Collect all potential attachments of interest from payload
      const attachments: { filename: string; attachmentId: string }[] = [];
      const collectAttachments = (parts: any[]) => {
        for (const part of parts) {
          const filename = part.filename;
          const attachmentId = part.body?.attachmentId;
          if (part.parts && part.parts.length > 0) {
            collectAttachments(part.parts);
          }
          if (filename && attachmentId) {
            const ext = filename.split('.').pop()?.toLowerCase();
            if (ext && ['pdf', 'xml', 'zip'].includes(ext)) {
              attachments.push({ filename, attachmentId });
            }
          }
        }
      };

      if (msg.data.payload?.parts) {
        collectAttachments(msg.data.payload.parts);
      } else if (msg.data.payload?.body?.attachmentId) {
        collectAttachments([msg.data.payload]);
      }

      if (attachments.length === 0) return { facturas: [], fallidas: [], addresses: counterparts, cacheable };

      // XMLs already identified (invoices or not): their PDFs add nothing.
      const readXmlStems = new Set<string>();
      const rejectedXmlStems: string[] = [];
      const xmlInvoices: ParsedInvoiceData[] = [];
      const byExt = (ext: string) => attachments.filter((a) => a.filename.split('.').pop()?.toLowerCase() === ext);

      // 1. Direct XML files first
      for (const att of byExt('xml')) {
        try {
          const buffer = await download(att.attachmentId);
          if (!buffer) {
            fallidas.push({ messageId, filename: att.filename, error: 'Attachment data is empty' });
            continue;
          }
          const parsedData = await this.parseXMLInvoice(buffer.toString('utf-8'));
          if (parsedData && (parsedData.supplierRuc || parsedData.supplierName || parsedData.total)) {
            messageInvoices.push(tag(parsedData, att.attachmentId, att.filename));
            xmlInvoices.push(parsedData);
            readXmlStems.add(fileStem(att.filename));
          } else {
            fallidas.push({ messageId, filename: att.filename, error: 'XML data is missing RUC, name or total' });
          }
        } catch (err: any) {
          if (err instanceof GmailReauthRequiredError) throw err;
          if (err instanceof UnsupportedDocumentError) {
            readXmlStems.add(fileStem(att.filename));
            rejectedXmlStems.push(fileStem(att.filename));
            fallidas.push({ messageId, filename: att.filename, error: `${NOT_AN_INVOICE_ERROR}: ${err.documentType}` });
            continue;
          }
          console.error(`Failed to process direct XML attachment ${att.filename}:`, err);
          fallidas.push({ messageId, filename: att.filename, error: err.message || String(err) });
        }
      }

      // 2. ZIP files: extract, parse the XMLs inside first and keep the PDFs for step 3
      const extractedZips: { zipFilename: string; attachmentId: string; pdfs: ZipFile[] }[] = [];
      for (const att of byExt('zip')) {
        try {
          const buffer = await download(att.attachmentId);
          if (!buffer) {
            fallidas.push({ messageId, filename: att.filename, error: 'ZIP attachment data is empty' });
            continue;
          }
          const { xmls, pdfs } = readZipInvoiceFiles(buffer);
          extractedZips.push({ zipFilename: att.filename, attachmentId: att.attachmentId, pdfs });

          if (xmls.length === 0 && pdfs.length === 0) {
            fallidas.push({ messageId, filename: att.filename, error: 'ZIP file contains no XML or PDF files' });
          }

          for (const xmlFile of xmls) {
            try {
              const parsedData = await this.parseXMLInvoice(xmlFile.buffer.toString('utf-8'));
              if (parsedData && (parsedData.supplierRuc || parsedData.supplierName || parsedData.total)) {
                messageInvoices.push(tag(parsedData, att.attachmentId, baseName(xmlFile.entryName)));
                xmlInvoices.push(parsedData);
                readXmlStems.add(fileStem(xmlFile.entryName));
              } else {
                fallidas.push({
                  messageId,
                  filename: `${att.filename}/${xmlFile.entryName}`,
                  error: 'XML inside ZIP is missing RUC, name or total',
                });
              }
            } catch (xmlErr: any) {
              if (xmlErr instanceof UnsupportedDocumentError) {
                readXmlStems.add(fileStem(xmlFile.entryName));
                rejectedXmlStems.push(fileStem(xmlFile.entryName));
                fallidas.push({
                  messageId,
                  filename: `${att.filename}/${xmlFile.entryName}`,
                  error: `${NOT_AN_INVOICE_ERROR}: ${xmlErr.documentType}`,
                });
                continue;
              }
              fallidas.push({
                messageId,
                filename: `${att.filename}/${xmlFile.entryName}`,
                error: `Failed to parse XML inside ZIP: ${xmlErr.message || String(xmlErr)}`,
              });
            }
          }
        } catch (err: any) {
          if (err instanceof GmailReauthRequiredError) throw err;
          console.error(`Failed to process ZIP attachment ${att.filename}:`, err);
          fallidas.push({ messageId, filename: att.filename, error: err.message || String(err) });
        }
      }

      // 3. PDFs: the XML is exact, so skip the PDF of every XML already read. The others may be other
      //    invoices of the same message.
      const pdfs = [
        ...extractedZips.flatMap((zip) => zip.pdfs.map((file) => ({
          attachmentId: zip.attachmentId,
          filename: baseName(file.entryName),
          reportedFilename: `${zip.zipFilename}/${file.entryName}`,
          buffer: file.buffer as Buffer | undefined,
        }))),
        ...byExt('pdf').map((att) => ({
          attachmentId: att.attachmentId,
          filename: att.filename,
          reportedFilename: att.filename,
          buffer: undefined as Buffer | undefined,
        })),
      ];
      const pdfStems = new Set(pdfs.map((file) => fileStem(file.filename)));
      const pendingPdfs = pdfs.filter((file) => !readXmlStems.has(fileStem(file.filename)));
      const xmlsWithoutPdf = xmlInvoices.filter((inv) => !pdfStems.has(fileStem(inv.filename!)));
      // As many PDFs as XMLs without one: most likely the same invoices under another name.
      const rejectedWithoutPdf = rejectedXmlStems.filter((stem) => !pdfStems.has(stem)).length;
      const probablyCopies = pendingPdfs.length <= xmlsWithoutPdf.length + rejectedWithoutPdf;
      const isCopy = (pdf: ParsedInvoiceData) =>
        // Printed version of a payment, withholding…: only a clave de acceso proves it is an invoice.
        (probablyCopies && rejectedWithoutPdf > 0 && !pdf.claveAcceso)
        || xmlInvoices.some((xml) => isSameInvoice(pdf, xml, probablyCopies && xmlsWithoutPdf.includes(xml)));

      for (const { buffer: zipped, ...file } of pendingPdfs) {
        signal?.throwIfAborted();
        try {
          const buffer = zipped ?? (await download(file.attachmentId));
          if (!buffer) {
            fallidas.push({ messageId, filename: file.reportedFilename, error: 'Attachment data is empty' });
            continue;
          }
          const found: ParsedInvoiceData[] = [];
          const failed: FailedInvoice[] = [];
          const complete = await this.readPdfInvoice(buffer, { messageId, ...file, ...meta }, found, failed);
          if (probablyCopies && found.length === 0) continue;
          if (!complete) cacheable = false;
          messageInvoices.push(...found.filter((pdf) => !isCopy(pdf)));
          // Next to an invoice, a PDF without invoice fields is just another document.
          fallidas.push(...failed.filter((f) => xmlInvoices.length === 0 || f.error !== PDF_MISSING_FIELDS_ERROR));
        } catch (err: any) {
          if (err instanceof GmailReauthRequiredError) throw err;
          console.error(`Failed to download PDF attachment ${file.reportedFilename}:`, err);
          fallidas.push({ messageId, filename: file.reportedFilename, error: err.message || String(err) });
        }
      }

      return { facturas: messageInvoices, fallidas, addresses: counterparts, cacheable };
    } catch (msgError: any) {
      if (msgError instanceof GmailReauthRequiredError) throw msgError;
      console.error(`Failed to retrieve details for message ID ${messageId}:`, msgError);
      return {
        facturas: [],
        addresses: [],
        fallidas: [{ messageId, error: `Failed to retrieve details: ${msgError.message || String(msgError)}` }],
        cacheable: false,
      };
    }
  }

  /**
   * Reads one PDF invoice from its text layer and adds it to `out`, or reports it in `fallidas`
   * when it is a scanned image or lacks the fields needed to identify the invoice.
   * Returns false when the result must not be cached (the read timed out).
   */
  private async readPdfInvoice(
    buffer: Buffer,
    info: {
      messageId: string;
      attachmentId: string;
      filename: string;
      reportedFilename: string;
      senderEmail?: string;
      recipientEmail?: string;
    },
    out: ParsedInvoiceData[],
    fallidas: FailedInvoice[],
  ): Promise<boolean> {
    try {
      const parsed = parseInvoiceText(await extractPdfText(buffer));
      if (!hasMinimumInvoiceFields(parsed)) {
        fallidas.push({ messageId: info.messageId, filename: info.reportedFilename, error: PDF_MISSING_FIELDS_ERROR });
        return true;
      }
      const invoice: ParsedInvoiceData = {
        ...parsed,
        messageId: info.messageId,
        attachmentId: info.attachmentId,
        filename: info.filename,
        senderEmail: info.senderEmail,
      };
      if (info.recipientEmail) invoice.recipientEmail = info.recipientEmail;
      out.push(invoice);
      return true;
    } catch (err: any) {
      if (err instanceof PdfNoTextError) {
        fallidas.push({ messageId: info.messageId, filename: info.reportedFilename, error: PDF_NO_TEXT_ERROR });
      } else if (err instanceof PdfTooLargeError) {
        fallidas.push({ messageId: info.messageId, filename: info.reportedFilename, error: `${PDF_TOO_LARGE_ERROR} (${err.message})` });
      } else if (err instanceof UnsupportedDocumentError) {
        fallidas.push({
          messageId: info.messageId,
          filename: info.reportedFilename,
          error: `${NOT_AN_INVOICE_ERROR}: ${err.documentType}`,
        });
      } else {
        console.error(`Failed to read PDF ${info.reportedFilename}:`, err);
        fallidas.push({
          messageId: info.messageId,
          filename: info.reportedFilename,
          error: `Failed to read PDF: ${err?.message || String(err)}`,
        });
      }
      return !(err instanceof PdfTimeoutError);
    }
  }

  /**
   * Downloads a PDF invoice attachment from a message. If the attachment is a ZIP file,
   * it will extract and return the PDF file from within the ZIP.
   */
  public async downloadInvoicePDF(params: {
    gmailMessageId: string;
    gmailAttachmentId: string;
    authClient: Auth.OAuth2Client;
    targetPdfFilename?: string;
  }): Promise<{ filename: string; mimeType: string; buffer: Buffer }> {
    const gmail = google.gmail({ version: 'v1', auth: params.authClient });

    const messageId = params.gmailMessageId;

    // 1. Fetch message details to find the attachment metadata (filename, mimeType)
    const msg = await withRetry(() => gmail.users.messages.get({ userId: 'me', id: messageId, fields: MESSAGE_FIELDS }));

    const allAttachmentParts: any[] = [];
    const collectAttachmentParts = (parts: any[]) => {
      for (const part of parts) {
        if (part.body?.attachmentId) allAttachmentParts.push(part);
        if (part.parts?.length) collectAttachmentParts(part.parts);
      }
    };
    const payload = msg.data.payload;
    if (payload) collectAttachmentParts(payload.parts ?? [payload]);

    const extOf = (name?: string) => name?.split('.').pop()?.toLowerCase();
    const withExtension = (ext: string) => allAttachmentParts.filter((p) => extOf(p.filename) === ext);
    /** The part to serve instead of an XML: its PDF, or the ZIP when no PDF is attached. */
    const swapFor = (xmlName?: string) => {
      const pdfs = withExtension('pdf');
      if (pdfs.length === 0) return withExtension('zip')[0];
      if (!xmlName) return pdfs[0]; // documented default when the caller gives no filename
      const swap = pdfFor(pdfs, (p) => p.filename, xmlName, withExtension('xml').length);
      if (!swap) throw new PdfNotFoundError(`Cannot tell which PDF of message ${messageId} belongs to ${xmlName}`);
      return swap;
    };
    const fetchAttachment = async (id: string): Promise<Buffer | undefined> => {
      const attachment = await withRetry(() => gmail.users.messages.attachments.get({ userId: 'me', messageId, id }));
      const data = attachment?.data?.data;
      return data ? Buffer.from(data, 'base64') : undefined;
    };

    // Gmail attachment ids change between fetches and callers may store them truncated, so a long
    // id also matches by prefix and enables the fallbacks below.
    const cleanTargetId = decodeURIComponent(params.gmailAttachmentId).trim();
    const lenient = cleanTargetId.length >= 50;
    let targetPart: any = allAttachmentParts.find((p) => {
      const id = p.body.attachmentId.trim();
      return id === cleanTargetId || (lenient && id.startsWith(cleanTargetId));
    });

    if (!targetPart && lenient) {
      // Fallback: the one with the requested name, else the only attachment, else the only PDF/ZIP.
      const pdfOrZip = allAttachmentParts.filter((p) => ['pdf', 'zip'].includes(extOf(p.filename) ?? ''));
      targetPart =
        allAttachmentParts.find((p) => params.targetPdfFilename && p.filename === params.targetPdfFilename)
        ?? (allAttachmentParts.length === 1 ? allAttachmentParts[0] : pdfOrZip.length === 1 ? pdfOrZip[0] : undefined);
      if (targetPart) console.log(`Fallback: exact match not found for attachmentId. Using: ${targetPart.filename}`);
    }

    if (targetPart && extOf(targetPart.filename) === 'xml') {
      const swap = swapFor(targetPart.filename);
      if (swap) {
        console.log(`Attachment ${targetPart.filename} is an XML, serving ${swap.filename} instead.`);
        targetPart = swap;
      }
    }

    let attachmentBuffer: Buffer | undefined;
    let filename = params.targetPdfFilename || 'attachment';
    let mimeType = 'application/octet-stream';

    if (targetPart) {
      filename = targetPart.filename || filename;
      mimeType = targetPart.mimeType || mimeType;
      attachmentBuffer = await fetchAttachment(targetPart.body.attachmentId);
      if (!attachmentBuffer) {
        throw new Error(`No data found for attachment ${targetPart.body.attachmentId}`);
      }
    } else {
      // Fallback: the id is not in the message payload, so try it directly.
      console.log(`Fallback: targetPart not found in message payload. Trying direct get for ID: ${params.gmailAttachmentId}`);
      try {
        attachmentBuffer = await fetchAttachment(params.gmailAttachmentId);
      } catch (err: any) {
        // Gmail rejecting the id means "not found"; quota, server and auth errors must surface as such.
        if (err instanceof GmailReauthRequiredError || isRetryableGmailError(err)) throw err;
      }
      if (!attachmentBuffer) {
        const availableIds = allAttachmentParts.map((p) => p.body?.attachmentId).filter(Boolean);
        console.error(`Attachment matching "${params.gmailAttachmentId}" not found. Available IDs:`, availableIds);
        throw new PdfNotFoundError(`Attachment with ID ${params.gmailAttachmentId} not found in message ${messageId}`);
      }

      // Detect the type from the content signature.
      const withExt = (ext: string) => (filename.endsWith(`.${ext}`) ? filename : `${filename}.${ext}`);
      if (attachmentBuffer.subarray(0, 4).toString('hex') === '504b0304') { // PK\x03\x04
        mimeType = 'application/zip';
        filename = withExt('zip');
      } else if (attachmentBuffer.subarray(0, 4).toString('utf-8') === '%PDF') {
        mimeType = 'application/pdf';
        filename = withExt('pdf');
      } else if (attachmentBuffer.subarray(0, 10).toString('utf-8').trim().startsWith('<')) {
        mimeType = 'application/xml';
        filename = withExt('xml');
      }

      const swap = mimeType === 'application/xml' ? swapFor(params.targetPdfFilename) : undefined;
      if (swap) {
        console.log(`Direct fetch returned ${mimeType}, serving ${swap.filename} from the message instead.`);
        const swapped = await fetchAttachment(swap.body.attachmentId);
        if (swapped) {
          attachmentBuffer = swapped;
          filename = swap.filename;
          mimeType = swap.mimeType || `application/${extOf(swap.filename)}`;
        }
      }
    }

    const ext = filename.split('.').pop()?.toLowerCase();

    if (ext !== 'pdf' && ext !== 'zip') {
      throw new PdfNotFoundError(`No PDF or ZIP attachment found in message ${messageId}`);
    }

    // 3. Handle ZIP files (same size limits as the scan)
    if (ext === 'zip') {
      const { xmls, pdfs } = readZipInvoiceFiles(attachmentBuffer);

      let pdfEntry: ZipFile | undefined;
      if (params.targetPdfFilename) {
        pdfEntry = pdfs.find(entry => entry.entryName === params.targetPdfFilename || entry.entryName.endsWith('/' + params.targetPdfFilename));
        // The scan returns the XML's name: serve the PDF that goes with it.
        if (!pdfEntry && extOf(params.targetPdfFilename) !== 'pdf') {
          pdfEntry = pdfFor(pdfs, (entry) => entry.entryName, params.targetPdfFilename, xmls.length);
        }
      } else {
        // First PDF
        pdfEntry = pdfs[0];
      }

      if (!pdfEntry) {
        throw new PdfNotFoundError(`No PDF file found inside the ZIP attachment`);
      }

      return {
        filename: pdfEntry.entryName.split('/').pop() || pdfEntry.entryName,
        mimeType: 'application/pdf',
        buffer: pdfEntry.buffer,
      };
    }

    // 4. Handle direct PDF files (or fallback if it's not a ZIP)
    return {
      filename,
      mimeType,
      buffer: attachmentBuffer,
    };
  }

  private cleanParsedData(data: ParsedInvoiceData): ParsedInvoiceData {
    if (data.fechaEmision) data.fechaEmision = normalizeDate(data.fechaEmision);
    return Object.fromEntries(
      Object.entries(data).filter(([_, v]) => v !== undefined && v !== null)
    ) as ParsedInvoiceData;
  }
}
