/**
 * datagrid.js — reusable virtual-scroll data grid (Alpine component).
 *
 * Design (see the four grid teardowns behind this rewrite):
 *  - Data flows one way:  allRows (frozen) → viewRows (filtered+sorted) → visible window (sliced by scroll).
 *  - The visible window is a FIXED-SIZE pool of row slots keyed by position, so the DOM nodes are
 *    recycled on scroll (Alpine patches text in place) instead of being destroyed and rebuilt.
 *  - Cell display strings and each row's search blob are computed once and cached on the row.
 *  - A pluggable "row source" hides where filtering/sorting/paging happen: ClientRowSource does it
 *    in the browser (default); ServerRowSource offloads it to the backend for very large datasets.
 *
 * The file default-exports the Alpine factory (`datagrid`) and also named-exports the pure helpers
 * and the row sources so they can be unit-tested in Node without a browser.
 */

export const ROW_HEIGHT = 42; // px — fixed height is what makes scroll→index math O(1)
export const OVERSCAN_ROWS = 4; // rows rendered above/below the viewport as a buffer
export const OVERSCAN_COLUMNS = 2; // columns rendered left/right of the viewport as a buffer
export const CHECKBOX_COLUMN_WIDTH = 44;
export const ACTIONS_KEY = '_actions'; // userWidths key of the actions column
export const MIN_GRID_HEIGHT = 280;  // scroller never shrinks below this; the page scrolls instead
export const MIN_COLUMN_WIDTH = 56; // user drag-resize clamp
export const MAX_COLUMN_WIDTH = 900;
export const PIN_MIN_VIEWPORT = 640; // below this pinned columns/actions scroll normally (phones)

/**
 * Which columns fall inside the horizontal viewport (column virtualization).
 * `leadWidth` is any fixed left column (e.g. the selection checkbox) that shifts the data columns.
 * Returns the first/last visible column index (with overscan) plus the total width of the
 * columns skipped on the left and right — the "spacer" widths that keep rendered columns
 * in their true horizontal position, exactly like the vertical spacer rows.
 */
export function computeColumnWindow(columnWidths, scrollLeft, viewportWidth, overscan, leadWidth = 0) {
    const count = columnWidths.length;
    const viewStart = Math.max(0, scrollLeft - leadWidth);
    const viewEnd = scrollLeft - leadWidth + viewportWidth;
    let x = 0;
    let first = count;
    let last = -1;
    for (let i = 0; i < count; i++) {
        const start = x;
        const end = x + columnWidths[i];
        if (end > viewStart && start < viewEnd) {
            if (i < first) first = i;
            last = i;
        }
        x = end;
    }
    if (last < 0) { first = 0; last = count - 1; } // nothing matched (e.g. zero width) → render all
    first = Math.max(0, first - overscan);
    last = Math.min(count - 1, last + overscan);
    let leftSpacer = 0;
    for (let i = 0; i < first; i++) leftSpacer += columnWidths[i];
    let rightSpacer = 0;
    for (let i = last + 1; i < count; i++) rightSpacer += columnWidths[i];
    return { first, last, leftSpacer, rightSpacer };
}

/* ------------------------------------------------------------------ *
 * Pure helpers (no DOM / no framework — unit-testable in isolation)   *
 * ------------------------------------------------------------------ */

const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };

export function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"]/g, (char) => HTML_ESCAPES[char]);
}

export const DEFAULT_LOCALE = 'en-US';

// One Intl.NumberFormat per locale: Number#toLocaleString builds a new formatter on every call,
// which dominates the auto-fit pass over thousands of numeric cells.
const NUMBER_FORMATS = new Map();
function numberFormat(locale) {
    let format = NUMBER_FORMATS.get(locale);
    if (!format) NUMBER_FORMATS.set(locale, (format = new Intl.NumberFormat(locale)));
    return format;
}

// Whether a locale writes plain ASCII digits (not e.g. Arabic-Indic) — then a small integer needs
// no formatter at all: no grouping separator, no decimals.
const ASCII_DIGITS = new Map();
function writesAsciiDigits(locale) {
    let ascii = ASCII_DIGITS.get(locale);
    if (ascii === undefined) ASCII_DIGITS.set(locale, (ascii = numberFormat(locale).format(123) === '123'));
    return ascii;
}

/** Locale number formatting, trimmed to 2 decimals. Integers below 1000 skip the formatter. */
export function formatNumber(value, locale = DEFAULT_LOCALE) {
    const rounded = Math.round((Number(value) || 0) * 100) / 100;
    if (Number.isInteger(rounded) && rounded > -1000 && rounded < 1000 && writesAsciiDigits(locale)) {
        return String(rounded); // also turns -0 into "0"
    }
    return numberFormat(locale).format(rounded);
}

export function formatInteger(value, locale = DEFAULT_LOCALE) {
    return formatNumber(Math.round(Number(value) || 0), locale);
}

/**
 * Keep an object out of Alpine's reactivity (Vue's markRaw flag). The row source holds every
 * loaded row; behind a reactive proxy each property read in sort / filter / measure loops pays
 * a proxy trap. Bindings that depend on the source re-evaluate through explicit counters instead.
 */
export function markNonReactive(value) {
    if (value && typeof value === 'object') Object.defineProperty(value, '__v_skip', { value: true, configurable: true });
    return value;
}

/** The plain object behind an Alpine reactive proxy (for hot loops); the value itself outside Alpine. */
function plain(value) {
    const alpine = globalThis.Alpine;
    return alpine && typeof alpine.raw === 'function' ? alpine.raw(value) : value;
}

/** "2026-01-26T14:51:03" | "2026-01-26 14:51:03" → "2026-01-26 14:51" */
export function formatDateTime(value) {
    return String(value ?? '').slice(0, 16).replace('T', ' ');
}

/**
 * Datetime filter bound from its day and optional time fields: "2026-01-26" + "14:30" → "2026-01-26T14:30",
 * no time → "2026-01-26" (the whole day), no day → null.
 */
export function joinDateTime(day, time) {
    if (!day) return null;
    return time ? `${day}T${time}` : day;
}

/** Datetime filter bound split back into its fields: "2026-01-26T14:30" → { day: "2026-01-26", time: "14:30" }. */
export function splitDateTime(value) {
    const text = normaliseDateTime(value);
    return { day: text.slice(0, 10), time: text.slice(11, 16) };
}

/** "2026-01-26 …" → "2026-01-26" */
export function formatDate(value) {
    return String(value ?? '').slice(0, 10);
}

/** One lowercased blob per row across the searchable fields — computed once, reused per keystroke. */
export function buildSearchBlob(row, searchFields) {
    let blob = '';
    for (const field of searchFields) {
        const value = row[field];
        if (value != null && value !== '') blob += String(value).toLowerCase() + ' ';
    }
    return blob;
}

/** Normalise a datetime string for range comparison ("YYYY-MM-DD HH:MM"). */
function normaliseDateTime(value) {
    return String(value ?? '').slice(0, 16).replace('T', ' ');
}

/** Is a filter value "empty" (narrows nothing)? Handles nested shapes such as `{min, max, in: []}`. */
export function isEmptyFilterValue(value) {
    if (value == null || value === '') return true;
    if (Array.isArray(value)) return value.length === 0;
    if (typeof value === 'object') return Object.values(value).every((inner) => isEmptyFilterValue(inner));
    return false;
}

/**
 * Current column filters with export overrides applied: a non-empty override replaces the column's filter,
 * an empty one (null, '', [], {od:'', do:''}) clears it.
 */
export function mergeFilters(current, overrides) {
    const merged = { ...(current || {}) };
    for (const key in overrides || {}) {
        if (isEmptyFilterValue(overrides[key])) delete merged[key];
        else merged[key] = overrides[key];
    }
    return merged;
}

/* ------------------------------------------------------------------ *
 * Select filters like Excel: everything checked, uncheck to hide      *
 * ------------------------------------------------------------------ */

/**
 * Editable form of a select filter: `{in: [...]}` (only these values) or `{not: [...]}` (every value but these).
 * No filter = `{not: []}` (everything checked); a plain array (links, saved states) = `{in: array}`.
 */
export function selectDraft(value) {
    if (Array.isArray(value)) return { in: value.map(String) };
    if (value && Array.isArray(value.not)) return { not: value.not.map(String) };
    if (value && Array.isArray(value.in)) return { in: value.in.map(String) };
    return { not: [] };
}

/** Is the value checked in a select draft? */
export function selectChecked(draft, value) {
    return draft.not ? !draft.not.includes(value) : draft.in.includes(value);
}

/** The draft with one value checked or unchecked; the mode (`in` / `not`) stays. */
export function toggleSelectValue(draft, value) {
    const list = [...(draft.not ?? draft.in)];
    const index = list.indexOf(value);
    if (index >= 0) list.splice(index, 1);
    else list.push(value);
    return draft.not ? { not: list } : { in: list };
}

/** „(Zaznacz wszystko)” over these values: 'all', 'none' or 'some' checked. */
export function selectAllState(draft, values) {
    const checked = values.filter((value) => selectChecked(draft, value)).length;
    if (checked === values.length) return 'all';
    return checked === 0 ? 'none' : 'some';
}

/** Pause in typing (ms) after which the option search asks the backend. */
export const OPTION_SEARCH_DELAY = 250;

/**
 * Filter value a select draft applies: null = no filter (everything checked), an array = only these,
 * `{not: [...]}` = every value but these, so values that appear later stay visible. `values` = the column's options.
 */
export function selectFilterValue(draft, values) {
    if (draft.not) return draft.not.length > 0 ? { not: [...draft.not] } : null;
    if (values.length > 0 && values.every((value) => draft.in.includes(value))) return null;
    return [...draft.in];
}

/**
 * Does a row pass a single column filter? `kind` is the column's declared filter type.
 * Values shapes: select → array or {not: [...]}; num → {min?, max?, in?: [...]}; datetime/date → {od,do}; text → string.
 * A num filter ANDs its picked values (`in`) with its range; an empty cell never satisfies either.
 */
export function rowPassesColumnFilter(row, column, filterValue) {
    if (filterValue == null) return true;
    const kind = column.filter;
    const cellValue = row[column.k];

    if (kind === 'select') {
        const cell = String(cellValue ?? '');
        if (Array.isArray(filterValue)) return filterValue.length === 0 || filterValue.includes(cell);
        return !Array.isArray(filterValue.not) || !filterValue.not.includes(cell);
    }
    if (kind === 'num') {
        const picked = Array.isArray(filterValue.in) ? filterValue.in : [];
        const hasMin = filterValue.min != null && filterValue.min !== '';
        const hasMax = filterValue.max != null && filterValue.max !== '';
        if (!picked.length && !hasMin && !hasMax) return true;
        if (cellValue == null || cellValue === '') return false;
        if (picked.length && !picked.includes(String(cellValue))) return false;
        const numeric = Number(cellValue);
        if (hasMin && !(numeric >= Number(filterValue.min))) return false;
        if (hasMax && !(numeric <= Number(filterValue.max))) return false;
        return true;
    }
    if (kind === 'datetime') {
        const cell = normaliseDateTime(cellValue);
        if (filterValue.od && cell < normaliseDateTime(filterValue.od)) return false;
        // An upper bound without a time covers the whole day.
        if (filterValue.do && cell > normaliseDateTime(filterValue.do).padEnd(16, ' 23:59').slice(0, 16)) return false;
        return true;
    }
    if (kind === 'date') {
        const cell = String(cellValue ?? '');
        if (filterValue.od && cell < filterValue.od) return false;
        if (filterValue.do && cell > filterValue.do + ' 23:59:59') return false;
        return true;
    }
    // text "contains"
    return String(cellValue ?? '').toLowerCase().includes(String(filterValue).toLowerCase());
}

/** Comparator factory: numeric columns compare as numbers, everything else via a reused collator. */
export function makeRowComparator(sort, columnsByKey, collator) {
    const column = columnsByKey[sort.key] || {};
    const numeric = column.type === 'num' || column.type === 'sign';
    const direction = sort.dir === 'asc' ? 1 : -1;

    return (a, b) => {
        if (numeric) {
            return ((Number(a[sort.key]) || 0) - (Number(b[sort.key]) || 0)) * direction;
        }
        return collator.compare(String(a[sort.key] ?? ''), String(b[sort.key] ?? '')) * direction;
    };
}

/** Fixed scope applied before any user filter: `[{field, in: [...]}]`, all clauses must hold. */
export function rowPassesPreFilter(row, preFilter) {
    for (const clause of preFilter || []) {
        if (Array.isArray(clause.in) && !clause.in.includes(row[clause.field])) return false;
    }
    return true;
}

/** Distinct, sorted, non-empty values of a field across rows — for select / value-list filter options. */
export function distinctValues(rows, field, numeric = false) {
    const seen = new Set();
    for (const row of rows) {
        const value = row[field];
        if (value != null && value !== '') seen.add(String(value));
    }
    return numeric ? [...seen].sort((a, b) => Number(a) - Number(b)) : [...seen].sort();
}

/** Clamp a user-dragged column width. */
/** The config's default column order, visibility and pins — saved with a layout to detect config changes. */
export function layoutDefaults(config) {
    return {
        o: config.columns.map((column) => column.k),
        v: config.columns.filter((column) => !column.off).map((column) => column.k),
        f: [...(config.frozen || [])],
        a: !!config.stickyActions,
        q: [...(config.quickFilters || [])],
    };
}

/**
 * Saved column layout merged with the current config. Each part (order, visibility, pins) keeps the
 * user's choice only while the config default it was saved against is unchanged — so a new default
 * order or pin set in the code reaches users who already saved a layout. Unknown keys are dropped,
 * new columns are appended.
 */
export function mergeColumnLayout(saved, config) {
    const defaults = layoutDefaults(config);
    const known = defaults.o;
    // Visibility and pins are sets — only the order part compares in sequence.
    const sig = (part, keys) => JSON.stringify(part === 'o' ? keys : [...(keys || [])].sort());
    const keep = (part) => Array.isArray(saved[part]) && saved.d && sig(part, saved.d[part]) === sig(part, defaults[part]);
    const keepActions = typeof saved.a === 'boolean' && saved.d && saved.d.a === defaults.a;
    const order = keep('o') ? saved.o.filter((key) => known.includes(key)) : [...known];
    return {
        o: order.concat(known.filter((key) => !order.includes(key))),
        v: keep('v') ? saved.v.filter((key) => known.includes(key)) : defaults.v,
        f: keep('f') ? saved.f.filter((key) => known.includes(key)) : defaults.f,
        a: keepActions ? saved.a : defaults.a,
        q: keep('q') ? saved.q.filter((key) => known.includes(key)) : defaults.q,
    };
}

/**
 * Vertical space the page keeps below an element: bottom paddings/borders of its ancestors, their
 * flex/grid row gaps and whatever is stacked underneath. Siblings beside the element (a sidebar)
 * and out-of-flow ones (popovers) do not count.
 */
