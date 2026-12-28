// Exercise logs.js without a browser or Powerwall. The fake DOM keeps just
// enough behavior for textContent rendering, events, storage and timers.
const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../app/static/js/logs.js'), 'utf8');
const activeFixtures = [];

afterEach(() => {
    const unexpected = activeFixtures
        .splice(0)
        .flatMap(fixture => fixture.unexpectedFetches);
    assert.deepEqual(
        unexpected,
        [],
        `unexpected fetch calls: ${unexpected.join(', ')}`
    );
});

class Fragment {
    constructor() {
        this.isFragment = true;
        this.children = [];
    }
    appendChild(node) {
        this.children.push(node);
        return node;
    }
}

class Element {
    constructor(tag, id = '') {
        this.tagName = tag.toUpperCase();
        this.id = id;
        this.children = [];
        this.parent = null;
        this.listeners = {};
        this.attrs = {};
        this.dataset = {};
        this.style = {};
        this._text = '';
        this.className = '';
        this.hidden = false;
        this.checked = false;
        this.disabled = false;
        this.value = '';
        this.type = '';
        this.title = '';
        this.open = false;
        this.scrollTop = 0;
        this.scrollHeight = 500;
        this.clientHeight = 500;
    }
    get textContent() {
        return this._text + this.children.map(child => child.textContent).join('');
    }
    set textContent(value) {
        this._text = String(value);
        for (const child of this.children) child.parent = null;
        this.children = [];
    }
    appendChild(node) {
        if (node && node.isFragment) {
            for (const child of node.children) this.appendChild(child);
            node.children = [];
            return node;
        }
        if (node) {
            node.parent = this;
            this.children.push(node);
        }
        return node;
    }
    append(...nodes) {
        for (const node of nodes) this.appendChild(node);
    }
    remove() {
        if (!this.parent) return;
        const index = this.parent.children.indexOf(this);
        if (index >= 0) this.parent.children.splice(index, 1);
        this.parent = null;
    }
    replaceWith(node) {
        if (!this.parent || !node) return;
        const index = this.parent.children.indexOf(this);
        if (index < 0) return;
        this.parent.children[index] = node;
        node.parent = this.parent;
        this.parent = null;
    }
    querySelector(selector) {
        return this.querySelectorAll(selector)[0] || null;
    }
    querySelectorAll(selector) {
        const matches = [];
        const walk = node => {
            for (const child of node.children) {
                if (matchesSelector(child, selector)) matches.push(child);
                walk(child);
            }
        };
        walk(this);
        return matches;
    }
    addEventListener(type, fn) {
        if (!this.listeners[type]) this.listeners[type] = [];
        this.listeners[type].push(fn);
    }
    async dispatch(type, event = {}) {
        event.target = event.target || this;
        event.preventDefault = event.preventDefault || (() => {});
        const results = [];
        for (const fn of this.listeners[type] || []) {
            results.push(fn(event));
        }
        await Promise.all(results);
        await new Promise(setImmediate);
    }
    setAttribute(name, value) {
        this.attrs[name] = String(value);
        if (name === 'hidden') this.hidden = true;
    }
    removeAttribute(name) {
        delete this.attrs[name];
        if (name === 'hidden') this.hidden = false;
    }
    focus() {
        this.focused = true;
    }
    select() {
        this.selected = true;
    }
    click() {
        this.clicked = (this.clicked || 0) + 1;
    }
    showModal() {
        this.open = true;
    }
    close() {
        this.open = false;
    }
}

function matchesSelector(element, selector) {
    if (selector === 'td') return element.tagName === 'TD';
    if (selector === 'button[type="submit"]') {
        return element.tagName === 'BUTTON' && element.type === 'submit';
    }
    if (selector.startsWith('.')) {
        return element.className.split(/\s+/).includes(selector.slice(1));
    }
    if (selector.startsWith('#')) return element.id === selector.slice(1);
    return element.tagName === selector.toUpperCase();
}

function makeBody(processId, count, {
    start = 1,
    seqStart = 1,
    reset = false,
    dropped = 0,
    pid = 123,
    prefix = 'startup',
    time = null,
} = {}) {
    const stamp = time || new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const entries = [];
    for (let i = 0; i < count; i += 1) {
        const seq = seqStart + i;
        entries.push({
            seq,
            time: stamp,
            level: 'INFO',
            logger: 'app.test',
            message: `${prefix}-${start + i}`,
            exc: null,
        });
    }
    const latestSeq = seqStart + count - 1;
    return {
        entries,
        next_seq: latestSeq,
        oldest_seq: seqStart,
        latest_seq: latestSeq,
        reset,
        dropped,
        buffered: count,
        buffer_size: 1000,
        pid,
        process_id: processId,
    };
}

function makeSyncBody(processId, nextSeq, { buffered = nextSeq } = {}) {
    // GET /api/logs with a future since answers reset=true with the current
    // latest_seq as next_seq (and at most limit=1 entry, which is ignored).
    return {
        entries: nextSeq > 0 ? [{
            seq: nextSeq,
            time: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
            level: 'INFO',
            logger: 'app.test',
            message: 'sync',
            exc: null,
        }] : [],
        next_seq: nextSeq,
        oldest_seq: 0,
        latest_seq: nextSeq,
        reset: true,
        dropped: 0,
        buffered,
        buffer_size: 1000,
        pid: 123,
        process_id: processId,
    };
}

class FakeStorage {
    constructor() { this.data = new Map(); }
    getItem(key) { return this.data.has(key) ? this.data.get(key) : null; }
    setItem(key, value) { this.data.set(key, String(value)); }
    removeItem(key) { this.data.delete(key); }
}

function fixture({
    base = '',
    localStorage = new FakeStorage(),
    sessionStorage = new FakeStorage(),
    initialResponses = [],
    beforeScript = null,
} = {}) {
    const body = new Element('body');
    const ids = {};
    const add = (tag, id, setup) => {
        const element = new Element(tag, id);
        ids[id] = element;
        body.appendChild(element);
        if (setup) setup(element);
        return element;
    };

    add('section', 'logs-gate');
    const form = add('form', 'logs-token-form', element => {
        const submit = new Element('button');
        submit.type = 'submit';
        submit.textContent = 'Connect';
        element.appendChild(submit);
    });
    const tokenInput = add('input', 'logs-token', element => {
        element.type = 'password';
        form.appendChild(element);
    });
    const toggle = add('button', 'logs-token-toggle');
    const eyeOpen = new Element('svg');
    eyeOpen.className = 'eye-open';
    const eyeClosed = new Element('svg');
    eyeClosed.className = 'eye-closed';
    eyeClosed.hidden = true;
    toggle.append(eyeOpen, eyeClosed);
    add('button', 'logs-token-info');
    add('dialog', 'logs-token-info-dialog', element => {
        const dialogBody = new Element('div');
        dialogBody.className = 'confirm-dialog-body';
        dialogBody.textContent = 'Docker: docker logs pypowerwall-server';
        element.appendChild(dialogBody);
    });
    add('button', 'logs-token-info-ok');
    add('input', 'logs-remember', element => { element.type = 'checkbox'; });
    add('p', 'logs-gate-error', element => { element.hidden = true; });
    add('section', 'logs-view', element => { element.hidden = true; });
    add('span', 'logs-connection');
    add('div', 'logs-meta');
    add('div', 'logs-error', element => { element.hidden = true; });
    add('div', 'logs-list');
    const rows = add('tbody', 'logs-rows');
    const empty = new Element('tr', 'logs-empty');
    empty.className = 'logs-empty-row';
    const emptyCell = new Element('td');
    emptyCell.textContent = 'No log entries yet.';
    empty.appendChild(emptyCell);
    ids['logs-empty'] = empty;
    rows.appendChild(empty);
    add('button', 'logs-pause', element => { element.textContent = 'Pause'; });
    add('input', 'logs-follow', element => { element.type = 'checkbox'; element.checked = true; });
    add('button', 'logs-clear');
    add('button', 'logs-lock');
    add('button', 'logs-copy');
    add('button', 'logs-download');
    add('button', 'logs-new', element => { element.hidden = true; });
    add('select', 'logs-level');
    add('input', 'logs-search', element => { element.type = 'search'; });
    add('button', 'logs-reset-filters', element => { element.hidden = true; });
    add('button', 'logs-filter-builder');
    add('dialog', 'logs-filter-dialog');
    add('form', 'logs-filter-form');
    add('select', 'logs-filter-match', element => { element.value = 'all'; });
    add('input', 'logs-filter-include', element => { element.type = 'text'; });
    add('input', 'logs-filter-exclude', element => { element.type = 'text'; });
    add('code', 'logs-filter-preview');
    add('p', 'logs-filter-error', element => { element.hidden = true; });
    add('p', 'logs-filter-note', element => { element.hidden = true; });
    add('button', 'logs-filter-clear');
    add('button', 'logs-filter-cancel');
    add('button', 'logs-filter-apply');

    const findById = (node, id) => {
        if (node.id === id) return node;
        for (const child of node.children) {
            const found = findById(child, id);
            if (found) return found;
        }
        return null;
    };
    const created = [];
    const document = {
        body,
        documentElement: body,
        hidden: false,
        listeners: {},
        getElementById(id) { return findById(body, id); },
        createElement(tag) {
            const element = new Element(tag);
            created.push(element);
            return element;
        },
        createTextNode(text) {
            const node = new Element('#text');
            node._text = String(text);
            return node;
        },
        createDocumentFragment() { return new Fragment(); },
        addEventListener(type, fn) {
            if (!this.listeners[type]) this.listeners[type] = [];
            this.listeners[type].push(fn);
        },
    };

    let nextTimerId = 1;
    const timers = new Map();
    const setTimeoutFake = (fn, delay) => {
        const id = nextTimerId;
        nextTimerId += 1;
        timers.set(id, { fn, delay });
        return id;
    };
    const clearTimeoutFake = id => timers.delete(id);
    const runTimer = async delay => {
        const entry = [...timers.entries()].find(([, timer]) => timer.delay === delay);
        assert.ok(entry, `expected a ${delay}ms timer; got ${[...timers.values()].map(t => t.delay).join(', ')}`);
        timers.delete(entry[0]);
        await entry[1].fn();
        await new Promise(setImmediate);
    };

    const requests = [];
    const responses = [...initialResponses];
    const unexpectedFetches = [];
    const fetchMock = async (url, options = {}) => {
        requests.push({ url, headers: options.headers || {}, cache: options.cache });
        const next = responses.shift();
        if (!next) {
            unexpectedFetches.push(url);
            throw new Error(`unexpected fetch ${url}`);
        }
        const spec = typeof next === 'function' ? await next(url, options) : next;
        const status = spec.status === undefined ? 200 : spec.status;
        const headerValues = spec.headers || {};
        const headers = {
            get(name) {
                const wanted = String(name).toLowerCase();
                for (const [key, value] of Object.entries(headerValues)) {
                    if (key.toLowerCase() === wanted) return value;
                }
                return null;
            },
        };
        return {
            status,
            ok: status >= 200 && status < 300,
            headers,
            async json() {
                if (typeof spec.json === 'function') return spec.json(options.signal);
                return spec.body;
            },
        };
    };

    const copiedTexts = [];
    const blobContents = new Map();
    let nextBlobUrl = 1;
    const sandbox = {
        document,
        window: null,
        sessionStorage,
        localStorage,
        fetch: fetchMock,
        AbortController: global.AbortController,
        setTimeout: setTimeoutFake,
        clearTimeout: clearTimeoutFake,
        console,
        URLSearchParams,
        navigator: {
            clipboard: {
                async writeText(text) {
                    copiedTexts.push(text);
                },
            },
        },
        Blob: class FakeBlob {
            constructor(parts, options) {
                this.parts = parts;
                this.type = options && options.type;
            }
        },
        URL: {
            createObjectURL(blob) {
                const url = `blob:test/${nextBlobUrl}`;
                nextBlobUrl += 1;
                blobContents.set(url, blob);
                return url;
            },
            revokeObjectURL(url) {
                blobContents.delete(url);
            },
        },
    };
    if (base) sandbox._BASE = base;
    sandbox.window = sandbox;
    sandbox.window.addEventListener = (type, fn) => {
        if (!sandbox.listeners) sandbox.listeners = {};
        if (!sandbox.listeners[type]) sandbox.listeners[type] = [];
        sandbox.listeners[type].push(fn);
    };
    if (typeof beforeScript === 'function') {
        beforeScript(sandbox, ids, document);
    }
    vm.createContext(sandbox);
    vm.runInContext(source, sandbox, { filename: 'app/static/js/logs.js' });

    const fireStorage = event => {
        for (const fn of (sandbox.listeners && sandbox.listeners.storage) || []) {
            fn(event);
        }
    };

    const api = {
        ids,
        requests,
        responses,
        unexpectedFetches,
        runTimer,
        timers,
        tokenInput,
        form,
        rows,
        sandbox,
        localStorage,
        sessionStorage,
        fireStorage,
        created,
        copiedTexts,
        blobContents,
    };
    activeFixtures.push(api);
    return api;
}

async function connect(f, { token = 'admin-token', remember = false } = {}) {
    f.tokenInput.value = token;
    f.ids['logs-remember'].checked = remember;
    await f.form.dispatch('submit');
}

function makeFakeLocks() {
    return {
        names: [],
        queue: Promise.resolve(),
        gate: null,
        request(name, callback) {
            this.names.push(name);
            const run = this.queue.then(async () => {
                if (this.gate) await this.gate;
                return callback();
            });
            this.queue = run.then(() => undefined, () => undefined);
            return run;
        },
    };
}

test('logs page reloads the full buffer when process_id changes even with the same PID and a fitting cursor', async () => {
    const f = fixture();

    // Initial login: old process has 20 lines; cursor becomes 20.
    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 20, { prefix: 'startup', pid: 123 }),
    });
    await connect(f);
    assert.equal(f.requests.length, 1);
    assert.equal(f.requests[0].url, '/api/logs?limit=1000');
    assert.equal(f.requests[0].headers['X-PW-Admin-Token'], 'admin-token');
    assert.equal(f.requests[0].cache, 'no-store');
    assert.equal(f.rows.children.length, 20);
    assert.match(f.rows.children[0].textContent, /startup-1/);
    assert.equal(f.ids['logs-gate'].hidden, true);
    assert.equal(f.ids['logs-view'].hidden, false);

    // Restart: same PID 123, new process_id, 60 startup lines. The poll
    // carries the old process_id. Even if a server answers the old cursor
    // with reset=false starting at line 21, the page reloads the full
    // snapshot instead of skipping lines 1-20.
    f.responses.push({
        body: makeBody('bbbbbbbbbbbbbbbb', 40, { start: 21, seqStart: 21, prefix: 'startup', pid: 123 }),
    });
    f.responses.push({
        body: makeBody('bbbbbbbbbbbbbbbb', 60, { seqStart: 1, prefix: 'startup', pid: 123 }),
    });
    await f.runTimer(2000);
    assert.deepEqual(
        f.requests.map(request => request.url),
        [
            '/api/logs?limit=1000',
            '/api/logs?limit=1000&since=20&process_id=aaaaaaaaaaaaaaaa',
            '/api/logs?limit=1000',
        ],
    );
    assert.equal(f.rows.children.length, 60);
    assert.match(f.rows.children[0].textContent, /startup-1/);
    assert.match(f.rows.children[59].textContent, /startup-60/);
    assert.match(f.ids['logs-meta'].textContent, /Server process changed/);

    // The next poll stays incremental with the new cursor and process.
    f.responses.push({
        body: {
            ...makeBody('bbbbbbbbbbbbbbbb', 1, { start: 61, seqStart: 61, prefix: 'live', pid: 123 }),
            oldest_seq: 1,
            buffered: 61,
        },
    });
    await f.runTimer(2000);
    assert.equal(f.requests.length, 4);
    assert.equal(f.requests[3].url, '/api/logs?limit=1000&since=60&process_id=bbbbbbbbbbbbbbbb');
    assert.equal(f.rows.children.length, 61);
    assert.match(f.rows.children[60].textContent, /live-61/);
    assert.doesNotMatch(f.ids['logs-meta'].textContent, /Server process changed/);
});

test('server process_id mismatch resets in one request', async () => {
    const f = fixture();
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 20) });
    await connect(f);

    f.responses.push({
        body: makeBody('bbbbbbbbbbbbbbbb', 60, { seqStart: 1, reset: true, pid: 123 }),
    });
    await f.runTimer(2000);
    assert.equal(f.requests.length, 2);
    assert.equal(f.requests[1].url, '/api/logs?limit=1000&since=20&process_id=aaaaaaaaaaaaaaaa');
    assert.equal(f.rows.children.length, 60);
    assert.match(f.rows.children[0].textContent, /startup-1/);
    assert.match(f.rows.children[59].textContent, /startup-60/);
    assert.match(f.ids['logs-meta'].textContent, /Server process changed/);
});

test('legacy process-change fallback 401 clears an unchanged remembered token', async () => {
    const local = new FakeStorage();
    const f = fixture({ localStorage: local });
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 20) });
    await connect(f, { remember: true });
    assert.equal(local.getItem('pw_logs_token'), 'admin-token');
    const saved = local.getItem('pw_logs_token_saved');

    f.responses.push({
        body: makeBody('bbbbbbbbbbbbbbbb', 20, {
            start: 21,
            seqStart: 21,
            reset: false,
        }),
    });
    f.responses.push({ status: 401 });
    await f.runTimer(2000);
    assert.equal(f.requests.length, 3);
    assert.equal(f.requests[2].url, '/api/logs?limit=1000');
    assert.equal(local.getItem('pw_logs_token'), null);
    assert.equal(local.getItem('pw_logs_token_saved'), null);
    assert.equal(f.ids['logs-remember'].checked, false);
    assert.equal(f.ids['logs-gate'].hidden, false);
    assert.equal(f.ids['logs-view'].hidden, true);
    assert.match(
        f.ids['logs-gate-error'].textContent,
        /Your logs token was rejected/
    );
    assert.ok(saved);
});

test('incremental polls trim only evicted rows and keep retained row nodes', async () => {
    const f = fixture();
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1000, { prefix: 'startup' }) });
    await connect(f);
    assert.equal(f.rows.children.length, 1000);
    const retained = f.rows.children[2];
    assert.match(retained.textContent, /startup-3/);

    f.responses.push({
        body: {
            ...makeBody('aaaaaaaaaaaaaaaa', 2, { start: 1001, seqStart: 1001, prefix: 'live' }),
            buffered: 1000,
        },
    });
    await f.runTimer(2000);
    assert.equal(f.rows.children.length, 1000);
    assert.equal(f.rows.children[0], retained);
    assert.match(f.rows.children[0].textContent, /startup-3/);
    assert.match(f.rows.children[999].textContent, /live-1002/);
    assert.match(f.ids['logs-meta'].textContent, /1000 shown of 1000 loaded/);
});

test('oversized incremental batches keep only the newest 1000 rows', async () => {
    const f = fixture();
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1) });
    await connect(f);

    f.responses.push({
        body: {
            ...makeBody('aaaaaaaaaaaaaaaa', 1001, {
                start: 2,
                seqStart: 2,
                prefix: 'live',
            }),
            buffered: 1000,
        },
    });
    await f.runTimer(2000);
    assert.equal(f.rows.children.length, 1000);
    assert.match(f.rows.children[0].textContent, /live-3/);
    assert.match(f.rows.children[999].textContent, /live-1002/);
    assert.match(f.ids['logs-meta'].textContent, /1000 shown of 1000 loaded/);
});

test('a failed poll while paused reports a paused retry state and clears on resume', async () => {
    const f = fixture();
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'old' }) });
    await connect(f);
    let release;
    const pending = new Promise((resolve, reject) => { release = reject; });
    f.responses.push(() => pending);
    const pollDone = f.runTimer(2000);
    await new Promise(setImmediate);

    await f.ids['logs-pause'].dispatch('click');
    release(new Error('boom'));
    await pollDone;
    assert.equal(f.ids['logs-connection'].textContent, 'Paused');
    assert.match(f.ids['logs-error'].textContent, /Paused; resume to retry\./);
    assert.doesNotMatch(f.ids['logs-error'].textContent, /Retrying/);
    assert.ok(![...f.timers.values()].some(timer => timer.delay === 3000));

    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 1, {
            start: 2,
            seqStart: 2,
            prefix: 'live',
        }),
    });
    await f.ids['logs-pause'].dispatch('click');
    assert.equal(f.ids['logs-error'].hidden, true);
    await f.runTimer(0);
    assert.equal(f.rows.querySelectorAll('.log-row').length, 2);
    assert.match(f.rows.children[1].textContent, /live-2/);
});

test('pause during an in-flight poll drops the batch and resume uses the old cursor', async () => {
    const f = fixture();
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 20) });
    await connect(f);
    assert.equal(f.rows.children.length, 20);

    let release;
    const pending = new Promise(resolve => { release = resolve; });
    f.responses.push(() => pending);
    const pollDone = f.runTimer(2000);
    await new Promise(setImmediate);

    await f.ids['logs-pause'].dispatch('click');
    assert.equal(f.ids['logs-pause'].textContent, 'Resume');
    assert.equal(f.ids['logs-connection'].textContent, 'Paused');

    release({ body: makeBody('aaaaaaaaaaaaaaaa', 5, { start: 21, seqStart: 21, prefix: 'live' }) });
    await pollDone;
    assert.equal(f.rows.children.length, 20);
    assert.equal(f.ids['logs-connection'].textContent, 'Paused');

    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 5, { start: 21, seqStart: 21, prefix: 'live' }) });
    await f.ids['logs-pause'].dispatch('click');
    assert.equal(f.ids['logs-pause'].textContent, 'Pause');
    await f.runTimer(0);
    assert.equal(f.requests.length, 3);
    assert.equal(f.requests[2].url, '/api/logs?limit=1000&since=20&process_id=aaaaaaaaaaaaaaaa');
    assert.equal(f.rows.children.length, 25);
    assert.match(f.rows.children[24].textContent, /live-25/);
});

test('logout and re-login ignore an in-flight poll from the previous session', async () => {
    const f = fixture();
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 2) });
    await connect(f);

    let release;
    const pending = new Promise(resolve => { release = resolve; });
    f.responses.push(() => pending);
    const oldPoll = f.runTimer(2000);
    await new Promise(setImmediate);

    await f.ids['logs-lock'].dispatch('click');
    f.responses.push({
        body: makeBody('bbbbbbbbbbbbbbbb', 2, { prefix: 'new-session' }),
    });
    await connect(f);
    assert.equal(f.ids['logs-gate'].hidden, true);
    assert.equal(f.rows.children.length, 2);
    assert.match(f.rows.children[0].textContent, /new-session-1/);

    // The old request answers 401 after the new login already succeeded. It
    // must not lock the new session or leave the loading guard stuck.
    release({ status: 401 });
    await oldPoll;
    assert.equal(f.ids['logs-gate'].hidden, true);
    assert.equal(f.rows.children.length, 2);
    assert.equal(f.ids['logs-connection'].textContent, 'Live');

    f.responses.push({
        body: makeBody('bbbbbbbbbbbbbbbb', 1, {
            start: 3,
            seqStart: 3,
            prefix: 'new-session',
        }),
    });
    await f.runTimer(2000);
    assert.equal(f.requests.length, 4);
    assert.equal(
        f.requests[3].url,
        '/api/logs?limit=1000&since=2&process_id=bbbbbbbbbbbbbbbb'
    );
    assert.equal(f.rows.children.length, 3);
    assert.match(f.rows.children[2].textContent, /new-session-3/);
});

test('stale login recheck and loading guard protect the newer session', async () => {
    let releaseStored;
    const storedPending = new Promise(resolve => { releaseStored = resolve; });
    const local = new FakeStorage();
    local.setItem('pw_logs_token', 'stored-a');
    local.setItem('pw_logs_token_saved', '1000:stored-a');
    const auto = fixture({
        localStorage: local,
        initialResponses: [
            () => storedPending,
            { body: makeBody('bbbbbbbbbbbbbbbb', 1, { prefix: 'stored-b' }) },
        ],
    });
    assert.equal(auto.requests.length, 1);
    local.setItem('pw_logs_token', 'stored-b');
    local.setItem('pw_logs_token_saved', '2000:stored-b');
    releaseStored({ body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'stored-a' }) });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(auto.requests.length, 2);
    assert.equal(auto.requests[1].headers['X-PW-Admin-Token'], 'stored-b');
    assert.equal(auto.ids['logs-gate'].hidden, true);
    assert.equal(auto.ids['logs-view'].hidden, false);
    assert.equal(local.getItem('pw_logs_token'), 'stored-b');
    assert.match(auto.rows.children[0].textContent, /stored-b-1/);

    let releaseCleared;
    const clearedPending = new Promise(resolve => { releaseCleared = resolve; });
    const local2 = new FakeStorage();
    local2.setItem('pw_logs_token', 'stored-c');
    local2.setItem('pw_logs_token_saved', '1000:stored-c');
    const cleared = fixture({
        localStorage: local2,
        initialResponses: [() => clearedPending],
    });
    local2.removeItem('pw_logs_token');
    local2.removeItem('pw_logs_token_saved');
    releaseCleared({ body: makeBody('aaaaaaaaaaaaaaaa', 1) });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(cleared.ids['logs-gate'].hidden, false);
    assert.equal(cleared.ids['logs-view'].hidden, true);
    assert.equal(cleared.ids['logs-remember'].checked, false);

    const f = fixture();
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 2) });
    await connect(f);
    let releaseOld;
    const oldPending = new Promise(resolve => { releaseOld = resolve; });
    f.responses.push(() => oldPending);
    const oldPoll = f.runTimer(2000);
    await new Promise(setImmediate);

    await f.ids['logs-lock'].dispatch('click');
    f.responses.push({ body: makeBody('bbbbbbbbbbbbbbbb', 2, { prefix: 'new' }) });
    await connect(f);
    let releaseNew;
    const newPending = new Promise(resolve => { releaseNew = resolve; });
    f.responses.push(() => newPending);
    const newPoll = f.runTimer(2000);
    await new Promise(setImmediate);
    const requestsBefore = f.requests.length;

    releaseOld({ status: 401 });
    await oldPoll;
    for (const fn of f.sandbox.document.listeners.visibilitychange || []) fn();
    await f.runTimer(0);
    assert.equal(f.requests.length, requestsBefore);

    releaseNew({
        body: makeBody('bbbbbbbbbbbbbbbb', 1, {
            start: 3,
            seqStart: 3,
            prefix: 'new',
        }),
    });
    await newPoll;
    assert.equal(f.rows.children.length, 3);
    assert.match(f.rows.children[2].textContent, /new-3/);
});

test('concurrent auto-connect with a same-token marker update still logs in', async () => {
    const local = new FakeStorage();
    local.setItem('pw_logs_token', 'shared-token');
    local.setItem('pw_logs_token_saved', '1000:first');
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    const f = fixture({
        localStorage: local,
        initialResponses: [() => pending],
    });
    assert.equal(f.requests.length, 1);
    assert.equal(f.requests[0].headers['X-PW-Admin-Token'], 'shared-token');

    // Another tab logs in with the same remembered token and writes a new marker.
    local.setItem('pw_logs_token_saved', '2000:second');
    release({ body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'shared' }) });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(f.requests.length, 1);
    assert.equal(f.ids['logs-gate'].hidden, true);
    assert.equal(f.ids['logs-view'].hidden, false);
    assert.equal(f.ids['logs-remember'].checked, true);
    assert.equal(local.getItem('pw_logs_token'), 'shared-token');
    assert.match(f.rows.children[0].textContent, /shared-1/);
});

test('auto-connect picks up a same-token remembered save made while pending', async () => {
    const local = new FakeStorage();
    const session = new FakeStorage();
    session.setItem('pw_logs_token', 'old-session');
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    const f = fixture({
        localStorage: local,
        sessionStorage: session,
        initialResponses: [() => pending],
    });
    assert.equal(f.requests[0].headers['X-PW-Admin-Token'], 'old-session');

    local.setItem('pw_logs_token', 'old-session');
    local.setItem('pw_logs_token_saved', '2000:remembered');
    release({ body: makeBody('bbbbbbbbbbbbbbbb', 1, { prefix: 'promoted' }) });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(f.requests.length, 1);
    assert.equal(f.ids['logs-gate'].hidden, true);
    assert.equal(f.ids['logs-view'].hidden, false);
    assert.equal(f.ids['logs-remember'].checked, true);
    assert.equal(local.getItem('pw_logs_token'), 'old-session');
    assert.equal(session.getItem('pw_logs_token'), null);
    assert.match(f.rows.children[0].textContent, /promoted-1/);
});

test('a second stored-token change during retry stops at the gate with an error', async () => {
    const local = new FakeStorage();
    local.setItem('pw_logs_token', 'tokA');
    local.setItem('pw_logs_token_saved', '1000:a');
    let releaseA;
    const pendingA = new Promise(resolve => { releaseA = resolve; });
    let releaseB;
    const pendingB = new Promise(resolve => { releaseB = resolve; });
    const f = fixture({
        localStorage: local,
        initialResponses: [() => pendingA, () => pendingB],
    });
    assert.equal(f.requests.length, 1);
    assert.equal(f.requests[0].headers['X-PW-Admin-Token'], 'tokA');

    local.setItem('pw_logs_token', 'tokB');
    local.setItem('pw_logs_token_saved', '2000:b');
    releaseA({ body: makeBody('bbbbbbbbbbbbbbbb', 1, { prefix: 'B' }) });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(f.requests.length, 2);
    assert.equal(f.requests[1].headers['X-PW-Admin-Token'], 'tokB');

    local.setItem('pw_logs_token', 'tokC');
    local.setItem('pw_logs_token_saved', '3000:c');
    releaseB({ body: makeBody('cccccccccccccccc', 1, { prefix: 'C' }) });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(f.requests.length, 2);
    assert.equal(local.getItem('pw_logs_token'), 'tokC');
    assert.equal(local.getItem('pw_logs_token_saved'), '3000:c');
    assert.equal(f.ids['logs-gate'].hidden, false);
    assert.equal(f.ids['logs-view'].hidden, true);
    assert.equal(f.ids['logs-gate-error'].hidden, false);
    assert.match(
        f.ids['logs-gate-error'].textContent,
        /newer remembered token/
    );
    assert.equal(f.ids['logs-remember'].checked, true);
    assert.equal(f.tokenInput.focused, true);
});

test('a stale stored-token 401 retries once with a newer stored token', async () => {
    const local = new FakeStorage();
    local.setItem('pw_logs_token', 'old-token');
    local.setItem('pw_logs_token_saved', '1000:old');
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    const f = fixture({
        localStorage: local,
        initialResponses: [
            () => pending,
            { body: makeBody('cccccccccccccccc', 1, { prefix: 'new-token' }) },
        ],
    });
    assert.equal(f.requests[0].headers['X-PW-Admin-Token'], 'old-token');

    local.setItem('pw_logs_token', 'newer-token');
    local.setItem('pw_logs_token_saved', '2000:newer');
    release({ status: 401 });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(f.requests.length, 2);
    assert.equal(f.requests[1].headers['X-PW-Admin-Token'], 'newer-token');
    assert.equal(f.ids['logs-gate'].hidden, true);
    assert.equal(f.ids['logs-view'].hidden, false);
    assert.equal(f.ids['logs-gate-error'].hidden, true);
    assert.equal(local.getItem('pw_logs_token'), 'newer-token');
    assert.equal(f.ids['logs-remember'].checked, true);
    assert.match(f.rows.children[0].textContent, /new-token-1/);
});

test('session auto-connect preserves a newer remembered token after Remember toggles off', async () => {
    const local = new FakeStorage();
    const session = new FakeStorage();
    session.setItem('pw_logs_token', 'tokS');
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    const f = fixture({
        localStorage: local,
        sessionStorage: session,
        initialResponses: [
            () => pending,
            { body: makeBody('bbbbbbbbbbbbbbbb', 1, { prefix: 'B' }) },
        ],
    });
    assert.equal(f.requests.length, 1);
    assert.equal(f.requests[0].headers['X-PW-Admin-Token'], 'tokS');
    assert.equal(f.ids['logs-remember'].checked, false);

    const rememberBox = f.ids['logs-remember'];
    rememberBox.checked = true;
    await rememberBox.dispatch('change');
    rememberBox.checked = false;
    await rememberBox.dispatch('change');

    local.setItem('pw_logs_token', 'tokB');
    local.setItem('pw_logs_token_saved', '2000:other');
    release({ body: makeBody('cccccccccccccccc', 1, { prefix: 'staleS' }) });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(f.requests.length, 1);
    assert.equal(f.ids['logs-gate'].hidden, false);
    assert.equal(f.ids['logs-view'].hidden, true);
    assert.equal(local.getItem('pw_logs_token'), 'tokB');
    assert.equal(local.getItem('pw_logs_token_saved'), '2000:other');
    assert.equal(local.getItem('pw_logs_token_removed'), null);
    assert.equal(session.getItem('pw_logs_token'), null);
    // The newer remembered token is kept, so the gate reflects that state.
    assert.equal(rememberBox.checked, true);
    assert.match(
        f.ids['logs-gate-error'].textContent,
        /newer remembered token/
    );
});

test('a remembered token takes precedence over an older session-only token on reload', async () => {
    const local = new FakeStorage();
    const session = new FakeStorage();
    session.setItem('pw_logs_token', 'old-session');
    local.setItem('pw_logs_token', 'new-remembered');
    local.setItem('pw_logs_token_saved', '2000:new');
    const f = fixture({
        localStorage: local,
        sessionStorage: session,
        initialResponses: [{
            body: makeBody('bbbbbbbbbbbbbbbb', 1, { prefix: 'remembered' }),
        }],
    });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(f.requests.length, 1);
    assert.equal(f.requests[0].headers['X-PW-Admin-Token'], 'new-remembered');
    assert.equal(f.ids['logs-gate'].hidden, true);
    assert.equal(f.ids['logs-view'].hidden, false);
    assert.equal(local.getItem('pw_logs_token'), 'new-remembered');
    assert.equal(session.getItem('pw_logs_token'), null);
    assert.equal(f.ids['logs-remember'].checked, true);
    assert.match(f.rows.children[0].textContent, /remembered-1/);
});

test('a stale session auto-connect retries with a remembered token saved while pending', async () => {
    const local = new FakeStorage();
    const session = new FakeStorage();
    session.setItem('pw_logs_token', 'old-session');
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    const f = fixture({
        localStorage: local,
        sessionStorage: session,
        initialResponses: [
            () => pending,
            {
                body: makeBody('bbbbbbbbbbbbbbbb', 1, { prefix: 'new-remembered' }),
            },
        ],
    });
    assert.equal(f.requests[0].headers['X-PW-Admin-Token'], 'old-session');

    local.setItem('pw_logs_token', 'new-remembered');
    local.setItem('pw_logs_token_saved', '2000:new');
    release({ status: 401 });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(f.requests.length, 2);
    assert.equal(f.requests[1].headers['X-PW-Admin-Token'], 'new-remembered');
    assert.equal(local.getItem('pw_logs_token'), 'new-remembered');
    assert.match(local.getItem('pw_logs_token_saved'), /^\d+:/);
    assert.equal(session.getItem('pw_logs_token'), null);
    assert.equal(f.ids['logs-remember'].checked, true);
    assert.equal(f.ids['logs-gate-error'].hidden, true);
    assert.equal(f.ids['logs-gate'].hidden, true);
    assert.equal(f.ids['logs-view'].hidden, false);
    assert.match(f.rows.children[0].textContent, /new-remembered-1/);
});

test('an unchanged rejected remembered token is cleared on auto-connect', async () => {
    const local = new FakeStorage();
    local.setItem('pw_logs_token', 'bad-token');
    local.setItem('pw_logs_token_saved', '1000:bad');
    const f = fixture({
        localStorage: local,
        initialResponses: [{ status: 401 }],
    });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(f.requests.length, 1);
    assert.equal(f.requests[0].headers['X-PW-Admin-Token'], 'bad-token');
    assert.equal(local.getItem('pw_logs_token'), null);
    assert.equal(f.ids['logs-remember'].checked, false);
    assert.equal(f.ids['logs-gate'].hidden, false);
    assert.equal(f.ids['logs-view'].hidden, true);
    assert.match(f.ids['logs-gate-error'].textContent, /Stored logs token was rejected/);

    // Remembered tokens stored before the saved-marker key existed are still
    // cleared when rejected instead of being mistaken for a newer shared token.
    const legacy = new FakeStorage();
    legacy.setItem('pw_logs_token', 'legacy-bad-token');
    const legacyTab = fixture({
        localStorage: legacy,
        initialResponses: [{ status: 401 }],
    });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(legacyTab.requests.length, 1);
    assert.equal(legacy.getItem('pw_logs_token'), null);
    assert.equal(legacyTab.ids['logs-remember'].checked, false);
    assert.match(
        legacyTab.ids['logs-gate-error'].textContent,
        /Stored logs token was rejected/
    );
});

test('request timeout stays active while the response body is parsed', async () => {
    const f = fixture();
    f.responses.push({
        status: 200,
        json: signal => new Promise((resolve, reject) => {
            signal.addEventListener('abort', () => {
                reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
            });
        }),
    });
    f.tokenInput.value = 'admin-token';
    const submit = f.form.dispatch('submit');
    await new Promise(setImmediate);
    assert.ok(
        [...f.timers.values()].some(timer => timer.delay === 15000),
        'body parse must still be guarded by the request timer'
    );

    await Promise.all([f.runTimer(15000), submit]);
    assert.equal(f.requests.length, 1);
    assert.equal(f.ids['logs-view'].hidden, true);
    assert.match(f.ids['logs-gate-error'].textContent, /server timeout/);
    assert.ok(![...f.timers.values()].some(timer => timer.delay === 15000));
});

