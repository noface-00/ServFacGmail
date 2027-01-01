import {
  ScannerService,
  ScanRequest,
  ScanSentRequest,
  PDF_NO_TEXT_ERROR,
  PDF_MISSING_FIELDS_ERROR,
  InvoiceCache,
  MAX_ZIP_ENTRIES,
  dedupeInvoices,
  headerAddresses,
  normalizeDate,
  readZipInvoiceFiles,
} from '../scanner.service.js';
import { extractPdfText, PdfNoTextError, PdfTimeoutError, PdfTooLargeError } from '../pdf-invoice.parser.js';
import { google } from 'googleapis';
import AdmZip from 'adm-zip';
import { GmailReauthRequiredError } from '../gmail.util.js';

// Mock googleapis
jest.mock('googleapis');

// Only the pdf.js text extraction is mocked (it is covered in pdf-invoice.parser.test.ts);
// parseInvoiceText runs for real on the text each test provides.
jest.mock('../pdf-invoice.parser.js', () => ({
  ...jest.requireActual('../pdf-invoice.parser.js'),
  extractPdfText: jest.fn(),
}));
const mockExtractPdfText = extractPdfText as jest.MockedFunction<typeof extractPdfText>;

const PDF_INVOICE_TEXT = `ACME Widgets LLC
EIN: 12-3456789
Invoice No: INV-2026-0042
Invoice Date: 2026-06-20
Subtotal $100.00
Sales Tax $8.25
Total Due $108.25`;