export function spaceBelow(element) {
    let space = 0;
    for (let node = element; node && node.parentElement && node !== document.body; node = node.parentElement) {
        const parentStyle = getComputedStyle(node.parentElement);
        const bottom = node.getBoundingClientRect().bottom;
        space += parseFloat(getComputedStyle(node).marginBottom) || 0;
        for (let sibling = node.nextElementSibling; sibling; sibling = sibling.nextElementSibling) {
            const style = getComputedStyle(sibling);
            if (style.display === 'none' || style.position === 'absolute' || style.position === 'fixed') continue;
            const rect = sibling.getBoundingClientRect();
            if (rect.height === 0 || rect.top < bottom - 1) continue;
            space += rect.height + (parseFloat(style.marginTop) || 0) + (parseFloat(style.marginBottom) || 0)
                + (parseFloat(parentStyle.rowGap) || 0);
        }
        space += (parseFloat(parentStyle.paddingBottom) || 0) + (parseFloat(parentStyle.borderBottomWidth) || 0);
    }
    return space;
}

export function clampColumnWidth(width) {
    return Math.round(Math.min(MAX_COLUMN_WIDTH, Math.max(MIN_COLUMN_WIDTH, Number(width) || 0)));
}

/** "a, b +3" — the first `limit` items by name and a count of the rest. */
function shortList(items, name, limit = 2) {
    const shown = items.slice(0, limit).map((item) => name(item)).join(', ');
    return items.length <= limit ? shown : `${shown} +${items.length - limit}`;
}

/** "from–to" / "≥ from" / "≤ to" for a range, '' when both bounds are empty. */
function rangeText(from, to) {
    const hasFrom = from != null && from !== '';
    const hasTo = to != null && to !== '';
    if (hasFrom && hasTo) return `${from}–${to}`;
    if (hasFrom) return `≥ ${from}`;
    if (hasTo) return `≤ ${to}`;
    return '';
}

/**
 * Short human text of an active filter value, for the active-filter chips. `without` prefixes a select filter that
 * hides values ("without EURO"), `label` names one value of a select filter.
 */
export function describeFilterValue(column, value, locale = DEFAULT_LOCALE, { without = 'without', label = (item) => valueLabel(column, item) } = {}) {
    if (isEmptyFilterValue(value)) return '';
    const kind = column.filter;
    if (kind === 'select') {
        return Array.isArray(value) ? shortList(value, label) : `${without} ${shortList(value.not, label)}`;
    }
    if (kind === 'num') {
        const parts = [];
        if (Array.isArray(value.in) && value.in.length) parts.push(shortList(value.in, (item) => formatNumber(item, locale)));
        const range = rangeText(value.min, value.max);
        if (range) parts.push(range);
        return parts.join(' · ');
    }
    if (kind === 'date' || kind === 'datetime') return rangeText(value.od && formatDateTime(value.od), value.do && formatDateTime(value.do));
    return `“${value}”`;
}

/* ------------------------------------------------------------------ *
 * Row sources — the seam between client-side and server-side data     *
 * ------------------------------------------------------------------ */

/**
 * ClientRowSource: fetches every row once, then filters/sorts/windows in the browser.
 * Best up to ~10–30k rows. `rowAt(i)` and `total()` are synchronous slices.
 */
export class ClientRowSource {
    constructor(config) {
        this.config = config;
        this.collator = new Intl.Collator(config.locale || DEFAULT_LOCALE);
        this.allRows = [];
        this.viewRows = [];
    }

    get mode() { return 'client'; }

    async load() {
        const response = await fetch(this.config.dataUrl, { headers: { Accept: 'application/json' } });
        let rows = await response.json();
        if (this.config.preFilter) rows = rows.filter((row) => rowPassesPreFilter(row, this.config.preFilter));
        for (const row of rows) row._search = buildSearchBlob(row, this.config.search || []);
        this.allRows = rows;
        this.viewRows = rows;
    }

    /** Recompute the filtered + sorted view. Returns the filtered row count. */
    setView({ searchQuery, columnFilters, sort }) {
        const columnsByKey = this.config._columnsByKey;
        let rows = this.allRows;

        if (searchQuery) {
            const needle = searchQuery.toLowerCase();
            rows = rows.filter((row) => row._search.includes(needle));
        }

        for (const key in columnFilters) {
            const value = columnFilters[key];
            const column = columnsByKey[key];
            if (value == null || !column) continue;
            rows = rows.filter((row) => rowPassesColumnFilter(row, column, value));
        }

        if (sort.key) {
            const comparator = makeRowComparator(sort, columnsByKey, this.collator);
            rows = [...rows].sort(comparator);
        }

        this.viewRows = rows;
        return rows.length;
    }

    rowAt(index) { return this.viewRows[index]; }
    total() { return this.viewRows.length; }
    loadedRows() { return this.allRows; }              // for distinct filter options / summary
    sampleRows() { return this.allRows; }              // rows available for width measuring
    viewIds() { return this.viewRows.map((row) => row.id); } // for export / select-all
}

/* ------------------------------------------------------------------ *
 * Server block loading while scrolling                                *
 * ------------------------------------------------------------------ */

export const SETTLE_MS = 120;            // no scroll event for this long = the user stopped
export const JUMP_ROWS = 400;            // a frame moving more than this many rows is a jump (scrollbar, End key)
export const MAX_BLOCK_REQUESTS = 2;     // block requests in flight at once
export const INITIAL_LATENCY_MS = 300;   // block response time assumed until responses are measured
export const KEY_FOLLOW_ROWS = 3;        // a window move of at most this many rows keeps the rows on screen in their elements
export const SPEED_WINDOW_MS = 150;      // scroll speed = rows moved over the last this long
export const PEAK_SPEED_MS = 600;        // requests ahead are kept for the fastest speed of the last this long
export const HAND_SCROLL_MS = 200;       // a wheel or touch event this recent marks the scroll as by hand (never a jump)
export const LATENCY_SMOOTHING = 0.3;    // weight of the newest response time in the average

/**
 * Blocks a scroll plan wants, most important first. `mode`:
 *  - 'jump': nothing — the user is not reading the rows flying past (scrollbar drag, a big jump);
 *  - 'moving': where the window will be when a response arrives (it moves speed × latency rows meanwhile), then one
 *    block further; at reading speed that is the visible blocks and the next one in the scroll direction;
 *  - 'settled': the visible blocks; once they are loaded, the neighbour within half a block of the window's edge.
 *
 * @param {{first:number, count:number, speed:number, direction:number, mode:string}} plan  speed in rows/s
 * @param {{blockSize:number, total:number, latencyMs:number, loaded:(block:number)=>boolean}} context
 * @returns {number[]}
 */
export function plannedBlocks(plan, { blockSize, total, latencyMs, loaded }) {
    if (plan.mode === 'jump' || total <= 0) return [];
    const count = Math.max(1, plan.count);
    const lastBlockIndex = Math.floor((total - 1) / blockSize);
    const blocksOf = (fromRow, toRow) => {
        const from = Math.floor(Math.max(0, Math.min(fromRow, toRow)) / blockSize);
        const to = Math.min(lastBlockIndex, Math.floor(Math.max(0, Math.max(fromRow, toRow)) / blockSize));
        const blocks = [];
        for (let block = from; block <= to; block++) blocks.push(block);
        return blocks;
    };
    const visible = blocksOf(plan.first, Math.min(total - 1, plan.first + count - 1));

    const margin = Math.floor(blockSize / 2);
    if (plan.mode === 'moving') {
        const forward = plan.direction >= 0;
        const shift = Math.ceil((plan.speed * latencyMs) / 1000); // rows the window moves before a response
        const arrivalFirst = plan.first + (forward ? shift : -shift);
        const arrivalLast = arrivalFirst + count - 1;
        // Where the window will be, plus half a block in the scroll direction (the next block only near its edge).
        const landing = forward ? blocksOf(arrivalFirst, arrivalLast + margin) : blocksOf(arrivalFirst - margin, arrivalLast).reverse();
        // Visible blocks first while the window is still on them when the response comes.
        return [...new Set([...visible.filter((block) => landing.includes(block)), ...landing])];
    }

    // Settled: the visible blocks first; the neighbour only after them, so a snap costs one or two requests.
    if (visible.some((block) => !loaded(block))) return visible;
    const lastRow = Math.min(total - 1, plan.first + count - 1);
    const neighbours = [Math.floor((lastRow + margin) / blockSize), Math.floor((plan.first - margin) / blockSize)];
    return [...visible, ...neighbours.filter((block) => block >= 0 && block <= lastBlockIndex && !visible.includes(block))];
}

/**
 * Whether a block request in flight is still worth its response:
 *  - 'moving': every block between the current window and where it may be when the response comes, at the peak speed
 *    of the last moments (`plan.peakSpeed`, so a jittery speed estimate does not cancel and re-request), plus a block;
 *  - 'settled': the window's blocks and their direct neighbours (a slow scroll pausing between wheel steps);
 *  - 'jump': only the wanted blocks (none).
 */
export function keepsBlock(block, plan, wanted, { blockSize, latencyMs }) {
    if (wanted.includes(block)) return true;
    const windowLast = plan.first + Math.max(1, plan.count) - 1;
    const firstBlock = Math.floor(plan.first / blockSize);
    const lastBlock = Math.floor(windowLast / blockSize);
    if (plan.mode === 'settled') return block >= firstBlock - 1 && block <= lastBlock + 1;
    if (plan.mode !== 'moving') return false;
    const shift = Math.ceil((Math.max(plan.speed, plan.peakSpeed || 0) * latencyMs) / 1000) + blockSize;
    const blockFirst = block * blockSize;
    const blockLast = blockFirst + blockSize - 1;
    return plan.direction >= 0
        ? blockLast >= plan.first && blockFirst <= windowLast + shift
        : blockFirst <= windowLast && blockLast >= plan.first - shift;
}

/**
 * ServerRowSource: keeps only the visible window in memory; the backend does the filtering/sorting/paging
 * (DataTables-style protocol). The grid talks to it through the same rowAt/total/setView API as ClientRowSource.
 *
 * Which blocks load is decided by scroll plans from the grid (planWindow, see plannedBlocks): a scrollbar snap loads
 * only where it lands, a fast scroll loads where the window will be when the response arrives, and requests that can
 * no longer help are cancelled (keepsBlock; at most MAX_BLOCK_REQUESTS in flight). Without a plan (a resize, a tree change), a row asked for from a missing
 * block plans the asked rows as 'settled'.
 */
export class ServerRowSource {
    constructor(config) {
        this.config = config;
        this.blockSize = config.blockSize || 200;
        this.blocks = new Map();     // blockIndex → row[]
        this.inFlight = new Map();   // blockIndex → AbortController of its request
        this.latencyMs = INITIAL_LATENCY_MS;
        this.plan = null;            // latest scroll plan
        this.planAt = 0;             // when it came (ms)
        this.asked = null;           // {first, last} rows asked for from missing blocks since the last fallback plan
        this.askTimer = null;
        this.filteredTotal = 0;
        this.draw = 0;
        this.generation = 0;         // bumped on each setView; stale responses are dropped
        this.query = { searchQuery: '', columnFilters: {}, sort: {} };
        this.onWindowLoaded = () => {};
    }

    get mode() { return 'server'; }

    async load() {
        await this.setView(this.query); // first request establishes the total
    }

    async setView(query) {
        this.query = query;
        const gen = ++this.generation;
        this.blocks.clear();
        this.cancelLoading();
        this.plan = null;
        const payload = await this.request(0, this.blockSize, null, true);
        // View changed while this request was in flight — drop it so a slow, stale
        // response can never clobber block 0 (the blank-top-rows bug).
        if (gen !== this.generation) return this.filteredTotal;
        this.filteredTotal = payload.filtered;
        this.blocks.set(0, payload.rows);
        return this.filteredTotal;
    }

    cancelLoading() {
        for (const controller of this.inFlight.values()) controller.abort();
        this.inFlight.clear();
        clearTimeout(this.askTimer);
        this.askTimer = null;
        this.asked = null;
    }

    rowAt(index) {
        const blockIndex = Math.floor(index / this.blockSize);
        const block = this.blocks.get(blockIndex);
        if (block) return block[index % this.blockSize];
        this.noteAsked(index);
        return undefined; // placeholder (skeleton row) until the block arrives
    }

    /** A missing row asked for while no scroll plan is recent: plan the asked rows as 'settled' right after. */
    noteAsked(index) {
        if (Date.now() - this.planAt < SETTLE_MS) return; // scrolling: the grid's plans decide
        this.asked = this.asked ? { first: Math.min(this.asked.first, index), last: Math.max(this.asked.last, index) } : { first: index, last: index };
        if (this.askTimer) return;
        this.askTimer = setTimeout(() => {
            this.askTimer = null;
            const asked = this.asked;
            this.asked = null;
            if (asked && Date.now() - this.planAt >= SETTLE_MS) {
                this.applyPlan({ first: asked.first, count: asked.last - asked.first + 1, speed: 0, direction: 1, mode: 'settled' });
            }
        }, 0);
    }

    /** A scroll plan from the grid: {first, count, speed (rows/s), direction (±1), mode}. */
    planWindow(plan) {
        const now = Date.now();
        this.planAt = now;
        // Peak speed over the last PEAK_SPEED_MS, for keepsBlock.
        this.speeds = (this.speeds || []).filter((entry) => now - entry.at <= PEAK_SPEED_MS);
        if (plan.mode === 'moving') this.speeds.push({ at: now, speed: plan.speed, direction: plan.direction });
        const sameWay = this.speeds.filter((entry) => entry.direction === plan.direction);
        this.applyPlan({ ...plan, peakSpeed: Math.max(0, ...sameWay.map((entry) => entry.speed)) });
    }

    applyPlan(plan) {
        this.plan = plan;
        const context = { blockSize: this.blockSize, total: this.filteredTotal, latencyMs: this.latencyMs, loaded: (block) => this.blocks.has(block) };
        const wanted = plannedBlocks(plan, context);
        // Cancel what can no longer help: scrolled past, ahead in the old direction, or away from where a jump landed.
        for (const [block, controller] of this.inFlight) {
            if (!keepsBlock(block, plan, wanted, context)) { controller.abort(); this.inFlight.delete(block); }
        }
        for (const block of wanted) {
            if (this.inFlight.size >= MAX_BLOCK_REQUESTS) break;
            if (!this.blocks.has(block) && !this.inFlight.has(block)) this.fetchBlock(block);
        }
    }

    /** Re-applies the latest plan once a block arrives: more of it may wait for a free slot, or the neighbour. */
    replan() {
        if (this.plan) this.applyPlan(this.plan);
    }

    fetchBlock(blockIndex) {
        const gen = this.generation;
        const controller = new AbortController();
        const startedAt = Date.now();
        this.inFlight.set(blockIndex, controller);
        this.request(blockIndex * this.blockSize, this.blockSize, controller.signal).then((payload) => {
            // Belongs to a superseded view — discard (do not write stale rows).
            if (gen !== this.generation) return;
            this.inFlight.delete(blockIndex);
            this.latencyMs = this.latencyMs * (1 - LATENCY_SMOOTHING) + (Date.now() - startedAt) * LATENCY_SMOOTHING;
            if (payload.filtered != null) this.filteredTotal = payload.filtered;
            this.blocks.set(blockIndex, payload.rows);
            this.onWindowLoaded();
            this.replan();
        }).catch(() => {
            // Cancelled (no longer wanted) or failed: a later plan asks for it again if it is still wanted.
            if (this.inFlight.get(blockIndex) === controller) this.inFlight.delete(blockIndex);
        });
    }

