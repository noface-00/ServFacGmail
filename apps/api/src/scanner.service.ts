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
} from './pdf-invoice.parser.js';
import { GmailReauthRequiredError, mapWithConcurrency, positiveIntFromEnv, SCAN_CONCURRENCY, withRetry } from './gmail.util.js';

export interface ScanRequest {
  authClient: Auth.OAuth2Client;
  supplierEmails?: string[];
  sinceDate?: string; // ISO date string
  q?: string;
  /** Enables the processed-message cache when the service has one. */
  accountEmail?: string;
}

export interface ScanSentRequest {
  authClient: Auth.OAuth2Client;
  clientEmails?: string[];
  sinceDate?: string; // ISO date string
  q?: string;
  accountEmail?: string;
}

export interface ParsedItem {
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
  /** Only set from XML. A credit note's total is positive: subtract it, don't add it. */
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
}

/** What one message produced; this is what the processed-message cache stores. */
export interface ProcessedMessageResult {
  facturas: ParsedInvoiceData[];
  fallidas: FailedInvoice[];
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
    entries: { messageId: string; result: ProcessedMessageResult }[],
  ): Promise<void>;
}

/**
 * Version of the XML/PDF readers. Cached results from another version are ignored, so bump it
 * whenever a parser change should be re-applied to messages that were already scanned.
 */
export const PARSER_VERSION = 2;

const MAX_MESSAGES_PER_SCAN = 500;

/** Only what the scan needs from `messages.get` (headers and the attachment tree). */
const MESSAGE_FIELDS = 'id,payload(headers(name,value),filename,mimeType,body/attachmentId,parts)';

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
 * Identity of an invoice across messages: the real access key / UUID, or issuer + number.
 * `undefined` when neither is known (such invoices are never treated as duplicates).
 */