test('proxy base prefixes the API and scopes token storage per instance', async () => {
    for (const [base, expectedUrl] of [
        ['/api', '/api/api/logs?limit=1000'],
        ['/ap', '/ap/api/logs?limit=1000'],
        ['/pws', '/pws/api/logs?limit=1000'],
    ]) {
        const f = fixture({ base });
        f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1) });
        await connect(f, { remember: true });
        assert.equal(f.requests[0].url, expectedUrl);
        assert.equal(f.localStorage.getItem(`pw_logs_token:${base}`), 'admin-token');
        assert.match(
            f.localStorage.getItem(`pw_logs_token_saved:${base}`),
            /^\d+:/
        );
        assert.equal(f.localStorage.getItem('pw_logs_token'), null);
        assert.equal(f.sessionStorage.getItem('pw_logs_token'), null);
    }
    const plain = fixture();
    plain.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1) });
    await connect(plain, { remember: true });
    assert.equal(plain.localStorage.getItem('pw_logs_token'), 'admin-token');
});

test('logout broadcasts a marker and clears session tokens in other tabs', async () => {
    const f = fixture();
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1) });
    await connect(f, { remember: false });
    assert.equal(f.sessionStorage.getItem('pw_logs_token'), 'admin-token');
    assert.equal(f.localStorage.getItem('pw_logs_token'), null);

    await f.ids['logs-lock'].dispatch('click');
    assert.equal(f.ids['logs-gate'].hidden, false);
    assert.equal(f.sessionStorage.getItem('pw_logs_token'), null);
    assert.ok(f.localStorage.getItem('pw_logs_logout'));

    // Receiver tab with a sessionStorage-only token.
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1) });
    await connect(f, { remember: false });
    assert.equal(f.ids['logs-gate'].hidden, true);
    assert.equal(f.sessionStorage.getItem('pw_logs_token'), 'admin-token');
    f.fireStorage({ key: 'pw_logs_logout', newValue: 'other-tab' });
    await new Promise(setImmediate);
    assert.equal(f.ids['logs-gate'].hidden, false);
    assert.equal(f.sessionStorage.getItem('pw_logs_token'), null);

    // Receiver tab with a remembered token also clears localStorage.
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1) });
    await connect(f, { remember: true });
    assert.equal(f.localStorage.getItem('pw_logs_token'), 'admin-token');
    f.fireStorage({ key: 'pw_logs_logout', newValue: 'other-tab-2' });
    await new Promise(setImmediate);
    assert.equal(f.ids['logs-gate'].hidden, false);
    assert.equal(f.localStorage.getItem('pw_logs_token'), null);
});

test('cross-tab logout aborts an in-flight manual login before it stores the token', async () => {
    const f = fixture();

    let release;
    const pending = new Promise(resolve => { release = resolve; });
    f.responses.push(() => pending);
    f.tokenInput.value = 'tokB';
    f.ids['logs-remember'].checked = true;
    const submit = f.form.dispatch('submit');
    await new Promise(setImmediate);

    f.fireStorage({ key: 'pw_logs_logout', newValue: 'other-tab' });
    release({ body: makeBody('aaaaaaaaaaaaaaaa', 2) });
    await submit;
    assert.equal(f.ids['logs-gate'].hidden, false);
    assert.equal(f.ids['logs-view'].hidden, true);
    assert.equal(f.localStorage.getItem('pw_logs_token'), null);
    assert.equal(f.sessionStorage.getItem('pw_logs_token'), null);
    assert.equal(f.rows.querySelectorAll('.log-row').length, 0);

    // Removing the remembered token key in another tab has the same effect.
    f.localStorage.setItem('pw_logs_token', 'old-remembered');
    f.localStorage.setItem('pw_logs_token_saved', '1000:old');
    let release2;
    const pending2 = new Promise(resolve => { release2 = resolve; });
    f.responses.push(() => pending2);
    f.tokenInput.value = 'tokC';
    const submit2 = f.form.dispatch('submit');
    await new Promise(setImmediate);
    f.localStorage.setItem('pw_logs_token_removed', '9999999999999:current');
    f.localStorage.removeItem('pw_logs_token');
    f.localStorage.removeItem('pw_logs_token_saved');
    f.fireStorage({
        key: 'pw_logs_token',
        oldValue: 'old-remembered',
        newValue: null,
    });
    release2({ body: makeBody('aaaaaaaaaaaaaaaa', 2) });
    await submit2;
    assert.equal(f.ids['logs-gate'].hidden, false);
    assert.equal(f.ids['logs-view'].hidden, true);
    assert.equal(f.localStorage.getItem('pw_logs_token'), null);

    // A fresh manual login still works after those aborted attempts.
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'fresh' }) });
    await connect(f, { remember: true });
    assert.equal(f.ids['logs-gate'].hidden, true);
    assert.equal(f.ids['logs-view'].hidden, false);
    assert.match(f.rows.children[0].textContent, /fresh-1/);
    assert.equal(f.localStorage.getItem('pw_logs_token'), 'admin-token');
});

test('a new login can start immediately after cross-tab logout aborts a pending attempt', async () => {
    const f = fixture();
    let releaseFirst;
    const firstPending = new Promise(resolve => { releaseFirst = resolve; });
    f.responses.push(() => firstPending);
    f.tokenInput.value = 'first-token';
    f.ids['logs-remember'].checked = true;
    const firstSubmit = f.form.dispatch('submit');
    await new Promise(setImmediate);
    const submitButton = f.form.querySelector('button[type="submit"]');
    assert.equal(f.requests.length, 1);
    assert.equal(submitButton.disabled, true);

    f.fireStorage({
        key: 'pw_logs_logout',
        newValue: '9999999999999:other-tab',
    });
    assert.equal(submitButton.disabled, false);
    assert.equal(submitButton.textContent, 'Connect');
    assert.equal(f.ids['logs-gate'].hidden, false);

    f.tokenInput.value = 'second-token';
    f.ids['logs-remember'].checked = true;
    f.responses.push({
        body: makeBody('bbbbbbbbbbbbbbbb', 1, { prefix: 'second' }),
    });
    await f.form.dispatch('submit');
    assert.equal(f.requests.length, 2);
    assert.equal(f.requests[1].headers['X-PW-Admin-Token'], 'second-token');
    assert.equal(f.ids['logs-gate'].hidden, true);
    assert.equal(f.ids['logs-view'].hidden, false);
    assert.equal(f.localStorage.getItem('pw_logs_token'), 'second-token');
    assert.match(f.rows.children[0].textContent, /second-1/);

    // The stale attempt settling late must not touch the newer session.
    releaseFirst({ status: 401 });
    await firstSubmit;
    assert.equal(f.ids['logs-gate'].hidden, true);
    assert.equal(f.ids['logs-view'].hidden, false);
    assert.equal(f.localStorage.getItem('pw_logs_token'), 'second-token');
    assert.equal(f.sessionStorage.getItem('pw_logs_token'), null);
    assert.match(f.rows.children[0].textContent, /second-1/);
});

test('a manual login supersedes a pending stored-token auto-connect', async () => {
    const local = new FakeStorage();
    local.setItem('pw_logs_token', 'stored-token');
    local.setItem('pw_logs_token_saved', '1000:stored');
    let releaseAuto;
    const autoPending = new Promise(resolve => { releaseAuto = resolve; });
    const f = fixture({
        localStorage: local,
        initialResponses: [() => autoPending],
    });
    assert.equal(f.requests.length, 1);
    assert.equal(f.requests[0].headers['X-PW-Admin-Token'], 'stored-token');
    assert.equal(f.form.querySelector('button[type="submit"]').disabled, false);

    f.tokenInput.value = 'manual-token';
    f.ids['logs-remember'].checked = true;
    f.responses.push({
        body: makeBody('cccccccccccccccc', 1, { prefix: 'manual' }),
    });
    await f.form.dispatch('submit');
    assert.equal(f.requests.length, 2);
    assert.equal(f.requests[1].headers['X-PW-Admin-Token'], 'manual-token');
    assert.equal(f.ids['logs-gate'].hidden, true);
    assert.equal(f.ids['logs-view'].hidden, false);
    assert.equal(local.getItem('pw_logs_token'), 'manual-token');
    assert.match(f.rows.children[0].textContent, /manual-1/);

    // The superseded stored-token request must not overwrite or lock it.
    releaseAuto({ status: 401 });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(f.ids['logs-gate'].hidden, true);
    assert.equal(f.ids['logs-view'].hidden, false);
    assert.equal(local.getItem('pw_logs_token'), 'manual-token');
    assert.equal(f.ids['logs-gate-error'].hidden, true);
    assert.match(f.rows.children[0].textContent, /manual-1/);
});

test('clear view discards a poll captured before the clear and advances the cursor', async () => {
    const f = fixture();
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 2, { prefix: 'old' }) });
    await connect(f);
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    f.responses.push(() => pending);
    const pollDone = f.runTimer(2000);
    await new Promise(setImmediate);

    f.responses.push({ body: makeSyncBody('aaaaaaaaaaaaaaaa', 4) });
    await f.ids['logs-clear'].dispatch('click');
    assert.equal(
        f.requests[f.requests.length - 1].url,
        '/api/logs?limit=1&since=9007199254740991'
    );
    assert.equal(f.rows.querySelectorAll('.log-row').length, 0);
    release({
        body: makeBody('aaaaaaaaaaaaaaaa', 2, {
            start: 3,
            seqStart: 3,
            prefix: 'inflight',
        }),
    });
    await pollDone;
    assert.equal(f.rows.querySelectorAll('.log-row').length, 0);
    assert.match(f.rows.textContent, /View cleared locally/);

    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 1, {
            start: 5,
            seqStart: 5,
            prefix: 'after',
        }),
    });
    await f.runTimer(2000);
    assert.equal(
        f.requests[f.requests.length - 1].url,
        '/api/logs?limit=1000&since=2&process_id=aaaaaaaaaaaaaaaa'
    );
    assert.equal(f.rows.querySelectorAll('.log-row').length, 1);
    assert.match(f.rows.children[0].textContent, /after-5/);
});

test('pause, clear and resume show entries returned after the clear', async () => {
    const f = fixture();
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 2, { prefix: 'old' }) });
    await connect(f);
    await f.ids['logs-pause'].dispatch('click');
    f.responses.push({ body: makeSyncBody('aaaaaaaaaaaaaaaa', 2) });
    await f.ids['logs-clear'].dispatch('click');
    assert.equal(f.ids['logs-connection'].textContent, 'Paused');
    assert.equal(
        f.requests[f.requests.length - 1].url,
        '/api/logs?limit=1&since=9007199254740991'
    );
    assert.ok(![...f.timers.values()].some(timer => timer.delay === 2000));
    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 2, {
            start: 3,
            seqStart: 3,
            prefix: 'after-clear-while-paused',
        }),
    });
    await f.ids['logs-pause'].dispatch('click');
    await f.runTimer(0);
    assert.equal(f.rows.querySelectorAll('.log-row').length, 2);
    assert.match(f.rows.textContent, /after-clear-while-paused-3/);
    assert.match(f.rows.textContent, /after-clear-while-paused-4/);

    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 1, {
            start: 5,
            seqStart: 5,
            prefix: 'later',
        }),
    });
    await f.runTimer(2000);
    assert.equal(
        f.requests[f.requests.length - 1].url,
        '/api/logs?limit=1000&since=4&process_id=aaaaaaaaaaaaaaaa'
    );
    assert.equal(f.rows.querySelectorAll('.log-row').length, 3);
    assert.match(f.rows.children[2].textContent, /later-5/);
});

test('clear on a fresh empty view does not discard an in-flight poll', async () => {
    const f = fixture();
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 0) });
    await connect(f);
    assert.equal(f.rows.querySelectorAll('.log-row').length, 0);
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    f.responses.push(() => pending);
    const pollDone = f.runTimer(2000);
    await new Promise(setImmediate);

    await f.ids['logs-clear'].dispatch('click');
    release({
        body: makeBody('aaaaaaaaaaaaaaaa', 2, {
            seqStart: 1,
            prefix: 'fresh-empty',
        }),
    });
    await pollDone;
    assert.equal(f.rows.querySelectorAll('.log-row').length, 2);
    assert.match(f.rows.textContent, /fresh-empty-1/);
    assert.match(f.rows.textContent, /fresh-empty-2/);
    const meta = f.ids['logs-meta'].textContent;
    assert.match(meta, /Server buffer 2\/1000/);
    assert.doesNotMatch(meta, /already empty/);
    assert.doesNotMatch(meta, /server buffer is unchanged/);
});

test('clear view keeps clear-sync polling when a pre-clear poll fails', async () => {
    const f = fixture();
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 5, { prefix: 'old' }) });
    await connect(f);
    let release;
    const pending = new Promise((resolve, reject) => {
        release = { resolve, reject };
    });
    f.responses.push(() => pending);
    const pollDone = f.runTimer(2000);
    await new Promise(setImmediate);

    f.responses.push({ body: makeSyncBody('aaaaaaaaaaaaaaaa', 5) });
    await f.ids['logs-clear'].dispatch('click');
    assert.equal(f.rows.querySelectorAll('.log-row').length, 0);
    release.reject(new Error('boom'));
    await pollDone;
    assert.equal(f.ids['logs-error'].hidden, true);
    assert.equal(f.ids['logs-connection'].textContent, 'Live');
    assert.ok(![...f.timers.values()].some(timer => timer.delay === 3000));
    assert.ok([...f.timers.values()].some(timer => timer.delay === 2000));

    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 3, {
            start: 6,
            seqStart: 6,
            prefix: 'after-clear',
        }),
    });
    await f.runTimer(2000);
    assert.equal(f.rows.querySelectorAll('.log-row').length, 3);
    assert.match(f.rows.textContent, /after-clear-6/);
    assert.match(f.rows.textContent, /after-clear-8/);
    assert.doesNotMatch(f.rows.textContent, /View cleared locally/);
});

test('a discarded reset poll after a synced clear does not overwrite clear metadata or status', async () => {
    const f = fixture();
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 2, { prefix: 'old' }) });
    await connect(f);
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    f.responses.push(() => pending);
    const pollDone = f.runTimer(2000);
    await new Promise(setImmediate);

    f.responses.push({ body: makeSyncBody('aaaaaaaaaaaaaaaa', 2) });
    await f.ids['logs-clear'].dispatch('click');
    assert.match(f.ids['logs-meta'].textContent, /server buffer is unchanged \(2 entries\)/);
    release({
        body: makeBody('aaaaaaaaaaaaaaaa', 3, {
            seqStart: 1,
            prefix: 'restored',
            reset: true,
        }),
    });
    await pollDone;
    assert.equal(f.rows.querySelectorAll('.log-row').length, 0);
    const meta = f.ids['logs-meta'].textContent;
    assert.match(meta, /server buffer is unchanged \(2 entries\)/);
    assert.match(meta, /Server buffer 2\/1000/);
    assert.doesNotMatch(meta, /Server buffer 3\/1000/);
    assert.doesNotMatch(meta, /Log buffer reset/);
});

test('clear view discards entries from a process-change fallback poll', async () => {
    const f = fixture();
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 2, { prefix: 'old' }) });
    await connect(f);
    f.responses.push({
        body: makeBody('bbbbbbbbbbbbbbbb', 1, {
            start: 3,
            seqStart: 3,
            reset: false,
        }),
    });
    let releaseFallback;
    const fallbackPending = new Promise(resolve => { releaseFallback = resolve; });
    f.responses.push(() => fallbackPending);
    const pollDone = f.runTimer(2000);
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(f.requests.length, 3);
    assert.equal(f.requests[2].url, '/api/logs?limit=1000');

    f.responses.push({ body: makeSyncBody('bbbbbbbbbbbbbbbb', 4) });
    await f.ids['logs-clear'].dispatch('click');
    releaseFallback({
        body: makeBody('bbbbbbbbbbbbbbbb', 4, {
            start: 1,
            seqStart: 1,
            prefix: 'fallback',
        }),
    });
    await pollDone;
    assert.equal(f.rows.querySelectorAll('.log-row').length, 0);
    assert.match(f.rows.textContent, /View cleared locally/);
    assert.match(f.ids['logs-meta'].textContent, /Server process changed/);

    f.responses.push({
        body: makeBody('bbbbbbbbbbbbbbbb', 1, {
            start: 5,
            seqStart: 5,
            prefix: 'after',
        }),
    });
    await f.runTimer(2000);
    assert.equal(
        f.requests[f.requests.length - 1].url,
        '/api/logs?limit=1000&process_id=bbbbbbbbbbbbbbbb'
    );
    assert.equal(f.rows.querySelectorAll('.log-row').length, 1);
    assert.match(f.rows.children[0].textContent, /after-5/);
});

test('clear while paused suppresses entries accumulated before the clear', async () => {
    const f = fixture();
    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 2, { prefix: 'old' }),
    });
    await connect(f);
    await f.ids['logs-pause'].dispatch('click');

    // Logs 3-5 accumulate on the server while polling is paused.
    f.responses.push({
        body: makeSyncBody('aaaaaaaaaaaaaaaa', 5, { buffered: 5 }),
    });
    await f.ids['logs-clear'].dispatch('click');
    assert.equal(
        f.requests[f.requests.length - 1].url,
        '/api/logs?limit=1&since=9007199254740991'
    );
    assert.equal(f.rows.querySelectorAll('.log-row').length, 0);

    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 1, {
            start: 6,
            seqStart: 6,
            prefix: 'after-clear',
        }),
    });
    await f.ids['logs-pause'].dispatch('click');
    await f.runTimer(0);
    assert.equal(
        f.requests[f.requests.length - 1].url,
        '/api/logs?limit=1000&since=2&process_id=aaaaaaaaaaaaaaaa'
    );
    assert.equal(f.rows.querySelectorAll('.log-row').length, 1);
    assert.match(f.rows.textContent, /after-clear-6/);
    assert.doesNotMatch(f.rows.textContent, /old-1/);
});

test('clear and pause keep the clear sync boundary instead of skipping its batch', async () => {
    const f = fixture();
    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 2, { prefix: 'old' }),
    });
    await connect(f);

    let release;
    const pending = new Promise(resolve => { release = resolve; });
    f.responses.push(() => pending);
    const pollDone = f.runTimer(2000);
    await new Promise(setImmediate);

    f.responses.push({ body: makeSyncBody('aaaaaaaaaaaaaaaa', 2) });
    await f.ids['logs-clear'].dispatch('click');
    await f.ids['logs-pause'].dispatch('click');
    release({
        body: makeBody('aaaaaaaaaaaaaaaa', 2, {
            start: 3,
            seqStart: 3,
            prefix: 'after-boundary',
        }),
    });
    await pollDone;
    assert.equal(f.rows.querySelectorAll('.log-row').length, 0);
    assert.match(f.rows.textContent, /View cleared locally/);

    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 3, {
            start: 3,
            seqStart: 3,
            prefix: 'after-boundary',
        }),
    });
    await f.ids['logs-pause'].dispatch('click');
    await f.runTimer(0);
    assert.equal(
        f.requests[f.requests.length - 1].url,
        '/api/logs?limit=1000&since=2&process_id=aaaaaaaaaaaaaaaa'
    );
    assert.equal(f.rows.querySelectorAll('.log-row').length, 3);
    assert.match(f.rows.textContent, /after-boundary-3/);
    assert.match(f.rows.textContent, /after-boundary-4/);
    assert.match(f.rows.textContent, /after-boundary-5/);
});

test('an in-flight poll does not advance past the clear sync boundary', async () => {
    const f = fixture();
    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 2, { prefix: 'old' }),
    });
    await connect(f);

    let release;
    const pending = new Promise(resolve => { release = resolve; });
    f.responses.push(() => pending);
    const pollDone = f.runTimer(2000);
    await new Promise(setImmediate);

    f.responses.push({ body: makeSyncBody('aaaaaaaaaaaaaaaa', 2) });
    await f.ids['logs-clear'].dispatch('click');
    release({
        body: makeBody('aaaaaaaaaaaaaaaa', 2, {
            start: 3,
            seqStart: 3,
            prefix: 'after-clear',
        }),
    });
    await pollDone;
    assert.equal(f.rows.querySelectorAll('.log-row').length, 0);

    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 3, {
            start: 3,
            seqStart: 3,
            prefix: 'after-clear',
        }),
    });
    await f.runTimer(2000);
    assert.equal(
        f.requests[f.requests.length - 1].url,
        '/api/logs?limit=1000&since=2&process_id=aaaaaaaaaaaaaaaa'
    );
    assert.equal(f.rows.querySelectorAll('.log-row').length, 3);
    assert.match(f.rows.textContent, /after-clear-3/);
    assert.match(f.rows.textContent, /after-clear-4/);
    assert.match(f.rows.textContent, /after-clear-5/);
});

test('a failed clear cursor sync retries before polling and keeps the boundary', async () => {
    const f = fixture();
    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 2, { prefix: 'old' }),
    });
    await connect(f);

    f.responses.push({ status: 500, body: { detail: 'sync failed' } });
    await f.ids['logs-clear'].dispatch('click');
    assert.match(f.ids['logs-error'].textContent, /Connection problem/);
    assert.equal(f.ids['logs-connection'].textContent, 'Disconnected');
    assert.ok([...f.timers.values()].some(timer => timer.delay === 3000));

    f.responses.push({
        body: makeSyncBody('aaaaaaaaaaaaaaaa', 5, { buffered: 5 }),
    });
    await f.runTimer(3000);
    assert.equal(
        f.requests[f.requests.length - 1].url,
        '/api/logs?limit=1&since=9007199254740991'
    );
    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 1, {
            start: 6,
            seqStart: 6,
            prefix: 'after-retry',
        }),
    });
    await f.runTimer(0);
    assert.equal(
        f.requests[f.requests.length - 1].url,
        '/api/logs?limit=1000&since=2&process_id=aaaaaaaaaaaaaaaa'
    );
    assert.equal(f.rows.querySelectorAll('.log-row').length, 1);
    assert.match(f.rows.textContent, /after-retry-6/);
    assert.doesNotMatch(f.rows.textContent, /old-1/);
});

test('a paused clear cursor sync failure retries on resume', async () => {
    const f = fixture();
    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 2, { prefix: 'old' }),
    });
    await connect(f);
    await f.ids['logs-pause'].dispatch('click');

    f.responses.push({ status: 500, body: { detail: 'sync failed' } });
    await f.ids['logs-clear'].dispatch('click');
    assert.equal(f.ids['logs-connection'].textContent, 'Paused');
    assert.match(f.ids['logs-error'].textContent, /Paused; resume to retry\./);
    assert.ok(![...f.timers.values()].some(timer => timer.delay === 3000));

    f.responses.push({
        body: makeSyncBody('aaaaaaaaaaaaaaaa', 5, { buffered: 5 }),
    });
    await f.ids['logs-pause'].dispatch('click');
    await f.runTimer(0);
    assert.equal(
        f.requests[f.requests.length - 1].url,
        '/api/logs?limit=1&since=9007199254740991'
    );
    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 1, {
            start: 6,
            seqStart: 6,
            prefix: 'after-resume',
        }),
    });
    await f.runTimer(0);
    assert.equal(
        f.requests[f.requests.length - 1].url,
        '/api/logs?limit=1000&since=2&process_id=aaaaaaaaaaaaaaaa'
    );
    assert.equal(f.rows.querySelectorAll('.log-row').length, 1);
    assert.match(f.rows.textContent, /after-resume-6/);
    assert.doesNotMatch(f.rows.textContent, /old-1/);
});

test('a clear cursor sync 401 locks and clears the remembered token', async () => {
    const local = new FakeStorage();
    const f = fixture({ localStorage: local });
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 2) });
    await connect(f, { token: 'old-token', remember: true });
    assert.equal(local.getItem('pw_logs_token'), 'old-token');

    f.responses.push({ status: 401 });
    await f.ids['logs-clear'].dispatch('click');
    assert.equal(f.ids['logs-gate'].hidden, false);
    assert.equal(f.ids['logs-view'].hidden, true);
    assert.match(f.ids['logs-gate-error'].textContent, /rejected/);
    assert.equal(local.getItem('pw_logs_token'), null);
    assert.equal(local.getItem('pw_logs_token_saved'), null);
    assert.match(local.getItem('pw_logs_token_removed'), /^rejected:/);
});

test('resume while a clear cursor sync is in flight polls immediately after sync', async () => {
    const f = fixture();
    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 2, { prefix: 'old' }),
    });
    await connect(f);
    await f.ids['logs-pause'].dispatch('click');

    let releaseSync;
    const syncPending = new Promise(resolve => { releaseSync = resolve; });
    f.responses.push(() => syncPending);
    await f.ids['logs-clear'].dispatch('click');
    assert.equal(
        f.requests[f.requests.length - 1].url,
        '/api/logs?limit=1&since=9007199254740991'
    );

    await f.ids['logs-pause'].dispatch('click');
    await f.runTimer(0);
    assert.ok(![...f.timers.values()].some(timer => timer.delay === 2000));

    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 1, {
            start: 3,
            seqStart: 3,
            prefix: 'after',
        }),
    });
    releaseSync({ body: makeSyncBody('aaaaaaaaaaaaaaaa', 2) });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.ok([...f.timers.values()].some(timer => timer.delay === 0));
    await f.runTimer(0);
    assert.equal(f.rows.querySelectorAll('.log-row').length, 1);
    assert.match(f.rows.textContent, /after-3/);
});

test('a stale 401 cleanup preserves a remembered token saved during its race window', async () => {
    class HookStorage {
        constructor() {
            this.inner = new FakeStorage();
            this.armed = false;
            this.count = 0;
            this.hook = null;
        }
        getItem(key) {
            const value = this.inner.getItem(key);
            if (this.armed && key === 'pw_logs_token') {
                this.count += 1;
                if (this.count === 2 && this.hook) this.hook();
                return this.inner.getItem(key);
            }
            return value;
        }
        setItem(key, value) {
            return this.inner.setItem(key, value);
        }
        removeItem(key) {
            return this.inner.removeItem(key);
        }
    }

    const shared = new HookStorage();
    const f = fixture({ localStorage: shared });
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 2) });
    await connect(f, { token: 'old-token', remember: true });
    f.responses.push({ status: 401 });
    shared.armed = true;
    shared.hook = () => {
        shared.inner.setItem('pw_logs_token_saved', 'newer:M2');
        shared.inner.setItem('pw_logs_token', 'new-token');
    };
    await f.runTimer(2000);
    assert.equal(shared.inner.getItem('pw_logs_token'), 'new-token');
    assert.equal(shared.inner.getItem('pw_logs_token_saved'), 'newer:M2');
    assert.equal(shared.inner.getItem('pw_logs_token_removed'), null);
    assert.equal(f.ids['logs-gate'].hidden, false);
    assert.equal(f.ids['logs-view'].hidden, true);
    assert.equal(f.ids['logs-remember'].checked, true);
    assert.match(
        f.ids['logs-gate-error'].textContent,
        /Your logs token was rejected/
    );
});

test('concurrent stored-token auto-connect 401 shows the rejection in both tabs', async () => {
    const local = new FakeStorage();
    local.setItem('pw_logs_token', 'bad-token');
    local.setItem('pw_logs_token_saved', '1000:m');
    let releaseA;
    const pendingA = new Promise(resolve => { releaseA = resolve; });
    let releaseB;
    const pendingB = new Promise(resolve => { releaseB = resolve; });
    const tabA = fixture({
        localStorage: local,
        initialResponses: [() => pendingA],
    });
    const tabB = fixture({
        localStorage: local,
        initialResponses: [() => pendingB],
    });
    releaseA({ status: 401 });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(local.getItem('pw_logs_token'), null);
    assert.match(local.getItem('pw_logs_token_removed'), /^rejected:/);

    releaseB({ status: 401 });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    for (const tab of [tabA, tabB]) {
        assert.equal(tab.ids['logs-gate'].hidden, false);
        assert.equal(tab.ids['logs-view'].hidden, true);
        assert.equal(tab.ids['logs-gate-error'].hidden, false);
        assert.match(
            tab.ids['logs-gate-error'].textContent,
            /Stored logs token was rejected/
        );
        assert.equal(tab.tokenInput.focused, true);
    }
});

test('a backward clock adjustment does not ignore a current cross-tab logout', async () => {
    const local = new FakeStorage();
    const f = fixture({ localStorage: local });
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 2) });
    await connect(f, { token: 'secret', remember: true });
    const back = Date.now() - 3600 * 1000;
    vm.runInContext(`Date.now = () => ${back};`, f.sandbox);

    local.setItem('pw_logs_logout', `${back}:other-tab`);
    local.setItem('pw_logs_token_removed', `${back}:removed`);
    local.removeItem('pw_logs_token');
    local.removeItem('pw_logs_token_saved');
    f.fireStorage({
        key: 'pw_logs_logout',
        oldValue: null,
        newValue: `${back}:other-tab`,
    });
    f.fireStorage({
        key: 'pw_logs_token',
        oldValue: 'secret',
        newValue: null,
    });
    assert.equal(f.ids['logs-gate'].hidden, false);
    assert.equal(f.ids['logs-view'].hidden, true);
    assert.equal(local.getItem('pw_logs_token'), null);
    assert.ok(![...f.timers.values()].some(timer => timer.delay === 2000));

    // A current removal event with a backward timestamp locks as well.
    const local2 = new FakeStorage();
    const f2 = fixture({ localStorage: local2 });
    f2.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 2) });
    await connect(f2, { token: 'secret', remember: true });
    const back2 = Date.now() - 3600 * 1000;
    vm.runInContext(`Date.now = () => ${back2};`, f2.sandbox);
    local2.setItem('pw_logs_token_removed', `${back2}:removed`);
    local2.removeItem('pw_logs_token');
    local2.removeItem('pw_logs_token_saved');
    f2.fireStorage({
        key: 'pw_logs_token',
        oldValue: 'secret',
        newValue: null,
    });
    assert.equal(f2.ids['logs-gate'].hidden, false);
    assert.equal(f2.ids['logs-view'].hidden, true);
});

test('a stale 401 cleanup preserves a same-token entry re-saved during its race window', async () => {
    class HookStorage {
        constructor() {
            this.inner = new FakeStorage();
            this.armed = false;
            this.count = 0;
            this.hook = null;
        }
        getItem(key) {
            const value = this.inner.getItem(key);
            if (this.armed && key === 'pw_logs_token') {
                this.count += 1;
                if (this.count === 3 && this.hook) this.hook();
            }
            return value;
        }
        setItem(key, value) {
            return this.inner.setItem(key, value);
        }
        removeItem(key) {
            return this.inner.removeItem(key);
        }
    }

    const shared = new HookStorage();
    const f = fixture({ localStorage: shared });
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1) });
    await connect(f, { token: 'admin-token', remember: true });
    f.responses.push({ status: 401 });
    shared.armed = true;
    shared.hook = () => {
        shared.inner.setItem('pw_logs_token_saved', `${Date.now()}:newer`);
        shared.inner.setItem('pw_logs_token', 'admin-token');
    };
    await f.runTimer(2000);
    assert.equal(shared.inner.getItem('pw_logs_token'), 'admin-token');
    assert.match(shared.inner.getItem('pw_logs_token_saved'), /:newer$/);
    assert.equal(shared.inner.getItem('pw_logs_token_removed'), null);
    assert.equal(f.ids['logs-gate'].hidden, false);
    assert.equal(f.ids['logs-view'].hidden, true);
    assert.equal(f.ids['logs-remember'].checked, true);
});

test('auth storage mutations serialize through a Web Lock when available', async () => {
    class FakeLocks {
        constructor() {
            this.names = [];
            this.queue = Promise.resolve();
            this.gate = null;
        }
        request(name, callback) {
            this.names.push(name);
            const run = this.queue.then(async () => {
                if (this.gate) await this.gate;
                return callback();
            });
            this.queue = run.then(() => undefined, () => undefined);
            return run;
        }
    }
    const locks = new FakeLocks();
    const local = new FakeStorage();
    const tabA = fixture({ localStorage: local });
    tabA.sandbox.navigator.locks = locks;
    const tabB = fixture({ localStorage: local });
    tabB.sandbox.navigator.locks = locks;

    tabA.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 2, { prefix: 'a' }),
    });
    await connect(tabA, { token: 'old-token', remember: true });
    assert.equal(local.getItem('pw_logs_token'), 'old-token');
    assert.deepEqual(locks.names, ['pypowerwall-logs-auth']);
    locks.names.length = 0;

    // Stale 401 cleanup holds the lock while another tab logs in with a newer
    // remembered token; the save waits and then wins instead of being deleted.
    tabA.responses.push({ status: 401 });
    let releaseGate;
    locks.gate = new Promise(resolve => { releaseGate = resolve; });
    const pollDone = tabA.runTimer(2000);
    await new Promise(setImmediate);
    assert.deepEqual(locks.names, ['pypowerwall-logs-auth']);

    tabB.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'b' }),
    });
    tabB.tokenInput.value = 'new-token';
    tabB.ids['logs-remember'].checked = true;
    const loginB = tabB.form.dispatch('submit');
    await new Promise(setImmediate);
    assert.deepEqual(
        locks.names, ['pypowerwall-logs-auth', 'pypowerwall-logs-auth']
    );

    releaseGate();
    locks.gate = null;
    await pollDone;
    await loginB;
    assert.equal(local.getItem('pw_logs_token'), 'new-token');
    assert.ok(local.getItem('pw_logs_token_saved'));
    assert.equal(local.getItem('pw_logs_token_removed'), null);
    assert.equal(tabA.ids['logs-gate'].hidden, false);
    assert.equal(tabA.ids['logs-view'].hidden, true);
    assert.equal(tabB.ids['logs-view'].hidden, false);
});

test('two tabs auto-connecting the same remembered token both log in with Web Locks', async () => {
    class FakeLocks {
        constructor() {
            this.queue = Promise.resolve();
        }
        request(name, callback) {
            const run = this.queue.then(async () => callback());
            this.queue = run.then(() => undefined, () => undefined);
            return run;
        }
    }
    const locks = new FakeLocks();
    const local = new FakeStorage();
    local.setItem('pw_logs_token', 'T');
    local.setItem('pw_logs_token_saved', '1000:m');
    let releaseA;
    let releaseB;
    const pendingA = new Promise(resolve => { releaseA = resolve; });
    const pendingB = new Promise(resolve => { releaseB = resolve; });
    const tabA = fixture({
        localStorage: local,
        initialResponses: [() => pendingA],
    });
    const tabB = fixture({
        localStorage: local,
        initialResponses: [() => pendingB],
    });
    tabA.sandbox.navigator.locks = locks;
    tabB.sandbox.navigator.locks = locks;
    releaseA({ body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'A' }) });
    releaseB({ body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'B' }) });
    for (let i = 0; i < 8; i += 1) await new Promise(setImmediate);

    for (const tab of [tabA, tabB]) {
        assert.equal(tab.ids['logs-gate'].hidden, true);
        assert.equal(tab.ids['logs-view'].hidden, false);
        assert.equal(tab.ids['logs-gate-error'].hidden, true);
        assert.equal(tab.ids['logs-remember'].checked, true);
    }
    assert.equal(local.getItem('pw_logs_token'), 'T');
    assert.match(local.getItem('pw_logs_token_saved'), /^\d+:/);
});

test('a newer manual login supersedes an older attempt waiting for the auth lock', async () => {
    class FakeLocks {
        constructor() {
            this.names = [];
            this.queue = Promise.resolve();
            this.gate = null;
        }
        request(name, callback) {
            this.names.push(name);
            const run = this.queue.then(async () => {
                if (this.gate) await this.gate;
                return callback();
            });
            this.queue = run.then(() => undefined, () => undefined);
            return run;
        }
    }
    const locks = new FakeLocks();
    const local = new FakeStorage();
    const f = fixture({ localStorage: local });
    f.sandbox.navigator.locks = locks;

    let releaseGate;
    locks.gate = new Promise(resolve => { releaseGate = resolve; });
    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'A' }),
    });
    f.tokenInput.value = 'tokA';
    f.ids['logs-remember'].checked = true;
    const submitA = f.form.dispatch('submit');
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.deepEqual(locks.names, ['pypowerwall-logs-auth']);

    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'B' }),
    });
    f.tokenInput.value = 'tokB';
    f.ids['logs-remember'].checked = true;
    const submitB = f.form.dispatch('submit');
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.deepEqual(
        locks.names, ['pypowerwall-logs-auth', 'pypowerwall-logs-auth']
    );

    releaseGate();
    locks.gate = null;
    await submitA;
    await submitB;
    assert.equal(local.getItem('pw_logs_token'), 'tokB');
    assert.equal(f.ids['logs-gate'].hidden, true);
    assert.equal(f.ids['logs-view'].hidden, false);
    assert.equal(f.ids['logs-gate-error'].hidden, true);
});

test('a cross-tab logout during a lock-waited login aborts without storing the token', async () => {
    class FakeLocks {
        constructor() {
            this.queue = Promise.resolve();
            this.before = null;
        }
        request(name, callback) {
            const run = this.queue.then(async () => {
                if (this.before) {
                    const fn = this.before;
                    this.before = null;
                    fn();
                }
                return callback();
            });
            this.queue = run.then(() => undefined, () => undefined);
            return run;
        }
    }
    const locks = new FakeLocks();
    const local = new FakeStorage();
    const f = fixture({ localStorage: local });
    f.sandbox.navigator.locks = locks;
    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'A' }),
    });
    f.tokenInput.value = 'tokA';
    f.ids['logs-remember'].checked = true;
    locks.before = () => {
        local.setItem('pw_logs_logout', `${Date.now()}:other-tab`);
        local.removeItem('pw_logs_token');
        local.removeItem('pw_logs_token_saved');
    };
    await f.form.dispatch('submit');
    assert.equal(local.getItem('pw_logs_token'), null);
    assert.equal(local.getItem('pw_logs_token_saved'), null);
    assert.equal(f.ids['logs-gate'].hidden, false);
    assert.equal(f.ids['logs-view'].hidden, true);
    assert.match(
        f.ids['logs-gate-error'].textContent,
        /logout or token removal happened/
    );
});