    /**
     * One block request. Only the first block of a view (`withCount`) asks the server for the totals; later blocks
     * send `count: false`, so a backend may skip the COUNT queries (`recordsFiltered` then stays as it was).
     */
    async request(start, length, signal = null, withCount = false) {
        this.draw += 1;
        const draw = this.draw;
        const body = {
            draw,
            start,
            length,
            search: this.query.searchQuery || '',
            sort: this.query.sort || {},
            filters: this.query.columnFilters || {},
            count: withCount,
        };
        const response = await fetch(this.config.dataUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-TOKEN': this.config.csrf },
            body: JSON.stringify(body),
            signal,
        });
        const data = await response.json();
        // Staleness is handled by the generation token in setView/fetchBlock, which
        // drops the whole response — so rows are always returned as-is here.
        for (const row of data.rows) row._search = '';
        return { rows: data.rows, filtered: data.recordsFiltered ?? null };
    }

    total() { return this.filteredTotal; }
    loadedRows() { return null; }   // server mode: distinct options / summary come from the backend
    sampleRows() { return [...this.blocks.values()].flat(); }
    viewIds() { return null; }      // server mode: export re-runs the query server-side
}

/**
 * TreeRowSource: wraps a client/server source of top-level rows and splices lazily loaded
 * children in under expanded rows. Rows carry `_key` (unique in the tree), `_level` and
 * `_hasChildren`; `_q` is opaque backend data echoed back when fetching a row's children.
 *
 * Visible order is: top row, its open descendants (depth-first), next top row… Each expanded
 * top row owns a segment `{topIndex, key, flat}` where `flat` is its visible descendants, so
 * `rowAt` maps a visual index to (top row | child) with a walk over the open segments only.
 */
export class TreeRowSource {
    constructor(inner, config) {
        this.inner = inner;
        this.config = config;
        this.children = new Map();   // key → direct children (cache, cleared on setView)
        this.open = new Set();       // expanded keys
        this.loading = new Set();    // keys whose children are being fetched
        this.segments = [];          // [{topIndex, key, flat}] sorted by topIndex
        this.generation = 0;
        this.query = { searchQuery: '', columnFilters: {}, sort: {} };
    }

    get mode() { return this.inner.mode; }
    get onWindowLoaded() { return this.inner.onWindowLoaded; }
    set onWindowLoaded(callback) { this.inner.onWindowLoaded = callback; }

    reset() {
        this.generation += 1;
        this.children.clear();
        this.open.clear();
        this.loading.clear();
        this.segments = [];
    }

    async load() {
        this.reset();
        await this.inner.load();
    }

    setView(query) {
        this.query = query;
        this.reset();
        return this.inner.setView(query);
    }

    total() {
        let extra = 0;
        for (const segment of this.segments) extra += segment.flat.length;
        return this.inner.total() + extra;
    }

    /** Top-level row index of a visual index (a child row counts as its top-level row). */
    topIndexAt(index) {
        let offset = 0;
        for (const segment of this.segments) {
            const topPosition = segment.topIndex + offset;
            if (index <= topPosition) break;
            if (index <= topPosition + segment.flat.length) return segment.topIndex;
            offset += segment.flat.length;
        }
        return index - offset;
    }

    /** Scroll plans are in visual rows; the server pages top-level rows. */
    planWindow(plan) {
        if (!this.inner.planWindow) return;
        const first = this.topIndexAt(plan.first);
        const last = this.topIndexAt(plan.first + Math.max(1, plan.count) - 1);
        this.inner.planWindow({ ...plan, first, count: last - first + 1 });
    }

    rowAt(index) {
        let offset = 0;
        for (const segment of this.segments) {
            const topPosition = segment.topIndex + offset;
            if (index <= topPosition) break;
            if (index <= topPosition + segment.flat.length) return segment.flat[index - topPosition - 1];
            offset += segment.flat.length;
        }
        const topIndex = index - offset;
        const row = this.inner.rowAt(topIndex);
        if (row) row._top = topIndex;
        return row;
    }

    isOpen(row) { return !!row && this.open.has(row._key); }
    isLoading(row) { return !!row && this.loading.has(row._key); }
    hasOpen() { return this.open.size > 0; }

    async toggle(row) {
        if (!row || !row._hasChildren) return;
        if (this.open.has(row._key)) {
            this.closeBranch(row._key);
            this.rebuildSegment(row);
            return;
        }
        if (!this.children.has(row._key)) {
            const gen = this.generation;
            this.loading.add(row._key);
            let rows;
            try {
                rows = await this.fetchChildren(row);
            } finally {
                if (gen === this.generation) this.loading.delete(row._key);
            }
            if (gen !== this.generation) return;
            this.children.set(row._key, rows);
        }
        this.open.add(row._key);
        this.rebuildSegment(row);
    }

    closeBranch(key) {
        this.open.delete(key);
        for (const child of this.children.get(key) || []) {
            if (this.open.has(child._key)) this.closeBranch(child._key);
        }
    }

    collapseAll() {
        this.open.clear();
        this.segments = [];
    }

    async fetchChildren(row) {
        const response = await fetch(this.config.tree.childrenUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-TOKEN': this.config.csrf },
            body: JSON.stringify({
                parent: row._key,
                q: row._q ?? null,
                search: this.query.searchQuery || '',
                filters: this.query.columnFilters || {},
                sort: this.query.sort || {},
            }),
        });
        if (!response.ok) throw new Error(`Tree children request failed (${response.status})`);
        const data = await response.json();
        const rootIndex = row._level === 0 || row._level == null ? row._top : row._root;
        const rootKey = row._level === 0 || row._level == null ? row._key : row._rootKey;
        for (const child of data.rows || []) {
            child._search = '';
            child._root = rootIndex;
            child._rootKey = rootKey;
        }
        return data.rows || [];
    }

    flatten(key, out = []) {
        for (const child of this.children.get(key) || []) {
            out.push(child);
            if (this.open.has(child._key)) this.flatten(child._key, out);
        }
        return out;
    }

    rebuildSegment(row) {
        const isTop = row._level === 0 || row._level == null;
        const topIndex = isTop ? row._top : row._root;
        const key = isTop ? row._key : row._rootKey;
        const flat = this.open.has(key) ? this.flatten(key) : [];
        const segments = this.segments.filter((segment) => segment.topIndex !== topIndex);
        if (flat.length > 0) segments.push({ topIndex, key, flat });
        segments.sort((a, b) => a.topIndex - b.topIndex);
        this.segments = segments;
    }

    loadedRows() { return this.inner.loadedRows(); }
    sampleRows() {
        const rows = [...this.inner.sampleRows()];
        for (const segment of this.segments) rows.push(...segment.flat);
        return rows;
    }
    viewIds() { return this.inner.viewIds(); }
}

export function makeRowSource(config) {
    const source = config.server ? new ServerRowSource(config) : new ClientRowSource(config);
    return config.tree ? new TreeRowSource(source, config) : source;
}

/* ------------------------------------------------------------------ *
 * Grid state in the URL (search, column filters, sort)                *
 * ------------------------------------------------------------------ */

/** Value of the „(empty)” choice in select filters, the one Filament's relationship filters have. */
export const EMPTY_FILTER_VALUE = '__empty';

const isText = (value) => typeof value === 'string' || typeof value === 'number';

/** Validates one filter value against its column's filter kind; returns the cleaned value or null. */
export function cleanFilterValue(kind, value) {
    if (value == null) return null;
    if (kind === 'select') {
        if (!Array.isArray(value) && !(value && typeof value === 'object' && Array.isArray(value.not))) return null;
        const values = (Array.isArray(value) ? value : value.not).filter(isText).map(String);
        if (values.length === 0) return null;
        return Array.isArray(value) ? values : { not: values };
    }
    if (kind === 'text') {
        return isText(value) && String(value) !== '' ? String(value) : null;
    }
    if (typeof value !== 'object' || Array.isArray(value)) return null;
    const bounds = kind === 'num' ? ['min', 'max'] : kind === 'date' || kind === 'datetime' ? ['od', 'do'] : null;
    if (!bounds) return null;
    const range = {};
    for (const bound of bounds) {
        const raw = value[bound];
        if (raw == null || raw === '') continue;
        if (kind === 'num' ? !Number.isFinite(Number(raw)) : typeof raw !== 'string') continue;
        range[bound] = String(raw);
    }
    if (kind === 'num' && Array.isArray(value.in)) {
        const picked = value.in.filter(isText).map(String).filter((item) => Number.isFinite(Number(item)));
        if (picked.length > 0) range.in = picked;
    }
    return Object.keys(range).length > 0 ? range : null;
}

/** A filter value as the parts it has in the address, named as in Filament's own filters. */
function filterParts(value) {
    if (Array.isArray(value)) return { values: value };
    if (typeof value !== 'object') return { value };
    const { in: values, ...parts } = value;
    return values ? { ...parts, values } : parts;
}

/** The parts from the address as a filter value of this kind (see rowPassesColumnFilter). */
function filterFromParts(kind, { value, values, ...parts }) {
    if (kind === 'text') return value;
    if (kind === 'select') return parts.not ? parts : values;
    return values ? { ...parts, in: values } : parts;
}

/** `filters[status][values][0]=open` → `{status: {values: ['open']}}`, null when the address has no filters. */
function readFilterParts(params, name) {
    const filters = Object.create(null);
    for (const [param, value] of params) {
        if (!param.startsWith(name + '[') || !param.endsWith(']')) continue;
        const [key, part, index] = param.slice(name.length + 1, -1).split('][');
        const parts = filters[key] || (filters[key] = Object.create(null));
        if (index === undefined) parts[part] = value;
        else if (Array.isArray(parts[part])) parts[part].push(value);
        else parts[part] = [value];
    }
    return Object.keys(filters).length > 0 ? filters : null;
}

/** Filters as JSON in `f`: links and remembered states from before version 1.12, where the empty choice was `__EMPTY__`. */
function readLegacyFilters(json, emptyValue) {
    try {
        const filters = JSON.parse(json, (key, value) => (value === '__EMPTY__' ? emptyValue : value));
        return filters && typeof filters === 'object' && !Array.isArray(filters) ? filters : null;
    } catch (error) {
        return null; // malformed link
    }
}

/** The grid's own params; `q` and `f` are the search and the filters before version 1.12. */
function isGridParam(param, prefix) {
    return ['search', 'sort', 'q', 'f'].some((name) => param === prefix + name) || param.startsWith(prefix + 'filters[');
}

/**
 * Reads what serializeGridState wrote, and the links and remembered states of older versions. Unknown columns, columns
 * without a filter and wrongly shaped values are dropped, so stale or hand-edited links never break the grid. Only the
 * keys present in the URL are returned.
 */
export function parseGridState(params, columnsByKey, prefix = '', emptyValue = EMPTY_FILTER_VALUE) {
    const address = typeof params === 'string' ? new URLSearchParams(params) : params;
    const state = {};

    const searchQuery = address.get(prefix + 'search') ?? address.get(prefix + 'q');
    if (searchQuery !== null) state.searchQuery = searchQuery;

    const sort = address.get(prefix + 'sort');
    if (sort) {
        const [key, dir] = sort.split(':');
        if (columnsByKey[key] && (dir === 'asc' || dir === 'desc')) state.sort = { key, dir };
    }

    const parts = readFilterParts(address, prefix + 'filters');
    const filters = parts || readLegacyFilters(address.get(prefix + 'f'), emptyValue);
    if (filters) {
        state.columnFilters = {};
        for (const key in filters) {
            const column = columnsByKey[key];
            if (!column || !column.filter) continue;
            const value = cleanFilterValue(column.filter, parts ? filterFromParts(column.filter, parts[key]) : filters[key]);
            if (value != null) state.columnFilters[key] = value;
        }
    }
    return state;
}

/**
 * Writes the grid state into `params` (a URLSearchParams, mutated and returned) as Filament's tables do: `search`,
 * `sort=column:asc|desc` and `filters[column][...]`. Empty values and a sort equal to `defaultSort` are left out so the
 * default view keeps a clean URL.
 */
export function serializeGridState(params, { searchQuery, columnFilters, sort }, defaultSort = null, prefix = '') {
    for (const param of [...params.keys()]) {
        if (isGridParam(param, prefix)) params.delete(param);
    }
    if (searchQuery) params.set(prefix + 'search', searchQuery);

    const isDefault = !sort || !sort.key
        || (defaultSort && defaultSort.key === sort.key && (defaultSort.dir || 'asc') === sort.dir);
    if (!isDefault) params.set(prefix + 'sort', `${sort.key}:${sort.dir}`);

    for (const key in columnFilters || {}) {
        if (isEmptyFilterValue(columnFilters[key])) continue;
        const parts = filterParts(columnFilters[key]);
        for (const part in parts) {
            const param = `${prefix}filters[${key}][${part}]`;
            if (Array.isArray(parts[part])) parts[part].forEach((item, index) => params.set(`${param}[${index}]`, item));
            else if (!isEmptyFilterValue(parts[part])) params.set(param, parts[part]);
        }
    }
    return params;
}

const READABLE_CODES = { '%5B': '[', '%5D': ']', '%3A': ':', '%2C': ',', '%2F': '/' };

/** Query string without the escapes a query does not need: `filters[status][value]`, not `filters%5Bstatus%5D%5Bvalue%5D`. */
export function readableQuery(params) {
    return params.toString().replace(/%(?:5B|5D|3A|2C|2F)/g, (code) => READABLE_CODES[code]);
}

/** Longest path with query that nginx and Apache accept, less a margin; a longer one ends with „414 URI Too Long”. */
export const MAX_ADDRESS_LENGTH = 8000;

/**
 * The page address with the grid state. A state too long for a web server (hundreds of picked values) is left out: a
 * reload then restores it from the remembered state.
 */
export function addressWithState(href, state, defaultSort = null, prefix = '') {
    const url = new URL(href);
    const params = new URLSearchParams(url.search);
    url.search = readableQuery(serializeGridState(params, state, defaultSort, prefix));
    if (url.pathname.length + url.search.length > MAX_ADDRESS_LENGTH) {
        url.search = readableQuery(serializeGridState(params, {}, null, prefix));
    }
    return url.href;
}

/* ------------------------------------------------------------------ *
 * Remembered grid state (localStorage) and default filters            *
 * ------------------------------------------------------------------ */

/**
 * localStorage key of a grid's remembered search / filters / sort, derived from its layout key:
 * `rg-cols-orders` → `rg-state-orders`, any other key → `<key>-state`. No storageKey → null (not remembered).
 */
export function stateStorageKey(storageKey) {
    if (!storageKey) return null;
    return storageKey.startsWith('rg-cols-') ? 'rg-state-' + storageKey.slice('rg-cols-'.length) : storageKey + '-state';
}

/**
 * Search shared by grids with the same `sharedSearchKey`: the stored text replaces the grid's own remembered search,
 * unless the URL carries a search (a link wins). Returns the search to use, or undefined to keep the grid's own.
 */
