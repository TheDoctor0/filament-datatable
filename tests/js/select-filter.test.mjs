import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    cleanFilterValue, describeFilterValue, isEmptyFilterValue, rowPassesColumnFilter,
    selectAllState, selectChecked, selectDraft, selectFilterValue, toggleSelectValue,
} from '../../resources/js/datagrid.js';

const VALUES = ['EURO', 'CHEP', 'STD'];
const COLUMN = { k: 'podklad', filter: 'select' };

test('no filter is everything checked; unchecking hides only that value', () => {
    const draft = toggleSelectValue(selectDraft(undefined), 'STD');
    assert.deepEqual(draft, { not: ['STD'] });
    assert.equal(selectAllState(draft, VALUES), 'some');
    assert.deepEqual(selectFilterValue(draft, VALUES), { not: ['STD'] });
    assert.ok(rowPassesColumnFilter({ podklad: 'KONTENER' }, COLUMN, { not: ['STD'] }), 'a value that appears later stays visible');
    assert.ok(!rowPassesColumnFilter({ podklad: 'STD' }, COLUMN, { not: ['STD'] }));
});

test('unchecking „(Zaznacz wszystko)” starts from nothing and picks values', () => {
    const draft = toggleSelectValue({ in: [] }, 'EURO');
    assert.equal(selectAllState({ in: [] }, VALUES), 'none');
    assert.deepEqual(selectFilterValue(draft, VALUES), ['EURO'], 'only these, as a plain array like before');
    assert.equal(selectFilterValue({ in: VALUES }, VALUES), null, 'everything checked = no filter');
    assert.equal(selectFilterValue({ not: [] }, VALUES), null);
});

test('old arrays keep working and {not} survives links and chips', () => {
    assert.deepEqual(selectDraft(['EURO']), { in: ['EURO'] });
    assert.ok(selectChecked(selectDraft(['EURO']), 'EURO') && !selectChecked(selectDraft(['EURO']), 'CHEP'));
    assert.deepEqual(cleanFilterValue('select', { not: ['STD', 3, null] }), { not: ['STD', '3'] });
    assert.equal(cleanFilterValue('select', { not: [] }), null);
    assert.deepEqual(cleanFilterValue('select', ['EURO']), ['EURO']);
    assert.ok(isEmptyFilterValue({ not: [] }));
    assert.equal(describeFilterValue(COLUMN, { not: ['STD'] }, 'pl-PL', { without: 'bez' }), 'bez STD');
    assert.equal(describeFilterValue(COLUMN, ['EURO', 'CHEP']), 'EURO, CHEP');
});