test('Remember changes during a lock-waited login apply to storage', async () => {
    class FakeLocks {
        constructor() {
            this.names = [];
            this.queue = Promise.resolve();
            this.gate = null;
        }
        request(name, callback) {
            this.names.push(name);
            const run = this.queue.then(async () => {
                if (this.gate) await this.gate;
                return callback();
            });
            this.queue = run.then(() => undefined, () => undefined);
            return run;
        }
    }
    const locks = new FakeLocks();
    const local = new FakeStorage();
    const f = fixture({ localStorage: local });
    f.sandbox.navigator.locks = locks;
    let releaseGate;
    locks.gate = new Promise(resolve => { releaseGate = resolve; });
    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'late' }),
    });
    f.tokenInput.value = 'secret';
    f.ids['logs-remember'].checked = true;
    const submit = f.form.dispatch('submit');
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.deepEqual(locks.names, ['pypowerwall-logs-auth']);

    f.ids['logs-remember'].checked = false;
    await f.ids['logs-remember'].dispatch('change');
    releaseGate();
    locks.gate = null;
    await submit;
    assert.equal(f.ids['logs-gate'].hidden, true);
    assert.equal(f.ids['logs-view'].hidden, false);
    assert.equal(local.getItem('pw_logs_token'), null);
    assert.equal(local.getItem('pw_logs_token_saved'), null);
    assert.equal(f.sessionStorage.getItem('pw_logs_token'), 'secret');
    assert.equal(f.ids['logs-remember'].checked, false);
});

test('unchecking then rechecking Remember while the auth lock waits keeps the token', async () => {
    class FakeLocks {
        constructor() {
            this.queue = Promise.resolve();
            this.gate = null;
        }
        request(name, callback) {
            const run = this.queue.then(async () => {
                if (this.gate) await this.gate;
                return callback();
            });
            this.queue = run.then(() => undefined, () => undefined);
            return run;
        }
    }
    const locks = new FakeLocks();
    const local = new FakeStorage();
    local.setItem('pw_logs_token', 'SECRET');
    local.setItem('pw_logs_token_saved', '1000:m');
    const f = fixture({
        localStorage: local,
        initialResponses: [{ status: 500 }],
    });
    f.sandbox.navigator.locks = locks;
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(f.ids['logs-remember'].checked, true);
    assert.equal(local.getItem('pw_logs_token'), 'SECRET');

    let releaseGate;
    locks.gate = new Promise(resolve => { releaseGate = resolve; });
    f.ids['logs-remember'].checked = false;
    const uncheck = f.ids['logs-remember'].dispatch('change');
    await new Promise(setImmediate);
    f.ids['logs-remember'].checked = true;
    const recheck = f.ids['logs-remember'].dispatch('change');
    await new Promise(setImmediate);
    releaseGate();
    locks.gate = null;
    await uncheck;
    await recheck;
    await new Promise(setImmediate);
    assert.equal(f.ids['logs-remember'].checked, true);
    assert.equal(local.getItem('pw_logs_token'), 'SECRET');
    assert.equal(local.getItem('pw_logs_token_saved'), '1000:m');
    assert.equal(local.getItem('pw_logs_token_removed'), null);

    const reload = fixture({
        localStorage: local,
        initialResponses: [{
            body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'reload' }),
        }],
    });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(reload.requests.length, 1);
    assert.equal(
        reload.requests[0].headers['X-PW-Admin-Token'], 'SECRET'
    );
    assert.equal(reload.ids['logs-view'].hidden, false);
});

test('a rejected Web Lock request falls back for login and logout', async () => {
    const local = new FakeStorage();
    const f = fixture({ localStorage: local });
    let mode = 'reject';
    f.sandbox.navigator.locks = {
        request() {
            if (mode === 'throw') throw new Error('lock blocked');
            return Promise.reject(new Error('lock denied'));
        },
    };
    let unhandled = null;
    const onUnhandled = err => { unhandled = err; };
    process.once('unhandledRejection', onUnhandled);
    try {
        f.responses.push({
            body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'ok' }),
        });
        f.tokenInput.value = 'secret';
        f.ids['logs-remember'].checked = true;
        await f.form.dispatch('submit');
        assert.equal(f.ids['logs-gate'].hidden, true);
        assert.equal(f.ids['logs-view'].hidden, false);
        assert.equal(local.getItem('pw_logs_token'), 'secret');

        mode = 'throw';
        await f.ids['logs-lock'].dispatch('click');
        await new Promise(setImmediate);
        assert.equal(f.ids['logs-gate'].hidden, false);
        assert.equal(f.ids['logs-view'].hidden, true);
        assert.equal(local.getItem('pw_logs_token'), null);
        assert.equal(local.getItem('pw_logs_token_saved'), null);
        assert.ok(local.getItem('pw_logs_token_removed'));
        assert.equal(f.ids['logs-remember'].checked, false);
        await new Promise(setImmediate);
        assert.equal(unhandled, null);
    } finally {
        process.removeListener('unhandledRejection', onUnhandled);
    }
});

test('own logout cleanup delayed by the auth lock does not abort an immediate login', async () => {
    class FakeLocks {
        constructor() {
            this.queue = Promise.resolve();
            this.gate = null;
        }
        request(name, callback) {
            const run = this.queue.then(async () => {
                if (this.gate) await this.gate;
                return callback();
            });
            this.queue = run.then(() => undefined, () => undefined);
            return run;
        }
    }
    const locks = new FakeLocks();
    const local = new FakeStorage();
    const f = fixture({ localStorage: local });
    f.sandbox.navigator.locks = locks;
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 2) });
    await connect(f, { token: 'tokA', remember: true });
    assert.equal(local.getItem('pw_logs_token'), 'tokA');

    let releaseGate;
    locks.gate = new Promise(resolve => { releaseGate = resolve; });
    const logoutDispatch = f.ids['logs-lock'].dispatch('click');
    await new Promise(setImmediate);
    assert.equal(f.ids['logs-gate'].hidden, false);
    assert.equal(local.getItem('pw_logs_token'), 'tokA');

    f.responses.push({
        body: makeBody('bbbbbbbbbbbbbbbb', 1, { prefix: 'newlogin' }),
    });
    f.tokenInput.value = 'tokB';
    f.ids['logs-remember'].checked = true;
    const submit = f.form.dispatch('submit');
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    releaseGate();
    locks.gate = null;
    await Promise.all([logoutDispatch, submit]);
    await new Promise(setImmediate);
    assert.equal(f.ids['logs-gate'].hidden, true);
    assert.equal(f.ids['logs-view'].hidden, false);
    assert.equal(local.getItem('pw_logs_token'), 'tokB');
    assert.match(local.getItem('pw_logs_token_saved'), /^\d+:/);
});

test('own logout cleanup completing during the login fetch does not abort the login', async () => {
    class FakeLocks {
        constructor() {
            this.queue = Promise.resolve();
            this.gate = null;
        }
        request(name, callback) {
            const run = this.queue.then(async () => {
                if (this.gate) await this.gate;
                return callback();
            });
            this.queue = run.then(() => undefined, () => undefined);
            return run;
        }
    }
    const locks = new FakeLocks();
    const local = new FakeStorage();
    const f = fixture({ localStorage: local });
    f.sandbox.navigator.locks = locks;
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 2) });
    await connect(f, { token: 'tokA', remember: true });

    let releaseGate;
    locks.gate = new Promise(resolve => { releaseGate = resolve; });
    const logoutDispatch = f.ids['logs-lock'].dispatch('click');
    await new Promise(setImmediate);

    let releaseFetch;
    const fetchPending = new Promise(resolve => { releaseFetch = resolve; });
    f.responses.push(() => fetchPending);
    f.tokenInput.value = 'tokB';
    f.ids['logs-remember'].checked = true;
    const submit = f.form.dispatch('submit');
    await new Promise(setImmediate);

    releaseGate();
    locks.gate = null;
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(local.getItem('pw_logs_token'), null);

    releaseFetch({
        body: makeBody('bbbbbbbbbbbbbbbb', 1, { prefix: 'newlogin' }),
    });
    await Promise.all([logoutDispatch, submit]);
    await new Promise(setImmediate);
    assert.equal(f.ids['logs-gate'].hidden, true);
    assert.equal(f.ids['logs-view'].hidden, false);
    assert.equal(local.getItem('pw_logs_token'), 'tokB');
});

test('a failed auto-connect cleanup waiting on the auth lock does not abort a manual login', async () => {
    class FakeLocks {
        constructor() {
            this.queue = Promise.resolve();
            this.gate = null;
        }
        request(name, callback) {
            const run = this.queue.then(async () => {
                if (this.gate) await this.gate;
                return callback();
            });
            this.queue = run.then(() => undefined, () => undefined);
            return run;
        }
    }
    const locks = new FakeLocks();
    const local = new FakeStorage();
    local.setItem('pw_logs_token', 'old-token');
    local.setItem('pw_logs_token_saved', '1000:old');
    let rejectConnect;
    const pending = new Promise((resolve, reject) => {
        rejectConnect = reject;
    });
    const f = fixture({
        localStorage: local,
        initialResponses: [() => pending],
    });
    f.sandbox.navigator.locks = locks;
    f.ids['logs-remember'].checked = false;
    await f.ids['logs-remember'].dispatch('change');

    let releaseGate;
    locks.gate = new Promise(resolve => { releaseGate = resolve; });
    rejectConnect(new Error('down'));
    await new Promise(setImmediate);
    await new Promise(setImmediate);

    f.responses.push({
        body: makeBody('bbbbbbbbbbbbbbbb', 1, { prefix: 'manual' }),
    });
    f.tokenInput.value = 'new-token';
    f.ids['logs-remember'].checked = true;
    const submit = f.form.dispatch('submit');
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    releaseGate();
    locks.gate = null;
    await submit;
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(f.ids['logs-gate'].hidden, true);
    assert.equal(f.ids['logs-view'].hidden, false);
    assert.equal(local.getItem('pw_logs_token'), 'new-token');
});

test('a queued logout marker present before a new login does not cancel it', async () => {
    const logoutAt = Date.now() - 10000;
    const marker = `${logoutAt}:other-tab`;

    const local = new FakeStorage();
    local.setItem('pw_logs_logout', marker);
    const pendingTab = fixture({ localStorage: local });
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    pendingTab.responses.push(() => pending);
    pendingTab.tokenInput.value = 'fresh-token';
    pendingTab.ids['logs-remember'].checked = true;
    const submit = pendingTab.form.dispatch('submit');
    await new Promise(setImmediate);
    pendingTab.fireStorage({
        key: 'pw_logs_logout',
        oldValue: null,
        newValue: local.getItem('pw_logs_logout'),
    });
    release({ body: makeBody('aaaaaaaaaaaaaaaa', 1) });
    await submit;
    assert.equal(pendingTab.ids['logs-gate'].hidden, true);
    assert.equal(pendingTab.ids['logs-view'].hidden, false);
    assert.equal(local.getItem('pw_logs_token'), 'fresh-token');

    const local2 = new FakeStorage();
    local2.setItem('pw_logs_logout', marker);
    const doneTab = fixture({ localStorage: local2 });
    doneTab.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1) });
    await connect(doneTab, { token: 'fresh-token', remember: true });
    const savedBefore = local2.getItem('pw_logs_token_saved');
    doneTab.fireStorage({
        key: 'pw_logs_logout',
        oldValue: null,
        newValue: local2.getItem('pw_logs_logout'),
    });
    assert.equal(doneTab.ids['logs-gate'].hidden, true);
    assert.equal(doneTab.ids['logs-view'].hidden, false);
    assert.equal(local2.getItem('pw_logs_token'), 'fresh-token');
    assert.equal(local2.getItem('pw_logs_token_saved'), savedBefore);
});

test('failed auto-connect uncheck preserves a newer token saved during cleanup race', async () => {
    class HookStorage {
        constructor() {
            this.inner = new FakeStorage();
            this.armed = false;
            this.count = 0;
            this.hook = null;
        }
        getItem(key) {
            const value = this.inner.getItem(key);
            if (this.armed && key === 'pw_logs_token') {
                this.count += 1;
                if (this.count === 3 && this.hook) this.hook();
                return this.inner.getItem(key);
            }
            return value;
        }
        setItem(key, value) {
            return this.inner.setItem(key, value);
        }
        removeItem(key) {
            return this.inner.removeItem(key);
        }
    }

    const shared = new HookStorage();
    shared.inner.setItem('pw_logs_token', 'old-token');
    shared.inner.setItem('pw_logs_token_saved', '1000:old');
    let rejectPending;
    const pending = new Promise((resolve, reject) => { rejectPending = reject; });
    const f = fixture({
        localStorage: shared,
        initialResponses: [() => pending],
    });
    shared.armed = true;
    shared.hook = () => {
        shared.inner.setItem('pw_logs_token_saved', 'newer:M2');
        shared.inner.setItem('pw_logs_token', 'new-token');
    };
    f.ids['logs-remember'].checked = false;
    await f.ids['logs-remember'].dispatch('change');
    rejectPending(new Error('network down'));
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(shared.inner.getItem('pw_logs_token'), 'new-token');
    assert.equal(shared.inner.getItem('pw_logs_token_saved'), 'newer:M2');
    assert.equal(shared.inner.getItem('pw_logs_token_removed'), null);
    assert.equal(f.ids['logs-gate'].hidden, false);
    assert.equal(f.ids['logs-remember'].checked, true);
});

test('cross-tab logout preserves a newer token saved during its cleanup race', async () => {
    class HookStorage {
        constructor() {
            this.inner = new FakeStorage();
            this.armed = false;
            this.count = 0;
            this.hook = null;
        }
        getItem(key) {
            const value = this.inner.getItem(key);
            if (this.armed && key === 'pw_logs_token') {
                this.count += 1;
                if (this.count === 3 && this.hook) this.hook();
                return this.inner.getItem(key);
            }
            return value;
        }
        setItem(key, value) {
            return this.inner.setItem(key, value);
        }
        removeItem(key) {
            return this.inner.removeItem(key);
        }
    }

    const shared = new HookStorage();
    const f = fixture({ localStorage: shared });
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1) });
    await connect(f, { token: 'old-token', remember: true });
    const marker = `${Date.now() + 1000}:other-tab`;
    shared.inner.setItem('pw_logs_logout', marker);
    shared.armed = true;
    shared.hook = () => {
        shared.inner.setItem('pw_logs_token_saved', 'newer:M2');
        shared.inner.setItem('pw_logs_token', 'new-token');
    };
    f.fireStorage({ key: 'pw_logs_logout', newValue: marker });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(shared.inner.getItem('pw_logs_token'), 'new-token');
    assert.equal(shared.inner.getItem('pw_logs_token_saved'), 'newer:M2');
    assert.equal(shared.inner.getItem('pw_logs_token_removed'), null);
    assert.equal(f.ids['logs-gate'].hidden, false);
    assert.equal(f.ids['logs-view'].hidden, true);
    assert.equal(f.ids['logs-remember'].checked, true);
});

test('unchecking Remember at an idle gate forgets the stored token', async () => {
    const local = new FakeStorage();
    local.setItem('pw_logs_token', 'remembered-token');
    local.setItem('pw_logs_token_saved', '1000:m');
    const f = fixture({
        localStorage: local,
        initialResponses: [{ status: 500 }],
    });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(f.ids['logs-gate'].hidden, false);
    assert.equal(f.ids['logs-remember'].checked, true);
    assert.equal(local.getItem('pw_logs_token'), 'remembered-token');

    const rememberBox = f.ids['logs-remember'];
    rememberBox.checked = false;
    await rememberBox.dispatch('change');
    assert.equal(local.getItem('pw_logs_token'), null);
    assert.equal(local.getItem('pw_logs_token_saved'), null);
    assert.match(local.getItem('pw_logs_token_removed'), /^\d+:/);
    assert.equal(rememberBox.checked, false);

    const reload = fixture({ localStorage: local });
    assert.equal(reload.requests.length, 0);
    assert.equal(reload.ids['logs-gate'].hidden, false);
    assert.equal(reload.ids['logs-view'].hidden, true);
    assert.equal(reload.ids['logs-remember'].checked, false);
});

test('unchecking Remember during a pending manual 401 forgets the old token', async () => {
    const local = new FakeStorage();
    local.setItem('pw_logs_token', 'old-stored');
    local.setItem('pw_logs_token_saved', '1000:old');
    const f = fixture({
        localStorage: local,
        initialResponses: [{ status: 500 }],
    });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(f.ids['logs-gate'].hidden, false);
    assert.equal(f.ids['logs-remember'].checked, true);

    let release;
    const pending = new Promise(resolve => { release = resolve; });
    f.responses.push(() => pending);
    f.tokenInput.value = 'new-token';
    const submit = f.form.dispatch('submit');
    await new Promise(setImmediate);
    f.ids['logs-remember'].checked = false;
    await f.ids['logs-remember'].dispatch('change');
    release({ status: 401 });
    await submit;
    assert.equal(f.ids['logs-gate'].hidden, false);
    assert.equal(f.ids['logs-remember'].checked, false);
    assert.equal(local.getItem('pw_logs_token'), null);
    assert.equal(local.getItem('pw_logs_token_saved'), null);
    const reload = fixture({ localStorage: local });
    assert.equal(reload.requests.length, 0);
});

test('unchecking Remember during a failed pending manual login forgets the old token', async () => {
    const local = new FakeStorage();
    local.setItem('pw_logs_token', 'old-stored');
    local.setItem('pw_logs_token_saved', '1000:old');
    const f = fixture({
        localStorage: local,
        initialResponses: [{ status: 500 }],
    });
    await new Promise(setImmediate);
    await new Promise(setImmediate);

    let rejectPending;
    const pending = new Promise((resolve, reject) => { rejectPending = reject; });
    f.responses.push(() => pending);
    f.tokenInput.value = 'new-token';
    const submit = f.form.dispatch('submit');
    await new Promise(setImmediate);
    f.ids['logs-remember'].checked = false;
    await f.ids['logs-remember'].dispatch('change');
    rejectPending(new Error('network down'));
    await submit;
    assert.equal(f.ids['logs-gate'].hidden, false);
    assert.equal(f.ids['logs-remember'].checked, false);
    assert.equal(local.getItem('pw_logs_token'), null);
    assert.equal(local.getItem('pw_logs_token_saved'), null);
});

test('a backward-corrected delayed logout preserves a newer remembered token', async () => {
    const local = new FakeStorage();
    const oldTab = fixture({ localStorage: local });
    oldTab.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'old' }) });
    await connect(oldTab, { token: 'old-token', remember: true });
    const start = Date.now();
    const forward = start + 3600 * 1000;
    const logoutMarker = `${forward}:other-tab`;
    local.setItem('pw_logs_logout', logoutMarker);
    local.setItem('pw_logs_token_removed', `${forward}:removed`);
    local.removeItem('pw_logs_token');
    local.removeItem('pw_logs_token_saved');

    const back = start - 3600 * 1000;
    vm.runInContext(`Date.now = () => ${back};`, oldTab.sandbox);
    local.setItem('pw_logs_token_saved', `${back}:newer`);
    local.setItem('pw_logs_token', 'newer-token');
    oldTab.fireStorage({
        key: 'pw_logs_logout',
        oldValue: null,
        newValue: logoutMarker,
    });
    assert.equal(oldTab.ids['logs-gate'].hidden, false);
    assert.equal(oldTab.ids['logs-view'].hidden, true);
    assert.equal(local.getItem('pw_logs_token'), 'newer-token');
    assert.equal(local.getItem('pw_logs_token_saved'), `${back}:newer`);

    // A backward-clock removal event for the old token also locks this tab
    // without deleting the newer remembered token.
    const local2 = new FakeStorage();
    const tab2 = fixture({ localStorage: local2 });
    tab2.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'old' }) });
    await connect(tab2, { token: 'old-token', remember: true });
    const back2 = Date.now() - 3600 * 1000;
    vm.runInContext(`Date.now = () => ${back2};`, tab2.sandbox);
    local2.setItem('pw_logs_token_removed', `${start + 3600 * 1000}:removed`);
    local2.removeItem('pw_logs_token');
    local2.removeItem('pw_logs_token_saved');
    local2.setItem('pw_logs_token_saved', `${back2}:newer`);
    local2.setItem('pw_logs_token', 'newer-token');
    tab2.fireStorage({
        key: 'pw_logs_token',
        oldValue: 'old-token',
        newValue: null,
    });
    assert.equal(tab2.ids['logs-gate'].hidden, false);
    assert.equal(tab2.ids['logs-view'].hidden, true);
    assert.equal(local2.getItem('pw_logs_token'), 'newer-token');
    assert.equal(local2.getItem('pw_logs_token_saved'), `${back2}:newer`);
});

test('markerless shared token adopted by session auto-connect is cleared on poll 401', async () => {
    const local = new FakeStorage();
    const session = new FakeStorage();
    session.setItem('pw_logs_token', 'shared-token');
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    const f = fixture({
        localStorage: local,
        sessionStorage: session,
        initialResponses: [() => pending],
    });
    assert.equal(f.requests[0].headers['X-PW-Admin-Token'], 'shared-token');
    local.setItem('pw_logs_token', 'shared-token');
    release({ body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'shared' }) });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(f.ids['logs-view'].hidden, false);
    assert.equal(local.getItem('pw_logs_token'), 'shared-token');
    assert.equal(local.getItem('pw_logs_token_saved'), null);

    f.responses.push({ status: 401 });
    await f.runTimer(2000);
    assert.equal(f.ids['logs-gate'].hidden, false);
    assert.match(f.ids['logs-gate-error'].textContent, /rejected/);
    assert.equal(local.getItem('pw_logs_token'), null);
});

test('unicode lowercase expansion matches are highlighted', async () => {
    const f = fixture();
    const body = makeBody('aaaaaaaaaaaaaaaa', 1);
    body.entries[0].level = 'DEBUG';
    body.entries[0].logger = 'app.test';
    body.entries[0].message = 'i \u0130stanbul';
    f.responses.push({ body });
    await connect(f);
    f.ids['logs-search'].value = 'i';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    assert.equal(f.rows.querySelectorAll('.log-row').length, 1);
    const marks = f.rows.querySelectorAll('.log-match');
    assert.equal(marks.length, 2);
    assert.deepEqual(marks.map(mark => mark.textContent), ['i', '\u0130']);
    assert.match(f.rows.children[0].children[3].textContent, /i \u0130stanbul/);
});

test('a unicode query that lowercases to ASCII highlights ASCII matches', async () => {
    const f = fixture();
    const body = makeBody('aaaaaaaaaaaaaaaa', 2);
    body.entries[0].level = 'DEBUG';
    body.entries[0].logger = 'app.test';
    body.entries[0].message = 'k';
    body.entries[1].level = 'DEBUG';
    body.entries[1].logger = 'app.test';
    body.entries[1].message = 'K';
    f.responses.push({ body });
    await connect(f);

    f.ids['logs-search'].value = '\u212A';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    assert.equal(f.rows.querySelectorAll('.log-row').length, 2);
    assert.deepEqual(
        f.rows.querySelectorAll('.log-match').map(mark => mark.textContent),
        ['k', 'K']
    );
});

test('Greek final sigma matches and highlights consistently', async () => {
    const f = fixture();
    const body = makeBody('aaaaaaaaaaaaaaaa', 3);
    body.entries[0].level = 'DEBUG';
    body.entries[0].logger = 'app.test';
    body.entries[0].message = '\u03a3 test \u0391\u03a3';
    body.entries[1].level = 'DEBUG';
    body.entries[1].logger = 'app.test';
    body.entries[1].message = '\u0391\u03a3';
    body.entries[2].level = 'DEBUG';
    body.entries[2].logger = 'app.test';
    body.entries[2].message = '\u03a3\u0391';
    f.responses.push({ body });
    await connect(f);

    for (const query of ['\u03a3', '\u03c2']) {
        f.ids['logs-search'].value = query;
        await f.ids['logs-search'].dispatch('input');
        await f.runTimer(120);
        assert.equal(f.rows.querySelectorAll('.log-row').length, 3);
        assert.deepEqual(
            f.rows.querySelectorAll('.log-match').map(mark => mark.textContent),
            ['\u03a3', '\u03a3', '\u03a3', '\u03a3']
        );
    }
});

test('single-mark appends do not reclaim highlights while budget remains', async () => {
    const f = fixture();
    const initial = makeBody('aaaaaaaaaaaaaaaa', 38);
    initial.entries.forEach(entry => {
        entry.level = 'INFO';
        entry.logger = 'plain';
        entry.message = 'q'.repeat(50);
        entry.exc = null;
    });
    f.responses.push({ body: initial });
    await connect(f);

    f.ids['logs-search'].value = 'q';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    const totalMarks = () => f.rows.querySelectorAll('.log-match').length;
    assert.equal(totalMarks(), 1900);

    for (const seq of [39, 40]) {
        const batch = makeBody('aaaaaaaaaaaaaaaa', 1, {
            start: seq,
            seqStart: seq,
            prefix: '',
        });
        batch.entries[0].level = 'INFO';
        batch.entries[0].logger = 'plain';
        batch.entries[0].message = 'q';
        batch.entries[0].exc = null;
        batch.buffered = seq;
        f.responses.push({ body: batch });
        await f.runTimer(2000);
    }
    assert.equal(totalMarks(), 1902);
    assert.equal(f.rows.children[37].querySelectorAll('.log-match').length, 50);
    assert.equal(f.rows.children[39].querySelectorAll('.log-match').length, 1);
});

test('a stale 401 cleanup in one tab does not cancel a newer pending login', async () => {
    const local = new FakeStorage();
    const tabB = fixture({ localStorage: local });
    local.setItem('pw_logs_token', 'T_old');
    local.setItem('pw_logs_token_saved', '1000:A');
    const tabA = fixture({
        localStorage: local,
        initialResponses: [{ body: makeBody('aaaaaaaaaaaaaaaa', 5) }],
    });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(local.getItem('pw_logs_token'), 'T_old');

    tabB.ids['logs-remember'].checked = true;
    tabB.tokenInput.value = 'T_new';
    let releaseB;
    const pendingB = new Promise(resolve => { releaseB = resolve; });
    tabB.responses.push(() => pendingB);
    const submitB = tabB.form.dispatch('submit');
    await new Promise(setImmediate);

    tabA.responses.push({ status: 401 });
    await tabA.runTimer(2000);
    assert.equal(tabA.ids['logs-gate'].hidden, false);
    assert.match(local.getItem('pw_logs_token_removed'), /^rejected:/);
    assert.equal(local.getItem('pw_logs_token'), null);

    // A queued removal event from the stale 401 cleanup must not cancel B.
    tabB.fireStorage({
        key: 'pw_logs_token',
        oldValue: 'T_old',
        newValue: null,
    });
    assert.equal(tabB.ids['logs-remember'].checked, true);
    assert.equal(
        tabB.form.querySelector('button[type="submit"]').disabled,
        true
    );

    releaseB({ body: makeBody('bbbbbbbbbbbbbbbb', 3, { prefix: 'new' }) });
    await submitB;
    assert.equal(tabB.ids['logs-gate'].hidden, true);
    assert.equal(tabB.ids['logs-view'].hidden, false);
    assert.equal(tabB.ids['logs-gate-error'].hidden, true);
    assert.equal(local.getItem('pw_logs_token'), 'T_new');
    assert.match(local.getItem('pw_logs_token_saved'), /^\d+:/);
    assert.equal(tabB.ids['logs-remember'].checked, true);

    // Even a late queued event carrying the old token cannot log B out.
    tabB.fireStorage({
        key: 'pw_logs_token',
        oldValue: 'T_old',
        newValue: null,
    });
    assert.equal(tabB.ids['logs-gate'].hidden, true);
    assert.equal(tabB.ids['logs-view'].hidden, false);
    assert.equal(local.getItem('pw_logs_token'), 'T_new');
});

test('a delayed logout event cannot be undone by an in-flight manual login', async () => {
    const local = new FakeStorage();
    const tabA = fixture({ localStorage: local });
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    tabA.responses.push(() => pending);
    tabA.tokenInput.value = 'manual-token';
    tabA.ids['logs-remember'].checked = true;
    const submit = tabA.form.dispatch('submit');
    await new Promise(setImmediate);

    const logoutAt = Date.now() + 1000;
    local.setItem('pw_logs_logout', `${logoutAt}:other-tab`);
    local.setItem('pw_logs_token_removed', `${logoutAt}:removed`);
    local.removeItem('pw_logs_token');
    release({ body: makeBody('aaaaaaaaaaaaaaaa', 1) });
    await submit;
    assert.equal(local.getItem('pw_logs_token'), null);
    assert.equal(local.getItem('pw_logs_token_saved'), null);
    assert.equal(tabA.ids['logs-gate'].hidden, false);
    assert.equal(tabA.ids['logs-view'].hidden, true);
    assert.match(
        tabA.ids['logs-gate-error'].textContent,
        /logout or token removal happened/
    );

    tabA.fireStorage({
        key: 'pw_logs_logout',
        newValue: `${logoutAt}:other-tab`,
    });
    assert.equal(tabA.ids['logs-gate'].hidden, false);
    assert.equal(tabA.ids['logs-view'].hidden, true);
    assert.equal(local.getItem('pw_logs_token'), null);
});

test('a delayed session-only removal cannot be undone by a pending login', async () => {
    const local = new FakeStorage();
    const tabA = fixture({ localStorage: local });
    local.setItem('pw_logs_token', 'remembered-old');
    local.setItem('pw_logs_token_saved', '1000:old');
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    tabA.responses.push(() => pending);
    tabA.tokenInput.value = 'remembered-A';
    tabA.ids['logs-remember'].checked = true;
    const submit = tabA.form.dispatch('submit');
    await new Promise(setImmediate);

    const removedAt = Date.now() + 1000;
    local.setItem('pw_logs_token_removed', `${removedAt}:other-session`);
    local.removeItem('pw_logs_token');
    local.removeItem('pw_logs_token_saved');
    release({ body: makeBody('aaaaaaaaaaaaaaaa', 1) });
    await submit;
    assert.equal(local.getItem('pw_logs_token'), null);
    assert.equal(local.getItem('pw_logs_token_saved'), null);
    assert.equal(tabA.ids['logs-gate'].hidden, false);
    assert.equal(tabA.ids['logs-view'].hidden, true);
    assert.match(
        tabA.ids['logs-gate-error'].textContent,
        /logout or token removal happened/
    );

    tabA.fireStorage({
        key: 'pw_logs_token',
        oldValue: 'remembered-old',
        newValue: null,
    });
    assert.equal(tabA.ids['logs-gate'].hidden, false);
    assert.equal(tabA.ids['logs-view'].hidden, true);
    assert.equal(local.getItem('pw_logs_token'), null);
});

test('session-only login in another tab does not cancel a pending manual login', async () => {
    const local = new FakeStorage();
    const tabA = fixture({ localStorage: local });
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    tabA.responses.push(() => pending);
    tabA.tokenInput.value = 'tokA';
    tabA.ids['logs-remember'].checked = false;
    const submit = tabA.form.dispatch('submit');
    await new Promise(setImmediate);

    const tabB = fixture({ localStorage: local });
    tabB.responses.push({ body: makeBody('bbbbbbbbbbbbbbbb', 1, { prefix: 'B' }) });
    await connect(tabB, { token: 'tokB', remember: false });
    assert.equal(local.getItem('pw_logs_token'), null);
    assert.ok(local.getItem('pw_logs_token_removed'));

    release({ body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'A' }) });
    await submit;
    assert.equal(tabA.ids['logs-gate'].hidden, true);
    assert.equal(tabA.ids['logs-view'].hidden, false);
    assert.equal(tabA.sessionStorage.getItem('pw_logs_token'), 'tokA');
    assert.equal(tabA.ids['logs-gate-error'].hidden, true);
    assert.equal(tabB.ids['logs-view'].hidden, false);
});

test('session-only login in another tab does not cancel a session auto-connect', async () => {
    const local = new FakeStorage();
    const session = new FakeStorage();
    session.setItem('pw_logs_token', 'tokS');
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    const tabA = fixture({
        localStorage: local,
        sessionStorage: session,
        initialResponses: [() => pending],
    });
    assert.equal(tabA.requests.length, 1);
    assert.equal(tabA.requests[0].headers['X-PW-Admin-Token'], 'tokS');

    const tabB = fixture({ localStorage: local });
    tabB.responses.push({ body: makeBody('bbbbbbbbbbbbbbbb', 1, { prefix: 'B' }) });
    await connect(tabB, { token: 'tokB', remember: false });
    assert.ok(local.getItem('pw_logs_token_removed'));

    release({ body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'autoS' }) });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(tabA.ids['logs-gate'].hidden, true);
    assert.equal(tabA.ids['logs-view'].hidden, false);
    assert.equal(session.getItem('pw_logs_token'), 'tokS');
    assert.equal(tabA.ids['logs-gate-error'].hidden, true);
    assert.match(tabA.rows.children[0].textContent, /autoS-1/);
});

test('a gate tab syncs Remember when another tab saves a remembered token', async () => {
    const local = new FakeStorage();
    const gate = fixture({ localStorage: local });
    const other = fixture({ localStorage: local });
    assert.equal(gate.ids['logs-remember'].checked, false);

    other.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1) });
    await connect(other, { token: 'secret', remember: true });
    const saved = local.getItem('pw_logs_token_saved');
    gate.fireStorage({ key: 'pw_logs_token_saved', oldValue: null, newValue: saved });
    gate.fireStorage({ key: 'pw_logs_token', oldValue: null, newValue: 'secret' });
    gate.fireStorage({ key: 'pw_logs_token_removed', oldValue: null, newValue: null });
    assert.equal(gate.ids['logs-remember'].checked, true);

    gate.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 2, { prefix: 'gate' }) });
    await connect(gate, {
        token: 'secret',
        remember: gate.ids['logs-remember'].checked,
    });
    assert.equal(gate.ids['logs-view'].hidden, false);
    assert.equal(local.getItem('pw_logs_token'), 'secret');
    assert.match(local.getItem('pw_logs_token_saved'), /^\d+:/);
    assert.equal(other.ids['logs-view'].hidden, false);
});

test('gate Remember edits survive manual 401 and cross-tab storage events', async () => {
    const local = new FakeStorage();
    local.setItem('pw_logs_token', 'stored-token');
    local.setItem('pw_logs_token_saved', '1000:m');
    const f = fixture({
        localStorage: local,
        initialResponses: [
            { status: 500 },
            { status: 401 },
            { body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'good' }) },
        ],
    });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(f.ids['logs-gate'].hidden, false);
    assert.equal(f.ids['logs-remember'].checked, true);

    // User explicitly unchecks Remember, then submits a wrong token.
    f.ids['logs-remember'].checked = false;
    f.tokenInput.value = 'wrong-token';
    await f.form.dispatch('submit');
    assert.equal(f.ids['logs-remember'].checked, false);
    assert.match(f.ids['logs-gate-error'].textContent, /Invalid logs token/);

    // Correcting the token keeps the unchecked Remember choice.
    f.tokenInput.value = 'good-token';
    await f.form.dispatch('submit');
    assert.equal(f.ids['logs-view'].hidden, false);
    assert.equal(local.getItem('pw_logs_token'), null);
    assert.equal(f.sessionStorage.getItem('pw_logs_token'), 'good-token');
    assert.equal(f.ids['logs-remember'].checked, false);

    // At an idle gate, ticked Remember survives an unrelated cross-tab logout.
    const local2 = new FakeStorage();
    const gate = fixture({ localStorage: local2 });
    gate.ids['logs-remember'].checked = true;
    local2.setItem('pw_logs_logout', '9999999999999:other');
    gate.fireStorage({
        key: 'pw_logs_logout',
        newValue: '9999999999999:other',
    });
    assert.equal(gate.ids['logs-remember'].checked, true);

    // An explicitly unticked Remember survives another tab saving a token.
    gate.ids['logs-remember'].checked = false;
    local2.removeItem('pw_logs_logout');
    local2.setItem('pw_logs_token_saved', '2000000000000:m');
    local2.setItem('pw_logs_token', 'other-token');
    gate.fireStorage({
        key: 'pw_logs_token_saved',
        newValue: '2000000000000:m',
    });
    gate.fireStorage({ key: 'pw_logs_token', newValue: 'other-token' });
    assert.equal(gate.ids['logs-remember'].checked, false);
});

test('a manual 401 syncs Remember for a token saved by another tab while pending', async () => {
    const local = new FakeStorage();
    const tabA = fixture({ localStorage: local });
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    tabA.responses.push(() => pending);
    tabA.tokenInput.value = 'bad-token';
    tabA.ids['logs-remember'].checked = false;
    const submit = tabA.form.dispatch('submit');
    await new Promise(setImmediate);

    const tabB = fixture({ localStorage: local });
    tabB.responses.push({ body: makeBody('bbbbbbbbbbbbbbbb', 1, { prefix: 'B' }) });
    await connect(tabB, { token: 'other-token', remember: true });
    const saved = local.getItem('pw_logs_token_saved');
    tabA.fireStorage({ key: 'pw_logs_token_saved', newValue: saved });
    tabA.fireStorage({ key: 'pw_logs_token', newValue: 'other-token' });
    release({ status: 401 });
    await submit;
    assert.equal(tabA.ids['logs-gate'].hidden, false);
    assert.equal(local.getItem('pw_logs_token'), 'other-token');
    assert.equal(tabA.ids['logs-remember'].checked, true);
    assert.match(
        tabA.ids['logs-gate-error'].textContent,
        /newer remembered token/
    );

    tabA.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'next' }) });
    tabA.tokenInput.value = 'good-token';
    await tabA.form.dispatch('submit');
    assert.equal(tabA.ids['logs-view'].hidden, false);
    assert.equal(local.getItem('pw_logs_token'), 'good-token');
    assert.match(local.getItem('pw_logs_token_saved'), /^\d+:/);
    assert.equal(tabB.ids['logs-view'].hidden, false);
});