describe('ScannerService', () => {
  let scannerService: ScannerService;
  let mockList: jest.Mock;
  let mockGet: jest.Mock;
  let mockAttachmentsGet: jest.Mock;

  const defaultScanRequest: ScanRequest = {
    authClient: {} as any,
    supplierEmails: ['supplier@example.com'],
    sinceDate: '2026-06-01T00:00:00.000Z',
  };

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-06-26T12:00:00.000Z'));
    jest.clearAllMocks();
    mockExtractPdfText.mockReset();
    mockExtractPdfText.mockRejectedValue(new Error('extractPdfText was not expected to be called'));
    scannerService = new ScannerService();

    // Setup Gmail API mocks
    mockList = jest.fn();
    mockGet = jest.fn();
    mockAttachmentsGet = jest.fn();

    const mockGmailInstance = {
      users: {
        messages: {
          list: mockList,
          get: mockGet,
          attachments: {
            get: mockAttachmentsGet,
          },
        },
      },
    };

    (google.gmail as jest.Mock).mockReturnValue(mockGmailInstance);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  // Helper to mock a message with a single attachment
  function setupGmailAttachmentMock(filename: string, mimeType: string, contentBuffer: Buffer) {
    mockList.mockResolvedValue({
      data: {
        messages: [{ id: 'msg-123' }],
      },
    });

    mockGet.mockResolvedValue({
      data: {
        id: 'msg-123',
        payload: {
          headers: [
            { name: 'Subject', value: 'Factura Recibida' },
            { name: 'Date', value: 'Fri, 26 Jun 2026 12:00:00 GMT' },
            { name: 'From', value: 'Supplier <supplier@example.com>' },
          ],
          parts: [
            {
              filename,
              mimeType,
              body: { attachmentId: 'att-555' },
            },
          ],
        },
      },
    });

    mockAttachmentsGet.mockResolvedValue({
      data: {
        data: contentBuffer.toString('base64'),
      },
    });
  }

  describe('XML Parsing', () => {
    describe('credit notes', () => {
      const cases: [string, string][] = [
        ['UBL CreditNote', `
          <CreditNote xmlns:cac="urn:cac" xmlns:cbc="urn:cbc">
            <cbc:ID>FC01-12</cbc:ID>
            <cac:AccountingSupplierParty><cac:Party>
              <cac:PartyIdentification><cbc:ID>20123456789</cbc:ID></cac:PartyIdentification>
              <cac:PartyLegalEntity><cbc:RegistrationName>UBL Supplier</cbc:RegistrationName></cac:PartyLegalEntity>
            </cac:Party></cac:AccountingSupplierParty>
            <cac:LegalMonetaryTotal><cbc:PayableAmount>100.00</cbc:PayableAmount></cac:LegalMonetaryTotal>
            <cac:CreditNoteLine>
              <cbc:CreditedQuantity>2</cbc:CreditedQuantity>
              <cac:Item><cbc:Description>Devolución</cbc:Description></cac:Item>
              <cac:Price><cbc:PriceAmount>50.00</cbc:PriceAmount></cac:Price>
            </cac:CreditNoteLine>
          </CreditNote>`],
        ['SRI notaCredito', `
          <notaCredito id="comprobante">
            <infoTributaria><ruc>1790012345001</ruc><razonSocial>Proveedor SA</razonSocial>
              <estab>001</estab><ptoEmi>001</ptoEmi><secuencial>000000045</secuencial></infoTributaria>
            <infoNotaCredito><fechaEmision>02/12/2026</fechaEmision>
              <totalSinImpuestos>89.29</totalSinImpuestos><valorModificacion>100.00</valorModificacion></infoNotaCredito>
          </notaCredito>`],
        ['DTE tipo 61', `
          <DTE><Documento><Encabezado>
            <IdDoc><TipoDTE>61</TipoDTE><Folio>77</Folio></IdDoc>
            <Emisor><RUTEmisor>76123456-7</RUTEmisor><RznSoc>Distribuidora SpA</RznSoc></Emisor>
            <Totales><MntTotal>100</MntTotal></Totales>
          </Encabezado></Documento></DTE>`],
        ['CFDI Egreso', `
          <cfdi:Comprobante TipoDeComprobante="E" Total="100.00" xmlns:cfdi="http://www.sat.gob.mx/cfd/4">
            <cfdi:Emisor Rfc="ABC123456T1" Nombre="CFDI Emisor"/>
          </cfdi:Comprobante>`],
      ];

      test.each(cases)('marks %s as notaCredito with its total', async (_name, xml) => {
        setupGmailAttachmentMock('nc.xml', 'text/xml', Buffer.from(xml));
        const { facturas } = await scannerService.scan(defaultScanRequest);
        expect(facturas).toHaveLength(1);
        expect(facturas[0]).toMatchObject({ tipoDocumento: 'notaCredito', total: 100 });
      });

      test('reads UBL credit note lines', async () => {
        setupGmailAttachmentMock('nc.xml', 'text/xml', Buffer.from(cases[0][1]));
        const { facturas } = await scannerService.scan(defaultScanRequest);
        expect(facturas[0].items).toEqual([{ nombre: 'Devolución', cantidad: 2, precioUnitario: 50, total: 100 }]);
      });
    });

    describe('item code', () => {
      const sri = (codes: string) => `<factura><infoTributaria><ruc>1791234567001</ruc><razonSocial>P</razonSocial></infoTributaria>
        <infoFactura><importeTotal>10.00</importeTotal></infoFactura><detalles><detalle>${codes}<descripcion>Sello</descripcion>
        <cantidad>1</cantidad><precioUnitario>10.00</precioUnitario>
        <impuestos><impuesto><codigo>2</codigo><codigoPorcentaje>4</codigoPorcentaje></impuesto></impuestos></detalle></detalles></factura>`;
      const ubl = (id: string) => `<Invoice xmlns:cac="a" xmlns:cbc="b"><cac:AccountingSupplierParty><cac:Party><cac:PartyIdentification>
        <cbc:ID>20123456789</cbc:ID></cac:PartyIdentification></cac:Party></cac:AccountingSupplierParty><cac:LegalMonetaryTotal>
        <cbc:PayableAmount>10</cbc:PayableAmount></cac:LegalMonetaryTotal><cac:InvoiceLine><cbc:ID>1</cbc:ID><cac:Item>
        <cbc:Description>Sello</cbc:Description>${id}</cac:Item><cac:Price><cbc:PriceAmount>10</cbc:PriceAmount></cac:Price></cac:InvoiceLine></Invoice>`;
      const dte = (code: string) => `<DTE><Documento><Encabezado><Emisor><RUTEmisor>76123456-7</RUTEmisor></Emisor><Totales><MntTotal>10</MntTotal>
        </Totales></Encabezado><Detalle>${code}<NmbItem>Sello</NmbItem><QtyItem>1</QtyItem><PrcItem>10</PrcItem></Detalle></Documento></DTE>`;
      const cfdi = (attr: string) => `<cfdi:Comprobante Total="10" xmlns:cfdi="c"><cfdi:Emisor Rfc="ABC123456T1" Nombre="P"/><cfdi:Conceptos>
        <cfdi:Concepto ${attr} ClaveProdServ="999" Descripcion="Sello" Cantidad="1" ValorUnitario="10"/></cfdi:Conceptos></cfdi:Comprobante>`;

      test.each([
        ['SRI', sri('<codigoPrincipal> A-1 </codigoPrincipal><codigoAuxiliar>X</codigoAuxiliar>'), 'A-1'],
        ['SRI with only the auxiliary code', sri('<codigoAuxiliar>X-9</codigoAuxiliar>'), 'X-9'],
        ['SRI credit note', sri('<codigoInterno>N-1</codigoInterno>').replace(/factura>/g, 'notaCredito>').replace(/infoFactura>/g, 'infoNotaCredito>').replace(/importeTotal>/g, 'valorModificacion>'), 'N-1'],
        ['SRI without code', sri(''), undefined],
        ['UBL seller code', ubl('<cac:SellersItemIdentification><cbc:ID>U-1</cbc:ID></cac:SellersItemIdentification>'), 'U-1'],
        ['UBL standard code', ubl('<cac:StandardItemIdentification><cbc:ID>779</cbc:ID></cac:StandardItemIdentification>'), '779'],
        ['UBL without code', ubl(''), undefined],
        ['DTE', dte('<CdgItem><TpoCodigo>INT1</TpoCodigo><VlrCodigo>D-1</VlrCodigo></CdgItem>'), 'D-1'],
        ['DTE without code', dte(''), undefined],
        ['CFDI', cfdi('NoIdentificacion="C-1"'), 'C-1'],
        ['CFDI without code', cfdi(''), undefined],
      ])('%s', async (_name, xml, codigo) => {
        setupGmailAttachmentMock('f.xml', 'text/xml', Buffer.from(xml));
        const { facturas } = await scannerService.scan(defaultScanRequest);
        expect(facturas[0].items).toHaveLength(1);
        expect(facturas[0].items![0].codigo).toBe(codigo);
        expect('codigo' in facturas[0].items![0]).toBe(codigo !== undefined);
      });
    });

    test('should parse Chile (DTE) XML structure correctly', async () => {
      const xmlChile = `
        <DTE>
          <Documento>
            <Encabezado>
              <Emisor>
                <RUTEmisor>76123456-7</RUTEmisor>
                <RznSoc>Distribuidora SpA</RznSoc>
              </Emisor>
              <Totales>
                <MntTotal>119000</MntTotal>
              </Totales>
            </Encabezado>
            <Detalle>
              <NmbItem>Filtro de Aceite</NmbItem>
              <QtyItem>5</QtyItem>
              <PrcItem>20000</PrcItem>
            </Detalle>
          </Documento>
        </DTE>
      `;

      setupGmailAttachmentMock('dte.xml', 'text/xml', Buffer.from(xmlChile));

      const { facturas: result } = await scannerService.scan(defaultScanRequest);

      expect(result).toHaveLength(1);
      expect(result[0]).toEqual({
        origen: 'xml',
        tipoDocumento: 'factura',
        messageId: 'msg-123',
        attachmentId: 'att-555',
        supplierRuc: '76123456-7',
        supplierName: 'Distribuidora SpA',
        total: 119000,
        moneda: 'CLP',
        filename: 'dte.xml',
        senderEmail: 'supplier@example.com',
        items: [
          {
            nombre: 'Filtro de Aceite',
            cantidad: 5,
            precioUnitario: 20000,
            total: 100000,
          },
        ],
      });
    });

    test('should parse Peru/Colombia (UBL) XML structure correctly', async () => {
      const xmlUBL = `
        <Invoice xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">
          <cac:AccountingSupplierParty>
            <cac:Party>
              <cac:PartyIdentification>
                <cbc:ID>20123456789</cbc:ID>
              </cac:PartyIdentification>
              <cac:PartyLegalEntity>
                <cbc:RegistrationName>UBL Supplier S.A.C.</cbc:RegistrationName>
              </cac:PartyLegalEntity>
            </cac:Party>
          </cac:AccountingSupplierParty>
          <cac:LegalMonetaryTotal>
            <cbc:PayableAmount>2500.50</cbc:PayableAmount>
          </cac:LegalMonetaryTotal>
          <cac:InvoiceLine>
            <cac:Item>
              <cbc:Description>Servicio de Desarrollo</cbc:Description>
            </cac:Item>
            <cbc:InvoicedQuantity>1</cbc:InvoicedQuantity>
            <cac:Price>
              <cbc:PriceAmount>2500.50</cbc:PriceAmount>
            </cac:Price>
          </cac:InvoiceLine>
        </Invoice>
      `;

      setupGmailAttachmentMock('ubl.xml', 'text/xml', Buffer.from(xmlUBL));

      const { facturas: result } = await scannerService.scan(defaultScanRequest);

      expect(result).toHaveLength(1);
      expect(result[0]).toEqual({
        origen: 'xml',
        tipoDocumento: 'factura',
        messageId: 'msg-123',
        attachmentId: 'att-555',
        supplierRuc: '20123456789',
        supplierName: 'UBL Supplier S.A.C.',
        total: 2500.5,
        filename: 'ubl.xml',
        senderEmail: 'supplier@example.com',
        items: [
          {
            nombre: 'Servicio de Desarrollo',
            cantidad: 1,
            precioUnitario: 2500.5,
            total: 2500.5,
          },
        ],
      });
    });

    test('should parse Mexico (CFDI) XML structure correctly', async () => {
      const xmlCFDI = `
        <cfdi:Comprobante Total="1500.00" SubTotal="1500.00" xmlns:cfdi="http://www.sat.gob.mx/cfd/4">
          <cfdi:Emisor Rfc="ABC123456T1" Nombre="CFDI Emisor SA de CV"/>
          <cfdi:Conceptos>
            <cfdi:Concepto Descripcion="Consultoria TI" Cantidad="2" ValorUnitario="750.00"/>
          </cfdi:Conceptos>
        </cfdi:Comprobante>
      `;

      setupGmailAttachmentMock('cfdi.xml', 'text/xml', Buffer.from(xmlCFDI));

      const { facturas: result } = await scannerService.scan(defaultScanRequest);

      expect(result).toHaveLength(1);
      expect(result[0]).toEqual({
        origen: 'xml',
        tipoDocumento: 'factura',
        messageId: 'msg-123',
        attachmentId: 'att-555',
        supplierRuc: 'ABC123456T1',
        supplierName: 'CFDI Emisor SA de CV',
        total: 1500,
        subtotal: 1500,
        filename: 'cfdi.xml',
        senderEmail: 'supplier@example.com',
        items: [
          {
            nombre: 'Consultoria TI',
            cantidad: 2,
            precioUnitario: 750,
            total: 1500,
          },
        ],
      });
    });

    test('should parse Ecuador (SRI) XML structure correctly', async () => {
      const xmlEcuador = `
        <factura>
          <infoTributaria>
            <ruc>1791234567001</ruc>
            <razonSocial>Ecuadorian Supplier CIA. LTDA.</razonSocial>
          </infoTributaria>
          <infoFactura>
            <importeTotal>450.00</importeTotal>
          </infoFactura>
          <detalles>
            <detalle>
              <descripcion>Mantenimiento de Servidores</descripcion>
              <cantidad>3</cantidad>
              <preciounitario>150.00</preciounitario>
            </detalle>
          </detalles>
        </factura>
      `;

      setupGmailAttachmentMock('ecuador.xml', 'text/xml', Buffer.from(xmlEcuador));

      const { facturas: result } = await scannerService.scan(defaultScanRequest);

      expect(result).toHaveLength(1);
      expect(result[0]).toEqual({
        origen: 'xml',
        tipoDocumento: 'factura',
        messageId: 'msg-123',
        attachmentId: 'att-555',
        supplierRuc: '1791234567001',
        supplierName: 'Ecuadorian Supplier CIA. LTDA.',
        total: 450,
        moneda: 'USD',
        filename: 'ecuador.xml',
        senderEmail: 'supplier@example.com',
        items: [
          {
            nombre: 'Mantenimiento de Servidores',
            cantidad: 3,
            precioUnitario: 150,
            total: 450,
          },
        ],
      });
    });

    test('should parse Ecuador (SRI) XML wrapped in CDATA envelope correctly', async () => {
      const xmlEcuadorCDATA = `
        <autorizacion>
          <estado>AUTORIZADO</estado>
          <numeroAutorizacion>1234567890123456789012345678901234567890123456789</numeroAutorizacion>
          <fechaAutorizacion>2026-06-26T10:00:00-05:00</fechaAutorizacion>
          <comprobante><![CDATA[<?xml version="1.0" encoding="utf-8"?>
            <factura id="comprobante" version="1.1.0">
              <infoTributaria>
                <ruc>1791234567001</ruc>
                <razonSocial>Ecuadorian Supplier CIA. LTDA.</razonSocial>
              </infoTributaria>
              <infoFactura>
                <importeTotal>450.00</importeTotal>
              </infoFactura>
              <detalles>
                <detalle>
                  <descripcion>Mantenimiento de Servidores</descripcion>
                  <cantidad>3</cantidad>
                  <preciounitario>150.00</preciounitario>
                </detalle>
              </detalles>
            </factura>
          ]]></comprobante>
        </autorizacion>
      `;

      setupGmailAttachmentMock('ecuador_envelope.xml', 'text/xml', Buffer.from(xmlEcuadorCDATA));

      const { facturas: result } = await scannerService.scan(defaultScanRequest);

      expect(result).toHaveLength(1);
      expect(result[0]).toEqual({
        origen: 'xml',
        tipoDocumento: 'factura',
        messageId: 'msg-123',
        attachmentId: 'att-555',
        supplierRuc: '1791234567001',
        supplierName: 'Ecuadorian Supplier CIA. LTDA.',
        total: 450,
        moneda: 'USD',
        filename: 'ecuador_envelope.xml',
        senderEmail: 'supplier@example.com',
        items: [
          {
            nombre: 'Mantenimiento de Servidores',
            cantidad: 3,
            precioUnitario: 150,
            total: 450,
          },
        ],
      });
    });

    test('should parse Generic XML fallback structure correctly', async () => {
      const xmlGeneric = `
        <InvoiceDoc>
          <ruc>12345</ruc>
          <name>Generic Company</name>
          <total>999</total>
        </InvoiceDoc>
      `;

      setupGmailAttachmentMock('generic.xml', 'text/xml', Buffer.from(xmlGeneric));

      const { facturas: result } = await scannerService.scan(defaultScanRequest);

      expect(result).toHaveLength(1);
      expect(result[0]).toEqual({
        origen: 'xml',
        tipoDocumento: 'factura',
        messageId: 'msg-123',
        attachmentId: 'att-555',
        supplierRuc: '12345',
        supplierName: 'Generic Company',
        total: 999,
        filename: 'generic.xml',
        senderEmail: 'supplier@example.com',
        items: [],
      });
    });
  });

  describe('ZIP Decompression & XML Prioritization', () => {
    test('should extract and parse XML from ZIP attachment, skipping PDF when XML is successful', async () => {
      const xmlChile = `
        <DTE>
          <Documento>
            <Encabezado>
              <Emisor>
                <RUTEmisor>76123456-7</RUTEmisor>
                <RznSoc>Distribuidora SpA</RznSoc>
              </Emisor>
              <Totales>
                <MntTotal>1000</MntTotal>
              </Totales>
            </Encabezado>
          </Documento>
        </DTE>
      `;

      const zip = new AdmZip();
      zip.addFile('nested-dte.xml', Buffer.from(xmlChile, 'utf-8'));
      zip.addFile('nested-invoice.pdf', Buffer.from('%PDF-1.4 dummy pdf content', 'utf-8'));
      const zipBuffer = zip.toBuffer();

      setupGmailAttachmentMock('invoices.zip', 'application/zip', zipBuffer);

      const { facturas: result, fallidas } = await scannerService.scan(defaultScanRequest);

      // XML is prioritized, so the PDF in the same ZIP is neither parsed nor reported
      expect(result).toHaveLength(1);
      expect(result[0]).toEqual({
        origen: 'xml',
        tipoDocumento: 'factura',
        messageId: 'msg-123',
        attachmentId: 'att-555',
        supplierRuc: '76123456-7',
        supplierName: 'Distribuidora SpA',
        total: 1000,
        moneda: 'CLP',
        filename: 'nested-dte.xml',
        senderEmail: 'supplier@example.com',
        items: undefined,
      });
      expect(fallidas).toEqual([]);
    });
  });

  describe('PDF-only messages', () => {
    test('should read a direct PDF without XML from its text', async () => {
      const pdfBuffer = Buffer.from('%PDF-1.4 invoice', 'utf-8');
      setupGmailAttachmentMock('invoice.pdf', 'application/pdf', pdfBuffer);
      mockExtractPdfText.mockResolvedValueOnce(PDF_INVOICE_TEXT);

      const { facturas, fallidas } = await scannerService.scan(defaultScanRequest);

      expect(fallidas).toEqual([]);
      expect(mockAttachmentsGet).toHaveBeenCalledWith({ userId: 'me', messageId: 'msg-123', id: 'att-555' });
      expect(mockExtractPdfText.mock.calls[0][0].equals(pdfBuffer)).toBe(true);
      expect(facturas).toEqual([
        {
          origen: 'pdf',
          messageId: 'msg-123',
          attachmentId: 'att-555',
          supplierRuc: '12-3456789',
          supplierName: 'ACME Widgets LLC',
          numeroFactura: 'INV-2026-0042',
          fechaEmision: '2026-06-20',
          subtotal: 100,
          iva: 8.25,
          total: 108.25,
          moneda: 'USD',
          filename: 'invoice.pdf',
          senderEmail: 'supplier@example.com',
        },
      ]);
    });

    test('should read a PDF inside a ZIP without XML', async () => {
      const zip = new AdmZip();
      zip.addFile('docs/invoice.pdf', Buffer.from('%PDF-1.4 dummy pdf', 'utf-8'));
      setupGmailAttachmentMock('invoices.zip', 'application/zip', zip.toBuffer());
      mockExtractPdfText.mockResolvedValueOnce(PDF_INVOICE_TEXT);

      const { facturas, fallidas } = await scannerService.scan(defaultScanRequest);

      expect(fallidas).toEqual([]);
      expect(facturas).toHaveLength(1);
      expect(facturas[0]).toMatchObject({
        origen: 'pdf',
        attachmentId: 'att-555',
        filename: 'invoice.pdf',
        numeroFactura: 'INV-2026-0042',
        total: 108.25,
      });
    });

    test('should flag a PDF whose total does not match subtotal + tax', async () => {
      setupGmailAttachmentMock('invoice.pdf', 'application/pdf', Buffer.from('%PDF-1.4', 'utf-8'));
      mockExtractPdfText.mockResolvedValueOnce(PDF_INVOICE_TEXT.replace('$108.25', '$500.00'));

      const { facturas } = await scannerService.scan(defaultScanRequest);

      expect(facturas[0]).toMatchObject({ total: 500, needsReview: true });
    });

    test('should report a scanned PDF (no text layer) in fallidas', async () => {
      setupGmailAttachmentMock('scan.pdf', 'application/pdf', Buffer.from('%PDF-1.4', 'utf-8'));
      mockExtractPdfText.mockRejectedValueOnce(new PdfNoTextError());

      const { facturas, fallidas } = await scannerService.scan(defaultScanRequest);

      expect(facturas).toHaveLength(0);
      expect(fallidas).toEqual([{ messageId: 'msg-123', filename: 'scan.pdf', error: PDF_NO_TEXT_ERROR }]);
    });

    test('should report a PDF whose text has no invoice fields in fallidas', async () => {
      const zip = new AdmZip();
      zip.addFile('docs/terms.pdf', Buffer.from('%PDF-1.4', 'utf-8'));
      setupGmailAttachmentMock('invoices.zip', 'application/zip', zip.toBuffer());
      mockExtractPdfText.mockResolvedValueOnce('Terms and conditions of sale. Thank you for your business.');

      const { facturas, fallidas } = await scannerService.scan(defaultScanRequest);

      expect(facturas).toHaveLength(0);
      expect(fallidas).toEqual([
        { messageId: 'msg-123', filename: 'invoices.zip/docs/terms.pdf', error: PDF_MISSING_FIELDS_ERROR },
      ]);
    });
  });

  describe('XML vs PDF Prioritization (Multiple Attachments)', () => {
    test('should only parse XML and skip PDF when both are attached to the same message', async () => {
      // Mock a message with two attachments: one XML and one PDF
      mockList.mockResolvedValue({
        data: {
          messages: [{ id: 'msg-prioritize' }],
        },
      });

      mockGet.mockResolvedValue({
        data: {
          id: 'msg-prioritize',
          payload: {
            headers: [
              { name: 'Subject', value: 'Factura Doble' },
              { name: 'Date', value: 'Fri, 26 Jun 2026 12:00:00 GMT' },
              { name: 'From', value: 'Supplier <supplier@example.com>' },
            ],
            parts: [
              {
                filename: 'invoice.xml',
                mimeType: 'text/xml',
                body: { attachmentId: 'att-xml' },
              },
              {
                filename: 'invoice.pdf',
                mimeType: 'application/pdf',
                body: { attachmentId: 'att-pdf' },
              },
            ],
          },
        },
      });

      // Mock XML attachment content
      const xmlEcuador = `
        <factura>
          <infoTributaria>
            <ruc>1791234567001</ruc>
            <razonSocial>Ecuadorian Supplier CIA. LTDA.</razonSocial>
          </infoTributaria>
          <infoFactura>
            <importeTotal>450.00</importeTotal>
          </infoFactura>
        </factura>
      `;

      // Mock get attachment for XML, should throw if pdf is downloaded
      mockAttachmentsGet.mockImplementation((params) => {
        if (params.id === 'att-xml') {
          return Promise.resolve({
            data: {
              data: Buffer.from(xmlEcuador).toString('base64'),
            },
          });
        }
        return Promise.reject(new Error('Should not fetch PDF!'));
      });

      const { facturas: result, fallidas } = await scannerService.scan(defaultScanRequest);

      // Should only contain 1 parsed invoice (the XML one)
      expect(result).toHaveLength(1);
      expect(result[0]).toEqual({
        origen: 'xml',
        tipoDocumento: 'factura',
        messageId: 'msg-prioritize',
        attachmentId: 'att-xml',
        supplierRuc: '1791234567001',
        supplierName: 'Ecuadorian Supplier CIA. LTDA.',
        total: 450,
        moneda: 'USD',
        filename: 'invoice.xml',
        senderEmail: 'supplier@example.com',
        items: undefined,
      });

      // The PDF is skipped (not reported) because the XML in the same message parsed
      expect(fallidas).toEqual([]);
      expect(mockExtractPdfText).not.toHaveBeenCalled();
    });
  });

  describe('Gmail Query construction', () => {
    test('should construct has:attachment query with sinceDate and correct supplier emails', async () => {
      mockList.mockResolvedValue({ data: { messages: [] } });

      const request: ScanRequest = {
        ...defaultScanRequest,
        supplierEmails: ['a@test.com', 'b@test.com'],
        sinceDate: '2026-06-01T00:00:00.000Z',
      };

      await scannerService.scan(request);

      expect(mockList).toHaveBeenCalledWith(expect.objectContaining({
        userId: 'me',
        q: '(from:a@test.com OR from:b@test.com) has:attachment {filename:pdf filename:xml filename:zip} after:2026/06/01',
      }));
    });

    test('should default query to 30 days ago when sinceDate is omitted', async () => {
      mockList.mockResolvedValue({ data: { messages: [] } });

      const request: ScanRequest = {
        ...defaultScanRequest,
        supplierEmails: ['a@test.com'],
        sinceDate: undefined,
      };

      const thirtyDaysAgo = new Date();
      thirtyDaysAgo.setUTCDate(thirtyDaysAgo.getUTCDate() - 30);
      const yyyy = thirtyDaysAgo.getUTCFullYear();
      const mm = String(thirtyDaysAgo.getUTCMonth() + 1).padStart(2, '0');
      const dd = String(thirtyDaysAgo.getUTCDate()).padStart(2, '0');
      const expectedAfter = `after:${yyyy}/${mm}/${dd}`;

      await scannerService.scan(request);

      expect(mockList).toHaveBeenCalledWith(expect.objectContaining({
        q: expect.stringContaining(expectedAfter),
      }));
    });

    test('does not download, report or cache a message from an unauthorized sender', async () => {
      const cache = { getMany: jest.fn().mockResolvedValue(new Map()), saveMany: jest.fn() };
      setupGmailAttachmentMock('dte.xml', 'text/xml', Buffer.from('<DTE/>'));

      // Gmail returned it, but supplier@example.com is not on this request's list.
      const result = await new ScannerService(cache).scan({
        ...defaultScanRequest,
        supplierEmails: ['otra@empresa.com'],
        accountEmail: 'compras@empresa.com',
      });

      expect(result).toMatchObject({ facturas: [], fallidas: [] });
      expect(mockAttachmentsGet).not.toHaveBeenCalled();
      expect(cache.saveMany).not.toHaveBeenCalled();
    });

    test('compares the authorized senders ignoring case', async () => {
      setupGmailAttachmentMock('factura.pdf', 'application/pdf', Buffer.from('%PDF-1.4'));
      mockExtractPdfText.mockResolvedValueOnce(PDF_INVOICE_TEXT);

      const { facturas } = await scannerService.scan({ ...defaultScanRequest, supplierEmails: ['Supplier@Example.com'] });

      expect(facturas).toHaveLength(1);
    });

    test.each([
      ['Supplier <Supplier@Example.com>', ['supplier@example.com']],
      ['"supplier@example.com" <evil@x.com>', ['evil@x.com']],
      ['"<supplier@example.com>" <evil@x.com>', ['evil@x.com']],
      ['<supplier@example.com> <evil@x.com>', ['evil@x.com']],
      ['Otro (ventas, supplier@example.com, x) <evil@x.com>', ['evil@x.com']],
      ['"Perez, Ana" <a@x.com>, b@x.com', ['a@x.com', 'b@x.com']],
      ['', []],
    ])('headerAddresses(%s)', (value, expected) => {
      expect(headerAddresses(value)).toEqual(expected);
    });

    test('should return empty list if supplierEmails is empty', async () => {
      const request: ScanRequest = {
        ...defaultScanRequest,
        supplierEmails: [],
      };

      const result = await scannerService.scan(request);
      expect(result).toMatchObject({ facturas: [], fallidas: [], truncated: false, cached: 0 });
      expect(mockList).not.toHaveBeenCalled();
    });
  });

  describe('Gmail Pagination and Error Collection', () => {
    test('should paginate through message list pages using nextPageToken', async () => {
      // Mock two pages of message list
      mockList
        .mockResolvedValueOnce({
          data: {
            messages: [{ id: 'msg-page1' }],
            nextPageToken: 'token-page-2',
          },
        })
        .mockResolvedValueOnce({
          data: {
            messages: [{ id: 'msg-page2' }],
          },
        });

      // Mock message details for both messages
      mockGet.mockImplementation((params) => {
        const id = params.id;
        return Promise.resolve({
          data: {
            id,
            payload: {
              headers: [
                { name: 'Subject', value: `Invoice ${id}` },
                { name: 'Date', value: 'Fri, 26 Jun 2026 12:00:00 GMT' },
                { name: 'From', value: 'Supplier <supplier@example.com>' },
              ],
              parts: [
                {
                  filename: `${id}.xml`,
                  mimeType: 'text/xml',
                  body: { attachmentId: `att-${id}` },
                },
              ],
            },
          },
        });
      });

      // Mock DTE xml content
      const xmlChile = `
        <DTE version="1.0">
          <Documento ID="F123">
            <Encabezado>
              <Emisor>
                <RUTEmisor>76123456-7</RUTEmisor>
                <RznSoc>Distribuidora SpA</RznSoc>
              </Emisor>
              <Totales>
                <MntTotal>1000</MntTotal>
              </Totales>
            </Encabezado>
          </Documento>
        </DTE>
      `;

      mockAttachmentsGet.mockResolvedValue({
        data: {
          data: Buffer.from(xmlChile).toString('base64'),
        },
      });

      const { facturas, fallidas, truncated } = await scannerService.scan(defaultScanRequest);

      expect(mockList).toHaveBeenCalledTimes(3); // 2 pages + the skipped-mail search
      expect(mockList).toHaveBeenNthCalledWith(1, expect.objectContaining({ pageToken: undefined }));
      expect(mockList).toHaveBeenNthCalledWith(2, expect.objectContaining({ pageToken: 'token-page-2' }));
      expect(mockList).toHaveBeenNthCalledWith(3, expect.objectContaining({ q: expect.stringContaining('-filename:pdf') }));

      expect(facturas).toHaveLength(2);
      expect(facturas[0].messageId).toBe('msg-page1');
      expect(facturas[1].messageId).toBe('msg-page2');
      expect(fallidas).toHaveLength(0);
      expect(truncated).toBe(false);
    });

    test('should set truncated to true and stop paginating when messages exceed safety cap', async () => {
      const dummyMessages = Array.from({ length: 500 }, (_, i) => ({ id: `msg-${i}` }));
      mockList.mockResolvedValueOnce({
        data: {
          messages: dummyMessages,
          nextPageToken: 'token-page-2',
        },
      });

      mockGet.mockResolvedValue({
        data: {
          id: 'dummy',
          payload: {},
        },
      });

      const { facturas, fallidas, truncated } = await scannerService.scan(defaultScanRequest);

      expect(mockList).toHaveBeenCalledTimes(2); // the capped search + the skipped-mail one
      expect(mockList).toHaveBeenNthCalledWith(2, expect.objectContaining({ q: expect.stringContaining('-filename:pdf') }));
      expect(truncated).toBe(true);
    });

    test('should accumulate detailed failures when processing errors occur', async () => {
      // Mock list with three messages
      mockList.mockResolvedValue({
        data: {
          messages: [
            { id: 'msg-fail-detail' },
            { id: 'msg-fail-xml' },
            { id: 'msg-fail-pdf' },
          ],
        },
      });

      // Mock message details: msg-fail-detail fails to get details, others succeed but have bad data
      mockGet.mockImplementation((params) => {
        const id = params.id;
        if (id === 'msg-fail-detail') {
          return Promise.reject(new Error('Network error getting message details'));
        }
        
        const filename = id === 'msg-fail-xml' ? 'bad.xml' : 'bad.pdf';
        const mimeType = id === 'msg-fail-xml' ? 'text/xml' : 'application/pdf';
        
        return Promise.resolve({
          data: {
            id,
            payload: {
              headers: [
                { name: 'Subject', value: `Invoice ${id}` },
                { name: 'Date', value: 'Fri, 26 Jun 2026 12:00:00 GMT' },
                { name: 'From', value: 'Supplier <supplier@example.com>' },
              ],
              parts: [
                {
                  filename,
                  mimeType,
                  body: { attachmentId: `att-${id}` },
                },
              ],
            },
          },
        });
      });

      // Mock xml fetch to return bad XML; the PDF download returns bytes pdf.js cannot read
      mockAttachmentsGet.mockImplementation((params) => {
        if (params.messageId === 'msg-fail-xml') {
          return Promise.resolve({
            data: {
              data: Buffer.from('<invalid-xml>...').toString('base64'),
            },
          });
        }
        // msg-fail-pdf
        return Promise.resolve({
          data: {
            data: Buffer.from('%PDF-1.4 dummy').toString('base64'),
          },
        });
      });

      mockExtractPdfText.mockRejectedValueOnce(new Error('Invalid PDF structure'));

      const { facturas, fallidas } = await scannerService.scan(defaultScanRequest);

      expect(facturas).toHaveLength(0);
      expect(fallidas).toHaveLength(3);

      // Verify fail getting details
      expect(fallidas).toContainEqual(expect.objectContaining({
        messageId: 'msg-fail-detail',
        error: expect.stringContaining('Failed to retrieve details: Network error'),
      }));

      // Verify XML parsing failure
      expect(fallidas).toContainEqual(expect.objectContaining({
        messageId: 'msg-fail-xml',
        filename: 'bad.xml',
        error: expect.stringContaining('XML data is missing RUC, name or total'),
      }));

      // Verify an unreadable PDF is reported
      expect(fallidas).toContainEqual(expect.objectContaining({
        messageId: 'msg-fail-pdf',
        filename: 'bad.pdf',
        error: 'Failed to read PDF: Invalid PDF structure',
      }));
    });
  });

  describe('downloadInvoicePDF', () => {
    test('should download a direct PDF attachment correctly', async () => {
      mockGet.mockResolvedValue({
        data: {
          id: 'msg-123',
          payload: {
            filename: 'factura_123.pdf',
            mimeType: 'application/pdf',
            body: { attachmentId: 'att-555' },
          },
        },
      });

      mockAttachmentsGet.mockResolvedValue({
        data: {
          data: Buffer.from('pdf-binary-data').toString('base64'),
        },
      });

      const result = await scannerService.downloadInvoicePDF({
        gmailMessageId: 'msg-123',
        gmailAttachmentId: 'att-555',
        authClient: {} as any,
      });

      expect(result.filename).toBe('factura_123.pdf');
      expect(result.mimeType).toBe('application/pdf');
      expect(result.buffer.toString()).toBe('pdf-binary-data');

      expect(mockGet).toHaveBeenCalledWith({
        userId: 'me',
        id: 'msg-123',
        fields: expect.stringContaining('body/attachmentId'),
      });
      expect(mockAttachmentsGet).toHaveBeenCalledWith({
        userId: 'me',
        messageId: 'msg-123',
        id: 'att-555',
      });
    });

    test('should download and extract PDF from ZIP attachment correctly', async () => {
      // Create a mock zip with a pdf inside
      const zip = new AdmZip();
      zip.addFile('factura_compresa.pdf', Buffer.from('inner-pdf-data'));
      const zipBuffer = zip.toBuffer();

      mockGet.mockResolvedValue({
        data: {
          id: 'msg-123',
          payload: {
            filename: 'invoice.zip',
            mimeType: 'application/zip',
            body: { attachmentId: 'att-zip' },
          },
        },
      });

      mockAttachmentsGet.mockResolvedValue({
        data: {
          data: zipBuffer.toString('base64'),
        },
      });

      const result = await scannerService.downloadInvoicePDF({
        gmailMessageId: 'msg-123',
        gmailAttachmentId: 'att-zip',
        authClient: {} as any,
      });

      expect(result.filename).toBe('factura_compresa.pdf');
      expect(result.mimeType).toBe('application/pdf');
      expect(result.buffer.toString()).toBe('inner-pdf-data');
    });

    describe('Gmail errors while downloading (#29)', () => {
      const gmailError = (status: number) => Object.assign(new Error(`Gmail ${status}`), { response: { status } });
      const pdfPayload = {
        data: { id: 'msg-123', payload: { parts: [{ filename: 'factura.pdf', mimeType: 'application/pdf', body: { attachmentId: 'att-555' } }] } },
      };

      test('retries a transient error and returns the PDF', async () => {
        mockGet.mockResolvedValue(pdfPayload);
        mockAttachmentsGet
          .mockRejectedValueOnce(gmailError(503))
          .mockResolvedValueOnce({ data: { data: Buffer.from('%PDF-ok').toString('base64') } });

        const download = scannerService.downloadInvoicePDF({ gmailMessageId: 'msg-123', gmailAttachmentId: 'att-555', authClient: {} as any });
        await jest.runAllTimersAsync();

        expect((await download).buffer.toString()).toBe('%PDF-ok');
        expect(mockAttachmentsGet).toHaveBeenCalledTimes(2);
      });

      test('does not report a persistent rate limit on the direct fetch as "not found"', async () => {
        mockGet.mockResolvedValue({ data: { id: 'msg-123', payload: { parts: [] } } });
        mockAttachmentsGet.mockRejectedValue(gmailError(429));

        const assertion = expect(
          scannerService.downloadInvoicePDF({ gmailMessageId: 'msg-123', gmailAttachmentId: 'att-gone', authClient: {} as any }),
        ).rejects.toThrow('Gmail 429');
        await jest.runAllTimersAsync();
        await assertion;
      });

      test('still reports an id Gmail rejects as "not found"', async () => {
        mockGet.mockResolvedValue({ data: { id: 'msg-123', payload: { parts: [] } } });
        mockAttachmentsGet.mockRejectedValue(gmailError(400));

        await expect(
          scannerService.downloadInvoicePDF({ gmailMessageId: 'msg-123', gmailAttachmentId: 'att-gone', authClient: {} as any }),
        ).rejects.toThrow('Attachment with ID att-gone not found in message msg-123');
      });
    });

    test('should throw error if attachment not found in message parts', async () => {
      mockGet.mockResolvedValue({
        data: {
          id: 'msg-123',
          payload: {
            filename: 'somefile.txt',
            body: { attachmentId: 'att-different' },
          },
        },
      });

      await expect(
        scannerService.downloadInvoicePDF({
          gmailMessageId: 'msg-123',
          gmailAttachmentId: 'att-missing',
          authClient: {} as any,
        })
      ).rejects.toThrow('Attachment with ID att-missing not found in message msg-123');
    });

    test('should fall back to direct fetch if requested ID is long and not in message parts', async () => {
      const longOldId = 'ANGjdJ_long_old_id_with_more_than_fifty_characters_abcdefghij';
      
      mockGet.mockResolvedValue({
        data: {
          id: 'msg-123',
          payload: {
            parts: [
              {
                filename: 'factura1.pdf',
                mimeType: 'application/pdf',
                body: { attachmentId: 'some-other-id-1' },
              },
              {
                filename: 'factura2.pdf',
                mimeType: 'application/pdf',
                body: { attachmentId: 'some-other-id-2' },
              }
            ]
          },
        },
      });

      mockAttachmentsGet.mockResolvedValue({
        data: {
          data: Buffer.from('%PDF-1.4 mock binary pdf data').toString('base64'),
        },
      });

      const result = await scannerService.downloadInvoicePDF({
        gmailMessageId: 'msg-123',
        gmailAttachmentId: longOldId,
        authClient: {} as any,
      });

      expect(result.mimeType).toBe('application/pdf');
      expect(result.buffer.toString()).toBe('%PDF-1.4 mock binary pdf data');
      expect(mockAttachmentsGet).toHaveBeenCalledWith({
        userId: 'me',
        messageId: 'msg-123',
        id: longOldId,
      });
    });

    test('should fall back to single attachment if exact ID is not found and length >= 50', async () => {
      const longOldId = 'ANGjdJ_long_old_id_with_more_than_fifty_characters_abcdefghij';
      const longNewId = 'ANGjdJ_long_new_id_with_more_than_fifty_characters_klmnopqrst';
      
      mockGet.mockResolvedValue({
        data: {
          id: 'msg-123',
          payload: {
            filename: 'single_invoice.pdf',
            mimeType: 'application/pdf',
            body: { attachmentId: longNewId },
          },
        },
      });

      mockAttachmentsGet.mockResolvedValue({
        data: {
          data: Buffer.from('pdf-data-single').toString('base64'),
        },
      });

      const result = await scannerService.downloadInvoicePDF({
        gmailMessageId: 'msg-123',
        gmailAttachmentId: longOldId,
        authClient: {} as any,
      });

      expect(result.filename).toBe('single_invoice.pdf');
      expect(result.mimeType).toBe('application/pdf');
      expect(result.buffer.toString()).toBe('pdf-data-single');
      expect(mockAttachmentsGet).toHaveBeenCalledWith({
        userId: 'me',
        messageId: 'msg-123',
        id: longNewId, // Uses the new ID from single attachment fallback
      });
    });

    test('should swap XML attachment to PDF attachment if both exist and downloadPDF is called', async () => {
      const xmlId = 'ANGjdJ_xml_id_with_more_than_fifty_characters_abcdefghij';
      const pdfId = 'ANGjdJ_pdf_id_with_more_than_fifty_characters_klmnopqrst';
      
      mockGet.mockResolvedValue({
        data: {
          id: 'msg-123',
          payload: {
            parts: [
              {
                filename: 'invoice.xml',
                mimeType: 'application/xml',
                body: { attachmentId: xmlId },
              },
              {
                filename: 'invoice.pdf',
                mimeType: 'application/pdf',
                body: { attachmentId: pdfId },
              }
            ]
          },
        },
      });

      mockAttachmentsGet.mockResolvedValue({
        data: {
          data: Buffer.from('pdf-data-swapped').toString('base64'),
        },
      });

      const result = await scannerService.downloadInvoicePDF({
        gmailMessageId: 'msg-123',
        gmailAttachmentId: xmlId, // Calling with XML's ID
        authClient: {} as any,
      });

      expect(result.filename).toBe('invoice.pdf');
      expect(result.mimeType).toBe('application/pdf');
      expect(result.buffer.toString()).toBe('pdf-data-swapped');
      expect(mockAttachmentsGet).toHaveBeenCalledWith({
        userId: 'me',
        messageId: 'msg-123',
        id: pdfId, // Successfully swapped to PDF attachment ID
      });
    });

    test('should swap XML attachment to PDF attachment if direct fetch returns XML and PDF exists', async () => {
      const longOldXmlId = 'ANGjdJ_long_old_xml_id_with_more_than_fifty_characters_abcdefg';
      const pdfId = 'ANGjdJ_pdf_id_with_more_than_fifty_characters_klmnopqrst';
      
      mockGet.mockResolvedValue({
        data: {
          id: 'msg-123',
          payload: {
            parts: [
              {
                filename: 'invoice1.pdf',
                mimeType: 'application/pdf',
                body: { attachmentId: pdfId },
              },
              {
                filename: 'invoice2.pdf',
                mimeType: 'application/pdf',
                body: { attachmentId: 'ANGjdJ_some_pdf_2' },
              }
            ]
          },
        },
      });

      // Mock first call returning XML, second call returning PDF
      mockAttachmentsGet
        .mockResolvedValueOnce({
          data: {
            data: Buffer.from('<xml>invoice data</xml>').toString('base64'),
          },
        })
        .mockResolvedValueOnce({
          data: {
            data: Buffer.from('pdf-data-swapped-direct').toString('base64'),
          },
        });

      const result = await scannerService.downloadInvoicePDF({
        gmailMessageId: 'msg-123',
        gmailAttachmentId: longOldXmlId, // requested ID not in message parts
        authClient: {} as any,
      });

      expect(result.filename).toBe('invoice1.pdf');
      expect(result.mimeType).toBe('application/pdf');
      expect(result.buffer.toString()).toBe('pdf-data-swapped-direct');
      
      // Verify both attachments.get calls were made
      expect(mockAttachmentsGet).toHaveBeenNthCalledWith(1, {
        userId: 'me',
        messageId: 'msg-123',
        id: longOldXmlId,
      });
      expect(mockAttachmentsGet).toHaveBeenNthCalledWith(2, {
        userId: 'me',
        messageId: 'msg-123',
        id: pdfId,
      });
    });
  });

  describe('scanSent', () => {
    const defaultScanSentRequest: ScanSentRequest = {
      authClient: {} as any,
      clientEmails: ['client@example.com', 'cliente@test.com'],
      sinceDate: '2026-06-01T00:00:00.000Z',
      accountEmail: 'me@myaccount.com',
    };

    describe('Gmail Query construction (sent)', () => {
      test('should construct in:sent query with sinceDate and correct client emails', async () => {
        mockList.mockResolvedValue({ data: { messages: [] } });

        const request: ScanSentRequest = {
          ...defaultScanSentRequest,
          clientEmails: ['a@test.com', 'b@test.com'],
          sinceDate: '2026-06-01T00:00:00.000Z',
        };

        await scannerService.scanSent(request);

        expect(mockList).toHaveBeenCalledWith(expect.objectContaining({
          userId: 'me',
          q: 'in:sent (to:a@test.com OR to:b@test.com) has:attachment {filename:pdf filename:xml filename:zip} after:2026/06/01',
        }));
      });

      test('should default query to 30 days ago when sinceDate is omitted', async () => {
        mockList.mockResolvedValue({ data: { messages: [] } });

        const request: ScanSentRequest = {
          ...defaultScanSentRequest,
          clientEmails: ['a@test.com'],
          sinceDate: undefined,
        };

        const thirtyDaysAgo = new Date();
        thirtyDaysAgo.setUTCDate(thirtyDaysAgo.getUTCDate() - 30);
        const yyyy = thirtyDaysAgo.getUTCFullYear();
        const mm = String(thirtyDaysAgo.getUTCMonth() + 1).padStart(2, '0');
        const dd = String(thirtyDaysAgo.getUTCDate()).padStart(2, '0');
        const expectedAfter = `after:${yyyy}/${mm}/${dd}`;

        await scannerService.scanSent(request);

        expect(mockList).toHaveBeenCalledWith(expect.objectContaining({
          q: expect.stringContaining(expectedAfter),
        }));
      });

      test('should return empty list if clientEmails is empty', async () => {
        const request: ScanSentRequest = {
          ...defaultScanSentRequest,
          clientEmails: [],
        };

        const result = await scannerService.scanSent(request);
        expect(result).toMatchObject({ facturas: [], fallidas: [], truncated: false, cached: 0 });
        expect(mockList).not.toHaveBeenCalled();
      });

      test('does not download attachments of a message sent to an unauthorized recipient', async () => {
        setupGmailAttachmentMock('factura.pdf', 'application/pdf', Buffer.from('%PDF-1.4'));
        mockGet.mockResolvedValue({
          data: {
            id: 'msg-123',
            payload: {
              headers: [{ name: 'To', value: '"client@example.com" <otro@test.com>' }],
              parts: [{ filename: 'factura.pdf', body: { attachmentId: 'att-555' } }],
            },
          },
        });

        const { facturas, fallidas } = await scannerService.scanSent(defaultScanSentRequest);

        expect(facturas).toEqual([]);
        expect(fallidas).toEqual([]);
        expect(mockAttachmentsGet).not.toHaveBeenCalled();
      });
    });

    describe('Gmail Pagination and Error Collection (sent)', () => {
      test('should paginate through message list pages using nextPageToken', async () => {
        mockList
          .mockResolvedValueOnce({
            data: {
              messages: [{ id: 'msg-page1' }],
              nextPageToken: 'token-page-2',
            },
          })
          .mockResolvedValueOnce({
            data: {
              messages: [{ id: 'msg-page2' }],
            },
          });

        mockGet.mockImplementation((params) => {
          const id = params.id;
          return Promise.resolve({
            data: {
              id,
              payload: {
                headers: [
                  { name: 'Subject', value: `Invoice ${id}` },
                  { name: 'Date', value: 'Fri, 26 Jun 2026 12:00:00 GMT' },
                  { name: 'To', value: 'Client <client@example.com>' },
                ],
                parts: [
                  {
                    filename: `${id}.xml`,
                    mimeType: 'text/xml',
                    body: { attachmentId: `att-${id}` },
                  },
                ],
              },
            },
          });
        });

        const xmlChile = `
          <DTE version="1.0">
            <Documento ID="F123">
              <Encabezado>
                <Emisor>
                  <RUTEmisor>76123456-7</RUTEmisor>
                  <RznSoc>Distribuidora SpA</RznSoc>
                </Emisor>
                <Totales>
                  <MntTotal>1000</MntTotal>
                </Totales>
              </Encabezado>
            </Documento>
          </DTE>
        `;

        mockAttachmentsGet.mockResolvedValue({
          data: {
            data: Buffer.from(xmlChile).toString('base64'),
          },
        });

        const { facturas, fallidas, truncated } = await scannerService.scanSent(defaultScanSentRequest);

        expect(mockList).toHaveBeenCalledTimes(2);
        expect(facturas).toHaveLength(2);
        expect(fallidas).toHaveLength(0);
        expect(truncated).toBe(false);
      });

      test('should set truncated to true and stop paginating when messages exceed safety cap', async () => {
        const dummyMessages = Array.from({ length: 500 }, (_, i) => ({ id: `msg-${i}` }));
        mockList.mockResolvedValueOnce({
          data: {
            messages: dummyMessages,
            nextPageToken: 'token-page-2',
          },
        });

        mockGet.mockResolvedValue({
          data: {
            id: 'dummy',
            payload: {},
          },
        });

        const { truncated } = await scannerService.scanSent(defaultScanSentRequest);

        expect(mockList).toHaveBeenCalledTimes(1);
        expect(truncated).toBe(true);
      });
    });

    describe('Recipient extraction', () => {
      test('should populate recipientEmail from To header and senderEmail from accountEmail', async () => {
        mockList.mockResolvedValue({
          data: { messages: [{ id: 'msg-sent-1' }] },
        });

        mockGet.mockResolvedValue({
          data: {
            id: 'msg-sent-1',
            payload: {
              headers: [
                { name: 'Subject', value: 'Factura Emitida' },
                { name: 'Date', value: 'Fri, 26 Jun 2026 12:00:00 GMT' },
                { name: 'To', value: 'Cliente <cliente@test.com>' },
              ],
              parts: [
                {
                  filename: 'dte.xml',
                  mimeType: 'text/xml',
                  body: { attachmentId: 'att-999' },
                },
              ],
            },
          },
        });

        const xmlChile = `
          <DTE>
            <Documento>
              <Encabezado>
                <Emisor>
                  <RUTEmisor>76123456-7</RUTEmisor>
                  <RznSoc>Distribuidora SpA</RznSoc>
                </Emisor>
                <Totales>
                  <MntTotal>1000</MntTotal>
                </Totales>
              </Encabezado>
            </Documento>
          </DTE>
        `;

        mockAttachmentsGet.mockResolvedValue({
          data: {
            data: Buffer.from(xmlChile).toString('base64'),
          },
        });

        const { facturas } = await scannerService.scanSent(defaultScanSentRequest);

        expect(facturas).toHaveLength(1);
        expect(facturas[0].recipientEmail).toBe('cliente@test.com');
        expect(facturas[0].senderEmail).toBe('me@myaccount.com');
      });

      test('should fall back to raw To header value when it has no <email> format', async () => {
        mockList.mockResolvedValue({
          data: { messages: [{ id: 'msg-sent-2' }] },
        });

        mockGet.mockResolvedValue({
          data: {
            id: 'msg-sent-2',
            payload: {
              headers: [
                { name: 'Subject', value: 'Factura Emitida' },
                { name: 'Date', value: 'Fri, 26 Jun 2026 12:00:00 GMT' },
                { name: 'To', value: 'Cliente@Test.com' },
              ],
              parts: [
                {
                  filename: 'dte.xml',
                  mimeType: 'text/xml',
                  body: { attachmentId: 'att-998' },
                },
              ],
            },
          },
        });

        const xmlChile = `
          <DTE>
            <Documento>
              <Encabezado>
                <Emisor>
                  <RUTEmisor>76123456-7</RUTEmisor>
                  <RznSoc>Distribuidora SpA</RznSoc>
                </Emisor>
                <Totales>
                  <MntTotal>1000</MntTotal>
                </Totales>
              </Encabezado>
            </Documento>
          </DTE>
        `;

        mockAttachmentsGet.mockResolvedValue({
          data: {
            data: Buffer.from(xmlChile).toString('base64'),
          },
        });

        const { facturas } = await scannerService.scanSent(defaultScanSentRequest);

        expect(facturas).toHaveLength(1);
        expect(facturas[0].recipientEmail).toBe('cliente@test.com');
      });

      test('should read a sent PDF invoice and set sender and recipient', async () => {
        mockList.mockResolvedValue({ data: { messages: [{ id: 'msg-sent-pdf' }] } });
        mockGet.mockResolvedValue({
          data: {
            id: 'msg-sent-pdf',
            payload: {
              headers: [
                { name: 'Subject', value: 'Factura Emitida' },
                { name: 'Date', value: 'Fri, 26 Jun 2026 12:00:00 GMT' },
                { name: 'To', value: 'Cliente <cliente@test.com>' },
              ],
              parts: [{ filename: 'factura.pdf', mimeType: 'application/pdf', body: { attachmentId: 'att-pdf' } }],
            },
          },
        });
        mockAttachmentsGet.mockResolvedValue({ data: { data: Buffer.from('%PDF-1.4').toString('base64') } });
        mockExtractPdfText.mockResolvedValueOnce(PDF_INVOICE_TEXT);

        const { facturas, fallidas } = await scannerService.scanSent(defaultScanSentRequest);

        expect(fallidas).toEqual([]);
        expect(facturas[0]).toMatchObject({
          origen: 'pdf',
          attachmentId: 'att-pdf',
          senderEmail: 'me@myaccount.com',
          recipientEmail: 'cliente@test.com',
          total: 108.25,
        });
      });
    });
  });

  describe('Processed-message cache', () => {
    const DTE_WITH_FOLIO = `
      <DTE>
        <Documento>
          <Encabezado>
            <IdDoc><TipoDTE>33</TipoDTE><Folio>4521</Folio><FchEmis>2026-06-20</FchEmis></IdDoc>
            <Emisor><RUTEmisor>76123456-7</RUTEmisor><RznSoc>Distribuidora SpA</RznSoc></Emisor>
            <Totales><MntTotal>119000</MntTotal></Totales>
          </Encabezado>
        </Documento>
      </DTE>`;

    function makeCache(cached: Record<string, any> = {}): jest.Mocked<InvoiceCache> {
      return {
        getMany: jest.fn().mockResolvedValue(new Map(Object.entries(cached))),
        saveMany: jest.fn().mockResolvedValue(undefined),
      };
    }

    test('answers cached messages without calling Gmail for them', async () => {
      const cachedInvoice = { messageId: 'msg-123', origen: 'xml', supplierRuc: '1790012345001', total: 10 };
      const cache = makeCache({ 'msg-123': { facturas: [cachedInvoice], fallidas: [], addresses: ['supplier@example.com'] } });
      const service = new ScannerService(cache);
      mockList.mockResolvedValueOnce({ data: { messages: [{ id: 'msg-123' }] } }).mockResolvedValue({ data: {} }); // nothing skipped

      const result = await service.scan({ ...defaultScanRequest, accountEmail: 'compras@empresa.com' });

      expect(cache.getMany).toHaveBeenCalledWith('compras@empresa.com', 'received', ['msg-123']);
      expect(mockGet).not.toHaveBeenCalled();
      expect(mockAttachmentsGet).not.toHaveBeenCalled();
      expect(result.facturas).toEqual([cachedInvoice]);
      expect(result.cached).toBe(1);
      expect(result.resumen).toMatchObject({ mensajes: 1, cached: 1, xml: 1 });
      expect(cache.saveMany).not.toHaveBeenCalled();
    });

    test('does not return a cached invoice whose sender is not authorized in this request', async () => {
      const cache = makeCache({ 'msg-123': { facturas: [{ total: 10 }], fallidas: [], addresses: ['supplier@example.com'] } });
      setupGmailAttachmentMock('dte.xml', 'text/xml', Buffer.from(DTE_WITH_FOLIO));

      const result = await new ScannerService(cache).scan({
        ...defaultScanRequest,
        supplierEmails: ['otra@empresa.com'],
        accountEmail: 'compras@empresa.com',
      });

      expect(result).toMatchObject({ facturas: [], cached: 0 });
      expect(mockAttachmentsGet).not.toHaveBeenCalled();
    });

    test('never asks Gmail for the text of the email', async () => {
      setupGmailAttachmentMock('dte.xml', 'text/xml', Buffer.from(DTE_WITH_FOLIO));
      await scannerService.scan(defaultScanRequest);
      const { fields } = mockGet.mock.calls[0][0];
      expect(fields).toContain('parts(filename,mimeType,body/attachmentId');
      expect(fields).not.toMatch(/parts(?!\()|body(?!\/attachmentId)/);
    });

    test('saves newly processed messages, including deterministic failures', async () => {
      const cache = makeCache();
      const service = new ScannerService(cache);
      setupGmailAttachmentMock('dte.xml', 'text/xml', Buffer.from(DTE_WITH_FOLIO));

      const result = await service.scan({ ...defaultScanRequest, accountEmail: 'compras@empresa.com' });

      expect(result.facturas).toHaveLength(1);
      expect(result.cached).toBe(0);
      expect(cache.saveMany).toHaveBeenCalledWith('compras@empresa.com', 'received', [
        { messageId: 'msg-123', result: { facturas: result.facturas, fallidas: [], addresses: ['supplier@example.com'] } },
      ]);
    });

    test('does not cache a PDF read that timed out (it may have been CPU contention)', async () => {
      const cache = makeCache();
      const service = new ScannerService(cache);
      setupGmailAttachmentMock('slow.pdf', 'application/pdf', Buffer.from('%PDF-1.4'));
      mockExtractPdfText.mockRejectedValueOnce(new PdfTimeoutError());

      const result = await service.scan({ ...defaultScanRequest, accountEmail: 'compras@empresa.com' });

      expect(result.fallidas).toEqual([expect.objectContaining({ filename: 'slow.pdf', error: expect.stringContaining('took over') })]);
      expect(result.resumen.fallidasPorTipo).toEqual({ pdfDemasiadoGrande: 1 });
      expect(cache.saveMany).not.toHaveBeenCalled();
    });

    test('saves a partly failed message as partial, so its invoice can be downloaded', async () => {
      const cache = makeCache();
      const service = new ScannerService(cache);
      setupGmailAttachmentMock('a.pdf', 'application/pdf', Buffer.from('%PDF-1.4'));
      const { data } = await mockGet();
      data.payload.parts.push({ filename: 'b.pdf', mimeType: 'application/pdf', body: { attachmentId: 'att-b' } });
      mockExtractPdfText.mockResolvedValueOnce(PDF_INVOICE_TEXT).mockRejectedValueOnce(new PdfTimeoutError());

      const result = await service.scan({ ...defaultScanRequest, accountEmail: 'compras@empresa.com' });

      expect(result.facturas).toHaveLength(1);
      expect(cache.saveMany).toHaveBeenCalledWith('compras@empresa.com', 'received', [
        expect.objectContaining({ messageId: 'msg-123', partial: true }),
      ]);
    });

    test('still caches a PDF rejected for its size (deterministic)', async () => {
      const cache = makeCache();
      const service = new ScannerService(cache);
      setupGmailAttachmentMock('big.pdf', 'application/pdf', Buffer.from('%PDF-1.4'));
      mockExtractPdfText.mockRejectedValueOnce(new PdfTooLargeError('20.0 MB'));

      await service.scan({ ...defaultScanRequest, accountEmail: 'compras@empresa.com' });

      expect(cache.saveMany).toHaveBeenCalledTimes(1);
    });

    test('does not cache a message whose attachment download failed (transient)', async () => {
      const cache = makeCache();
      const service = new ScannerService(cache);
      setupGmailAttachmentMock('dte.xml', 'text/xml', Buffer.from(DTE_WITH_FOLIO));
      mockAttachmentsGet.mockRejectedValue(new Error('Backend Error'));

      const result = await service.scan({ ...defaultScanRequest, accountEmail: 'compras@empresa.com' });

      expect(result.fallidas).toEqual([{ messageId: 'msg-123', filename: 'dte.xml', error: 'Gmail download failed: Backend Error' }]);
      expect(result.resumen.fallidasPorTipo).toEqual({ gmail: 1 });
      expect(cache.saveMany).not.toHaveBeenCalled();
    });

    test('does not use the cache when the request has no accountEmail', async () => {
      const cache = makeCache();
      const service = new ScannerService(cache);
      setupGmailAttachmentMock('dte.xml', 'text/xml', Buffer.from(DTE_WITH_FOLIO));

      await service.scan(defaultScanRequest);

      expect(cache.getMany).not.toHaveBeenCalled();
      expect(cache.saveMany).not.toHaveBeenCalled();
    });

    test('propagates a revoked authorization instead of reporting it per message', async () => {
      mockList.mockRejectedValue(Object.assign(new Error('invalid_grant'), {
        response: { status: 400, data: { error: 'invalid_grant' } },
      }));

      await expect(scannerService.scan(defaultScanRequest)).rejects.toBeInstanceOf(GmailReauthRequiredError);
    });

    test('still scans when the cache read fails', async () => {
      const cache = makeCache();
      cache.getMany.mockRejectedValue(new Error('db down'));
      const service = new ScannerService(cache);
      setupGmailAttachmentMock('dte.xml', 'text/xml', Buffer.from(DTE_WITH_FOLIO));

      const result = await service.scan({ ...defaultScanRequest, accountEmail: 'compras@empresa.com' });

      expect(result.facturas).toHaveLength(1);
    });

    test('drops the same invoice received in two messages and reports it in resumen', async () => {
      mockList.mockResolvedValue({ data: { messages: [{ id: 'msg-a' }, { id: 'msg-b' }] } });
      mockGet.mockImplementation(({ id }: any) => Promise.resolve({
        data: {
          id,
          payload: {
            headers: [{ name: 'From', value: 'Supplier <supplier@example.com>' }],
            parts: [{ filename: 'dte.xml', mimeType: 'text/xml', body: { attachmentId: `att-${id}` } }],
          },
        },
      }));
      mockAttachmentsGet.mockResolvedValue({ data: { data: Buffer.from(DTE_WITH_FOLIO).toString('base64') } });

      const { facturas, resumen } = await scannerService.scan(defaultScanRequest);

      expect(facturas).toHaveLength(1);
      expect(facturas[0]).toMatchObject({ messageId: 'msg-a', claveAcceso: 'DTE-76123456-7-33-4521', fechaEmision: '2026-06-20' });
      expect(resumen).toMatchObject({ mensajes: 2, xml: 1, pdf: 0, duplicados: 1, fallidas: 0 });
    });
  });

  describe('Data quality helpers', () => {
    test('dedupeInvoices prefers the XML reading over the PDF one', () => {
      const pdf = { origen: 'pdf' as const, supplierRuc: '1790012345001', numeroFactura: '001-001-000000123', total: 10 };
      const xml = { origen: 'xml' as const, supplierRuc: '1790012345001', numeroFactura: '001-001-000000123', total: 10.5 };

      const { unique, duplicados } = dedupeInvoices([pdf, xml]);

      expect(unique).toEqual([xml]);
      expect(duplicados).toBe(1);
    });

    test('dedupeInvoices keeps invoices without an identity', () => {
      const a = { origen: 'pdf' as const, supplierName: 'ACME', total: 5 };
      expect(dedupeInvoices([a, { ...a }]).unique).toHaveLength(2);
    });

    test('dedupeInvoices matches PDFs without a tax id by sender, number and total', () => {
      const a = { origen: 'pdf' as const, senderEmail: 's@x.com', numeroFactura: 'CD-1', total: 5 };
      expect(dedupeInvoices([a, { ...a, senderEmail: 'S@x.com', numeroFactura: 'cd-1' }])).toEqual({ unique: [a], duplicados: 1 });
      const others = [{ ...a, senderEmail: 'other@x.com' }, { ...a, total: 6 }, { ...a, numeroFactura: 'CD-2' }, { ...a, supplierRuc: '12345' }, { ...a, supplierName: 'Other' }];
      expect(dedupeInvoices([a, ...others]).unique).toHaveLength(6);
      const noTotal = { ...a, total: undefined };
      expect(dedupeInvoices([noTotal, { ...noTotal }]).unique).toHaveLength(2);
    });

    test('normalizeDate turns XML dates into YYYY-MM-DD', () => {
      expect(normalizeDate('2026-06-20T10:15:00')).toBe('2026-06-20');
      expect(normalizeDate('20/06/2026')).toBe('2026-06-20');
      expect(normalizeDate('5-6-2026')).toBe('2026-06-05');
      expect(normalizeDate('June 20')).toBe('June 20');
    });

    test('readZipInvoiceFiles refuses a ZIP with too many files', () => {
      const zip = new AdmZip();
      for (let i = 0; i <= MAX_ZIP_ENTRIES; i++) zip.addFile(`f${i}.txt`, Buffer.from('x'));

      expect(() => readZipInvoiceFiles(zip.toBuffer())).toThrow(/over the limit/);
    });

    test('readZipInvoiceFiles splits XML and PDF entries', () => {
      const zip = new AdmZip();
      zip.addFile('a/factura.xml', Buffer.from('<x/>'));
      zip.addFile('a/factura.pdf', Buffer.from('%PDF'));
      zip.addFile('leeme.txt', Buffer.from('hi'));

      const { xmls, pdfs } = readZipInvoiceFiles(zip.toBuffer());

      expect(xmls.map((f) => f.entryName)).toEqual(['a/factura.xml']);
      expect(pdfs.map((f) => f.entryName)).toEqual(['a/factura.pdf']);
    });
  });

  describe('Skipped messages (omitidos)', () => {
    const attachment = (filename: string, disposition = 'attachment', contentId?: string) => ({
      filename,
      headers: [
        { name: 'Content-Disposition', value: `${disposition}; filename="${filename}"` },
        ...(contentId ? [{ name: 'Content-ID', value: contentId }] : []),
      ],
      body: { attachmentId: `att-${filename}` },
    });
    const message = (from: string, ...parts: any[]) => ({
      data: { payload: { headers: [{ name: 'From', value: from }], parts } },
    });

    // The second search is the one that excludes PDF/XML/ZIP.
    function setup(messages: Record<string, ReturnType<typeof message>>, main: string[] = []) {
      mockList.mockImplementation(async ({ q }) => ({
        data: { messages: (q.includes('-filename:pdf') ? Object.keys(messages).filter((id) => !main.includes(id)) : main).map((id) => ({ id })) },
      }));
      mockGet.mockImplementation(async ({ id }) => messages[id]);
    }

    test('lists RAR and photo attachments without opening them, even with no invoice messages', async () => {
      setup({ m1: message('Supplier <supplier@example.com>', attachment('factura.rar'), { parts: [attachment('foto.jpg', 'attachment', '<a@b>')] }) });

      const { omitidos } = await scannerService.scan(defaultScanRequest);

      expect(omitidos).toEqual({
        correos: [{ messageId: 'm1', senderEmail: 'supplier@example.com', archivos: ['factura.rar', 'foto.jpg'] }],
        truncated: false,
      });
      expect(mockList).toHaveBeenLastCalledWith(expect.objectContaining({
        q: '(from:supplier@example.com) has:attachment -filename:pdf -filename:xml -filename:zip after:2026/06/01',
      }));
      expect(mockGet.mock.calls[0][0].fields).not.toContain('data');
      expect(mockAttachmentsGet).not.toHaveBeenCalled();
    });

    test('ignores signature images, unauthorized senders and invoice files', async () => {
      setup({
        firma: message('supplier@example.com', attachment('logo.png', 'inline', '<logo>')),
        similar: message('"supplier@example.com" <otro@evil.com>', attachment('factura.rar')),
        pdf: message('supplier@example.com', attachment('factura.PDF'), attachment('foto.jpg')),
      });

      const { omitidos } = await scannerService.scan(defaultScanRequest);

      expect(omitidos).toEqual({ correos: [], truncated: false });
      expect(mockAttachmentsGet).not.toHaveBeenCalled();
    });

    test('lists a large inline photo with Content-ID but not a small one (50 KB limit)', async () => {
      const inline = (filename: string, size?: number) => ({
        ...attachment(filename, 'inline', `<${filename}>`),
        body: { size },
      });
      setup({
        m1: message('supplier@example.com',
          inline('foto.jpg', 2 * 1024 * 1024),
          inline('borde.jpg', 50 * 1024),
          inline('logo.png', 50 * 1024 - 1),
          inline('sin-tamano.png'),
        ),
      });

      const { omitidos } = await scannerService.scan(defaultScanRequest);

      expect(omitidos!.correos[0].archivos).toEqual(['foto.jpg', 'borde.jpg']);
      const { fields } = mockGet.mock.calls[0][0];
      expect(fields).toContain('filename,headers(name,value),body(size),parts(');
      expect(fields).not.toContain('data');
      expect(fields).not.toContain('attachmentId');
    });

    test('checks at most 100 messages and says there are more', async () => {
      setup(Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`m${i}`, message('supplier@example.com', attachment('a.rar'))])));

      const { omitidos } = await scannerService.scan(defaultScanRequest);

      expect(omitidos!.correos).toHaveLength(100);
      expect(omitidos!.truncated).toBe(true);
      expect(mockGet).toHaveBeenCalledTimes(100);
    });

    test('returns null and keeps the invoices when the second search fails', async () => {
      setupGmailAttachmentMock('f.xml', 'text/xml', Buffer.from('<DTE><Documento><Encabezado><Emisor><RUTEmisor>76123456-7</RUTEmisor></Emisor><Totales><MntTotal>10</MntTotal></Totales></Encabezado></Documento></DTE>'));
      mockList.mockImplementation(async ({ q }) => {
        if (q.includes('-filename:pdf')) throw new Error('boom');
        return { data: { messages: [{ id: 'msg-123' }] } };
      });

      const result = await scannerService.scan(defaultScanRequest);

      expect(result.omitidos).toBeNull();
      expect(result.facturas).toHaveLength(1);
    });

    test('propagates a revoked authorization', async () => {
      mockList.mockImplementation(async ({ q }) => {
        if (q.includes('-filename:pdf')) throw new Error('invalid_grant');
        return { data: {} };
      });

      await expect(scannerService.scan(defaultScanRequest)).rejects.toThrow(GmailReauthRequiredError);
    });

    test('propagates a cancellation', async () => {
      const controller = new AbortController();
      mockList.mockImplementation(async ({ q }) => {
        if (q.includes('-filename:pdf')) controller.abort();
        return { data: {} };
      });

      await expect(scannerService.scan({ ...defaultScanRequest, signal: controller.signal })).rejects.toThrow(/abort/i);
    });

    test('is empty without suppliers and absent from the sent scan', async () => {
      const empty = await scannerService.scan({ ...defaultScanRequest, supplierEmails: [] });
      expect(empty.omitidos).toEqual({ correos: [], truncated: false });
      expect(mockList).not.toHaveBeenCalled();

      mockList.mockResolvedValue({ data: {} });
      const sent = await scannerService.scanSent({ authClient: {} as any, clientEmails: ['c@example.com'], sinceDate: '2026-06-01' });
      expect(sent).not.toHaveProperty('omitidos');
      expect(mockList).toHaveBeenCalledTimes(1);
    });
  });
});
