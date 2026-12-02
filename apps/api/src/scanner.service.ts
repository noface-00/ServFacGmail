import { google, Auth } from 'googleapis';
import * as fs from 'fs';
import AdmZip from 'adm-zip';
import * as xml2js from 'xml2js';
import { extractPdfText, hasMinimumInvoiceFields, parseInvoiceText, PdfNoTextError } from './pdf-invoice.parser.js';

export interface ScanRequest {
  authClient: Auth.OAuth2Client;
  supplierEmails?: string[];
  sinceDate?: string; // ISO date string
  q?: string;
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
  /** Set on PDF results when the total is missing or does not match subtotal + iva. */
  needsReview?: boolean;
}

/** Reported in `fallidas` for scanned PDFs (no text layer) when the message has no XML invoice. */
export const PDF_NO_TEXT_ERROR = 'PDF has no text layer (scanned image), review this invoice manually';
/** Reported in `fallidas` when a PDF's text has no total or no issuer/number to identify the invoice. */
export const PDF_MISSING_FIELDS_ERROR = 'PDF text is missing the total or the RUC/name/invoice number, review this invoice manually';

export interface FailedInvoice {
  messageId: string;
  filename?: string;
  error: string;
}

export interface ScanResponseItem {
  gmailMessageId: string;
  gmailAttachmentId: string;
  filename: string;
  mimeType: string;
  fileBase64: string;
  emailSubject: string;
  emailDate: string;
  senderEmail: string;
  parsedData?: ParsedInvoiceData;
}