test('a stale auto-connect 401 preserves Remember and token edits made while pending', async () => {
    const local = new FakeStorage();
    local.setItem('pw_logs_token', 'stale-token');
    local.setItem('pw_logs_token_saved', '1000:stale');
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    const remembered = fixture({
        localStorage: local,
        initialResponses: [() => pending],
    });
    assert.equal(remembered.ids['logs-remember'].checked, true);
    assert.equal(remembered.requests.length, 1);

    // User enters the valid token while the stale remembered auto-connect runs.
    remembered.tokenInput.value = 'secret';
    remembered.ids['logs-remember'].checked = true;
    release({ status: 401 });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(local.getItem('pw_logs_token'), null);
    assert.equal(remembered.ids['logs-remember'].checked, true);
    assert.equal(remembered.tokenInput.value, 'secret');
    assert.equal(remembered.ids['logs-gate-error'].hidden, true);

    remembered.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'saved' }),
    });
    await connect(remembered, {
        token: 'secret',
        remember: remembered.ids['logs-remember'].checked,
    });
    assert.equal(remembered.ids['logs-view'].hidden, false);
    assert.equal(local.getItem('pw_logs_token'), 'secret');
    assert.match(local.getItem('pw_logs_token_saved'), /^\d+:/);
    assert.equal(remembered.sessionStorage.getItem('pw_logs_token'), null);

    // User ticks Remember while a stale session-only auto-connect is pending.
    const session = new FakeStorage();
    session.setItem('pw_logs_token', 'stale-session');
    let releaseSession;
    const sessionPending = new Promise(resolve => { releaseSession = resolve; });
    const sessionTab = fixture({
        sessionStorage: session,
        initialResponses: [() => sessionPending],
    });
    assert.equal(sessionTab.ids['logs-remember'].checked, false);
    sessionTab.ids['logs-remember'].checked = true;
    releaseSession({ status: 401 });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(session.getItem('pw_logs_token'), null);
    assert.equal(sessionTab.ids['logs-remember'].checked, true);
    assert.match(
        sessionTab.ids['logs-gate-error'].textContent,
        /Stored logs token was rejected/
    );
});

test('a manual login honors Remember changes made while the request is pending', async () => {
    const f = fixture();
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    f.responses.push(() => pending);
    f.tokenInput.value = 'tok-remember';
    f.ids['logs-remember'].checked = false;
    const submit = f.form.dispatch('submit');
    await new Promise(setImmediate);
    f.ids['logs-remember'].checked = true;
    release({ body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'remembered' }) });
    await submit;
    assert.equal(f.ids['logs-view'].hidden, false);
    assert.equal(f.ids['logs-remember'].checked, true);
    assert.equal(f.localStorage.getItem('pw_logs_token'), 'tok-remember');
    assert.match(f.localStorage.getItem('pw_logs_token_saved'), /^\d+:/);
    assert.equal(f.sessionStorage.getItem('pw_logs_token'), null);

    await f.ids['logs-lock'].dispatch('click');
    let release2;
    const pending2 = new Promise(resolve => { release2 = resolve; });
    f.responses.push(() => pending2);
    f.tokenInput.value = 'tok-session';
    f.ids['logs-remember'].checked = true;
    const submit2 = f.form.dispatch('submit');
    await new Promise(setImmediate);
    f.ids['logs-remember'].checked = false;
    release2({ body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'session' }) });
    await submit2;
    assert.equal(f.ids['logs-view'].hidden, false);
    assert.equal(f.ids['logs-remember'].checked, false);
    assert.equal(f.localStorage.getItem('pw_logs_token'), null);
    assert.equal(f.localStorage.getItem('pw_logs_token_saved'), null);
    assert.equal(f.sessionStorage.getItem('pw_logs_token'), 'tok-session');
});

test('a stored-token auto-connect honors Remember changes made while pending', async () => {
    const local = new FakeStorage();
    local.setItem('pw_logs_token', 'T');
    local.setItem('pw_logs_token_saved', '1000:m');
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    const f = fixture({
        localStorage: local,
        initialResponses: [() => pending],
    });
    assert.equal(f.ids['logs-remember'].checked, true);
    f.ids['logs-remember'].checked = false;
    release({ body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'auto-uncheck' }) });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(f.ids['logs-view'].hidden, false);
    assert.equal(f.ids['logs-remember'].checked, false);
    assert.equal(local.getItem('pw_logs_token'), null);
    assert.equal(local.getItem('pw_logs_token_saved'), null);
    assert.equal(f.sessionStorage.getItem('pw_logs_token'), 'T');
    assert.ok(local.getItem('pw_logs_token_removed'));
});

test('a failed stored-token auto-connect honors an unchecked Remember edit', async () => {
    const local = new FakeStorage();
    local.setItem('pw_logs_token', 'T');
    local.setItem('pw_logs_token_saved', '1000:m');
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    const f = fixture({
        localStorage: local,
        initialResponses: [() => pending],
    });
    assert.equal(f.ids['logs-remember'].checked, true);
    f.ids['logs-remember'].checked = false;
    release({ status: 500 });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(f.ids['logs-view'].hidden, true);
    assert.equal(f.ids['logs-gate'].hidden, false);
    assert.equal(local.getItem('pw_logs_token'), null);
    assert.equal(local.getItem('pw_logs_token_saved'), null);
    assert.ok(local.getItem('pw_logs_token_removed'));
    assert.equal(f.ids['logs-remember'].checked, false);
    assert.equal(f.sessionStorage.getItem('pw_logs_token'), null);
    assert.match(f.ids['logs-gate-error'].textContent, /HTTP 500/);
});

test('an older pending manual login preserves a newer remembered token from another tab', async () => {
    const local = new FakeStorage();
    let releaseA;
    const pendingA = new Promise(resolve => { releaseA = resolve; });
    const tabA = fixture({ localStorage: local });
    tabA.responses.push(() => pendingA);
    tabA.tokenInput.value = 'T';
    tabA.ids['logs-remember'].checked = false;
    const submitA = tabA.form.dispatch('submit');
    await new Promise(setImmediate);

    const tabB = fixture({ localStorage: local });
    tabB.responses.push({ body: makeBody('bbbbbbbbbbbbbbbb', 1, { prefix: 'B' }) });
    await connect(tabB, { token: 'T', remember: true });
    const savedAtB = local.getItem('pw_logs_token_saved');
    assert.ok(savedAtB);

    releaseA({ body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'A' }) });
    await submitA;
    // Earlier pending manual login adopts the identical newer remembered token
    // as a session-only login without disturbing the shared token.
    assert.equal(tabA.ids['logs-view'].hidden, false);
    assert.equal(tabA.ids['logs-gate'].hidden, true);
    assert.equal(local.getItem('pw_logs_token'), 'T');
    assert.equal(local.getItem('pw_logs_token_saved'), savedAtB);
    assert.equal(local.getItem('pw_logs_token_removed'), null);
    assert.equal(tabA.ids['logs-remember'].checked, false);
    assert.equal(tabA.sessionStorage.getItem('pw_logs_token'), 'T');
    assert.equal(tabB.ids['logs-view'].hidden, false);
});

test('a stale stored-token 401 preserves a same-token remembered entry saved while pending', async () => {
    const local = new FakeStorage();
    const session = new FakeStorage();
    session.setItem('pw_logs_token', 'T');
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    const f = fixture({
        localStorage: local,
        sessionStorage: session,
        initialResponses: [() => pending],
    });
    assert.equal(f.requests[0].headers['X-PW-Admin-Token'], 'T');

    local.setItem('pw_logs_token', 'T');
    local.setItem('pw_logs_token_saved', '2000:newer');
    release({ status: 401 });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(local.getItem('pw_logs_token'), 'T');
    assert.equal(local.getItem('pw_logs_token_saved'), '2000:newer');
    assert.equal(session.getItem('pw_logs_token'), null);
    assert.equal(f.ids['logs-remember'].checked, true);
    assert.equal(f.ids['logs-gate'].hidden, false);
    assert.equal(f.ids['logs-view'].hidden, true);
    assert.match(
        f.ids['logs-gate-error'].textContent,
        /Stored logs token was rejected/
    );
});

test('queued logout preserves a newer remembered token without a saved marker', async () => {
    const local = new FakeStorage();
    const f = fixture({ localStorage: local });
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1) });
    await connect(f, { remember: true });
    local.removeItem('pw_logs_token_saved');
    local.setItem('pw_logs_token', 'other-token');
    local.setItem('pw_logs_token_removed', '1000:old');
    f.fireStorage({
        key: 'pw_logs_logout',
        newValue: '9999999999999:other-tab',
    });
    assert.equal(f.ids['logs-gate'].hidden, false);
    assert.equal(f.ids['logs-view'].hidden, true);
    assert.equal(local.getItem('pw_logs_token'), 'other-token');
    assert.equal(local.getItem('pw_logs_token_saved'), null);
    assert.equal(local.getItem('pw_logs_token_removed'), '1000:old');
    assert.equal(f.ids['logs-remember'].checked, true);
});

test('stale token storage events do not delete a newer remembered token', async () => {
    const local = new FakeStorage();
    const gate = fixture({ localStorage: local });
    gate.ids['logs-remember'].checked = true;
    local.setItem('pw_logs_token', 'newer-token');
    local.setItem('pw_logs_token_saved', '2000:newer');

    // Queued TOKEN_KEY=null from an older login/logout must be ignored once a
    // newer remembered token exists in localStorage.
    gate.fireStorage({
        key: 'pw_logs_token',
        oldValue: 'old-token',
        newValue: null,
    });
    assert.equal(local.getItem('pw_logs_token'), 'newer-token');
    assert.equal(local.getItem('pw_logs_token_saved'), '2000:newer');
    assert.equal(gate.ids['logs-gate'].hidden, false);
    assert.equal(gate.ids['logs-remember'].checked, true);

    // A logout marker older than the saved token is stale for an idle gate tab.
    gate.fireStorage({
        key: 'pw_logs_logout',
        newValue: '1000:older',
    });
    assert.equal(local.getItem('pw_logs_token'), 'newer-token');
    assert.equal(local.getItem('pw_logs_token_saved'), '2000:newer');
    assert.equal(gate.ids['logs-gate'].hidden, false);
    assert.equal(gate.ids['logs-remember'].checked, true);

    // An active tab also ignores a stale removal when a newer remembered token
    // is currently present.
    const local2 = new FakeStorage();
    const active = fixture({ localStorage: local2 });
    active.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1) });
    await connect(active, { remember: true });
    local2.setItem('pw_logs_token', 'newer-token');
    local2.setItem('pw_logs_token_saved', '9999999999999:newer');
    active.fireStorage({
        key: 'pw_logs_token',
        oldValue: 'older-token',
        newValue: null,
    });
    assert.equal(active.ids['logs-gate'].hidden, true);
    assert.equal(active.ids['logs-view'].hidden, false);
    assert.equal(active.ids['logs-remember'].checked, true);
    assert.equal(local2.getItem('pw_logs_token'), 'newer-token');
});

test('delayed pre-login logout and removal events keep an active same-token remembered session', async () => {
    // Queued logout followed by removal from before this login.
    const local = new FakeStorage();
    const tabA = fixture({ localStorage: local });
    const tabB = fixture({ localStorage: local });
    tabB.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'b' }),
    });
    await connect(tabB, { token: 'SECRET', remember: true });
    await tabB.ids['logs-lock'].dispatch('click');
    const logoutMarker = local.getItem('pw_logs_logout');
    assert.equal(local.getItem('pw_logs_token'), null);

    tabA.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'a' }),
    });
    await connect(tabA, { token: 'SECRET', remember: true });
    const savedAfterA = local.getItem('pw_logs_token_saved');
    assert.equal(local.getItem('pw_logs_token'), 'SECRET');
    tabA.fireStorage({
        key: 'pw_logs_logout',
        oldValue: null,
        newValue: logoutMarker,
    });
    tabA.fireStorage({
        key: 'pw_logs_token',
        oldValue: 'SECRET',
        newValue: null,
    });
    assert.equal(tabA.ids['logs-view'].hidden, false);
    assert.equal(tabA.ids['logs-gate'].hidden, true);
    assert.equal(local.getItem('pw_logs_token'), 'SECRET');
    assert.equal(local.getItem('pw_logs_token_saved'), savedAfterA);
    assert.equal(local.getItem('pw_logs_token_removed'), null);

    // Removal delivered before the queued logout marker.
    const local2 = new FakeStorage();
    const tabC = fixture({ localStorage: local2 });
    const tabD = fixture({ localStorage: local2 });
    tabD.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'd' }),
    });
    await connect(tabD, { token: 'SECRET', remember: true });
    await tabD.ids['logs-lock'].dispatch('click');
    const logoutMarker2 = local2.getItem('pw_logs_logout');
    tabC.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'c' }),
    });
    await connect(tabC, { token: 'SECRET', remember: true });
    const savedAfterC = local2.getItem('pw_logs_token_saved');
    tabC.fireStorage({
        key: 'pw_logs_token',
        oldValue: 'SECRET',
        newValue: null,
    });
    assert.equal(tabC.ids['logs-view'].hidden, false);
    assert.equal(tabC.ids['logs-gate'].hidden, true);
    assert.equal(local2.getItem('pw_logs_token'), 'SECRET');
    assert.equal(local2.getItem('pw_logs_token_saved'), savedAfterC);
    tabC.fireStorage({
        key: 'pw_logs_logout',
        oldValue: null,
        newValue: logoutMarker2,
    });
    assert.equal(tabC.ids['logs-view'].hidden, false);
    assert.equal(local2.getItem('pw_logs_token'), 'SECRET');
});

test('stale token removal does not cancel a newer in-flight login', async () => {
    const f = fixture();
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    f.responses.push(() => pending);
    f.tokenInput.value = 'tokNew';
    f.ids['logs-remember'].checked = true;
    const submit = f.form.dispatch('submit');
    await new Promise(setImmediate);

    f.localStorage.setItem('pw_logs_token_removed', '1000:old');
    f.fireStorage({
        key: 'pw_logs_token',
        oldValue: 'old-token',
        newValue: null,
    });
    release({ body: makeBody('aaaaaaaaaaaaaaaa', 2, { prefix: 'accepted' }) });
    await submit;
    assert.equal(f.ids['logs-gate'].hidden, true);
    assert.equal(f.ids['logs-view'].hidden, false);
    assert.equal(f.ids['logs-remember'].checked, true);
    assert.equal(f.localStorage.getItem('pw_logs_token'), 'tokNew');
    assert.match(f.localStorage.getItem('pw_logs_token_saved'), /^\d+:/);
    assert.equal(f.localStorage.getItem('pw_logs_token_removed'), null);
    assert.match(f.rows.children[0].textContent, /accepted-1/);

    // A removal that happened after this login started still aborts it.
    await f.ids['logs-lock'].dispatch('click');
    f.localStorage.setItem('pw_logs_token', 'shared-remembered');
    f.localStorage.setItem('pw_logs_token_saved', '1000:shared');
    let release2;
    const pending2 = new Promise(resolve => { release2 = resolve; });
    f.responses.push(() => pending2);
    f.tokenInput.value = 'tokAbort';
    f.ids['logs-remember'].checked = true;
    const submit2 = f.form.dispatch('submit');
    await new Promise(setImmediate);
    f.localStorage.setItem('pw_logs_token_removed', '9999999999999:current');
    f.localStorage.removeItem('pw_logs_token');
    f.localStorage.removeItem('pw_logs_token_saved');
    f.fireStorage({
        key: 'pw_logs_token',
        oldValue: 'shared-remembered',
        newValue: null,
    });
    release2({ body: makeBody('aaaaaaaaaaaaaaaa', 1) });
    await submit2;
    assert.equal(f.ids['logs-gate'].hidden, false);
    assert.equal(f.ids['logs-view'].hidden, true);
    assert.equal(f.ids['logs-remember'].checked, true);
    assert.equal(f.localStorage.getItem('pw_logs_token'), null);
    assert.equal(f.sessionStorage.getItem('pw_logs_token'), null);
});

test('stale removal from an older logout cannot cancel a newer login', async () => {
    const f = fixture();
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    f.responses.push(() => pending);
    f.tokenInput.value = 'tokFresh';
    f.ids['logs-remember'].checked = true;
    const submit = f.form.dispatch('submit');
    await new Promise(setImmediate);

    // The logout marker is older than this login, and its queued TOKEN_KEY
    // removal carries no removal timestamp (clearStoredToken removed it).
    f.fireStorage({
        key: 'pw_logs_logout',
        newValue: '1000:older',
    });
    f.fireStorage({
        key: 'pw_logs_token',
        oldValue: 'old-token',
        newValue: null,
    });
    release({ body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'fresh-login' }) });
    await submit;
    assert.equal(f.ids['logs-gate'].hidden, true);
    assert.equal(f.ids['logs-view'].hidden, false);
    assert.equal(f.localStorage.getItem('pw_logs_token'), 'tokFresh');
    assert.match(f.rows.children[0].textContent, /fresh-login-1/);
});

test('a new session-only tab survives a stale token removal event', async () => {
    const f = fixture();
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'session-only' }) });
    await connect(f, { remember: false });
    assert.equal(f.ids['logs-view'].hidden, false);
    assert.equal(f.sessionStorage.getItem('pw_logs_token'), 'admin-token');
    assert.ok(f.localStorage.getItem('pw_logs_token_removed'));

    f.fireStorage({
        key: 'pw_logs_token',
        oldValue: 'admin-token',
        newValue: null,
    });
    assert.equal(f.ids['logs-gate'].hidden, true);
    assert.equal(f.ids['logs-view'].hidden, false);
    assert.equal(f.sessionStorage.getItem('pw_logs_token'), 'admin-token');
    assert.match(f.rows.children[0].textContent, /session-only-1/);
});

test('a stale 401 in one tab preserves a newer remembered token from another tab', async () => {
    const local = new FakeStorage();
    const oldTab = fixture({ localStorage: local });
    const newTab = fixture({ localStorage: local });
    oldTab.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'old' }) });
    await connect(oldTab, { remember: true });

    newTab.responses.push({ body: makeBody('bbbbbbbbbbbbbbbb', 1, { prefix: 'new' }) });
    await connect(newTab, { token: 'new-token', remember: true });
    assert.equal(local.getItem('pw_logs_token'), 'new-token');

    oldTab.responses.push({ status: 401 });
    await oldTab.runTimer(2000);
    assert.equal(oldTab.ids['logs-gate'].hidden, false);
    assert.equal(oldTab.ids['logs-view'].hidden, true);
    assert.equal(oldTab.ids['logs-remember'].checked, true);
    assert.equal(local.getItem('pw_logs_token'), 'new-token');
    assert.equal(newTab.ids['logs-gate'].hidden, true);
    assert.equal(newTab.ids['logs-view'].hidden, false);
    assert.equal(newTab.sessionStorage.getItem('pw_logs_token'), null);

    // A session-only tab with an older token also preserves the newer shared token.
    const localSession = new FakeStorage();
    const sessionTab = fixture({ localStorage: localSession });
    sessionTab.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1) });
    await connect(sessionTab, { remember: false });
    const rememberedTab = fixture({ localStorage: localSession });
    rememberedTab.responses.push({ body: makeBody('bbbbbbbbbbbbbbbb', 1) });
    await connect(rememberedTab, { token: 'new-token', remember: true });
    sessionTab.responses.push({ status: 401 });
    await sessionTab.runTimer(2000);
    assert.equal(localSession.getItem('pw_logs_token'), 'new-token');
    assert.equal(sessionTab.sessionStorage.getItem('pw_logs_token'), null);
    assert.equal(sessionTab.ids['logs-remember'].checked, true);
    assert.equal(sessionTab.ids['logs-view'].hidden, true);
    assert.equal(rememberedTab.ids['logs-view'].hidden, false);

    // A shared entry with the exact same rejected token is not preserved:
    // the 401 cleanup removes the rejected credential.
    const local2 = new FakeStorage();
    const tabA = fixture({ localStorage: local2 });
    const tabB = fixture({ localStorage: local2 });
    tabA.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1) });
    await connect(tabA, { remember: true });
    tabB.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1) });
    await connect(tabB, { remember: true });
    tabA.responses.push({ status: 401 });
    await tabA.runTimer(2000);
    assert.equal(local2.getItem('pw_logs_token'), null);
    assert.equal(local2.getItem('pw_logs_token_saved'), null);
    assert.match(local2.getItem('pw_logs_token_removed'), /^rejected:/);
    assert.equal(tabA.ids['logs-gate'].hidden, false);
    assert.equal(tabB.ids['logs-view'].hidden, false);
});

test('a cross-tab logout locks an old session but preserves a newer shared token', async () => {
    const local = new FakeStorage();
    const oldTab = fixture({ localStorage: local });
    oldTab.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1) });
    await connect(oldTab, { remember: true });

    const logoutAt = 9999999999999;
    local.setItem('pw_logs_token', 'newer-token');
    local.setItem('pw_logs_token_saved', `${logoutAt + 1000}:newer`);
    oldTab.fireStorage({
        key: 'pw_logs_logout',
        newValue: `${logoutAt}:other-tab`,
    });

    assert.equal(oldTab.ids['logs-gate'].hidden, false);
    assert.equal(oldTab.ids['logs-view'].hidden, true);
    assert.equal(oldTab.ids['logs-remember'].checked, true);
    assert.equal(local.getItem('pw_logs_token'), 'newer-token');
    assert.equal(local.getItem('pw_logs_token_saved'), `${logoutAt + 1000}:newer`);

    // A logout marker older than this tab's own session start is stale.
    oldTab.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1) });
    await connect(oldTab, { remember: false });
    oldTab.fireStorage({
        key: 'pw_logs_logout',
        newValue: '1000:stale',
    });
    assert.equal(oldTab.ids['logs-gate'].hidden, true);
    assert.equal(oldTab.ids['logs-view'].hidden, false);
});

test('previous-day timestamps split date and time for wrapping', async () => {
    const f = fixture();
    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 1, { time: '2020-01-02T03:04:05.000Z' }),
    });
    await connect(f);
    const timeCell = f.rows.children[0].children[0];
    assert.match(timeCell.textContent, /^\d{4}-\d{2}-\d{2}\n\d{2}:\d{2}:\d{2}\.\d{3}$/);
});

test('current-day timestamps show only local time', async () => {
    const today = new Date();
    const stamp = new Date(
        today.getFullYear(),
        today.getMonth(),
        today.getDate(),
        12,
        34,
        56,
        789
    );
    const f = fixture();
    const fixedNow = stamp.getTime();
    vm.runInContext(
        `Date = (function (RealDate) {
            return class extends RealDate {
                constructor(...args) {
                    super(...(args.length ? args : [${fixedNow}]));
                }
            };
        })(Date);`,
        f.sandbox
    );
    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 1, { time: stamp.toISOString() }),
    });
    await connect(f);
    const timeCell = f.rows.children[0].children[0];
    assert.equal(timeCell.textContent, '12:34:56.789');
    assert.doesNotMatch(timeCell.textContent, /\n/);
});

test('logout clears filter and search state for the next login', async () => {
    const f = fixture();
    const body = makeBody('aaaaaaaaaaaaaaaa', 2);
    body.entries[0].level = 'ERROR';
    body.entries[0].message = 'error one';
    body.entries[1].message = 'info two';
    f.responses.push({ body });
    await connect(f);

    f.ids['logs-level'].value = 'ERROR';
    await f.ids['logs-level'].dispatch('change');
    f.ids['logs-search'].value = 'error';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    assert.equal(f.rows.children.length, 1);
    assert.equal(f.ids['logs-reset-filters'].hidden, false);
    assert.match(f.ids['logs-meta'].textContent, /Filter: Level ERROR\+ · Search: "error"/);

    await f.ids['logs-filter-builder'].dispatch('click');
    assert.equal(f.ids['logs-filter-dialog'].open, true);
    await f.ids['logs-lock'].dispatch('click');
    assert.equal(f.ids['logs-filter-dialog'].open, false);
    assert.equal(f.ids['logs-level'].value, '');
    assert.equal(f.ids['logs-search'].value, '');
    assert.equal(f.ids['logs-reset-filters'].hidden, true);
    assert.equal(f.ids['logs-new'].hidden, true);

    f.responses.push({ body: makeBody('bbbbbbbbbbbbbbbb', 2, { prefix: 'again' }) });
    await connect(f);
    assert.equal(f.rows.children.length, 2);
    assert.match(f.ids['logs-meta'].textContent, /2 shown of 2 loaded/);
    assert.doesNotMatch(f.ids['logs-meta'].textContent, /Filter:/);
    await f.ids['logs-filter-builder'].dispatch('click');
    assert.equal(f.ids['logs-filter-include'].value, '');
    assert.equal(f.ids['logs-filter-exclude'].value, '');
    assert.equal(
        f.ids['logs-filter-preview'].textContent,
        'No filter (clears the Filter field)'
    );
    await f.ids['logs-filter-cancel'].dispatch('click');
});

test('copy and download export only the filtered entries as plain text', async () => {
    const f = fixture();
    const body = makeBody('aaaaaaaaaaaaaaaa', 2);
    body.entries[0].level = 'ERROR';
    body.entries[0].logger = 'app.fail';
    body.entries[0].message = 'boom <b>not html</b>';
    body.entries[0].exc = 'Traceback (most recent call last):\nValueError: bad';
    body.entries[1].message = 'hidden info entry';
    f.responses.push({ body });
    await connect(f);

    f.ids['logs-level'].value = 'ERROR';
    await f.ids['logs-level'].dispatch('change');
    assert.equal(f.rows.children.length, 1);

    await f.ids['logs-copy'].dispatch('click');
    assert.equal(f.copiedTexts.length, 1);
    assert.match(f.copiedTexts[0], /\[ERROR\] app\.fail: boom <b>not html<\/b>/);
    assert.match(f.copiedTexts[0], /ValueError: bad/);
    assert.doesNotMatch(f.copiedTexts[0], /hidden info entry/);
    assert.match(f.ids['logs-meta'].textContent, /Copied 1 log entry to the clipboard/);

    await f.ids['logs-download'].dispatch('click');
    const link = f.created.find(node => node.tagName === 'A' && node.download);
    assert.ok(link, 'expected a download link');
    assert.match(link.download, /^pypowerwall-logs-\d{8}-\d{6}\.txt$/);
    assert.equal(link.clicked, 1);
    const blob = f.blobContents.get(link.href);
    assert.ok(blob);
    assert.match(blob.parts[0], /boom <b>not html<\/b>/);
    assert.doesNotMatch(blob.parts[0], /hidden info entry/);
    assert.match(f.ids['logs-meta'].textContent, /Downloaded 1 log entry as pypowerwall-logs-/);
    assert.equal(f.blobContents.has(link.href), true);
    await f.runTimer(0);
    assert.equal(f.blobContents.has(link.href), false);
});

test('copy falls back to execCommand when the clipboard API is unavailable', async () => {
    const f = fixture();
    const body = makeBody('aaaaaaaaaaaaaaaa', 1);
    body.entries[0].message = 'fallback copy line';
    f.responses.push({ body });
    await connect(f);

    f.sandbox.navigator.clipboard.writeText = async () => {
        throw new Error('clipboard denied');
    };
    const commands = [];
    f.sandbox.document.execCommand = command => {
        commands.push(command);
        return true;
    };
    await f.ids['logs-copy'].dispatch('click');
    assert.deepEqual(commands, ['copy']);
    const area = f.created.find(node => node.tagName === 'TEXTAREA');
    assert.ok(area, 'expected a temporary textarea');
    assert.match(area.value, /fallback copy line/);
    assert.equal(area.selected, true);
    assert.equal(area.parent, null);
    assert.match(f.ids['logs-meta'].textContent, /Copied 1 log entry to the clipboard/);
});

test('copy works when navigator.clipboard is missing', async () => {
    const f = fixture();
    const body = makeBody('aaaaaaaaaaaaaaaa', 1);
    body.entries[0].message = 'no clipboard api';
    f.responses.push({ body });
    await connect(f);

    f.sandbox.navigator.clipboard = undefined;
    f.sandbox.document.activeElement = f.ids['logs-copy'];
    f.ids['logs-copy'].focused = false;
    const commands = [];
    f.sandbox.document.execCommand = command => {
        commands.push(command);
        return true;
    };
    await f.ids['logs-copy'].dispatch('click');
    assert.deepEqual(commands, ['copy']);
    assert.equal(f.ids['logs-copy'].focused, true);
    assert.match(f.ids['logs-meta'].textContent, /Copied 1 log entry to the clipboard/);
});

test('failed download click still revokes the blob URL', async () => {
    const f = fixture();
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1) });
    await connect(f);
    const original = f.sandbox.document.createElement;
    f.sandbox.document.createElement = tag => {
        const element = original(tag);
        if (String(tag).toLowerCase() === 'a') {
            element.click = () => {
                throw new Error('download blocked');
            };
        }
        return element;
    };
    await f.ids['logs-download'].dispatch('click');
    assert.equal(f.blobContents.size, 1);
    await f.runTimer(0);
    assert.equal(f.blobContents.size, 0);
    assert.match(
        f.ids['logs-meta'].textContent,
        /Download is not available in this browser\./
    );
});

test('download reports unavailable when anchor.click is missing', async () => {
    const f = fixture();
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1) });
    await connect(f);
    const original = f.sandbox.document.createElement;
    f.sandbox.document.createElement = tag => {
        const element = original(tag);
        if (String(tag).toLowerCase() === 'a') element.click = undefined;
        return element;
    };
    await f.ids['logs-download'].dispatch('click');
    assert.match(
        f.ids['logs-meta'].textContent,
        /Download is not available in this browser\./
    );
    assert.doesNotMatch(f.ids['logs-meta'].textContent, /Downloaded 1 log entry/);
    const link = f.created.find(node => node.tagName === 'A' && node.download);
    assert.ok(link);
    assert.equal(link.clicked || 0, 0);
});

test('copy and download flush a pending search edit before exporting', async () => {
    const f = fixture();
    const body = makeBody('aaaaaaaaaaaaaaaa', 2);
    body.entries[0].message = 'alpha one';
    body.entries[1].message = 'beta two';
    f.responses.push({ body });
    await connect(f);
    assert.equal(f.rows.children.length, 2);

    f.ids['logs-search'].value = 'beta';
    await f.ids['logs-search'].dispatch('input');
    assert.ok([...f.timers.values()].some(timer => timer.delay === 120));
    await f.ids['logs-copy'].dispatch('click');
    assert.ok(![...f.timers.values()].some(timer => timer.delay === 120));
    assert.equal(f.copiedTexts.length, 1);
    assert.match(f.copiedTexts[0], /beta two/);
    assert.doesNotMatch(f.copiedTexts[0], /alpha one/);
    assert.match(f.ids['logs-meta'].textContent, /Filter: Search: "beta"/);

    await f.ids['logs-reset-filters'].dispatch('click');
    f.ids['logs-search'].value = 'alpha';
    await f.ids['logs-search'].dispatch('input');
    await f.ids['logs-download'].dispatch('click');
    const link = f.created.find(node => node.tagName === 'A' && node.download);
    assert.ok(link, 'expected a download link');
    const blob = f.blobContents.get(link.href);
    assert.ok(blob);
    assert.match(blob.parts[0], /alpha one/);
    assert.doesNotMatch(blob.parts[0], /beta two/);
    assert.match(f.ids['logs-meta'].textContent, /Filter: Search: "alpha"/);
});

test('copy and download clean up and report failures', async () => {
    const f = fixture();
    const body = makeBody('aaaaaaaaaaaaaaaa', 1);
    f.responses.push({ body });
    await connect(f);

    f.sandbox.navigator.clipboard.writeText = async () => {
        throw new Error('clipboard denied');
    };
    f.sandbox.document.execCommand = () => {
        throw new Error('execCommand denied');
    };
    await f.ids['logs-copy'].dispatch('click');
    assert.match(f.ids['logs-meta'].textContent, /Copy failed; use Download instead\./);
    const area = f.created.find(node => node.tagName === 'TEXTAREA');
    assert.ok(area, 'expected a temporary textarea');
    assert.equal(area.parent, null, 'failed copy must still remove the textarea');

    f.sandbox.URL = {};
    await f.ids['logs-download'].dispatch('click');
    assert.match(
        f.ids['logs-meta'].textContent,
        /Download is not available in this browser\./
    );
    assert.ok(!f.created.some(node => node.tagName === 'A' && node.download));
});

test('scrolling up stops autoscroll and new entries use the jump button', async () => {
    const f = fixture();
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 2, { prefix: 'startup' }) });
    await connect(f);
    const list = f.ids['logs-list'];
    list.scrollHeight = 600;
    list.clientHeight = 300;

    list.scrollTop = 300;
    await list.dispatch('scroll');
    assert.equal(f.ids['logs-follow'].checked, true);

    list.scrollTop = 250;
    await list.dispatch('scroll');
    assert.equal(f.ids['logs-follow'].checked, false);
    assert.equal(f.ids['logs-new'].hidden, true);

    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 1, {
            start: 3,
            seqStart: 3,
            prefix: 'live',
        }),
    });
    await f.runTimer(2000);
    assert.equal(f.rows.children.length, 3);
    assert.equal(f.ids['logs-new'].hidden, false);
    assert.equal(f.ids['logs-new'].textContent, '1 new entry');
});

test('new entries show a jump button when autoscroll is off, and clicking it follows again', async () => {
    const f = fixture();
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1) });
    await connect(f);
    f.ids['logs-follow'].checked = false;
    await f.ids['logs-follow'].dispatch('change');
    assert.equal(f.ids['logs-new'].hidden, true);

    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 2, { start: 2, seqStart: 2, prefix: 'live' }),
    });
    await f.runTimer(2000);
    assert.equal(f.rows.children.length, 3);
    assert.equal(f.ids['logs-new'].hidden, false);
    assert.match(f.ids['logs-new'].textContent, /2 new entries/);

    await f.ids['logs-new'].dispatch('click');
    assert.equal(f.ids['logs-follow'].checked, true);
    assert.equal(f.ids['logs-new'].hidden, true);
    assert.equal(f.ids['logs-list'].focused, true);
    assert.equal(f.ids['logs-list'].scrollTop, f.ids['logs-list'].scrollHeight);

    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 1, { start: 4, seqStart: 4, prefix: 'live' }),
    });
    await f.runTimer(2000);
    assert.equal(f.rows.children.length, 4);
    assert.equal(f.ids['logs-new'].hidden, true);
});

test('new-entry counter never exceeds loaded rows or counts filtered-out entries', async () => {
    const capped = fixture();
    capped.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1) });
    await connect(capped);
    capped.ids['logs-follow'].checked = false;
    await capped.ids['logs-follow'].dispatch('change');

    let nextSeq = 2;
    for (const count of [400, 400, 300]) {
        const body = makeBody('aaaaaaaaaaaaaaaa', count, {
            start: nextSeq,
            seqStart: nextSeq,
            prefix: 'live',
        });
        body.buffered = Math.min(1000, nextSeq - 1 + count);
        capped.responses.push({ body });
        await capped.runTimer(2000);
        nextSeq += count;
    }
    assert.equal(capped.rows.children.length, 1000);
    assert.equal(capped.ids['logs-new'].hidden, false);
    assert.equal(capped.ids['logs-new'].textContent, '1000 new entries');
    assert.match(capped.ids['logs-meta'].textContent, /1000 shown of 1000 loaded/);

    const filtered = fixture();
    const initial = makeBody('aaaaaaaaaaaaaaaa', 2);
    initial.entries[0].message = 'alpha one';
    initial.entries[1].message = 'beta two';
    filtered.responses.push({ body: initial });
    await connect(filtered);
    filtered.ids['logs-search'].value = 'alpha';
    await filtered.ids['logs-search'].dispatch('input');
    await filtered.runTimer(120);
    assert.equal(filtered.rows.children.length, 1);
    filtered.ids['logs-follow'].checked = false;
    await filtered.ids['logs-follow'].dispatch('change');

    const batch = makeBody('aaaaaaaaaaaaaaaa', 2, {
        start: 3,
        seqStart: 3,
        prefix: 'live',
    });
    batch.entries[0].message = 'alpha three';
    batch.entries[1].message = 'beta four';
    batch.next_seq = 4;
    batch.buffered = 4;
    filtered.responses.push({ body: batch });
    await filtered.runTimer(2000);
    assert.equal(filtered.rows.children.length, 2);
    assert.equal(filtered.ids['logs-new'].textContent, '1 new entry');
    assert.equal(filtered.ids['logs-new'].hidden, false);

    const nonmatching = makeBody('aaaaaaaaaaaaaaaa', 1, {
        start: 5,
        seqStart: 5,
        prefix: 'live',
    });
    nonmatching.entries[0].message = 'beta five';
    nonmatching.next_seq = 5;
    nonmatching.buffered = 5;
    filtered.responses.push({ body: nonmatching });
    await filtered.runTimer(2000);
    assert.equal(filtered.rows.children.length, 2);
    assert.equal(filtered.ids['logs-new'].textContent, '1 new entry');
    assert.match(filtered.ids['logs-meta'].textContent, /2 shown of 5 loaded/);

    // A filter change re-renders the view and clears the unseen counter.
    filtered.ids['logs-search'].value = 'beta';
    await filtered.ids['logs-search'].dispatch('input');
    await filtered.runTimer(120);
    assert.equal(filtered.ids['logs-new'].hidden, true);
});

