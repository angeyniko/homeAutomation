'use strict';

const { parseDate, parseUrl, readServiceConfig } = require('../../services/serviceConfig');

const MSK_NEW_YEAR_EVE = Date.parse('2026-12-31T00:00:00+03:00');

describe('serviceConfig', () => {
  test('дата — полночь по Москве, оба формата', () => {
    expect(parseDate('2026-12-31')).toBe(MSK_NEW_YEAR_EVE);
    expect(parseDate(' 31.12.2026 ')).toBe(MSK_NEW_YEAR_EVE);
  });

  test.each(['', undefined, '2026-02-30', '31.13.2026', '2026/12/31', 'завтра'])('неверная дата: %p', (v) => {
    expect(parseDate(v)).toBeNull();
  });

  test('ссылка — только http(s)', () => {
    expect(parseUrl('https://a78.by')).toBe('https://a78.by/');
    expect(parseUrl('javascript:alert(1)')).toBeNull();
    expect(parseUrl('a78.by')).toBeNull();
  });

  test('по умолчанию и при false — выключено, даты не проверяются', () => {
    const off = { demo: null, maintenance: null, errors: [] };
    expect(readServiceConfig({})).toEqual(off);
    expect(readServiceConfig({ DEMO_MODE: 'false', DEMO_END_DATE: 'x', MAINTENANCE_ENABLED: 'FALSE' })).toEqual(off);
  });

  test('включено', () => {
    expect(readServiceConfig({
      DEMO_MODE: 'TRUE', DEMO_END_DATE: '2026-12-31',
      MAINTENANCE_ENABLED: 'true', MAINTENANCE_DATE: '31.12.2026', MAINTENANCE_URL: 'https://a78.by',
    })).toEqual({
      demo: { endsAt: MSK_NEW_YEAR_EVE },
      maintenance: { dueAt: MSK_NEW_YEAR_EVE, url: 'https://a78.by/' },
      errors: [],
    });
  });

  test('неверная дата выключает функцию, неверная ссылка — только ссылку; причины в errors', () => {
    const bad = readServiceConfig({ DEMO_MODE: 'true', MAINTENANCE_ENABLED: 'true', MAINTENANCE_DATE: 'x' });
    expect(bad).toMatchObject({ demo: null, maintenance: null });
    expect(bad.errors).toHaveLength(2);
    const noUrl = readServiceConfig({ MAINTENANCE_ENABLED: 'true', MAINTENANCE_DATE: '2026-12-31' });
    expect(noUrl.maintenance).toEqual({ dueAt: MSK_NEW_YEAR_EVE, url: null });
    expect(noUrl.errors).toHaveLength(1);
  });
});