export function sharedSearchFor(urlSearch, storedSharedSearch) {
    if (urlSearch !== undefined && urlSearch !== null) return undefined;
    return storedSharedSearch === null || storedSharedSearch === undefined ? undefined : String(storedSharedSearch);
}

/** Config `defaultFilters` validated like URL filters: unknown columns and wrongly shaped values are dropped. */
export function cleanDefaultFilters(defaultFilters, columnsByKey) {
    const clean = {};
    for (const key in defaultFilters || {}) {
        const column = columnsByKey[key];
        if (!column || !column.filter) continue;
        const value = cleanFilterValue(column.filter, defaultFilters[key]);
        if (value != null) clean[key] = value;
    }
    return clean;
}

/**
 * Which state a grid starts with: the URL when it carries any grid param, else the remembered state
 * (even an empty one — a removed default filter stays removed), else the default filters.
 * `urlState` / `savedState` are parseGridState results; `savedState` is null when nothing is saved.
 */
export function initialGridState(urlState, savedState, defaultFilters) {
    if (urlState && Object.keys(urlState).length > 0) return { from: 'url', state: urlState };
    if (savedState) return { from: 'saved', state: savedState };
    if (defaultFilters && Object.keys(defaultFilters).length > 0) return { from: 'defaults', state: { columnFilters: defaultFilters } };
    return { from: 'none', state: {} };
}

/* ------------------------------------------------------------------ *
 * Popovers and select cell editing                                    *
 * ------------------------------------------------------------------ */

export const POPOVER_GAP = 4;         // px between the anchor and the popover
export const POPOVER_MARGIN = 8;      // px kept free at the bottom of the viewport
export const POPOVER_MIN_HEIGHT = 160; // never squeeze a popover below this; it overflows instead

/** Max height of a popover opened under an anchor: the space left to the bottom of the viewport. */
export function popoverMaxHeight(anchorBottom, viewportHeight, preferredMax = Infinity) {
    const space = Math.floor(viewportHeight - anchorBottom - POPOVER_GAP - POPOVER_MARGIN);
    return Math.max(POPOVER_MIN_HEIGHT, Math.min(preferredMax, space));
}

/** A select-edit column's `editOptions` as `[{value: string, label: string}]` (values are sent to saveCell as is). */
export function editOptionsFor(column) {
    return (column.editOptions || []).map((option) => ({
        value: String(option.value),
        label: String(option.label ?? option.value),
    }));
}

/** Does a raw cell value match an edit option? Booleans compare as '1' / '0'. */
export function isCurrentEditOption(raw, option) {
    const value = raw === true ? '1' : raw === false ? '0' : String(raw ?? '');
    return value === option.value;
}

/* ------------------------------------------------------------------ *
 * Icons                                                              *
 * ------------------------------------------------------------------ */

const PIN_ICON =
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg>';
const FUNNEL_ICON =
    '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 4h18l-7 8.5V20l-4 1v-8.5z"/></svg>';
const CHEVRON_UP_ICON =
    '<svg class="fi-icon fi-size-md" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><path fill-rule="evenodd" d="M9.47 6.47a.75.75 0 0 1 1.06 0l4.25 4.25a.75.75 0 1 1-1.06 1.06L10 8.06l-3.72 3.72a.75.75 0 0 1-1.06-1.06l4.25-4.25Z" clip-rule="evenodd"/></svg>';
const CHEVRON_DOWN_ICON =
    '<svg class="fi-icon fi-size-md" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><path fill-rule="evenodd" d="M5.22 8.22a.75.75 0 0 1 1.06 0L10 11.94l3.72-3.72a.75.75 0 1 1 1.06 1.06l-4.25 4.25a.75.75 0 0 1-1.06 0L5.22 9.28a.75.75 0 0 1 0-1.06Z" clip-rule="evenodd"/></svg>';

const actionIconSvg = (path) =>
    `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${path}</svg>`;
/** Built-in row-action icons, referenced by `action.icon`. */
export const ACTION_ICONS = {
    'arrow-right-circle': actionIconSvg('<path d="M8.25 12h7.5m0 0-3-3m3 3-3 3"/><circle cx="12" cy="12" r="9"/>'),
    'minus-circle': actionIconSvg('<path d="M15 12H9"/><circle cx="12" cy="12" r="9"/>'),
    'arrow-uturn-left': actionIconSvg('<path d="M9 15 3 9m0 0 6-6M3 9h12a6 6 0 0 1 0 12h-3"/>'),
    clock: actionIconSvg('<path d="M12 6v6l4.5 2.5"/><circle cx="12" cy="12" r="9"/>'),
    pencil: actionIconSvg('<path d="M16.5 3.5 20.5 7.5 8 20H4v-4z"/><path d="M13.5 6.5 17.5 10.5"/>'),
    eye: actionIconSvg('<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/>'),
    document: actionIconSvg('<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/>'),
    'chart-line': actionIconSvg('<path d="M3 3v18h18"/><path d="m7 15 4-4 3 3 6-6"/>'),
    truck: actionIconSvg('<path d="M3 6h11v10H3z"/><path d="M14 9h4l3 3v4h-7"/><circle cx="7" cy="17.5" r="1.8"/><circle cx="17" cy="17.5" r="1.8"/>'),
    'x-circle': actionIconSvg('<path d="m9 9 6 6m0-6-6 6"/><circle cx="12" cy="12" r="9"/>'),
};

/**
 * A plain cell is just text: not editable, not a link, no tag, not the tree column. Plain cells render through one
 * effect (paintCell) that writes text, class and title directly, instead of a dozen bindings re-run on every scroll step.
 */
export function isPlainColumn(column, tree = null) {
    return !column.edit && !column.link && !column.tag && !(tree && tree.column === column.k);
}

/* ------------------------------------------------------------------ *
 * The Alpine component                                                *
 * ------------------------------------------------------------------ */