test('search highlights matches in level, logger, message and exception cells', async () => {
    const f = fixture();
    const body = makeBody('aaaaaaaaaaaaaaaa', 3);
    body.entries[0].level = 'ERROR';
    body.entries[0].logger = 'app.module';
    body.entries[0].message = 'boom happened';
    body.entries[0].exc = null;
    body.entries[1].level = 'INFO';
    body.entries[1].logger = 'my.error.logger';
    body.entries[1].message = 'plain message';
    body.entries[1].exc = 'Traceback: error details';
    body.entries[2].message = 'ok';
    f.responses.push({ body });
    await connect(f);

    f.ids['logs-search'].value = 'error';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    assert.equal(f.rows.children.length, 2);

    const first = f.rows.children[0];
    assert.equal(first.children[1].querySelectorAll('.log-match').length, 1);
    assert.equal(first.children[1].querySelector('.log-match').textContent, 'ERROR');
    assert.equal(first.children[3].querySelectorAll('.log-match').length, 0);

    const second = f.rows.children[1];
    assert.equal(second.children[2].querySelectorAll('.log-match').length, 1);
    assert.equal(second.children[2].querySelector('.log-match').textContent, 'error');
    const exc = second.querySelector('.log-exc');
    assert.ok(exc, 'expected exception block');
    assert.equal(exc.querySelectorAll('.log-match').length, 1);
    assert.equal(exc.querySelector('.log-match').textContent, 'error');
});

test('highlighting caps marks per cell and skips very long cells', async () => {
    const f = fixture();
    const body = makeBody('aaaaaaaaaaaaaaaa', 4);
    body.entries[0].message = 'e'.repeat(200);
    body.entries[1].message = 'e'.repeat(5000);
    body.entries[2].message = 'e'.repeat(4096);
    body.entries[3].message = 'e'.repeat(4097);
    f.responses.push({ body });
    await connect(f);

    f.ids['logs-search'].value = 'e';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    assert.equal(f.rows.children.length, 4);

    const capped = f.rows.children[0].children[3];
    assert.equal(capped.querySelectorAll('.log-match').length, 50);
    assert.equal(capped.textContent, 'e'.repeat(200));

    const skipped = f.rows.children[1].children[3];
    assert.equal(skipped.querySelectorAll('.log-match').length, 0);
    assert.equal(skipped.textContent, 'e'.repeat(5000));

    const boundary = f.rows.children[2].children[3];
    assert.equal(boundary.querySelectorAll('.log-match').length, 50);
    assert.equal(boundary.textContent, 'e'.repeat(4096));

    const overBoundary = f.rows.children[3].children[3];
    assert.equal(overBoundary.querySelectorAll('.log-match').length, 0);
    assert.equal(overBoundary.textContent, 'e'.repeat(4097));
});

test('highlighting caps total marks per render and prioritizes the newest rows', async () => {
    const f = fixture();
    const body = makeBody('aaaaaaaaaaaaaaaa', 80);
    body.entries.forEach(entry => {
        entry.message = 'e'.repeat(100);
    });
    f.responses.push({ body });
    await connect(f);

    f.ids['logs-search'].value = 'e';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    const totalMarks = () => f.rows.querySelectorAll('.log-match').length;
    assert.equal(totalMarks(), 2000);
    assert.equal(f.rows.children[0].querySelectorAll('.log-match').length, 0);
    assert.ok(f.rows.children[79].querySelectorAll('.log-match').length > 0);

    const appended = makeBody('aaaaaaaaaaaaaaaa', 1, {
        start: 81,
        seqStart: 81,
        prefix: 'e',
    });
    appended.entries[0].message = 'e'.repeat(100);
    appended.buffered = 81;
    f.responses.push({ body: appended });
    await f.runTimer(2000);
    assert.equal(f.rows.children.length, 81);
    assert.ok(f.rows.children[80].querySelectorAll('.log-match').length > 0);
    assert.ok(totalMarks() <= 2000 && totalMarks() > 1500);

    // A full re-render resets the budget and highlights the newest row again.
    await f.ids['logs-level'].dispatch('change');
    assert.equal(f.rows.children.length, 81);
    assert.equal(totalMarks(), 2000);
    assert.ok(f.rows.children[80].querySelectorAll('.log-match').length > 0);
});

test('live-appended rows reclaim marks when the highlight budget is spent', async () => {
    const f = fixture();
    const body = makeBody('aaaaaaaaaaaaaaaa', 1000);
    body.entries.forEach(entry => {
        entry.message = 'alpha beta gamma';
    });
    f.responses.push({ body });
    await connect(f);
    f.ids['logs-search'].value = 'alpha OR beta OR gamma';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    const totalMarks = () => f.rows.querySelectorAll('.log-match').length;
    assert.equal(totalMarks(), 2000);
    assert.ok(f.rows.children[999].querySelectorAll('.log-match').length > 0);

    let nextSeq = 1001;
    for (let i = 0; i < 20; i += 1) {
        const batch = makeBody('aaaaaaaaaaaaaaaa', 1, {
            start: nextSeq,
            seqStart: nextSeq,
        });
        batch.entries[0].message = 'alpha beta gamma';
        batch.buffered = 1000;
        f.responses.push({ body: batch });
        await f.runTimer(2000);
        nextSeq += 1;
        assert.ok(totalMarks() <= 2000);
        assert.ok(
            f.rows.children[999].querySelectorAll('.log-match').length > 0
        );
    }
    assert.equal(f.rows.children[999].dataset.seq, '1020');
    assert.match(f.rows.children[999].textContent, /alpha beta gamma/);
});

test('live-appended rows reclaim enough marks for all four highlighted cells', async () => {
    const makeInitial = count => {
        const body = makeBody('aaaaaaaaaaaaaaaa', count);
        body.entries.forEach(entry => {
            entry.level = 'INFO';
            entry.logger = 'plain';
            entry.message = 'q'.repeat(50);
            entry.exc = null;
        });
        return body;
    };

    const full = fixture();
    full.responses.push({ body: makeInitial(40) });
    await connect(full);
    full.ids['logs-search'].value = 'q';
    await full.ids['logs-search'].dispatch('input');
    await full.runTimer(120);
    assert.equal(full.rows.querySelectorAll('.log-match').length, 2000);
    const rich = makeBody('aaaaaaaaaaaaaaaa', 1, { start: 41, seqStart: 41 });
    rich.entries[0].level = 'Q'.repeat(50);
    rich.entries[0].logger = 'q'.repeat(50);
    rich.entries[0].message = 'q'.repeat(50);
    rich.entries[0].exc = 'q'.repeat(50);
    rich.buffered = 41;
    full.responses.push({ body: rich });
    await full.runTimer(2000);
    const newestFull = full.rows.children[full.rows.children.length - 1];
    assert.equal(newestFull.children[1].querySelectorAll('.log-match').length, 50);
    assert.equal(newestFull.children[2].querySelectorAll('.log-match').length, 50);
    assert.equal(newestFull.children[3].querySelectorAll('.log-match').length, 100);
    assert.equal(newestFull.querySelectorAll('.log-match').length, 200);
    assert.equal(full.rows.querySelectorAll('.log-match').length, 2000);

    const partial = fixture();
    partial.responses.push({ body: makeInitial(38) });
    await connect(partial);
    partial.ids['logs-search'].value = 'q';
    await partial.ids['logs-search'].dispatch('input');
    await partial.runTimer(120);
    assert.equal(partial.rows.querySelectorAll('.log-match').length, 1900);
    const richPartial = makeBody('aaaaaaaaaaaaaaaa', 1, { start: 39, seqStart: 39 });
    richPartial.entries[0].level = 'INFO';
    richPartial.entries[0].logger = 'q'.repeat(50);
    richPartial.entries[0].message = 'q'.repeat(50);
    richPartial.entries[0].exc = 'q'.repeat(50);
    richPartial.buffered = 39;
    partial.responses.push({ body: richPartial });
    await partial.runTimer(2000);
    const newestPartial = partial.rows.children[partial.rows.children.length - 1];
    assert.equal(newestPartial.children[2].querySelectorAll('.log-match').length, 50);
    assert.equal(newestPartial.children[3].querySelectorAll('.log-match').length, 100);
    assert.equal(newestPartial.querySelectorAll('.log-match').length, 150);
    assert.ok(partial.rows.querySelectorAll('.log-match').length <= 2000);
});

test('highlighting refunds the mark budget when marked rows are evicted', async () => {
    const f = fixture();
    const initial = makeBody('aaaaaaaaaaaaaaaa', 100);
    initial.entries.forEach(entry => {
        entry.message = 'q'.repeat(100);
    });
    f.responses.push({ body: initial });
    await connect(f);

    f.ids['logs-search'].value = 'q';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    assert.equal(f.rows.querySelectorAll('.log-match').length, 2000);

    const batch = makeBody('aaaaaaaaaaaaaaaa', 1000, {
        start: 101,
        seqStart: 101,
        prefix: 'q',
    });
    batch.entries.forEach(entry => {
        entry.message = 'q'.repeat(5);
    });
    batch.buffered = 1000;
    batch.next_seq = 1100;
    f.responses.push({ body: batch });
    await f.runTimer(2000);
    assert.equal(f.rows.children.length, 1000);
    assert.equal(f.rows.querySelectorAll('.log-match').length, 2000);
    assert.ok(f.rows.children[999].querySelectorAll('.log-match').length > 0);
});

test('highlighting skips negated terms even when a visible match contains them', async () => {
    const f = fixture();
    const body = makeBody('aaaaaaaaaaaaaaaa', 2);
    body.entries[0].message = 'alpha beta';
    body.entries[1].message = 'beta only';
    f.responses.push({ body });
    await connect(f);

    f.ids['logs-search'].value = 'alpha OR NOT beta';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    assert.equal(f.rows.children.length, 1);
    assert.match(f.rows.children[0].textContent, /alpha beta/);
    assert.deepEqual(
        f.rows.querySelectorAll('.log-match').map(node => node.textContent),
        ['alpha']
    );
});

test('search highlights matches and reset restores all rows', async () => {
    const f = fixture();
    const body = makeBody('aaaaaaaaaaaaaaaa', 3);
    body.entries[0].message = 'Alpha beta';
    body.entries[1].message = 'alpha BETA';
    body.entries[2].message = 'gamma';
    f.responses.push({ body });
    await connect(f);

    f.ids['logs-search'].value = 'alpha';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    assert.equal(f.rows.children.length, 2);
    assert.equal(f.rows.children[0].querySelectorAll('.log-match').length, 1);
    assert.equal(f.rows.children[0].querySelector('.log-match').textContent, 'Alpha');
    assert.equal(f.rows.children[1].querySelector('.log-match').textContent, 'alpha');
    assert.match(f.ids['logs-meta'].textContent, /Filter: Search: "alpha"/);
    assert.equal(f.ids['logs-reset-filters'].hidden, false);

    f.ids['logs-search'].value = '304 "0.18.2"';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    assert.match(
        f.ids['logs-meta'].textContent,
        /Filter: Search: "304" AND "0\.18\.2"/
    );

    await f.ids['logs-reset-filters'].dispatch('click');
    assert.equal(f.rows.children.length, 3);
    assert.equal(f.ids['logs-search'].value, '');
    assert.equal(f.ids['logs-search'].focused, true);
    assert.equal(f.ids['logs-reset-filters'].hidden, true);
    assert.equal(f.rows.querySelectorAll('.log-match').length, 0);
    assert.doesNotMatch(f.ids['logs-meta'].textContent, /Filter:/);
});

test('boolean search supports OR, NOT and parentheses and highlights positive terms only', async () => {
    const f = fixture();
    const body = makeBody('aaaaaaaaaaaaaaaa', 4);
    body.entries[0].message = 'alpha beta';
    body.entries[1].message = 'beta gamma';
    body.entries[2].message = 'delta timeout';
    body.entries[3].message = 'alpha gamma';
    f.responses.push({ body });
    await connect(f);

    f.ids['logs-search'].value = '(alpha OR delta) NOT beta';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    assert.equal(f.rows.children.length, 2);
    assert.match(f.rows.children[0].textContent, /delta timeout/);
    assert.match(f.rows.children[1].textContent, /alpha gamma/);
    const marks = f.rows.querySelectorAll('.log-match').map(node => node.textContent);
    assert.deepEqual(marks.sort(), ['alpha', 'delta']);
    assert.match(
        f.ids['logs-meta'].textContent,
        /Filter: Search: \("alpha" OR "delta"\) AND NOT "beta"/
    );

    f.ids['logs-search'].value = 'alpha AND NOT gamma';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    assert.equal(f.rows.children.length, 1);
    assert.match(f.rows.children[0].textContent, /alpha beta/);
    assert.match(f.ids['logs-meta'].textContent, /"alpha" AND NOT "gamma"/);

    await f.ids['logs-reset-filters'].dispatch('click');
    assert.equal(f.rows.children.length, 4);
});

test('quoted phrases do not match across adjacent log fields', async () => {
    const f = fixture();
    const body = makeBody('aaaaaaaaaaaaaaaa', 1);
    body.entries[0].level = 'INFO';
    body.entries[0].logger = 'app.test';
    body.entries[0].message = 'hello';
    body.entries[0].exc = null;
    f.responses.push({ body });
    await connect(f);

    f.ids['logs-search'].value = '"INFO app"';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    assert.equal(f.rows.querySelectorAll('.log-row').length, 0);
    assert.match(f.rows.textContent, /No log entries match/);

    f.ids['logs-search'].value = 'INFO app';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    assert.equal(f.rows.querySelectorAll('.log-row').length, 1);
    assert.deepEqual(
        f.rows.querySelectorAll('.log-match')
            .map(mark => mark.textContent)
            .sort(),
        ['INFO', 'app']
    );
});

test('search highlighting escapes regex metacharacters and prefers longer terms', async () => {
    const f = fixture();
    const body = makeBody('aaaaaaaaaaaaaaaa', 2);
    body.entries[0].message = 'alpha beta alpha a+b [x] C++';
    body.entries[1].message = 'unmatched';
    f.responses.push({ body });
    await connect(f);

    f.ids['logs-search'].value = 'alpha "alpha beta" "a+b" "[x]" "C++"';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    assert.equal(f.rows.children.length, 1);
    assert.match(f.rows.children[0].textContent, /alpha beta alpha a\+b \[x\] C\+\+/);
    assert.deepEqual(
        f.rows.querySelectorAll('.log-match').map(node => node.textContent),
        ['alpha beta', 'alpha', 'a+b', '[x]', 'C++']
    );
});

test('search keeps lowercase operators and apostrophes literal and quotes phrases', async () => {
    const f = fixture();
    const body = makeBody('aaaaaaaaaaaaaaaa', 3);
    body.entries[0].message = "don't panic";
    body.entries[1].message = 'alpha or delta';
    body.entries[2].message = 'literal "OR" phrase';
    f.responses.push({ body });
    await connect(f);

    f.ids['logs-search'].value = "don't";
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    assert.equal(f.rows.children.length, 1);
    assert.match(f.rows.children[0].textContent, /don't panic/);

    f.ids['logs-search'].value = 'alpha or delta';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    assert.equal(f.rows.children.length, 1);
    assert.match(f.rows.children[0].textContent, /alpha or delta/);
    assert.match(
        f.ids['logs-meta'].textContent,
        /Filter: Search: "alpha" AND "or" AND "delta"/
    );

    f.ids['logs-search'].value = '"OR" phrase';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    assert.equal(f.rows.children.length, 1);
    assert.match(f.rows.children[0].textContent, /literal "OR" phrase/);
    assert.match(
        f.ids['logs-meta'].textContent,
        /Filter: Search: "OR" AND "phrase"/
    );
});

test('invalid boolean filters keep the previous view, show an error and clear on reset', async () => {
    const f = fixture();
    const body = makeBody('aaaaaaaaaaaaaaaa', 2);
    body.entries[0].message = 'alpha';
    body.entries[1].message = 'beta';
    f.responses.push({ body });
    await connect(f);
    assert.equal(f.rows.children.length, 2);

    const cases = [
        ['"alpha', 'Unmatched quote.'],
        ['alpha OR', 'Missing term.'],
        ['(alpha', 'Missing closing parenthesis.'],
        ['alpha )', 'Unexpected closing parenthesis.'],
        ['()', 'Unexpected closing parenthesis.'],
        ['alpha AND OR beta', 'Unexpected OR.'],
        ['alpha AND AND beta', 'Unexpected AND.'],
    ];
    for (const [query, message] of cases) {
        f.ids['logs-search'].value = query;
        await f.ids['logs-search'].dispatch('input');
        await f.runTimer(120);
        assert.equal(f.rows.children.length, 2, query);
        assert.equal(f.ids['logs-search'].attrs['aria-invalid'], 'true', query);
        const meta = f.ids['logs-meta'].textContent;
        assert.ok(
            meta.includes(`Search error: ${message}`)
            && meta.includes('The filter was not applied.'),
            `${query}: ${meta}`
        );
        assert.doesNotMatch(meta, /Filter:/, query);
    }

    f.ids['logs-search'].value = 'alpha OR beta';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    assert.equal(f.rows.children.length, 2);
    assert.equal(f.ids['logs-search'].attrs['aria-invalid'], undefined);
    assert.match(f.ids['logs-meta'].textContent, /Filter: Search: "alpha" OR "beta"/);
    assert.doesNotMatch(f.ids['logs-meta'].textContent, /Search error/);

    f.ids['logs-search'].value = 'alpha AND OR';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    assert.equal(f.ids['logs-search'].attrs['aria-invalid'], 'true');
    await f.ids['logs-reset-filters'].dispatch('click');
    assert.equal(f.rows.children.length, 2);
    assert.equal(f.ids['logs-search'].value, '');
    assert.equal(f.ids['logs-search'].attrs['aria-invalid'], undefined);
    assert.doesNotMatch(f.ids['logs-meta'].textContent, /Search error|Filter:/);
});

test('boolean filters enforce token and nesting limits at the boundary', async () => {
    const f = fixture();
    const body = makeBody('aaaaaaaaaaaaaaaa', 2);
    body.entries[0].message = 'alpha';
    body.entries[1].message = 'beta';
    f.responses.push({ body });
    await connect(f);

    const atTokenLimit = `NOT ${Array(150).fill('alpha').join(' OR ')}`; // 300 tokens
    f.ids['logs-search'].value = atTokenLimit;
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    assert.equal(f.ids['logs-search'].attrs['aria-invalid'], undefined);
    assert.doesNotMatch(f.ids['logs-meta'].textContent, /Search error/);
    assert.match(f.ids['logs-meta'].textContent, /Filter: Search: /);
    assert.equal(f.rows.children.length, 2);

    const overTokenLimit = Array(151).fill('alpha').join(' OR '); // 301 tokens
    f.ids['logs-search'].value = overTokenLimit;
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    assert.equal(f.ids['logs-search'].attrs['aria-invalid'], 'true');
    assert.match(
        f.ids['logs-meta'].textContent,
        /Search error: The filter is too complex\. The filter was not applied\./
    );
    assert.equal(f.rows.children.length, 2);

    await f.ids['logs-reset-filters'].dispatch('click');
    const atDepthLimit = `${'('.repeat(32)}alpha${')'.repeat(32)}`;
    f.ids['logs-search'].value = atDepthLimit;
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    assert.equal(f.ids['logs-search'].attrs['aria-invalid'], undefined);
    assert.match(f.ids['logs-meta'].textContent, /Filter: Search: "alpha"/);

    const overDepthLimit = `${'('.repeat(33)}alpha${')'.repeat(33)}`;
    f.ids['logs-search'].value = overDepthLimit;
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    assert.equal(f.ids['logs-search'].attrs['aria-invalid'], 'true');
    assert.match(
        f.ids['logs-meta'].textContent,
        /Search error: Too many nested parentheses\. The filter was not applied\./
    );
});

test('filter builder builds All/Any/Exclude queries, prefills simple filters and clears them', async () => {
    const f = fixture();
    const body = makeBody('aaaaaaaaaaaaaaaa', 4);
    body.entries[0].message = '200 ok';
    body.entries[1].message = '304 ok';
    body.entries[2].message = '200 health';
    body.entries[3].message = '500 error';
    f.responses.push({ body });
    await connect(f);

    await f.ids['logs-filter-builder'].dispatch('click');
    assert.equal(f.ids['logs-filter-dialog'].open, true);
    assert.equal(
        f.ids['logs-filter-preview'].textContent,
        'No filter (clears the Filter field)'
    );
    f.ids['logs-filter-include'].value = '200, 304';
    await f.ids['logs-filter-include'].dispatch('input');
    f.ids['logs-filter-match'].value = 'any';
    await f.ids['logs-filter-match'].dispatch('change');
    f.ids['logs-filter-exclude'].value = 'health';
    await f.ids['logs-filter-exclude'].dispatch('input');
    const query = '("200" OR "304") AND NOT "health"';
    assert.equal(f.ids['logs-filter-preview'].textContent, query);
    assert.equal(f.ids['logs-filter-error'].hidden, true);
    assert.equal(f.ids['logs-filter-apply'].disabled, false);

    await f.ids['logs-filter-form'].dispatch('submit');
    assert.equal(f.ids['logs-filter-dialog'].open, false);
    assert.equal(f.ids['logs-search'].value, query);
    assert.equal(f.rows.children.length, 2);
    assert.match(f.rows.children[0].textContent, /200 ok/);
    assert.match(f.rows.children[1].textContent, /304 ok/);
    assert.match(
        f.ids['logs-meta'].textContent,
        /Filter: Search: \("200" OR "304"\) AND NOT "health"/
    );

    // Reopening a simple builder-generated query prefills the fields.
    await f.ids['logs-filter-builder'].dispatch('click');
    assert.equal(f.ids['logs-filter-include'].value, '200, 304');
    assert.equal(f.ids['logs-filter-exclude'].value, 'health');
    assert.equal(f.ids['logs-filter-match'].value, 'any');
    assert.equal(f.ids['logs-filter-note'].hidden, true);
    // Changing the mode updates the preview; Cancel does not apply it.
    f.ids['logs-filter-match'].value = 'all';
    await f.ids['logs-filter-match'].dispatch('change');
    assert.equal(
        f.ids['logs-filter-preview'].textContent,
        '"200" AND "304" AND NOT "health"'
    );
    await f.ids['logs-filter-cancel'].dispatch('click');
    assert.equal(f.ids['logs-filter-dialog'].open, false);
    assert.equal(f.ids['logs-search'].value, query);
    assert.equal(f.rows.children.length, 2);

    // Clear fields + Apply clears the search.
    await f.ids['logs-filter-builder'].dispatch('click');
    await f.ids['logs-filter-clear'].dispatch('click');
    assert.equal(f.ids['logs-filter-include'].value, '');
    assert.equal(f.ids['logs-filter-exclude'].value, '');
    assert.equal(f.ids['logs-filter-match'].value, 'all');
    assert.equal(
        f.ids['logs-filter-preview'].textContent,
        'No filter (clears the Filter field)'
    );
    await f.ids['logs-filter-form'].dispatch('submit');
    assert.equal(f.ids['logs-search'].value, '');
    assert.equal(f.rows.children.length, 4);
    assert.equal(f.ids['logs-reset-filters'].hidden, true);
});

test('filter builder covers every include/exclude/mode combination', async () => {
    const f = fixture();
    const body = makeBody('aaaaaaaaaaaaaaaa', 4);
    body.entries[0].message = '200 ok';
    body.entries[1].message = '304 ok';
    body.entries[2].message = '200 health';
    body.entries[3].message = '500 error';
    f.responses.push({ body });
    await connect(f);

    const cases = [
        {
            mode: 'all',
            include: '200, ok',
            exclude: '',
            query: '"200" AND "ok"',
            matches: ['200 ok'],
        },
        {
            mode: 'any',
            include: '200, 500',
            exclude: '',
            query: '"200" OR "500"',
            matches: ['200 ok', '200 health', '500 error'],
        },
        {
            mode: 'all',
            include: '200, ok',
            exclude: 'health',
            query: '"200" AND "ok" AND NOT "health"',
            matches: ['200 ok'],
        },
        {
            mode: 'any',
            include: '200, 304',
            exclude: 'health',
            query: '("200" OR "304") AND NOT "health"',
            matches: ['200 ok', '304 ok'],
        },
        {
            mode: 'all',
            include: '200',
            exclude: 'health, error',
            query: '"200" AND NOT "health" AND NOT "error"',
            matches: ['200 ok'],
        },
        {
            mode: 'any',
            include: '200, 304, 500',
            exclude: 'health, error',
            query: '("200" OR "304" OR "500") AND NOT "health" AND NOT "error"',
            matches: ['200 ok', '304 ok'],
        },
        {
            mode: 'all',
            include: '',
            exclude: 'health',
            query: 'NOT "health"',
            matches: ['200 ok', '304 ok', '500 error'],
        },
        {
            mode: 'any',
            include: '',
            exclude: 'health, error',
            query: 'NOT "health" AND NOT "error"',
            matches: ['200 ok', '304 ok'],
        },
        {
            mode: 'any',
            include: '200',
            exclude: '',
            query: '"200"',
            matches: ['200 ok', '200 health'],
        },
        {
            mode: 'all',
            include: '200, 200',
            exclude: '',
            query: '"200" AND "200"',
            matches: ['200 ok', '200 health'],
        },
        {
            mode: 'any',
            include: ' , ',
            exclude: '   ',
            query: 'No filter (clears the Filter field)',
            matches: ['200 ok', '304 ok', '200 health', '500 error'],
        },
    ];

    for (const item of cases) {
        await f.ids['logs-filter-builder'].dispatch('click');
        f.ids['logs-filter-match'].value = item.mode;
        await f.ids['logs-filter-match'].dispatch('change');
        f.ids['logs-filter-include'].value = item.include;
        f.ids['logs-filter-exclude'].value = item.exclude;
        await f.ids['logs-filter-include'].dispatch('input');
        assert.equal(
            f.ids['logs-filter-preview'].textContent,
            item.query,
            `${item.mode}:${item.include}|${item.exclude}`
        );
        assert.equal(f.ids['logs-filter-error'].hidden, true);
        await f.ids['logs-filter-form'].dispatch('submit');
        assert.equal(f.ids['logs-filter-dialog'].open, false);
        if (item.query.startsWith('No filter')) {
            assert.equal(f.ids['logs-search'].value, '');
            assert.match(f.ids['logs-meta'].textContent, /4 shown of 4 loaded/);
        } else {
            assert.equal(f.ids['logs-search'].value, item.query);
            assert.ok(
                f.ids['logs-meta'].textContent.includes(`Filter: Search: ${item.query}`),
                f.ids['logs-meta'].textContent
            );
        }
        const texts = f.rows.children.map(row => row.textContent);
        assert.equal(texts.length, item.matches.length, item.query);
        item.matches.forEach((expected, index) => {
            assert.match(texts[index], new RegExp(expected), item.query);
        });
    }
    assert.equal(f.ids['logs-reset-filters'].hidden, true);
});

test('filter builder prefills a top-level OR as Any mode', async () => {
    const f = fixture();
    const body = makeBody('aaaaaaaaaaaaaaaa', 3);
    body.entries[0].message = 'alpha';
    body.entries[1].message = 'beta';
    body.entries[2].message = 'gamma';
    f.responses.push({ body });
    await connect(f);

    f.ids['logs-search'].value = 'alpha OR beta';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    assert.equal(f.rows.children.length, 2);

    await f.ids['logs-filter-builder'].dispatch('click');
    assert.equal(f.ids['logs-filter-match'].value, 'any');
    assert.equal(f.ids['logs-filter-include'].value, 'alpha, beta');
    assert.equal(f.ids['logs-filter-exclude'].value, '');
    assert.equal(f.ids['logs-filter-preview'].textContent, '"alpha" OR "beta"');
    await f.ids['logs-filter-cancel'].dispatch('click');
});

test('filter builder restores Any mode for single-include and exclude-only filters', async () => {
    const f = fixture();
    const body = makeBody('aaaaaaaaaaaaaaaa', 4);
    body.entries[0].message = '200 ok';
    body.entries[1].message = '304 ok';
    body.entries[2].message = '200 health';
    body.entries[3].message = '500 error';
    f.responses.push({ body });
    await connect(f);

    await f.ids['logs-filter-builder'].dispatch('click');
    f.ids['logs-filter-match'].value = 'any';
    await f.ids['logs-filter-match'].dispatch('change');
    f.ids['logs-filter-include'].value = '200';
    await f.ids['logs-filter-include'].dispatch('input');
    assert.equal(f.ids['logs-filter-preview'].textContent, '"200"');
    await f.ids['logs-filter-form'].dispatch('submit');
    assert.equal(f.ids['logs-search'].value, '"200"');
    assert.equal(f.rows.children.length, 2);

    // A no-op whitespace edit of the Filter field keeps the remembered mode.
    f.ids['logs-search'].value = '"200" ';
    await f.ids['logs-search'].dispatch('input');

    // Reopening keeps Any mode so adding a second include builds an OR query.
    await f.ids['logs-filter-builder'].dispatch('click');
    assert.equal(f.ids['logs-filter-match'].value, 'any');
    assert.equal(f.ids['logs-filter-include'].value, '200');
    f.ids['logs-filter-include'].value = '200, 304';
    await f.ids['logs-filter-include'].dispatch('input');
    assert.equal(f.ids['logs-filter-preview'].textContent, '"200" OR "304"');
    await f.ids['logs-filter-form'].dispatch('submit');
    assert.equal(f.ids['logs-search'].value, '"200" OR "304"');
    assert.equal(f.rows.children.length, 3);

    // Exclude-only filters built in Any mode also reopen with Any selected.
    await f.ids['logs-reset-filters'].dispatch('click');
    await f.ids['logs-filter-builder'].dispatch('click');
    f.ids['logs-filter-match'].value = 'any';
    await f.ids['logs-filter-match'].dispatch('change');
    f.ids['logs-filter-include'].value = '';
    await f.ids['logs-filter-include'].dispatch('input');
    f.ids['logs-filter-exclude'].value = 'health';
    await f.ids['logs-filter-exclude'].dispatch('input');
    assert.equal(f.ids['logs-filter-preview'].textContent, 'NOT "health"');
    await f.ids['logs-filter-form'].dispatch('submit');
    assert.equal(f.rows.children.length, 3);

    await f.ids['logs-filter-builder'].dispatch('click');
    assert.equal(f.ids['logs-filter-match'].value, 'any');
    assert.equal(f.ids['logs-filter-include'].value, '');
    assert.equal(f.ids['logs-filter-exclude'].value, 'health');
    await f.ids['logs-filter-cancel'].dispatch('click');
});

test('remembered Any mode survives canonical-equivalent Filter edits', async () => {
    const f = fixture();
    const body = makeBody('aaaaaaaaaaaaaaaa', 4);
    body.entries[0].message = '200 ok';
    body.entries[1].message = '304 ok';
    body.entries[2].message = '200 health';
    body.entries[3].message = '500 error';
    f.responses.push({ body });
    await connect(f);

    await f.ids['logs-filter-builder'].dispatch('click');
    f.ids['logs-filter-match'].value = 'any';
    await f.ids['logs-filter-match'].dispatch('change');
    f.ids['logs-filter-include'].value = '200';
    await f.ids['logs-filter-include'].dispatch('input');
    f.ids['logs-filter-exclude'].value = 'health';
    await f.ids['logs-filter-exclude'].dispatch('input');
    await f.ids['logs-filter-form'].dispatch('submit');
    assert.equal(f.ids['logs-search'].value, '"200" AND NOT "health"');
    assert.equal(f.rows.children.length, 1);

    for (const edited of [
        '"200"  AND NOT "health"',
        '("200") AND NOT "health"',
        "'200' AND NOT \"health\"",
        'NOT "health" AND "200"',
        'NOT "health" "200"',
        '"200" AND NOT "HEALTH"',
    ]) {
        f.ids['logs-search'].value = edited;
        await f.ids['logs-search'].dispatch('input');
        await f.runTimer(120);
        assert.equal(f.rows.children.length, 1, edited);
        await f.ids['logs-filter-builder'].dispatch('click');
        assert.equal(f.ids['logs-filter-match'].value, 'any', edited);
        assert.equal(f.ids['logs-filter-include'].value.toLowerCase(), '200', edited);
        assert.equal(f.ids['logs-filter-exclude'].value.toLowerCase(), 'health', edited);
        await f.ids['logs-filter-cancel'].dispatch('click');
    }

    // Single-term Any mode also survives a case-only Filter edit.
    await f.ids['logs-reset-filters'].dispatch('click');
    await f.ids['logs-filter-builder'].dispatch('click');
    f.ids['logs-filter-match'].value = 'any';
    await f.ids['logs-filter-match'].dispatch('change');
    f.ids['logs-filter-include'].value = 'health';
    await f.ids['logs-filter-include'].dispatch('input');
    await f.ids['logs-filter-form'].dispatch('submit');
    assert.equal(f.ids['logs-search'].value, '"health"');
    f.ids['logs-search'].value = '"HEALTH"';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    await f.ids['logs-filter-builder'].dispatch('click');
    assert.equal(f.ids['logs-filter-match'].value, 'any');
    assert.equal(f.ids['logs-filter-include'].value, 'HEALTH');
    await f.ids['logs-filter-cancel'].dispatch('click');
});

test('changing only Match in a locked advanced filter cannot apply an empty filter', async () => {
    const f = fixture();
    const body = makeBody('aaaaaaaaaaaaaaaa', 3);
    body.entries[0].message = 'alpha';
    body.entries[1].message = 'beta';
    body.entries[2].message = 'gamma';
    f.responses.push({ body });
    await connect(f);
    f.ids['logs-search'].value = 'alpha OR (beta AND NOT gamma)';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    assert.equal(f.rows.children.length, 2);

    await f.ids['logs-filter-builder'].dispatch('click');
    assert.equal(f.ids['logs-filter-apply'].disabled, true);
    assert.equal(f.ids['logs-filter-note'].hidden, false);
    assert.match(f.ids['logs-filter-note'].textContent, /advanced syntax/);

    f.ids['logs-filter-match'].value = 'any';
    await f.ids['logs-filter-match'].dispatch('change');
    assert.equal(f.ids['logs-filter-apply'].disabled, true);
    assert.equal(f.ids['logs-filter-note'].hidden, false);
    assert.match(f.ids['logs-filter-note'].textContent, /advanced syntax/);
    await f.ids['logs-filter-form'].dispatch('submit');
    assert.equal(f.ids['logs-filter-dialog'].open, true);
    assert.equal(f.ids['logs-search'].value, 'alpha OR (beta AND NOT gamma)');
    assert.equal(f.rows.children.length, 2);

    // Editing an include/exclude field still explicitly unlocks the builder.
    f.ids['logs-filter-include'].value = 'alpha';
    await f.ids['logs-filter-include'].dispatch('input');
    assert.equal(f.ids['logs-filter-note'].hidden, true);
    assert.equal(f.ids['logs-filter-apply'].disabled, false);
    assert.equal(f.ids['logs-filter-preview'].textContent, '"alpha"');
    assert.equal(f.ids['logs-filter-match'].value, 'any');
    await f.ids['logs-filter-cancel'].dispatch('click');
});

test('filter builder requires a native modal dialog', async () => {
    const f = fixture();
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1) });
    await connect(f);
    const dialog = f.ids['logs-filter-dialog'];
    dialog.showModal = undefined;
    await f.ids['logs-filter-builder'].dispatch('click');
    assert.equal(dialog.open, false);
    assert.equal(f.ids['logs-filter-include'].value, '');
    assert.equal(f.ids['logs-search'].focused, true);
});

test('successful login closes an open token info dialog', async () => {
    const f = fixture();
    await f.ids['logs-token-info'].dispatch('click');
    assert.equal(f.ids['logs-token-info-dialog'].open, true);
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1) });
    await connect(f);
    assert.equal(f.ids['logs-token-info-dialog'].open, false);
    assert.equal(f.ids['logs-gate'].hidden, true);
    assert.equal(f.ids['logs-view'].hidden, false);
});

