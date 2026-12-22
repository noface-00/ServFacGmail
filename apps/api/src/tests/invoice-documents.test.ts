import AdmZip from 'adm-zip';
import { google } from 'googleapis';
import { ScannerService, NOT_AN_INVOICE_ERROR, PdfNotFoundError } from '../scanner.service.js';
import { extractPdfText, parseInvoiceText, PdfNoTextError } from '../pdf-invoice.parser.js';
import { scanSchema } from '../validation.js';

jest.mock('googleapis');
jest.mock('../pdf-invoice.parser.js', () => ({
  ...jest.requireActual('../pdf-invoice.parser.js'),
  extractPdfText: jest.fn(),
}));

/** Each fake PDF's bytes are its own text, so extractPdfText just returns them. */
const pdf = (text: string) => Buffer.from(text);
const SCANNED = 'SCANNED';

/** 48 digits + módulo 11 check digit. */
function clave(codDoc: string, secuencial = '000000001'): string {
  const base = `16122026${codDoc}09900057370012001001${secuencial}123456781`;
  let sum = 0;
  let weight = 2;
  for (let i = base.length - 1; i >= 0; i--) {
    sum += Number(base[i]) * weight;
    weight = weight === 7 ? 2 : weight + 1;
  }
  const dv = 11 - (sum % 11);
  return base + (dv === 11 ? 0 : dv === 10 ? 1 : dv);
}

const ride = (codDoc: string, secuencial?: string) => `R.U.C.: 0990005737001
CLAVE DE ACCESO
${clave(codDoc, secuencial)}
SUBTOTAL SIN IMPUESTOS 10.00
IVA 15% 1.50
VALOR TOTAL 11.50`;

const sri = (root: string, codDoc: string, info = '', secuencial = '000000001') =>
  `<${root}><infoTributaria><razonSocial>Banco</razonSocial><ruc>0990005737001</ruc>` +
  `<claveAcceso>${clave(codDoc, secuencial)}</claveAcceso><codDoc>${codDoc}</codDoc><estab>001</estab>` +
  `<ptoEmi>001</ptoEmi><secuencial>${secuencial}</secuencial></infoTributaria>${info}</${root}>`;
const sriInvoice = (iva = '<codigo>2</codigo><valor>1.50</valor>', total = '11.50') =>
  sri('factura', '01', `<infoFactura><totalSinImpuestos>10.00</totalSinImpuestos><totalConImpuestos>${
    iva && `<totalImpuesto>${iva}</totalImpuesto>`}</totalConImpuestos><importeTotal>${total}</importeTotal></infoFactura>`);
const envelope = (xml: string) => `<autorizacion><estado>AUTORIZADO</estado><comprobante><![CDATA[${xml}]]></comprobante></autorizacion>`;
const dte = (tipo: string) =>
  `<DTE><Documento><Encabezado><IdDoc><TipoDTE>${tipo}</TipoDTE><Folio>1</Folio></IdDoc><Emisor><RUTEmisor>1-9</RUTEmisor>` +
  '<RznSoc>X</RznSoc></Emisor><Totales><MntTotal>10</MntTotal></Totales></Encabezado></Documento></DTE>';
const cfdi = (tipo: string) =>
  `<cfdi:Comprobante xmlns:cfdi="a" TipoDeComprobante="${tipo}" Total="10" Folio="1"><cfdi:Emisor Rfc="A" Nombre="N"/></cfdi:Comprobante>`;
const ubl = (root: string) =>
  `<${root} xmlns:cac="a" xmlns:cbc="b"><cbc:ID>1</cbc:ID><cac:AccountingSupplierParty><cac:Party><cac:PartyLegalEntity>` +
  `<cbc:RegistrationName>S</cbc:RegistrationName></cac:PartyLegalEntity></cac:Party></cac:AccountingSupplierParty></${root}>`;

const zip = (files: Record<string, string | Buffer>) => {
  const z = new AdmZip();
  for (const [name, content] of Object.entries(files)) z.addFile(name, Buffer.from(content as string));
  return z.toBuffer();
};
const generic = (num: string, total: string) => `ACME LLC\nInvoice No: ${num}\nTotal Due $${total}`;