export function invoiceKey(inv: ParsedInvoiceData): string | undefined {
  if (inv.claveAcceso) return `clave:${inv.claveAcceso.trim().toUpperCase()}`;
  if (inv.supplierRuc && inv.numeroFactura) {
    return `num:${inv.supplierRuc.replace(/\W/g, '').toUpperCase()}:${inv.numeroFactura.replace(/\s/g, '').toUpperCase()}`;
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

/** Prefix of the `fallidas` error when Gmail fails to return an attachment's data. */
export const GMAIL_DOWNLOAD_ERROR = 'Gmail download failed';

/** Groups failure messages into stable categories for the summary. */
function failureType(error: string): string {
  if (error.startsWith(GMAIL_DOWNLOAD_ERROR)) return 'gmail';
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
            items.push({ nombre, cantidad, precioUnitario, total });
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
          items.push({ nombre, cantidad, precioUnitario, total });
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
          items.push({ nombre, cantidad, precioUnitario, total });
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
          items.push({ nombre, cantidad, precioUnitario, total });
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
      const parser = new xml2js.Parser({ explicitArray: true, ignoreAttrs: false });
      let result = await parser.parseStringPromise(xmlContent);

      // Check if there is an authorization envelope wrapping the invoice in CDATA (Ecuador SRI style)
      const comprobanteRaw = this.findDeepValue(result, 'comprobante');
      if (comprobanteRaw) {
        const comprobanteStr = this.getText(comprobanteRaw);
        if (comprobanteStr && (comprobanteStr.includes('<factura') || comprobanteStr.includes('<notaCredito') || comprobanteStr.includes('<?xml'))) {
          try {
            const innerResult = await parser.parseStringPromise(comprobanteStr);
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
      let total = 0;
      let items: ParsedItem[] | undefined = [];

      let claveAcceso: string | undefined = undefined;
      let numeroFactura: string | undefined = undefined;
      let fechaEmision: string | undefined = undefined;
      let subtotal: number | undefined = undefined;
      let iva: number | undefined = undefined;
      let moneda: string | undefined = undefined;

      const rootNode = result[rootKey] || result;

      if (format === 'DTE') {
        const emisor = rootNode.Documento?.[0]?.Encabezado?.[0]?.Emisor?.[0] || this.findDeepValue(rootNode, 'emisor');
        ruc = this.getText(this.findDeepValue(emisor, 'rutemisor'));
        name = this.getText(this.findDeepValue(emisor, 'rznsoc') || this.findDeepValue(emisor, 'rznsocemisor'));
        
        const totales = rootNode.Documento?.[0]?.Encabezado?.[0]?.Totales?.[0] || this.findDeepValue(rootNode, 'totales');
        total = parseFloat(this.getText(this.findDeepValue(totales, 'mnttotal')) || '0');
        subtotal = parseFloat(this.getText(this.findDeepValue(totales, 'mntneto'))) || undefined;
        iva = parseFloat(this.getText(this.findDeepValue(totales, 'iva'))) || undefined;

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
        total = parseFloat(this.getText(this.findDeepValue(legalTotal, 'payableamount')) || '0');
        subtotal = parseFloat(this.getText(this.findDeepValue(legalTotal, 'taxexclusiveamount') || this.findDeepValue(legalTotal, 'lineextensionamount'))) || undefined;

        const taxTotalNode = rootNode['cac:TaxTotal']?.[0] || this.findDeepValue(rootNode, 'taxtotal');
        iva = parseFloat(this.getText(this.findDeepValue(taxTotalNode, 'taxamount'))) || undefined;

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
          total = parseFloat(rootNode.$.Total || rootNode.$.total || '0');
          subtotal = parseFloat(rootNode.$.SubTotal || rootNode.$.subtotal || '0') || undefined;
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
        let computedIva = 0;
        for (const tr of trasladosArr) {
          const trAttrs = tr.$ || {};
          const imp = trAttrs.Impuesto || trAttrs.impuesto || '';
          if (imp === '002' || imp.toLowerCase() === 'iva') {
            computedIva += parseFloat(trAttrs.Importe || trAttrs.importe || '0');
          }
        }
        iva = computedIva > 0 ? computedIva : undefined;
        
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
        total = parseFloat(this.getText(this.findDeepValue(infoFactura, 'importeTotal') || this.findDeepValue(infoFactura, 'valormodificacion')) || '0');
        subtotal = parseFloat(this.getText(this.findDeepValue(infoFactura, 'totalsinimpuestos'))) || undefined;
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
        let ecuIva = 0;
        for (const imp of totalImpuestosArr) {
          const cod = this.getText(this.findDeepValue(imp, 'codigo'));
          if (cod === '2') {
            ecuIva += parseFloat(this.getText(this.findDeepValue(imp, 'valor')) || '0');
          }
        }
        iva = ecuIva > 0 ? ecuIva : undefined;

        items = this.extractItems(rootNode, 'ECUADOR');
      } else {
        ruc = this.getText(this.findDeepValue(rootNode, 'rutemisor') || this.findDeepValue(rootNode, 'ruc') || this.findDeepValue(rootNode, 'rfc'));
        name = this.getText(this.findDeepValue(rootNode, 'rznsocemisor') || this.findDeepValue(rootNode, 'rznsoc') || this.findDeepValue(rootNode, 'razonsocial') || this.findDeepValue(rootNode, 'name'));
        total = parseFloat(this.getText(this.findDeepValue(rootNode, 'mnttotal') || this.findDeepValue(rootNode, 'importetotal') || this.findDeepValue(rootNode, 'total')) || '0');
        
        claveAcceso = this.getText(this.findDeepValue(rootNode, 'claveacceso') || this.findDeepValue(rootNode, 'uuid')) || undefined;
        numeroFactura = this.getText(rootNode.Folio || this.findDeepValue(rootNode, 'folio') || this.findDeepValue(rootNode, 'secuencial') || this.findDeepValue(rootNode, 'numerofactura') || this.findDeepValue(rootNode, 'id')) || undefined;
        fechaEmision = this.getText(rootNode.Fecha || this.findDeepValue(rootNode, 'fechaemision') || this.findDeepValue(rootNode, 'fecha') || this.findDeepValue(rootNode, 'issuedate')) || undefined;
        subtotal = parseFloat(this.getText(this.findDeepValue(rootNode, 'subtotal') || this.findDeepValue(rootNode, 'totalsinimpuestos'))) || undefined;
        iva = parseFloat(this.getText(this.findDeepValue(rootNode, 'iva') || this.findDeepValue(rootNode, 'impuesto') || this.findDeepValue(rootNode, 'taxamount'))) || undefined;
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
        subtotal: subtotal || undefined,
        iva: iva || undefined,
        total: total || undefined,
        moneda: moneda || undefined,
        items: items || undefined,
      };

      return this.cleanParsedData(response);
    } catch (error) {
      console.error('Failed to parse XML invoice:', error);
      return undefined;
    }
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
    if (!req.q && (!req.supplierEmails || req.supplierEmails.length === 0)) {
      return emptyScanResult();
    }

    let query = req.q || '';
    if (!query) {
      // ((from:email1 OR from:email2 ...) OR (to:email1 OR to:email2 ...)) has:attachment {filename:pdf filename:xml filename:zip} after:YYYY/MM/DD
      const fromList = req.supplierEmails!.map((email) => `from:${email}`).join(' OR ');
      const toList = req.supplierEmails!.map((email) => `to:${email}`).join(' OR ');
      query = `((${fromList}) OR (${toList})) has:attachment {filename:pdf filename:xml filename:zip}${this.afterQuery(req.sinceDate)}`;
    }

    return this.runScan({ authClient: req.authClient, query, direction: 'received', accountEmail: req.accountEmail });
  }

  public async scanSent(req: ScanSentRequest): Promise<ScanResult> {
    if (!req.q && (!req.clientEmails || req.clientEmails.length === 0)) {
      return emptyScanResult();
    }

    let query = req.q || '';
    if (!query) {
      // in:sent (to:email1 OR to:email2 ...) has:attachment {filename:pdf filename:xml filename:zip} after:YYYY/MM/DD
      const toList = req.clientEmails!.map((email) => `to:${email}`).join(' OR ');
      query = `in:sent (${toList}) has:attachment {filename:pdf filename:xml filename:zip}${this.afterQuery(req.sinceDate)}`;
    }

    return this.runScan({ authClient: req.authClient, query, direction: 'sent', accountEmail: req.accountEmail });
  }

  /** Lists the matching messages (paginated, capped at `MAX_MESSAGES_PER_SCAN`). */
  private async listMessages(gmail: gmail_v1.Gmail, query: string, direction: ScanDirection) {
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
        }));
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
    accountEmail?: string;
  }): Promise<ScanResult> {
    const startedAt = Date.now();
    const { authClient, query, direction, accountEmail } = params;
    const gmail = google.gmail({ version: 'v1', auth: authClient });

    console.log(`Searching Gmail${direction === 'sent' ? ' (sent)' : ''} with query: "${query}"`);
    const { messages, truncated } = await this.listMessages(gmail, query, direction);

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
      } catch (err) {
        console.error('Failed to read the processed-message cache, scanning everything:', err);
      }
    }

    const pending = ids.filter((id) => !cachedResults.has(id));
    const processed = await mapWithConcurrency(pending, SCAN_CONCURRENCY, (id) =>
      this.processMessage(gmail, id, direction, accountEmail),
    );
    const processedById = new Map(pending.map((id, i) => [id, processed[i]]));

    if (useCache) {
      const toSave = pending
        .filter((id) => processedById.get(id)!.cacheable)
        .map((id) => {
          const { facturas, fallidas } = processedById.get(id)!;
          return { messageId: id, result: { facturas, fallidas } };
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
    accountEmail?: string,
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
        }));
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
      }));

      const headers = msg.data.payload?.headers || [];
      // Received: the sender is the From address. Sent: the account sent it and the
      // recipient is the (first) To address.
      const headerEmail = (name: string) => {
        const value = headers.find((h) => h.name?.toLowerCase() === name)?.value || '';
        const match = value.match(/<([^>]+)>/);
        return match ? match[1].trim().toLowerCase() : value.trim().toLowerCase();
      };
      const senderEmail = direction === 'sent' ? accountEmail : headerEmail('from');
      const recipientEmail = direction === 'sent' ? headerEmail('to') : undefined;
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

      if (attachments.length === 0) return { facturas: [], fallidas: [], cacheable };

      let hasSuccessfulXml = false;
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
            hasSuccessfulXml = true;
          } else {
            fallidas.push({ messageId, filename: att.filename, error: 'XML data is missing RUC, name or total' });
          }
        } catch (err: any) {
          if (err instanceof GmailReauthRequiredError) throw err;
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
                messageInvoices.push(tag(parsedData, att.attachmentId, xmlFile.entryName.split('/').pop() || xmlFile.entryName));
                hasSuccessfulXml = true;
              } else {
                fallidas.push({
                  messageId,
                  filename: `${att.filename}/${xmlFile.entryName}`,
                  error: 'XML inside ZIP is missing RUC, name or total',
                });
              }
            } catch (xmlErr: any) {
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

      // 3. PDFs are only read when no XML parsed successfully for this message: the XML is exact,
      //    while the PDF is read from its text with rules (see pdf-invoice.parser.ts).
      if (!hasSuccessfulXml) {
        for (const extZip of extractedZips) {
          for (const pdfFile of extZip.pdfs) {
            if (!(await this.readPdfInvoice(pdfFile.buffer, {
              messageId,
              attachmentId: extZip.attachmentId,
              filename: pdfFile.entryName.split('/').pop() || pdfFile.entryName,
              reportedFilename: `${extZip.zipFilename}/${pdfFile.entryName}`,
              ...meta,
            }, messageInvoices, fallidas))) cacheable = false;
          }
        }

        for (const att of byExt('pdf')) {
          try {
            const buffer = await download(att.attachmentId);
            if (!buffer) {
              fallidas.push({ messageId, filename: att.filename, error: 'Attachment data is empty' });
              continue;
            }
            if (!(await this.readPdfInvoice(buffer, {
              messageId,
              attachmentId: att.attachmentId,
              filename: att.filename,
              reportedFilename: att.filename,
              ...meta,
            }, messageInvoices, fallidas))) cacheable = false;
          } catch (err: any) {
            if (err instanceof GmailReauthRequiredError) throw err;
            console.error(`Failed to download PDF attachment ${att.filename}:`, err);
            fallidas.push({ messageId, filename: att.filename, error: err.message || String(err) });
          }
        }
      }

      return { facturas: messageInvoices, fallidas, cacheable };
    } catch (msgError: any) {
      if (msgError instanceof GmailReauthRequiredError) throw msgError;
      console.error(`Failed to retrieve details for message ID ${messageId}:`, msgError);
      return {
        facturas: [],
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

    // 1. Fetch message details to find the attachment metadata (filename, mimeType)
    const msg = await withRetry(() => gmail.users.messages.get({
      userId: 'me',
      id: params.gmailMessageId,
    }));



    // Find the part matching the attachmentId
    let targetPart: any = null;
    const cleanTargetId = decodeURIComponent(params.gmailAttachmentId).trim();

    const findPart = (parts: any[]) => {
      for (const part of parts) {
        if (targetPart) return;
        
        const currentId = part.body?.attachmentId;
        if (currentId) {
          const cleanCurrentId = currentId.trim();
          // Match exactly, or match by prefix if target ID was truncated (typically due to DB VARCHAR or copy-paste limits)
          if (cleanCurrentId === cleanTargetId || 
              (cleanTargetId.length >= 50 && cleanCurrentId.startsWith(cleanTargetId))) {
            targetPart = part;
            return;
          }
        }
        
        if (part.parts && part.parts.length > 0) {
          findPart(part.parts);
        }
      }
    };

    if (msg.data.payload?.parts) {
      findPart(msg.data.payload.parts);
    } else if (msg.data.payload?.body?.attachmentId) {
      const cleanCurrentId = msg.data.payload.body.attachmentId.trim();
      if (cleanCurrentId === cleanTargetId || 
          (cleanTargetId.length >= 50 && cleanCurrentId.startsWith(cleanTargetId))) {
        targetPart = msg.data.payload;
      }
    }

    // Collect all attachment parts for fallbacks
    const allAttachmentParts: any[] = [];
    const collectAttachmentParts = (parts: any[]) => {
      for (const part of parts) {
        if (part.body?.attachmentId) {
          allAttachmentParts.push(part);
        }
        if (part.parts && part.parts.length > 0) {
          collectAttachmentParts(part.parts);
        }
      }
    };
    if (msg.data.payload?.parts) {
      collectAttachmentParts(msg.data.payload.parts);
    } else if (msg.data.payload?.body?.attachmentId) {
      allAttachmentParts.push(msg.data.payload);
    }

    // Swap logic to prioritize PDF over ZIP or XML
    if (targetPart && cleanTargetId.length >= 50) {
      const ext = targetPart.filename?.split('.').pop()?.toLowerCase();
      if (ext !== 'pdf') {
        // 1. Prioritize direct PDF
        const directPdf = allAttachmentParts.find(p => {
          const pExt = p.filename?.split('.').pop()?.toLowerCase();
          return pExt === 'pdf';
        });
        if (directPdf) {
          console.log(`Matched part ${targetPart.filename} is not a PDF, but found direct PDF attachment ${directPdf.filename}. Swapping.`);
          targetPart = directPdf;
        } else if (ext === 'xml') {
          // 2. Fallback to ZIP if current is XML and ZIP exists
          const zipPart = allAttachmentParts.find(p => {
            const pExt = p.filename?.split('.').pop()?.toLowerCase();
            return pExt === 'zip';
          });
          if (zipPart) {
            console.log(`Matched part ${targetPart.filename} is XML, but found ZIP attachment ${zipPart.filename}. Swapping.`);
            targetPart = zipPart;
          }
        }
      }
    }

    // Fallback logic if targetPart is not found
    if (!targetPart && cleanTargetId.length >= 50) {
      // Fallback 1: If there is exactly one attachment in the message, use it
      if (allAttachmentParts.length === 1) {
        targetPart = allAttachmentParts[0];
        console.log(`Fallback: exact match not found for attachmentId, but message has exactly one attachment. Using: ${targetPart.filename}`);
      } else if (allAttachmentParts.length > 1) {
        // Fallback 2: Look for a PDF/ZIP attachment
        const pdfOrZipParts = allAttachmentParts.filter(p => {
          const ext = p.filename?.split('.').pop()?.toLowerCase();
          return ext === 'pdf' || ext === 'zip';
        });
        if (pdfOrZipParts.length === 1) {
          targetPart = pdfOrZipParts[0];
          console.log(`Fallback: exact match not found for attachmentId, but found exactly one PDF/ZIP. Using: ${targetPart.filename}`);
        } else if (params.targetPdfFilename) {
          const nameMatch = allAttachmentParts.find(p => p.filename === params.targetPdfFilename);
          if (nameMatch) {
            targetPart = nameMatch;
            console.log(`Fallback: exact match not found for attachmentId, but found filename match. Using: ${targetPart.filename}`);
          }
        }
      }
    }

    let attachmentBuffer: Buffer;
    let filename = params.targetPdfFilename || 'attachment';
    let mimeType = 'application/octet-stream';

    if (targetPart) {
      filename = targetPart.filename || filename;
      mimeType = targetPart.mimeType || mimeType;

      const attachment = await gmail.users.messages.attachments.get({
        userId: 'me',
        messageId: params.gmailMessageId,
        id: targetPart.body.attachmentId,
      });

      const dataBase64Url = attachment?.data?.data;
      if (!dataBase64Url) {
        throw new Error(`No data found for attachment ${targetPart.body.attachmentId}`);
      }
      attachmentBuffer = Buffer.from(dataBase64Url, 'base64');
    } else {
      // Fallback 3: Try fetching directly using the provided attachmentId
      try {
        console.log(`Fallback: targetPart not found in message payload. Trying direct get for ID: ${params.gmailAttachmentId}`);
        const attachment = await gmail.users.messages.attachments.get({
          userId: 'me',
          messageId: params.gmailMessageId,
          id: params.gmailAttachmentId,
        });

        const dataBase64Url = attachment?.data?.data;
        if (!dataBase64Url) {
          throw new Error(`No data found for attachment ${params.gmailAttachmentId}`);
        }
        attachmentBuffer = Buffer.from(dataBase64Url, 'base64');

        // Detect type from buffer signature
        let isXml = false;
        const signature = attachmentBuffer.slice(0, 4).toString('hex');
        if (signature === '504b0304') { // PK\x03\x04
          mimeType = 'application/zip';
          filename = filename.endsWith('.zip') ? filename : `${filename}.zip`;
        } else if (attachmentBuffer.slice(0, 4).toString('utf-8') === '%PDF') {
          mimeType = 'application/pdf';
          filename = filename.endsWith('.pdf') ? filename : `${filename}.pdf`;
        } else if (attachmentBuffer.slice(0, 10).toString('utf-8').trim().startsWith('<')) {
          isXml = true;
          mimeType = 'application/xml';
          filename = filename.endsWith('.xml') ? filename : `${filename}.xml`;
        }

        // If it is not a PDF, check if we should swap it to a direct PDF/ZIP from message parts
        if (mimeType !== 'application/pdf') {
          // 1. Prioritize direct PDF
          const directPdf = allAttachmentParts.find(p => {
            const pExt = p.filename?.split('.').pop()?.toLowerCase();
            return pExt === 'pdf';
          });
          if (directPdf) {
            console.log(`Fallback direct fetch retrieved non-PDF, but found direct PDF attachment ${directPdf.filename} in message. Swapping.`);
            const pdfAttachment = await gmail.users.messages.attachments.get({
              userId: 'me',
              messageId: params.gmailMessageId,
              id: directPdf.body.attachmentId,
            });
            const pdfDataBase64Url = pdfAttachment?.data?.data;
            if (pdfDataBase64Url) {
              attachmentBuffer = Buffer.from(pdfDataBase64Url, 'base64');
              filename = directPdf.filename;
              mimeType = directPdf.mimeType || 'application/pdf';
            }
          } else if (mimeType === 'application/xml') {
            // 2. Swap XML to ZIP
            const zipPart = allAttachmentParts.find(p => {
              const pExt = p.filename?.split('.').pop()?.toLowerCase();
              return pExt === 'zip';
            });
            if (zipPart) {
              console.log(`Fallback direct fetch retrieved XML, but found ZIP attachment ${zipPart.filename} in message. Swapping.`);
              const zipAttachment = await gmail.users.messages.attachments.get({
                userId: 'me',
                messageId: params.gmailMessageId,
                id: zipPart.body.attachmentId,
              });
              const zipDataBase64Url = zipAttachment?.data?.data;
              if (zipDataBase64Url) {
                attachmentBuffer = Buffer.from(zipDataBase64Url, 'base64');
                filename = zipPart.filename;
                mimeType = zipPart.mimeType || 'application/zip';
              }
            }
          }
        }
      } catch (err: any) {
        const availableIds = allAttachmentParts.map(p => p.body?.attachmentId).filter(Boolean);
        console.error(`Attachment matching "${params.gmailAttachmentId}" not found. Available IDs:`, availableIds);
        throw new Error(`Attachment with ID ${params.gmailAttachmentId} not found in message ${params.gmailMessageId}`);
      }
    }

    const ext = filename.split('.').pop()?.toLowerCase();

    if (ext !== 'pdf' && ext !== 'zip') {
      throw new Error(`No PDF or ZIP attachment found in message ${params.gmailMessageId}`);
    }

    // 3. Handle ZIP files (same size limits as the scan)
    if (ext === 'zip') {
      const { pdfs } = readZipInvoiceFiles(attachmentBuffer);

      let pdfEntry: ZipFile | undefined;
      if (params.targetPdfFilename) {
        pdfEntry = pdfs.find(entry => entry.entryName === params.targetPdfFilename || entry.entryName.endsWith('/' + params.targetPdfFilename));
      } else {
        // First PDF
        pdfEntry = pdfs[0];
      }

      if (!pdfEntry) {
        throw new Error(`No PDF file found inside the ZIP attachment`);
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
