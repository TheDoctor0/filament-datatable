import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    cleanDefaultFilters, initialGridState, parseGridState, serializeGridState, sharedSearchFor, stateStorageKey,
} from '../../resources/js/datagrid.js';

const COLUMNS = {
    nazwa: { k: 'nazwa', filter: 'text' },
    aktywny: { k: 'aktywny', filter: 'select' },
    saldo: { k: 'saldo', filter: 'num' },
    kod: { k: 'kod' },
};

test('state key is derived from the layout storage key', () => {
    assert.equal(stateStorageKey('rg-cols-kontrahenci'), 'rg-state-kontrahenci');
    assert.equal(stateStorageKey('products-grid'), 'products-grid-state');
    assert.equal(stateStorageKey('rg-cols'), 'rg-cols-state');
    assert.equal(stateStorageKey(undefined), null);
    assert.equal(stateStorageKey(''), null);
});

test('URL state wins over the saved state and the default filters', () => {
    const url = parseGridState('filters[aktywny][values][0]=0', COLUMNS);
    const saved = parseGridState('search=auchan', COLUMNS);
    const result = initialGridState(url, saved, { aktywny: ['1'] });
    assert.equal(result.from, 'url');
    assert.deepEqual(result.state, { columnFilters: { aktywny: ['0'] } });
});

test('any grid param in the URL counts as URL state', () => {
    const result = initialGridState(parseGridState('search=abc', COLUMNS), parseGridState('filters[aktywny][values][0]=0', COLUMNS), { aktywny: ['1'] });
    assert.equal(result.from, 'url');
    assert.deepEqual(result.state, { searchQuery: 'abc' });
});

test('saved state wins over the default filters, even when it is empty', () => {
    const saved = parseGridState('search=jmd&sort=saldo:desc', COLUMNS);
    assert.deepEqual(initialGridState({}, saved, { aktywny: ['1'] }), {
        from: 'saved', state: { searchQuery: 'jmd', sort: { key: 'saldo', dir: 'desc' } },
    });
    // The user removed the default filter: an empty saved state keeps it removed.
    assert.deepEqual(initialGridState({}, parseGridState('', COLUMNS), { aktywny: ['1'] }), { from: 'saved', state: {} });
});

test('default filters apply only without URL and saved state', () => {
    assert.deepEqual(initialGridState({}, null, { aktywny: ['1'] }), { from: 'defaults', state: { columnFilters: { aktywny: ['1'] } } });
    assert.deepEqual(initialGridState({}, null, {}), { from: 'none', state: {} });
});

test('saved state round-trips through the URL serializer', () => {
    const state = { searchQuery: 'a&b', sort: { key: 'nazwa', dir: 'asc' }, columnFilters: { aktywny: ['1'], saldo: { min: '5' } } };
    const stored = serializeGridState(new URLSearchParams(), state, { key: 'saldo', dir: 'desc' }).toString();
    assert.deepEqual(parseGridState(stored, COLUMNS), state);
    // Clearing everything stores an empty string, which still counts as a saved state.
    const cleared = serializeGridState(new URLSearchParams(), { searchQuery: '', sort: { key: 'saldo', dir: 'desc' }, columnFilters: {} },
        { key: 'saldo', dir: 'desc' }).toString();
    assert.equal(cleared, '');
});

test('default filters are validated against the columns', () => {
    assert.deepEqual(cleanDefaultFilters({ aktywny: ['1', 2], kod: ['x'], brak: ['y'], saldo: 'zle', nazwa: 'dc' }, COLUMNS),
        { aktywny: ['1', '2'], nazwa: 'dc' });
    assert.deepEqual(cleanDefaultFilters(undefined, COLUMNS), {});
});

test('shared search: stored text replaces the grid search unless the URL has one', () => {
    assert.equal(sharedSearchFor(undefined, '89220267'), '89220267');
    assert.equal(sharedSearchFor(undefined, ''), '');
    assert.equal(sharedSearchFor(undefined, null), undefined);
    assert.equal(sharedSearchFor('KAUFLAND', '89220267'), undefined);
});
