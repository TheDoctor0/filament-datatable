import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    addressWithState, MAX_ADDRESS_LENGTH, parseGridState, readableQuery, serializeGridState,
} from '../../resources/js/datagrid.js';

const COLUMNS = {
    nazwa: { k: 'nazwa', filter: 'text' },
    podklad: { k: 'podklad', filter: 'select' },
    kraj: { k: 'kraj', filter: 'select' },
    saldo: { k: 'saldo', filter: 'num' },
    data: { k: 'data', filter: 'datetime' },
    kod: { k: 'kod' },
};
const written = (state, defaultSort) => readableQuery(serializeGridState(new URLSearchParams(), state, defaultSort));

test('round trip keeps search, sort and filters', () => {
    const state = {
        searchQuery: 'jmd',
        sort: { key: 'nazwa', dir: 'asc' },
        columnFilters: { podklad: ['EURO'], saldo: { min: '10', max: null }, nazwa: 'dc' },
    };
    const params = serializeGridState(new URLSearchParams('page=2'), state, { key: 'saldo', dir: 'desc' });
    assert.equal(params.get('page'), '2');
    const parsed = parseGridState(params.toString(), COLUMNS);
    assert.equal(parsed.searchQuery, 'jmd');
    assert.deepEqual(parsed.sort, { key: 'nazwa', dir: 'asc' });
    assert.deepEqual(parsed.columnFilters, { podklad: ['EURO'], saldo: { min: '10' }, nazwa: 'dc' });
});

test('search, sort and filters are named as in the address of a Filament table', () => {
    const query = written({ searchQuery: 'jmd', sort: { key: 'saldo', dir: 'desc' }, columnFilters: { kraj: ['PL', '__empty'] } });
    assert.equal(query, 'search=jmd&sort=saldo:desc&filters[kraj][values][0]=PL&filters[kraj][values][1]=__empty');
});

test('every kind of filter comes back from the address as it was', () => {
    const filters = {
        nazwa: 'dc & [1]',
        podklad: { not: ['EURO', '10/20/2026'] },
        kraj: ['PL', 'DE'],
        saldo: { min: '1', max: '5', in: ['3', '4'] },
        data: { od: '2026-01-26T14:30', do: '2026-01-31' },
    };
    const query = written({ columnFilters: filters });
    assert.equal(query, [
        'filters[nazwa][value]=dc+%26+[1]',
        'filters[podklad][not][0]=EURO', 'filters[podklad][not][1]=10/20/2026',
        'filters[kraj][values][0]=PL', 'filters[kraj][values][1]=DE',
        'filters[saldo][min]=1', 'filters[saldo][max]=5', 'filters[saldo][values][0]=3', 'filters[saldo][values][1]=4',
        'filters[data][od]=2026-01-26T14:30', 'filters[data][do]=2026-01-31',
    ].join('&'));
    assert.deepEqual(parseGridState(query, COLUMNS), { columnFilters: filters });
});

test('escaped brackets, as in links built by PHP, are read too', () => {
    const parsed = parseGridState('filters%5Bkraj%5D%5Bvalues%5D%5B0%5D=PL&filters%5Bsaldo%5D%5Bmin%5D=2001', COLUMNS);
    assert.deepEqual(parsed.columnFilters, { kraj: ['PL'], saldo: { min: '2001' } });
});

test('links and remembered states of older versions still open and are written in the new structure', () => {
    const f = JSON.stringify({ kraj: ['__EMPTY__', 'PL'], podklad: { not: ['__EMPTY__'] }, saldo: { min: '10', in: ['12'] }, nazwa: 'dc' });
    const old = new URLSearchParams({ q: 'jmd', sort: 'saldo:asc', f }).toString();
    const parsed = parseGridState(old, COLUMNS);
    assert.deepEqual(parsed, {
        searchQuery: 'jmd',
        sort: { key: 'saldo', dir: 'asc' },
        columnFilters: { kraj: ['__empty', 'PL'], podklad: { not: ['__empty'] }, saldo: { min: '10', in: ['12'] }, nazwa: 'dc' },
    });
    const params = serializeGridState(new URLSearchParams(old), parsed);
    assert.deepEqual([params.has('q'), params.has('f')], [false, false]);
    assert.deepEqual(parseGridState(params, COLUMNS), parsed);
    assert.deepEqual(parseGridState(new URLSearchParams({ f }), COLUMNS, '', 'none').columnFilters.kraj, ['none', 'PL']);
});