export class ScannerService {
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
      const invoiceLinesRaw = obj['cac:InvoiceLine'] || obj.InvoiceLine || [];
      const lines = Array.isArray(invoiceLinesRaw) ? invoiceLinesRaw : [invoiceLinesRaw];
      for (const line of lines) {
        const itemNode = this.findDeepValue(line, 'item');
        const nombre = this.getText(this.findDeepValue(itemNode, 'description') || this.findDeepValue(itemNode, 'name'));
        const cantidad = parseFloat(this.getText(this.findDeepValue(line, 'invoicedquantity') || this.findDeepValue(line, 'quantity')) || '1');
        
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
        if (comprobanteStr && (comprobanteStr.includes('<factura') || comprobanteStr.includes('<?xml'))) {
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
      for (const key in result) {
        const cleanKey = key.split(':').pop();
        if (cleanKey === 'Invoice') {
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
        } else if (cleanKey?.toLowerCase() === 'factura') {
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

        const infoFactura = rootNode.infoFactura?.[0] || this.findDeepValue(rootNode, 'infofactura');
        total = parseFloat(this.getText(this.findDeepValue(infoFactura, 'importeTotal')) || '0');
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

  // NOTA: el bloque de procesamiento de adjuntos (paginación, XML/ZIP/PDF) está duplicado
  // intencionalmente en scanSent() — replicar ahí cualquier cambio a esta lógica.
  public async scan(req: ScanRequest): Promise<{ facturas: ParsedInvoiceData[]; fallidas: FailedInvoice[]; truncated: boolean }> {
    if (!req.q && (!req.supplierEmails || req.supplierEmails.length === 0)) {
      return { facturas: [], fallidas: [], truncated: false };
    }

    const gmail = google.gmail({ version: 'v1', auth: req.authClient });
    const results: ParsedInvoiceData[] = [];
    const fallidas: FailedInvoice[] = [];

    let query = '';
    if (req.q) {
      query = req.q;
    } else {
      // Formulate search date (default to 30 days ago if not provided)
      let afterQuery = '';
      if (req.sinceDate) {
        const date = new Date(req.sinceDate);
        const yyyy = date.getUTCFullYear();
        const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
        const dd = String(date.getUTCDate()).padStart(2, '0');
        afterQuery = ` after:${yyyy}/${mm}/${dd}`;
      } else {
        const date = new Date();
        date.setUTCDate(date.getUTCDate() - 30); // 30 days ago
        const yyyy = date.getUTCFullYear();
        const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
        const dd = String(date.getUTCDate()).padStart(2, '0');
        afterQuery = ` after:${yyyy}/${mm}/${dd}`;
      }

      // Build the query: ((from:email1 OR from:email2 ...) OR (to:email1 OR to:email2 ...)) has:attachment {filename:pdf filename:xml filename:zip} after:YYYY/MM/DD
      const fromList = req.supplierEmails!.map((email) => `from:${email}`).join(' OR ');
      const toList = req.supplierEmails!.map((email) => `to:${email}`).join(' OR ');
      query = `((${fromList}) OR (${toList})) has:attachment {filename:pdf filename:xml filename:zip}${afterQuery}`;
    }
    
    console.log(`Searching Gmail with query: "${query}"`);

    // Fetch messages list with pagination
    let allMessages: any[] = [];
    let pageToken: string | undefined = undefined;
    let truncated = false;
    const MAX_MESSAGES_PER_SCAN = 500;

    try {
      do {
        const response: any = await gmail.users.messages.list({
          userId: 'me',
          q: query,
          maxResults: 500,
          pageToken,
        });
        if (response.data.messages) {
          allMessages.push(...response.data.messages);
        }
        pageToken = response.data.nextPageToken || undefined;

        if (allMessages.length >= MAX_MESSAGES_PER_SCAN) {
          truncated = true;
          break;
        }
      } while (pageToken);
      console.log(`Encontrados ${allMessages.length} mensajes${truncated ? ' (truncado, hay más)' : ''}`);
    } catch (listError: any) {
      console.error('Failed to list Gmail messages:', listError);
      throw listError;
    }

    if (allMessages.length === 0) {
      console.log('No messages found matching search criteria.');
      return { facturas: [], fallidas: [], truncated: false };
    }

    // For each message, fetch details and download attachments
    for (const msgRef of allMessages) {
      if (!msgRef.id) continue;

      try {
        const msg = await gmail.users.messages.get({
          userId: 'me',
          id: msgRef.id,
        });

        // Extract sender email from From header
        const headers = msg.data.payload?.headers || [];
        const fromHeader = headers.find(h => h.name?.toLowerCase() === 'from')?.value || '';
        const emailMatch = fromHeader.match(/<([^>]+)>/);
        const senderEmail = emailMatch ? emailMatch[1].trim().toLowerCase() : fromHeader.trim().toLowerCase();

        // Collect all potential attachments of interest from payload
        const attachments: { filename: string; attachmentId: string; mimeType: string }[] = [];
        const collectAttachments = (parts: any[]) => {
          for (const part of parts) {
            const filename = part.filename;
            const attachmentId = part.body?.attachmentId;
            if (part.parts && part.parts.length > 0) {
              collectAttachments(part.parts);
            }
            if (filename && attachmentId) {
              const ext = filename.split('.').pop()?.toLowerCase();
              const allowedExtensions = ['pdf', 'xml', 'zip'];
              if (ext && allowedExtensions.includes(ext)) {
                attachments.push({ filename, attachmentId, mimeType: part.mimeType || '' });
              }
            }
          }
        };

        if (msg.data.payload?.parts) {
          collectAttachments(msg.data.payload.parts);
        } else if (msg.data.payload?.body?.attachmentId) {
          collectAttachments([msg.data.payload]);
        }

        if (attachments.length === 0) continue;

        const messageInvoices: ParsedInvoiceData[] = [];
        let hasSuccessfulXml = false;

        const xmlAttachments = attachments.filter(a => a.filename.split('.').pop()?.toLowerCase() === 'xml');
        const zipAttachments = attachments.filter(a => a.filename.split('.').pop()?.toLowerCase() === 'zip');
        const pdfAttachments = attachments.filter(a => a.filename.split('.').pop()?.toLowerCase() === 'pdf');

        // 1. Process direct XML files first
        for (const att of xmlAttachments) {
          try {
            const attachment = await gmail.users.messages.attachments.get({
              userId: 'me',
              messageId: msgRef.id!,
              id: att.attachmentId,
            });
            const dataBase64Url = attachment.data.data;
            if (dataBase64Url) {
              const buffer = Buffer.from(dataBase64Url, 'base64');
              const xmlContent = buffer.toString('utf-8');
              const parsedData = await this.parseXMLInvoice(xmlContent);
              if (parsedData && (parsedData.supplierRuc || parsedData.supplierName || parsedData.total)) {
                parsedData.messageId = msgRef.id;
                parsedData.attachmentId = att.attachmentId;
                parsedData.filename = att.filename;
                parsedData.senderEmail = senderEmail;
                if (!parsedData.claveAcceso) {
                  parsedData.claveAcceso = msgRef.id;
                }
                messageInvoices.push(parsedData);
                hasSuccessfulXml = true;
              } else {
                fallidas.push({
                  messageId: msgRef.id!,
                  filename: att.filename,
                  error: 'XML data is missing RUC, name or total',
                });
              }
            } else {
              fallidas.push({
                messageId: msgRef.id!,
                filename: att.filename,
                error: 'Attachment data is empty',
              });
            }
          } catch (err: any) {
            console.error(`Failed to process direct XML attachment ${att.filename}:`, err);
            fallidas.push({
              messageId: msgRef.id!,
              filename: att.filename,
              error: err.message || String(err),
            });
          }
        }

        // 2. Process ZIP files (extracting content, parsing XMLs inside them first)
        const extractedZips: {
          zipFilename: string;
          attachmentId: string;
          xmls: { entryName: string; buffer: Buffer }[];
          pdfs: { entryName: string; buffer: Buffer }[];
        }[] = [];

        for (const att of zipAttachments) {
          try {
            const attachment = await gmail.users.messages.attachments.get({
              userId: 'me',
              messageId: msgRef.id!,
              id: att.attachmentId,
            });
            const dataBase64Url = attachment.data.data;
            if (dataBase64Url) {
              const buffer = Buffer.from(dataBase64Url, 'base64');
              const zip = new AdmZip(buffer);
              const zipEntries = zip.getEntries();
              
              const xmls: { entryName: string; buffer: Buffer }[] = [];
              const pdfs: { entryName: string; buffer: Buffer }[] = [];

              for (const entry of zipEntries) {
                if (entry.isDirectory) continue;
                const zipFilename = entry.entryName.split('/').pop() || entry.entryName;
                const zipExt = zipFilename.split('.').pop()?.toLowerCase();
                if (zipExt === 'xml') {
                  xmls.push({ entryName: entry.entryName, buffer: entry.getData() });
                } else if (zipExt === 'pdf') {
                  pdfs.push({ entryName: entry.entryName, buffer: entry.getData() });
                }
              }

              extractedZips.push({ zipFilename: att.filename, attachmentId: att.attachmentId, xmls, pdfs });

              if (xmls.length === 0 && pdfs.length === 0) {
                fallidas.push({
                  messageId: msgRef.id!,
                  filename: att.filename,
                  error: 'ZIP file contains no XML or PDF files',
                });
              }

              // Parse XML files found in the ZIP
              for (const xmlFile of xmls) {
                try {
                  const xmlContent = xmlFile.buffer.toString('utf-8');
                  const parsedData = await this.parseXMLInvoice(xmlContent);
                  if (parsedData && (parsedData.supplierRuc || parsedData.supplierName || parsedData.total)) {
                    parsedData.messageId = msgRef.id;
                    parsedData.attachmentId = att.attachmentId;
                    parsedData.filename = xmlFile.entryName.split('/').pop() || xmlFile.entryName;
                    parsedData.senderEmail = senderEmail;
                    if (!parsedData.claveAcceso) {
                      parsedData.claveAcceso = msgRef.id;
                    }
                    messageInvoices.push(parsedData);
                    hasSuccessfulXml = true;
                  } else {
                    fallidas.push({
                      messageId: msgRef.id!,
                      filename: `${att.filename}/${xmlFile.entryName}`,
                      error: 'XML inside ZIP is missing RUC, name or total',
                    });
                  }
                } catch (xmlErr: any) {
                  fallidas.push({
                    messageId: msgRef.id!,
                    filename: `${att.filename}/${xmlFile.entryName}`,
                    error: `Failed to parse XML inside ZIP: ${xmlErr.message || String(xmlErr)}`,
                  });
                }
              }
            } else {
              fallidas.push({
                messageId: msgRef.id!,
                filename: att.filename,
                error: 'ZIP attachment data is empty',
              });
            }
          } catch (err: any) {
            console.error(`Failed to process ZIP attachment ${att.filename}:`, err);
            fallidas.push({
              messageId: msgRef.id!,
              filename: att.filename,
              error: err.message || String(err),
            });
          }
        }

        // 3. PDFs are only read when no XML parsed successfully for this message: the XML is exact,
        //    while the PDF is read from its text with rules (see pdf-invoice.parser.ts).
        if (!hasSuccessfulXml) {
          const meta = { senderEmail };
          for (const extZip of extractedZips) {
            for (const pdfFile of extZip.pdfs) {
              await this.readPdfInvoice(pdfFile.buffer, {
                messageId: msgRef.id!,
                attachmentId: extZip.attachmentId,
                filename: pdfFile.entryName.split('/').pop() || pdfFile.entryName,
                reportedFilename: `${extZip.zipFilename}/${pdfFile.entryName}`,
                ...meta,
              }, messageInvoices, fallidas);
            }
          }

          for (const att of pdfAttachments) {
            try {
              const attachment = await gmail.users.messages.attachments.get({
                userId: 'me',
                messageId: msgRef.id!,
                id: att.attachmentId,
              });
              const dataBase64Url = attachment.data.data;
              if (!dataBase64Url) {
                fallidas.push({ messageId: msgRef.id!, filename: att.filename, error: 'Attachment data is empty' });
                continue;
              }
              await this.readPdfInvoice(Buffer.from(dataBase64Url, 'base64'), {
                messageId: msgRef.id!,
                attachmentId: att.attachmentId,
                filename: att.filename,
                reportedFilename: att.filename,
                ...meta,
              }, messageInvoices, fallidas);
            } catch (err: any) {
              console.error(`Failed to download PDF attachment ${att.filename}:`, err);
              fallidas.push({ messageId: msgRef.id!, filename: att.filename, error: err.message || String(err) });
            }
          }
        }

        results.push(...messageInvoices);
      } catch (msgError: any) {
        console.error(`Failed to retrieve details for message ID ${msgRef.id}:`, msgError);
        fallidas.push({
          messageId: msgRef.id,
          error: `Failed to retrieve details: ${msgError.message || String(msgError)}`,
        });
      }
    }

    return { facturas: results, fallidas, truncated };
  }

  // NOTA: el bloque de procesamiento de adjuntos (paginación, XML/ZIP/PDF) está duplicado
  // intencionalmente de scan() — replicar ahí cualquier cambio a esta lógica.
  public async scanSent(req: ScanSentRequest): Promise<{ facturas: ParsedInvoiceData[]; fallidas: FailedInvoice[]; truncated: boolean }> {
    if (!req.q && (!req.clientEmails || req.clientEmails.length === 0)) {
      return { facturas: [], fallidas: [], truncated: false };
    }

    const gmail = google.gmail({ version: 'v1', auth: req.authClient });
    const results: ParsedInvoiceData[] = [];
    const fallidas: FailedInvoice[] = [];

    let query = '';
    if (req.q) {
      query = req.q;
    } else {
      // Formulate search date (default to 30 days ago if not provided)
      let afterQuery = '';
      if (req.sinceDate) {
        const date = new Date(req.sinceDate);
        const yyyy = date.getUTCFullYear();
        const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
        const dd = String(date.getUTCDate()).padStart(2, '0');
        afterQuery = ` after:${yyyy}/${mm}/${dd}`;
      } else {
        const date = new Date();
        date.setUTCDate(date.getUTCDate() - 30); // 30 days ago
        const yyyy = date.getUTCFullYear();
        const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
        const dd = String(date.getUTCDate()).padStart(2, '0');
        afterQuery = ` after:${yyyy}/${mm}/${dd}`;
      }

      // Build the query: in:sent (to:email1 OR to:email2 ...) has:attachment {filename:pdf filename:xml filename:zip} after:YYYY/MM/DD
      const toList = req.clientEmails!.map((email) => `to:${email}`).join(' OR ');
      query = `in:sent (${toList}) has:attachment {filename:pdf filename:xml filename:zip}${afterQuery}`;
    }

    console.log(`Searching Gmail (sent) with query: "${query}"`);

    // Fetch messages list with pagination
    let allMessages: any[] = [];
    let pageToken: string | undefined = undefined;
    let truncated = false;
    const MAX_MESSAGES_PER_SCAN = 500;

    try {
      do {
        const response: any = await gmail.users.messages.list({
          userId: 'me',
          q: query,
          maxResults: 500,
          pageToken,
        });
        if (response.data.messages) {
          allMessages.push(...response.data.messages);
        }
        pageToken = response.data.nextPageToken || undefined;

        if (allMessages.length >= MAX_MESSAGES_PER_SCAN) {
          truncated = true;
          break;
        }
      } while (pageToken);
      console.log(`Encontrados ${allMessages.length} mensajes enviados${truncated ? ' (truncado, hay más)' : ''}`);
    } catch (listError: any) {
      console.error('Failed to list Gmail sent messages:', listError);
      throw listError;
    }

    if (allMessages.length === 0) {
      console.log('No sent messages found matching search criteria.');
      return { facturas: [], fallidas: [], truncated: false };
    }

    // For each message, fetch details and download attachments
    for (const msgRef of allMessages) {
      if (!msgRef.id) continue;

      try {
        const msg = await gmail.users.messages.get({
          userId: 'me',
          id: msgRef.id,
        });

        // Extract recipient email from To header (first recipient if multiple)
        const headers = msg.data.payload?.headers || [];
        const toHeader = headers.find(h => h.name?.toLowerCase() === 'to')?.value || '';
        const emailMatch = toHeader.match(/<([^>]+)>/);
        const recipientEmail = emailMatch ? emailMatch[1].trim().toLowerCase() : toHeader.trim().toLowerCase();
        const senderEmail = req.accountEmail;

        // Collect all potential attachments of interest from payload
        const attachments: { filename: string; attachmentId: string; mimeType: string }[] = [];
        const collectAttachments = (parts: any[]) => {
          for (const part of parts) {
            const filename = part.filename;
            const attachmentId = part.body?.attachmentId;
            if (part.parts && part.parts.length > 0) {
              collectAttachments(part.parts);
            }
            if (filename && attachmentId) {
              const ext = filename.split('.').pop()?.toLowerCase();
              const allowedExtensions = ['pdf', 'xml', 'zip'];
              if (ext && allowedExtensions.includes(ext)) {
                attachments.push({ filename, attachmentId, mimeType: part.mimeType || '' });
              }
            }
          }
        };

        if (msg.data.payload?.parts) {
          collectAttachments(msg.data.payload.parts);
        } else if (msg.data.payload?.body?.attachmentId) {
          collectAttachments([msg.data.payload]);
        }

        if (attachments.length === 0) continue;

        const messageInvoices: ParsedInvoiceData[] = [];
        let hasSuccessfulXml = false;

        const xmlAttachments = attachments.filter(a => a.filename.split('.').pop()?.toLowerCase() === 'xml');
        const zipAttachments = attachments.filter(a => a.filename.split('.').pop()?.toLowerCase() === 'zip');
        const pdfAttachments = attachments.filter(a => a.filename.split('.').pop()?.toLowerCase() === 'pdf');

        // 1. Process direct XML files first
        for (const att of xmlAttachments) {
          try {
            const attachment = await gmail.users.messages.attachments.get({
              userId: 'me',
              messageId: msgRef.id!,
              id: att.attachmentId,
            });
            const dataBase64Url = attachment.data.data;
            if (dataBase64Url) {
              const buffer = Buffer.from(dataBase64Url, 'base64');
              const xmlContent = buffer.toString('utf-8');
              const parsedData = await this.parseXMLInvoice(xmlContent);
              if (parsedData && (parsedData.supplierRuc || parsedData.supplierName || parsedData.total)) {
                parsedData.messageId = msgRef.id;
                parsedData.attachmentId = att.attachmentId;
                parsedData.filename = att.filename;
                parsedData.senderEmail = senderEmail;
                parsedData.recipientEmail = recipientEmail;
                if (!parsedData.claveAcceso) {
                  parsedData.claveAcceso = msgRef.id;
                }
                messageInvoices.push(parsedData);
                hasSuccessfulXml = true;
              } else {
                fallidas.push({
                  messageId: msgRef.id!,
                  filename: att.filename,
                  error: 'XML data is missing RUC, name or total',
                });
              }
            } else {
              fallidas.push({
                messageId: msgRef.id!,
                filename: att.filename,
                error: 'Attachment data is empty',
              });
            }
          } catch (err: any) {
            console.error(`Failed to process direct XML attachment ${att.filename}:`, err);
            fallidas.push({
              messageId: msgRef.id!,
              filename: att.filename,
              error: err.message || String(err),
            });
          }
        }

        // 2. Process ZIP files (extracting content, parsing XMLs inside them first)
        const extractedZips: {
          zipFilename: string;
          attachmentId: string;
          xmls: { entryName: string; buffer: Buffer }[];
          pdfs: { entryName: string; buffer: Buffer }[];
        }[] = [];

        for (const att of zipAttachments) {
          try {
            const attachment = await gmail.users.messages.attachments.get({
              userId: 'me',
              messageId: msgRef.id!,
              id: att.attachmentId,
            });
            const dataBase64Url = attachment.data.data;
            if (dataBase64Url) {
              const buffer = Buffer.from(dataBase64Url, 'base64');
              const zip = new AdmZip(buffer);
              const zipEntries = zip.getEntries();

              const xmls: { entryName: string; buffer: Buffer }[] = [];
              const pdfs: { entryName: string; buffer: Buffer }[] = [];

              for (const entry of zipEntries) {
                if (entry.isDirectory) continue;
                const zipFilename = entry.entryName.split('/').pop() || entry.entryName;
                const zipExt = zipFilename.split('.').pop()?.toLowerCase();
                if (zipExt === 'xml') {
                  xmls.push({ entryName: entry.entryName, buffer: entry.getData() });
                } else if (zipExt === 'pdf') {
                  pdfs.push({ entryName: entry.entryName, buffer: entry.getData() });
                }
              }

              extractedZips.push({ zipFilename: att.filename, attachmentId: att.attachmentId, xmls, pdfs });

              if (xmls.length === 0 && pdfs.length === 0) {
                fallidas.push({
                  messageId: msgRef.id!,
                  filename: att.filename,
                  error: 'ZIP file contains no XML or PDF files',
                });
              }

              // Parse XML files found in the ZIP
              for (const xmlFile of xmls) {
                try {
                  const xmlContent = xmlFile.buffer.toString('utf-8');
                  const parsedData = await this.parseXMLInvoice(xmlContent);
                  if (parsedData && (parsedData.supplierRuc || parsedData.supplierName || parsedData.total)) {
                    parsedData.messageId = msgRef.id;
                    parsedData.attachmentId = att.attachmentId;
                    parsedData.filename = xmlFile.entryName.split('/').pop() || xmlFile.entryName;
                    parsedData.senderEmail = senderEmail;
                    parsedData.recipientEmail = recipientEmail;
                    if (!parsedData.claveAcceso) {
                      parsedData.claveAcceso = msgRef.id;
                    }
                    messageInvoices.push(parsedData);
                    hasSuccessfulXml = true;
                  } else {
                    fallidas.push({
                      messageId: msgRef.id!,
                      filename: `${att.filename}/${xmlFile.entryName}`,
                      error: 'XML inside ZIP is missing RUC, name or total',
                    });
                  }
                } catch (xmlErr: any) {
                  fallidas.push({
                    messageId: msgRef.id!,
                    filename: `${att.filename}/${xmlFile.entryName}`,
                    error: `Failed to parse XML inside ZIP: ${xmlErr.message || String(xmlErr)}`,
                  });
                }
              }
            } else {
              fallidas.push({
                messageId: msgRef.id!,
                filename: att.filename,
                error: 'ZIP attachment data is empty',
              });
            }
          } catch (err: any) {
            console.error(`Failed to process ZIP attachment ${att.filename}:`, err);
            fallidas.push({
              messageId: msgRef.id!,
              filename: att.filename,
              error: err.message || String(err),
            });
          }
        }

        // 3. PDFs are only read when no XML parsed successfully for this message: the XML is exact,
        //    while the PDF is read from its text with rules (see pdf-invoice.parser.ts).
        if (!hasSuccessfulXml) {
          const meta = { senderEmail, recipientEmail };
          for (const extZip of extractedZips) {
            for (const pdfFile of extZip.pdfs) {
              await this.readPdfInvoice(pdfFile.buffer, {
                messageId: msgRef.id!,
                attachmentId: extZip.attachmentId,
                filename: pdfFile.entryName.split('/').pop() || pdfFile.entryName,
                reportedFilename: `${extZip.zipFilename}/${pdfFile.entryName}`,
                ...meta,
              }, messageInvoices, fallidas);
            }
          }

          for (const att of pdfAttachments) {
            try {
              const attachment = await gmail.users.messages.attachments.get({
                userId: 'me',
                messageId: msgRef.id!,
                id: att.attachmentId,
              });
              const dataBase64Url = attachment.data.data;
              if (!dataBase64Url) {
                fallidas.push({ messageId: msgRef.id!, filename: att.filename, error: 'Attachment data is empty' });
                continue;
              }
              await this.readPdfInvoice(Buffer.from(dataBase64Url, 'base64'), {
                messageId: msgRef.id!,
                attachmentId: att.attachmentId,
                filename: att.filename,
                reportedFilename: att.filename,
                ...meta,
              }, messageInvoices, fallidas);
            } catch (err: any) {
              console.error(`Failed to download PDF attachment ${att.filename}:`, err);
              fallidas.push({ messageId: msgRef.id!, filename: att.filename, error: err.message || String(err) });
            }
          }
        }

        results.push(...messageInvoices);
      } catch (msgError: any) {
        console.error(`Failed to retrieve details for message ID ${msgRef.id}:`, msgError);
        fallidas.push({
          messageId: msgRef.id,
          error: `Failed to retrieve details: ${msgError.message || String(msgError)}`,
        });
      }
    }

    return { facturas: results, fallidas, truncated };
  }

  /**
   * Reads one PDF invoice from its text layer and adds it to `out`, or reports it in `fallidas`
   * when it is a scanned image or lacks the fields needed to identify the invoice.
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
  ): Promise<void> {
    try {
      const parsed = parseInvoiceText(await extractPdfText(buffer));
      if (!hasMinimumInvoiceFields(parsed)) {
        fallidas.push({ messageId: info.messageId, filename: info.reportedFilename, error: PDF_MISSING_FIELDS_ERROR });
        return;
      }
      const invoice: ParsedInvoiceData = {
        ...parsed,
        claveAcceso: parsed.claveAcceso || info.messageId,
        messageId: info.messageId,
        attachmentId: info.attachmentId,
        filename: info.filename,
        senderEmail: info.senderEmail,
      };
      if (info.recipientEmail) invoice.recipientEmail = info.recipientEmail;
      out.push(invoice);
    } catch (err: any) {
      if (err instanceof PdfNoTextError) {
        fallidas.push({ messageId: info.messageId, filename: info.reportedFilename, error: PDF_NO_TEXT_ERROR });
      } else {
        console.error(`Failed to read PDF ${info.reportedFilename}:`, err);
        fallidas.push({
          messageId: info.messageId,
          filename: info.reportedFilename,
          error: `Failed to read PDF: ${err?.message || String(err)}`,
        });
      }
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
    const msg = await gmail.users.messages.get({
      userId: 'me',
      id: params.gmailMessageId,
    });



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

    // 3. Handle ZIP files
    if (ext === 'zip') {
      const zip = new AdmZip(attachmentBuffer);
      const zipEntries = zip.getEntries();
      
      let pdfEntry: any = null;
      if (params.targetPdfFilename) {
        pdfEntry = zipEntries.find(entry => entry.entryName === params.targetPdfFilename || entry.entryName.endsWith('/' + params.targetPdfFilename));
      } else {
        // Find first PDF
        pdfEntry = zipEntries.find(entry => entry.entryName.split('.').pop()?.toLowerCase() === 'pdf');
      }

      if (!pdfEntry) {
        throw new Error(`No PDF file found inside the ZIP attachment`);
      }

      return {
        filename: pdfEntry.entryName.split('/').pop() || pdfEntry.entryName,
        mimeType: 'application/pdf',
        buffer: pdfEntry.getData(),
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
    return Object.fromEntries(
      Object.entries(data).filter(([_, v]) => v !== undefined && v !== null)
    ) as ParsedInvoiceData;
  }
}
