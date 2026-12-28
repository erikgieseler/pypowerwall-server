/*
 * Server Logs page (/logs).
 *
 * Reads the token-protected /api/logs endpoint, polls with a sequence
 * cursor, and renders records exclusively with textContent so log messages,
 * gateway names or tracebacks cannot inject HTML into the page.
 *
 * Logs are kept in memory per worker process since startup; the page shows
 * the latest window and reports when the server buffer resets or drops old
 * entries. The token is stored in sessionStorage, or localStorage only
 * when "Remember my token on this device" is checked.
 */
(function () {
    'use strict';

    const PROXY_BASE = typeof window._BASE === 'string' ? window._BASE : '';
    const STORAGE_SUFFIX = PROXY_BASE ? `:${PROXY_BASE}` : '';
    const TOKEN_KEY = `pw_logs_token${STORAGE_SUFFIX}`;
    const TOKEN_SAVED_KEY = `pw_logs_token_saved${STORAGE_SUFFIX}`;
    const TOKEN_REMOVED_KEY = `pw_logs_token_removed${STORAGE_SUFFIX}`;
    const SESSION_LOGOUT_KEY = `pw_logs_session_logout${STORAGE_SUFFIX}`;
    const AUTH_LOCK_KEY = `pw_logs_auth_lock${STORAGE_SUFFIX}`;
    const LOGOUT_KEY = `pw_logs_logout${STORAGE_SUFFIX}`;
    const POLL_MS = 2000;
    const RETRY_MS = 3000;
    const INITIAL_LIMIT = 1000;
    const POLL_LIMIT = 1000;
    const MAX_ENTRIES = 1000;
    const REQUEST_TIMEOUT_MS = 15000;
    const ACTION_STATUS_MS = 5000;
    // A future cursor makes /api/logs return reset=true with the current
    // latest_seq as next_seq; limit=1 keeps the response tiny. Clear view uses
    // this to record a server-side boundary without rendering old entries.
    const CURSOR_SYNC_SINCE = 9007199254740991;
    const MAX_FILTER_TOKENS = 300;
    const MAX_FILTER_DEPTH = 32;
    const MAX_BUILDER_TERMS = 100;
    const MAX_HIGHLIGHT_MARKS = 50;
    const MAX_HIGHLIGHT_ROW_MARKS = MAX_HIGHLIGHT_MARKS * 4;
    const MAX_HIGHLIGHT_MARKS_TOTAL = 2000;
    const MAX_HIGHLIGHT_TEXT = 4096;
    const LEVEL_RANK = {
        DEBUG: 10,
        INFO: 20,
        WARNING: 30,
        ERROR: 40,
        CRITICAL: 50,
    };

    const $ = id => document.getElementById(id);

    const state = {
        token: '',
        entries: [],
        since: null,
        pid: null,
        processId: null,
        paused: false,
        follow: true,
        loading: false,
        connecting: false,
        loginPendingAttempt: 0,
        connectAttempt: 0,
        connectLogoutMarker: '',
        connectRemovedMarker: '',
        connectSharedToken: '',
        pendingLoginDone: null,
        authLogoutMarker: '',
        authRemembered: false,
        session: 0,
        authStartedAt: 0,
        connectStartedAt: null,
        authSavedMarker: '',
        ownRemovalMarker: '',
        lastLogoutAt: 0,
        searchTimer: null,
        viewActive: false,
        pollTimer: null,
        visibleCount: 0,
        filterLevel: '',
        query: '',
        searchAst: null,
        searchTerms: [],
        searchError: '',
        highlightPattern: null,
        highlightLowerTerms: [],
        highlightBudget: MAX_HIGHLIGHT_MARKS_TOTAL,
        markedRows: [],
        builderAdvancedLocked: false,
        builderStartedAdvanced: false,
        builderLockNote: '',
        lastBuilderKey: '',
        lastBuilderMode: '',
        rememberBaseline: false,
        rememberEdited: false,
        unseenCount: 0,
        unseenSeqs: new Set(),
        clearedLocally: false,
        clearEpoch: 0,
        clearSyncEpoch: 0,
        clearSyncActive: false,
        clearSyncResumeNow: false,
        clearRequestedAt: 0,
        clearBoundaryAfter: 0,
        serverClockOffset: 0,
        hasServerClock: false,
        clearEpochFailed: 0,
        clearRecovery: null,
        clearOccurred: false,
        pollAbort: null,
        pollRequest: 0,
        reclaimedRows: [],
        serverBuffered: 0,
        bufferSize: 0,
        notice: '',
        actionStatus: '',
        actionStatusKind: '',
        actionStatusTimer: null,
    };

    // ---------------------------------------------------------------- storage
    function storageRaw(key) {
        try {
            return localStorage.getItem(key) || '';
        } catch (e) {
            return '';
        }
    }

    function readSessionLogoutSnapshot() {
        try {
            return sessionStorage.getItem(SESSION_LOGOUT_KEY);
        } catch (e) {
            return null;
        }
    }

    function writeSessionLogoutSnapshot() {
        try {
            sessionStorage.setItem(SESSION_LOGOUT_KEY, storageRaw(LOGOUT_KEY));
        } catch (e) { /* storage unavailable */ }
    }

    function clearSessionStorageToken() {
        try {
            sessionStorage.removeItem(TOKEN_KEY);
        } catch (e) { /* ignore */ }
        try {
            sessionStorage.removeItem(SESSION_LOGOUT_KEY);
        } catch (e) { /* ignore */ }
    }

    function loginIsPending() {
        return state.loginPendingAttempt !== 0;
    }

    // A remembered token is always newer than a session-only token: saving it
    // removes sessionStorage in the logging-in tab, so any coexistence means
    // another tab saved localStorage after this tab's session login.
    function readStoredAuth() {
        const shared = storageRaw(TOKEN_KEY);
        if (shared) {
            const savedAt = storageTime(TOKEN_SAVED_KEY);
            const logoutAt = storageTime(LOGOUT_KEY);
            if (logoutAt > 0 && (savedAt === 0 || logoutAt > savedAt)) {
                try {
                    localStorage.removeItem(TOKEN_KEY);
                    localStorage.removeItem(TOKEN_SAVED_KEY);
                } catch (e) { /* ignore */ }
                return { token: '', remember: false, marker: '' };
            }
            return {
                token: shared,
                remember: true,
                marker: storageRaw(TOKEN_SAVED_KEY),
            };
        }
        try {
            const sessionToken = sessionStorage.getItem(TOKEN_KEY) || '';
            if (!sessionToken) {
                return { token: '', remember: false, marker: '' };
            }
            const snapshot = readSessionLogoutSnapshot();
            if (snapshot === null) {
                if (storageRaw(LOGOUT_KEY) !== '') {
                    clearSessionStorageToken();
                    return { token: '', remember: false, marker: '' };
                }
                // Legacy session tokens predate the snapshot key. Accept them
                // once, but start tracking logouts from this point on.
                writeSessionLogoutSnapshot();
            } else if (snapshot !== storageRaw(LOGOUT_KEY)) {
                clearSessionStorageToken();
                return { token: '', remember: false, marker: '' };
            }
            return {
                token: sessionToken,
                remember: false,
                marker: '',
            };
        } catch (e) {
            return { token: '', remember: false, marker: '' };
        }
    }

    function isRemembered() {
        return !!storageRaw(TOKEN_KEY);
    }

    function tryAcquireLocalLease() {
        const stamp = Date.now();
        const owner = `${stamp}:${Math.random().toString(36).slice(2)}`;
        try {
            const existing = localStorage.getItem(AUTH_LOCK_KEY);
            if (existing) {
                const existingAt = parseStorageTime(existing);
                if (existingAt && Math.abs(stamp - existingAt) < 1500) {
                    return null;
                }
            }
            localStorage.setItem(AUTH_LOCK_KEY, owner);
            if (localStorage.getItem(AUTH_LOCK_KEY) !== owner) return null;
            const release = () => {
                try {
                    if (localStorage.getItem(AUTH_LOCK_KEY) === owner) {
                        localStorage.removeItem(AUTH_LOCK_KEY);
                    }
                } catch (e) { /* ignore */ }
            };
            release.isOwner = () => {
                try {
                    return localStorage.getItem(AUTH_LOCK_KEY) === owner;
                } catch (e) {
                    return false;
                }
            };
            return release;
        } catch (e) {
            const release = () => {};
            release.isOwner = () => true;
            return release;
        }
    }

    // Serialize cross-tab auth storage mutations with the Web Locks API when
    // available (secure contexts). The localStorage lease fallback keeps
    // storage safe on plain HTTP LAN origins by re-checking ownership in a
    // microtask before entering the critical section, so an interleaved
    // contender that overwrote the lease makes this attempt retry instead of
    // letting both callbacks run concurrently.
    function withAuthStorageLock(fn) {
        const locks = typeof navigator !== 'undefined' ? navigator.locks : null;
        if (locks && typeof locks.request === 'function') {
            let callbackStarted = false;
            try {
                const run = locks.request(
                    `pypowerwall-logs-auth${STORAGE_SUFFIX}`,
                    () => {
                        callbackStarted = true;
                        return fn();
                    }
                );
                if (run && typeof run.then === 'function') {
                    return run.catch(err => {
                        if (callbackStarted) throw err;
                        return fn();
                    });
                }
                return run;
            } catch (e) { /* fall through to the localStorage lease path */ }
        }
        return new Promise((resolve, reject) => {
            const attempt = () => {
                const acquired = tryAcquireLocalLease();
                if (!acquired) {
                    setTimeout(attempt, 20);
                    return;
                }
                Promise.resolve().then(() => {
                    if (typeof acquired.isOwner === 'function' && !acquired.isOwner()) {
                        acquired();
                        setTimeout(attempt, 20);
                        return;
                    }
                    let result;
                    try {
                        result = fn();
                    } catch (err) {
                        acquired();
                        reject(err);
                        return;
                    }
                    Promise.resolve(result).then(
                        value => {
                            acquired();
                            resolve(value);
                        },
                        err => {
                            acquired();
                            reject(err);
                        }
                    );
                });
            };
            attempt();
        });
    }

    function storeToken(token, remember, baseline, options = {}) {
        return withAuthStorageLock(() => {
            if (options.attemptGuard) {
                const reason = options.attemptGuard();
                if (reason) return { status: 'aborted', reason };
            }
            const hadSharedToken = Boolean(storageRaw(TOKEN_KEY));
            const rememberBox = $('logs-remember');
            const effectiveRemember = rememberBox
                ? Boolean(rememberBox.checked)
                : Boolean(remember);
            if (baseline && sharedSavedSince(baseline)) {
                const currentToken = storageRaw(TOKEN_KEY);
                if (!currentToken || currentToken !== token) {
                    return { status: 'conflict' };
                }
                if (!effectiveRemember) {
                    return { status: 'conflict' };
                }
                const existingMarker = storageRaw(TOKEN_SAVED_KEY);
                if (existingMarker) {
                    const verifyToken = storageRaw(TOKEN_KEY);
                    const verifyMarker = storageRaw(TOKEN_SAVED_KEY);
                    if (verifyToken !== token || verifyMarker !== existingMarker) {
                        return { status: 'conflict' };
                    }
                    clearSessionStorageToken();
                    state.ownRemovalMarker = '';
                    return {
                        status: 'adopted',
                        marker: existingMarker,
                        remember: true,
                    };
                }
            }
            const now = Date.now();
            const savedMarker = `${now}:${Math.random().toString(36).slice(2)}`;
            const removedMarker = effectiveRemember
                ? `${now}:${Math.random().toString(36).slice(2)}`
                : `${now}:session:${Math.random().toString(36).slice(2)}`;
            try {
                if (effectiveRemember) {
                    localStorage.setItem(TOKEN_SAVED_KEY, savedMarker);
                    localStorage.setItem(TOKEN_KEY, token);
                    localStorage.removeItem(TOKEN_REMOVED_KEY);
                    clearSessionStorageToken();
                    state.ownRemovalMarker = '';
                    return {
                        status: 'saved',
                        marker: savedMarker,
                        remember: true,
                    };
                }
                sessionStorage.setItem(TOKEN_KEY, token);
                writeSessionLogoutSnapshot();
                localStorage.setItem(TOKEN_REMOVED_KEY, removedMarker);
                localStorage.removeItem(TOKEN_KEY);
                localStorage.removeItem(TOKEN_SAVED_KEY);
                state.ownRemovalMarker = removedMarker;
                return {
                    status: 'saved',
                    marker: '',
                    remember: false,
                };
            } catch (e) { /* fall back to sessionStorage below */ }
            const fallbackNow = Date.now();
            const fallbackMarker = `${fallbackNow}:session:${Math.random().toString(36).slice(2)}`;
            const writeFallbackMarker = () => {
                try {
                    localStorage.setItem(TOKEN_REMOVED_KEY, fallbackMarker);
                    if (localStorage.getItem(TOKEN_REMOVED_KEY) === fallbackMarker) {
                        state.ownRemovalMarker = fallbackMarker;
                        return true;
                    }
                } catch (e) { /* handled below */ }
                return false;
            };
            if (effectiveRemember) {
                try {
                    localStorage.removeItem(TOKEN_KEY);
                    localStorage.removeItem(TOKEN_SAVED_KEY);
                } catch (e) { /* ignore */ }
                if (storageRaw(TOKEN_KEY) || storageRaw(TOKEN_SAVED_KEY)) {
                    return { status: 'storage-error' };
                }
                if (hadSharedToken && !writeFallbackMarker()) {
                    return { status: 'storage-error' };
                }
            }
            try {
                sessionStorage.setItem(TOKEN_KEY, token);
                writeSessionLogoutSnapshot();
            } catch (e) { /* private mode / storage unavailable */ }
            if (!effectiveRemember) {
                try {
                    localStorage.removeItem(TOKEN_KEY);
                    localStorage.removeItem(TOKEN_SAVED_KEY);
                } catch (e) { /* ignore */ }
                if (hadSharedToken && !writeFallbackMarker()) {
                    return { status: 'storage-error' };
                }
            }
            return {
                status: 'saved',
                marker: '',
                remember: false,
            };
        });
    }

    function storageTime(key) {
        return parseStorageTime(storageRaw(key));
    }

    function storedTokenSavedAt() {
        return storageTime(TOKEN_SAVED_KEY);
    }

    function rejectionLockOptions(tokenAtStart, sharedBefore) {
        const sharedNow = sharedSnapshot();
        const changedDuring = sharedNow.token !== sharedBefore.token
            || sharedNow.marker !== sharedBefore.marker;
        const preserveSharedStorage = Boolean(
            sharedNow.token
            && (changedDuring || sharedNow.token !== tokenAtStart)
        );
        return {
            rejected: true,
            preserveSharedStorage,
            expectedToken: sharedNow.token,
            expectedMarker: sharedNow.marker,
        };
    }

    function sharedSnapshot() {
        return {
            token: storageRaw(TOKEN_KEY),
            marker: storageRaw(TOKEN_SAVED_KEY),
        };
    }

    function sharedSavedSince(snapshot) {
        const token = storageRaw(TOKEN_KEY);
        if (!token) return false;
        return token !== snapshot.token
            || storageRaw(TOKEN_SAVED_KEY) !== snapshot.marker;
    }

    function clearTabSessionToken() {
        clearSessionStorageToken();
        state.ownRemovalMarker = '';
    }

    function rememberTouched() {
        const remember = $('logs-remember');
        if (!remember) return false;
        if (state.rememberEdited) return true;
        if (remember.checked !== state.rememberBaseline) {
            state.rememberEdited = true;
            return true;
        }
        return false;
    }

    function rememberIsChecked() {
        const remember = $('logs-remember');
        return Boolean(remember && remember.checked);
    }

    function setRememberCheckbox(value, force) {
        const remember = $('logs-remember');
        if (!remember) return;
        if (!force && rememberTouched()) return;
        remember.checked = Boolean(value);
        state.rememberBaseline = Boolean(value);
        if (force) state.rememberEdited = false;
    }

    function syncRememberCheckbox(force) {
        setRememberCheckbox(isRemembered(), force);
    }

    function clearStoredToken(
        preserveRemember, rejected, expectedToken, expectedMarker, options = {}
    ) {
        const attemptAtCall = state.connectAttempt;
        return withAuthStorageLock(() => {
            if (options && typeof options.shouldAbort === 'function'
                && options.shouldAbort()) {
                return false;
            }
            const attemptChanged = state.connectAttempt !== attemptAtCall;
            const now = Date.now();
            const suffix = Math.random().toString(36).slice(2);
            let removedMarker;
            if (rejected) removedMarker = `rejected:${now}:${suffix}`;
            else if (options && options.reason === 'forget') {
                removedMarker = `${now}:forget:${suffix}`;
            } else removedMarker = `${now}:${suffix}`;
            let preserved = false;
            let removed = false;
            let markerWritten = false;
            const writeMarker = () => {
                try {
                    localStorage.setItem(TOKEN_REMOVED_KEY, removedMarker);
                    markerWritten = true;
                } catch (e) { /* remove keys even if marker write fails */ }
            };
            const safeRemove = key => {
                try {
                    localStorage.removeItem(key);
                } catch (e) { /* ignore */ }
            };
            try {
                const sharedToken = localStorage.getItem(TOKEN_KEY);
                const sharedMarker = localStorage.getItem(TOKEN_SAVED_KEY) || '';
                if (expectedToken !== undefined) {
                    const expected = expectedToken;
                    const current = sharedToken === null ? '' : sharedToken;
                    if (current !== expected) {
                        preserved = true;
                    } else if (current !== '' && expectedMarker !== undefined
                        && sharedMarker !== expectedMarker) {
                        preserved = true;
                    } else {
                        const recheckToken = localStorage.getItem(TOKEN_KEY);
                        const recheckMarker = localStorage.getItem(TOKEN_SAVED_KEY) || '';
                        if (current !== '') {
                            if (recheckToken !== current
                                || recheckMarker !== sharedMarker) {
                                preserved = true;
                            } else {
                                writeMarker();
                                safeRemove(TOKEN_SAVED_KEY);
                                if (localStorage.getItem(TOKEN_KEY) === current
                                    && (localStorage.getItem(TOKEN_SAVED_KEY) || '') === '') {
                                    safeRemove(TOKEN_KEY);
                                    removed = localStorage.getItem(TOKEN_KEY) === null;
                                } else {
                                    preserved = true;
                                }
                            }
                        } else if (recheckToken !== null || recheckMarker !== '') {
                            preserved = true;
                        } else {
                            removed = true;
                        }
                    }
                } else {
                    const hadToken = sharedToken !== null;
                    if (hadToken) writeMarker();
                    safeRemove(TOKEN_SAVED_KEY);
                    safeRemove(TOKEN_KEY);
                    removed = true;
                }
            } catch (e) { /* ignore */ }
            if (markerWritten && !preserved) {
                state.ownRemovalMarker = removedMarker;
            }
            if (!attemptChanged) {
                // This tab's own session token is stale even when a newer
                // remembered token from another tab is preserved in shared
                // storage; only the shared removal is skipped in that case.
                clearTabSessionToken();
                if (markerWritten && !preserved) state.ownRemovalMarker = removedMarker;
            }
            if (!attemptChanged) {
                if (preserved) {
                    if (!rememberTouched()) setRememberCheckbox(isRemembered(), true);
                } else if (!preserveRemember) {
                    if (!rememberTouched()) setRememberCheckbox(false, true);
                }
            }
            return !preserved && removed;
        });
    }

    function isRejectedRemovalMarker(value) {
        return String(value || '').startsWith('rejected:');
    }

    function isNonLockingRemovalMarker(value) {
        const marker = String(value || '');
        if (!marker || marker.startsWith('rejected:')) return false;
        const parts = marker.split(':');
        return parts.length >= 3
            && (parts[1] === 'session' || parts[1] === 'forget');
    }

    function parseStorageTime(value) {
        const stamp = Number(String(value || '').split(':')[0]);
        return Number.isFinite(stamp) && stamp > 0 ? stamp : 0;
    }

    // ---------------------------------------------------------------- API
    async function requestLogs(token, since, limit, processId, controllerOverride) {
        // Prepend the configured proxy base explicitly: the injected shared
        // fetch wrapper only checks whether the URL starts with the base, so
        // bases like "/api" or "/ap" would otherwise treat "/api/logs" as
        // already prefixed.
        let url = `${PROXY_BASE}/api/logs?limit=${limit}`;
        if (since !== null && since !== undefined) url += `&since=${since}`;
        if (processId) url += `&process_id=${encodeURIComponent(processId)}`;
        const controller = controllerOverride || new AbortController();
        const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
        try {
            let resp;
            try {
                resp = await fetch(url, {
                    headers: {
                        'Accept': 'application/json',
                        'X-PW-Admin-Token': token,
                    },
                    cache: 'no-store',
                    signal: controller.signal,
                });
            } catch (e) {
                throw new Error(
                    controller.signal.aborted ? 'server timeout' : 'server unreachable'
                );
            }
            if (resp.status === 401) return { unauthorized: true };
            if (!resp.ok) {
                let detail = '';
                try {
                    const error = await resp.json();
                    if (error && error.detail) detail = String(error.detail);
                } catch (e) { /* ignore */ }
                throw new Error(detail || `HTTP ${resp.status}`);
            }
            let serverTimeMs = 0;
            try {
                if (resp.headers && typeof resp.headers.get === 'function') {
                    const header = resp.headers.get('date');
                    const parsed = header ? Date.parse(header) : NaN;
                    if (Number.isFinite(parsed)) serverTimeMs = parsed;
                }
            } catch (e) { /* ignore */ }
            try {
                const data = await resp.json();
                if (data && typeof data === 'object') {
                    const explicit = data.server_time ?? data.serverTime ?? data.now;
                    if (explicit !== undefined && explicit !== null && explicit !== '') {
                        const numeric = typeof explicit === 'number'
                            ? explicit
                            : Number(explicit);
                        if (Number.isFinite(numeric) && numeric > 0) {
                            serverTimeMs = numeric < 1e12 ? numeric * 1000 : numeric;
                        } else if (typeof explicit === 'string') {
                            const parsed = Date.parse(explicit);
                            if (Number.isFinite(parsed)) serverTimeMs = parsed;
                        }
                    }
                    if (serverTimeMs > 0) {
                        Object.defineProperty(data, '__serverTimeMs', {
                            value: serverTimeMs,
                            enumerable: false,
                            configurable: true,
                        });
                        state.serverClockOffset = serverTimeMs - Date.now();
                        state.hasServerClock = true;
                    }
                }
                return data;
            } catch (e) {
                throw new Error(
                    controller.signal.aborted ? 'server timeout' : 'server unreachable'
                );
            }
        } finally {
            clearTimeout(timer);
        }
    }

    function serverTimeForClient(clientMs) {
        return state.hasServerClock
            ? clientMs + state.serverClockOffset
            : clientMs;
    }

    // ---------------------------------------------------------------- helpers
    function pad(value, width) {
        return String(value).padStart(width || 2, '0');
    }

    function formatTime(iso) {
        const d = new Date(iso);
        if (Number.isNaN(d.getTime())) return String(iso || '');
        const now = new Date();
        const time = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
        if (d.getFullYear() === now.getFullYear()
            && d.getMonth() === now.getMonth()
            && d.getDate() === now.getDate()) {
            return time;
        }
        // Keep the date and time on separate wrapped lines in the narrow
        // Time column instead of overflowing into the Level column.
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}\n${time}`;
    }

    function levelRank(level) {
        return LEVEL_RANK[String(level || '').toUpperCase()] || 0;
    }

    function filterError(message) {
        const error = new Error(message);
        error.isFilterError = true;
        return error;
    }

    // Stable, context-free case folding for search matching and highlights.
    // String#toLowerCase is context-sensitive for Greek capital sigma
    // ('ΑΣ'.toLowerCase() === 'ας'), which would otherwise make the same
    // character unsearchable when it appears word-finally.
    function foldCase(value) {
        return String(value || '')
            .toLowerCase()
            .replace(/\u03c2/g, '\u03c3');
    }

    function findSingleQuoteCloser(text, start) {
        for (let i = start + 1; i < text.length; i += 1) {
            if (text[i] !== "'") continue;
            const next = i + 1 < text.length ? text[i + 1] : '';
            if (next === '' || /\s/.test(next) || next === ',' || next === ')') {
                return i;
            }
        }
        return -1;
    }

    function findQuoteCloser(text, start, quote) {
        if (quote === '"') return text.indexOf('"', start + 1);
        return findSingleQuoteCloser(text, start);
    }

    function tokenizeFilter(query) {
        const tokens = [];
        const text = String(query || '');
        let i = 0;
        let groupDepth = 0;
        while (i < text.length) {
            const ch = text[i];
            if (/\s/.test(ch)) {
                i += 1;
            } else if (ch === '(') {
                tokens.push({ type: 'lparen' });
                groupDepth += 1;
                i += 1;
            } else if (ch === ')') {
                tokens.push({ type: 'rparen' });
                if (groupDepth > 0) groupDepth -= 1;
                i += 1;
            } else if (ch === '"'
                || (ch === "'" && findSingleQuoteCloser(text, i) !== -1)) {
                const quote = ch;
                const close = findQuoteCloser(text, i, quote);
                if (close === -1) throw filterError('Unmatched quote.');
                const value = text.slice(i + 1, close).trim();
                i = close + 1;
                if (value) tokens.push({ type: 'term', value });
                else tokens.push({ type: 'empty' });
            } else {
                const opMatch = /^(AND|OR|NOT)(?=[("'])/.exec(text.slice(i));
                if (opMatch) {
                    const after = i + opMatch[1].length;
                    const next = text[after];
                    if (next !== "'" || findSingleQuoteCloser(text, after) !== -1) {
                        tokens.push({ type: 'op', value: opMatch[1] });
                        i = after;
                        if (tokens.length > MAX_FILTER_TOKENS) {
                            throw filterError('The filter is too complex.');
                        }
                        continue;
                    }
                }
                const start = i;
                let wordParens = 0;
                while (i < text.length) {
                    const c = text[i];
                    if (/\s/.test(c)) break;
                    if (c === '(') {
                        wordParens += 1;
                        i += 1;
                        continue;
                    }
                    if (c === ')') {
                        if (wordParens > 0) {
                            wordParens -= 1;
                            i += 1;
                            continue;
                        }
                        if (groupDepth > 0) break;
                        i += 1;
                        continue;
                    }
                    i += 1;
                }
                const raw = text.slice(start, i);
                if (raw === 'AND' || raw === 'OR' || raw === 'NOT') {
                    tokens.push({ type: 'op', value: raw });
                } else if (raw) {
                    tokens.push({ type: 'term', value: raw });
                }
            }
            if (tokens.length > MAX_FILTER_TOKENS) {
                throw filterError('The filter is too complex.');
            }
        }
        return tokens;
    }

    function parseFilterQuery(query) {
        const tokens = tokenizeFilter(query);
        if (!tokens.length) return null;
        let pos = 0;
        let depth = 0;
        const peek = () => tokens[pos];
        const consume = () => tokens[pos++];

        function parseOr() {
            let node = parseAnd();
            while (peek() && peek().type === 'op' && peek().value === 'OR') {
                consume();
                const right = parseAnd();
                if (node === null) node = right;
                else if (right !== null) node = { type: 'or', left: node, right };
            }
            return node;
        }

        function parseAnd() {
            let node = parseNot();
            while (peek()) {
                const token = peek();
                if ((token.type === 'op' && token.value === 'OR')
                    || token.type === 'rparen') {
                    break;
                }
                if (token.type === 'op' && token.value === 'AND') consume();
                const right = parseNot();
                if (node === null) node = right;
                else if (right !== null) node = { type: 'and', left: node, right };
            }
            return node;
        }

        function parseNot() {
            const token = peek();
            if (token && token.type === 'op' && token.value === 'NOT') {
                consume();
                const inner = parseNot();
                return inner === null ? null : { type: 'not', expr: inner };
            }
            return parsePrimary();
        }

        function parsePrimary() {
            const token = consume();
            if (!token) throw filterError('Missing term.');
            if (token.type === 'empty') return null;
            if (token.type === 'term') {
                return {
                    type: 'term',
                    value: token.value,
                    valueLower: foldCase(token.value),
                };
            }
            if (token.type === 'lparen') {
                depth += 1;
                if (depth > MAX_FILTER_DEPTH) {
                    throw filterError('Too many nested parentheses.');
                }
                const inner = parseOr();
                const close = consume();
                if (!close || close.type !== 'rparen') {
                    throw filterError('Missing closing parenthesis.');
                }
                depth -= 1;
                return inner;
            }
            if (token.type === 'rparen') {
                throw filterError('Unexpected closing parenthesis.');
            }
            throw filterError(`Unexpected ${token.value}.`);
        }

        const root = parseOr();
        if (pos < tokens.length) {
            throw filterError('Unexpected closing parenthesis.');
        }
        return root;
    }

    function formatFilterTerm(value) {
        const text = String(value);
        if (text.includes('"') && text.includes("'")) return text;
        return text.includes('"') ? `'${text}'` : `"${text}"`;
    }

    function formatFilterNode(node, parentType) {
        if (!node) return '';
        let text;
        if (node.type === 'term') {
            text = formatFilterTerm(node.value);
        } else if (node.type === 'not') {
            text = `NOT ${formatFilterNode(node.expr, 'not')}`;
        } else {
            const op = node.type === 'and' ? 'AND' : 'OR';
            const left = formatFilterNode(node.left, node.type);
            const right = formatFilterNode(node.right, node.type);
            text = `${left} ${op} ${right}`;
        }
        if (parentType && (node.type === 'and' || node.type === 'or')
            && node.type !== parentType) {
            text = `(${text})`;
        }
        return text;
    }

    function filterSemanticKey(node) {
        if (!node) return '';
        if (node.type === 'term') {
            return `T${JSON.stringify(foldCase(node.value))}`;
        }
        if (node.type === 'not') {
            return `N(${filterSemanticKey(node.expr)})`;
        }
        const type = node.type === 'or' ? 'or' : 'and';
        const parts = [];
        const collect = current => {
            if (current.type === type) {
                collect(current.left);
                collect(current.right);
            } else {
                parts.push(filterSemanticKey(current));
            }
        };
        collect(node);
        parts.sort();
        return `${type}${JSON.stringify(parts)}`;
    }

    function parseBuilderTerms(input) {
        const terms = [];
        const text = String(input || '');
        let i = 0;
        while (i < text.length) {
            while (i < text.length && /[\s,]/.test(text[i])) i += 1;
            if (i >= text.length) break;
            const ch = text[i];
            if (ch === '"'
                || (ch === "'" && findSingleQuoteCloser(text, i) !== -1)) {
                const close = findQuoteCloser(text, i, ch);
                if (close === -1) throw filterError('Unmatched quote.');
                const value = text.slice(i + 1, close).trim();
                i = close + 1;
                if (value) terms.push(value);
            } else {
                const start = i;
                // Match the Filter field: unquoted terms end only at
                // whitespace or commas, so embedded quotes stay literal.
                while (i < text.length && !/[\s,]/.test(text[i])) i += 1;
                terms.push(text.slice(start, i));
            }
            if (terms.length > MAX_BUILDER_TERMS) {
                throw filterError('The filter is too complex.');
            }
        }
        return terms;
    }

    function formatBuilderTerm(term) {
        const value = String(term);
        if (!/[\s,"']/.test(value)) return value;
        if (value.includes('"') && value.includes("'")) return value;
        return value.includes('"') ? `'${value}'` : `"${value}"`;
    }

    function builderTermRoundTrips(term) {
        if (typeof term !== 'string') return false;
        try {
            const parsed = parseBuilderTerms(formatBuilderTerm(term));
            return parsed.length === 1 && parsed[0] === term;
        } catch (e) {
            return false;
        }
    }

    function buildFilterAstFromBuilder(includeTerms, excludeTerms, mode) {
        const termNode = value => ({
            type: 'term',
            value,
            valueLower: foldCase(value),
        });
        const combine = (nodes, type) => nodes.reduce(
            (left, node) => (left ? { type, left, right: node } : node),
            null
        );
        let node = combine(
            includeTerms.map(termNode),
            mode === 'any' ? 'or' : 'and'
        );
        excludeTerms.forEach(term => {
            const negated = { type: 'not', expr: termNode(term) };
            node = node ? { type: 'and', left: node, right: negated } : negated;
        });
        return node;
    }

    function flattenTermTree(node, type) {
        if (node.type === type) {
            const left = flattenTermTree(node.left, type);
            const right = flattenTermTree(node.right, type);
            if (!left || !right) return null;
            return left.concat(right);
        }
        return node.type === 'term' ? [node.value] : null;
    }

    function flattenAndNode(node) {
        if (node.type === 'and') {
            return flattenAndNode(node.left).concat(flattenAndNode(node.right));
        }
        return [node];
    }

    function filterAstToBuilder(ast) {
        if (!ast) return { include: [], exclude: [], mode: 'all' };
        const representable = terms => terms.every(builderTermRoundTrips);
        if (ast.type === 'or') {
            const terms = flattenTermTree(ast, 'or');
            if (terms) {
                return representable(terms)
                    ? { include: terms, exclude: [], mode: 'any' }
                    : null;
            }
        }
        const includeAll = [];
        const includeAny = [];
        const exclude = [];
        let anyMode = false;
        for (const part of flattenAndNode(ast)) {
            if (part.type === 'term') {
                if (anyMode) return null;
                includeAll.push(part.value);
            } else if (part.type === 'not' && part.expr.type === 'term') {
                exclude.push(part.expr.value);
            } else if (part.type === 'or') {
                const terms = flattenTermTree(part, 'or');
                if (!terms || anyMode || includeAll.length) return null;
                anyMode = true;
                includeAny.push(...terms);
            } else {
                return null;
            }
        }
        const include = anyMode ? includeAny : includeAll;
        if (!representable(include) || !representable(exclude)) return null;
        return {
            include,
            exclude,
            mode: anyMode ? 'any' : 'all',
        };
    }

    function readFilterBuilder() {
        const includeInput = $('logs-filter-include');
        const excludeInput = $('logs-filter-exclude');
        let include;
        let exclude;
        try {
            include = parseBuilderTerms(includeInput.value);
        } catch (err) {
            if (err && err.isFilterError) err.field = includeInput;
            throw err;
        }
        try {
            exclude = parseBuilderTerms(excludeInput.value);
        } catch (err) {
            if (err && err.isFilterError) err.field = excludeInput;
            throw err;
        }
        const mode = $('logs-filter-match').value === 'any' ? 'any' : 'all';
        if (include.length + exclude.length > MAX_BUILDER_TERMS) {
            const err = filterError('The filter is too complex.');
            err.fields = [includeInput, excludeInput];
            throw err;
        }
        const ast = buildFilterAstFromBuilder(include, exclude, mode);
        return ast ? formatFilterNode(ast, null) : '';
    }

    function updateFilterBuilderPreview() {
        const includeInput = $('logs-filter-include');
        const excludeInput = $('logs-filter-exclude');
        const preview = $('logs-filter-preview');
        const error = $('logs-filter-error');
        const apply = $('logs-filter-apply');
        includeInput.removeAttribute('aria-invalid');
        excludeInput.removeAttribute('aria-invalid');
        if (state.builderAdvancedLocked) {
            error.textContent = '';
            error.hidden = true;
            preview.textContent = state.searchAst
                ? formatFilterNode(state.searchAst, null)
                : '';
            apply.disabled = true;
            return null;
        }
        try {
            const query = readFilterBuilder();
            error.textContent = '';
            error.hidden = true;
            preview.textContent = query || 'No filter (clears the Filter field)';
            apply.disabled = false;
            return query;
        } catch (err) {
            if (!err || !err.isFilterError) throw err;
            if (err.field) err.field.setAttribute('aria-invalid', 'true');
            if (Array.isArray(err.fields)) {
                err.fields.forEach(field => {
                    field.setAttribute('aria-invalid', 'true');
                });
            }
            error.textContent = err.message;
            error.hidden = false;
            preview.textContent = '—';
            apply.disabled = true;
            return null;
        }
    }

    function builderFieldHasTerms(input) {
        try {
            return parseBuilderTerms(input).length > 0;
        } catch (err) {
            if (err && err.isFilterError) return true;
            throw err;
        }
    }

    function editFilterBuilder() {
        const hasTerms = builderFieldHasTerms($('logs-filter-include').value)
            || builderFieldHasTerms($('logs-filter-exclude').value);
        const note = $('logs-filter-note');
        if (state.builderStartedAdvanced && !hasTerms) {
            state.builderAdvancedLocked = true;
            if (state.builderLockNote) {
                note.hidden = false;
                note.textContent = state.builderLockNote;
            }
            updateFilterBuilderPreview();
            return;
        }
        if (state.builderAdvancedLocked && !hasTerms) {
            updateFilterBuilderPreview();
            return;
        }
        state.builderAdvancedLocked = false;
        note.hidden = true;
        note.textContent = '';
        updateFilterBuilderPreview();
    }

    function changeFilterBuilderMode() {
        updateFilterBuilderPreview();
    }

    function openFilterBuilder() {
        flushPendingSearch();
        const dialog = $('logs-filter-dialog');
        if (!dialog) return;
        if (typeof dialog.showModal !== 'function') {
            const search = $('logs-search');
            if (search) search.focus();
            return;
        }
        const includeInput = $('logs-filter-include');
        const excludeInput = $('logs-filter-exclude');
        const match = $('logs-filter-match');
        const note = $('logs-filter-note');
        const builder = filterAstToBuilder(state.searchAst);
        const builderTooLarge = Boolean(builder)
            && builder.include.length + builder.exclude.length > MAX_BUILDER_TERMS;
        state.builderAdvancedLocked = !builder || builderTooLarge;
        state.builderStartedAdvanced = state.builderAdvancedLocked;
        state.builderLockNote = '';
        if (builder && !builderTooLarge) {
            includeInput.value = builder.include.map(formatBuilderTerm).join(', ');
            excludeInput.value = builder.exclude.map(formatBuilderTerm).join(', ');
            const currentKey = filterSemanticKey(state.searchAst);
            if (currentKey && currentKey === state.lastBuilderKey
                && builder.include.length <= 1 && state.lastBuilderMode) {
                builder.mode = state.lastBuilderMode;
            }
            match.value = builder.mode;
        } else {
            includeInput.value = '';
            excludeInput.value = '';
            match.value = 'all';
        }
        if (state.searchError) {
            note.hidden = false;
            note.textContent = 'The current filter has an error and is not applied. Build a new filter below or edit the Filter field directly.';
        } else if (!builder) {
            note.hidden = false;
            note.textContent = 'The current filter uses advanced syntax and cannot be edited here. Build a new filter below or edit the Filter field directly.';
        } else if (builderTooLarge) {
            note.hidden = false;
            note.textContent = 'The current filter has too many terms to edit here. Build a new filter below or edit the Filter field directly.';
        } else {
            note.hidden = true;
            note.textContent = '';
        }
        state.builderLockNote = note.textContent;
        updateFilterBuilderPreview();
        if (!dialog.open) dialog.showModal();
        includeInput.focus();
    }

    function closeFilterBuilder() {
        const dialog = $('logs-filter-dialog');
        if (!dialog) return;
        if (typeof dialog.close === 'function' && dialog.open) dialog.close();
    }

    function isPointOutsideDialog(dialog, event) {
        if (!event) return false;
        if (typeof dialog.getBoundingClientRect !== 'function') {
            return event.target === dialog;
        }
        const rect = dialog.getBoundingClientRect();
        if (!rect || (!rect.width && !rect.height)) return event.target === dialog;
        return event.clientX < rect.left || event.clientX > rect.right
            || event.clientY < rect.top || event.clientY > rect.bottom;
    }

    function bindDialogBackdropClose(dialog, onClose) {
        if (!dialog) return;
        let backdropPointerDown = false;
        const remember = event => {
            backdropPointerDown = isPointOutsideDialog(dialog, event);
        };
        dialog.addEventListener('pointerdown', remember);
        dialog.addEventListener('mousedown', remember);
        dialog.addEventListener('click', event => {
            const startedOutside = backdropPointerDown;
            backdropPointerDown = false;
            if (startedOutside && event.target === dialog
                && isPointOutsideDialog(dialog, event)) {
                onClose();
            }
        });
    }

    function clearFilterBuilderFields() {
        state.builderAdvancedLocked = false;
        state.builderStartedAdvanced = false;
        state.builderLockNote = '';
        $('logs-filter-match').value = 'all';
        $('logs-filter-include').value = '';
        $('logs-filter-exclude').value = '';
        const note = $('logs-filter-note');
        note.hidden = true;
        note.textContent = '';
        updateFilterBuilderPreview();
        $('logs-filter-include').focus();
    }

    function applyFilterBuilder(event) {
        if (event && typeof event.preventDefault === 'function') {
            event.preventDefault();
        }
        const query = updateFilterBuilderPreview();
        if (query === null) return;
        const mode = $('logs-filter-match').value === 'any' ? 'any' : 'all';
        const search = $('logs-search');
        search.value = query;
        applySearchQuery(query);
        state.lastBuilderKey = filterSemanticKey(state.searchAst);
        state.lastBuilderMode = state.lastBuilderKey ? mode : '';
        closeFilterBuilder();
        search.focus();
    }

    function collectHighlightTerms(node, negated = false, terms = []) {
        if (!node) return terms;
        if (node.type === 'term') {
            if (!negated) terms.push(node.value);
            return terms;
        }
        if (node.type === 'not') {
            return collectHighlightTerms(node.expr, !negated, terms);
        }
        collectHighlightTerms(node.left, negated, terms);
        return collectHighlightTerms(node.right, negated, terms);
    }

    function searchAstMatches(node, haystack) {
        if (!node) return true;
        if (node.type === 'term') {
            return haystack.some(field => field.includes(node.valueLower));
        }
        if (node.type === 'not') return !searchAstMatches(node.expr, haystack);
        if (node.type === 'and') {
            return searchAstMatches(node.left, haystack)
                && searchAstMatches(node.right, haystack);
        }
        if (node.type === 'or') {
            return searchAstMatches(node.left, haystack)
                || searchAstMatches(node.right, haystack);
        }
        return false;
    }

    function escapeRegExp(value) {
        return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }

    function rebuildHighlightPattern() {
        if (!state.searchTerms.length) {
            state.highlightPattern = null;
            state.highlightLowerTerms = [];
            return;
        }
        const seen = new Set();
        const terms = [];
        state.searchTerms.forEach(term => {
            const key = foldCase(term);
            if (!key || seen.has(key)) return;
            seen.add(key);
            terms.push(key);
        });
        terms.sort((a, b) => b.length - a.length);
        if (!terms.length) {
            state.highlightPattern = null;
            state.highlightLowerTerms = [];
            return;
        }
        try {
            state.highlightPattern = new RegExp(
                terms.map(escapeRegExp).join('|'),
                'gi'
            );
            state.highlightLowerTerms = terms;
        } catch (e) {
            state.highlightPattern = null;
            state.highlightLowerTerms = [];
        }
    }

    function textHasHighlightTerm(value) {
        const lower = foldCase(value);
        for (const term of state.highlightLowerTerms) {
            if (lower.includes(term)) return true;
        }
        return false;
    }

    // Collect the ranges for one cell using the same lowercased matching rules
    // as the search filter, including Unicode lowercase expansions.
    function collectHighlightRanges(value, cellLimit) {
        const ranges = [];
        if (!state.highlightPattern || !value || cellLimit <= 0
            || value.length > MAX_HIGHLIGHT_TEXT) {
            return ranges;
        }
        if (!textHasHighlightTerm(value)) return ranges;
        if (/[^\x00-\x7F]/.test(value)) {
            const lower = foldCase(value);
            const starts = [];
            const ends = [];
            let offset = 0;
            for (const ch of value) {
                const chunkLength = foldCase(ch).length;
                for (let i = 0; i < chunkLength; i += 1) {
                    starts.push(offset);
                    ends.push(offset + ch.length);
                }
                offset += ch.length;
            }
            while (starts.length < lower.length) {
                starts.push(value.length);
                ends.push(value.length);
            }
            let lowerPos = 0;
            let lastOriginal = 0;
            while (ranges.length < cellLimit && lowerPos < lower.length) {
                let bestIndex = -1;
                let bestTerm = '';
                for (const term of state.highlightLowerTerms) {
                    if (!term) continue;
                    const matchIndex = lower.indexOf(term, lowerPos);
                    if (matchIndex === -1) continue;
                    if (bestIndex === -1 || matchIndex < bestIndex) {
                        bestIndex = matchIndex;
                        bestTerm = term;
                    }
                }
                if (bestIndex === -1) break;
                const start = starts[Math.min(bestIndex, starts.length - 1)];
                const end = ends[Math.min(
                    bestIndex + bestTerm.length - 1, ends.length - 1
                )];
                if (end <= lastOriginal || start < lastOriginal) {
                    lowerPos = bestIndex + 1;
                    continue;
                }
                lowerPos = bestIndex + bestTerm.length;
                ranges.push({ start, end });
                lastOriginal = end;
            }
            return ranges;
        }
        const pattern = state.highlightPattern;
        pattern.lastIndex = 0;
        let match;
        while (ranges.length < cellLimit
            && (match = pattern.exec(value)) !== null) {
            ranges.push({
                start: match.index,
                end: match.index + match[0].length,
            });
        }
        pattern.lastIndex = 0;
        return ranges;
    }

    function collectEntryHighlightRanges(entry, totalLimit) {
        const limit = totalLimit === undefined
            ? MAX_HIGHLIGHT_ROW_MARKS
            : totalLimit;
        const byField = [[], [], [], []];
        if (!state.highlightPattern || limit <= 0) return byField;
        const fields = [entry.level, entry.logger, entry.message, entry.exc];
        let used = 0;
        for (let i = 0; i < fields.length; i += 1) {
            const remaining = Math.min(MAX_HIGHLIGHT_MARKS, limit - used);
            if (remaining <= 0) break;
            const value = String(fields[i] || '');
            if (!value || value.length > MAX_HIGHLIGHT_TEXT) continue;
            const ranges = collectHighlightRanges(value, remaining);
            byField[i] = ranges;
            used += ranges.length;
        }
        return byField;
    }

    function countEntryHighlights(byField) {
        let total = 0;
        for (const ranges of byField) total += ranges.length;
        return total;
    }

    function appendHighlightedRanges(parent, text, ranges) {
        const value = String(text || '');
        if (!ranges || !ranges.length || state.highlightBudget <= 0) {
            parent.textContent = value;
            return;
        }
        const limit = Math.min(
            ranges.length, MAX_HIGHLIGHT_MARKS, state.highlightBudget
        );
        let last = 0;
        for (let i = 0; i < limit; i += 1) {
            const range = ranges[i];
            if (range.start > last) {
                parent.appendChild(
                    document.createTextNode(value.slice(last, range.start))
                );
            }
            const mark = document.createElement('mark');
            mark.className = 'log-match';
            mark.textContent = value.slice(range.start, range.end);
            parent.appendChild(mark);
            state.highlightBudget -= 1;
            last = range.end;
        }
        if (last < value.length) {
            parent.appendChild(document.createTextNode(value.slice(last)));
        }
    }

    function entryMatches(entry) {
        if (state.filterLevel && levelRank(entry.level) < levelRank(state.filterLevel)) {
            return false;
        }
        if (!state.searchAst) return true;
        const fields = [entry.level, entry.logger, entry.message, entry.exc]
            .map(value => foldCase(value));
        return searchAstMatches(state.searchAst, fields);
    }

    function filteredEntries() {
        return state.entries.filter(entryMatches);
    }

    function filterActive() {
        return Boolean(state.filterLevel || state.searchAst || state.searchError);
    }

    function activeFilterSummary() {
        const parts = [];
        if (state.filterLevel) parts.push(`Level ${state.filterLevel}+`);
        if (state.searchAst) {
            parts.push(`Search: ${formatFilterNode(state.searchAst, null)}`);
        }
        return parts.length ? `Filter: ${parts.join(' · ')}` : '';
    }

    function entryToText(entry) {
        const head = `${entry.time || ''} [${entry.level || ''}] ${entry.logger || ''}: ${entry.message || ''}`;
        return entry.exc ? `${head}\n${entry.exc}` : head;
    }

    function exportText(entries) {
        return entries.map(entryToText).join('\n') + (entries.length ? '\n' : '');
    }

    function clearActionStatus() {
        if (state.actionStatusTimer !== null) {
            clearTimeout(state.actionStatusTimer);
            state.actionStatusTimer = null;
        }
        state.actionStatus = '';
        state.actionStatusKind = '';
    }

    function clearViewActionStatus() {
        if (state.actionStatus.startsWith('View cleared locally')
            || state.actionStatus.startsWith('The view is already empty')) {
            clearActionStatus();
        }
    }

    function setActionStatus(message, kind) {
        clearActionStatus();
        state.actionStatus = message || '';
        state.actionStatusKind = kind || '';
        if (message) {
            state.actionStatusTimer = setTimeout(() => {
                state.actionStatusTimer = null;
                state.actionStatus = '';
                state.actionStatusKind = '';
                setMeta();
            }, ACTION_STATUS_MS);
        }
        setMeta();
    }

    function updateToolbarState() {
        const copy = $('logs-copy');
        const download = $('logs-download');
        const reset = $('logs-reset-filters');
        const empty = state.visibleCount === 0;
        if (copy) copy.disabled = empty;
        if (download) download.disabled = empty;
        if (reset) reset.hidden = !filterActive();
    }

    function updateNewIndicator() {
        const button = $('logs-new');
        if (!button) return;
        const count = state.unseenCount;
        button.hidden = count <= 0;
        button.textContent = count === 1 ? '1 new entry' : `${count} new entries`;
        button.setAttribute(
            'aria-label',
            count === 1
                ? 'Jump to the 1 new log entry and enable autoscroll'
                : `Jump to the ${count} new log entries and enable autoscroll`
        );
    }

    function recountUnseen() {
        if (state.follow) {
            state.unseenCount = 0;
            state.unseenSeqs.clear();
            return;
        }
        let count = 0;
        for (const entry of state.entries) {
            if (state.unseenSeqs.has(String(entry.seq)) && entryMatches(entry)) {
                count += 1;
            }
        }
        state.unseenCount = count;
    }

    function setFollow(follow) {
        state.follow = Boolean(follow);
        const checkbox = $('logs-follow');
        if (checkbox) checkbox.checked = state.follow;
        if (state.follow) {
            state.unseenCount = 0;
            state.unseenSeqs.clear();
            updateNewIndicator();
            scrollToBottom();
        }
    }

    function resetFilterState() {
        clearSearchTimer();
        state.filterLevel = '';
        state.query = '';
        state.searchAst = null;
        state.searchTerms = [];
        state.searchError = '';
        state.builderAdvancedLocked = false;
        state.lastBuilderKey = '';
        state.lastBuilderMode = '';
        const level = $('logs-level');
        if (level) level.value = '';
        const search = $('logs-search');
        if (search) {
            search.value = '';
            search.removeAttribute('aria-invalid');
        }
        rebuildHighlightPattern();
        updateToolbarState();
    }

    function clearSearchTimer() {
        if (state.searchTimer !== null) {
            clearTimeout(state.searchTimer);
            state.searchTimer = null;
        }
    }

    function flushPendingSearch() {
        clearSearchTimer();
        const search = $('logs-search');
        if (!search) return;
        applySearchQuery(search.value);
    }

    function resetFilters() {
        resetFilterState();
        renderAll();
        const search = $('logs-search');
        if (search) search.focus();
    }

    function applySearchQuery(rawQuery) {
        const query = String(rawQuery || '').trim();
        const search = $('logs-search');
        if (query === state.query) return true;
        let searchAst = null;
        let searchTerms = [];
        if (query) {
            try {
                searchAst = parseFilterQuery(query);
                searchTerms = collectHighlightTerms(searchAst);
            } catch (err) {
                if (!err || !err.isFilterError) throw err;
                state.query = query;
                state.searchError = err.message;
                search.setAttribute('aria-invalid', 'true');
                updateToolbarState();
                setMeta();
                return false;
            }
        }
        state.query = query;
        state.searchAst = searchAst;
        state.searchTerms = searchTerms;
        state.searchError = '';
        const newKey = filterSemanticKey(searchAst);
        if (newKey !== state.lastBuilderKey) {
            state.lastBuilderKey = '';
            state.lastBuilderMode = '';
        }
        search.removeAttribute('aria-invalid');
        rebuildHighlightPattern();
        renderAll();
        return true;
    }

    function clearView() {
        const hadEntries = state.entries.length > 0;
        const wasClearedLocally = state.clearedLocally;
        const actuallyClear = hadEntries || wasClearedLocally || state.clearOccurred;
        if (actuallyClear) {
            state.clearEpoch += 1;
            state.clearRequestedAt = Date.now();
            state.clearBoundaryAfter = serverTimeForClient(state.clearRequestedAt);
            state.clearEpochFailed = 0;
            state.clearRecovery = null;
            state.clearOccurred = true;
            clearPollTimer();
            abortPollRequest();
        }
        state.entries = [];
        state.visibleCount = 0;
        state.unseenCount = 0;
        state.unseenSeqs.clear();
        state.notice = '';
        state.clearedLocally = actuallyClear;
        updateNewIndicator();
        renderAll();
        if (hadEntries) {
            setActionStatus(
                `View cleared locally; the server buffer is unchanged (${state.serverBuffered} entries).`,
                'success'
            );
        } else {
            setActionStatus(
                'The view is already empty; the server buffer is unchanged.',
                'warning'
            );
        }
        if (actuallyClear) startClearSync();
    }

    async function copyVisibleLogs() {
        flushPendingSearch();
        const sessionAtStart = state.session;
        const clearEpochAtStart = state.clearEpoch;
        const stillCurrent = () => state.session === sessionAtStart
            && state.viewActive
            && state.clearEpoch === clearEpochAtStart;
        const entries = filteredEntries();
        if (!entries.length) {
            setActionStatus('Nothing to copy; no log entries match the current filter.', 'warning');
            return;
        }
        const text = exportText(entries);
        let copied = false;
        try {
            if (typeof navigator !== 'undefined'
                && navigator.clipboard
                && typeof navigator.clipboard.writeText === 'function') {
                await navigator.clipboard.writeText(text);
                if (!stillCurrent()) return;
                copied = true;
            }
        } catch (e) {
            copied = false;
        }
        if (!stillCurrent()) return;
        if (!copied) {
            const active = typeof document.activeElement !== 'undefined'
                ? document.activeElement
                : null;
            let area = null;
            try {
                area = document.createElement('textarea');
                area.value = text;
                area.setAttribute('readonly', '');
                area.style.position = 'fixed';
                area.style.opacity = '0';
                document.body.appendChild(area);
                if (typeof area.select === 'function') area.select();
                copied = typeof document.execCommand === 'function'
                    && document.execCommand('copy') === true;
            } catch (e) {
                copied = false;
            } finally {
                if (area) area.remove();
                if (active && typeof active.focus === 'function') active.focus();
            }
        }
        if (!stillCurrent()) return;
        if (copied) {
            const noun = entries.length === 1 ? 'entry' : 'entries';
            setActionStatus(`Copied ${entries.length} log ${noun} to the clipboard.`, 'success');
        } else {
            setActionStatus('Copy failed; use Download instead.', 'error');
        }
    }

    function downloadVisibleLogs() {
        flushPendingSearch();
        const entries = filteredEntries();
        if (!entries.length) {
            setActionStatus('Nothing to download; no log entries match the current filter.', 'warning');
            return;
        }
        const text = exportText(entries);
        const now = new Date();
        const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
        const filename = `pypowerwall-logs-${stamp}.txt`;
        let downloaded = false;
        let link = null;
        let objectUrl = null;
        try {
            if (typeof Blob !== 'undefined'
                && typeof URL !== 'undefined'
                && typeof URL.createObjectURL === 'function') {
                const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
                objectUrl = URL.createObjectURL(blob);
                link = document.createElement('a');
                link.href = objectUrl;
                link.download = filename;
                link.style.display = 'none';
                document.body.appendChild(link);
                if (typeof link.click === 'function') {
                    link.click();
                    downloaded = true;
                }
            }
        } catch (e) {
            downloaded = false;
        } finally {
            if (link) link.remove();
            if (objectUrl && typeof URL !== 'undefined'
                && typeof URL.revokeObjectURL === 'function') {
                setTimeout(() => URL.revokeObjectURL(objectUrl), 0);
            }
        }
        if (downloaded) {
            const noun = entries.length === 1 ? 'entry' : 'entries';
            setActionStatus(`Downloaded ${entries.length} log ${noun} as ${filename}.`, 'success');
        } else {
            setActionStatus('Download is not available in this browser.', 'error');
        }
    }

    function setConnection(kind, text) {
        const pill = $('logs-connection');
        if (pill.dataset.state !== kind) pill.dataset.state = kind;
        if (pill.textContent !== text) pill.textContent = text;
    }

    function setError(message) {
        const box = $('logs-error');
        if (message) {
            if (box.textContent !== message) box.textContent = message;
            if (box.hidden) box.hidden = false;
        } else {
            if (box.textContent) box.textContent = '';
            if (!box.hidden) box.hidden = true;
        }
    }

    function setMeta() {
        const meta = $('logs-meta');
        const parts = [
            { text: `Worker PID ${state.pid === null ? '—' : state.pid}` },
            { text: `${state.visibleCount} shown of ${state.entries.length} loaded` },
            { text: `Server buffer ${state.serverBuffered}/${state.bufferSize || '—'}` },
        ];
        const summary = activeFilterSummary();
        if (summary) parts.push({ text: summary, cls: 'meta-filter' });
        if (state.searchError) {
            parts.push({
                text: `Search error: ${state.searchError} The filter was not applied.`,
                cls: 'meta-filter-error',
            });
        }
        if (state.notice) parts.push({ text: state.notice, cls: 'meta-warning' });
        if (state.actionStatus) {
            parts.push({
                text: state.actionStatus,
                cls: `meta-action ${state.actionStatusKind || ''}`.trim(),
            });
        }
        const signature = parts
            .map(part => `${part.cls || ''}:${part.text}`)
            .join('|');
        if (meta.dataset.signature === signature) return;
        meta.dataset.signature = signature;
        meta.textContent = '';
        parts.forEach(part => {
            const span = document.createElement('span');
            if (part.cls) span.className = part.cls;
            span.textContent = part.text;
            meta.appendChild(span);
        });
    }

    function scrollToBottom() {
        const list = $('logs-list');
        list.scrollTop = list.scrollHeight;
    }

    function makeRow(entry, allowHighlight = true, preparedRanges = null) {
        const row = document.createElement('tr');
        row.className = `log-row level-${String(entry.level || '').toLowerCase()}`;
        row.dataset.seq = String(entry.seq);
        row._logEntry = entry;
        const highlight = Boolean(allowHighlight && state.highlightPattern);
        const rangesByField = highlight
            ? (preparedRanges || collectEntryHighlightRanges(
                entry,
                Math.min(MAX_HIGHLIGHT_ROW_MARKS, state.highlightBudget)
            ))
            : null;

        const time = document.createElement('td');
        time.className = 'log-time';
        time.textContent = formatTime(entry.time);
        time.title = entry.time || '';

        const level = document.createElement('td');
        level.className = 'log-level';
        appendHighlightedRanges(
            level, entry.level || '', rangesByField ? rangesByField[0] : null
        );

        const logger = document.createElement('td');
        logger.className = 'log-logger';
        appendHighlightedRanges(
            logger, entry.logger || '', rangesByField ? rangesByField[1] : null
        );
        logger.title = entry.logger || '';

        const message = document.createElement('td');
        message.className = 'log-message';
        appendHighlightedRanges(
            message, entry.message || '', rangesByField ? rangesByField[2] : null
        );
        if (entry.exc) {
            const exc = document.createElement('pre');
            exc.className = 'log-exc';
            appendHighlightedRanges(
                exc, entry.exc, rangesByField ? rangesByField[3] : null
            );
            message.appendChild(exc);
        }

        row.append(time, level, logger, message);
        return row;
    }

    function rowHasMarks(row) {
        return Boolean(
            row && row.querySelectorAll
            && row.querySelectorAll('.log-match').length > 0
        );
    }

    function rowInDom(row) {
        return Boolean(row && (row.parentNode || row.parent));
    }

    function reclaimHighlights(target) {
        if (state.highlightBudget >= target) return;
        while (state.highlightBudget < target && state.markedRows.length) {
            const row = state.markedRows.shift();
            if (!rowInDom(row) || !row.querySelectorAll
                || typeof row.replaceWith !== 'function') {
                continue;
            }
            const markCount = row.querySelectorAll('.log-match').length;
            if (!markCount || !row._logEntry) continue;
            const replacement = makeRow(row._logEntry, false);
            row.replaceWith(replacement);
            state.reclaimedRows.push(replacement);
            state.highlightBudget = Math.min(
                MAX_HIGHLIGHT_MARKS_TOTAL,
                state.highlightBudget + markCount
            );
        }
    }

    function refillReclaimedRows() {
        if (!state.highlightPattern) {
            state.reclaimedRows = [];
            return;
        }
        while (state.highlightBudget > 0 && state.reclaimedRows.length) {
            const row = state.reclaimedRows.pop();
            if (!rowInDom(row) || !row._logEntry) continue;
            const replacement = makeRow(row._logEntry);
            row.replaceWith(replacement);
            if (rowHasMarks(replacement)) {
                state.markedRows.unshift(replacement);
            }
        }
    }

    function emptyMessage() {
        if (!state.entries.length) {
            if (state.clearedLocally) {
                return `View cleared locally. New log entries will appear here; the server buffer is unchanged (${state.serverBuffered} entries).`;
            }
            return 'No log entries yet.';
        }
        return 'No log entries match the current filter.';
    }

    // ---------------------------------------------------------------- rendering
    function renderAll() {
        const rows = $('logs-rows');
        rows.textContent = '';
        state.highlightBudget = MAX_HIGHLIGHT_MARKS_TOTAL;
        state.markedRows = [];
        state.reclaimedRows = [];
        const fragment = document.createDocumentFragment();
        const visibleEntries = state.entries.filter(entryMatches);
        const rowNodes = [];
        for (let i = visibleEntries.length - 1; i >= 0; i -= 1) {
            rowNodes.push(makeRow(visibleEntries[i]));
        }
        for (let i = rowNodes.length - 1; i >= 0; i -= 1) {
            fragment.appendChild(rowNodes[i]);
        }
        state.markedRows = rowNodes.filter(rowHasMarks).reverse();
        const visible = visibleEntries.length;
        if (!visible) {
            const emptyRow = document.createElement('tr');
            emptyRow.className = 'logs-empty-row';
            emptyRow.id = 'logs-empty';
            const cell = document.createElement('td');
            cell.colSpan = 4;
            cell.textContent = emptyMessage();
            emptyRow.appendChild(cell);
            fragment.appendChild(emptyRow);
        }
        rows.appendChild(fragment);
        state.visibleCount = visible;
        if (state.follow) {
            state.unseenCount = 0;
            state.unseenSeqs.clear();
        } else {
            let unseen = 0;
            for (const entry of visibleEntries) {
                if (state.unseenSeqs.has(String(entry.seq))) unseen += 1;
            }
            state.unseenCount = Math.min(unseen, visible);
        }
        updateNewIndicator();
        updateToolbarState();
        setMeta();
        if (state.follow && visible) scrollToBottom();
    }

    function appendEntries(entries) {
        const rows = $('logs-rows');
        const empty = $('logs-empty');
        const fragment = document.createDocumentFragment();
        const matching = entries.filter(entryMatches);
        const rowNodes = [];
        const newMarkedRows = [];
        for (let i = matching.length - 1; i >= 0; i -= 1) {
            let prepared = null;
            const canHighlight = Boolean(
                state.highlightPattern
                && (state.highlightBudget > 0 || state.markedRows.length > 0)
            );
            if (canHighlight) {
                prepared = collectEntryHighlightRanges(matching[i]);
                const needed = countEntryHighlights(prepared);
                if (needed > state.highlightBudget && state.markedRows.length) {
                    reclaimHighlights(needed);
                }
            }
            const row = makeRow(matching[i], true, prepared);
            if (state.highlightPattern && rowHasMarks(row)) {
                newMarkedRows.push(row);
            }
            rowNodes.push(row);
        }
        for (let i = rowNodes.length - 1; i >= 0; i -= 1) {
            fragment.appendChild(rowNodes[i]);
        }
        const added = matching.length;
        if (!added) {
            if (empty) {
                const cell = empty.querySelector('td');
                if (cell) cell.textContent = emptyMessage();
            }
            updateToolbarState();
            setMeta();
            return;
        }
        if (empty) empty.remove();
        rows.appendChild(fragment);
        for (let i = newMarkedRows.length - 1; i >= 0; i -= 1) {
            state.markedRows.push(newMarkedRows[i]);
        }
        refillReclaimedRows();
        state.visibleCount += added;
        if (state.follow) {
            state.unseenCount = 0;
            state.unseenSeqs.clear();
        } else {
            for (const entry of matching) {
                state.unseenSeqs.add(String(entry.seq));
            }
            state.unseenCount += added;
        }
        // Update the meta line before scrolling: if extra status/notices grow
        // .logs-meta, the maximum scroll offset changes and a scroll queued
        // before setMeta() would otherwise disable autoscroll.
        updateToolbarState();
        setMeta();
        updateNewIndicator();
        if (state.follow) scrollToBottom();
    }

    function removeRowsBySeq(entries) {
        if (!entries.length) return;
        const rows = $('logs-rows');
        const seqs = new Set(entries.map(entry => String(entry.seq)));
        for (const entry of entries) {
            state.unseenSeqs.delete(String(entry.seq));
        }
        const removedRows = [];
        for (const row of Array.from(rows.children)) {
            const seq = row.dataset && row.dataset.seq;
            if (seq && seqs.has(seq)) {
                const removedMarks = row.querySelectorAll
                    ? row.querySelectorAll('.log-match').length
                    : 0;
                state.highlightBudget = Math.min(
                    MAX_HIGHLIGHT_MARKS_TOTAL,
                    state.highlightBudget + removedMarks
                );
                removedRows.push(row);
                row.remove();
                if (state.visibleCount > 0) state.visibleCount -= 1;
                if (seqs.has(seq)) {
                    state.unseenSeqs.delete(seq);
                }
            }
        }
        if (removedRows.length) {
            const removed = new Set(removedRows);
            if (state.markedRows.length) {
                state.markedRows = state.markedRows.filter(row => !removed.has(row));
            }
            if (state.reclaimedRows.length) {
                state.reclaimedRows = state.reclaimedRows
                    .filter(row => !removed.has(row));
            }
        }
    }

    function entryTimeMs(entry) {
        const stamp = Date.parse(String((entry && entry.time) || ''));
        return Number.isFinite(stamp) ? stamp : 0;
    }

    function matchesClearRecovery(entry, recovery) {
        if (!recovery) return true;
        const seq = Number(entry && entry.seq);
        if (Number.isFinite(seq) && seq > recovery.throughSeq) return true;
        return recovery.after > 0 && entryTimeMs(entry) >= recovery.after;
    }

    function ingest(data) {
        const changedProcess = state.processId !== null
            && data.process_id !== state.processId;
        const replace = state.since === null || data.reset || changedProcess;
        state.processId = data.process_id;
        state.pid = data.pid;
        state.serverBuffered = data.buffered || 0;
        state.bufferSize = data.buffer_size || 0;

        if (data.dropped && data.dropped > 0) {
            const noun = data.dropped === 1 ? 'entry was' : 'entries were';
            state.notice = `${data.dropped} older log ${noun} dropped from the buffer.`;
        } else if (changedProcess) {
            state.notice = 'Server process changed; this view now follows the current process.';
        } else if (data.reset && state.since !== null) {
            state.notice = 'Log buffer reset; this view was refreshed.';
        } else {
            state.notice = '';
        }

        if (replace) {
            const wasCleared = state.clearedLocally;
            const clearedProcessChange = changedProcess && state.clearOccurred;
            let entries = data.entries || [];
            if (clearedProcessChange) {
                const after = state.clearBoundaryAfter
                    || serverTimeForClient(state.clearRequestedAt);
                entries = entries.filter(
                    entry => entryTimeMs(entry) >= after
                );
            }
            if (state.clearRecovery) {
                entries = entries.filter(
                    entry => matchesClearRecovery(entry, state.clearRecovery)
                );
            }
            state.entries = entries.slice(-MAX_ENTRIES);
            state.since = data.next_seq;
            state.clearedLocally = Boolean(
                changedProcess && state.clearOccurred && !state.entries.length
            );
            state.unseenSeqs.clear();
            if (state.clearRecovery && typeof data.next_seq === 'number'
                && data.next_seq >= state.clearRecovery.throughSeq) {
                state.clearRecovery = null;
            }
            if (wasCleared) clearActionStatus();
            else if (state.entries.length) clearViewActionStatus();
            renderAll();
            return;
        }

        let incoming = data.entries || [];
        if (state.clearRecovery) {
            incoming = incoming.filter(
                entry => matchesClearRecovery(entry, state.clearRecovery)
            );
        }
        const lastSeq = state.entries.length
            ? state.entries[state.entries.length - 1].seq
            : 0;
        const fresh = incoming.filter(entry => entry.seq > lastSeq);
        if (fresh.length) {
            const wasCleared = state.clearedLocally;
            state.entries = state.entries.concat(fresh);
            state.clearedLocally = false;
            if (wasCleared) clearActionStatus();
            else clearViewActionStatus();
        }
        state.since = data.next_seq;
        if (state.clearRecovery && typeof data.next_seq === 'number'
            && data.next_seq >= state.clearRecovery.throughSeq) {
            state.clearRecovery = null;
        }
        const overflow = state.entries.length - MAX_ENTRIES;
        let evicted = [];
        if (overflow > 0) {
            evicted = state.entries.splice(0, overflow);
            for (const entry of evicted) {
                state.unseenSeqs.delete(String(entry.seq));
            }
            removeRowsBySeq(evicted);
        }
        if (fresh.length) {
            // A larger-than-limit incremental batch must append only the rows
            // that survived the MAX_ENTRIES trim above.
            const retained = fresh.length > MAX_ENTRIES
                ? fresh.slice(-MAX_ENTRIES)
                : fresh;
            appendEntries(retained);
        } else {
            setMeta();
        }
        if (evicted.length) {
            recountUnseen();
            updateNewIndicator();
        }
        if (state.visibleCount === 0 && !$('logs-empty')) {
            renderAll();
        }
    }

    function discardPollEntries(data) {
        const changedProcess = state.processId !== null
            && data.process_id !== state.processId;
        if (state.clearSyncEpoch === state.clearEpoch) {
            // A post-clear cursor sync already established this view's
            // boundary. Ignore all metadata/status from older in-flight polls.
            return;
        }
        if (changedProcess) {
            // While a clear boundary is still pending/failed, a discarded
            // changed-process poll must not move process or cursor: that
            // would make the recovery poll skip post-clear entries.
            return;
        }
        if (!data.reset && !(data.dropped > 0)) {
            // An ordinary stale poll carries no newer metadata than the
            // clear-sync boundary; keep its buffer count/status intact.
            return;
        }
        const hadSince = state.since !== null;
        state.pid = data.pid;
        state.serverBuffered = data.buffered || 0;
        state.bufferSize = data.buffer_size || 0;
        if (data.dropped && data.dropped > 0) {
            const noun = data.dropped === 1 ? 'entry was' : 'entries were';
            state.notice = `${data.dropped} older log ${noun} dropped from the buffer.`;
        } else if (data.reset && hadSince) {
            state.notice = 'Log buffer reset; existing entries were not restored to the cleared view.';
        }
        clearActionStatus();
        if (state.clearedLocally || !$('logs-empty')) renderAll();
        else setMeta();
    }

    function finishDiscardedPoll(data) {
        discardPollEntries(data);
        if (state.clearSyncEpoch !== state.clearEpoch) return;
        setError('');
        if (state.paused) {
            setConnection('paused', 'Paused');
        } else {
            setConnection('ok', 'Live');
            if (!state.clearSyncActive) schedulePoll(POLL_MS);
        }
    }

    // ---------------------------------------------------------------- polling
    function clearPollTimer() {
        if (state.pollTimer !== null) {
            clearTimeout(state.pollTimer);
            state.pollTimer = null;
        }
    }

    function abortPollRequest() {
        const controller = state.pollAbort;
        state.pollAbort = null;
        state.pollRequest += 1;
        state.loading = false;
        if (controller && typeof controller.abort === 'function') {
            try {
                controller.abort();
            } catch (e) { /* ignore */ }
        }
    }

    function schedulePoll(delay) {
        clearPollTimer();
        if (!state.token || state.paused || document.hidden || !state.viewActive) return;
        if (delay === 0 && state.clearSyncActive) {
            state.clearSyncResumeNow = true;
        }
        state.pollTimer = setTimeout(poll, delay === undefined ? POLL_MS : delay);
    }

    function applyClearBoundary(data) {
        const changedProcess = state.processId !== null
            && data.process_id !== state.processId;
        const previousSince = typeof state.since === 'number' ? state.since : null;
        const nextSeq = typeof data.next_seq === 'number' ? data.next_seq : 0;
        state.pid = data.pid;
        state.serverBuffered = data.buffered || 0;
        state.bufferSize = data.buffer_size || 0;
        state.processId = data.process_id;
        state.clearBoundaryAfter = serverTimeForClient(state.clearRequestedAt);
        if (changedProcess) {
            // Old cursor belongs to another worker/process; fetch the new
            // worker's snapshot from scratch and filter it by server time.
            state.since = null;
            state.clearRecovery = {
                after: state.clearBoundaryAfter,
                throughSeq: nextSeq,
            };
        } else if (previousSince !== null && nextSeq > previousSince) {
            // Entries may have been logged between the clear click and this
            // sync response. Keep the pre-clear cursor for one recovery poll
            // and let matchesClearRecovery() admit only post-clear entries.
            state.since = previousSince;
            state.clearRecovery = {
                after: state.clearBoundaryAfter,
                throughSeq: nextSeq,
            };
        } else {
            state.clearRecovery = null;
            state.since = nextSeq;
        }
        state.clearEpochFailed = 0;
        if (changedProcess) {
            state.notice = 'Server process changed; this view now follows the current process.';
        } else {
            state.notice = '';
        }
        if (state.actionStatus.startsWith('View cleared locally')) {
            setActionStatus(
                `View cleared locally; the server buffer is unchanged (${state.serverBuffered} entries).`,
                'success'
            );
        }
        if (state.clearedLocally || !$('logs-empty')) renderAll();
        else setMeta();
    }

    function startClearSync() {
        if (state.clearSyncActive) return;
        if (state.clearSyncEpoch === state.clearEpoch) return;
        if (!state.token || !state.viewActive) return;
        state.clearSyncActive = true;
        runClearSync();
    }

    async function runClearSync() {
        const tokenAtStart = state.token;
        const sessionAtStart = state.session;
        const sharedAtStart = sharedSnapshot();
        const epochAtStart = state.clearEpoch;
        let data;
        try {
            data = await requestLogs(tokenAtStart, CURSOR_SYNC_SINCE, 1, null);
        } catch (err) {
            if (state.session !== sessionAtStart || !state.viewActive) return;
            state.clearSyncActive = false;
            state.clearSyncResumeNow = false;
            if (epochAtStart !== state.clearEpoch) {
                startClearSync();
                return;
            }
            state.clearEpochFailed = state.clearEpoch;
            if (state.paused) {
                setError(`Connection problem: ${err.message}. Paused; resume to retry.`);
                setConnection('paused', 'Paused');
            } else {
                setError(`Connection problem: ${err.message}. Retrying…`);
                setConnection('error', 'Disconnected');
                schedulePoll(RETRY_MS);
            }
            return;
        }
        if (state.session !== sessionAtStart || !state.viewActive) return;
        if (data.unauthorized) {
            state.clearSyncActive = false;
            state.clearSyncResumeNow = false;
            if (state.paused) {
                setError('');
                setConnection('paused', 'Paused');
                return;
            }
            await lock(
                'Your logs token was rejected (the server may have restarted). Enter the current logs token.',
                rejectionLockOptions(tokenAtStart, sharedAtStart)
            );
            return;
        }
        state.clearSyncActive = false;
        if (epochAtStart === state.clearEpoch) {
            applyClearBoundary(data);
            state.clearSyncEpoch = epochAtStart;
            setError('');
            if (state.paused) {
                setConnection('paused', 'Paused');
            } else {
                setConnection('ok', 'Live');
            }
        }
        if (state.clearSyncEpoch !== state.clearEpoch) {
            // A newer Clear superseded this request; establish its boundary.
            startClearSync();
            return;
        }
        let delay = POLL_MS;
        if (state.clearSyncResumeNow) {
            delay = 0;
            state.clearSyncResumeNow = false;
        }
        if (!state.paused && !document.hidden && state.token && state.viewActive) {
            schedulePoll(delay);
        }
    }

    async function poll() {
        state.pollTimer = null;
        if (!state.token || state.paused || document.hidden || !state.viewActive) return;
        if (state.clearSyncActive) {
            state.clearSyncResumeNow = true;
            return;
        }
        if (state.clearSyncEpoch !== state.clearEpoch) {
            state.clearSyncResumeNow = true;
            startClearSync();
            return;
        }
        if (state.loading) {
            schedulePoll(POLL_MS);
            return;
        }
        const tokenAtStart = state.token;
        const sessionAtStart = state.session;
        const sharedAtStart = sharedSnapshot();
        const clearEpochAtStart = state.clearEpoch;
        const requestId = ++state.pollRequest;
        const controller = new AbortController();
        state.pollAbort = controller;
        state.loading = true;
        try {
            const data = await requestLogs(
                tokenAtStart, state.since, POLL_LIMIT, state.processId, controller
            );
            // A logout or new login invalidates this poll completely, even if
            // the same token was entered again before the response arrived.
            if (state.session !== sessionAtStart || !state.viewActive) return;
            if (data.unauthorized) {
                if (state.paused) {
                    setError('');
                    return;
                }
                await lock(
                    'Your logs token was rejected (the server may have restarted). Enter the current logs token.',
                    rejectionLockOptions(tokenAtStart, sharedAtStart)
                );
                return;
            }
            if (state.clearEpoch !== clearEpochAtStart) {
                finishDiscardedPoll(data);
                return;
            }
            // Paused while the request was in flight: ignore the batch and
            // leave the cursor untouched so Resume retrieves it.
            if (state.paused) {
                setError('');
                return;
            }
            let latest = data;
            const processChanged = state.processId !== null
                && data.process_id !== state.processId;
            // The API resets on a process_id mismatch. Keep a client fallback
            // for older responses: a new process starts at sequence 1, so if
            // the old cursor still fits, reload the full snapshot.
            if (processChanged && state.since !== null && !data.reset) {
                latest = await requestLogs(
                    tokenAtStart, null, INITIAL_LIMIT, null, controller
                );
                if (state.session !== sessionAtStart || !state.viewActive) return;
                if (latest.unauthorized) {
                    if (state.paused) return;
                    await lock(
                        'Your logs token was rejected (the server may have restarted). Enter the current logs token.',
                        rejectionLockOptions(tokenAtStart, sharedAtStart)
                    );
                    return;
                }
                if (state.clearEpoch !== clearEpochAtStart) {
                    finishDiscardedPoll(latest);
                    return;
                }
                if (state.paused) return;
            }
            ingest(latest);
            setError('');
            setConnection('ok', 'Live');
            schedulePoll(POLL_MS);
        } catch (err) {
            if (state.session !== sessionAtStart || !state.viewActive) return;
            if (state.clearEpoch !== clearEpochAtStart) return;
            if (state.paused) {
                setError(`Connection problem: ${err.message}. Paused; resume to retry.`);
                setConnection('paused', 'Paused');
                return;
            }
            setError(`Connection problem: ${err.message}. Retrying…`);
            setConnection('error', 'Disconnected');
            schedulePoll(RETRY_MS);
        } finally {
            // An outdated poll must not clear the loading guard of a newer
            // login session that may already be polling.
            if (state.session === sessionAtStart && state.pollRequest === requestId) {
                state.loading = false;
                state.pollAbort = null;
            }
        }
    }

    // ---------------------------------------------------------------- view / auth
    function setTokenVisibility(visible) {
        const input = $('logs-token');
        input.type = visible ? 'text' : 'password';
        const toggle = $('logs-token-toggle');
        const label = visible ? 'Hide token' : 'Show token';
        toggle.title = label;
        toggle.setAttribute('aria-label', label);
        const eyeOpen = toggle.querySelector('.eye-open');
        const eyeClosed = toggle.querySelector('.eye-closed');
        if (visible) {
            eyeOpen.setAttribute('hidden', '');
            eyeClosed.removeAttribute('hidden');
        } else {
            eyeOpen.removeAttribute('hidden');
            eyeClosed.setAttribute('hidden', '');
        }
    }

    function showGateError(message) {
        const box = $('logs-gate-error');
        if (message) {
            box.textContent = message;
            box.hidden = false;
        } else {
            box.textContent = '';
            box.hidden = true;
        }
    }

    function setConnectButtonBusy(busy) {
        const form = $('logs-token-form');
        const button = form ? form.querySelector('button[type="submit"]') : null;
        if (!button) return;
        if (!button.dataset.idleLabel) button.dataset.idleLabel = button.textContent;
        button.disabled = busy;
        button.textContent = busy ? 'Connecting…' : button.dataset.idleLabel;
    }

    function invalidateConnect() {
        state.connectAttempt += 1;
        state.loginPendingAttempt = 0;
        state.connecting = false;
        state.connectStartedAt = null;
        setConnectButtonBusy(false);
    }

    function connectAttemptCurrent(attemptId, sessionAtStart) {
        return state.connectAttempt === attemptId
            && state.session === sessionAtStart;
    }

    let logoutChannel = null;

    function broadcastLogout(marker) {
        try {
            if (typeof BroadcastChannel !== 'function') return;
            const channel = new BroadcastChannel(`pypowerwall-logs-logout${STORAGE_SUFFIX}`);
            channel.postMessage({ type: 'logout', marker });
            channel.close();
        } catch (e) { /* broadcast unavailable */ }
    }

    function listenLogoutBroadcast() {
        try {
            if (typeof BroadcastChannel !== 'function') return;
            logoutChannel = new BroadcastChannel(`pypowerwall-logs-logout${STORAGE_SUFFIX}`);
            logoutChannel.onmessage = event => {
                const data = event && event.data;
                if (data && data.type === 'logout' && data.marker) {
                    handleLogoutNotification(String(data.marker), true);
                }
            };
        } catch (e) { /* broadcast unavailable */ }
    }

    function logout() {
        const shared = sharedSnapshot();
        const marker = `${Date.now()}:${Math.random().toString(36).slice(2)}`;
        // A localStorage write emits a storage event in the other tabs even
        // when this tab keeps its token only in sessionStorage. BroadcastChannel
        // is a fallback for the rare case where localStorage writes are blocked
        // or fail (e.g. quota/private-mode errors).
        try {
            localStorage.setItem(LOGOUT_KEY, marker);
        } catch (e) { /* storage unavailable */ }
        const result = lock('', {
            expectedToken: shared.token,
            expectedMarker: shared.marker,
        });
        // Broadcast after lock() has moved this tab to the gate; the sender
        // tab's own listener then takes the idle-gate path and cannot queue a
        // second overlapping storage cleanup.
        broadcastLogout(marker);
        return result;
    }

    function closeTokenInfoDialog() {
        const dialog = $('logs-token-info-dialog');
        if (!dialog) return;
        if (typeof dialog.close === 'function') {
            if (dialog.open) dialog.close();
        } else if (dialog.open) {
            dialog.open = false;
            dialog.removeAttribute('open');
        }
    }

    function lock(message, options) {
        clearPollTimer();
        abortPollRequest();
        clearActionStatus();
        closeFilterBuilder();
        closeTokenInfoDialog();
        invalidateConnect();
        state.session += 1;
        state.loading = false;
        state.token = '';
        state.authStartedAt = 0;
        state.authSavedMarker = '';
        state.authLogoutMarker = '';
        state.authRemembered = false;
        state.ownRemovalMarker = '';
        state.viewActive = false;
        state.pid = null;
        state.processId = null;
        state.paused = false;
        state.follow = true;
        state.entries = [];
        state.since = null;
        state.notice = '';
        state.visibleCount = 0;
        state.unseenCount = 0;
        state.unseenSeqs.clear();
        state.clearedLocally = false;
        state.clearEpoch = 0;
        state.clearSyncEpoch = 0;
        state.clearSyncActive = false;
        state.clearSyncResumeNow = false;
        state.clearRequestedAt = 0;
        state.clearBoundaryAfter = 0;
        state.serverClockOffset = 0;
        state.hasServerClock = false;
        state.clearEpochFailed = 0;
        state.clearRecovery = null;
        state.clearOccurred = false;
        state.reclaimedRows = [];
        state.highlightBudget = MAX_HIGHLIGHT_MARKS_TOTAL;
        state.markedRows = [];
        let storageResult;
        if (options && options.preserveSharedStorage) {
            clearTabSessionToken();
            syncRememberCheckbox(true);
        } else {
            storageResult = clearStoredToken(
                false,
                Boolean(options && options.rejected),
                options ? options.expectedToken : undefined,
                options ? options.expectedMarker : undefined
            );
        }
        resetFilterState();
        updateNewIndicator();
        updateToolbarState();
        $('logs-view').hidden = true;
        $('logs-gate').hidden = false;
        $('logs-rows').textContent = '';
        $('logs-list').scrollTop = 0;
        $('logs-follow').checked = true;
        $('logs-pause').textContent = 'Pause';
        $('logs-pause').setAttribute('aria-pressed', 'false');
        setError('');
        setConnection('connecting', 'Connecting…');
        showGateError(message || '');
        $('logs-token').value = '';
        setTokenVisibility(false);
        $('logs-token').focus();
        return storageResult;
    }

    function setPaused(paused) {
        state.paused = paused;
        const button = $('logs-pause');
        button.textContent = paused ? 'Resume' : 'Pause';
        button.setAttribute('aria-pressed', String(paused));
        if (paused) {
            clearPollTimer();
            setError('');
            setConnection('paused', 'Paused');
        } else {
            setError('');
            setConnection('connecting', 'Connecting…');
            schedulePoll(0);
        }
    }

    async function connectWithToken(
        token, fromStored, allowStoredRetry = true, inputBaseline = null
    ) {
        const attemptId = ++state.connectAttempt;
        state.loginPendingAttempt = attemptId;
        let resolveDone;
        const done = new Promise(resolve => { resolveDone = resolve; });
        state.pendingLoginDone = done;
        try {
            const baseline = inputBaseline === null || inputBaseline === undefined
                ? (fromStored ? $('logs-token').value : '')
                : inputBaseline;
            return await connectWithTokenAttempt(
                attemptId, token, fromStored, allowStoredRetry, baseline
            );
        } finally {
            if (state.loginPendingAttempt === attemptId) {
                state.loginPendingAttempt = 0;
            }
            if (state.pendingLoginDone === done) state.pendingLoginDone = null;
            resolveDone();
        }
    }

    async function waitForPendingLogin(attemptId, sessionAtStart) {
        while (state.session === sessionAtStart
            && state.connectAttempt !== attemptId
            && state.loginPendingAttempt !== 0
            && state.loginPendingAttempt === state.connectAttempt
            && state.pendingLoginDone) {
            try {
                await state.pendingLoginDone;
            } catch (e) { /* settle only */ }
        }
    }

    async function connectWithTokenAttempt(
        attemptId, token, fromStored, allowStoredRetry, inputAtStart
    ) {
        showGateError('');
        const sessionAtStart = state.session;
        const connectStartedAt = Date.now();
        const sharedAtStart = sharedSnapshot();
        const logoutMarkerAtStart = storageRaw(LOGOUT_KEY);
        const removedMarkerAtStart = storageRaw(TOKEN_REMOVED_KEY);
        state.connectLogoutMarker = logoutMarkerAtStart;
        state.connectRemovedMarker = removedMarkerAtStart;
        state.connectSharedToken = sharedAtStart.token;
        const typedReplacement = () => fromStored
            && state.connectAttempt === attemptId
            && $('logs-token').value.trim() !== ''
            && $('logs-token').value !== inputAtStart;
        const attemptStillRelevant = () => {
            if (state.session !== sessionAtStart) return false;
            if (state.connectAttempt === attemptId) return true;
            return fromStored
                && state.loginPendingAttempt !== state.connectAttempt;
        };
        let storedAuth = fromStored ? readStoredAuth() : null;
        state.connecting = true;
        state.connectStartedAt = connectStartedAt;
        if (!fromStored) setConnectButtonBusy(true);
        let data;
        try {
            data = await requestLogs(token, null, INITIAL_LIMIT, null);
        } catch (err) {
            if (fromStored && state.connectAttempt !== attemptId) {
                await waitForPendingLogin(attemptId, sessionAtStart);
            }
            if (state.session !== sessionAtStart || !attemptStillRelevant()) {
                return false;
            }
            const rememberBox = $('logs-remember');
            if (isRemembered() && sharedSavedSince(sharedAtStart)) {
                setRememberCheckbox(true, true);
            } else if (!rememberTouched()) {
                syncRememberCheckbox();
            } else if (isRemembered() && rememberBox && !rememberBox.checked) {
                await clearStoredToken(
                    true, false, sharedAtStart.token, sharedAtStart.marker,
                    { shouldAbort: rememberIsChecked, reason: 'forget' }
                );
            }
            if (!connectAttemptCurrent(attemptId, sessionAtStart)) {
                return false;
            }
            showGateError(`Could not reach the server: ${err.message}.`);
            return false;
        } finally {
            if (state.connectAttempt === attemptId) {
                state.connecting = false;
                state.connectStartedAt = null;
                setConnectButtonBusy(false);
            }
        }
        if (fromStored && state.connectAttempt !== attemptId) {
            await waitForPendingLogin(attemptId, sessionAtStart);
        }
        // A logout, another login, or a newer connect attempt invalidates this
        // response; stale attempts never touch the newer session or its storage.
        if (!attemptStillRelevant()) {
            return false;
        }
        const logoutNow = storageRaw(LOGOUT_KEY);
        const removedNow = storageRaw(TOKEN_REMOVED_KEY);
        const logoutDuringAttempt = logoutNow !== logoutMarkerAtStart;
        const removalDuringAttempt = sharedAtStart.token !== ''
            && removedNow !== removedMarkerAtStart
            && removedNow !== ''
            && removedNow !== state.ownRemovalMarker
            && !isRejectedRemovalMarker(removedNow)
            && !isNonLockingRemovalMarker(removedNow);
        if (logoutDuringAttempt || removalDuringAttempt) {
            clearTabSessionToken();
            syncRememberCheckbox();
            showGateError('A logout or token removal happened in another tab while connecting. Enter the token again.');
            $('logs-token').focus();
            return false;
        }
        let sessionOnlyFallback = false;
        if (fromStored) {
            const storedNow = readStoredAuth();
            if (!storedNow.token) {
                const removedForSession = storageRaw(TOKEN_REMOVED_KEY);
                const sessionSaveDuringAttempt = sharedAtStart.token !== ''
                    && data.unauthorized !== true
                    && removedForSession !== removedMarkerAtStart
                    && removedForSession !== ''
                    && isNonLockingRemovalMarker(removedForSession);
                if (sessionSaveDuringAttempt) {
                    // Another tab session-saved (or this tab explicitly
                    // unchecked Remember) while the request was in flight.
                    // Continue this successful response as a session login
                    // without recreating the shared remembered token.
                    sessionOnlyFallback = true;
                } else {
                    const tokenTouched = $('logs-token').value.trim() !== '';
                    const rememberBox = $('logs-remember');
                    const rememberEdited = Boolean(
                        rememberBox && rememberBox.checked !== storedAuth.remember
                    );
                    const rejectedRemoval = data.unauthorized
                        || isRejectedRemovalMarker(storageRaw(TOKEN_REMOVED_KEY));
                    const cleared = await clearStoredToken(
                        rememberEdited || tokenTouched, true, ''
                    );
                    if (!connectAttemptCurrent(attemptId, sessionAtStart)) {
                        return false;
                    }
                    if (rejectedRemoval && cleared && !tokenTouched) {
                        showGateError('Stored logs token was rejected (the server may have restarted). Enter the current logs token.');
                    }
                    if (!tokenTouched) $('logs-token').focus();
                    return false;
                }
            } else if (storedNow.token !== token) {
                // Another tab stored a different token while this request was
                // in flight. Discard the stale response and retry once with
                // the token stored now; repeated changes stop at the gate.
                if (storedNow.remember) {
                    clearTabSessionToken();
                    const rememberBox = $('logs-remember');
                    if (rememberBox && rememberTouched() && !rememberBox.checked) {
                        // Keep the newer remembered token, but the gate must
                        // reflect that it is stored so a reload is consistent.
                        setRememberCheckbox(true, true);
                        showGateError('A newer remembered token was saved in another tab. Connect again to use it.');
                        if (!typedReplacement()) $('logs-token').value = '';
                        $('logs-token').focus();
                        return false;
                    }
                    if (rememberBox && rememberBox.checked === storedAuth.remember) {
                        syncRememberCheckbox();
                    }
                }
                if (allowStoredRetry && !typedReplacement()) {
                    return connectWithToken(storedNow.token, true, false, inputAtStart);
                }
                if (typedReplacement()) {
                    $('logs-token').focus();
                    return false;
                }
                if (storedNow.remember) setRememberCheckbox(true, true);
                else syncRememberCheckbox();
                showGateError('A newer remembered token was saved in another tab. Connect again to use it.');
                $('logs-token').value = '';
                $('logs-token').focus();
                return false;
            } else {
                // Token unchanged: pick up any marker/remember update written by
                // another tab, so a valid response still logs in and a rejection
                // checks the current shared marker. Do not overwrite a checkbox
                // value the user changed while the request was pending.
                if (storedNow.remember !== storedAuth.remember) {
                    const rememberBox = $('logs-remember');
                    if (rememberBox && rememberBox.checked === storedAuth.remember) {
                        setRememberCheckbox(storedNow.remember);
                    }
                }
                storedAuth = storedNow;
            }
        }
        const sharedNow = sharedSnapshot();
        const sharedChanged = Boolean(sharedNow.token)
            && (sharedNow.token !== sharedAtStart.token
                || sharedNow.marker !== sharedAtStart.marker);
        if (data.unauthorized) {
            if (fromStored) {
                const tokenTouched = $('logs-token').value.trim() !== '';
                const rememberBox = $('logs-remember');
                const rememberEdited = Boolean(
                    rememberBox && rememberBox.checked !== storedAuth.remember
                );
                if (sharedChanged) {
                    // Another tab saved a newer remembered entry while this
                    // request was pending; drop only this tab's stale copy.
                    clearTabSessionToken();
                    if (isRemembered()) setRememberCheckbox(true, true);
                    else syncRememberCheckbox();
                } else {
                    await clearStoredToken(
                        rememberEdited || tokenTouched,
                        true,
                        storedAuth.remember ? token : '',
                        storedAuth.remember ? storedAuth.marker : ''
                    );
                }
                if (!connectAttemptCurrent(attemptId, sessionAtStart)) {
                    return false;
                }
                if (!tokenTouched) {
                    showGateError('Stored logs token was rejected (the server may have restarted). Enter the current logs token.');
                }
            } else {
                if (sharedChanged && isRemembered()) {
                    setRememberCheckbox(true, true);
                } else if (isRemembered()) {
                    const rememberBox = $('logs-remember');
                    if (rememberTouched() && rememberBox && !rememberBox.checked
                        && !sharedChanged) {
                        await clearStoredToken(
                            true, false, sharedAtStart.token, sharedAtStart.marker,
                            { shouldAbort: rememberIsChecked, reason: 'forget' }
                        );
                    } else if (!rememberTouched()) {
                        syncRememberCheckbox();
                    }
                } else if (!rememberTouched()) {
                    syncRememberCheckbox();
                }
                if (!connectAttemptCurrent(attemptId, sessionAtStart)) {
                    return false;
                }
                if (sharedChanged && !typedReplacement()) $('logs-token').value = '';
                showGateError(sharedChanged
                    ? 'A newer remembered token was saved in another tab. Connect again to use it.'
                    : 'Invalid logs token. Use PW_CONTROL_SECRET, or the Logs page access token from the startup log.');
            }
            $('logs-token').focus();
            return false;
        }

        // A remembered token saved in another tab while this attempt was in
        // flight is newer than this response. Adopt an identical remembered
        // token without rewriting its marker; otherwise leave it untouched and
        // stop at the gate instead of overwriting or removing it.
        if (typedReplacement()) {
            const rememberBox = $('logs-remember');
            if (rememberBox && !rememberBox.checked && isRemembered()
                && !sharedSavedSince(sharedAtStart)) {
                await clearStoredToken(
                    true, false, sharedAtStart.token, sharedAtStart.marker,
                    { shouldAbort: rememberIsChecked, reason: 'forget' }
                );
            }
            $('logs-token').focus();
            return false;
        }
        const rememberNow = $('logs-remember').checked;
        let adoptSharedMarker = null;
        let sessionKeepShared = sessionOnlyFallback;
        if (sharedChanged) {
            if (sharedNow.token === token) {
                clearTabSessionToken();
                if (rememberNow) {
                    syncRememberCheckbox();
                    adoptSharedMarker = sharedNow.marker;
                } else {
                    // Keep the other tab's identical remembered token intact
                    // while this tab logs in session-only.
                    sessionKeepShared = true;
                }
            } else if (fromStored && allowStoredRetry
                && sharedNow.token && sharedNow.token !== token) {
                clearTabSessionToken();
                if (typedReplacement()) {
                    $('logs-token').focus();
                    return false;
                }
                return connectWithToken(sharedNow.token, true, false, inputAtStart);
            } else {
                clearTabSessionToken();
                if (isRemembered()) setRememberCheckbox(true, true);
                else syncRememberCheckbox();
                if (!typedReplacement()) $('logs-token').value = '';
                showGateError('A newer remembered token was saved in another tab. Connect again to use it.');
                $('logs-token').focus();
                return false;
            }
        }

        let savedMarker = adoptSharedMarker;
        let rememberSaved = rememberNow;
        if (sessionKeepShared) {
            rememberSaved = false;
            savedMarker = '';
            try {
                sessionStorage.setItem(TOKEN_KEY, token);
                writeSessionLogoutSnapshot();
            } catch (e) { /* storage unavailable */ }
        } else if (savedMarker === null) {
            const stored = await storeToken(token, rememberNow, sharedAtStart, {
                attemptGuard: () => {
                    if (!attemptStillRelevant()) {
                        return 'stale';
                    }
                    if (storageRaw(LOGOUT_KEY) !== logoutMarkerAtStart) {
                        return 'logout';
                    }
                    const removedLocked = storageRaw(TOKEN_REMOVED_KEY);
                    if (sharedAtStart.token !== ''
                        && removedLocked !== removedMarkerAtStart
                        && removedLocked !== ''
                        && removedLocked !== state.ownRemovalMarker
                        && !isRejectedRemovalMarker(removedLocked)
                        && !isNonLockingRemovalMarker(removedLocked)) {
                        return 'removal';
                    }
                    return '';
                },
            });
            if (!attemptStillRelevant()) {
                // A logout or newer login superseded this attempt while it
                // waited for the storage lock; drop only our own entry.
                if (stored && (stored.status === 'saved'
                    || stored.status === 'adopted') && stored.marker) {
                    await clearStoredToken(true, false, token, stored.marker);
                }
                return false;
            }
            if (!stored || stored.status === 'aborted') {
                const reason = stored && stored.reason;
                if (reason === 'logout' || reason === 'removal') {
                    clearTabSessionToken();
                    syncRememberCheckbox();
                    showGateError('A logout or token removal happened in another tab while connecting. Enter the token again.');
                    $('logs-token').focus();
                }
                return false;
            }
            if (stored.status === 'storage-error') {
                clearTabSessionToken();
                syncRememberCheckbox();
                showGateError('Could not store the logs token in this browser. Check site storage permissions and try again.');
                $('logs-token').focus();
                return false;
            }
            if (stored.status === 'conflict') {
                if (fromStored && allowStoredRetry && !typedReplacement()) {
                    const newer = readStoredAuth();
                    if (newer.token && newer.remember && newer.token !== token) {
                        clearTabSessionToken();
                        return connectWithToken(newer.token, true, false, inputAtStart);
                    }
                }
                clearTabSessionToken();
                if (isRemembered()) setRememberCheckbox(true, true);
                else syncRememberCheckbox();
                if (!typedReplacement()) $('logs-token').value = '';
                showGateError('A newer remembered token was saved in another tab. Connect again to use it.');
                $('logs-token').focus();
                return false;
            }
            savedMarker = stored.marker;
            rememberSaved = stored.remember;
        }
        if ($('logs-remember').checked !== rememberSaved) {
            setRememberCheckbox(rememberSaved, true);
        }

        clearActionStatus();
        state.session += 1;
        state.loading = false;
        state.token = token;
        state.authStartedAt = connectStartedAt;
        state.since = null;
        state.pid = null;
        state.processId = null;
        state.entries = [];
        state.visibleCount = 0;
        state.unseenCount = 0;
        state.unseenSeqs.clear();
        state.clearedLocally = false;
        state.clearEpoch = 0;
        state.clearSyncEpoch = 0;
        state.clearSyncActive = false;
        state.clearSyncResumeNow = false;
        state.clearRequestedAt = 0;
        state.clearBoundaryAfter = 0;
        state.clearEpochFailed = 0;
        state.clearRecovery = null;
        state.clearOccurred = false;
        state.reclaimedRows = [];
        state.notice = '';
        state.viewActive = true;
        state.paused = false;
        state.follow = $('logs-follow').checked;
        updateNewIndicator();
        state.authSavedMarker = savedMarker;
        state.authLogoutMarker = logoutNow;
        state.authRemembered = rememberSaved;
        state.rememberBaseline = rememberSaved;
        state.rememberEdited = false;
        showGateError('');
        $('logs-token').value = '';
        setTokenVisibility(false);
        closeTokenInfoDialog();
        $('logs-gate').hidden = true;
        $('logs-view').hidden = false;
        const active = typeof document.activeElement !== 'undefined'
            ? document.activeElement
            : null;
        const gate = $('logs-gate');
        const dialog = $('logs-token-info-dialog');
        let focusWasGate = false;
        let node = active;
        while (node) {
            if (node === gate || node === dialog) {
                focusWasGate = true;
                break;
            }
            node = node.parent || node.parentNode;
        }
        if (!active || active === document.body || focusWasGate) {
            $('logs-list').focus();
        }
        $('logs-pause').textContent = 'Pause';
        $('logs-pause').setAttribute('aria-pressed', 'false');
        setError('');
        ingest(data);
        setConnection('ok', 'Live');
        schedulePoll(POLL_MS);
        return true;
    }

    function handleLogoutNotification(newValue, fromBroadcast) {
        const logoutAt = parseStorageTime(newValue);
        if (logoutAt > 0) state.lastLogoutAt = logoutAt;
        const currentLogout = storageRaw(LOGOUT_KEY);
        const eventIsCurrent = fromBroadcast || (currentLogout !== ''
            && newValue === currentLogout);
        const savedAt = storedTokenSavedAt();
        const newerRemembered = isRemembered()
            && (savedAt === 0
                || (logoutAt > 0 && savedAt >= logoutAt));
        if (state.token) {
            if (!fromBroadcast && newValue === state.authLogoutMarker) return;
            if (!eventIsCurrent && (
                (currentLogout !== '' && logoutAt > 0)
                || (logoutAt > 0 && state.authStartedAt > logoutAt)
            )) {
                return;
            }
            const sharedToken = storageRaw(TOKEN_KEY);
            const sharedMarker = storageRaw(TOKEN_SAVED_KEY);
            const otherShared = Boolean(sharedToken) && (
                !state.authSavedMarker
                    || sharedToken !== state.token
                    || sharedMarker !== state.authSavedMarker
            );
            lock('', {
                preserveSharedStorage: otherShared,
                expectedToken: sharedToken,
                expectedMarker: sharedMarker,
            });
            return;
        }
        if (loginIsPending()) {
            if (!fromBroadcast && newValue === state.connectLogoutMarker) return;
            if (!eventIsCurrent && (
                (currentLogout !== '' && logoutAt > 0)
                || (logoutAt > 0 && state.connectStartedAt !== null
                    && state.connectStartedAt > logoutAt)
            )) {
                return;
            }
            invalidateConnect();
            state.session += 1;
            clearTabSessionToken();
            syncRememberCheckbox();
            showGateError('A logout or token removal happened in another tab while connecting. Enter the token again.');
            $('logs-token').focus();
            return;
        }
        if (!eventIsCurrent && currentLogout !== '' && logoutAt > 0) return;
        if (newerRemembered) return;
        state.session += 1;
        clearTabSessionToken();
        syncRememberCheckbox();
    }

    // ---------------------------------------------------------------- init
    function init() {
        // Firefox restores form controls (notably the Level select) on reload
        // independently of JS state; start from the documented empty filter.
        const initialLevel = $('logs-level');
        if (initialLevel) initialLevel.value = '';
        const initialSearch = $('logs-search');
        if (initialSearch) initialSearch.value = '';
        const tokenInput = $('logs-token');
        $('logs-token-toggle').addEventListener('click', () => {
            setTokenVisibility(tokenInput.type === 'password');
            tokenInput.focus();
        });
        const infoButton = $('logs-token-info');
        const infoDialog = $('logs-token-info-dialog');
        if (typeof infoDialog.showModal === 'function') {
            infoButton.addEventListener('click', () => {
                if (!infoDialog.open) infoDialog.showModal();
            });
            $('logs-token-info-ok').addEventListener('click', () => infoDialog.close());
            bindDialogBackdropClose(infoDialog, () => infoDialog.close());
        } else {
            infoButton.addEventListener('click', () => {
                const body = infoDialog.querySelector('.confirm-dialog-body');
                window.alert(`Control or logs token\n\n${body ? body.textContent : ''}`);
            });
        }

        const form = $('logs-token-form');
        form.addEventListener('submit', async event => {
            event.preventDefault();
            const input = $('logs-token');
            const button = form.querySelector('button[type="submit"]');
            if (button.disabled) return;
            const token = input.value.trim();
            if (!token) {
                const stored = readStoredAuth();
                if (stored.token && stored.remember && $('logs-remember').checked) {
                    await connectWithToken(stored.token, true);
                    return;
                }
                showGateError('Enter the logs token.');
                input.focus();
                return;
            }
            await connectWithToken(token, false);
        });
        $('logs-remember').addEventListener('change', async () => {
            state.rememberEdited = true;
            if (!state.token && !$('logs-remember').checked && isRemembered()) {
                const snapshot = sharedSnapshot();
                if (snapshot.token) {
                    await clearStoredToken(
                        true, false, snapshot.token, snapshot.marker,
                        { shouldAbort: rememberIsChecked, reason: 'forget' }
                    );
                }
            }
        });

        $('logs-pause').addEventListener('click', () => setPaused(!state.paused));
        $('logs-lock').addEventListener('click', logout);
        $('logs-clear').addEventListener('click', clearView);
        $('logs-copy').addEventListener('click', () => copyVisibleLogs());
        $('logs-download').addEventListener('click', downloadVisibleLogs);
        $('logs-new').addEventListener('click', () => {
            setFollow(true);
            $('logs-list').focus();
        });
        $('logs-follow').addEventListener('change', event => {
            setFollow(event.target.checked);
        });

        const level = $('logs-level');
        level.addEventListener('change', () => {
            state.filterLevel = level.value;
            renderAll();
        });

        const search = $('logs-search');
        search.addEventListener('input', () => {
            clearSearchTimer();
            state.searchTimer = setTimeout(() => {
                state.searchTimer = null;
                applySearchQuery(search.value);
            }, 120);
        });

        $('logs-reset-filters').addEventListener('click', resetFilters);
        $('logs-filter-builder').addEventListener('click', openFilterBuilder);
        $('logs-filter-form').addEventListener('submit', applyFilterBuilder);
        $('logs-filter-cancel').addEventListener('click', closeFilterBuilder);
        $('logs-filter-clear').addEventListener('click', clearFilterBuilderFields);
        $('logs-filter-include').addEventListener('input', editFilterBuilder);
        $('logs-filter-exclude').addEventListener('input', editFilterBuilder);
        $('logs-filter-match').addEventListener('change', changeFilterBuilderMode);
        const filterDialog = $('logs-filter-dialog');
        bindDialogBackdropClose(filterDialog, closeFilterBuilder);

        const list = $('logs-list');
        list.addEventListener('scroll', () => {
            if (!state.follow) return;
            const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 24;
            if (!atBottom) setFollow(false);
        });

        updateToolbarState();
        updateNewIndicator();

        document.addEventListener('visibilitychange', () => {
            if (document.hidden) {
                clearPollTimer();
            } else if (state.token && state.viewActive && !state.paused) {
                schedulePoll(0);
            }
        });

        window.addEventListener('pageshow', event => {
            if (!event || !event.persisted) return;
            if (!state.token || !state.viewActive) return;
            const currentLogout = storageRaw(LOGOUT_KEY);
            const sharedToken = storageRaw(TOKEN_KEY);
            const sharedMarker = storageRaw(TOKEN_SAVED_KEY);
            const removedMarker = storageRaw(TOKEN_REMOVED_KEY);
            const logoutChanged = currentLogout !== ''
                && currentLogout !== state.authLogoutMarker;
            const otherShared = Boolean(sharedToken) && (
                !state.authSavedMarker
                    || sharedToken !== state.token
                    || sharedMarker !== state.authSavedMarker
            );
            if (otherShared) {
                if (isRejectedRemovalMarker(removedMarker)) {
                    lock(
                        'Your logs token was rejected (the server may have restarted). Enter the current logs token.',
                        {
                            rejected: true,
                            preserveSharedStorage: true,
                            expectedToken: sharedToken,
                            expectedMarker: sharedMarker,
                        }
                    );
                    return;
                }
                if (!logoutChanged) return;
                lock('', {
                    preserveSharedStorage: true,
                    expectedToken: sharedToken,
                    expectedMarker: sharedMarker,
                });
                return;
            }
            let rejectedRemoval = false;
            let removedActive = false;
            if (state.authRemembered) {
                const sharedStillOurs = Boolean(sharedToken)
                    && sharedToken === state.token
                    && sharedMarker === state.authSavedMarker;
                if (!sharedStillOurs) {
                    if (isRejectedRemovalMarker(removedMarker)) {
                        rejectedRemoval = true;
                    } else if (!isNonLockingRemovalMarker(removedMarker)) {
                        removedActive = true;
                    }
                }
            }
            if (!logoutChanged && !rejectedRemoval && !removedActive) return;
            if (rejectedRemoval) {
                lock(
                    'Your logs token was rejected (the server may have restarted). Enter the current logs token.',
                    {
                        rejected: true,
                        preserveSharedStorage: false,
                        expectedToken: sharedToken,
                        expectedMarker: sharedMarker,
                    }
                );
                return;
            }
            lock('', {
                preserveSharedStorage: false,
                expectedToken: sharedToken,
                expectedMarker: sharedMarker,
            });
        });

        // Another tab logged out. The dedicated marker covers the default
        // sessionStorage token too (storage events for sessionStorage do not
        // reach other tabs). Keep the remembered-token removal event as well.
        window.addEventListener('storage', event => {
            if (!event) return;
            if (event.key === TOKEN_KEY && event.newValue !== null) {
                if (!state.token && !loginIsPending()) syncRememberCheckbox();
                return;
            }
            if (event.key === TOKEN_SAVED_KEY && event.newValue !== null) {
                if (!state.token && !loginIsPending()) syncRememberCheckbox();
                return;
            }
            if (event.key === LOGOUT_KEY) {
                handleLogoutNotification(event.newValue, false);
                return;
            }
            if (event.key === TOKEN_KEY && event.newValue === null) {
                // A queued removal is stale if it predates a newer remembered
                // token that is currently stored; never let it wipe/lock a tab
                // that already moved on to that token.
                const currentShared = storageRaw(TOKEN_KEY);
                const marker = storageRaw(TOKEN_REMOVED_KEY);
                const rejected = isRejectedRemovalMarker(marker);
                const nonLocking = isNonLockingRemovalMarker(marker);
                if (currentShared && event.oldValue !== undefined
                    && currentShared !== event.oldValue) {
                    const markerAt = parseStorageTime(marker);
                    const savedAt = storedTokenSavedAt();
                    const superseded = rejected || nonLocking || !marker
                        || markerAt === 0
                        || (savedAt > 0 && savedAt > markerAt);
                    if (superseded) {
                        if (!state.token && !loginIsPending()) syncRememberCheckbox();
                        return;
                    }
                }
                if (rejected) {
                    // 401 cleanup from an older login must not cancel a newer
                    // pending login or log out a tab using a newer token.
                    if (loginIsPending()) return;
                    if (state.token) {
                        if (event.oldValue !== state.token) return;
                        lock(
                            'Your logs token was rejected (the server may have restarted). Enter the current logs token.',
                            { preserveSharedStorage: true }
                        );
                        return;
                    }
                    // At an idle gate, only clear this tab's session token if
                    // it is the token that was rejected; another tab's 401 for
                    // an unrelated remembered token must not erase it.
                    let sessionToken = '';
                    try {
                        sessionToken = sessionStorage.getItem(TOKEN_KEY) || '';
                    } catch (e) { /* ignore */ }
                    if (sessionToken && event.oldValue !== undefined
                        && sessionToken === event.oldValue) {
                        clearTabSessionToken();
                    }
                    syncRememberCheckbox();
                    return;
                }
                if (nonLocking) {
                    if (state.token || loginIsPending()) return;
                    syncRememberCheckbox();
                    return;
                }
                const removedAt = rejected
                    ? 0
                    : (parseStorageTime(marker) || state.lastLogoutAt);
                if (isRemembered()) {
                    const sharedToken = storageRaw(TOKEN_KEY);
                    if (state.token !== '' && sharedToken === state.token) {
                        // The event is stale relative to our active token
                        // that is still stored (even if its saved marker was
                        // refreshed by another tab).
                        return;
                    }
                    if (!(state.token && event.oldValue !== undefined
                        && event.oldValue === state.token)) {
                        return;
                    }
                }
                if (state.token) {
                    // This tab's own session-only login wrote the removal
                    // marker; a queued null event is from before that login.
                    if (marker && marker === state.ownRemovalMarker) return;
                    if (event.oldValue !== undefined) {
                        if (event.oldValue !== state.token) return;
                    } else if (removedAt > 0 && state.authStartedAt > removedAt) {
                        return;
                    }
                    lock('', {
                        preserveSharedStorage: true,
                        expectedToken: state.authRemembered ? state.token : '',
                        expectedMarker: state.authSavedMarker,
                    });
                    return;
                }
                if (loginIsPending()) {
                    if (!state.connectSharedToken) return;
                    if (marker && marker === state.ownRemovalMarker) return;
                    const markerChanged = marker !== state.connectRemovedMarker;
                    if (event.oldValue !== undefined) {
                        if (event.oldValue === null || !markerChanged) return;
                    } else if (removedAt > 0 && state.connectStartedAt !== null
                        && state.connectStartedAt > removedAt) {
                        return;
                    }
                    invalidateConnect();
                    state.session += 1;
                    clearTabSessionToken();
                    syncRememberCheckbox();
                    showGateError('A logout or token removal happened in another tab while connecting. Enter the token again.');
                    $('logs-token').focus();
                    return;
                }
                state.session += 1;
                clearTabSessionToken();
                syncRememberCheckbox();
            }
        });

        listenLogoutBroadcast();
        const storedAuth = readStoredAuth();
        if (storedAuth.remember) {
            // Drop an older session-only token shadowed by this remembered one.
            try {
                sessionStorage.removeItem(TOKEN_KEY);
            } catch (e) { /* ignore */ }
        }
        setRememberCheckbox(storedAuth.remember, true);
        if (storedAuth.token) {
            setConnection('connecting', 'Connecting…');
            connectWithToken(storedAuth.token, true);
        }
    }

    // The script is deferred, so the DOM is parsed before it runs.
    init();
})();
