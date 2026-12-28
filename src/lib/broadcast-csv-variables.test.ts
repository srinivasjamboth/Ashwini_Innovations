import { describe, expect, it } from 'vitest';
import {
  cleanMetaTemplateParam,
  extractTemplateVariableScopes,
  findMissingCsvColumns,
  formatHeaderWithSample,
  normalizeCsvHeaders,
  parseBroadcastCsvFull,
  resolveAllScopesForRecipient,
  resolveScopeValue,
  type VariableMapping,
} from './broadcast-csv-variables';
import { buildSendComponents } from '@/lib/whatsapp/template-send-builder';
import type { Contact, MessageTemplate } from '@/types';

const SAMPLE_TEMPLATE: MessageTemplate = {
  id: 'tpl-1',
  user_id: 'u-1',
  name: 'order_summary',
  language: 'en_US',
  category: 'Utility',
  status: 'APPROVED',
  header_type: 'text',
  header_content: 'Order {{1}} Update',
  body_text: 'Hi {{1}}, your total for {{2}} is {{3}}.',
  footer_text: 'Thanks',
  buttons: [
    { type: 'URL', text: 'Track', url: 'https://example.com/track/{{1}}', example: 'ORD007' },
  ],
  sample_values: {
    header: ['007'],
    body: ['Mumbai', '5,000', 'VIP'],
  },
  created_at: '2026-01-01T00:00:00Z',
};

const EXISTING_CONTACT: Contact = {
  id: 'c-1',
  user_id: 'u-1',
  account_id: 'acc-1',
  phone: '+919876543210',
  name: 'Stored Contact Name',
  email: 'stored@example.com',
  company: 'Stored Co',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
};

describe('parseBroadcastCsvFull (verbatim text mode)', () => {
  it('preserves leading zeros, formatted currency, Unicode, quotes, and BOM', () => {
    const csv =
      '\uFEFF Name , CountryCode , Whatsapp , City , Amount , OrderId \r\n' +
      'Asha,91,9876543210,Mumbai,"5,000",007\r\n' +
      'Ravi,91,9876543211,"पुणे (Pune)","12,345.50",008\r\n' +
      'Meera,91,9876543210,"Delhi, ""NCR""","9,999",009\r\n';

    const result = parseBroadcastCsvFull(csv);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.headers.map((h) => h.label)).toEqual([
      'Name',
      'CountryCode',
      'Whatsapp',
      'City',
      'Amount',
      'OrderId',
    ]);
    expect(result.headers.map((h) => h.key)).toEqual([
      'name',
      'countrycode',
      'whatsapp',
      'city',
      'amount',
      'orderid',
    ]);
    expect(result.headers.find((h) => h.key === 'city')?.sample).toBe('Mumbai');
    expect(result.headers.find((h) => h.key === 'orderid')?.sample).toBe('007');
    expect(result.headers.find((h) => h.key === 'amount')?.sample).toBe('5,000');

    expect(result.totalRows).toBe(3);
    expect(result.validRows).toBe(3);
    expect(result.uniqueNumbers).toBe(2);
    expect(result.repeatedRows).toBe(1);
    expect(result.invalidRows).toBe(0);

    // Every cell stored verbatim as text
    expect(result.rows[0].cells.orderid).toBe('007');
    expect(result.rows[0].cells.amount).toBe('5,000');
    expect(result.rows[1].cells.city).toBe('पुणे (Pune)');
    expect(result.rows[2].cells.city).toBe('Delhi, "NCR"');
    // Repeated number retains its own distinct row & amount
    expect(result.rows[0].phoneNormalized).toBe(result.rows[2].phoneNormalized);
    expect(result.rows[2].cells.amount).toBe('9,999');
    expect(result.rows[2].cells.orderid).toBe('009');
  });

  it('disambiguates duplicate and blank headers with warnings', () => {
    const { headers, warnings } = normalizeCsvHeaders([
      'Name',
      'name ',
      '',
      'City',
      'NAME',
    ]);

    expect(headers.map((h) => h.label)).toEqual([
      'Name',
      'Name (2)',
      'Column 3',
      'City',
      'Name (3)',
    ]);
    expect(headers[1].isDuplicate).toBe(true);
    expect(headers[2].isBlank).toBe(true);
    expect(headers[4].isDuplicate).toBe(true);
    expect(warnings.length).toBe(3);
  });

  it('formats header options with first-row example value', () => {
    const header = {
      index: 3,
      key: 'city',
      label: 'City',
      raw: 'City',
      sample: 'Mumbai',
      isDuplicate: false,
      isBlank: false,
    };
    expect(formatHeaderWithSample(header)).toBe('City (e.g. Mumbai)');
  });
});

describe('cleanMetaTemplateParam', () => {
  it('replaces newlines/tabs with a single space, collapses >4 spaces, trims, and clamps length', () => {
    expect(cleanMetaTemplateParam('  Hello\r\nWorld\tTab       End  ')).toBe(
      'Hello World Tab    End',
    );
    expect(cleanMetaTemplateParam('abcdefghij', 5)).toBe('abcde');
  });
});