export default function datagrid(config) {
    // Index columns by key once; reused by the row source and the render layer.
    config._columnsByKey = Object.fromEntries((config.columns || []).map((column) => [column.k, column]));
    for (const column of config.columns || []) column._plain = isPlainColumn(column, config.tree);

    if (config.tree && (config.selectable || (config.bulkActions || []).length > 0)) {
        console.warn('[datagrid] tree mode does not support selection; selectable/bulkActions are ignored.');
        config.selectable = false;
        config.bulkActions = [];
    }

    return {
        config,
        icons: { funnel: FUNNEL_ICON, chevronUp: CHEVRON_UP_ICON, chevronDown: CHEVRON_DOWN_ICON, pin: PIN_ICON },

        // ---- data ----
        source: null,
        loading: true,
        hydrated: false,   // false until Alpine initializes the component (pre-hydration skeleton)
        filteredCount: 0,

        // ---- view state ----
        searchQuery: '',
        columnFilters: {},
        filterDraft: {},          // robocza kopia filtra dla aktualnie otwartej kolumny
        sort: config.sort || { key: null, dir: 'asc' },
        selectedIds: [],
        allFiltered: false,       // bulk: „zaznacz wszystko" = cały przefiltrowany zbiór (tryb serwerowy)

        // ---- columns (visibility + order + pinning + user widths, persisted) ----
        columnOrder: (config.columns || []).map((column) => column.k),
        visibleKeys: (config.columns || []).filter((column) => !column.off).map((column) => column.k),
        frozenKeys: [...(config.frozen || [])],   // pinned left (sticky) while scrolling sideways
        userWidths: {},                          // key → px, set by dragging a header edge
        resizable: config.resizable !== false,
        stickyActions: !!config.stickyActions,   // actions column pinned to the right edge
        actionsIconOnly: !!config.actionsIconOnly, // row actions as icon buttons, label in the tooltip
        pinActive: true,                         // false on narrow viewports: pinned parts scroll normally
        scrolledX: false,                        // drives the shadow under the pinned edge

        // ---- quick-filter bar ----
        quickFiltersEnabled: Array.isArray(config.quickFilters),
        quickKeys: [...(config.quickFilters || [])],
        quickMenuOpen: false,
        quickSearch: '',

        // ---- vertical window (fixed pool recycled on scroll) ----
        firstIndex: 0,
        // Key of slot 0 in the row pool (key = rowKeyBase + slot). A small scroll moves it with firstIndex, so rows that
        // stay on screen keep their DOM element and Chrome repaints only the row that came in (recycling every slot made
        // it repaint the whole table at each row boundary). A bigger move leaves it, so the elements are reused in place
        // instead of being destroyed and rebuilt.
        rowKeyBase: 0,
        poolSize: 40,

        // ---- horizontal window (column virtualization) ----
        // `cellColumns` is what every header/body row iterates: the pinned columns (wrapped with
        // their sticky offset), the left spacer, the scrolled-into-view columns and the right spacer.
        // It is rebuilt only when the window or the layout changes, never per row.
        cellColumns: [],
        firstColIndex: 0,
        lastColIndex: 999,
        leftColSpacer: 0,
        rightColSpacer: 0,
        _columnWidths: null,
        _contentWidths: null,   // measured auto-fit widths per column key (non-reactive)
        _measureRows: null,     // rows the auto-fit measured — reused for columns measured later
        _measureCtx: null,
        _lastResizeDown: null,  // {key, at} of the previous pointerdown on a resize handle
        _lastScrollLeft: -1,
        // Scroll tracking for server block plans (planScroll); outside Alpine's reactivity.
        _scrollTracker: markNonReactive({ samples: [], frame: 0, settleTimer: null, dragging: false, direction: 1, plannedIndex: null, wheelAt: 0 }),
        _windowSignature: '',

        // ---- popovers / dropdowns ----
        columnMenuOpen: false,
        columnMenuStyle: '',      // fixed position + max-height of the column picker, set when it opens
        columnSearch: '',
        draggingFrom: null,
        filterColumn: null,
        filterOptionSearch: '',
        // Values checked among the search results while the option search has text (Excel: Apply keeps only these).
        searchPicks: null,
        filterStyle: '',
        editMenu: null,           // open select-edit dropdown: {key, options, style, target: {row, column}}

        // ---- misc config-derived ----
        rowActions: config.rowActions || null,
        rowUrl: config.rowUrl || null,   // optional ':id' template — clicking a row opens it
        actionsAutoWidth: config.actionsColumnWidth || 370,  // measured (or configured) actions width
        get actionsColumnWidth() { return this.userWidths[ACTIONS_KEY] || this.actionsAutoWidth; },
        rowHighlight: config.rowHighlight || null,   // {field, class?} — truthy row[field] adds the class
        locale: config.locale || DEFAULT_LOCALE,
        emptyValue: config.emptyFilterValue ?? EMPTY_FILTER_VALUE,
        // Akcje masowe = akcje Filamenta montowane z paska zaznaczenia (modal/formularz po stronie app).
        bulkActions: config.bulkActions || [],   // [{name,label,icon?,color?}]
        bulkExport: config.bulkExport || [],     // ['xlsx','csv'] — built-in "export selected" buttons on the bulk bar
        // kolumna checkbox gdy są akcje masowe
        selectable: config.selectable || (config.bulkActions || []).length > 0 || (config.bulkExport || []).length > 0,
        _distinctCache: {},
        serverSummary: null,      // {count, sums} — tryb serwerowy
        _serverOptions: {},       // field → distinct values (tryb serwerowy)
        _partialOptions: {},      // field → true when the backend sent only the first of many values (`more: true`)
        _foundOptions: null,      // server search in such a list: {field, text, values, more}
        _optionLabels: {},        // field → {value: label} of the options the backend sent, for the chips and partial lists
        _optionSearchTimer: null,
        tree: config.tree || null,   // {column, childrenUrl, indent?}
        treeRevision: 0,          // bumped on expand/collapse so tree-dependent bindings re-evaluate
        rowsRevision: 0,          // bumped when the (non-reactive) source's rows change: new view, block arrived
        cellsRevision: 0,         // bumped when a select edit changes a row in place (same row object in its slot)
        urlPrefix: config.urlState ? ((config.urlState && config.urlState.prefix) || '') : null,
        // localStorage key of the remembered search / filters / sort; null = not remembered.
        stateKey: config.rememberState === false ? null : stateStorageKey(config.storageKey),

        openRow(row) {
            if (row && this.rowUrl) window.location.href = this.rowUrl.replace(':id', row.id);
        },

        /* ---------------------------- lifecycle ---------------------------- */

        async init() {
            this.hydrated = true;
            this.restoreColumnLayout();
            this.restoreGridState();
            this.loadChipLabels();
            this.fitHeight();
            this.watchHeight();
            this.recomputePoolSize();
            this.recomputeColumnWindow();   // bound the skeleton's columns to the viewport too
            this.source = markNonReactive(makeRowSource(this.config));
            if (this.source.onWindowLoaded !== undefined) {
                this.source.onWindowLoaded = () => this.refreshWindowRows();
            }
            this.attachScrollListener();
            if (this.source.mode === 'client') {
                await this.source.load();
            }
            // Zastosuj początkowe sortowanie/filtry i policz wiersze ZANIM zdejmiemy
            // loading — inaczej między hydracją a nadejściem danych mignąłby pusty stan.
            this.filteredCount = await Promise.resolve(this.source.setView({
                searchQuery: this.searchQuery,
                columnFilters: this.columnFilters,
                sort: this.sort,
            }));
            this.computeContentWidths();
            if (this.config.server) this.loadServerSummary();
            this.recomputeColumnWindow();
            this.recomputePadding();
            this.refreshWindowRows();
            this.loading = false;
        },

        /** Placeholder bar width for a skeleton cell — a fraction of the column width. */
        skeletonBarWidth(column) {
            return Math.max(40, Math.round(this.columnWidth(column) * 0.6));
        },

        attachScrollListener() {
            const scroller = this.$refs.scroller;
            if (scroller) scroller.addEventListener('scroll', () => this.onScroll(), { passive: true });
            if (scroller) {
                // A pointer held on the vertical scrollbar: the user drags or scrubs, rows load where they stop.
                const tracker = this._scrollTracker;
                scroller.addEventListener('pointerdown', (event) => {
                    if (event.offsetX >= scroller.clientWidth) tracker.dragging = true;
                });
                const release = () => {
                    if (!tracker.dragging) return;
                    tracker.dragging = false;
                    this.planScroll('settled');
                };
                for (const type of ['pointerup', 'pointercancel', 'mouseup', 'blur']) window.addEventListener(type, release);
                // Wheel and touch scrolls are never jumps, however far a late frame moves.
                const scrolledByHand = () => { tracker.dragging = false; tracker.wheelAt = performance.now(); };
                scroller.addEventListener('wheel', scrolledByHand, { passive: true });
                scroller.addEventListener('touchmove', scrolledByHand, { passive: true });
            }
            // Fixed popovers follow the page: the column picker stays under its button, a cell dropdown closes.
            window.addEventListener('scroll', (event) => {
                if (this.columnMenuOpen) this.placeColumnMenu();
                const insideMenu = this.$refs.editPopover && this.$refs.editPopover.contains(event.target);
                if (this.editMenu && event.target !== this.$refs.scroller && !insideMenu) this.editMenu = null;
            }, { passive: true, capture: true });
            // Viewport width decides whether pinning is active and how many columns are in view.
            let frame = 0;
            window.addEventListener('resize', () => {
                if (frame) return;
                frame = requestAnimationFrame(() => {
                    frame = 0;
                    this.fitHeight();
                    this.recomputePoolSize();
                    this.recomputeColumnWindow();
                    this.recomputePadding();
                    if (this.columnMenuOpen) this.placeColumnMenu();
                });
            }, { passive: true });
        },

        /* ------------------------- view pipeline ------------------------- */

        /**
         * Recompute filter+sort (in the source), then reset the window to the top.
         * setView is sync in client mode and async in server mode — Promise.resolve
         * unifies both, so the window/summary refresh once the (possibly remote) view lands.
         */
        applyView() {
            this.persistUrlState();
            this.persistSavedState();
            this.treeRevision++;
            Promise.resolve(this.source.setView({
                searchQuery: this.searchQuery,
                columnFilters: this.columnFilters,
                sort: this.sort,
            })).then((count) => {
                this.filteredCount = count;
                this.firstIndex = 0;
                if (this.$refs.scroller) this.$refs.scroller.scrollTop = 0;
                if (!this._contentWidths) this.computeContentWidths(); // first non-empty server view
                this.recomputePoolSize();
                this.recomputeColumnWindow();
                this.recomputePadding();
                this.refreshWindowRows();
                if (this.config.server) this.loadServerSummary();
            });
        },

        /** Tryb serwerowy: podsumowanie liczone w backendzie nad bieżącymi filtrami. */
        loadServerSummary() {
            if (!this.config.summaryUrl) return;
            fetch(this.config.summaryUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-CSRF-TOKEN': this.config.csrf },
                body: JSON.stringify({ search: this.searchQuery, filters: this.columnFilters }),
            }).then((r) => r.json()).then((data) => { this.serverSummary = data; });
        },

        /** The fixed-length array the template iterates; slot i shows row (firstIndex + i). */
        get windowRows() {
            this.treeRevision;
            this.rowsRevision;
            const rows = [];
            for (let slot = 0; slot < this.poolSize; slot++) {
                rows.push(this.source.rowAt(this.firstIndex + slot) ?? null);
            }
            return rows;
        },

        refreshWindowRows() {
            this.rowsRevision++; // the source is not reactive — re-run windowRows / summary explicitly
            this.recomputePadding();
        },

        /**
         * Size the scroller so the whole grid — toolbar, quick-filter / bulk bars, footer — ends at the
         * bottom of the viewport. `config.height` (px) sets a fixed height instead.
         */
        fitHeight() {
            const scroller = this.$refs.scroller;
            if (!scroller) return;
            if (typeof this.config.height === 'number') {
                scroller.style.height = `${this.config.height}px`;
                return;
            }
            const root = this.$el.getBoundingClientRect();
            const current = scroller.getBoundingClientRect().height;
            const chrome = root.height - current;
            const target = Math.max(MIN_GRID_HEIGHT,
                Math.floor(window.innerHeight - (root.top + window.scrollY) - chrome - spaceBelow(this.$el)));
            if (Math.abs(target - current) < 1) return;
            scroller.style.height = `${target}px`;
            if (!this.source) return;
            this.recomputePoolSize();
            this.recomputePadding();
            this.refreshWindowRows();
        },
        /** Bars appearing or disappearing (quick filters, bulk selection, wrapped chips) change the chrome. */
        watchHeight() {
            if (typeof ResizeObserver === 'undefined' || typeof this.config.height === 'number') return;
            let frame = 0;
            new ResizeObserver(() => {
                if (frame) return;
                frame = requestAnimationFrame(() => { frame = 0; this.fitHeight(); });
            }).observe(this.$el);
        },

        recomputePoolSize() {
            const scroller = this.$refs.scroller;
            const viewportRows = Math.ceil((scroller ? scroller.clientHeight : 600) / ROW_HEIGHT);
            this.poolSize = viewportRows + OVERSCAN_ROWS * 2;
        },

        // Spacer heights are written imperatively (not via a reactive binding) so the rows stay
        // glued to the current scroll position even while the slower content flush catches up —
        // that decoupling is what prevents the blank-gap-during-drag artefact.
        recomputePadding() {
            const total = this.source.total();
            const top = this.firstIndex * ROW_HEIGHT;
            const bottom = Math.max(0, (total - this.firstIndex - this.poolSize) * ROW_HEIGHT);
            if (this.$refs.topSpacer) this.$refs.topSpacer.style.height = top + 'px';
            if (this.$refs.bottomSpacer) this.$refs.bottomSpacer.style.height = bottom + 'px';
        },

        // Runs synchronously per scroll event (cheap): it only updates firstIndex + spacer heights.
        // The expensive part — re-rendering the row content — is Alpine's, coalesced on its own tick.
        onScroll() {
            const scroller = this.$refs.scroller;
            if (!scroller) return;
            if (this.editMenu) this.editMenu = null; // its cell scrolled away from under it
            // Both positions are read before anything is written: a read after the spacer heights change would force
            // a synchronous layout on every scroll event.
            const { scrollTop, scrollLeft } = scroller;
            // Clamp so the pool never runs past the end (keeps a full pool of real rows at the bottom).
            const maxFirst = Math.max(0, this.source.total() - this.poolSize);
            const nextRow = Math.min(maxFirst, Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN_ROWS));
            if (nextRow !== this.firstIndex) {
                const moved = nextRow - this.firstIndex;
                if (Math.abs(moved) <= KEY_FOLLOW_ROWS) this.rowKeyBase += moved;
                this.firstIndex = nextRow;
                this.recomputePadding();
                this.trackScroll(nextRow);
            }
            if (scrollLeft !== this._lastScrollLeft) {
                this._lastScrollLeft = scrollLeft;
                const scrolled = scrollLeft > 0;
                if (scrolled !== this.scrolledX) this.scrolledX = scrolled;
                this.recomputeColumnWindow();
            }
        },

        /* ------------------------- server block plans ------------------------- */

        /** Records a window move and plans block loading: once per animation frame while moving, 'settled' after. */
        trackScroll(index) {
            if (!this.source.planWindow) return;
            const tracker = this._scrollTracker;
            const now = performance.now();
            tracker.samples.push({ at: now, index });
            while (tracker.samples.length > 2 && now - tracker.samples[0].at > SPEED_WINDOW_MS) tracker.samples.shift();
            if (!tracker.frame) tracker.frame = requestAnimationFrame(() => { tracker.frame = 0; this.planScroll(); });
            clearTimeout(tracker.settleTimer);
            tracker.settleTimer = setTimeout(() => this.planScroll('settled'), SETTLE_MS);
        },
        /**
         * Tells the server source what to load: 'jump' while the scrollbar is dragged or a frame moves more than
         * JUMP_ROWS without a wheel or touch scroll (End key, a click on the track), 'moving' with the speed and
         * direction otherwise, 'settled' once the user stops.
         */
        planScroll(settled = null) {
            if (!this.source.planWindow) return;
            const tracker = this._scrollTracker;
            const samples = tracker.samples;
            let speed = 0;
            if (samples.length > 1) {
                const seconds = (samples[samples.length - 1].at - samples[0].at) / 1000;
                const moved = samples[samples.length - 1].index - samples[0].index;
                if (moved !== 0) tracker.direction = Math.sign(moved);
                speed = seconds > 0 ? Math.abs(moved) / seconds : 0;
            }
            const step = tracker.plannedIndex === null ? 0 : Math.abs(this.firstIndex - tracker.plannedIndex);
            tracker.plannedIndex = this.firstIndex;
            let mode = 'moving';
            if (settled) {
                mode = 'settled';
                tracker.samples = [];
                speed = 0;
            } else if (tracker.dragging || (step > JUMP_ROWS && performance.now() - tracker.wheelAt > HAND_SCROLL_MS)) {
                mode = 'jump';
            }
            this.source.planWindow({ first: this.firstIndex, count: this.poolSize, speed, direction: tracker.direction, mode });
        },
        /** A slot whose row is not loaded yet but exists: shown as a skeleton row. */
        slotLoading(row, slot) {
            this.rowsRevision;
            return !row && this.source && this.firstIndex + slot < this.source.total();
        },

        /* ------------------------- search ------------------------- */

        onSearchInput() { this.applyView(); },

        /* ------------------------- URL / remembered state ------------------------- */

        /** Start from the URL state, else the remembered state, else `defaultFilters` (see initialGridState). */
        restoreGridState() {
            const urlState = this.urlPrefix === null ? {}
                : parseGridState(window.location.search, this.columnsByKey, this.urlPrefix, this.emptyValue);
            let savedState = null;
            if (this.stateKey) {
                try {
                    const saved = localStorage.getItem(this.stateKey);
                    if (saved !== null) savedState = parseGridState(saved, this.columnsByKey, '', this.emptyValue);
                } catch (error) { /* storage unavailable */ }
            }
            const { from, state } = initialGridState(urlState, savedState, cleanDefaultFilters(this.config.defaultFilters, this.columnsByKey));
            if (state.searchQuery !== undefined) this.searchQuery = state.searchQuery;
            if (state.sort) this.sort = state.sort;
            if (state.columnFilters) this.columnFilters = state.columnFilters;
            if (this.config.sharedSearchKey) {
                try {
                    const shared = sharedSearchFor(urlState.searchQuery, localStorage.getItem(this.config.sharedSearchKey));
                    if (shared !== undefined) this.searchQuery = shared;
                } catch (error) { /* storage unavailable */ }
            }
            if (from === 'url') this.persistUrlState();   // links of older versions and escaped brackets
        },
        /** Remember search, filters and sort for this grid (an empty state too, so removed defaults stay removed). */
        persistSavedState() {
            if (this.config.sharedSearchKey) {
                try { localStorage.setItem(this.config.sharedSearchKey, this.searchQuery || ''); } catch (error) { /* */ }
            }
            if (!this.stateKey) return;
            try {
                const params = serializeGridState(new URLSearchParams(), {
                    searchQuery: this.searchQuery,
                    columnFilters: this.columnFilters,
                    sort: this.sort,
                }, this.config.sort || null);
                localStorage.setItem(this.stateKey, params.toString());
            } catch (error) { /* storage unavailable */ }
        },
        persistUrlState() {
            if (this.urlPrefix === null) return;
            try {
                const address = addressWithState(window.location.href, {
                    searchQuery: this.searchQuery,
                    columnFilters: this.columnFilters,
                    sort: this.sort,
                }, this.config.sort || null, this.urlPrefix);
                if (address !== window.location.href) window.history.replaceState(window.history.state, '', address);
            } catch (error) { /* history unavailable */ }
        },

        /* ------------------------- tree ------------------------- */

        /** URL for a linked cell: `column.link` names the row field that holds it. */
        cellLink(column, row) { return (column.link && row && row[column.link]) || null; },
        /** Badge after the cell text: `column.tag` names the row field, `tagColors` maps value → colour. */
        cellTag(column, row) {
            const raw = column.tag && row ? row[column.tag] : null;
            if (raw == null || raw === '') return null;
            const color = (column.tagColors && column.tagColors[raw]) || 'info';
            return { text: String(raw), cls: `rg-c-${color}` };
        },
        isTreeColumn(column) { return !!this.tree && column.k === this.tree.column; },
        treeIndent(row) { return row ? (row._level || 0) * (this.tree.indent || 18) : 0; },
        isExpanded(row) { this.treeRevision; return this.source.isOpen(row); },
        isTreeLoading(row) { this.treeRevision; return this.source.isLoading(row); },
        hasExpanded() { this.treeRevision; return !!this.tree && !!this.source && this.source.hasOpen(); },
        treeRowClass(row) { return this.tree && row ? `rg-lvl-${row._level || 0}` : ''; },
        toggleRow(row) {
            if (!this.tree || !row || !row._hasChildren) return;
            const done = this.source.toggle(row);
            this.afterTreeChange();
            done.then(() => this.afterTreeChange(), (error) => { console.error(error); this.afterTreeChange(); });
        },
        collapseAll() {
            if (!this.tree) return;
            this.source.collapseAll();
            this.afterTreeChange();
        },
        afterTreeChange() {
            this.treeRevision++;
            const maxFirst = Math.max(0, this.source.total() - this.poolSize);
            if (this.firstIndex > maxFirst) this.firstIndex = maxFirst;
            this.recomputePadding();
        },

        /* ------------------------- sorting ------------------------- */

        toggleSort(key) {
            if (this.sort.key !== key) this.sort = { key, dir: 'asc' };
            else this.sort = { key, dir: this.sort.dir === 'asc' ? 'desc' : 'asc' };
            this.applyView();
        },

        /* ---------------------- columns (order/visibility) ---------------------- */

        get columnsByKey() { return this.config._columnsByKey; },
        get orderedColumns() { return this.columnOrder.map((key) => this.columnsByKey[key]).filter(Boolean); },
        get visibleColumns() {
            return this.columnOrder
                .filter((key) => this.visibleKeys.includes(key))
                .map((key) => this.columnsByKey[key])
                .filter(Boolean);
        },
        /** Visible pinned columns, in column order. They are never virtualized. */
        get frozenColumns() { return this.visibleColumns.filter((column) => this.frozenKeys.includes(column.k)); },
        /** Visible unpinned columns — the ones column virtualization windows over. */
        get scrollColumns() { return this.visibleColumns.filter((column) => !this.frozenKeys.includes(column.k)); },
        get frozenWidth() { return this.frozenColumns.reduce((sum, column) => sum + this.columnWidth(column), 0); },
        get checkboxWidth() { return this.selectable ? CHECKBOX_COLUMN_WIDTH : 0; },
        get tableWidth() {
            return this.checkboxWidth + this.frozenWidth + this.columnWidths().reduce((sum, width) => sum + width, 0)
                + (this.rowActions ? this.actionsColumnWidth : 0);
        },

        // Only the horizontally-visible scroll columns are rendered; spacers fill the rest.
        columnWidths() {
            if (!this._columnWidths) this._columnWidths = this.scrollColumns.map((column) => this.columnWidth(column));
            return this._columnWidths;
        },
        get spacerColspan() {
            // optional checkbox + pinned + spacers + rendered columns + optional actions column
            return (this.selectable ? 1 : 0) + this.cellColumns.length + (this.rowActions ? 1 : 0);
        },
        /**
         * Recompute which scroll columns are in view and rebuild `cellColumns`. With pinning active
         * the checkbox + pinned columns (left) and the actions column (right, when sticky) cover part
         * of the viewport, so only the gap between them is the scroll columns' viewport. Without it
         * (narrow screens) they are ordinary leading/trailing columns.
         */
        recomputeColumnWindow(force = false) {
            const scroller = this.$refs.scroller;
            if (!scroller) return;
            const pinActive = scroller.clientWidth >= (this.config.pinMinViewport || PIN_MIN_VIEWPORT);
            if (pinActive !== this.pinActive) { this.pinActive = pinActive; force = true; }
            const leading = this.checkboxWidth + this.frozenWidth;
            const trailing = this.stickyActions && this.rowActions ? this.actionsColumnWidth : 0;
            const window = pinActive
                ? computeColumnWindow(this.columnWidths(), scroller.scrollLeft, Math.max(0, scroller.clientWidth - leading - trailing), OVERSCAN_COLUMNS, 0)
                : computeColumnWindow(this.columnWidths(), scroller.scrollLeft, scroller.clientWidth, OVERSCAN_COLUMNS, leading);
            const signature = `${window.first}:${window.last}`;
            if (!force && signature === this._windowSignature) return;
            this._windowSignature = signature;
            this.firstColIndex = window.first;
            this.lastColIndex = window.last;
            this.leftColSpacer = window.leftSpacer;
            this.rightColSpacer = window.rightSpacer;

            let left = this.checkboxWidth;
            const frozen = this.frozenColumns;
            const pinned = frozen.map((column, index) => {
                const cell = { ...column, _frozen: true, _left: left, _edge: index === frozen.length - 1 };
                left += this.columnWidth(column);
                return cell;
            });
            this.cellColumns = [
                ...pinned,
                { k: '__left', _spacer: true, _w: window.leftSpacer },
                ...this.scrollColumns.slice(window.first, window.last + 1),
                { k: '__right', _spacer: true, _w: window.rightSpacer },
            ];
        },
        /** Pixel width of a `cellColumns` entry (spacers carry their own). */
        cellWidth(column) { return column._spacer ? column._w : this.columnWidth(column); },
        /** Inline style for a pinned cell: its sticky left offset. */
        cellStyle(column) { return column._frozen ? `left:${column._left}px` : ''; },
        headClass(column) {
            if (column._spacer) return 'rg-spacer';
            return [column.align === 'end' && 'rg-end', column._frozen && 'rg-stick rg-frz', column._edge && 'rg-frz-edge']
                .filter(Boolean).join(' ');
        },

        /** Width resolution: user-dragged → explicit config width → measured content-fit → type heuristic. */
        columnWidth(column) {
            if (this.userWidths[column.k]) return this.userWidths[column.k];
            if (column.width) return column.width;
            if (this._contentWidths) {
                // Hidden columns are measured lazily, the first time they are laid out.
                if (this._contentWidths[column.k] == null && this._measureRows) {
                    this._contentWidths[column.k] = this.measureColumn(column, this._measureRows, false);
                }
                return this._contentWidths[column.k];
            }
            return this.heuristicWidth(column);
        },
        heuristicWidth(column) {
            if (column.type === 'num' || column.type === 'sign') return 110;
            if (column.type === 'datetime') return 150;
            if (column.type === 'date') return 110;
            if (column.badge) return 120;
            if (column.edit && column.editType !== 'select') return 180;
            return 150;
        },

        /**
         * Auto-width: measure the widest rendered value per column against the actual cell font
         * (canvas — no DOM), like Handsontable. Client mode measures the whole dataset (sampled
         * above 2000 rows) once per data load; server mode measures the first loaded block once.
         * The result is a stable fixed width that never jumps on scroll. Columns with an explicit
         * config `width` are skipped.
         */
        computeContentWidths() {
            const rows = this.source.loadedRows() ?? (this._contentWidths ? null : this.source.sampleRows());
            if (!rows || rows.length === 0) return;
            const fonts = this.measureFonts();
            // Only the columns on screen are measured up front; the rest when first shown (columnWidth).
            const shown = new Set([...this.visibleKeys, ...this.frozenKeys]);
            const widths = markNonReactive({});
            for (const column of plain(this.config.columns)) {
                if (column.width || !shown.has(column.k)) continue;
                widths[column.k] = this.measureColumn(column, rows, false, fonts);
            }
            this._measureRows = markNonReactive(rows);
            this._contentWidths = widths;
            if (!this.config.actionsColumnWidth && this.rowActions) this.actionsAutoWidth = this.measureActions(rows);
            this.invalidateLayout(); // the cached width array + pinned offsets must pick up the fit
        },

        /**
         * Width that fits the widest rendered value (and the header) of a column. `exact` skips the
         * min/max clamps — used by the double-click fit, which should match the content like Excel.
         */
        measureColumn(column, rows, exact, fonts = this.measureFonts()) {
            column = plain(column);
            rows = plain(rows);
            const { baseFont, monoFont, headerFont } = fonts;
            const ctx = this._measureCtx || (this._measureCtx = document.createElement('canvas').getContext('2d'));

            const CELL_PADDING = 24;        // .rg-td left+right padding
            const HEADER_PADDING = 24;      // .rg-th left+right padding
            const SORT_ICON = 23;           // sort chevron (20) + its gap (3), always present
            const FUNNEL_ICON = 18;         // filter funnel (17) + its margin, only on filterable columns
            const HEADER_GAPS = 2;          // flex gap before the funnel + rounding slack
            const COMPACT_LABEL = 56;       // compactHeaders: minimum visible label width
            const TREE_TOGGLE = 26;         // chevron + gap in front of a tree cell
            const TAG_PADDING = 28;         // badge padding + border + gap after the text
            const SELECT_CHEVRON = 22;      // dropdown chevron + gap of a select-edit cell
            const step = Math.max(1, Math.floor(rows.length / 2000)); // sample big datasets
            const tree = this.isTreeColumn(column);

            ctx.font = column.mono ? monoFont : baseFont;
            let cellWidth = 0;
            const measured = new Set(); // a repeated value has the same width — measure it once
            for (let i = 0; i < rows.length; i += step) {
                const row = rows[i];
                if (!row) continue;
                const text = this.textEditable(column, row)
                    ? String(row[column.k] ?? column.placeholder ?? '')
                    : this.computeCell(row, column).text;
                const tag = this.cellTag(column, row);
                if (!tree) {
                    const key = tag ? `${text}\u0000${tag.text}` : text;
                    if (measured.has(key)) continue;
                    measured.add(key);
                }
                const width = ctx.measureText(text).width + (tree ? this.treeIndent(row) + TREE_TOGGLE : 0)
                    + (tag ? ctx.measureText(tag.text).width + TAG_PADDING : 0);
                if (width > cellWidth) cellWidth = width;
            }
            cellWidth += CELL_PADDING + (column.badge ? 20 : 0) + (column.editType === 'select' ? SELECT_CHEVRON : 0);

            ctx.font = headerFont;
            // compactHeaders: the column is sized by its content, not by a long header — the
            // one-line label is truncated with an ellipsis, keeping at least COMPACT_LABEL px of it.
            const labelWidth = ctx.measureText(column.t).width;
            const headerWidth = (this.config.compactHeaders ? Math.min(labelWidth, COMPACT_LABEL) : labelWidth) + HEADER_PADDING + SORT_ICON + HEADER_GAPS
                + (column.filter ? FUNNEL_ICON : 0);
            const fit = Math.ceil(Math.max(cellWidth, headerWidth));
            if (exact) return clampColumnWidth(fit);
            const min = column.minWidth || (column.edit && column.editType !== 'select' ? 180 : 72);
            const max = column.maxWidth || 460;
            return Math.round(Math.min(max, Math.max(min, fit)));
        },

        /** Cell, monospace and (bold) header fonts the auto-fit measures with — read from the rendered table. */
        measureFonts() {
            const table = this.$refs.scroller && this.$refs.scroller.querySelector('.rg-table');
            const tableStyle = table ? getComputedStyle(table) : null;
            const baseFont = tableStyle ? `${tableStyle.fontSize} ${tableStyle.fontFamily}` : '13px sans-serif';
            // Header labels are bold — measure them with the real header font, taken from a rendered <th>.
            const labelEl = this.$el.querySelector('.rg-th .rg-th-label');
            const labelStyle = labelEl ? getComputedStyle(labelEl) : null;
            return {
                baseFont,
                monoFont: '12.5px ui-monospace, Menlo, monospace',
                headerFont: labelStyle ? `${labelStyle.fontWeight} ${labelStyle.fontSize} ${labelStyle.fontFamily}` : `600 ${baseFont}`,
            };
        },

        /** Actions column width: the widest set of buttons any measured row shows (all actions without rows). */
        measureActions(rows) {
            const table = this.$refs.scroller && this.$refs.scroller.querySelector('.rg-table');
            const family = table ? getComputedStyle(table).fontFamily : 'sans-serif';
            const ctx = this._measureCtx || (this._measureCtx = document.createElement('canvas').getContext('2d'));
            ctx.font = `500 12.5px ${family}`;
            const BUTTON = 6 + 14 + 5 + 6;  // padding + icon + gap + padding
            const ICON_BUTTON = 1 + 6 + 14 + 6 + 1;  // border + padding + icon + padding + border
            const GAP = 6;                  // .rg-acts-in gap
            const CELL_PADDING = 24;
            const buttonWidth = (action) => this.actionsIconOnly ? ICON_BUTTON : ctx.measureText(action.label).width + BUTTON;
            const setWidth = (actions) => actions.reduce((sum, action) => sum + buttonWidth(action), 0)
                + Math.max(0, actions.length - 1) * GAP;
            let widest = 0;
            const step = Math.max(1, Math.floor(rows.length / 2000));
            for (let i = 0; i < rows.length; i += step) {
                if (rows[i]) widest = Math.max(widest, setWidth(this.actionsFor(rows[i])));
            }
            if (widest === 0) widest = setWidth(this.rowActions);
            return Math.ceil(widest + CELL_PADDING + 4);
        },

        /** Drop cached widths/window so the next recomputeColumnWindow rebuilds everything. */
        invalidateLayout() {
            this._columnWidths = null;
            this._windowSignature = '';
            this._lastScrollLeft = -1;
        },

        toggleColumn(key) {
            const index = this.visibleKeys.indexOf(key);
            if (index >= 0) this.visibleKeys.splice(index, 1);
            else this.visibleKeys.push(key);
            this.onColumnsChanged();
        },
        dropColumn(toIndex) {
            const fromIndex = this.draggingFrom;
            this.draggingFrom = null;
            if (fromIndex == null || fromIndex === toIndex) return;
            const order = [...this.columnOrder];
            const [moved] = order.splice(fromIndex, 1);
            order.splice(toIndex, 0, moved);
            this.columnOrder = order;
            this.onColumnsChanged();
        },
        resetColumns() {
            this.columnOrder = this.config.columns.map((column) => column.k);
            this.visibleKeys = this.config.columns.filter((column) => !column.off).map((column) => column.k);
            this.frozenKeys = [...(this.config.frozen || [])];
            this.userWidths = {};
            this.stickyActions = !!this.config.stickyActions;
            this.onColumnsChanged();
        },
        /** Pin / unpin a column; pinning a hidden column shows it. A pinned column can still be hidden — it keeps its pin for when it is shown again. */
        togglePin(key) {
            if (this.frozenKeys.includes(key)) {
                this.frozenKeys = this.frozenKeys.filter((frozen) => frozen !== key);
            } else {
                this.frozenKeys = [...this.frozenKeys, key];
                if (!this.visibleKeys.includes(key)) this.visibleKeys.push(key);
            }
            this.onColumnsChanged();
        },
        isPinned(key) { return this.frozenKeys.includes(key); },
        /** Pin / unpin the actions column to the right edge (it cannot be hidden or moved). */
        toggleStickyActions() {
            this.stickyActions = !this.stickyActions;
            this.onColumnsChanged();
        },
        /**
         * The column picker is fixed-positioned under its button (so the card never clips it) and
         * never taller than the space left to the bottom of the viewport; it scrolls inside.
         */
        toggleColumnMenu() {
            this.columnMenuOpen = !this.columnMenuOpen;
            if (this.columnMenuOpen) this.placeColumnMenu();
        },
        placeColumnMenu() {
            const button = this.$refs.columnsButton;
            if (!button) return;
            const rect = button.getBoundingClientRect();
            const right = Math.max(8, Math.round(window.innerWidth - rect.right));
            this.columnMenuStyle = `top:${Math.round(rect.bottom + POPOVER_GAP)}px;right:${right}px;`
                + `max-height:${popoverMaxHeight(rect.bottom, window.innerHeight, 440)}px`;
        },
        /** Column picker search (#columns with long lists). */
        columnMatchesSearch(column) {
            const needle = this.columnSearch.trim().toLowerCase();
            return !needle || String(column.t).toLowerCase().includes(needle) || column.k.toLowerCase().includes(needle);
        },
        onColumnsChanged() {
            this.invalidateLayout();   // widths / pinned set changed → rebuild the horizontal window
            this.recomputeColumnWindow(true);
            this.persistColumnLayout();
        },

        /* ---------------------- column resize (drag a header edge) ---------------------- */

        /**
         * Pointer-drag on a header's right edge sets a user width for that column (persisted with
         * the layout). Pointer capture keeps the drag alive outside the handle; updates are batched
         * per animation frame. Double-click the edge to fit the column to its loaded content.
         */
        /** The actions column sits at the right edge, so it is resized from its left edge. */
        startActionsResize(event) {
            this.startResize({ k: ACTIONS_KEY }, event, -1);
        },
        startResize(column, event, direction = 1) {
            // Detect the double-click here: the drag's pointer capture can swallow a native dblclick.
            const now = Date.now();
            const last = this._lastResizeDown;
            this._lastResizeDown = { key: column.k, at: now };
            if (last && last.key === column.k && now - last.at < 400) {
                this._lastResizeDown = null;
                this.fitColumn(column);
                return;
            }
            const handle = event.currentTarget;
            const startX = event.clientX;
            const startWidth = column.k === ACTIONS_KEY ? this.actionsColumnWidth : this.columnWidth(column);
            let frame = 0;
            let width = startWidth;
            try { handle.setPointerCapture(event.pointerId); } catch (error) { /* synthetic event */ }
            document.body.classList.add('rg-resizing');

            const move = (moveEvent) => {
                width = clampColumnWidth(startWidth + direction * (moveEvent.clientX - startX));
                if (frame) return;
                frame = requestAnimationFrame(() => {
                    frame = 0;
                    this.userWidths = { ...this.userWidths, [column.k]: width };
                    this.invalidateLayout();
                    this.recomputeColumnWindow(true);
                });
            };
            const end = () => {
                handle.removeEventListener('pointermove', move);
                handle.removeEventListener('pointerup', end);
                handle.removeEventListener('pointercancel', end);
                document.body.classList.remove('rg-resizing');
                if (frame) cancelAnimationFrame(frame);
                if (width !== startWidth) {
                    this.userWidths = { ...this.userWidths, [column.k]: width };
                    this.onColumnsChanged();
                }
            };
            handle.addEventListener('pointermove', move);
            handle.addEventListener('pointerup', end);
            handle.addEventListener('pointercancel', end);
        },
        fitColumn(column) {
            const rows = this.source.sampleRows();
            if (!rows || rows.length === 0) return;
            const width = column.k === ACTIONS_KEY ? this.measureActions(rows) : this.measureColumn(column, rows, true);
            this.userWidths = { ...this.userWidths, [column.k]: width };
            this.onColumnsChanged();
        },
        resetWidth(key) {
            if (!(key in this.userWidths)) return;
            const widths = { ...this.userWidths };
            delete widths[key];
            this.userWidths = widths;
            this.onColumnsChanged();
        },

        persistColumnLayout() {
            const key = this.config.storageKey || 'rg-cols';
            try {
                localStorage.setItem(key, JSON.stringify({
                    v: this.visibleKeys, o: this.columnOrder, f: this.frozenKeys, w: this.userWidths, q: this.quickKeys,
                    a: this.stickyActions, d: layoutDefaults(this.config),
                }));
            } catch (error) { /* */ }
        },
        restoreColumnLayout() {
            try {
                const saved = JSON.parse(localStorage.getItem(this.config.storageKey || 'rg-cols') || 'null');
                if (!saved || !Array.isArray(saved.v) || !Array.isArray(saved.o)) return;
                const known = this.config.columns.map((column) => column.k);
                const layout = mergeColumnLayout(saved, this.config);
                this.columnOrder = layout.o;
                this.visibleKeys = layout.v;
                this.frozenKeys = layout.f;
                this.stickyActions = layout.a;
                if (saved.w && typeof saved.w === 'object') {
                    const widths = {};
                    for (const key in saved.w) if (known.includes(key) || key === ACTIONS_KEY) widths[key] = clampColumnWidth(saved.w[key]);
                    this.userWidths = widths;
                }
                if (this.quickFiltersEnabled) {
                    this.quickKeys = layout.q.filter((key) => this.columnsByKey[key] && this.columnsByKey[key].filter);
                }
            } catch (error) { /* */ }
        },

        /* ------------------------- quick-filter bar ------------------------- */

        /** Columns shown as pills on the quick-filter bar (filterable ones only). */
        get quickColumns() {
            return this.quickKeys.map((key) => this.columnsByKey[key]).filter((column) => column && column.filter);
        },
        /** Filterable columns not yet on the bar, matching the "Add filter" search. */
        quickCandidates() {
            const needle = this.quickSearch.trim().toLowerCase();
            return this.orderedColumns.filter((column) => column.filter && !this.quickKeys.includes(column.k)
                && (!needle || String(column.t).toLowerCase().includes(needle)));
        },
        toggleQuickFilter(key) {
            this.quickKeys = this.quickKeys.includes(key)
                ? this.quickKeys.filter((quick) => quick !== key)
                : [...this.quickKeys, key];
            this.persistColumnLayout();
        },
        /** "Add filter" → put the column on the bar and open its filter under the new pill. */
        addQuickFilter(column) {
            this.quickMenuOpen = false;
            if (!this.quickKeys.includes(column.k)) this.toggleQuickFilter(column.k);
            this.$nextTick(() => {
                const pill = [...this.$el.querySelectorAll('[data-quick-key]')].find((element) => element.dataset.quickKey === column.k);
                if (pill) this.openFilterAt(column, pill.getBoundingClientRect());
            });
        },
        /** How many things a column filter narrows by — the count badge on its pill. */
        filterCount(key) {
            const value = this.columnFilters[key];
            if (isEmptyFilterValue(value)) return 0;
            if (Array.isArray(value)) return value.length;
            if (typeof value === 'object' && Array.isArray(value.not)) return value.not.length;
            if (typeof value === 'object') {
                const picked = Array.isArray(value.in) ? value.in.length : 0;
                const ranged = Object.entries(value).some(([bound, item]) => bound !== 'in' && !isEmptyFilterValue(item));
                return picked + (ranged ? 1 : 0);
            }
            return 1;
        },

        /* ------------------------- per-column filters ------------------------- */

        filterIsActive(column) {
            return !isEmptyFilterValue(this.columnFilters[column.k]);
        },
        openFilter(column, event) {
            if (this.filterColumn && this.filterColumn.k === column.k) { this.filterColumn = null; return; }
            this.openFilterAt(column, event.currentTarget.getBoundingClientRect());
        },
        /** Open the filter popover for a column under an anchor rect (header funnel, bar pill, chip). */
        openFilterAt(column, rect) {
            clearTimeout(this._optionSearchTimer);
            this.filterOptionSearch = '';
            this.searchPicks = null;
            this._foundOptions = null;
            this.filterColumn = this.columnsByKey[column.k] || column;
            // Seed draft z zatwierdzonej wartości (głęboka kopia), bez dotykania columnFilters.
            const current = this.columnFilters[column.k];
            this.filterDraft = { [column.k]: current == null ? null : JSON.parse(JSON.stringify(current)) };
            const left = Math.min(Math.max(8, rect.left - 40), Math.max(8, window.innerWidth - 280));
            this.filterStyle = `top:${rect.bottom + POPOVER_GAP}px;left:${left}px;max-height:${popoverMaxHeight(rect.bottom, window.innerHeight)}px`;
            if (this.config.server && (column.filter === 'select' || column.filter === 'num')) this.fetchServerOptions(column.k);
        },
        /** Num filters offer a pick-list of the column's values next to the range, unless turned off. */
        numValueList(column) {
            if (!column || column.filter !== 'num' || column.valueList === false || this.config.numValueList === false) return false;
            const values = this.distinctFor(column.k);
            return values.length > 0 && values.length <= (this.config.numValueListMax || 500);
        },
        toggleNumValue(key, value) {
            const draft = { ...(this.filterDraft[key] || {}) };
            const picked = Array.isArray(draft.in) ? [...draft.in] : [];
            const index = picked.indexOf(value);
            if (index >= 0) picked.splice(index, 1);
            else picked.push(value);
            draft.in = picked;
            this.filterDraft[key] = draft;
        },
        numValuePicked(key, value) {
            const draft = this.filterDraft[key];
            return !!draft && Array.isArray(draft.in) && draft.in.includes(value);
        },
        optionMatches(option) {
            if (this.searchesOnServer(this.filterColumn)) return true;   // the backend chose them
            return !this.filterOptionSearch || String(option.label).toLowerCase().includes(this.filterOptionSearch.toLowerCase());
        },
        /** Tryb serwerowy: opcje filtra select pobierane leniwie z backendu. */
        fetchServerOptions(field) {
            if (this._serverOptions[field] || !this.config.optionsUrl) return;
            fetch(this.config.optionsUrl + '?col=' + encodeURIComponent(field), { headers: { Accept: 'application/json' } })
                .then((r) => r.json())
                .then((data) => {
                    this._partialOptions = { ...this._partialOptions, [field]: data.more === true };
                    this._serverOptions = { ...this._serverOptions, [field]: data.values || [] };
                    this.keepOptionLabels(this.columnsByKey[field], data.values || []);
                });
        },
        /** A filter from the URL or from the last visit: its chip needs the option list to name the chosen values. */
        loadChipLabels() {
            if (!this.config.server || !this.config.filterChips) return;
            for (const key of this.activeFilterKeys()) {
                const column = this.columnsByKey[key];
                if (column.filter !== 'select') continue;
                const { in: shown, not: hidden } = selectDraft(this.columnFilters[key]);
                if ((shown || hidden).some((value) => valueLabel(column, value) === value)) this.fetchServerOptions(key);
            }
        },
        keepOptionLabels(column, items) {
            const options = items.map((item) => this.toOption(column, item));
            this._optionLabels[column.k] = { ...this._optionLabels[column.k], ...Object.fromEntries(options.map((option) => [option.value, option.label])) };
        },
        /** The option search asks the backend, because the browser has only the first of many values. */
        searchesOnServer(column) {
            return !!column && column.filter === 'select' && !!this._partialOptions[column.k] && this.filterOptionSearch.trim() !== '';
        },
        /** Ask the backend for the options matching the typed text; an answer to an older text is dropped. */
        searchServerOptions(column, text) {
            const url = `${this.config.optionsUrl}?col=${encodeURIComponent(column.k)}&search=${encodeURIComponent(text.trim())}`;
            return fetch(url, { headers: { Accept: 'application/json' } })
                .then((r) => r.json())
                .catch(() => ({}))
                .then((data) => {
                    if (!this.filterColumn || this.filterColumn.k !== column.k || this.filterOptionSearch !== text) return;
                    this._foundOptions = { field: column.k, text, values: data.values || [], more: data.more === true };
                    this.keepOptionLabels(column, this._foundOptions.values);
                    this.searchPicks = this.filterOptions(column).map((option) => option.value);
                });
        },
        /** The answer for the typed text, null while it is on its way. */
        foundOptionsOf(column) {
            const found = this._foundOptions;
            return found && found.field === column.k && found.text === this.filterOptionSearch ? found : null;
        },
        /** Line under a select filter's options: 'searching', 'nothing', 'more' (matches left out), 'partial' (values left out) or null. */
        optionsNote(column) {
            if (!column || column.filter !== 'select') return null;
            if (!this.searchesOnServer(column)) return this._partialOptions[column.k] ? 'partial' : null;
            const found = this.foundOptionsOf(column);
            if (!found) return 'searching';
            if (found.values.length === 0) return 'nothing';
            return found.more ? 'more' : null;
        },
        distinctFor(field) {
            if (this.config.server) {
                const column = this.filterColumn;
                if (column && column.k === field && this.searchesOnServer(column)) return this.foundOptionsOf(column)?.values || [];
                return this._serverOptions[field] || [];
            }
            if (!this._distinctCache[field]) {
                const rows = (this.source && this.source.loadedRows()) || [];
                const column = this.columnsByKey[field];
                this._distinctCache[field] = distinctValues(rows, field, !!column && column.filter === 'num');
            }
            return this._distinctCache[field];
        },
        filterOptions(column) {
            const options = this.distinctFor(column.k).map((item) => this.toOption(column, item));
            if (column.filter !== 'select') return options;
            const all = [...this.chosenElsewhere(column, options), ...options];
            // „(empty)” opens the list, wherever the backend put it.
            return [
                ...all.filter((option) => option.value === this.emptyValue),
                ...all.filter((option) => option.value !== this.emptyValue),
            ];
        },
        /** The backend sends an option as a scalar or as {value, label}. */
        toOption(column, item) {
            const { value, label } = item && typeof item === 'object' ? item : { value: item };
            return { value: String(value), label: label ?? this.optionLabel(column, String(value)) };
        },
        /** What a filter calls a value: as in the option list, else as in the cells. The empty one always has a name. */
        optionLabel(column, value) {
            if (column.filter === 'num') return formatNumber(value, this.locale);
            const label = (this._optionLabels[column.k] || {})[value] ?? valueLabel(column, value);
            return label === this.emptyValue ? (this.config.i18n || {}).empty || '(empty)' : label;
        },
        /** Values of the filter that a partial list does not have: without them nobody could see or uncheck them. */
        chosenElsewhere(column, options) {
            if (!this._partialOptions[column.k] || this.searchesOnServer(column)) return [];
            const draft = selectDraft(this.filterDraft[column.k]);
            const listed = new Set(options.map((option) => option.value));
            return (draft.in || draft.not)
                .filter((value) => !listed.has(value))
                .map((value) => ({ value, label: this.optionLabel(column, value) }));
        },
        /** Values of the open select filter's options that match the option search. */
        visibleFilterValues(column) {
            return this.filterOptions(column).filter((option) => this.optionMatches(option)).map((option) => option.value);
        },
        /** Option search typed: like Excel, every matching value starts checked and Apply keeps only the checked ones. */
        setOptionSearch(column, text) {
            this.filterOptionSearch = text;
            clearTimeout(this._optionSearchTimer);
            if (this.searchesOnServer(column)) {
                this.searchPicks = [];   // Apply waits for the answer
                this._optionSearchTimer = setTimeout(() => this.searchServerOptions(column, text), OPTION_SEARCH_DELAY);
                return;
            }
            this.searchPicks = text ? this.visibleFilterValues(column) : null;
        },
        /** Draft of a select filter, `{in}` or `{not}` (selectDraft). */
        selectDraftOf(key) {
            return this.searchPicks ? { in: this.searchPicks } : selectDraft(this.filterDraft[key]);
        },
        optionChecked(key, value) {
            return selectChecked(this.selectDraftOf(key), value);
        },
        /** „(Zaznacz wszystko)” / „(Zaznacz wyniki wyszukiwania)” is in this state: 'all', 'none' or 'some'. */
        selectAllIs(column, state) {
            return selectAllState(this.selectDraftOf(column.k), this.visibleFilterValues(column)) === state;
        },
        toggleFilterSelectAll(column) {
            const values = this.visibleFilterValues(column);
            const allChecked = selectAllState(this.selectDraftOf(column.k), values) === 'all';
            if (this.searchPicks) this.searchPicks = allChecked ? [] : [...values];
            else this.filterDraft[column.k] = allChecked ? { in: [] } : { not: [] };
        },
        /** Apply needs at least one checked value (Excel disables OK otherwise); lists not loaded yet do not block. */
        canApplyFilter(column) {
            if (!column || column.filter !== 'select') return true;
            if (this.searchPicks) return this.searchPicks.length > 0;
            const values = this.filterOptions(column).map((option) => option.value);
            return values.length === 0 || selectAllState(this.selectDraftOf(column.k), values) !== 'none';
        },
        // Filtry są ODROCZONE: edycja trafia do draftu dla otwartej kolumny,
        // a widok odświeża się dopiero po „Zastosuj" (applyFilter). Zamknięcie
        // popovera bez „Zastosuj" (klik poza / Escape) porzuca draft.
        toggleFilterValue(key, value) {
            if (this.searchPicks) {
                this.searchPicks = toggleSelectValue({ in: this.searchPicks }, value).in;
                return;
            }
            this.filterDraft[key] = toggleSelectValue(selectDraft(this.filterDraft[key]), value);
        },
        setTextFilter(key, value) { this.filterDraft[key] = value || null; },
        setRangeBound(key, bound, value) {
            const range = { ...(this.filterDraft[key] || {}) };
            range[bound] = value || null;
            this.filterDraft[key] = range;
        },
        /** Day or time field of a datetime bound; the time is optional and stays when the day changes. */
        dateTimeField(key, bound, field) {
            return splitDateTime((this.filterDraft[key] || {})[bound])[field];
        },
        setDateTimeField(key, bound, field, value) {
            const parts = { ...splitDateTime((this.filterDraft[key] || {})[bound]), [field]: value };
            this.setRangeBound(key, bound, joinDateTime(parts.day, parts.time));
        },
        setNumberBound(key, bound, value) {
            const range = { ...(this.filterDraft[key] || {}) };
            range[bound] = value === '' ? null : value;
            this.filterDraft[key] = range;
        },

        /** Czy wartość filtra jest „pusta" (nic nie zawęża). */
        filterValueEmpty(value) {
            return isEmptyFilterValue(value);
        },

        /** „Zastosuj": zatwierdź draft otwartej kolumny i odśwież widok. */
        applyFilter(key) {
            const column = this.columnsByKey[key];
            if (column && column.filter === 'select') {
                if (!this.canApplyFilter(column)) return;
                // A partial list cannot tell that everything is checked, so it never lifts the filter.
                const values = this._partialOptions[key] ? [] : this.filterOptions(column).map((option) => option.value);
                // After an option search only the checked results stay (Excel), anything else as the draft says.
                this.filterDraft[key] = selectFilterValue(this.searchPicks ? { in: this.searchPicks } : selectDraft(this.filterDraft[key]), values);
                this.searchPicks = null;
            }
            const value = this.filterDraft[key];
            if (this.filterValueEmpty(value)) delete this.columnFilters[key];
            else this.columnFilters[key] = value;
            this.filterColumn = null;
            this.applyView();
        },

        clearFilter(key) {
            delete this.columnFilters[key];
            delete this.filterDraft[key];
            this.filterColumn = null;
            this.applyView();
        },

        /** Klucze aktywnych filtrów w kolejności kolumn. */
        activeFilterKeys() {
            const active = Object.keys(this.columnFilters).filter((k) => !this.filterValueEmpty(this.columnFilters[k]));
            const order = (this.columnOrder && this.columnOrder.length) ? this.columnOrder : active;
            const ordered = order.filter((k) => active.includes(k));
            return ordered.concat(active.filter((k) => !ordered.includes(k)));
        },

        /** Liczba aktywnych filtrów kolumn — do badge w pasku narzędzi. */
        activeFilterCount() {
            return this.activeFilterKeys().length;
        },

        /** Podsumowanie badge: nazwy kolumn (do 3) + „+x". */
        filterSummary() {
            const names = this.activeFilterKeys().map((k) => (this.columnsByKey[k] && this.columnsByKey[k].t) || k);
            if (names.length <= 3) return names.join(', ');
            return names.slice(0, 3).join(', ') + ' +' + (names.length - 3);
        },

        /** Wyczyść wszystkie filtry kolumn naraz (`withSearch` — także wyszukiwanie). */
        clearAllFilters(withSearch = false) {
            this.columnFilters = {};
            this.filterDraft = {};
            this.filterColumn = null;
            if (withSearch) this.searchQuery = '';
            this.applyView();
        },

        /** Czy cokolwiek zawęża widok (filtry kolumn lub wyszukiwanie). */
        isNarrowed() {
            return this.activeFilterCount() > 0 || !!this.searchQuery;
        },

        /** `filterChips`: one removable chip per active column filter, `{key, label, text}`. */
        filterChips() {
            return this.activeFilterKeys().map((key) => {
                const column = this.columnsByKey[key] || { k: key, t: key };
                const text = describeFilterValue(column, this.columnFilters[key], this.locale, {
                    without: (this.config.i18n || {}).without,
                    label: (value) => this.optionLabel(column, value),
                });
                return { key, label: column.t, text };
            });
        },
        clearSearch() {
            this.searchQuery = '';
            this.applyView();
        },

        /* ------------------------- selection ------------------------- */

        allSelected() {
            this.rowsRevision;
            const total = this.source.total();
            if (this.allFiltered) return total > 0;
            return total > 0 && this.selectedIds.length >= total;
        },
        /**
         * Nagłówkowy „zaznacz wszystko". W trybie klienta wybieramy konkretne id widoku.
         * W trybie serwerowym nie znamy wszystkich id (ładujemy blokami) — ustawiamy flagę
         * allFiltered, którą backend tłumaczy na „cały przefiltrowany zbiór".
         */
        toggleSelectAll() {
            if (this.allSelected()) { this.clearSelection(); return; }
            const ids = this.source.viewIds();
            if (ids) { this.selectedIds = ids; this.allFiltered = false; }
            else { this.allFiltered = true; this.selectedIds = []; }   // tryb serwerowy
        },
        toggleRowSelection(id) {
            if (this.allFiltered) return;   // przy „wszystko przefiltrowane" pojedyncze wiersze są zablokowane
            const index = this.selectedIds.indexOf(id);
            if (index >= 0) this.selectedIds.splice(index, 1);
            else this.selectedIds.push(id);
        },
        isRowSelected(id) { return this.allFiltered || this.selectedIds.includes(id); },

        /* ------------------------- akcja masowa ------------------------- */

        selectionCount() {
            this.rowsRevision;
            return this.allFiltered ? this.source.total() : this.selectedIds.length;
        },
        hasSelection() { return this.selectionCount() > 0; },
        clearSelection() { this.selectedIds = []; this.allFiltered = false; },

        /** Opis bieżącego zaznaczenia przekazywany do akcji (serwer odtwarza zakres). */
        selectionPayload() {
            return {
                all: this.allFiltered,
                ids: this.allFiltered ? [] : this.selectedIds,
                search: this.searchQuery || '',
                filters: this.columnFilters || {},
            };
        },

        /**
         * Montuje akcję masową Filamenta z zaznaczeniem w argumencie `bulk`
         * (analogicznie do akcji wierszowych z { record: id }). Formularz/potwierdzenie
         * i zapis są po stronie aplikacji; po sukcesie app wysyła rg-refresh / rg-clear-selection.
         */
        bulkAction(name) {
            if (this.$wire) this.$wire.mountAction(name, { bulk: this.selectionPayload() });
        },
        /** Bulk-bar button: primary filled; any other colour an outline button with the colour's text and icon. */
        actionColorClass(color) {
            if (color === 'primary') return 'rg-btn-filled';
            return color && color !== 'gray' ? `rg-btn-outline rg-act-${color}` : 'rg-btn-outline';
        },

        rowHighlightClass(row) {
            if (!row || !this.rowHighlight || !row[this.rowHighlight.field]) return '';
            return this.rowHighlight.class || 'rg-alert';
        },

        /* ------------------------- cell rendering (cached) ------------------------- */

        /** Returns cached { text, cls, title } for a cell — computed once per row+column. */
        cellView(row, column) {
            this.cellsRevision;
            if (!row) return EMPTY_CELL;
            const cache = row._cells || (row._cells = {});
            return cache[column.k] || (cache[column.k] = this.computeCell(row, column));
        },
        computeCell(row, column) {
            const raw = row[column.k];
            if (column.type === 'datetime') return { text: formatDateTime(raw), cls: '', title: '' };
            if (column.type === 'date') return { text: formatDate(raw), cls: '', title: '' };
            if ((column.type === 'num' || column.type === 'sign') && (raw == null || raw === '')) return EMPTY_CELL;
            if (column.type === 'num') return { text: formatNumber(raw, this.locale), cls: '', title: '' };
            if (column.type === 'sign') {
                const n = Number(raw) || 0;
                return { text: formatNumber(n, this.locale), cls: n < 0 ? 'rg-neg' : n > 0 ? 'rg-pos' : '', title: '' };
            }
            const value = valueLabel(column, raw);
            if (column.badge && value) {
                const color = (column.badgeColors && column.badgeColors[raw]) || column.badgeColor || 'info';
                return { text: String(value), cls: `rg-badge rg-c-${color}`, title: String(raw ?? '') };
            }
            return { text: String(value ?? ''), cls: '', title: '' };
        },
        /** Plain cell (isPlainColumn): text, class and title in one effect, written only when they change. */
        paintCell(element, row, column) {
            const view = row ? this.cellView(row, column) : EMPTY_CELL;
            if (element.className !== view.cls) element.className = view.cls;
            if (element.title !== view.title) element.title = view.title;
            if (element.textContent !== view.text) element.textContent = view.text;
        },
        cellClass(column, row) {
            return [
                column._frozen && 'rg-stick rg-frz',
                column._edge && 'rg-frz-edge',
                column.align === 'end' && 'rg-end',
                column.mono && 'rg-mono',
                column.bold && 'rg-bold',
                this.textEditable(column, row) && 'rg-edit',
                this.selectEditable(column, row) && 'rg-edit-sel',
                this.isTreeColumn(column) && 'rg-tree-cell',
            ].filter(Boolean).join(' ');
        },
        /** `column.edit`: true = every row; a string = only rows where that field is truthy. */
        canEdit(column, row) {
            if (typeof column.edit === 'string') return !!row && !!row[column.edit];
            return !!column.edit;
        },
        /** Editable as a text input (the default `editType`). */
        textEditable(column, row) { return column.editType !== 'select' && this.canEdit(column, row); },
        /** Editable through a dropdown of `editOptions` (`editType: 'select'`); the cell keeps its normal rendering. */
        selectEditable(column, row) { return column.editType === 'select' && this.canEdit(column, row); },

        /* ------------------------- editable cells ------------------------- */

        saveCell(row, key, value) {
            row[key] = value;                     // optimistic
            row._cells = {};                      // invalidate cached display for this row
            if (!this.$wire || !this.$wire.saveCell) return Promise.resolve();
            return this.$wire.saveCell(row.id, key, value).then((changes) => {
                if (!changes) return;
                Object.assign(row, changes);
                row._cells = {};
            });
        },

        /** Open (or close, on the same cell) the dropdown of a select-edit cell under it. */
        openEditMenu(row, column, event) {
            if (!row) return;
            if (this.editMenuOpenFor(row, column)) { this.editMenu = null; return; }
            const rect = event.currentTarget.getBoundingClientRect();
            const left = Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - 200));
            this.editMenu = {
                key: column.k,
                options: editOptionsFor(column),
                style: `top:${rect.bottom + POPOVER_GAP}px;left:${left}px;min-width:${Math.max(120, Math.round(rect.width))}px;`
                    + `max-height:${popoverMaxHeight(rect.bottom, window.innerHeight)}px`,
                // The row is the source's plain object; keep it out of Alpine's reactivity.
                target: markNonReactive({ row: plain(row), column: this.columnsByKey[column.k] || column }),
            };
        },
        /** Is the select-edit dropdown open for this cell? */
        editMenuOpenFor(row, column) {
            const target = this.editMenu && this.editMenu.target;
            return !!target && !!row && target.row === plain(row) && target.column.k === column.k;
        },
        /** An option rendered like the column renders that value (badge colour), with the option's label. */
        editOptionView(option) {
            const column = this.editMenu && this.editMenu.target.column;
            if (!column) return EMPTY_CELL;
            return { ...this.computeCell({ [column.k]: option.value }, column), text: option.label };
        },
        editOptionIsCurrent(option) {
            const target = this.editMenu && this.editMenu.target;
            return !!target && isCurrentEditOption(target.row[target.column.k], option);
        },
        /** Save the picked option's value through saveCell, like a text edit. */
        chooseEditOption(option) {
            const target = this.editMenu && this.editMenu.target;
            this.editMenu = null;
            if (!target) return Promise.resolve();
            const { row, column } = target;
            if (isCurrentEditOption(row[column.k], option)) return Promise.resolve();
            const saved = this.saveCell(row, column.k, option.value);
            this.cellsRevision++;
            return saved.then(() => { this.cellsRevision++; });
        },

        /* ------------------------- row actions ------------------------- */

        actionsFor(row) {
            if (!this.rowActions || !row) return [];
            return this.rowActions.filter((action) => this.actionIsVisible(action, row));
        },
        actionIsVisible(action, row) {
            return action.when ? !!row[action.when] : true;
        },
        actionIcon(action) { return ACTION_ICONS[action.icon] || ''; },
        mountAction(name, id) { if (this.$wire) this.$wire.mountAction(name, { record: id }); },

        /* ------------------------- summary bar ------------------------- */

        /** `config.summary`: `[{key, label, agg: 'count'|'sum', format: 'number'|'int'}]`. */
        summaryHtml() {
            this.rowsRevision;
            const items = this.config.summary || [];
            const sums = {};
            // Client mode sums the in-memory rows; server mode gets aggregates from the backend.
            if (!this.loading && !this.config.server) {
                const sumKeys = items.filter((item) => item.agg === 'sum').map((item) => item.key);
                for (const key of sumKeys) sums[key] = 0;
                if (sumKeys.length > 0) {
                    for (const row of this.iterateViewRows()) {
                        for (const key of sumKeys) sums[key] += Number(row[key]) || 0;
                    }
                }
            }
            const separator = '<span class="rg-sep">·</span>';
            return items.map((item) => `${escapeHtml(item.label)}: <b>${this.summaryValue(item, sums)}</b>`).join(separator);
        },
        summaryValue(item, sums) {
            if (this.loading) return '–';
            let value;
            if (this.config.server) {
                if (!this.serverSummary) return '–';
                value = item.agg === 'count' ? this.serverSummary.count : (this.serverSummary.sums?.[item.key] ?? 0);
            } else {
                value = item.agg === 'count' ? this.filteredCount : sums[item.key];
            }
            return item.format === 'int' || item.agg === 'count'
                ? formatInteger(value, this.locale)
                : formatNumber(value, this.locale);
        },
        /** Iterate the current filtered view (client mode has every row; server mode has the window). */
        *iterateViewRows() {
            const total = this.source.total();
            for (let index = 0; index < total; index++) {
                const row = this.source.rowAt(index);
                if (row) yield row;
            }
        },

        /* ------------------------- export ------------------------- */

        /**
         * Export the visible columns of the current view. `selectedOnly` narrows it to the checked
         * rows (kept in view order); "select all" in server mode still exports the whole filtered set.
         * `options.columns: 'all'` exports every column (hidden ones too, in column order); in server mode
         * `options.filters` overrides column filters for this export only (e.g. a date range).
         */
        exportFile(extension, selectedOnly = false, options = {}) {
            const withLabels = !!this.config.exportLabels;
            const exported = options.columns === 'all'
                ? this.columnOrder.map((key) => this.columnsByKey[key]).filter(Boolean)
                : this.visibleColumns;
            const columns = exported.map((column) => ({
                key: column.k,
                label: column.t,
                ...(withLabels && column.valueLabels ? { valueLabels: column.valueLabels } : {}),
            }));
            const explicitSelection = selectedOnly && !this.allFiltered && this.selectedIds.length > 0;
            let body;
            if (explicitSelection) {
                const chosen = new Set(this.selectedIds);
                const viewIds = this.source.viewIds();
                body = { ids: viewIds ? viewIds.filter((id) => chosen.has(id)) : [...this.selectedIds], columns };
            } else if (this.config.server) {
                // Server mode: no client-side id list — the backend re-runs the filtered query.
                body = { server: 1, columns, search: this.searchQuery, filters: mergeFilters(this.columnFilters, options.filters), sort: this.sort };
            } else {
                body = { ids: this.source.viewIds(), columns };
            }
            fetch(this.config.exportUrl + '.' + extension, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-CSRF-TOKEN': this.config.csrf },
                body: JSON.stringify(body),
            })
                .then((response) => {
                    // Never hand an error page (419 expired session, 500…) to the user as the file.
                    if (!response.ok) throw Object.assign(new Error(`Export failed (${response.status})`), { status: response.status });
                    return response.blob();
                })
                .then((blob) => {
                    const url = URL.createObjectURL(blob);
                    const link = document.createElement('a');
                    link.href = url;
                    link.download = (this.config.exportName || 'export') + '.' + extension;
                    document.body.appendChild(link);
                    link.click();
                    link.remove();
                    setTimeout(() => URL.revokeObjectURL(url), 1000);
                })
                .catch((error) => {
                    console.error(error);
                    const messages = this.config.i18n || {};
                    this.notifyError(error.status === 419
                        ? (messages.sessionExpired || 'Session expired — reload the page and try again.')
                        : (messages.exportFailed || 'Export failed.'));
                });
        },
        notifyError(message) {
            if (window.FilamentNotification) new window.FilamentNotification().title(message).danger().send();
            else window.alert(message);
        },

        /* ------------------------- external events ------------------------- */

        async reload() {
            await this.source.load();
            this.computeContentWidths();
            this._distinctCache = {};
            this.recomputeColumnWindow(true);
            this.selectedIds = [];
            this.allFiltered = false;
            this.applyView();
        },
    };
}

const EMPTY_CELL = { text: '', cls: '', title: '' };

/** Display text for a raw cell value: `column.valueLabels[raw]` when mapped, else the raw value. */
function valueLabel(column, raw) {
    if (column.valueLabels && raw != null && column.valueLabels[raw] != null) return column.valueLabels[raw];
    return raw;
}
