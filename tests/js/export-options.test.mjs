import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeFilters } from '../../resources/js/datagrid.js';

test('export filter overrides replace, add and clear column filters', () => {
    const current = { data_dok: { od: '2026-01-01', do: '' }, typ_dok: ['WZ'] };

    assert.deepEqual(mergeFilters(current, { data_dok: { od: '2026-02-01', do: '2026-02-28' } }),
        { data_dok: { od: '2026-02-01', do: '2026-02-28' }, typ_dok: ['WZ'] });
    assert.deepEqual(mergeFilters(current, { data_dok: { od: '', do: '' } }), { typ_dok: ['WZ'] });
    assert.deepEqual(mergeFilters(current, { kraj: ['PL'] }), { ...current, kraj: ['PL'] });
    assert.deepEqual(mergeFilters(current, undefined), current);
    assert.deepEqual(current, { data_dok: { od: '2026-01-01', do: '' }, typ_dok: ['WZ'] }, 'the grid filters are not changed');
});