describe('scopes, validation, and resolution', () => {
  it('extracts header, body, and dynamic URL button scopes', () => {
    const scopes = extractTemplateVariableScopes(SAMPLE_TEMPLATE);
    expect(scopes.map((s) => s.key)).toEqual([
      'header',
      '1',
      '2',
      '3',
      'button.0',
    ]);
  });

  it('flags missing CSV columns when file is replaced or removed', () => {
    const variables: Record<string, VariableMapping> = {
      '1': { type: 'csv_column', value: 'city' },
      '2': { type: 'csv_column', value: 'amount' },
      '3': { type: 'static', value: 'VIP' },
    };
    const headersWithoutCity = [
      { index: 0, key: 'amount', label: 'Amount', raw: 'Amount', sample: '5,000', isDuplicate: false, isBlank: false },
    ];
    expect(findMissingCsvColumns(variables, headersWithoutCity, ['1', '2', '3'])).toEqual([
      { scopeKey: '1', columnKey: 'city' },
    ]);
    expect(findMissingCsvColumns(variables, [], ['1', '2', '3'])).toEqual([
      { scopeKey: '1', columnKey: 'city' },
      { scopeKey: '2', columnKey: 'amount' },
    ]);
  });

  it('resolves CSV values over existing contact fields and builds accurate Meta outbound payloads', () => {
    const scopes = extractTemplateVariableScopes(SAMPLE_TEMPLATE);
    const variables: Record<string, VariableMapping> = {
      header: { type: 'csv_column', value: 'orderid' },
      '1': { type: 'csv_column', value: 'City' }, // case-insensitive match
      '2': { type: 'csv_column', value: 'amount' },
      '3': { type: 'static', value: 'Promo' },
      'button.0': { type: 'csv_column', value: 'orderid' },
    };

    const r1 = resolveAllScopesForRecipient({
      scopes,
      variables,
      source: 'csv',
      contact: EXISTING_CONTACT,
      csvCells: { orderid: '007', city: 'Mumbai', amount: '5,000' },
    });
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;

    const r2 = resolveAllScopesForRecipient({
      scopes,
      variables,
      source: 'csv',
      contact: EXISTING_CONTACT,
      csvCells: { orderid: '009', city: 'Hyderabad', amount: '9,999' },
    });
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;

    const payload1 = buildSendComponents(SAMPLE_TEMPLATE, {
      headerText: r1.headerText ?? undefined,
      body: r1.bodyParams,
      buttonParams: r1.buttonParams ?? undefined,
    });
    const payload2 = buildSendComponents(SAMPLE_TEMPLATE, {
      headerText: r2.headerText ?? undefined,
      body: r2.bodyParams,
      buttonParams: r2.buttonParams ?? undefined,
    });

    expect(payload1).toEqual([
      { type: 'header', parameters: [{ type: 'text', text: '007' }] },
      {
        type: 'body',
        parameters: [
          { type: 'text', text: 'Mumbai' },
          { type: 'text', text: '5,000' },
          { type: 'text', text: 'Promo' },
        ],
      },
      {
        type: 'button',
        sub_type: 'url',
        index: '0',
        parameters: [{ type: 'text', text: '007' }],
      },
    ]);

    expect(payload2).toEqual([
      { type: 'header', parameters: [{ type: 'text', text: '009' }] },
      {
        type: 'body',
        parameters: [
          { type: 'text', text: 'Hyderabad' },
          { type: 'text', text: '9,999' },
          { type: 'text', text: 'Promo' },
        ],
      },
      {
        type: 'button',
        sub_type: 'url',
        index: '0',
        parameters: [{ type: 'text', text: '009' }],
      },
    ]);
  });

  it('uses fallback on blank CSV cells or non-CSV recipients, and skips with exact reason when no fallback', () => {
    const scope = extractTemplateVariableScopes(SAMPLE_TEMPLATE).find((s) => s.key === '1')!;

    // Blank CSV cell with fallback
    expect(
      resolveScopeValue({
        mapping: { type: 'csv_column', value: 'city', fallback: 'valued customer' },
        scope,
        source: 'csv',
        csvCells: { city: '   ' },
      }),
    ).toEqual({ ok: true, value: 'valued customer', usedFallback: true });

    // Blank CSV cell without fallback -> skip
    expect(
      resolveScopeValue({
        mapping: { type: 'csv_column', value: 'city' },
        scope,
        source: 'csv',
        csvCells: { city: '' },
      }),
    ).toEqual({ ok: false, reason: 'empty value for {{1}}', variable: '{{1}}' });

    // Non-CSV (mixed group) recipient without fallback -> exact required reason
    expect(
      resolveScopeValue({
        mapping: { type: 'csv_column', value: 'city' },
        scope,
        source: 'contact',
        contact: EXISTING_CONTACT,
      }),
    ).toEqual({ ok: false, reason: 'no CSV value for {{1}}', variable: '{{1}}' });

    // Non-CSV recipient WITH fallback -> succeeds using fallback
    expect(
      resolveScopeValue({
        mapping: { type: 'csv_column', value: 'city', fallback: 'India' },
        scope,
        source: 'contact',
        contact: EXISTING_CONTACT,
      }),
    ).toEqual({ ok: true, value: 'India', usedFallback: true });
  });
});
