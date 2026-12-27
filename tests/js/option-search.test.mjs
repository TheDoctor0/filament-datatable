import { test } from 'node:test';
import assert from 'node:assert/strict';
import datagrid, { OPTION_SEARCH_DELAY } from '../../resources/js/datagrid.js';

const ORDER = { k: 'order', filter: 'select' };
const pause = () => new Promise((resolve) => setTimeout(resolve, OPTION_SEARCH_DELAY + 30));

/** A server-mode grid with the filter of `order` open; `answers` maps the search text to the answer of the backend. */
async function openFilter(answers, filter) {
    const requests = [];
    globalThis.window = { innerWidth: 1200, innerHeight: 800 };
    globalThis.fetch = (url) => {
        const search = new URL(url, 'http://grid.test').searchParams.get('search') ?? '';
        requests.push(search);
        const answer = answers[search];
        return typeof answer === 'function' ? answer() : Promise.resolve({ json: () => Promise.resolve(answer) });
    };
    const grid = datagrid({ server: true, optionsUrl: '/options', columns: [ORDER] });
    grid.applyView = () => {};
    if (filter) grid.columnFilters = { order: filter };
    grid.openFilterAt(ORDER, { left: 100, bottom: 100 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    return { grid, requests };
}
const values = (grid) => grid.filterOptions(ORDER).map((option) => option.value);

test('a complete list is searched in the browser as before', async () => {
    const { grid, requests } = await openFilter({ '': { values: ['A1', 'B2'] } });
    grid.setOptionSearch(ORDER, 'b');
    await pause();
    assert.deepEqual(requests, ['']);
    assert.deepEqual(grid.searchPicks, ['B2']);
    assert.equal(grid.optionsNote(ORDER), null);
});

test('a partial list is searched by the backend, once the typing stops', async () => {
    const { grid, requests } = await openFilter({ '': { values: ['A1'], more: true }, z99: { values: [{ value: 'Z99', label: 'Order Z99' }] } });
    assert.equal(grid.optionsNote(ORDER), 'partial');
    grid.setOptionSearch(ORDER, 'z');
    grid.setOptionSearch(ORDER, 'z99');
    assert.equal(grid.optionsNote(ORDER), 'searching');
    assert.equal(grid.canApplyFilter(ORDER), false);
    await pause();
    assert.deepEqual(requests, ['', 'z99']);
    assert.deepEqual(values(grid), ['Z99']);
    assert.equal(grid.optionsNote(ORDER), null);
});

test('the found values become the filter although they are all of the list on the screen', async () => {
    const { grid } = await openFilter({ '': { values: ['A1'], more: true }, z: { values: ['Z1', 'Z2'], more: true } });
    grid.setOptionSearch(ORDER, 'z');
    await pause();
    assert.equal(grid.optionsNote(ORDER), 'more');
    grid.toggleFilterValue('order', 'Z2');
    grid.applyFilter('order');
    assert.deepEqual(grid.columnFilters.order, ['Z1']);
});

test('a chosen value outside the first ones is listed with its label and stays checked', async () => {
    const { grid } = await openFilter({ '': { values: ['A1'], more: true }, z: { values: [{ value: 'Z1', label: 'Order Z1' }] } });
    grid.setOptionSearch(ORDER, 'z');
    await pause();
    grid.applyFilter('order');
    grid.openFilterAt(ORDER, { left: 100, bottom: 100 });
    assert.deepEqual(grid.filterOptions(ORDER), [{ value: 'Z1', label: 'Order Z1' }, { value: 'A1', label: 'A1' }]);
    assert.ok(grid.optionChecked('order', 'Z1') && !grid.optionChecked('order', 'A1'));
    assert.equal(grid.canApplyFilter(ORDER), true);
});

test('an answer that arrives after the text changed is dropped', async () => {
    let answerSlowly;
    const slow = () => new Promise((resolve) => { answerSlowly = () => resolve({ json: () => Promise.resolve({ values: ['OLD'] }) }); });
    const { grid } = await openFilter({ '': { values: ['A1'], more: true }, a: slow, ab: { values: ['AB'] } });
    grid.setOptionSearch(ORDER, 'a');
    await pause();
    grid.setOptionSearch(ORDER, 'ab');
    await pause();
    answerSlowly();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(values(grid), ['AB']);
});

test('nothing found says so and cannot be applied; a cleared search shows the list again', async () => {
    const { grid } = await openFilter({ '': { values: ['A1'], more: true }, q: { values: [] } });
    grid.setOptionSearch(ORDER, 'q');
    await pause();
    assert.equal(grid.optionsNote(ORDER), 'nothing');
    assert.equal(grid.canApplyFilter(ORDER), false);
    grid.setOptionSearch(ORDER, '');
    assert.deepEqual(values(grid), ['A1']);
    assert.equal(grid.canApplyFilter(ORDER), true);
});