test('filter builder keeps quotes and complexity in sync with the Filter field', async () => {
    const f = fixture();
    const body = makeBody('aaaaaaaaaaaaaaaa', 2);
    body.entries[0].message = 'he said "hi"';
    body.entries[1].message = "don't panic";
    f.responses.push({ body });
    await connect(f);

    await f.ids['logs-filter-builder'].dispatch('click');

    // An unquoted term containing both quote characters stays one literal
    // term and round-trips through the Filter field.
    f.ids['logs-filter-include'].value = "foo'bar\"baz";
    await f.ids['logs-filter-include'].dispatch('input');
    assert.equal(f.ids['logs-filter-error'].hidden, true);
    assert.equal(f.ids['logs-filter-include'].attrs['aria-invalid'], undefined);
    assert.equal(f.ids['logs-filter-apply'].disabled, false);
    assert.equal(f.ids['logs-filter-preview'].textContent, "foo'bar\"baz");

    f.ids['logs-filter-include'].value = "'he said \"hi\"', don't";
    await f.ids['logs-filter-include'].dispatch('input');
    assert.equal(f.ids['logs-filter-error'].hidden, true);
    assert.equal(f.ids['logs-filter-include'].attrs['aria-invalid'], undefined);
    assert.equal(
        f.ids['logs-filter-preview'].textContent,
        "'he said \"hi\"' AND \"don't\""
    );

    f.ids['logs-filter-include'].value = "'he said \"hi\"'";
    await f.ids['logs-filter-include'].dispatch('input');
    await f.ids['logs-filter-form'].dispatch('submit');
    assert.equal(f.ids['logs-filter-dialog'].open, false);
    assert.equal(f.ids['logs-search'].value, "'he said \"hi\"'");
    assert.equal(f.rows.children.length, 1);
    assert.match(f.rows.children[0].textContent, /he said "hi"/);

    // Reopening prefills the quoted phrase without changing its meaning.
    await f.ids['logs-filter-builder'].dispatch('click');
    assert.equal(f.ids['logs-filter-include'].value, "'he said \"hi\"'");
    await f.ids['logs-filter-cancel'].dispatch('click');

    // Apostrophes inside words stay literal; prefill quotes them safely.
    await f.ids['logs-filter-builder'].dispatch('click');
    f.ids['logs-filter-include'].value = "don't";
    await f.ids['logs-filter-include'].dispatch('input');
    assert.equal(f.ids['logs-filter-preview'].textContent, '"don\'t"');
    await f.ids['logs-filter-form'].dispatch('submit');
    assert.equal(f.rows.children.length, 1);
    assert.match(f.rows.children[0].textContent, /don't panic/);
    await f.ids['logs-filter-builder'].dispatch('click');
    assert.equal(f.ids['logs-filter-include'].value, '"don\'t"');
    await f.ids['logs-filter-cancel'].dispatch('click');

    // 100 terms in Any mode stay within the 100-term/300-token limits; 101
    // terms exceed the 100-term builder limit. Include + Exclude may total at
    // most 100.
    const hundred = Array.from({ length: 100 }, (_, i) => `t${i}`).join(' ');
    await f.ids['logs-filter-builder'].dispatch('click');
    f.ids['logs-filter-match'].value = 'any';
    f.ids['logs-filter-exclude'].value = '';
    f.ids['logs-filter-include'].value = hundred;
    await f.ids['logs-filter-include'].dispatch('input');
    assert.equal(f.ids['logs-filter-error'].hidden, true);
    assert.equal(f.ids['logs-filter-apply'].disabled, false);

    f.ids['logs-filter-include'].value = `${hundred} t100`;
    await f.ids['logs-filter-include'].dispatch('input');
    assert.equal(f.ids['logs-filter-error'].textContent, 'The filter is too complex.');
    assert.equal(f.ids['logs-filter-include'].attrs['aria-invalid'], 'true');
    assert.equal(f.ids['logs-filter-apply'].disabled, true);

    f.ids['logs-filter-match'].value = 'all';
    f.ids['logs-filter-include'].value = hundred;
    f.ids['logs-filter-exclude'].value = 'health';
    await f.ids['logs-filter-exclude'].dispatch('input');
    assert.equal(f.ids['logs-filter-error'].textContent, 'The filter is too complex.');
    assert.equal(f.ids['logs-filter-include'].attrs['aria-invalid'], 'true');
    assert.equal(f.ids['logs-filter-exclude'].attrs['aria-invalid'], 'true');
    assert.equal(f.ids['logs-filter-apply'].disabled, true);

    // Any mode with 99 includes + 1 exclude uses 202 parser tokens and must
    // still be accepted under the 300-token parser budget.
    const ninetyNine = Array.from({ length: 99 }, (_, i) => `t${i}`).join(' ');
    f.ids['logs-filter-match'].value = 'any';
    f.ids['logs-filter-include'].value = ninetyNine;
    f.ids['logs-filter-exclude'].value = 'x';
    await f.ids['logs-filter-exclude'].dispatch('input');
    assert.equal(f.ids['logs-filter-error'].hidden, true);
    assert.equal(f.ids['logs-filter-apply'].disabled, false);
    assert.match(f.ids['logs-filter-preview'].textContent, /^\("t0" OR "t1" OR /);
    assert.match(f.ids['logs-filter-preview'].textContent, / AND NOT "x"$/);
});

test('opening the filter builder flushes a pending search edit first', async () => {
    const f = fixture();
    const body = makeBody('aaaaaaaaaaaaaaaa', 3);
    body.entries[0].message = 'alpha one';
    body.entries[1].message = 'beta two';
    body.entries[2].message = 'alpha beta';
    f.responses.push({ body });
    await connect(f);

    f.ids['logs-search'].value = 'alpha';
    await f.ids['logs-search'].dispatch('input');
    assert.ok([...f.timers.values()].some(timer => timer.delay === 120));
    await f.ids['logs-filter-builder'].dispatch('click');
    assert.ok(![...f.timers.values()].some(timer => timer.delay === 120));
    assert.equal(f.ids['logs-filter-dialog'].open, true);
    assert.equal(f.ids['logs-filter-include'].value, 'alpha');
    assert.equal(f.ids['logs-filter-match'].value, 'all');
    assert.equal(f.ids['logs-filter-note'].hidden, true);
    assert.equal(f.ids['logs-filter-preview'].textContent, '"alpha"');
    assert.equal(f.rows.children.length, 2);

    await f.ids['logs-filter-form'].dispatch('submit');
    assert.equal(f.ids['logs-filter-dialog'].open, false);
    assert.equal(f.ids['logs-search'].value, '"alpha"');
    assert.equal(f.ids['logs-search'].focused, true);
    assert.equal(f.rows.children.length, 2);
    assert.match(f.ids['logs-meta'].textContent, /Filter: Search: "alpha"/);
});

test('filter builder validates quotes and notes complex queries without changing them', async () => {
    const f = fixture();
    const body = makeBody('aaaaaaaaaaaaaaaa', 3);
    body.entries[0].message = 'alpha';
    body.entries[1].message = 'beta';
    body.entries[2].message = 'gamma';
    f.responses.push({ body });
    await connect(f);

    f.ids['logs-search'].value = 'alpha OR (beta AND NOT gamma)';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);

    await f.ids['logs-filter-builder'].dispatch('click');
    assert.equal(f.ids['logs-filter-dialog'].open, true);
    assert.equal(f.ids['logs-filter-note'].hidden, false);
    assert.match(f.ids['logs-filter-note'].textContent, /advanced syntax/);
    assert.match(f.ids['logs-filter-note'].textContent, /Filter field directly\./);
    assert.equal(f.ids['logs-filter-include'].value, '');
    assert.equal(f.ids['logs-filter-exclude'].value, '');
    assert.equal(
        f.ids['logs-filter-preview'].textContent,
        '"alpha" OR ("beta" AND NOT "gamma")'
    );
    assert.equal(f.ids['logs-filter-apply'].disabled, true);
    // Enter in the untouched advanced state must not clear the active filter.
    await f.ids['logs-filter-form'].dispatch('submit');
    assert.equal(f.ids['logs-filter-dialog'].open, true);
    assert.equal(f.ids['logs-search'].value, 'alpha OR (beta AND NOT gamma)');
    assert.equal(f.rows.children.length, 2);
    await f.ids['logs-filter-cancel'].dispatch('click');
    assert.equal(f.ids['logs-filter-dialog'].open, false);
    assert.equal(f.ids['logs-search'].value, 'alpha OR (beta AND NOT gamma)');
    assert.equal(f.rows.children.length, 2);

    await f.ids['logs-filter-builder'].dispatch('click');
    f.ids['logs-filter-include'].value = '"gateway offline", timeout';
    await f.ids['logs-filter-include'].dispatch('input');
    assert.equal(f.ids['logs-filter-note'].hidden, true);
    assert.equal(f.ids['logs-filter-apply'].disabled, false);
    assert.equal(
        f.ids['logs-filter-preview'].textContent,
        '"gateway offline" AND "timeout"'
    );
    f.ids['logs-filter-exclude'].value = '"broken';
    await f.ids['logs-filter-exclude'].dispatch('input');
    assert.equal(f.ids['logs-filter-error'].hidden, false);
    assert.equal(f.ids['logs-filter-error'].textContent, 'Unmatched quote.');
    assert.equal(f.ids['logs-filter-preview'].textContent, '—');
    assert.equal(f.ids['logs-filter-apply'].disabled, true);
    assert.equal(f.ids['logs-filter-exclude'].attrs['aria-invalid'], 'true');
    assert.equal(f.ids['logs-filter-include'].attrs['aria-invalid'], undefined);

    f.ids['logs-filter-exclude'].value = 'health';
    await f.ids['logs-filter-exclude'].dispatch('input');
    assert.equal(f.ids['logs-filter-error'].hidden, true);
    assert.equal(f.ids['logs-filter-apply'].disabled, false);
    assert.equal(
        f.ids['logs-filter-preview'].textContent,
        '"gateway offline" AND "timeout" AND NOT "health"'
    );
    await f.ids['logs-filter-form'].dispatch('submit');
    assert.equal(f.ids['logs-filter-dialog'].open, false);
    assert.equal(
        f.ids['logs-search'].value,
        '"gateway offline" AND "timeout" AND NOT "health"'
    );
    assert.equal(f.rows.children.length, 1);
    assert.match(f.rows.children[0].textContent, /No log entries match/);
});

test('filter builder clears an advanced filter only after an explicit Clear fields', async () => {
    const f = fixture();
    const body = makeBody('aaaaaaaaaaaaaaaa', 3);
    body.entries[0].message = 'alpha';
    body.entries[1].message = 'beta';
    body.entries[2].message = 'gamma';
    f.responses.push({ body });
    await connect(f);

    f.ids['logs-search'].value = 'alpha OR (beta AND NOT gamma)';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    assert.equal(f.rows.children.length, 2);

    await f.ids['logs-filter-builder'].dispatch('click');
    assert.equal(f.ids['logs-filter-apply'].disabled, true);
    assert.equal(
        f.ids['logs-filter-preview'].textContent,
        '"alpha" OR ("beta" AND NOT "gamma")'
    );
    await f.ids['logs-filter-form'].dispatch('submit');
    assert.equal(f.ids['logs-filter-dialog'].open, true);
    assert.equal(f.ids['logs-search'].value, 'alpha OR (beta AND NOT gamma)');
    assert.equal(f.rows.children.length, 2);

    await f.ids['logs-filter-clear'].dispatch('click');
    assert.equal(f.ids['logs-filter-apply'].disabled, false);
    assert.equal(
        f.ids['logs-filter-preview'].textContent,
        'No filter (clears the Filter field)'
    );
    await f.ids['logs-filter-form'].dispatch('submit');
    assert.equal(f.ids['logs-filter-dialog'].open, false);
    assert.equal(f.ids['logs-search'].value, '');
    assert.equal(f.rows.children.length, 3);
    assert.equal(f.ids['logs-reset-filters'].hidden, true);
});

test('filter builder locks a valid filter above its term limit without an error', async () => {
    const f = fixture();
    const body = makeBody('aaaaaaaaaaaaaaaa', 2);
    body.entries[0].message = 'alpha';
    body.entries[1].message = 'alpha beta';
    f.responses.push({ body });
    await connect(f);

    const many = Array(120).fill('alpha').join(' OR '); // 239 tokens
    f.ids['logs-search'].value = many;
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    assert.equal(f.ids['logs-search'].attrs['aria-invalid'], undefined);
    assert.equal(f.rows.children.length, 2);

    await f.ids['logs-filter-builder'].dispatch('click');
    assert.equal(f.ids['logs-filter-dialog'].open, true);
    assert.equal(f.ids['logs-filter-error'].hidden, true);
    assert.equal(f.ids['logs-filter-note'].hidden, false);
    assert.match(f.ids['logs-filter-note'].textContent, /too many terms to edit here/);
    assert.equal(f.ids['logs-filter-apply'].disabled, true);
    assert.equal(f.ids['logs-filter-include'].value, '');
    assert.equal(f.ids['logs-filter-exclude'].value, '');
    assert.match(f.ids['logs-filter-preview'].textContent, /^"alpha" OR "alpha"/);
    await f.ids['logs-filter-form'].dispatch('submit');
    assert.equal(f.ids['logs-filter-dialog'].open, true);
    assert.equal(f.ids['logs-search'].value, many);
    assert.equal(f.rows.children.length, 2);

    f.ids['logs-filter-include'].value = 'alpha';
    await f.ids['logs-filter-include'].dispatch('input');
    assert.equal(f.ids['logs-filter-note'].hidden, true);
    assert.equal(f.ids['logs-filter-preview'].textContent, '"alpha"');
    assert.equal(f.ids['logs-filter-apply'].disabled, false);
    await f.ids['logs-filter-form'].dispatch('submit');
    assert.equal(f.ids['logs-filter-dialog'].open, false);
    assert.equal(f.ids['logs-search'].value, '"alpha"');
    assert.equal(f.rows.children.length, 2);
});

test('filter builder shows the error note for an invalid filter without a previous expression', async () => {
    const f = fixture();
    const body = makeBody('aaaaaaaaaaaaaaaa', 2);
    body.entries[0].message = 'alpha';
    body.entries[1].message = 'beta';
    f.responses.push({ body });
    await connect(f);

    f.ids['logs-search'].value = '"alpha';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    assert.equal(f.ids['logs-search'].attrs['aria-invalid'], 'true');

    await f.ids['logs-filter-builder'].dispatch('click');
    assert.equal(f.ids['logs-filter-dialog'].open, true);
    assert.equal(f.ids['logs-filter-note'].hidden, false);
    assert.match(
        f.ids['logs-filter-note'].textContent,
        /has an error and is not applied/
    );
    assert.match(f.ids['logs-filter-note'].textContent, /Filter field directly\./);
    assert.doesNotMatch(f.ids['logs-filter-note'].textContent, /advanced syntax/);
    assert.equal(f.ids['logs-filter-include'].value, '');
    assert.equal(f.ids['logs-filter-exclude'].value, '');
    await f.ids['logs-filter-cancel'].dispatch('click');
    assert.equal(f.rows.children.length, 2);

    // With a previous simple filter, the fields prefill from that last valid
    // filter while the note still reports the invalid current input.
    f.ids['logs-search'].value = 'alpha';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    f.ids['logs-search'].value = 'alpha OR';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    await f.ids['logs-filter-builder'].dispatch('click');
    assert.equal(f.ids['logs-filter-include'].value, 'alpha');
    assert.equal(f.ids['logs-filter-exclude'].value, '');
    assert.equal(f.ids['logs-filter-preview'].textContent, '"alpha"');
    assert.match(
        f.ids['logs-filter-note'].textContent,
        /has an error and is not applied/
    );
    f.ids['logs-filter-include'].value = 'beta';
    await f.ids['logs-filter-include'].dispatch('input');
    assert.equal(f.ids['logs-filter-note'].hidden, true);
    assert.equal(f.ids['logs-filter-note'].textContent, '');
    assert.equal(f.ids['logs-filter-preview'].textContent, '"beta"');
    assert.equal(f.ids['logs-filter-apply'].disabled, false);
    await f.ids['logs-filter-cancel'].dispatch('click');
});

test('dropped-entry polls show the buffer warning', async () => {
    const f = fixture();
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'old' }) });
    await connect(f);
    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 2, {
            seqStart: 1,
            prefix: 'snapshot',
            reset: true,
            dropped: 3,
        }),
    });
    await f.runTimer(2000);
    assert.equal(f.rows.children.length, 2);
    assert.match(f.rows.children[0].textContent, /snapshot-1/);
    assert.match(f.rows.children[1].textContent, /snapshot-2/);
    assert.match(
        f.ids['logs-meta'].textContent,
        /3 older log entries were dropped from the buffer\./
    );
});

test('hidden documents stop polling and visible documents resume it', async () => {
    const f = fixture();
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'old' }) });
    await connect(f);
    assert.ok([...f.timers.values()].some(timer => timer.delay === 2000));

    f.sandbox.document.hidden = true;
    for (const fn of f.sandbox.document.listeners.visibilitychange || []) fn();
    assert.ok(![...f.timers.values()].some(timer => timer.delay === 2000));

    f.sandbox.document.hidden = false;
    for (const fn of f.sandbox.document.listeners.visibilitychange || []) fn();
    assert.ok([...f.timers.values()].some(timer => timer.delay === 0));

    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 1, {
            start: 2,
            seqStart: 2,
            prefix: 'visible',
        }),
    });
    await f.runTimer(0);
    assert.equal(f.rows.children.length, 2);
    assert.match(f.rows.children[1].textContent, /visible-2/);
});

test('a reset poll clears stale local clear status and restores rows', async () => {
    const f = fixture();
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 2, { prefix: 'old' }) });
    await connect(f);

    f.responses.push({ body: makeSyncBody('aaaaaaaaaaaaaaaa', 2) });
    await f.ids['logs-clear'].dispatch('click');
    assert.match(f.ids['logs-meta'].textContent, /View cleared locally/);
    assert.ok([...f.timers.values()].some(timer => timer.delay === 5000));

    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 3, { seqStart: 1, prefix: 'restored', reset: true }),
    });
    await f.runTimer(2000);
    assert.equal(f.rows.children.length, 3);
    assert.equal(f.rows.querySelectorAll('.log-row').length, 3);
    assert.match(f.rows.children[0].textContent, /restored-1/);
    const meta = f.ids['logs-meta'].textContent;
    assert.doesNotMatch(meta, /View cleared locally/);
    assert.match(meta, /Log buffer reset/);
    assert.ok(![...f.timers.values()].some(timer => timer.delay === 5000));
});

test('dialog padding clicks stay open, selection drags do not dismiss, backdrop clicks close', async () => {
    const f = fixture();
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1) });
    await connect(f);

    const dialog = f.ids['logs-filter-dialog'];
    dialog.getBoundingClientRect = () => ({
        left: 100, top: 100, right: 460, bottom: 600, width: 360, height: 500,
    });
    await f.ids['logs-filter-builder'].dispatch('click');
    f.ids['logs-filter-include'].value = 'unsaved term';
    await f.ids['logs-filter-include'].dispatch('input');

    // Padding click: pointerdown and click both target the dialog inside its rect.
    await dialog.dispatch('pointerdown', { target: dialog, clientX: 110, clientY: 110 });
    await dialog.dispatch('click', { target: dialog, clientX: 110, clientY: 110 });
    assert.equal(dialog.open, true);
    assert.equal(f.ids['logs-filter-include'].value, 'unsaved term');

    // Drag-selection started inside the form and released outside the dialog.
    await dialog.dispatch('pointerdown', {
        target: f.ids['logs-filter-include'], clientX: 150, clientY: 150,
    });
    await dialog.dispatch('mousedown', {
        target: f.ids['logs-filter-include'], clientX: 150, clientY: 150,
    });
    await dialog.dispatch('click', { target: dialog, clientX: 20, clientY: 20 });
    assert.equal(dialog.open, true);
    assert.equal(f.ids['logs-filter-include'].value, 'unsaved term');

    // Backdrop click: pointerdown and click both start and end outside.
    await dialog.dispatch('pointerdown', { target: dialog, clientX: 20, clientY: 20 });
    await dialog.dispatch('click', { target: dialog, clientX: 20, clientY: 20 });
    assert.equal(dialog.open, false);

    const info = f.ids['logs-token-info-dialog'];
    info.getBoundingClientRect = () => ({
        left: 100, top: 100, right: 500, bottom: 400, width: 400, height: 300,
    });
    await f.ids['logs-token-info'].dispatch('click');
    assert.equal(info.open, true);
    await info.dispatch('pointerdown', { target: info, clientX: 110, clientY: 110 });
    await info.dispatch('click', { target: info, clientX: 110, clientY: 110 });
    assert.equal(info.open, true);
    await info.dispatch('pointerdown', { target: info, clientX: 20, clientY: 20 });
    await info.dispatch('click', { target: info, clientX: 20, clientY: 20 });
    assert.equal(info.open, false);
});

test('local clear-view semantics are visible in the UI', async () => {
    const f = fixture();
    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 1, { time: '2020-01-02T03:04:05.000Z' }),
    });
    await connect(f);

    f.responses.push({ body: makeSyncBody('aaaaaaaaaaaaaaaa', 1) });
    await f.ids['logs-clear'].dispatch('click');
    assert.equal(f.rows.children.length, 1);
    assert.match(f.rows.children[0].textContent, /View cleared locally/);
    assert.match(f.rows.children[0].textContent, /server buffer is unchanged/);
    assert.match(f.ids['logs-meta'].textContent, /server buffer is unchanged/);
    assert.equal(f.ids['logs-copy'].disabled, true);
    assert.equal(f.ids['logs-download'].disabled, true);

    // Clearing an already cleared local view keeps the local-clear state.
    f.responses.push({ body: makeSyncBody('aaaaaaaaaaaaaaaa', 1) });
    await f.ids['logs-clear'].dispatch('click');
    assert.equal(f.rows.children.length, 1);
    assert.match(f.rows.children[0].textContent, /View cleared locally/);
    assert.match(f.ids['logs-meta'].textContent, /already empty/);
    assert.match(f.ids['logs-meta'].textContent, /server buffer is unchanged/);

    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 1, { start: 2, seqStart: 2, prefix: 'fresh' }),
    });
    await f.runTimer(2000);
    assert.equal(f.rows.children.length, 1);
    assert.match(f.rows.children[0].textContent, /fresh-2/);
    assert.doesNotMatch(f.ids['logs-meta'].textContent, /View cleared locally/);
    assert.equal(f.ids['logs-copy'].disabled, false);
});

test('unchecking Remember during a lock-waited successful login keeps the session token', async () => {
    class FakeLocks {
        constructor() {
            this.names = [];
            this.queue = Promise.resolve();
            this.gate = null;
        }
        request(name, callback) {
            this.names.push(name);
            const run = this.queue.then(async () => {
                if (this.gate) await this.gate;
                return callback();
            });
            this.queue = run.then(() => undefined, () => undefined);
            return run;
        }
    }
    const locks = new FakeLocks();
    const local = new FakeStorage();
    const f = fixture({ localStorage: local });
    f.sandbox.navigator.locks = locks;
    let releaseGate;
    locks.gate = new Promise(resolve => { releaseGate = resolve; });
    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'late' }),
    });
    f.tokenInput.value = 'secret';
    f.ids['logs-remember'].checked = true;
    const submit = f.form.dispatch('submit');
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.deepEqual(locks.names, ['pypowerwall-logs-auth']);

    f.ids['logs-remember'].checked = false;
    await f.ids['logs-remember'].dispatch('change');
    releaseGate();
    locks.gate = null;
    await submit;
    assert.equal(f.ids['logs-view'].hidden, false);
    assert.equal(f.ids['logs-gate'].hidden, true);
    assert.equal(local.getItem('pw_logs_token'), null);
    assert.equal(local.getItem('pw_logs_token_saved'), null);
    assert.equal(f.sessionStorage.getItem('pw_logs_token'), 'secret');
    assert.equal(f.ids['logs-remember'].checked, false);
});

test('stale removal and pre-login logout events during a lock-waited login do not cancel it', async () => {
    class FakeLocks {
        constructor() {
            this.queue = Promise.resolve();
            this.gate = null;
        }
        request(name, callback) {
            const run = this.queue.then(async () => {
                if (this.gate) await this.gate;
                return callback();
            });
            this.queue = run.then(() => undefined, () => undefined);
            return run;
        }
    }
    const oldLogout = `1000:${'a'.repeat(6)}`;
    const locks = new FakeLocks();
    const local = new FakeStorage();
    local.setItem('pw_logs_logout', oldLogout);
    const f = fixture({ localStorage: local });
    f.sandbox.navigator.locks = locks;
    let releaseGate;
    locks.gate = new Promise(resolve => { releaseGate = resolve; });
    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'ok' }),
    });
    f.tokenInput.value = 'manual-token';
    f.ids['logs-remember'].checked = true;
    const submit = f.form.dispatch('submit');
    await new Promise(setImmediate);
    await new Promise(setImmediate);

    f.fireStorage({
        key: 'pw_logs_logout',
        oldValue: null,
        newValue: oldLogout,
    });
    f.fireStorage({
        key: 'pw_logs_token',
        oldValue: 'old-token',
        newValue: null,
    });
    releaseGate();
    locks.gate = null;
    await submit;
    assert.equal(f.ids['logs-gate'].hidden, true);
    assert.equal(f.ids['logs-view'].hidden, false);
    assert.equal(local.getItem('pw_logs_token'), 'manual-token');
});

test('a genuine logout during a lock-waited login shows the gate error', async () => {
    class FakeLocks {
        constructor() {
            this.queue = Promise.resolve();
            this.gate = null;
        }
        request(name, callback) {
            const run = this.queue.then(async () => {
                if (this.gate) await this.gate;
                return callback();
            });
            this.queue = run.then(() => undefined, () => undefined);
            return run;
        }
    }
    const locks = new FakeLocks();
    const local = new FakeStorage();
    const f = fixture({ localStorage: local });
    f.sandbox.navigator.locks = locks;
    let releaseGate;
    locks.gate = new Promise(resolve => { releaseGate = resolve; });
    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'late' }),
    });
    f.tokenInput.value = 'manual-token';
    f.ids['logs-remember'].checked = true;
    const submit = f.form.dispatch('submit');
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    const logoutMarker = `${Date.now() + 1000}:other-tab`;
    local.setItem('pw_logs_logout', logoutMarker);
    local.setItem('pw_logs_token_removed', `${Date.now() + 1000}:removed`);
    local.removeItem('pw_logs_token');
    f.fireStorage({
        key: 'pw_logs_logout',
        oldValue: null,
        newValue: logoutMarker,
    });
    assert.equal(f.ids['logs-gate'].hidden, false);
    assert.equal(f.ids['logs-view'].hidden, true);
    assert.match(
        f.ids['logs-gate-error'].textContent,
        /logout or token removal happened/
    );
    releaseGate();
    locks.gate = null;
    await submit;
    assert.equal(local.getItem('pw_logs_token'), null);
});

test('session-only token is discarded after cross-tab logout and on bfcache restore', async () => {
    const local = new FakeStorage();
    const session = new FakeStorage();
    const f = fixture({ localStorage: local, sessionStorage: session });
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'one' }) });
    await connect(f, { token: 'secret', remember: false });
    assert.equal(session.getItem('pw_logs_token'), 'secret');
    local.setItem('pw_logs_logout', `${Date.now()}:other-tab`);

    const reloaded = fixture({
        localStorage: local,
        sessionStorage: session,
    });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(reloaded.requests.length, 0);
    assert.equal(reloaded.ids['logs-gate'].hidden, false);
    assert.equal(session.getItem('pw_logs_token'), null);

    const local2 = new FakeStorage();
    const active = fixture({ localStorage: local2 });
    active.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'a' }) });
    await connect(active, { token: 'secret', remember: true });
    local2.setItem('pw_logs_logout', `${Date.now() + 1000}:other-tab`);
    local2.removeItem('pw_logs_token');
    local2.removeItem('pw_logs_token_saved');
    for (const fn of active.sandbox.listeners.pageshow || []) {
        fn({ persisted: true });
    }
    assert.equal(active.ids['logs-gate'].hidden, false);
    assert.equal(active.ids['logs-view'].hidden, true);
});

test('non-logout session-save and forget removal markers do not lock active tabs', async () => {
    const local = new FakeStorage();
    const active = fixture({ localStorage: local });
    active.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'a' }) });
    await connect(active, { token: 'T', remember: true });
    local.setItem('pw_logs_token_removed', `${Date.now()}:session:abc`);
    local.removeItem('pw_logs_token');
    local.removeItem('pw_logs_token_saved');
    active.fireStorage({
        key: 'pw_logs_token',
        oldValue: 'T',
        newValue: null,
    });
    assert.equal(active.ids['logs-gate'].hidden, true);
    assert.equal(active.ids['logs-view'].hidden, false);

    const local2 = new FakeStorage();
    const sessionTab = fixture({ localStorage: local2, sessionStorage: new FakeStorage() });
    sessionTab.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 's' }) });
    await connect(sessionTab, { token: 'T', remember: false });
    local2.setItem('pw_logs_token_removed', `${Date.now()}:forget:abc`);
    sessionTab.fireStorage({
        key: 'pw_logs_token',
        oldValue: 'T',
        newValue: null,
    });
    assert.equal(sessionTab.ids['logs-view'].hidden, false);
    assert.equal(sessionTab.sessionStorage.getItem('pw_logs_token'), 'T');
});

test('manual login conflict clears the stale token input before the next attempt', async () => {
    const f = fixture();
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    f.responses.push(() => pending);
    f.tokenInput.value = 'T-OLD';
    f.ids['logs-remember'].checked = true;
    const submit = f.form.dispatch('submit');
    await new Promise(setImmediate);
    f.localStorage.setItem('pw_logs_token_saved', '2000:newer');
    f.localStorage.setItem('pw_logs_token', 'N-NEW');
    release({ body: makeBody('aaaaaaaaaaaaaaaa', 1) });
    await submit;
    assert.equal(f.ids['logs-gate'].hidden, false);
    assert.equal(f.tokenInput.value, '');
    assert.match(
        f.ids['logs-gate-error'].textContent,
        /newer remembered token/
    );
    // Clicking Connect with the empty field uses the preserved remembered
    // token instead of failing with "Enter the logs token.".
    f.responses.push({ body: makeBody('cccccccccccccccc', 1, { prefix: 'next-connect' }) });
    await f.form.dispatch('submit');
    assert.equal(f.ids['logs-view'].hidden, false);
    assert.equal(f.requests[f.requests.length - 1].headers['X-PW-Admin-Token'], 'N-NEW');
    assert.equal(f.localStorage.getItem('pw_logs_token'), 'N-NEW');
    assert.match(f.localStorage.getItem('pw_logs_token_saved'), /^\d+:/);
});

test('auto-connect retries with a newer remembered token after a lock-wait conflict', async () => {
    class FakeLocks {
        constructor() {
            this.queue = Promise.resolve();
            this.gate = null;
        }
        request(name, callback) {
            const run = this.queue.then(async () => {
                if (this.gate) await this.gate;
                return callback();
            });
            this.queue = run.then(() => undefined, () => undefined);
            return run;
        }
    }
    const locks = new FakeLocks();
    const local = new FakeStorage();
    local.setItem('pw_logs_token', 'tokA');
    local.setItem('pw_logs_token_saved', '1000:a');
    let releaseGate;
    locks.gate = new Promise(resolve => { releaseGate = resolve; });
    let releaseA;
    const pendingA = new Promise(resolve => { releaseA = resolve; });
    const f = fixture({ localStorage: local, initialResponses: [() => pendingA] });
    f.sandbox.navigator.locks = locks;
    releaseA({ body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'A' }) });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    local.setItem('pw_logs_token_saved', '2000:b');
    local.setItem('pw_logs_token', 'tokB');
    f.responses.push({
        body: makeBody('bbbbbbbbbbbbbbbb', 1, { prefix: 'B' }),
    });
    releaseGate();
    locks.gate = null;
    for (let i = 0; i < 8; i += 1) await new Promise(setImmediate);
    assert.equal(f.requests.length, 2);
    assert.equal(f.requests[1].headers['X-PW-Admin-Token'], 'tokB');
    assert.equal(f.ids['logs-view'].hidden, false);
    assert.equal(local.getItem('pw_logs_token'), 'tokB');
});

test('failed manual login does not cancel a valid stored-token auto-connect', async () => {
    const local = new FakeStorage();
    local.setItem('pw_logs_token', 'stored-valid');
    local.setItem('pw_logs_token_saved', '1000:stored');
    let releaseAuto;
    const pending = new Promise(resolve => { releaseAuto = resolve; });
    const f = fixture({ localStorage: local, initialResponses: [() => pending] });
    f.responses.push({ status: 401 });
    f.tokenInput.value = 'typed-wrong';
    f.ids['logs-remember'].checked = true;
    await f.form.dispatch('submit');
    assert.equal(f.ids['logs-gate'].hidden, false);
    releaseAuto({
        body: makeBody('aaaaaaaaaaaaaaaa', 2, { prefix: 'stored-ok' }),
    });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(f.ids['logs-gate'].hidden, true);
    assert.equal(f.ids['logs-view'].hidden, false);
    assert.equal(f.rows.querySelectorAll('.log-row').length, 2);
    assert.equal(f.ids['logs-gate-error'].textContent, '');
});

test('manual login adopts an identical remembered token saved by another tab', async () => {
    const f = fixture();
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    f.responses.push(() => pending);
    f.tokenInput.value = 'shared-token';
    f.ids['logs-remember'].checked = true;
    const submit = f.form.dispatch('submit');
    await new Promise(setImmediate);
    f.localStorage.setItem('pw_logs_token_saved', '2000:other');
    f.localStorage.setItem('pw_logs_token', 'shared-token');
    release({ body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'shared' }) });
    await submit;
    assert.equal(f.ids['logs-view'].hidden, false);
    assert.equal(f.localStorage.getItem('pw_logs_token'), 'shared-token');
    assert.equal(f.localStorage.getItem('pw_logs_token_saved'), '2000:other');
});

test('auto-connect success preserves a replacement token typed while pending', async () => {
    const local = new FakeStorage();
    local.setItem('pw_logs_token', 'stored-token');
    local.setItem('pw_logs_token_saved', '1000:stored');
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    const f = fixture({ localStorage: local, initialResponses: [() => pending] });
    f.tokenInput.value = 'typed-replacement';
    release({ body: makeBody('aaaaaaaaaaaaaaaa', 1) });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(f.ids['logs-gate'].hidden, false);
    assert.equal(f.ids['logs-view'].hidden, true);
    assert.equal(f.tokenInput.value, 'typed-replacement');
    assert.equal(local.getItem('pw_logs_token'), 'stored-token');
});

test('auto-connect 401 after another tab removed the token preserves token and Remember edits', async () => {
    const local = new FakeStorage();
    local.setItem('pw_logs_token', 'bad');
    local.setItem('pw_logs_token_saved', '1000:m');
    let releaseA;
    const pA = new Promise(resolve => { releaseA = resolve; });
    let releaseB;
    const pB = new Promise(resolve => { releaseB = resolve; });
    const tabA = fixture({ localStorage: local, initialResponses: [() => pA] });
    const tabB = fixture({ localStorage: local, initialResponses: [() => pB] });
    releaseA({ status: 401 });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    tabB.tokenInput.value = 'secret';
    tabB.ids['logs-remember'].checked = false;
    await tabB.ids['logs-remember'].dispatch('change');
    releaseB({ status: 401 });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(tabB.ids['logs-gate'].hidden, false);
    assert.equal(tabB.tokenInput.value, 'secret');
    assert.equal(tabB.ids['logs-remember'].checked, false);
    assert.equal(tabB.ids['logs-gate-error'].textContent, '');
    assert.equal(local.getItem('pw_logs_token'), null);
});

test('failed marker write still removes the remembered token on logout', async () => {
    class ThrowMarkerStorage extends FakeStorage {
        constructor() {
            super();
            this.failMarker = false;
        }
        setItem(key, value) {
            if (this.failMarker && key === 'pw_logs_token_removed') {
                throw new Error('quota');
            }
            return super.setItem(key, value);
        }
    }
    const local = new ThrowMarkerStorage();
    const f = fixture({ localStorage: local });
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1) });
    await connect(f, { token: 'tok', remember: true });
    assert.equal(local.getItem('pw_logs_token'), 'tok');
    local.failMarker = true;
    await f.ids['logs-lock'].dispatch('click');
    assert.equal(local.getItem('pw_logs_token'), null);
    assert.equal(local.getItem('pw_logs_token_saved'), null);
    assert.equal(f.ids['logs-gate'].hidden, false);
    assert.equal(f.ids['logs-remember'].checked, false);
});

test('failed Remember save removes the stale remembered token and falls back to session', async () => {
    class FailNewStorage extends FakeStorage {
        constructor() {
            super();
            this.failToken = false;
        }
        setItem(key, value) {
            if (this.failToken && key === 'pw_logs_token') {
                throw new Error('quota');
            }
            return super.setItem(key, value);
        }
    }
    const local = new FailNewStorage();
    local.setItem('pw_logs_token', 'old-token');
    local.setItem('pw_logs_token_saved', '1000:old');
    const f = fixture({
        localStorage: local,
        initialResponses: [{ status: 500 }],
    });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(f.ids['logs-gate'].hidden, false);
    local.failToken = true;
    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'new' }),
    });
    f.tokenInput.value = 'new-token';
    f.ids['logs-remember'].checked = true;
    await f.form.dispatch('submit');
    assert.equal(f.ids['logs-view'].hidden, false);
    assert.equal(local.getItem('pw_logs_token'), null);
    assert.equal(local.getItem('pw_logs_token_saved'), null);
    assert.equal(f.sessionStorage.getItem('pw_logs_token'), 'new-token');
    assert.equal(f.ids['logs-remember'].checked, false);
});

test('clear sync retry shows entries logged after the clear click', async () => {
    const f = fixture();
    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 2, { prefix: 'old' }),
    });
    await connect(f);
    await f.ids['logs-pause'].dispatch('click');
    f.responses.push({ status: 500, body: { detail: 'sync failed' } });
    await f.ids['logs-clear'].dispatch('click');
    const afterClear = new Date(Date.now() + 1000).toISOString();
    f.responses.push({
        body: makeSyncBody('aaaaaaaaaaaaaaaa', 4, { buffered: 4 }),
    });
    await f.ids['logs-pause'].dispatch('click');
    await f.runTimer(0);
    const body = makeBody('aaaaaaaaaaaaaaaa', 2, {
        start: 3,
        seqStart: 3,
        prefix: 'live',
    });
    body.entries[0].time = new Date(Date.now() - 1000).toISOString();
    body.entries[1].time = afterClear;
    f.responses.push({ body });
    await f.runTimer(0);
    assert.equal(
        f.requests[f.requests.length - 1].url,
        '/api/logs?limit=1000&since=2&process_id=aaaaaaaaaaaaaaaa'
    );
    assert.equal(f.rows.querySelectorAll('.log-row').length, 1);
    assert.match(f.rows.textContent, /live-4/);
    assert.doesNotMatch(f.rows.textContent, /live-3/);
});

test('clear releases a hung pre-clear poll so post-clear polling starts', async () => {
    const f = fixture();
    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 2, { prefix: 'old' }),
    });
    await connect(f);
    let resolvePoll;
    const pending = new Promise(resolve => { resolvePoll = resolve; });
    f.responses.push(() => pending);
    f.runTimer(2000);
    await new Promise(setImmediate);

    f.responses.push({ body: makeSyncBody('aaaaaaaaaaaaaaaa', 2) });
    await f.ids['logs-clear'].dispatch('click');
    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 1, {
            start: 3,
            seqStart: 3,
            prefix: 'after',
        }),
    });
    await f.runTimer(2000);
    assert.equal(
        f.requests[f.requests.length - 1].url,
        '/api/logs?limit=1000&since=2&process_id=aaaaaaaaaaaaaaaa'
    );
    assert.equal(f.rows.querySelectorAll('.log-row').length, 1);
    assert.match(f.rows.textContent, /after-3/);
    resolvePoll({ body: makeBody('aaaaaaaaaaaaaaaa', 1) });
});

