import { test } from 'node:test';
import assert from 'node:assert/strict';
import datagrid from '../../resources/js/datagrid.js';

const COLUMNS = [
    { k: 'platnik', t: 'Payer', filter: 'select' },
    { k: 'rodzaj', t: 'Kind', filter: 'select', valueLabels: { odbiorca: 'Recipient' } },
    { k: 'nazwa', t: 'Name', filter: 'text' },
];
const [PAYER, KIND] = COLUMNS;
const OPTIONS = {
    platnik: [{ value: '0028572270', label: 'PGD POLSKA' }, { value: '0028625265', label: 'ŻABKA POLSKA' }, { value: '__empty', label: '(none)' }],
    rodzaj: ['odbiorca', '__empty'],
};
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A grid with these filters; `requests` collects the columns whose option list it asked the backend for. */
function openGrid(columnFilters, config = {}) {
    const requests = [];
    globalThis.window = { innerWidth: 1200, innerHeight: 800 };
    globalThis.fetch = (url) => {
        const column = new URL(url, 'http://grid.test').searchParams.get('col');
        requests.push(column);
        return Promise.resolve({ json: () => Promise.resolve({ values: OPTIONS[column] }) });
    };
    const grid = datagrid({ server: true, optionsUrl: '/options', filterChips: true, columns: COLUMNS, i18n: { without: 'without', empty: '(empty)' }, ...config });
    grid.applyView = () => {};
    grid.columnFilters = columnFilters;
    return { grid, requests };
}
const chips = (grid) => Object.fromEntries(grid.filterChips().map((chip) => [chip.key, chip.text]));

test('the empty value has a name in a chip even before the option list is there', () => {
    const { grid } = openGrid({ platnik: ['__empty'], rodzaj: { not: ['__empty'] } });
    assert.deepEqual(chips(grid), { platnik: '(empty)', rodzaj: 'without (empty)' });
});

test('the chips of restored filters name the values as the option list does', async () => {
    const { grid, requests } = openGrid({ platnik: ['0028625265', '__empty', '0028572270'], rodzaj: ['odbiorca'], nazwa: 'dc' });
    grid.loadChipLabels();
    await settled();
    assert.deepEqual(requests, ['platnik'], 'only the list that is needed');
    assert.deepEqual(chips(grid), { platnik: 'ŻABKA POLSKA, (none) +1', rodzaj: 'Recipient', nazwa: '“dc”' });
});

test('a grid without chips or with its rows in the browser asks for no option list', () => {
    for (const config of [{ filterChips: false }, { server: false }]) {
        const { grid, requests } = openGrid({ platnik: ['0028625265'] }, config);
        grid.loadChipLabels();
        assert.deepEqual(requests, []);
    }
});

test('the empty value opens the option list wherever the backend put it', async () => {
    const { grid } = openGrid({});
    grid.openFilterAt(PAYER, { left: 100, bottom: 100 });
    await settled();
    assert.deepEqual(grid.filterOptions(PAYER).map((option) => option.label), ['(none)', 'PGD POLSKA', 'ŻABKA POLSKA']);
    grid.openFilterAt(KIND, { left: 100, bottom: 100 });
    await settled();
    assert.deepEqual(grid.filterOptions(KIND), [{ value: '__empty', label: '(empty)' }, { value: 'odbiorca', label: 'Recipient' }]);
});

test('a backend with its own empty value sets it in the config', async () => {
    const { grid } = openGrid({ rodzaj: ['none'] }, { emptyFilterValue: 'none' });
    assert.deepEqual(chips(grid), { rodzaj: '(empty)' });
});
