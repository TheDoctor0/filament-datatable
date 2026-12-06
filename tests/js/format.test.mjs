import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatNumber, formatInteger } from '../../resources/js/datagrid.js';

test('formatNumber matches toLocaleString after rounding to 2 decimals', () => {
    for (const locale of ['pl-PL', 'en-US', 'de-DE']) {
        for (const value of [0, 1, 999, -999, 1000, 16050, 1234.567, 19.8, -0.004, '2497', '12', null, 'abc']) {
            const rounded = Math.round((Number(value) || 0) * 100) / 100 || 0; // -0 shows as "0"
            assert.equal(formatNumber(value, locale), rounded.toLocaleString(locale));
        }
    }
});

test('formatInteger matches toLocaleString of the rounded value', () => {
    assert.equal(formatInteger(1234.6, 'pl-PL'), (1235).toLocaleString('pl-PL'));
    assert.equal(formatInteger('16050', 'en-US'), '16,050');
});

test('small integers skip the formatter only for ASCII-digit locales', () => {
    assert.equal(formatNumber('42', 'pl-PL'), '42');
    assert.equal(formatNumber(42, 'ar-EG'), (42).toLocaleString('ar-EG'));
});

test('datetime filter bound joins a day with an optional time and splits back', async () => {
    const { joinDateTime, splitDateTime, rowPassesColumnFilter } = await import('../../resources/js/datagrid.js');
    assert.equal(joinDateTime('2026-11-19', '08:30'), '2026-11-19T08:30');
    assert.equal(joinDateTime('2026-11-19', ''), '2026-11-19');
    assert.equal(joinDateTime('', '08:30'), null);
    assert.deepEqual(splitDateTime('2026-11-19T08:30'), { day: '2026-11-19', time: '08:30' });
    assert.deepEqual(splitDateTime('2026-11-19'), { day: '2026-11-19', time: '' });
    assert.deepEqual(splitDateTime(null), { day: '', time: '' });

    const column = { k: 'data', filter: 'datetime' };
    const passes = (cell, filter) => rowPassesColumnFilter({ data: cell }, column, filter);
    assert.equal(passes('2026-11-19 17:01:00', { do: '2026-11-19' }), true, 'a day without a time covers the whole day');
    assert.equal(passes('2026-11-19 17:01:00', { do: '2026-11-19T12:00' }), false);
    assert.equal(passes('2026-11-19 12:00:59', { od: '2026-11-19T12:00', do: '2026-11-19T12:00' }), true, 'a bound covers its whole minute');
    assert.equal(passes('2026-11-18 23:59:00', { od: '2026-11-19' }), false);
});