test('a process-change snapshot after clear does not restore pre-clear rows', async () => {
    const f = fixture();
    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 2, { prefix: 'old' }),
    });
    await connect(f);
    f.responses.push({
        body: makeSyncBody('bbbbbbbbbbbbbbbb', 4, { buffered: 4 }),
    });
    await f.ids['logs-clear'].dispatch('click');
    const snapshot = makeBody('aaaaaaaaaaaaaaaa', 5, {
        start: 1,
        seqStart: 1,
        prefix: 'old-worker',
        reset: true,
        time: new Date(Date.now() - 1000).toISOString(),
    });
    snapshot.buffered = 5;
    f.responses.push({ body: snapshot });
    await f.runTimer(2000);
    assert.equal(f.rows.querySelectorAll('.log-row').length, 0);
    assert.match(f.rows.textContent, /View cleared locally/);
    assert.match(f.ids['logs-meta'].textContent, /Server process changed/);
    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 1, {
            start: 6,
            seqStart: 6,
            prefix: 'after',
        }),
    });
    await f.runTimer(2000);
    assert.equal(f.rows.querySelectorAll('.log-row').length, 1);
    assert.match(f.rows.textContent, /after-6/);
});

test('a stale ordinary poll does not overwrite clear-sync metadata or status', async () => {
    const f = fixture();
    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 2, { prefix: 'old' }),
    });
    await connect(f);
    let releasePoll;
    const pending = new Promise(resolve => { releasePoll = resolve; });
    f.responses.push(() => pending);
    const pollDone = f.runTimer(2000);
    await new Promise(setImmediate);
    f.responses.push({
        body: makeSyncBody('aaaaaaaaaaaaaaaa', 5, { buffered: 5 }),
    });
    await f.ids['logs-clear'].dispatch('click');
    assert.match(f.ids['logs-meta'].textContent, /Server buffer 5\/1000/);
    releasePoll({
        body: makeBody('aaaaaaaaaaaaaaaa', 2, {
            start: 3,
            seqStart: 3,
            prefix: 'stale',
        }),
    });
    await pollDone;
    assert.match(f.ids['logs-meta'].textContent, /Server buffer 5\/1000/);
    assert.match(
        f.rows.textContent,
        /server buffer is unchanged \(5 entries\)/
    );
});

test('a superseded clear-sync failure starts the newer sync without stale error', async () => {
    const f = fixture();
    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 3, { prefix: 'old' }),
    });
    await connect(f);
    let rejectSync;
    const pending = new Promise((resolve, reject) => { rejectSync = reject; });
    f.responses.push(() => pending);
    await f.ids['logs-clear'].dispatch('click');
    await f.ids['logs-clear'].dispatch('click');
    f.responses.push({
        body: makeSyncBody('aaaaaaaaaaaaaaaa', 3, { buffered: 3 }),
    });
    rejectSync(new Error('network down'));
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(f.requests.length, 3);
    assert.equal(
        f.requests[2].url,
        '/api/logs?limit=1&since=9007199254740991'
    );
    assert.equal(f.ids['logs-error'].hidden, true);
    assert.equal(f.ids['logs-connection'].textContent, 'Live');
    assert.equal(f.rows.querySelectorAll('.log-row').length, 0);
    assert.match(f.rows.textContent, /View cleared locally/);
});

test('pausing during an in-flight 401 keeps the paused view until resume', async () => {
    const f = fixture();
    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 2, { prefix: 'old' }),
    });
    await connect(f);
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    f.responses.push(() => pending);
    const pollDone = f.runTimer(2000);
    await new Promise(setImmediate);
    await f.ids['logs-pause'].dispatch('click');
    release({ status: 401 });
    await pollDone;
    assert.equal(f.ids['logs-gate'].hidden, true);
    assert.equal(f.ids['logs-view'].hidden, false);
    assert.equal(f.ids['logs-connection'].textContent, 'Paused');
    assert.equal(f.sessionStorage.getItem('pw_logs_token'), 'admin-token');

    f.responses.push({ status: 401 });
    await f.ids['logs-pause'].dispatch('click');
    await f.runTimer(0);
    assert.equal(f.ids['logs-gate'].hidden, false);
    assert.equal(f.ids['logs-view'].hidden, true);
    assert.equal(f.sessionStorage.getItem('pw_logs_token'), null);
    assert.match(f.ids['logs-gate-error'].textContent, /rejected/);
});

test('clear sync clears a stale dropped notice from a discarded poll', async () => {
    const f = fixture();
    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 2, { prefix: 'old' }),
    });
    await connect(f);
    let releasePoll;
    const pendingPoll = new Promise(resolve => { releasePoll = resolve; });
    f.responses.push(() => pendingPoll);
    const pollDone = f.runTimer(2000);
    await new Promise(setImmediate);
    let releaseSync;
    const pendingSync = new Promise(resolve => { releaseSync = resolve; });
    f.responses.push(() => pendingSync);
    await f.ids['logs-clear'].dispatch('click');
    releasePoll({
        body: makeBody('aaaaaaaaaaaaaaaa', 3, {
            start: 3,
            seqStart: 3,
            prefix: 'x',
            reset: true,
            dropped: 2,
        }),
    });
    await pollDone;
    assert.match(f.ids['logs-meta'].textContent, /2 older log entries were dropped/);
    releaseSync({ body: makeSyncBody('aaaaaaaaaaaaaaaa', 5, { buffered: 5 }) });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.doesNotMatch(f.ids['logs-meta'].textContent, /dropped/);
    assert.match(f.ids['logs-meta'].textContent, /Server buffer 5\/1000/);
});

test('successful login focuses the log view after closing the token info dialog', async () => {
    const f = fixture();
    await f.ids['logs-token-info'].dispatch('click');
    assert.equal(f.ids['logs-token-info-dialog'].open, true);
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1) });
    await connect(f);
    assert.equal(f.ids['logs-token-info-dialog'].open, false);
    assert.equal(f.ids['logs-list'].focused, true);
});

test('advanced filter lock resists whitespace-only edits and re-locks', async () => {
    const f = fixture();
    const body = makeBody('aaaaaaaaaaaaaaaa', 3);
    body.entries[0].message = 'alpha';
    body.entries[1].message = 'beta';
    body.entries[2].message = 'gamma';
    f.responses.push({ body });
    await connect(f);
    f.ids['logs-search'].value = 'alpha OR (beta AND NOT gamma)';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    await f.ids['logs-filter-builder'].dispatch('click');
    assert.equal(f.ids['logs-filter-apply'].disabled, true);
    assert.equal(f.ids['logs-filter-note'].hidden, false);

    f.ids['logs-filter-include'].value = ' ';
    await f.ids['logs-filter-include'].dispatch('input');
    assert.equal(f.ids['logs-filter-note'].hidden, false);
    assert.equal(f.ids['logs-filter-apply'].disabled, true);
    assert.equal(
        f.ids['logs-filter-preview'].textContent,
        '"alpha" OR ("beta" AND NOT "gamma")'
    );
    await f.ids['logs-filter-form'].dispatch('submit');
    assert.equal(f.ids['logs-filter-dialog'].open, true);
    assert.equal(f.ids['logs-search'].value, 'alpha OR (beta AND NOT gamma)');
    assert.equal(f.rows.children.length, 2);

    f.ids['logs-filter-include'].value = 'timeout';
    await f.ids['logs-filter-include'].dispatch('input');
    assert.equal(f.ids['logs-filter-apply'].disabled, false);
    f.ids['logs-filter-include'].value = ' ';
    await f.ids['logs-filter-include'].dispatch('input');
    assert.equal(f.ids['logs-filter-note'].hidden, false);
    assert.equal(f.ids['logs-filter-apply'].disabled, true);
    f.ids['logs-filter-cancel'].dispatch('click');
});

test('filter change with autoscroll off preserves the unseen jump indicator', async () => {
    const f = fixture();
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 2, { prefix: 'start' }) });
    await connect(f);
    f.ids['logs-follow'].checked = false;
    await f.ids['logs-follow'].dispatch('change');
    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 1, { start: 3, seqStart: 3, prefix: 'live' }),
    });
    await f.runTimer(2000);
    assert.equal(f.ids['logs-new'].hidden, false);
    assert.equal(f.ids['logs-new'].textContent, '1 new entry');
    f.ids['logs-level'].value = 'INFO';
    await f.ids['logs-level'].dispatch('change');
    assert.equal(f.ids['logs-follow'].checked, false);
    assert.equal(f.rows.querySelectorAll('.log-row').length, 3);
    assert.equal(f.ids['logs-new'].hidden, false);
    assert.equal(f.ids['logs-new'].textContent, '1 new entry');
});

test('embedded double quotes in unquoted terms stay literal', async () => {
    const f = fixture();
    const body = makeBody('aaaaaaaaaaaaaaaa', 2);
    body.entries[0].message = 'route="/api/logs" status=200';
    body.entries[1].message = 'route=ok /api/logs status=500';
    f.responses.push({ body });
    await connect(f);
    f.ids['logs-search'].value = 'route="/api/logs"';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    assert.equal(f.rows.querySelectorAll('.log-row').length, 1);
    assert.match(f.rows.textContent, /route="\/api\/logs" status=200/);
    assert.equal(
        f.rows.querySelectorAll('.log-match')[0].textContent,
        'route="/api/logs"'
    );
});

test('literal parentheses in unquoted terms match literally', async () => {
    const f = fixture();
    const body = makeBody('aaaaaaaaaaaaaaaa', 3);
    body.entries[0].message = 'call foo(bar) now';
    body.entries[1].message = 'foo and bar separately';
    body.entries[2].message = 'get_entries() returned';
    f.responses.push({ body });
    await connect(f);
    f.ids['logs-search'].value = 'foo(bar)';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    assert.equal(f.rows.querySelectorAll('.log-row').length, 1);
    assert.match(f.rows.textContent, /call foo\(bar\) now/);
    assert.equal(
        f.rows.querySelectorAll('.log-match')[0].textContent,
        'foo(bar)'
    );
    f.ids['logs-search'].value = 'get_entries()';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    assert.equal(f.rows.querySelectorAll('.log-row').length, 1);
    assert.match(f.rows.textContent, /get_entries\(\) returned/);
});

test('quoted phrases trim leading and trailing whitespace', async () => {
    const f = fixture();
    const body = makeBody('aaaaaaaaaaaaaaaa', 2);
    body.entries[0].message = 'gateway offline';
    body.entries[1].message = 'error: boom';
    f.responses.push({ body });
    await connect(f);
    f.ids['logs-search'].value = '"gateway offline "';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    assert.equal(f.rows.querySelectorAll('.log-row').length, 1);
    assert.match(f.rows.textContent, /gateway offline/);
    f.ids['logs-search'].value = '" error: boom"';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    assert.equal(f.rows.querySelectorAll('.log-row').length, 1);
    assert.match(f.rows.textContent, /error: boom/);
});

test('unmatched leading single quotes match literally', async () => {
    const f = fixture();
    const body = makeBody('aaaaaaaaaaaaaaaa', 1);
    body.entries[0].message = "'em gateway dropped";
    f.responses.push({ body });
    await connect(f);
    f.ids['logs-search'].value = "'em";
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    assert.equal(f.rows.querySelectorAll('.log-row').length, 1);
    assert.equal(f.ids['logs-search'].attrs['aria-invalid'], undefined);
    assert.deepEqual(
        f.rows.querySelectorAll('.log-match').map(mark => mark.textContent),
        ["'em"]
    );
    await f.ids['logs-filter-builder'].dispatch('click');
    f.ids['logs-filter-include'].value = "'em";
    await f.ids['logs-filter-include'].dispatch('input');
    assert.equal(f.ids['logs-filter-error'].hidden, true);
    assert.equal(f.ids['logs-filter-apply'].disabled, false);
});

test('empty quoted phrases are ignored instead of erroring', async () => {
    const f = fixture();
    const body = makeBody('aaaaaaaaaaaaaaaa', 2);
    body.entries[0].message = 'alpha one';
    body.entries[1].message = 'beta two';
    f.responses.push({ body });
    await connect(f);
    f.ids['logs-search'].value = 'alpha ""';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    assert.equal(f.rows.querySelectorAll('.log-row').length, 1);
    assert.equal(f.ids['logs-search'].attrs['aria-invalid'], undefined);
    assert.doesNotMatch(f.ids['logs-meta'].textContent, /Search error/);
    f.ids['logs-search'].value = '""';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    assert.equal(f.rows.querySelectorAll('.log-row').length, 2);
    assert.doesNotMatch(f.ids['logs-meta'].textContent, /Search error|Filter:/);
    assert.equal(f.ids['logs-reset-filters'].hidden, true);
    await f.ids['logs-filter-builder'].dispatch('click');
    f.ids['logs-filter-include'].value = '""';
    await f.ids['logs-filter-include'].dispatch('input');
    assert.equal(f.ids['logs-filter-error'].hidden, true);
    assert.equal(f.ids['logs-filter-apply'].disabled, false);
    assert.match(
        f.ids['logs-filter-preview'].textContent,
        /No filter \(clears the Filter field\)/
    );
});

test('filter builder does not resurrect a stale Any mode after another filter', async () => {
    const f = fixture();
    const body = makeBody('aaaaaaaaaaaaaaaa', 3);
    body.entries[0].message = '200 ok';
    body.entries[1].message = '304 cached';
    body.entries[2].message = '200 and 304';
    f.responses.push({ body });
    await connect(f);
    await f.ids['logs-filter-builder'].dispatch('click');
    f.ids['logs-filter-match'].value = 'any';
    f.ids['logs-filter-include'].value = '200';
    await f.ids['logs-filter-include'].dispatch('input');
    await f.ids['logs-filter-form'].dispatch('submit');
    assert.equal(f.rows.children.length, 2);
    f.ids['logs-search'].value = '304';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    f.ids['logs-search'].value = '200';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    await f.ids['logs-filter-builder'].dispatch('click');
    assert.equal(f.ids['logs-filter-match'].value, 'all');
    f.ids['logs-filter-include'].value = '200, 304';
    await f.ids['logs-filter-include'].dispatch('input');
    await f.ids['logs-filter-form'].dispatch('submit');
    assert.equal(f.rows.children.length, 1);
    assert.match(f.rows.children[0].textContent, /200 and 304/);
});

test('copy continuation after logout does not alter the gate session', async () => {
    const f = fixture();
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 2) });
    await connect(f);
    let resolveClipboard;
    const pendingClipboard = new Promise(resolve => {
        resolveClipboard = resolve;
    });
    f.sandbox.navigator.clipboard.writeText = () => pendingClipboard;
    const copyClick = f.ids['logs-copy'].dispatch('click');
    await new Promise(setImmediate);
    await f.ids['logs-lock'].dispatch('click');
    resolveClipboard();
    await copyClick;
    assert.equal(f.ids['logs-gate'].hidden, false);
    assert.doesNotMatch(f.ids['logs-meta'].textContent, /Copied/);
    assert.ok(![...f.timers.values()].some(timer => timer.delay === 5000));
});

test('overlapping Unicode expansion still highlights later matching terms', async () => {
    const f = fixture();
    const body = makeBody('aaaaaaaaaaaaaaaa', 1);
    body.entries[0].level = 'DEBUG';
    body.entries[0].logger = 'app.test';
    body.entries[0].message = '\u0130xyz';
    f.responses.push({ body });
    await connect(f);
    f.ids['logs-search'].value = 'i OR x OR "\u0307xy"';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    assert.equal(f.rows.querySelectorAll('.log-row').length, 1);
    assert.deepEqual(
        f.rows.querySelectorAll('.log-match').map(mark => mark.textContent),
        ['\u0130', 'x']
    );
});

test('reclaiming highlights spends leftover budget on the reclaimed row', async () => {
    const f = fixture();
    const initial = makeBody('aaaaaaaaaaaaaaaa', 40);
    initial.entries.forEach(entry => {
        entry.level = 'INFO';
        entry.logger = 'plain';
        entry.message = 'q'.repeat(50);
        entry.exc = null;
    });
    f.responses.push({ body: initial });
    await connect(f);
    f.ids['logs-search'].value = 'q';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    assert.equal(f.rows.querySelectorAll('.log-match').length, 2000);
    const batch = makeBody('aaaaaaaaaaaaaaaa', 1, { start: 41, seqStart: 41 });
    batch.entries[0].level = 'INFO';
    batch.entries[0].logger = 'plain';
    batch.entries[0].message = 'q';
    batch.entries[0].exc = null;
    batch.buffered = 41;
    f.responses.push({ body: batch });
    await f.runTimer(2000);
    assert.equal(f.rows.querySelectorAll('.log-match').length, 2000);
    assert.equal(f.rows.children[0].querySelectorAll('.log-match').length, 49);
});

test('double clear supersedes a pending sync and applies the newer boundary', async () => {
    const f = fixture();
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 3, { prefix: 'old' }) });
    await connect(f);
    let releaseFirst;
    const firstPending = new Promise(resolve => { releaseFirst = resolve; });
    f.responses.push(() => firstPending);
    await f.ids['logs-clear'].dispatch('click');
    await f.ids['logs-clear'].dispatch('click');
    assert.equal(f.requests.length, 2);
    f.responses.push({ body: makeSyncBody('aaaaaaaaaaaaaaaa', 5, { buffered: 5 }) });
    releaseFirst({ body: makeSyncBody('aaaaaaaaaaaaaaaa', 3, { buffered: 3 }) });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(f.requests.length, 3);
    assert.match(f.ids['logs-meta'].textContent, /Server buffer 5\/1000/);
    assert.equal(f.rows.querySelectorAll('.log-row').length, 0);
    assert.match(f.rows.textContent, /View cleared locally/);
});

test('active poll failure retries and recovers', async () => {
    const f = fixture();
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 2, { prefix: 'old' }) });
    await connect(f);
    f.responses.push({ status: 500, body: { detail: 'boom' } });
    await f.runTimer(2000);
    assert.equal(f.ids['logs-connection'].textContent, 'Disconnected');
    assert.match(f.ids['logs-error'].textContent, /Connection problem: boom\. Retrying/);
    assert.ok([...f.timers.values()].some(timer => timer.delay === 3000));
    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 1, { start: 3, seqStart: 3, prefix: 'recovered' }),
    });
    await f.runTimer(3000);
    assert.equal(f.ids['logs-connection'].textContent, 'Live');
    assert.equal(f.ids['logs-error'].hidden, true);
    assert.equal(f.rows.children.length, 3);
    assert.match(f.rows.textContent, /recovered-3/);
    assert.ok([...f.timers.values()].some(timer => timer.delay === 2000));
});

test('highlight reclamation removes marks from the oldest rows first', async () => {
    const f = fixture();
    const initial = makeBody('aaaaaaaaaaaaaaaa', 40);
    initial.entries.forEach(entry => {
        entry.level = 'INFO';
        entry.logger = 'plain';
        entry.message = 'q'.repeat(50);
        entry.exc = null;
    });
    f.responses.push({ body: initial });
    await connect(f);
    f.ids['logs-search'].value = 'q';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    const batch = makeBody('aaaaaaaaaaaaaaaa', 1, { start: 41, seqStart: 41 });
    batch.entries[0].level = 'Q'.repeat(50);
    batch.entries[0].logger = 'q'.repeat(50);
    batch.entries[0].message = 'q'.repeat(50);
    batch.entries[0].exc = 'q'.repeat(50);
    batch.buffered = 41;
    f.responses.push({ body: batch });
    await f.runTimer(2000);
    for (let i = 0; i < 4; i += 1) {
        assert.equal(f.rows.children[i].querySelectorAll('.log-match').length, 0);
    }
    for (let i = 4; i < 40; i += 1) {
        assert.equal(f.rows.children[i].querySelectorAll('.log-match').length, 50);
    }
    assert.equal(f.rows.children[40].querySelectorAll('.log-match').length, 200);
    assert.equal(f.rows.querySelectorAll('.log-match').length, 2000);
});

test('buffer reset to empty clears local clear state and restores empty message', async () => {
    const f = fixture();
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 2, { prefix: 'old' }) });
    await connect(f);
    f.responses.push({ body: makeSyncBody('aaaaaaaaaaaaaaaa', 2) });
    await f.ids['logs-clear'].dispatch('click');
    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 0, { reset: true }),
    });
    await f.runTimer(2000);
    assert.equal(f.rows.children.length, 1);
    assert.match(f.rows.textContent, /No log entries yet\./);
    assert.doesNotMatch(f.rows.textContent, /View cleared locally/);
});

test('fresh non-matching entries update the cleared empty row text', async () => {
    const f = fixture();
    const initial = makeBody('aaaaaaaaaaaaaaaa', 1);
    initial.entries[0].message = 'alpha';
    f.responses.push({ body: initial });
    await connect(f);
    f.ids['logs-search'].value = 'beta';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    f.responses.push({ body: makeSyncBody('aaaaaaaaaaaaaaaa', 1) });
    await f.ids['logs-clear'].dispatch('click');
    assert.match(f.rows.textContent, /View cleared locally/);
    const fresh = makeBody('aaaaaaaaaaaaaaaa', 1, { start: 2, seqStart: 2 });
    fresh.entries[0].message = 'alpha';
    f.responses.push({ body: fresh });
    await f.runTimer(2000);
    assert.match(f.rows.textContent, /No log entries match the current filter\./);
});

test('clear resets the unseen jump indicator and idle polls refresh meta', async () => {
    const f = fixture();
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'old' }) });
    await connect(f);
    f.ids['logs-follow'].checked = false;
    await f.ids['logs-follow'].dispatch('change');
    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 1, { start: 2, seqStart: 2, prefix: 'new' }),
    });
    await f.runTimer(2000);
    assert.equal(f.ids['logs-new'].hidden, false);
    f.responses.push({ body: makeSyncBody('aaaaaaaaaaaaaaaa', 2) });
    await f.ids['logs-clear'].dispatch('click');
    assert.equal(f.ids['logs-new'].hidden, true);

    const f2 = fixture();
    f2.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'old' }) });
    await connect(f2);
    f2.responses.push({
        body: {
            entries: [],
            next_seq: 1,
            oldest_seq: 1,
            latest_seq: 1,
            reset: false,
            dropped: 0,
            buffered: 7,
            buffer_size: 1000,
            pid: 123,
            process_id: 'aaaaaaaaaaaaaaaa',
        },
    });
    await f2.runTimer(2000);
    assert.match(f2.ids['logs-meta'].textContent, /Server buffer 7\/1000/);
});

test('empty token submit shows an error and reset clears remembered builder mode', async () => {
    const f = fixture();
    await f.form.dispatch('submit');
    assert.equal(f.requests.length, 0);
    assert.match(f.ids['logs-gate-error'].textContent, /Enter the logs token/);
    assert.equal(f.tokenInput.focused, true);

    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'alpha' }) });
    await connect(f);
    await f.ids['logs-filter-builder'].dispatch('click');
    f.ids['logs-filter-match'].value = 'any';
    f.ids['logs-filter-include'].value = 'alpha';
    await f.ids['logs-filter-include'].dispatch('input');
    await f.ids['logs-filter-form'].dispatch('submit');
    await f.ids['logs-reset-filters'].dispatch('click');
    await f.ids['logs-filter-builder'].dispatch('click');
    assert.equal(f.ids['logs-filter-match'].value, 'all');
    assert.equal(f.ids['logs-filter-include'].value, '');
});

test('token visibility toggle, token info OK and action status expiry work', async () => {
    const f = fixture();
    const toggle = f.ids['logs-token-toggle'];
    const eyeOpen = toggle.querySelector('.eye-open');
    const eyeClosed = toggle.querySelector('.eye-closed');
    await toggle.dispatch('click');
    assert.equal(f.tokenInput.type, 'text');
    assert.equal(toggle.title, 'Hide token');
    assert.equal(eyeOpen.hidden, true);
    assert.equal(eyeClosed.hidden, false);
    await toggle.dispatch('click');
    assert.equal(f.tokenInput.type, 'password');
    assert.equal(toggle.title, 'Show token');
    assert.equal(eyeOpen.hidden, false);
    assert.equal(eyeClosed.hidden, true);

    await f.ids['logs-token-info'].dispatch('click');
    assert.equal(f.ids['logs-token-info-dialog'].open, true);
    await f.ids['logs-token-info-ok'].dispatch('click');
    assert.equal(f.ids['logs-token-info-dialog'].open, false);

    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'copy' }) });
    await connect(f);
    await f.ids['logs-copy'].dispatch('click');
    assert.match(f.ids['logs-meta'].textContent, /Copied 1 log entry/);
    await f.runTimer(5000);
    assert.doesNotMatch(f.ids['logs-meta'].textContent, /Copied 1 log entry/);
});

test('invalid filters preserve the previously filtered view', async () => {
    const f = fixture();
    const body = makeBody('aaaaaaaaaaaaaaaa', 3);
    body.entries[0].message = 'alpha one';
    body.entries[1].message = 'beta two';
    body.entries[2].message = 'gamma three';
    f.responses.push({ body });
    await connect(f);
    f.ids['logs-search'].value = 'alpha';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    assert.equal(f.rows.querySelectorAll('.log-row').length, 1);
    f.ids['logs-search'].value = 'alpha OR';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    assert.equal(f.rows.querySelectorAll('.log-row').length, 1);
    assert.match(f.rows.textContent, /alpha one/);
    const meta = f.ids['logs-meta'].textContent;
    assert.match(meta, /Filter: Search: "alpha"/);
    assert.match(meta, /Search error: Missing term\./);
    assert.equal(f.ids['logs-search'].attrs['aria-invalid'], 'true');
});

test('filter builder locks other advanced AST shapes', async () => {
    const queries = [
        ['("a" OR "b") AND "c"', '("a" OR "b") AND "c"'],
        ['NOT ("a" AND "b")', 'NOT ("a" AND "b")'],
        ['NOT NOT "a"', 'NOT NOT "a"'],
    ];
    for (const [query, preview] of queries) {
        const f = fixture();
        const body = makeBody('aaaaaaaaaaaaaaaa', 3);
        body.entries[0].message = 'a';
        body.entries[1].message = 'b';
        body.entries[2].message = 'c';
        f.responses.push({ body });
        await connect(f);
        f.ids['logs-search'].value = query;
        await f.ids['logs-search'].dispatch('input');
        await f.runTimer(120);
        const rowsBefore = f.rows.querySelectorAll('.log-row').length;
        await f.ids['logs-filter-builder'].dispatch('click');
        assert.equal(f.ids['logs-filter-note'].hidden, false, query);
        assert.match(f.ids['logs-filter-note'].textContent, /advanced syntax/, query);
        assert.equal(f.ids['logs-filter-apply'].disabled, true, query);
        assert.equal(f.ids['logs-filter-preview'].textContent, preview, query);
        await f.ids['logs-filter-form'].dispatch('submit');
        assert.equal(f.ids['logs-filter-dialog'].open, true, query);
        assert.equal(f.ids['logs-search'].value, query, query);
        assert.equal(
            f.rows.querySelectorAll('.log-row').length, rowsBefore, query
        );
    }
});

test('copy failure when execCommand returns false reports an error', async () => {
    const f = fixture();
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'no-copy' }) });
    await connect(f);
    f.sandbox.navigator.clipboard.writeText = async () => {
        throw new Error('denied');
    };
    f.sandbox.document.execCommand = () => false;
    f.sandbox.document.activeElement = f.ids['logs-copy'];
    await f.ids['logs-copy'].dispatch('click');
    assert.match(f.ids['logs-meta'].textContent, /Copy failed; use Download instead\./);
});

test('copy and download cover empty, plural and export format cases', async () => {
    const f = fixture();
    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 2, {
            prefix: 'row',
            time: '2026-12-18T12:00:00.000Z',
        }),
    });
    await connect(f);
    await f.ids['logs-copy'].dispatch('click');
    assert.equal(f.copiedTexts.length, 1);
    assert.equal(
        f.copiedTexts[0],
        '2026-12-18T12:00:00.000Z [INFO] app.test: row-1\n'
        + '2026-12-18T12:00:00.000Z [INFO] app.test: row-2\n'
    );
    assert.match(f.ids['logs-meta'].textContent, /Copied 2 log entries to the clipboard\./);
    await f.ids['logs-download'].dispatch('click');
    assert.match(f.ids['logs-meta'].textContent, /Downloaded 2 log entries as pypowerwall-logs-/);

    const empty = fixture();
    empty.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'keep' }) });
    await connect(empty);
    empty.ids['logs-search'].value = 'nomatch';
    await empty.ids['logs-search'].dispatch('input');
    await empty.ids['logs-copy'].dispatch('click');
    assert.equal(empty.copiedTexts.length, 0);
    assert.match(empty.ids['logs-meta'].textContent, /Nothing to copy/);
    await empty.ids['logs-download'].dispatch('click');
    assert.match(empty.ids['logs-meta'].textContent, /Nothing to download/);
});

test('filtered view removed by eviction recovers the empty row', async () => {
    const f = fixture();
    const initial = makeBody('aaaaaaaaaaaaaaaa', 1);
    initial.entries[0].message = 'KEEP';
    f.responses.push({ body: initial });
    await connect(f);
    f.ids['logs-search'].value = 'KEEP';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    assert.equal(f.rows.querySelectorAll('.log-row').length, 1);
    const batch = makeBody('aaaaaaaaaaaaaaaa', 1001, {
        start: 2,
        seqStart: 2,
        prefix: 'drop',
    });
    batch.entries.forEach(entry => {
        entry.message = 'drop';
    });
    batch.buffered = 1000;
    batch.next_seq = 1002;
    f.responses.push({ body: batch });
    await f.runTimer(2000);
    assert.equal(f.rows.querySelectorAll('.log-row').length, 0);
    assert.equal(f.rows.children.length, 1);
    assert.match(f.rows.textContent, /No log entries match the current filter\./);
    assert.equal(f.ids['logs-copy'].disabled, true);
    assert.equal(f.ids['logs-download'].disabled, true);
});

test('new-entry jump button exposes an accessible label', async () => {
    const f = fixture();
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'old' }) });
    await connect(f);
    f.ids['logs-follow'].checked = false;
    await f.ids['logs-follow'].dispatch('change');
    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 1, { start: 2, seqStart: 2, prefix: 'new' }),
    });
    await f.runTimer(2000);
    assert.equal(
        f.ids['logs-new'].attrs['aria-label'],
        'Jump to the 1 new log entry and enable autoscroll'
    );
});

test('stale removal event keeps active same-token tab after marker refresh', async () => {
    const local = new FakeStorage();
    local.setItem('pw_logs_token', 'T');
    local.setItem('pw_logs_token_saved', '1000:old');
    const tabC = fixture({
        localStorage: local,
        initialResponses: [{
            body: makeBody('cccccccccccccccc', 1, { prefix: 'c' }),
        }],
    });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(tabC.ids['logs-view'].hidden, false);
    const beforeMarker = local.getItem('pw_logs_token_saved');
    const tabB = fixture({
        localStorage: local,
        initialResponses: [{
            body: makeBody('bbbbbbbbbbbbbbbb', 1, { prefix: 'b' }),
        }],
    });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(tabB.ids['logs-view'].hidden, false);
    assert.notEqual(local.getItem('pw_logs_token_saved'), beforeMarker);

    tabC.fireStorage({
        key: 'pw_logs_token',
        oldValue: 'T',
        newValue: null,
    });
    assert.equal(tabC.ids['logs-view'].hidden, false);
    assert.equal(tabC.ids['logs-gate'].hidden, true);
    assert.equal(local.getItem('pw_logs_token'), 'T');
});

test('stale removal after another session-only login does not cancel pending manual login', async () => {
    const local = new FakeStorage();
    local.setItem('pw_logs_token_removed', '1000:old-removal');
    const tabA = fixture({ localStorage: local });
    let releaseA;
    const pendingA = new Promise(resolve => { releaseA = resolve; });
    tabA.responses.push(() => pendingA);
    tabA.tokenInput.value = 'manual-A';
    tabA.ids['logs-remember'].checked = true;
    const submitA = tabA.form.dispatch('submit');
    await new Promise(setImmediate);

    const tabB = fixture({ localStorage: local });
    tabB.responses.push({
        body: makeBody('bbbbbbbbbbbbbbbb', 1, { prefix: 'B' }),
    });
    await connect(tabB, { token: 'session-B', remember: false });
    tabA.fireStorage({
        key: 'pw_logs_token',
        oldValue: 'old-token',
        newValue: null,
    });
    releaseA({
        body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'A' }),
    });
    await submitA;
    assert.equal(tabA.ids['logs-view'].hidden, false);
    assert.equal(tabA.ids['logs-gate'].hidden, true);
    assert.equal(local.getItem('pw_logs_token'), 'manual-A');
});

test('stale auto-connect cleanup does not overwrite a newer login gate state', async () => {
    class FakeLocks {
        constructor() {
            this.queue = Promise.resolve();
            this.gate = null;
        }
        request(name, callback) {
            const run = this.queue.then(async () => {
                if (this.gate) await this.gate;
                return callback();
            });
            this.queue = run.then(() => undefined, () => undefined);
            return run;
        }
    }
    const locks = new FakeLocks();
    const local = new FakeStorage();
    local.setItem('pw_logs_token', 'old-token');
    local.setItem('pw_logs_token_saved', '1000:old');
    let rejectConnect;
    const pending = new Promise((resolve, reject) => {
        rejectConnect = reject;
    });
    const f = fixture({
        localStorage: local,
        initialResponses: [() => pending],
    });
    f.sandbox.navigator.locks = locks;
    f.ids['logs-remember'].checked = false;
    await f.ids['logs-remember'].dispatch('change');
    let releaseGate;
    locks.gate = new Promise(resolve => { releaseGate = resolve; });
    rejectConnect(new Error('down'));
    await new Promise(setImmediate);
    await new Promise(setImmediate);

    let releaseManual;
    const manualPending = new Promise(resolve => { releaseManual = resolve; });
    f.responses.push(() => manualPending);
    f.tokenInput.value = 'manual-token';
    const submit = f.form.dispatch('submit');
    await new Promise(setImmediate);
    releaseGate();
    locks.gate = null;
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(f.ids['logs-gate-error'].hidden, true);
    assert.equal(f.ids['logs-gate-error'].textContent, '');
    releaseManual({
        body: makeBody('bbbbbbbbbbbbbbbb', 1, { prefix: 'manual' }),
    });
    await submit;
    assert.equal(f.ids['logs-view'].hidden, false);
    assert.equal(f.ids['logs-gate-error'].textContent, '');
});

test('superseded polls do not overwrite clear-sync connection state', async () => {
    const f1 = fixture();
    f1.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 2, { prefix: 'old' }),
    });
    await connect(f1);
    let rejectPoll;
    const pendingPoll = new Promise((resolve, reject) => {
        rejectPoll = reject;
    });
    f1.responses.push(() => pendingPoll);
    const pollDone = f1.runTimer(2000);
    await new Promise(setImmediate);
    f1.responses.push({ body: makeSyncBody('aaaaaaaaaaaaaaaa', 2) });
    await f1.ids['logs-clear'].dispatch('click');
    rejectPoll(new Error('network down'));
    await pollDone;
    assert.equal(f1.ids['logs-connection'].textContent, 'Live');
    assert.equal(f1.ids['logs-error'].hidden, true);
    assert.ok(![...f1.timers.values()].some(timer => timer.delay === 3000));
    assert.ok([...f1.timers.values()].some(timer => timer.delay === 2000));

    const f2 = fixture();
    f2.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 2, { prefix: 'old' }),
    });
    await connect(f2);
    let releasePoll;
    const pendingPoll2 = new Promise(resolve => { releasePoll = resolve; });
    f2.responses.push(() => pendingPoll2);
    const pollDone2 = f2.runTimer(2000);
    await new Promise(setImmediate);
    f2.responses.push({ status: 500, body: { detail: 'sync failed' } });
    await f2.ids['logs-clear'].dispatch('click');
    releasePoll({
        body: makeBody('aaaaaaaaaaaaaaaa', 1, {
            start: 3,
            seqStart: 3,
            prefix: 'x',
        }),
    });
    await pollDone2;
    assert.equal(f2.ids['logs-connection'].textContent, 'Disconnected');
    assert.match(f2.ids['logs-error'].textContent, /sync failed/);
    assert.ok([...f2.timers.values()].some(timer => timer.delay === 3000));
});

test('cross-tab rejected cleanup shows rejection notice on active same-token tab', async () => {
    const local = new FakeStorage();
    const tabA = fixture({ localStorage: local });
    const tabB = fixture({ localStorage: local });
    tabA.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'a' }),
    });
    await connect(tabA, { token: 'T', remember: true });
    tabB.responses.push({
        body: makeBody('bbbbbbbbbbbbbbbb', 1, { prefix: 'b' }),
    });
    await connect(tabB, { token: 'T', remember: true });
    tabB.responses.push({ status: 401 });
    await tabB.runTimer(2000);
    tabA.fireStorage({
        key: 'pw_logs_token',
        oldValue: 'T',
        newValue: null,
    });
    assert.equal(tabA.ids['logs-gate'].hidden, false);
    assert.equal(tabA.ids['logs-view'].hidden, true);
    assert.match(tabA.ids['logs-gate-error'].textContent, /rejected/);
});

