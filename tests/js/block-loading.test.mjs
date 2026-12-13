import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keepsBlock, MAX_BLOCK_REQUESTS, plannedBlocks, ServerRowSource, TreeRowSource } from '../../resources/js/datagrid.js';

const CONTEXT = { blockSize: 200, total: 80000, latencyMs: 200, loaded: () => false };

test('a jump wants nothing; settling wants the visible blocks, then the neighbour', () => {
    assert.deepEqual(plannedBlocks({ first: 40050, count: 25, speed: 9000, direction: 1, mode: 'jump' }, CONTEXT), []);
    assert.deepEqual(plannedBlocks({ first: 40050, count: 25, speed: 0, direction: 1, mode: 'settled' }, CONTEXT), [200], 'one block where it landed');
    assert.deepEqual(plannedBlocks({ first: 40190, count: 25, speed: 0, direction: 1, mode: 'settled' }, CONTEXT), [200, 201], 'two when the window straddles them');
    const loaded = { ...CONTEXT, loaded: (block) => block === 200 };
    assert.deepEqual(plannedBlocks({ first: 40150, count: 25, speed: 0, direction: 1, mode: 'settled' }, loaded), [200, 201],
        'the neighbour within half a block only after the visible block is loaded');
});

test('a fast scroll wants where the window will be when the response arrives', () => {
    // reading pace far from the block edge: only the visible block
    assert.deepEqual(plannedBlocks({ first: 1000, count: 25, speed: 20, direction: 1, mode: 'moving' }, CONTEXT), [5]);
    // reading pace near the edge: the next block too
    assert.deepEqual(plannedBlocks({ first: 1100, count: 25, speed: 20, direction: 1, mode: 'moving' }, CONTEXT), [5, 6]);
    // 3 000 rows/s × 0.2 s = 600 rows ahead: window at 1 600–1 624 (+100) → block 8; block 5 is passed by then
    assert.deepEqual(plannedBlocks({ first: 1000, count: 25, speed: 3000, direction: 1, mode: 'moving' }, CONTEXT), [8]);
    assert.deepEqual(plannedBlocks({ first: 1000, count: 25, speed: 3000, direction: -1, mode: 'moving' }, CONTEXT), [2, 1], 'upwards');
});

test('requests for blocks still ahead are kept, the ones scrolled past are cancelled', () => {
    const plan = { first: 1000, count: 25, speed: 3000, direction: 1, mode: 'moving' };
    const wanted = plannedBlocks(plan, CONTEXT);
    assert.ok(keepsBlock(6, plan, wanted, CONTEXT), 'between the window and where it is going');
    assert.ok(!keepsBlock(3, plan, wanted, CONTEXT), 'behind the window');
    assert.ok(!keepsBlock(6, { ...plan, direction: -1 }, plannedBlocks({ ...plan, direction: -1 }, CONTEXT), CONTEXT), 'ahead in the old direction');
    const slower = { ...plan, speed: 200, peakSpeed: 3000 };
    assert.ok(keepsBlock(8, slower, plannedBlocks(slower, CONTEXT), CONTEXT), 'a dip in the speed estimate keeps what the peak asked for');
    const settled = { first: 1000, count: 25, speed: 0, direction: 1, mode: 'settled' };
    assert.ok(keepsBlock(6, settled, [5], CONTEXT), 'a pause keeps the next block');
});

function serverSource() {
    const rows = new ServerRowSource({ blockSize: 200 });
    rows.filteredTotal = 80000;
    rows.latencyMs = 50;
    rows.blocks.set(0, []);
    rows.requested = [];
    rows.aborted = [];
    rows.request = (start, length, signal) => {
        const block = start / 200;
        rows.requested.push(block);
        signal.addEventListener('abort', () => rows.aborted.push(block));
        return new Promise(() => {});
    };
    return rows;
}

test('plans cancel requests that cannot help and keep at most two in flight', () => {
    const rows = serverSource();
    rows.planWindow({ first: 1000, count: 25, speed: 3000, direction: 1, mode: 'moving' }); // 50 ms: 150 rows ahead
    assert.ok(rows.inFlight.size <= MAX_BLOCK_REQUESTS);
    assert.deepEqual(rows.requested, [5, 6]);
    rows.planWindow({ first: 60000, count: 25, speed: 0, direction: 1, mode: 'jump' });
    assert.deepEqual(rows.aborted, [5, 6], 'jumped away: both cancelled');
    assert.equal(rows.inFlight.size, 0);
    rows.planWindow({ first: 60050, count: 25, speed: 0, direction: 1, mode: 'settled' });
    assert.deepEqual(rows.requested, [5, 6, 300], 'one request where the user stopped');
});

test('tree plans are mapped to top-level rows', () => {
    const inner = serverSource();
    const plans = [];
    inner.planWindow = (plan) => plans.push(plan);
    const tree = new TreeRowSource(inner, {});
    tree.segments = [{ topIndex: 2, key: 'a', flat: [{}, {}, {}] }]; // top row 2 has 3 open children
    tree.planWindow({ first: 4, count: 4, speed: 0, direction: 1, mode: 'settled' }); // visual 4–7 = child, child, top 3, top 4
    assert.deepEqual([plans[0].first, plans[0].count], [2, 3]);
});

test('later blocks do not ask the server for the totals', async () => {
    const bodies = [];
    globalThis.fetch = async (url, options) => { bodies.push(JSON.parse(options.body)); return { json: async () => ({ rows: [], recordsFiltered: 5 }) }; };
    const rows = new ServerRowSource({ blockSize: 200, dataUrl: '/q' });
    await rows.setView({ searchQuery: '', columnFilters: {}, sort: {} });
    await rows.request(200, 200, null);
    assert.deepEqual(bodies.map((body) => body.count), [true, false]);
});
