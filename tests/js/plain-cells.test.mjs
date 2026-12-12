import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isPlainColumn, ServerRowSource } from '../../resources/js/datagrid.js';

test('only text columns take the plain-cell fast path', () => {
    assert.ok(isPlainColumn({ k: 'numer' }));
    assert.ok(!isPlainColumn({ k: 'uwagi', edit: true }));
    assert.ok(!isPlainColumn({ k: 'aktywny', edit: 'is_kontrahent', editType: 'select' }));
    assert.ok(!isPlainColumn({ k: 'nazwa', link: 'url' }));
    assert.ok(!isPlainColumn({ k: 'nazwa', tag: 'status' }));
    assert.ok(!isPlainColumn({ k: 'nazwa' }, { column: 'nazwa' }), 'the tree column has its chevron');
});

test('the next block is requested before the window reaches it', () => {
    const source = new ServerRowSource({ blockSize: 200 });
    source.filteredTotal = 1000;
    source.blocks.set(0, []);
    const requested = [];
    source.ensureBlock = (block) => requested.push(block);
    source.prefetchAround(90, 30); // window 90–119, half a block ahead = row 219 → block 1
    assert.deepEqual(requested, [1]);
    requested.length = 0;
    source.prefetchAround(310, 30); // half a block back = row 210 → block 1, ahead = row 440 → block 2
    assert.deepEqual(requested, [1, 2]);
});