test('resume during clear sync polls immediately when sync finishes before the resume timer', async () => {
    const f = fixture();
    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 2, { prefix: 'old' }),
    });
    await connect(f);
    await f.ids['logs-pause'].dispatch('click');
    let releaseSync;
    const pending = new Promise(resolve => { releaseSync = resolve; });
    f.responses.push(() => pending);
    await f.ids['logs-clear'].dispatch('click');
    await f.ids['logs-pause'].dispatch('click');
    releaseSync({ body: makeSyncBody('aaaaaaaaaaaaaaaa', 2) });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    const delays = [...f.timers.values()].map(timer => timer.delay);
    assert.ok(delays.includes(0));
    assert.ok(!delays.includes(2000));

    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 1, {
            start: 3,
            seqStart: 3,
            prefix: 'after',
        }),
    });
    await f.runTimer(0);
    assert.equal(f.rows.querySelectorAll('.log-row').length, 1);
    assert.match(f.rows.textContent, /after-3/);
});

test('successful paused clear sync retry clears the stale paused error', async () => {
    const f = fixture();
    f.responses.push({
        body: makeBody('aaaaaaaaaaaaaaaa', 2, { prefix: 'old' }),
    });
    await connect(f);
    await f.ids['logs-pause'].dispatch('click');
    f.responses.push({ status: 500, body: { detail: 'sync failed' } });
    await f.ids['logs-clear'].dispatch('click');
    assert.equal(f.ids['logs-connection'].textContent, 'Paused');
    assert.match(
        f.ids['logs-error'].textContent, /Paused; resume to retry\./
    );

    f.responses.push({ body: makeSyncBody('aaaaaaaaaaaaaaaa', 2) });
    await f.ids['logs-clear'].dispatch('click');
    assert.equal(f.ids['logs-connection'].textContent, 'Paused');
    assert.equal(f.ids['logs-error'].hidden, true);
    assert.equal(f.ids['logs-error'].textContent, '');
});

test('filter builder prefill round-trips a term containing both quote characters', async () => {
    const f = fixture();
    const body = makeBody('aaaaaaaaaaaaaaaa', 2);
    body.entries[0].message = 'token a"b\'c end';
    body.entries[1].message = 'other plain';
    f.responses.push({ body });
    await connect(f);
    f.ids['logs-search'].value = 'a"b\'c';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    assert.equal(f.rows.querySelectorAll('.log-row').length, 1);

    await f.ids['logs-filter-builder'].dispatch('click');
    assert.equal(f.ids['logs-filter-include'].value, 'a"b\'c');
    assert.equal(f.ids['logs-filter-error'].hidden, true);
    assert.equal(f.ids['logs-filter-apply'].disabled, false);
    await f.ids['logs-filter-form'].dispatch('submit');
    assert.equal(f.rows.querySelectorAll('.log-row').length, 1);
    assert.match(f.rows.textContent, /a"b'c/);
});

test('empty Connect at the gate reuses a preserved remembered token', async () => {
    const local = new FakeStorage();
    local.setItem('pw_logs_token', 'stored-token');
    local.setItem('pw_logs_token_saved', '1000:m');
    const f = fixture({
        localStorage: local,
        initialResponses: [{ status: 500 }],
    });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(f.ids['logs-gate'].hidden, false);
    assert.equal(f.ids['logs-remember'].checked, true);
    assert.equal(local.getItem('pw_logs_token'), 'stored-token');

    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'reused' }) });
    f.tokenInput.value = '';
    await f.form.dispatch('submit');
    assert.equal(f.requests.length, 2);
    assert.equal(f.requests[1].headers['X-PW-Admin-Token'], 'stored-token');
    assert.equal(f.ids['logs-gate'].hidden, true);
    assert.equal(f.ids['logs-view'].hidden, false);
    assert.match(f.rows.textContent, /reused-1/);
});

test('single-quoted phrases containing apostrophes parse and match', async () => {
    const f = fixture();
    const body = makeBody('aaaaaaaaaaaaaaaa', 3);
    body.entries[0].message = "don't panic";
    body.entries[1].message = "can't connect to gateway";
    body.entries[2].message = 'plain info';
    f.responses.push({ body });
    await connect(f);

    f.ids['logs-search'].value = "'don't'";
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    assert.equal(f.rows.querySelectorAll('.log-row').length, 1);
    assert.match(f.rows.textContent, /don't panic/);

    f.ids['logs-search'].value = "'can't connect'";
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    assert.equal(f.rows.querySelectorAll('.log-row').length, 1);
    assert.match(f.rows.textContent, /can't connect to gateway/);

    await f.ids['logs-filter-builder'].dispatch('click');
    f.ids['logs-filter-include'].value = "'can't connect'";
    await f.ids['logs-filter-include'].dispatch('input');
    assert.equal(f.ids['logs-filter-error'].hidden, true);
    assert.equal(f.ids['logs-filter-preview'].textContent, '"can\'t connect"');
    await f.ids['logs-filter-form'].dispatch('submit');
    assert.equal(f.rows.querySelectorAll('.log-row').length, 1);
});

test('filter builder terms with embedded double quotes match the Filter field', async () => {
    const f = fixture();
    const body = makeBody('aaaaaaaaaaaaaaaa', 2);
    body.entries[0].message = 'route="/api/logs" status=200';
    body.entries[1].message = 'route= /api/logs status=500';
    f.responses.push({ body });
    await connect(f);

    await f.ids['logs-filter-builder'].dispatch('click');
    f.ids['logs-filter-include'].value = 'route="/api/logs"';
    await f.ids['logs-filter-include'].dispatch('input');
    assert.equal(f.ids['logs-filter-error'].hidden, true);
    assert.equal(f.ids['logs-filter-apply'].disabled, false);
    await f.ids['logs-filter-form'].dispatch('submit');
    assert.equal(f.rows.querySelectorAll('.log-row').length, 1);
    assert.match(f.rows.textContent, /route="\/api\/logs" status=200/);

    await f.ids['logs-filter-builder'].dispatch('click');
    f.ids['logs-filter-include'].value = 'foo="bar';
    await f.ids['logs-filter-include'].dispatch('input');
    assert.equal(f.ids['logs-filter-error'].hidden, true);
    assert.equal(f.ids['logs-filter-apply'].disabled, false);
});

test('operators adjacent to parentheses and quotes parse correctly', async () => {
    const f = fixture();
    const body = makeBody('aaaaaaaaaaaaaaaa', 4);
    body.entries[0].message = 'timeout connecting gateway';
    body.entries[1].message = 'ok fetch complete';
    body.entries[2].message = 'foo bar';
    body.entries[3].message = 'foo baz';
    f.responses.push({ body });
    await connect(f);

    f.ids['logs-search'].value = 'NOT(timeout)';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    assert.equal(f.rows.querySelectorAll('.log-row').length, 3);
    assert.doesNotMatch(f.rows.textContent, /timeout connecting/);
    assert.doesNotMatch(f.ids['logs-meta'].textContent, /Search error/);

    f.ids['logs-search'].value = 'foo AND(bar OR baz)';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    assert.equal(f.rows.querySelectorAll('.log-row').length, 2);
    assert.match(f.rows.textContent, /foo bar/);
    assert.match(f.rows.textContent, /foo baz/);
    assert.doesNotMatch(f.ids['logs-meta'].textContent, /Search error/);
});

test('empty quoted phrases next to explicit operators are ignored', async () => {
    const f = fixture();
    const body = makeBody('aaaaaaaaaaaaaaaa', 2);
    body.entries[0].message = 'alpha one';
    body.entries[1].message = 'beta two';
    f.responses.push({ body });
    await connect(f);

    for (const query of ['alpha AND ""', 'alpha OR ""', '"" OR alpha', "alpha AND ''"]) {
        f.ids['logs-search'].value = query;
        await f.ids['logs-search'].dispatch('input');
        await f.runTimer(120);
        assert.equal(f.rows.querySelectorAll('.log-row').length, 1, query);
        assert.match(f.rows.textContent, /alpha one/, query);
        assert.doesNotMatch(f.ids['logs-meta'].textContent, /Search error/, query);
    }

    f.ids['logs-search'].value = 'NOT ""';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    assert.equal(f.rows.querySelectorAll('.log-row').length, 2);
    assert.doesNotMatch(f.ids['logs-meta'].textContent, /Search error/);
    assert.doesNotMatch(f.ids['logs-meta'].textContent, /Filter:/);
});

test('separator-only builder input keeps an advanced filter locked', async () => {
    const f = fixture();
    const body = makeBody('aaaaaaaaaaaaaaaa', 2);
    body.entries[0].message = 'alpha';
    body.entries[1].message = 'beta';
    f.responses.push({ body });
    await connect(f);
    f.ids['logs-search'].value = 'alpha OR (beta AND NOT gamma)';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);

    await f.ids['logs-filter-builder'].dispatch('click');
    for (const value of [',', '""', "''"]) {
        f.ids['logs-filter-include'].value = value;
        await f.ids['logs-filter-include'].dispatch('input');
        assert.equal(f.ids['logs-filter-note'].hidden, false, value);
        assert.equal(f.ids['logs-filter-apply'].disabled, true, value);
    }
    await f.ids['logs-filter-form'].dispatch('submit');
    assert.equal(f.ids['logs-filter-dialog'].open, true);
    assert.equal(f.ids['logs-search'].value, 'alpha OR (beta AND NOT gamma)');
});

test('successful clear sync recovers post-click gap entries and hides pre-click ones', async () => {
    const f = fixture();
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 2, { prefix: 'old' }) });
    await connect(f);
    f.responses.push({ body: makeSyncBody('aaaaaaaaaaaaaaaa', 4, { buffered: 4 }) });
    await f.ids['logs-clear'].dispatch('click');

    const body = makeBody('aaaaaaaaaaaaaaaa', 2, {
        start: 3,
        seqStart: 3,
        prefix: 'live',
        buffered: 4,
    });
    body.entries[0].time = new Date(Date.now() - 1000).toISOString();
    body.entries[1].time = new Date(Date.now() + 1000).toISOString();
    f.responses.push({ body });
    await f.runTimer(2000);
    assert.equal(
        f.requests[f.requests.length - 1].url,
        '/api/logs?limit=1000&since=2&process_id=aaaaaaaaaaaaaaaa'
    );
    assert.equal(f.rows.querySelectorAll('.log-row').length, 1);
    assert.match(f.rows.textContent, /live-4/);
    assert.doesNotMatch(f.rows.textContent, /live-3/);
});

test('clear recovery respects server clock skew from the response Date header', async () => {
    const f = fixture();
    const base = 1800000000000;
    vm.runInContext(`Date.now = () => ${base};`, f.sandbox);
    const serverDate = new Date(base - 4000).toUTCString();
    f.responses.push({
        headers: { date: serverDate },
        body: makeBody('aaaaaaaaaaaaaaaa', 2, { prefix: 'old' }),
    });
    await connect(f);
    f.responses.push({
        headers: { date: serverDate },
        body: makeSyncBody('aaaaaaaaaaaaaaaa', 2),
    });
    await f.ids['logs-clear'].dispatch('click');

    const snapshot = makeBody('bbbbbbbbbbbbbbbb', 2, {
        start: 3,
        seqStart: 3,
        prefix: 'after',
        reset: true,
    });
    snapshot.entries[0].time = new Date(base - 3000).toISOString();
    snapshot.entries[1].time = new Date(base - 5000).toISOString();
    f.responses.push({ headers: { date: serverDate }, body: snapshot });
    await f.runTimer(2000);
    assert.equal(f.rows.querySelectorAll('.log-row').length, 1);
    assert.match(f.rows.textContent, /after-3/);
    assert.doesNotMatch(f.rows.textContent, /after-4/);
});

test('revisiting a worker after clear keeps all post-clear entries by server time', async () => {
    const f = fixture();
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 2, { prefix: 'a-old' }) });
    await connect(f);
    f.responses.push({ body: makeSyncBody('aaaaaaaaaaaaaaaa', 2) });
    await f.ids['logs-clear'].dispatch('click');

    const postTime = new Date(Date.now() + 5000).toISOString();
    const oldTime = new Date(Date.now() - 5000).toISOString();
    const bSnapshot = makeBody('bbbbbbbbbbbbbbbb', 5, {
        start: 11,
        seqStart: 11,
        prefix: 'b-post',
        reset: true,
        time: postTime,
    });
    f.responses.push({ body: bSnapshot });
    await f.runTimer(2000);
    assert.equal(f.rows.querySelectorAll('.log-row').length, 5);

    const cSnapshot = makeBody('cccccccccccccccc', 2, {
        prefix: 'c-old',
        reset: true,
        time: oldTime,
    });
    f.responses.push({ body: cSnapshot });
    await f.runTimer(2000);
    assert.equal(f.rows.querySelectorAll('.log-row').length, 0);
    assert.match(f.rows.textContent, /View cleared locally/);

    const bAgain = makeBody('bbbbbbbbbbbbbbbb', 5, {
        start: 11,
        seqStart: 11,
        prefix: 'b-post',
        reset: true,
        time: postTime,
    });
    f.responses.push({ body: bAgain });
    await f.runTimer(2000);
    assert.equal(f.rows.querySelectorAll('.log-row').length, 5);
    assert.match(f.rows.textContent, /b-post-11/);
    assert.match(f.rows.textContent, /b-post-15/);
});

test('cleared view survives worker switch and allows a new clear', async () => {
    const f = fixture();
    const oldTime = new Date(Date.now() - 5000).toISOString();
    const postTime = new Date(Date.now() + 5000).toISOString();
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 2, { prefix: 'a-old', time: oldTime }) });
    await connect(f);
    f.responses.push({ body: makeSyncBody('aaaaaaaaaaaaaaaa', 2) });
    await f.ids['logs-clear'].dispatch('click');

    const aPost = makeBody('aaaaaaaaaaaaaaaa', 1, {
        start: 3,
        seqStart: 3,
        prefix: 'a-post',
        time: postTime,
    });
    f.responses.push({ body: aPost });
    await f.runTimer(2000);
    assert.equal(f.rows.querySelectorAll('.log-row').length, 1);

    const bOld = makeBody('bbbbbbbbbbbbbbbb', 2, {
        prefix: 'b-old',
        reset: true,
        time: oldTime,
    });
    f.responses.push({ body: bOld });
    await f.runTimer(2000);
    assert.equal(f.rows.querySelectorAll('.log-row').length, 0);
    assert.match(f.rows.textContent, /View cleared locally/);

    const requestsBefore = f.requests.length;
    f.responses.push({ body: makeSyncBody('bbbbbbbbbbbbbbbb', 2) });
    await f.ids['logs-clear'].dispatch('click');
    assert.ok(f.requests.length > requestsBefore);
    assert.equal(
        f.requests[f.requests.length - 1].url,
        '/api/logs?limit=1&since=9007199254740991'
    );

    const aBack = makeBody('aaaaaaaaaaaaaaaa', 2, {
        start: 3,
        seqStart: 3,
        prefix: 'a-post',
        reset: true,
        time: postTime,
    });
    f.responses.push({ body: aBack });
    await f.runTimer(2000);
    assert.equal(f.rows.querySelectorAll('.log-row').length, 2);
    assert.match(f.rows.textContent, /a-post-3/);
    assert.match(f.rows.textContent, /a-post-4/);
});

test('unseen jump counter drops when unseen rows are evicted', async () => {
    const f = fixture();
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 0) });
    await connect(f);
    f.ids['logs-follow'].checked = false;
    await f.ids['logs-follow'].dispatch('change');
    f.ids['logs-search'].value = 'ERROR';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);

    const errors = makeBody('aaaaaaaaaaaaaaaa', 5, { prefix: 'err' });
    errors.entries.forEach(entry => { entry.level = 'ERROR'; entry.message = 'ERROR keep'; });
    f.responses.push({ body: errors });
    await f.runTimer(2000);
    assert.equal(f.ids['logs-new'].hidden, false);
    assert.equal(f.ids['logs-new'].textContent, '5 new entries');

    const info = makeBody('aaaaaaaaaaaaaaaa', 995, {
        start: 6, seqStart: 6, prefix: 'keep-info',
    });
    info.entries.forEach(entry => { entry.message = 'hidden keep'; });
    f.responses.push({ body: info });
    await f.runTimer(2000);
    await f.ids['logs-reset-filters'].dispatch('click');
    assert.equal(f.rows.querySelectorAll('.log-row').length, 1000);
    f.ids['logs-search'].value = 'keep';
    await f.ids['logs-search'].dispatch('input');
    await f.runTimer(120);
    assert.equal(f.rows.querySelectorAll('.log-row').length, 1000);

    const evict = makeBody('aaaaaaaaaaaaaaaa', 10, {
        start: 1001, seqStart: 1001, prefix: 'other',
    });
    f.responses.push({ body: evict });
    await f.runTimer(2000);
    assert.equal(f.ids['logs-new'].hidden, true);
});

test('pending clipboard copy after Clear does not run fallback or overwrite status', async () => {
    const f = fixture();
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'old' }) });
    await connect(f);
    let rejectCopy;
    const pending = new Promise((resolve, reject) => { rejectCopy = reject; });
    f.sandbox.navigator.clipboard.writeText = () => pending;
    let execCalls = 0;
    f.sandbox.document.execCommand = () => { execCalls += 1; return true; };
    const copyDone = f.ids['logs-copy'].dispatch('click');
    await new Promise(setImmediate);

    f.responses.push({ body: makeSyncBody('aaaaaaaaaaaaaaaa', 1) });
    await f.ids['logs-clear'].dispatch('click');
    rejectCopy(new Error('denied'));
    await copyDone;
    assert.equal(execCalls, 0);
    assert.match(f.rows.textContent, /View cleared locally/);
    assert.doesNotMatch(f.ids['logs-meta'].textContent, /Copied|Copy failed/);
});

test('clear-sync 401 while paused keeps the paused view and token until resume', async () => {
    const local = new FakeStorage();
    const f = fixture({ localStorage: local });
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1) });
    await connect(f, { token: 'secret', remember: true });
    await f.ids['logs-pause'].dispatch('click');
    f.responses.push({ status: 401 });
    await f.ids['logs-clear'].dispatch('click');
    assert.equal(f.ids['logs-gate'].hidden, true);
    assert.equal(f.ids['logs-view'].hidden, false);
    assert.equal(f.ids['logs-connection'].textContent, 'Paused');
    assert.equal(local.getItem('pw_logs_token'), 'secret');

    f.responses.push({ status: 401 });
    await f.ids['logs-pause'].dispatch('click');
    await f.runTimer(0);
    await new Promise(setImmediate);
    assert.equal(f.ids['logs-gate'].hidden, false);
    assert.equal(f.ids['logs-view'].hidden, true);
    assert.match(f.ids['logs-gate-error'].textContent, /rejected/);
});

test('init resets Firefox-restored Level and Filter controls before rendering', async () => {
    const local = new FakeStorage();
    local.setItem('pw_logs_token', 'T');
    local.setItem('pw_logs_token_saved', '1000:m');
    const body = makeBody('aaaaaaaaaaaaaaaa', 2);
    body.entries[0].level = 'INFO';
    body.entries[0].message = 'info row';
    body.entries[1].level = 'ERROR';
    body.entries[1].message = 'error row';
    const f = fixture({
        localStorage: local,
        initialResponses: [{ body }],
        beforeScript: (sandbox, ids) => {
            ids['logs-level'].value = 'ERROR';
            ids['logs-search'].value = 'stale-filter';
        },
    });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(f.ids['logs-level'].value, '');
    assert.equal(f.ids['logs-search'].value, '');
    assert.equal(f.rows.querySelectorAll('.log-row').length, 2);
});

test('auto-connect retry does not discard a replacement token typed while pending', async () => {
    const local = new FakeStorage();
    local.setItem('pw_logs_token', 'tokA');
    local.setItem('pw_logs_token_saved', '1000:a');
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    const f = fixture({ localStorage: local, initialResponses: [() => pending] });
    assert.equal(f.requests[0].headers['X-PW-Admin-Token'], 'tokA');
    local.setItem('pw_logs_token_saved', '2000:b');
    local.setItem('pw_logs_token', 'tokB');
    f.tokenInput.value = 'typed-replacement';
    release({ body: makeBody('aaaaaaaaaaaaaaaa', 1) });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(f.requests.length, 1);
    assert.equal(f.ids['logs-gate'].hidden, false);
    assert.equal(f.ids['logs-view'].hidden, true);
    assert.equal(f.tokenInput.value, 'typed-replacement');
    assert.equal(local.getItem('pw_logs_token'), 'tokB');
});

test('reload ignores a remembered token older than a newer logout marker', async () => {
    const local = new FakeStorage();
    local.setItem('pw_logs_token', 'old-token');
    local.setItem('pw_logs_token_saved', '1000:old');
    local.setItem('pw_logs_logout', '2000:other');
    const f = fixture({ localStorage: local });
    await new Promise(setImmediate);
    assert.equal(f.requests.length, 0);
    assert.equal(f.ids['logs-gate'].hidden, false);
    assert.equal(f.ids['logs-remember'].checked, false);
    assert.equal(local.getItem('pw_logs_token'), null);

    const legacy = new FakeStorage();
    legacy.setItem('pw_logs_token', 'legacy-token');
    legacy.setItem('pw_logs_logout', '2000:other');
    const legacyTab = fixture({ localStorage: legacy });
    await new Promise(setImmediate);
    assert.equal(legacyTab.requests.length, 0);
    assert.equal(legacy.getItem('pw_logs_token'), null);
});

test('bfcache restore locks on a rejected token removal in another tab', async () => {
    const local = new FakeStorage();
    const f = fixture({ localStorage: local });
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'cached' }) });
    await connect(f, { token: 'T', remember: true });
    local.removeItem('pw_logs_token');
    local.removeItem('pw_logs_token_saved');
    local.setItem('pw_logs_token_removed', `rejected:${Date.now()}:other`);
    for (const fn of f.sandbox.listeners.pageshow || []) {
        fn({ persisted: true });
    }
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(f.ids['logs-gate'].hidden, false);
    assert.equal(f.ids['logs-view'].hidden, true);
    assert.match(f.ids['logs-gate-error'].textContent, /rejected/);
    assert.equal(f.ids['logs-remember'].checked, false);
    assert.equal(f.sessionStorage.getItem('pw_logs_token'), null);
});

test('unchecking Remember during a pending auto-connect clears the stored token immediately', async () => {
    const local = new FakeStorage();
    local.setItem('pw_logs_token', 'remembered-secret');
    local.setItem('pw_logs_token_saved', '1000:m');
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    const f = fixture({ localStorage: local, initialResponses: [() => pending] });
    assert.equal(f.ids['logs-remember'].checked, true);
    f.ids['logs-remember'].checked = false;
    await f.ids['logs-remember'].dispatch('change');
    assert.equal(local.getItem('pw_logs_token'), null);
    assert.equal(local.getItem('pw_logs_token_saved'), null);
    assert.match(local.getItem('pw_logs_token_removed'), /:forget:/);

    f.tokenInput.value = 'typed-replacement';
    release({ body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'late' }) });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(f.ids['logs-gate'].hidden, false);
    assert.equal(f.ids['logs-view'].hidden, true);
    assert.equal(f.tokenInput.value, 'typed-replacement');
    assert.equal(local.getItem('pw_logs_token'), null);
    const reload = fixture({ localStorage: local });
    await new Promise(setImmediate);
    assert.equal(reload.requests.length, 0);
    assert.equal(reload.ids['logs-gate'].hidden, false);
});

test('failed Remember save fallback writes a non-locking session marker', async () => {
    class FailTokenStorage extends FakeStorage {
        constructor() {
            super();
            this.failToken = false;
        }
        setItem(key, value) {
            if (this.failToken && key === 'pw_logs_token') throw new Error('quota');
            return super.setItem(key, value);
        }
    }
    const local = new FailTokenStorage();
    local.setItem('pw_logs_token', 'old-token');
    local.setItem('pw_logs_token_saved', '1000:old');
    const f = fixture({
        localStorage: local,
        initialResponses: [{ status: 500 }],
    });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(f.ids['logs-gate'].hidden, false);
    local.failToken = true;
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'new' }) });
    f.tokenInput.value = 'new-token';
    f.ids['logs-remember'].checked = true;
    await f.form.dispatch('submit');
    assert.equal(local.getItem('pw_logs_token'), null);
    assert.equal(local.getItem('pw_logs_token_saved'), null);
    assert.match(local.getItem('pw_logs_token_removed'), /^\d+:session:/);
    assert.equal(f.sessionStorage.getItem('pw_logs_token'), 'new-token');
    assert.equal(f.ids['logs-remember'].checked, false);
});

test('queued non-locking removal is superseded by a later remembered save', async () => {
    const local = new FakeStorage();
    const tab = fixture({ localStorage: local });
    tab.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'active' }) });
    await connect(tab, { token: 'T', remember: true });

    local.setItem('pw_logs_token_removed', `${Date.now()}:session:other`);
    local.removeItem('pw_logs_token');
    local.removeItem('pw_logs_token_saved');
    local.setItem('pw_logs_token_saved', '2000:R');
    local.setItem('pw_logs_token', 'R');
    local.removeItem('pw_logs_token_removed');
    tab.fireStorage({ key: 'pw_logs_token', oldValue: 'T', newValue: null });
    assert.equal(tab.ids['logs-gate'].hidden, true);
    assert.equal(tab.ids['logs-view'].hidden, false);
    assert.equal(local.getItem('pw_logs_token'), 'R');
});

test('remembered auto-connect continues as session login after another tab session-saves', async () => {
    const local = new FakeStorage();
    local.setItem('pw_logs_token', 'T');
    local.setItem('pw_logs_token_saved', '1000:m');
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    const f = fixture({ localStorage: local, initialResponses: [() => pending] });
    assert.equal(f.requests[0].headers['X-PW-Admin-Token'], 'T');
    local.removeItem('pw_logs_token');
    local.removeItem('pw_logs_token_saved');
    local.setItem('pw_logs_token_removed', `${Date.now()}:session:other`);
    const marker = local.getItem('pw_logs_token_removed');
    release({ body: makeBody('bbbbbbbbbbbbbbbb', 1, { prefix: 'auto-session' }) });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(f.ids['logs-view'].hidden, false);
    assert.equal(f.ids['logs-gate'].hidden, true);
    assert.equal(f.sessionStorage.getItem('pw_logs_token'), 'T');
    assert.equal(local.getItem('pw_logs_token'), null);
    assert.equal(local.getItem('pw_logs_token_removed'), marker);
    assert.equal(f.ids['logs-remember'].checked, false);
});

test('discarded changed-process poll during failed clear sync does not move cursor', async () => {
    const f = fixture();
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 2, { prefix: 'old' }) });
    await connect(f);
    let releasePoll;
    const pendingPoll = new Promise(resolve => { releasePoll = resolve; });
    f.responses.push(() => pendingPoll);
    const pollDone = f.runTimer(2000);
    await new Promise(setImmediate);
    f.responses.push({ status: 500, body: { detail: 'sync failed' } });
    await f.ids['logs-clear'].dispatch('click');
    const stale = makeBody('bbbbbbbbbbbbbbbb', 1, {
        start: 550, seqStart: 550, prefix: 'stale', reset: true,
    });
    releasePoll({ body: stale });
    await pollDone;
    assert.equal(f.rows.querySelectorAll('.log-row').length, 0);

    f.responses.push({ body: makeSyncBody('bbbbbbbbbbbbbbbb', 4, { buffered: 4 }) });
    await f.runTimer(3000);
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    const live = makeBody('bbbbbbbbbbbbbbbb', 1, {
        start: 5, seqStart: 5, prefix: 'live', buffered: 5,
    });
    live.entries[0].time = new Date(Date.now() + 1000).toISOString();
    f.responses.push({ body: live });
    await f.runTimer(0);
    const lastUrl = f.requests[f.requests.length - 1].url;
    assert.equal(lastUrl, '/api/logs?limit=1000&process_id=bbbbbbbbbbbbbbbb');
    assert.equal(f.rows.querySelectorAll('.log-row').length, 1);
    assert.match(f.rows.textContent, /live-5/);
});

test('unchecking Remember during delayed forget cleanup is not undone by a newer save', async () => {
    const locks = makeFakeLocks();
    const local = new FakeStorage();
    local.setItem('pw_logs_token', 'R');
    local.setItem('pw_logs_token_saved', '1000:r');
    const f = fixture({
        localStorage: local,
        initialResponses: [{ status: 500 }],
    });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(f.ids['logs-remember'].checked, true);
    f.sandbox.navigator.locks = locks;
    let releaseGate;
    locks.gate = new Promise(resolve => { releaseGate = resolve; });
    f.ids['logs-remember'].checked = false;
    const changeDone = f.ids['logs-remember'].dispatch('change');
    await new Promise(setImmediate);
    local.setItem('pw_logs_token_saved', '2000:s');
    local.setItem('pw_logs_token', 'S');
    releaseGate();
    locks.gate = null;
    await changeDone;
    await new Promise(setImmediate);
    assert.equal(f.ids['logs-remember'].checked, false);
    assert.equal(local.getItem('pw_logs_token'), 'S');
    assert.equal(local.getItem('pw_logs_token_saved'), '2000:s');
    assert.equal(local.getItem('pw_logs_token_removed'), null);
});

test('auto-connect success arriving before a failing manual login is deferred, not lost', async () => {
    const local = new FakeStorage();
    local.setItem('pw_logs_token', 'stored-valid');
    local.setItem('pw_logs_token_saved', '1000:stored');
    let releaseAuto;
    const pendingAuto = new Promise(resolve => { releaseAuto = resolve; });
    const f = fixture({ localStorage: local, initialResponses: [() => pendingAuto] });
    let releaseManual;
    const pendingManual = new Promise(resolve => { releaseManual = resolve; });
    f.responses.push(() => pendingManual);
    f.tokenInput.value = 'typed-wrong';
    f.ids['logs-remember'].checked = true;
    const manualSubmit = f.form.dispatch('submit');
    await new Promise(setImmediate);
    releaseAuto({ body: makeBody('aaaaaaaaaaaaaaaa', 2, { prefix: 'stored-ok' }) });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    releaseManual({ status: 401 });
    await manualSubmit;
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(f.ids['logs-gate'].hidden, true);
    assert.equal(f.ids['logs-view'].hidden, false);
    assert.equal(f.rows.querySelectorAll('.log-row').length, 2);
    assert.equal(local.getItem('pw_logs_token'), 'stored-valid');
});

test('delayed logout cleanup respects a Remember check made at the gate', async () => {
    const locks = makeFakeLocks();
    const local = new FakeStorage();
    const f = fixture({ localStorage: local });
    f.sandbox.navigator.locks = locks;
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1) });
    await connect(f, { token: 'secret', remember: false });
    let releaseGate;
    locks.gate = new Promise(resolve => { releaseGate = resolve; });
    const logoutDispatch = f.ids['logs-lock'].dispatch('click');
    await new Promise(setImmediate);
    assert.equal(f.ids['logs-gate'].hidden, false);
    f.ids['logs-remember'].checked = true;
    releaseGate();
    locks.gate = null;
    await logoutDispatch;
    await new Promise(setImmediate);
    assert.equal(f.ids['logs-remember'].checked, true);
    assert.equal(local.getItem('pw_logs_token'), null);
});

test('rejected storage event at idle gate does not erase unrelated session token', async () => {
    const local = new FakeStorage();
    const session = new FakeStorage();
    session.setItem('pw_logs_token', 'session-S');
    const f = fixture({
        localStorage: local,
        sessionStorage: session,
        initialResponses: [{ status: 500 }],
    });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(f.ids['logs-gate'].hidden, false);
    assert.equal(session.getItem('pw_logs_token'), 'session-S');
    local.setItem('pw_logs_token_removed', `rejected:${Date.now()}:other`);
    f.fireStorage({ key: 'pw_logs_token', oldValue: 'other-token-T', newValue: null });
    assert.equal(session.getItem('pw_logs_token'), 'session-S');
    assert.equal(f.ids['logs-gate'].hidden, false);
});

test('legacy session token without snapshot is rejected by a newer logout marker', async () => {
    const local = new FakeStorage();
    const session = new FakeStorage();
    local.setItem('pw_logs_logout', '2000:other');
    session.setItem('pw_logs_token', 'control-secret');
    const f = fixture({ localStorage: local, sessionStorage: session });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(f.requests.length, 0);
    assert.equal(f.ids['logs-gate'].hidden, false);
    assert.equal(f.ids['logs-view'].hidden, true);
    assert.equal(session.getItem('pw_logs_token'), null);
});

test('failed auto-connect syncs Remember off after another tab forgot the token', async () => {
    const local = new FakeStorage();
    local.setItem('pw_logs_token', 'stored-token');
    local.setItem('pw_logs_token_saved', '1000:m');
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    const f = fixture({ localStorage: local, initialResponses: [() => pending] });
    assert.equal(f.ids['logs-remember'].checked, true);
    local.removeItem('pw_logs_token');
    local.removeItem('pw_logs_token_saved');
    local.setItem('pw_logs_token_removed', `${Date.now()}:session:other`);
    release({ status: 500 });
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(f.ids['logs-gate'].hidden, false);
    assert.equal(f.ids['logs-remember'].checked, false);
});

test('401 on a session tab clears a shared identical rejected remembered token', async () => {
    const local = new FakeStorage();
    const f = fixture({ localStorage: local });
    f.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1) });
    await connect(f, { token: 'S', remember: false });
    local.setItem('pw_logs_token_saved', '2000:other');
    local.setItem('pw_logs_token', 'S');
    f.responses.push({ status: 401 });
    await f.runTimer(2000);
    await new Promise(setImmediate);
    assert.equal(local.getItem('pw_logs_token'), null);
    assert.equal(local.getItem('pw_logs_token_saved'), null);
    assert.match(local.getItem('pw_logs_token_removed'), /^rejected:/);
    assert.equal(f.sessionStorage.getItem('pw_logs_token'), null);
    assert.equal(f.ids['logs-gate'].hidden, false);
    assert.equal(f.ids['logs-view'].hidden, true);
});

test('401 cleanup clears own session token when another tab saves a remembered token during lock wait', async () => {
    const locks = makeFakeLocks();
    const local = new FakeStorage();
    const sessionA = new FakeStorage();
    const tabA = fixture({ localStorage: local, sessionStorage: sessionA });
    tabA.sandbox.navigator.locks = locks;
    const tabB = fixture({ localStorage: local });
    tabB.sandbox.navigator.locks = locks;
    tabA.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1) });
    await connect(tabA, { token: 'A', remember: false });
    assert.equal(sessionA.getItem('pw_logs_token'), 'A');

    let releaseGate;
    locks.gate = new Promise(resolve => { releaseGate = resolve; });
    tabB.responses.push({ body: makeBody('bbbbbbbbbbbbbbbb', 1, { prefix: 'B' }) });
    tabB.tokenInput.value = 'B';
    tabB.ids['logs-remember'].checked = true;
    const submitB = tabB.form.dispatch('submit');
    await new Promise(setImmediate);
    tabA.responses.push({ status: 401 });
    const pollA = tabA.runTimer(2000);
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    releaseGate();
    locks.gate = null;
    await submitB;
    await pollA;
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(local.getItem('pw_logs_token'), 'B');
    assert.equal(sessionA.getItem('pw_logs_token'), null);

    local.setItem('pw_logs_token_removed', `${Date.now()}:session:other`);
    local.removeItem('pw_logs_token');
    local.removeItem('pw_logs_token_saved');
    tabA.fireStorage({ key: 'pw_logs_token', oldValue: 'B', newValue: null });
    assert.equal(sessionA.getItem('pw_logs_token'), null);
    const reload = fixture({ localStorage: local, sessionStorage: sessionA });
    await new Promise(setImmediate);
    assert.equal(reload.requests.length, 0);
    assert.equal(reload.ids['logs-gate'].hidden, false);
});

test('failed logout marker write still locks session-only tabs via BroadcastChannel', async () => {
    class ThrowLogoutStorage extends FakeStorage {
        constructor() {
            super();
            this.failLogout = false;
        }
        setItem(key, value) {
            if (this.failLogout && key === 'pw_logs_logout') throw new Error('quota');
            return super.setItem(key, value);
        }
    }
    const channels = [];
    class FakeBroadcastChannel {
        constructor(name) {
            this.name = name;
            this.onmessage = null;
            channels.push(this);
        }
        postMessage(data) {
            for (const channel of channels) {
                if (channel !== this && channel.name === this.name && channel.onmessage) {
                    channel.onmessage({ data });
                }
            }
        }
        close() {}
    }
    const local = new ThrowLogoutStorage();
    const beforeScript = sandbox => { sandbox.BroadcastChannel = FakeBroadcastChannel; };
    const tabA = fixture({ localStorage: local, beforeScript });
    const tabB = fixture({ localStorage: local, beforeScript });
    tabA.responses.push({ body: makeBody('aaaaaaaaaaaaaaaa', 1, { prefix: 'a' }) });
    tabB.responses.push({ body: makeBody('bbbbbbbbbbbbbbbb', 1, { prefix: 'b' }) });
    await connect(tabA, { token: 'secret-a', remember: false });
    await connect(tabB, { token: 'secret-b', remember: false });
    assert.equal(tabB.ids['logs-view'].hidden, false);
    assert.equal(tabB.sessionStorage.getItem('pw_logs_token'), 'secret-b');

    local.failLogout = true;
    await tabA.ids['logs-lock'].dispatch('click');
    await new Promise(setImmediate);
    assert.equal(local.getItem('pw_logs_logout'), null);
    assert.equal(tabA.ids['logs-gate'].hidden, false);
    assert.equal(tabB.ids['logs-gate'].hidden, false);
    assert.equal(tabB.ids['logs-view'].hidden, true);
    if (tabB.sessionStorage.getItem('pw_logs_token') !== null) {
        await tabB.runTimer(20);
        await new Promise(setImmediate);
    }
    assert.equal(tabB.sessionStorage.getItem('pw_logs_token'), null);
});
