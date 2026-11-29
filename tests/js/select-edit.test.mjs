import { test } from 'node:test';
import assert from 'node:assert/strict';
import datagrid, { editOptionsFor, isCurrentEditOption } from '../../resources/js/datagrid.js';

const ACTIVE = {
    k: 'aktywny', t: 'Aktywny', edit: 'can_edit', editType: 'select', badge: true,
    valueLabels: { 1: 'Tak', 0: 'Nie' }, badgeColors: { 1: 'success', 0: 'gray' },
    editOptions: [{ value: 1, label: 'Tak' }, { value: '0', label: 'Nie' }],
};
const NOTES = { k: 'uwagi', t: 'Uwagi', edit: true };

function makeGrid(saveCell) {
    globalThis.window = { innerWidth: 1200, innerHeight: 800 };
    const grid = datagrid({ columns: [ACTIVE, NOTES] });
    grid.source = { total: () => 0 };
    grid.$refs = {};
    grid.$wire = { saveCell };
    return grid;
}
const cellEvent = { currentTarget: { getBoundingClientRect: () => ({ left: 400, bottom: 300, width: 90 }) } };

test('edit options are normalised to string values', () => {
    assert.deepEqual(editOptionsFor(ACTIVE), [{ value: '1', label: 'Tak' }, { value: '0', label: 'Nie' }]);
    assert.deepEqual(editOptionsFor({ editOptions: [{ value: 'x' }] }), [{ value: 'x', label: 'x' }]);
    assert.deepEqual(editOptionsFor({}), []);
});

test('the current option matches raw values, booleans as 1 / 0', () => {
    const yes = { value: '1', label: 'Tak' };
    assert.ok(isCurrentEditOption(1, yes));
    assert.ok(isCurrentEditOption('1', yes));
    assert.ok(isCurrentEditOption(true, yes));
    assert.ok(!isCurrentEditOption(false, yes));
    assert.ok(!isCurrentEditOption(null, yes));
});

test('select editing applies only to rows with the edit flag; text editing is unchanged', () => {
    const grid = makeGrid();
    assert.ok(grid.selectEditable(ACTIVE, { can_edit: true }));
    assert.ok(!grid.selectEditable(ACTIVE, { can_edit: false }));
    assert.ok(!grid.textEditable(ACTIVE, { can_edit: true }));
    assert.ok(grid.textEditable(NOTES, {}));
    assert.ok(!grid.selectEditable(NOTES, {}));
    assert.match(grid.cellClass(ACTIVE, { can_edit: true }), /rg-edit-sel/);
    assert.doesNotMatch(grid.cellClass(ACTIVE, { can_edit: true }), /rg-edit(\s|$)/);
});

test('choosing an option calls saveCell with the option value and applies the returned changes', async () => {
    const calls = [];
    const grid = makeGrid(async (id, key, value) => {
        calls.push([id, key, value]);
        return { aktywny: 0, aktywny_zmienil: 'Jan · 2026-11-29' };
    });
    const row = { id: 7, aktywny: 1, can_edit: true };
    grid.openEditMenu(row, ACTIVE, cellEvent);
    assert.equal(grid.editMenu.key, 'aktywny');
    assert.match(grid.editMenu.style, /max-height:488px/);
    assert.deepEqual(grid.editMenu.options.map((option) => grid.editOptionIsCurrent(option)), [true, false]);
    assert.deepEqual(grid.editOptionView(grid.editMenu.options[1]), { text: 'Nie', cls: 'rg-badge rg-c-gray', title: '0' });

    await grid.chooseEditOption(grid.editMenu.options[1]);
    assert.deepEqual(calls, [[7, 'aktywny', '0']]);
    assert.equal(grid.editMenu, null);
    assert.equal(row.aktywny, 0);
    assert.equal(row.aktywny_zmienil, 'Jan · 2026-11-29');
    assert.equal(grid.cellView(row, ACTIVE).text, 'Nie');
});

test('choosing the current option saves nothing; the same cell toggles the menu', async () => {
    const calls = [];
    const grid = makeGrid(async (...args) => { calls.push(args); });
    const row = { id: 3, aktywny: '1', can_edit: true };
    grid.openEditMenu(row, ACTIVE, cellEvent);
    await grid.chooseEditOption(grid.editMenu.options[0]);
    assert.deepEqual(calls, []);
    grid.openEditMenu(row, ACTIVE, cellEvent);
    grid.openEditMenu(row, ACTIVE, cellEvent);
    assert.equal(grid.editMenu, null);
});