describe('Invoice documents', () => {
  const service = new ScannerService();
  let files: Record<string, string | Buffer>;
  /** Gmail returns different attachment ids on every fetch: real ones never match the scanned id. */
  const idOf = (name: string) => `${name}-`.padEnd(60, 'x');

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    (extractPdfText as jest.Mock).mockImplementation(async (buffer: Buffer) => {
      if (buffer.toString() === SCANNED) throw new PdfNoTextError();
      return buffer.toString();
    });
    (google.gmail as jest.Mock).mockReturnValue({
      users: {
        messages: {
          list: jest.fn().mockResolvedValue({ data: { messages: [{ id: 'm1' }] } }),
          get: jest.fn().mockImplementation(async () => ({
            data: {
              id: 'm1',
              payload: {
                headers: [{ name: 'From', value: 's@x.com' }],
                parts: Object.keys(files).map((filename) => ({ filename, body: { attachmentId: idOf(filename) } })),
              },
            },
          })),
          attachments: {
            get: jest.fn().mockImplementation(async ({ id }) => {
              const name = Object.keys(files).find((f) => idOf(f) === id || id === `old-${f}`.padEnd(60, 'x'));
              return { data: { data: Buffer.from(files[name!] as string).toString('base64') } };
            }),
          },
        },
      },
    });
  });
  afterEach(() => jest.restoreAllMocks());

  const scan = (attachments: Record<string, string | Buffer>) => {
    files = attachments;
    return service.scan({ authClient: {} as any, supplierEmails: ['s@x.com'], sinceDate: '2026-12-01' });
  };

  describe('documents that are not invoices', () => {
    const cases: [string, string][] = [
      ['SRI retención', sri('comprobanteRetencion', '07')],
      ['SRI retención en CDATA sin <?xml', envelope(sri('comprobanteRetencion', '07'))],
      ['SRI retención en CDATA con <?xml', envelope(`<?xml version="1.0"?>${sri('comprobanteRetencion', '07')}`)],
      ['SRI guía', sri('guiaRemision', '06')],
      ['SRI nota de débito', sri('notaDebito', '05')],
      ['DTE guía', dte('52')],
      ['DTE nota de débito', dte('56')],
      ['CFDI pago', cfdi('P')],
      ['CFDI traslado', cfdi('T')],
      ['CFDI nómina', cfdi('N')],
      ['UBL DebitNote', ubl('DebitNote')],
      ['UBL DespatchAdvice', ubl('DespatchAdvice')],
    ];

    test.each(cases)('%s goes to fallidas, loose and in a ZIP', async (_name, xml) => {
      for (const attachments of [{ 'doc.xml': xml }, { 'doc.zip': zip({ 'doc.xml': xml }) }]) {
        const { facturas, fallidas, resumen } = await scan(attachments);
        expect(facturas).toEqual([]);
        expect(fallidas).toHaveLength(1);
        expect(fallidas[0].error).toContain(NOT_AN_INVOICE_ERROR);
        expect(resumen.fallidasPorTipo).toEqual({ noEsFactura: 1 });
      }
    });

    test('the PDF of a retención does not bring it back', async () => {
      const xml = envelope(sri('comprobanteRetencion', '07'));
      const { facturas, fallidas } = await scan({ 'r.zip': zip({ '07-1-autorizado.xml': xml, '07-1.pdf': ride('07') }) });
      expect(facturas).toEqual([]);
      expect(fallidas).toHaveLength(1);

      const onlyPdf = await scan({ 'r.pdf': pdf(ride('07')) });
      expect(onlyPdf.facturas).toEqual([]);
      expect(onlyPdf.resumen.fallidasPorTipo).toEqual({ noEsFactura: 1 });
    });

    test('a retención does not hide an invoice PDF in the same message', async () => {
      const { facturas } = await scan({ 'ret.xml': sri('comprobanteRetencion', '07'), 'factura.pdf': pdf(ride('01', '000000009')) });
      expect(facturas).toEqual([expect.objectContaining({ numeroFactura: '001-001-000000009', total: 11.5 })]);
    });

    test('a proforma goes to fallidas with its type', async () => {
      const { facturas, fallidas, resumen } = await scan({ 'p.pdf': 'ACME LLC\nPROFORMA INVOICE\nGrand Total: 50.00', 'i.pdf': generic('99', '50.00') });
      expect(facturas.map((f) => f.numeroFactura)).toEqual(['99']);
      expect(fallidas).toEqual([expect.objectContaining({ filename: 'p.pdf', error: `${NOT_AN_INVOICE_ERROR}: proforma` })]);
      expect(resumen?.fallidasPorTipo).toEqual({ noEsFactura: 1 });
    });

    test('the PDF of a payment under another name does not become an invoice', async () => {
      const { facturas } = await scan({ 'pago.xml': cfdi('P'), 'comprobante.pdf': generic('P-1', '10.00') });
      expect(facturas).toEqual([]);
    });

    // Some Ecuadorian issuers escape the CDATA marks, so they are part of the text.
    const escaped = (xml: string) =>
      envelope('').replace('<![CDATA[]]>', `<![CDATA[${xml}]]>`.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'));

    test('reads an invoice whose CDATA marks are escaped', async () => {
      const { facturas, fallidas } = await scan({ 'A.xml': escaped(`<?xml version="1.0"?>${sriInvoice()}`) });
      expect(fallidas).toEqual([]);
      expect(facturas).toEqual([expect.objectContaining({ origen: 'xml', tipoDocumento: 'factura', total: 11.5 })]);
    });

    test.each(['<!-- empty -->', '<?xml version="1.0"?>'])('an envelope with no document inside (%s) does not hang the scan', async (inner) => {
      const { facturas } = await scan({ 'A.xml': escaped(inner), 'B.xml': sriInvoice() });
      expect(facturas.filter((f) => f.total === 11.5)).toHaveLength(1);
    });

    test('invoices and credit notes are still returned', async () => {
      for (const xml of [sriInvoice(), envelope(sriInvoice()), dte('33'), cfdi('I'), ubl('Invoice')]) {
        expect((await scan({ 'f.xml': xml })).facturas).toEqual([expect.objectContaining({ tipoDocumento: 'factura' })]);
      }
      expect(parseInvoiceText(ride('01')).tipoDocumento).toBe('factura');
      expect(parseInvoiceText(ride('04')).tipoDocumento).toBe('notaCredito');
    });
  });

  describe('several invoices in one message', () => {
    test.each([
      ['loose', { 'A.xml': sriInvoice(), 'A.pdf': ride('01'), 'B.pdf': ride('01', '000000002') }],
      ['A in a ZIP', { 'A.zip': zip({ 'A.xml': sriInvoice(), 'A.pdf': ride('01') }), 'B.pdf': ride('01', '000000002') }],
      ['A with another PDF name', { 'A.xml': sriInvoice(), 'print.pdf': ride('01'), 'B.pdf': ride('01', '000000002') }],
    ])('reads A from the XML and B from its PDF (%s)', async (_name, attachments) => {
      const { facturas, fallidas } = await scan(attachments as Record<string, string | Buffer>);
      expect(facturas.map((f) => [f.origen, f.numeroFactura])).toEqual([
        ['xml', '001-001-000000001'],
        ['pdf', '001-001-000000002'],
      ]);
      expect(fallidas).toEqual([]);
    });

    test('an extra PDF that is not an invoice adds nothing', async () => {
      const { facturas, fallidas } = await scan({ 'A.xml': sriInvoice(), 'A.pdf': ride('01'), 'bank accounts.pdf': 'Bank details' });
      expect(facturas).toHaveLength(1);
      expect(fallidas).toEqual([]);
    });

    test('an extra scanned PDF is reported, because it may be an invoice', async () => {
      const { fallidas } = await scan({ 'A.xml': sriInvoice(), 'A.pdf': ride('01'), 'B.pdf': SCANNED });
      expect(fallidas).toEqual([expect.objectContaining({ filename: 'B.pdf' })]);
    });

    test('the only PDF is not a second invoice when its number is unreadable but the total matches', async () => {
      const { facturas, fallidas } = await scan({ 'A.xml': sriInvoice(), 'print.pdf': generic('X-77', '11.50') });
      expect(facturas).toHaveLength(1);
      expect(fallidas).toEqual([]);
    });

    test('a second copy without clave is not another invoice', async () => {
      const copy = 'ACME LLC\nInvoice No: 000000001\nTotal Due $11.50';
      const { facturas } = await scan({ 'A.xml': sriInvoice(), 'A.pdf': ride('01'), 'copia.pdf': copy });
      expect(facturas).toHaveLength(1);
    });

    test('numbers that only share the ending are different invoices', async () => {
      const { facturas } = await scan({ 'A.xml': cfdi('I').replace('Folio="1"', 'Folio="123"'), 'B.pdf': generic('9123', '99.00') });
      expect(facturas.map((f) => f.numeroFactura)).toEqual(['123', '9123']);
    });

    test('the only PDF is a second invoice when neither number nor total match', async () => {
      const { facturas } = await scan({ 'A.xml': sriInvoice(), 'other.pdf': generic('X-77', '99.00') });
      expect(facturas.map((f) => f.total)).toEqual([11.5, 99]);
    });
  });

  describe('download with the data returned by the scan', () => {
    const download = (attachment: string, filename?: string, id = `old-${attachment}`.padEnd(60, 'x')) =>
      service.downloadInvoicePDF({ gmailMessageId: 'm1', gmailAttachmentId: id, authClient: {} as any, targetPdfFilename: filename });

    test.each([
      ['ZIP, same name', { 'z.zip': zip({ 'docs/1.xml': 'x', 'docs/0.pdf': 'zero', 'docs/1.pdf': 'one' }) }, 'z.zip', '1.xml', 'one'],
      ['ZIP, SRI suffix', { 'z.zip': zip({ '1-autorizado.xml': 'x', '0.pdf': 'zero', '1.PDF': 'one' }) }, 'z.zip', '1-autorizado.xml', 'one'],
      ['ZIP, only PDF', { 'z.zip': zip({ '1.xml': 'x', 'other.pdf': 'one' }) }, 'z.zip', '1.xml', 'one'],
      ['loose, crossed pairs', { 'A.pdf': 'a', 'B.xml': '<b/>', 'A.xml': '<a/>', 'B.pdf': 'b' }, 'B.xml', 'B.xml', 'b'],
      ['loose, extra PDF first', { 'bank.pdf': 'bank', 'F 1.xml': '<a/>', 'F 1.pdf': 'f' }, 'F 1.xml', 'F 1.xml', 'f'],
      ['loose, only PDF', { 'B.xml': '<b/>', 'print.pdf': 'p' }, 'B.xml', 'B.xml', 'p'],
    ])('%s', async (_name, attachments, attachment, filename, expected) => {
      files = attachments as Record<string, string | Buffer>;
      for (const id of [undefined, idOf(attachment)]) {
        expect((await download(attachment, filename, id)).buffer.toString()).toBe(expected);
      }
    });

    test('a short attachment id is also swapped for the PDF', async () => {
      files = { 'B.xml': '<b/>', 'B.pdf': 'b' };
      (google.gmail as jest.Mock)().users.messages.get.mockResolvedValue({
        data: { payload: { parts: [{ filename: 'B.xml', body: { attachmentId: 'short' } }, { filename: 'B.pdf', body: { attachmentId: idOf('B.pdf') } }] } },
      });
      expect((await download('B.xml', 'B.xml', 'short')).buffer.toString()).toBe('b');
    });

    test.each([
      ['loose', { 'B.xml': '<b/>', '1.pdf': '1', '2.pdf': '2' }, 'B.xml'],
      ['ZIP', { 'z.zip': zip({ 'B.xml': 'x', '1.pdf': '1', '2.pdf': '2' }) }, 'z.zip'],
      ['the only PDF belongs to another XML', { 'B.xml': '<b/>', 'A.xml': '<a/>', 'A.pdf': 'a' }, 'B.xml'],
      ['ZIP, the only PDF belongs to another XML', { 'z.zip': zip({ 'B.xml': 'x', 'A.xml': 'x', 'A.pdf': 'a' }) }, 'z.zip'],
      ['ZIP, same name in two folders', { 'z.zip': zip({ 'B.xml': 'x', '1/B.pdf': '1', '2/B.pdf': '2' }) }, 'z.zip'],
      ['no PDF', { 'B.xml': '<b/>' }, 'B.xml'],
    ])('fails clearly instead of serving another PDF (%s)', async (_name, attachments, attachment) => {
      files = attachments as unknown as Record<string, string | Buffer>;
      await expect(download(attachment, 'B.xml')).rejects.toBeInstanceOf(PdfNotFoundError);
    });
  });

  describe('amounts and dates', () => {
    test('keeps an explicit zero and omits a missing amount', async () => {
      const zero = (await scan({ 'f.xml': sriInvoice('<codigo>2</codigo><valor>0.00</valor>', '10.00') })).facturas[0];
      expect(zero).toMatchObject({ iva: 0, total: 10 });
      const missing = (await scan({ 'f.xml': sriInvoice('', '10.00') })).facturas[0];
      expect(missing).not.toHaveProperty('iva');
      expect((await scan({ 'f.xml': sriInvoice('', '0.00') })).facturas[0].total).toBe(0);
      expect((await scan({ 'f.xml': ubl('Invoice') })).facturas[0]).not.toHaveProperty('total');
    });

    test.each([
      ['Invoice Total: 1000.00\nAmount Paid: 700.00\nBalance Due: 300.00', 1000],
      ['Total: 1000.00\nPayments received: 700.00\nAmount Due: 300.00', 1000],
      ['Invoice Total: 1000.00\nBalance Due: 300.00', 1000],
      ['Amount Due: 300.00', 300],
      ['Balance Due: 300.00', 300],
      ['Invoice amount: 100.00\nVAT: 20.00\nTotal due: 120.00', 120],
    ])('total of %j is %d', (text, total) => {
      expect(parseInvoiceText(`Invoice No: INV-42\n${text}`).total).toBe(total);
    });

    test.each([
      ['2025-02-30', false], ['2025/02/30', false], ['2025-02-29', false], ['2025-04-31T00:00:00Z', false],
      ['2024-02-29', true], ['2026-06-01T00:00:00.000Z', true], ['', true],
    ])('sinceDate %s valid: %s', (sinceDate, valid) => {
      expect(scanSchema.safeParse({ sinceDate }).success).toBe(valid);
    });
  });
});
