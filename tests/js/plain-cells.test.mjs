import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isPlainColumn } from '../../resources/js/datagrid.js';

test('only text columns take the plain-cell fast path', () => {
    assert.ok(isPlainColumn({ k: 'numer' }));
    assert.ok(!isPlainColumn({ k: 'uwagi', edit: true }));
    assert.ok(!isPlainColumn({ k: 'aktywny', edit: 'is_kontrahent', editType: 'select' }));
    assert.ok(!isPlainColumn({ k: 'nazwa', link: 'url' }));
    assert.ok(!isPlainColumn({ k: 'nazwa', tag: 'status' }));
    assert.ok(!isPlainColumn({ k: 'nazwa' }, { column: 'nazwa' }), 'the tree column has its chevron');
});