test('default sort and empty values leave no params', () => {
    const params = serializeGridState(new URLSearchParams('search=old&sort=x:asc&filters[kraj][values][0]=PL&q=old&f=%7B%7D'), {
        searchQuery: '', sort: { key: 'saldo', dir: 'desc' }, columnFilters: { podklad: [], saldo: { min: '', max: null } },
    }, { key: 'saldo', dir: 'desc' });
    assert.equal(params.toString(), '');
});

test('prefix isolates params', () => {
    const state = { searchQuery: 'a', sort: {}, columnFilters: { kraj: ['PL'] } };
    const params = serializeGridState(new URLSearchParams('search=b&filters[kraj][values][0]=DE'), state, null, 'k_');
    assert.equal(readableQuery(params), 'search=b&filters[kraj][values][0]=DE&k_search=a&k_filters[kraj][values][0]=PL');
    assert.deepEqual(parseGridState(params, COLUMNS, 'k_'), { searchQuery: 'a', columnFilters: { kraj: ['PL'] } });
});

test('unknown columns, missing filters and bad shapes are dropped', () => {
    const query = 'filters[nope][values][0]=x&filters[kod][value]=x&filters[podklad][values]=EURO&filters[kraj]=PL'
        + '&filters[saldo][min]=abc&filters[saldo][max]=5&filters[data][values][0]=2026&filters[nazwa][value][0]=a'
        + '&filters[__proto__][values][0]=x&filters=x&sort=nope:asc';
    const parsed = parseGridState(query, COLUMNS);
    assert.deepEqual(parsed.columnFilters, { saldo: { max: '5' } });
    assert.equal(parsed.sort, undefined);
    const f = JSON.stringify({ nope: ['x'], kod: 'x', podklad: 'EURO', saldo: { min: 'abc', max: '5' }, data: ['2026'], nazwa: { a: 1 } });
    assert.deepEqual(parseGridState(new URLSearchParams({ f }), COLUMNS).columnFilters, { saldo: { max: '5' } });
});

test('malformed JSON and bad sort direction are ignored', () => {
    assert.deepEqual(parseGridState('f=%7Bbroken&sort=saldo:sideways', COLUMNS), {});
});

test('absent params return nothing so other sources keep precedence', () => {
    assert.deepEqual(parseGridState('', COLUMNS), {});
});

test('the address keeps the other params and the hash', () => {
    const state = { searchQuery: 'jmd', columnFilters: { kraj: ['PL'] } };
    assert.equal(
        addressWithState('https://grid.test/saldo?q=old&rodzaj=dostawca&paleta=1,2#top', state),
        'https://grid.test/saldo?rodzaj=dostawca&paleta=1,2&search=jmd&filters[kraj][values][0]=PL#top',
    );
    assert.equal(addressWithState('https://grid.test/saldo?search=old', {}), 'https://grid.test/saldo');
});

test('a state too long for a web server stays out of the address', () => {
    const codes = (count) => Array.from({ length: count }, (_, index) => String(28600000 + index).padStart(10, '0'));
    const address = (count) => addressWithState('https://grid.test/lista?rodzaj=dostawca', { searchQuery: 'jmd', columnFilters: { podklad: codes(count) } });
    assert.ok(address(100).includes('filters[podklad][values][99]='));
    assert.ok(address(100).length < MAX_ADDRESS_LENGTH);
    assert.equal(address(1000), 'https://grid.test/lista?rodzaj=dostawca');
});
