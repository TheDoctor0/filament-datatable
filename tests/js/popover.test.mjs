import { test } from 'node:test';
import assert from 'node:assert/strict';
import { POPOVER_GAP, POPOVER_MARGIN, POPOVER_MIN_HEIGHT, popoverMaxHeight } from '../../resources/js/datagrid.js';

test('popover height is the space left to the bottom of the viewport', () => {
    assert.equal(popoverMaxHeight(300, 800), 800 - 300 - POPOVER_GAP - POPOVER_MARGIN);
});

test('a preferred max height caps it when there is more room', () => {
    assert.equal(popoverMaxHeight(100, 1200, 440), 440);
});

test('it never shrinks below the minimum (anchor near the bottom of the viewport)', () => {
    assert.equal(popoverMaxHeight(760, 800, 440), POPOVER_MIN_HEIGHT);
    assert.equal(popoverMaxHeight(900, 800), POPOVER_MIN_HEIGHT);
});

test('fractional anchors round down to whole pixels', () => {
    assert.equal(popoverMaxHeight(300.6, 800), Math.floor(800 - 300.6 - POPOVER_GAP - POPOVER_MARGIN));
});
