/* VastrRam Supabase adapter. Preserves the small Firestore API surface used by v328. */
(function (global) {
  'use strict';

  const config = global.VASTRRAM_SUPABASE_CONFIG || {};
  const configured = /^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(String(config.url || '').trim())
    && String(config.publishableKey || '').trim().length > 20;
  const createClient = global.supabase && global.supabase.createClient;
  let client = null;
  if (configured && typeof createClient === 'function') {
    client = createClient(String(config.url).trim(), String(config.publishableKey).trim(), {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, flowType: 'pkce' },
      realtime: { params: { eventsPerSecond: 10 } },
      global: { headers: { 'x-application-name': 'vastrram-crm' } }
    });
  }

  function makeError(error) {
    if (!error) return new Error('Supabase request failed.');
    const e = new Error(error.message || error.details || error.hint || String(error));
    e.code = error.code === '42501' ? 'permission-denied' : error.code === '23505' ? 'already-exists' : (error.code || error.status || 'SUPABASE_ERROR');
    e.status = error.status;
    e.details = error.details;
    return e;
  }
  function requireClient() {
    if (!client) throw new Error('Supabase is not configured. Edit assets/vastrram-supabase-config.js with your project URL and publishable key, then redeploy.');
    return client;
  }
  function jsonClone(value) {
    return JSON.parse(JSON.stringify(value, function (_key, v) {
      if (v instanceof VastrRamTimestamp) return { seconds: v.seconds, nanoseconds: v.nanoseconds };
      if (v instanceof Date) return { seconds: Math.floor(v.getTime() / 1000), nanoseconds: (v.getTime() % 1000) * 1000000 };
      return v;
    }));
  }
  function decode(value) {
    if (Array.isArray(value)) return value.map(decode);
    if (!value || typeof value !== 'object') return value;
    const keys = Object.keys(value);
    if (value.__vastrramBackupType === 'timestamp'
      && Number.isFinite(Number(value.seconds))
      && Number.isFinite(Number(value.nanoseconds || 0))) {
      return new VastrRamTimestamp(Number(value.seconds), Number(value.nanoseconds || 0));
    }
    if (Number.isFinite(Number(value.seconds)) && Number.isFinite(Number(value.nanoseconds || 0))
      && keys.every(k => k === 'seconds' || k === 'nanoseconds')) {
      return new VastrRamTimestamp(Number(value.seconds), Number(value.nanoseconds || 0));
    }
    const out = {};
    for (const key of keys) out[key] = decode(value[key]);
    return out;
  }
  function serialize(value) {
    if (value instanceof VastrRamTimestamp) return { seconds: value.seconds, nanoseconds: value.nanoseconds };
    if (value instanceof Date) return { seconds: Math.floor(value.getTime() / 1000), nanoseconds: (value.getTime() % 1000) * 1000000 };
    if (Array.isArray(value)) return value.map(serialize);
    if (value && typeof value === 'object') {
      const out = {};
      for (const [key, val] of Object.entries(value)) out[key] = serialize(val);
      return out;
    }
    return value;
  }
  function valueMillis(value) {
    if (value == null) return null;
    if (value instanceof Date) return value.getTime();
    if (typeof value.toMillis === 'function') return value.toMillis();
    if (typeof value.toDate === 'function') return value.toDate().getTime();
    if (typeof value === 'object' && Number.isFinite(Number(value.seconds))) return Number(value.seconds) * 1000 + Number(value.nanoseconds || 0) / 1e6;
    const time = Date.parse(value);
    return Number.isFinite(time) ? time : null;
  }
  function comparable(value) {
    const millis = valueMillis(value);
    if (millis !== null) return { kind: 'number', value: millis };
    if (typeof value === 'number') return { kind: 'number', value };
    if (typeof value === 'boolean') return { kind: 'boolean', value: value ? 1 : 0 };
    if (value == null) return { kind: 'null', value: 0 };
    if (typeof value === 'object') return { kind: 'string', value: JSON.stringify(serialize(value)) };
    return { kind: 'string', value: String(value) };
  }
  function compareValues(a, b) {
    const aa = comparable(a), bb = comparable(b);
    if (aa.kind === 'number' && bb.kind === 'number') return aa.value - bb.value;
    if (aa.kind === 'boolean' && bb.kind === 'boolean') return aa.value - bb.value;
    if (aa.kind === 'null' || bb.kind === 'null') return aa.kind === bb.kind ? 0 : (aa.kind === 'null' ? -1 : 1);
    return String(aa.value).localeCompare(String(bb.value));
  }
  function getField(data, field) {
    if (field === '__name__' || field === '__document_id__') return undefined;
    return String(field).split('.').reduce((value, key) => value == null ? undefined : value[key], data);
  }
  function matchesFilter(doc, filter) {
    const actual = filter.field === '__name__' || filter.field === '__document_id__' ? doc.id : getField(doc.data(), filter.field);
    const target = filter.value;
    switch (filter.op) {
      case '==': return JSON.stringify(serialize(actual)) === JSON.stringify(serialize(target)) || actual === target;
      case '!=': return compareValues(actual, target) !== 0;
      case 'in': return Array.isArray(target) && target.some(v => compareValues(actual, v) === 0);
      case '>': return actual != null && compareValues(actual, target) > 0;
      case '>=': return actual != null && compareValues(actual, target) >= 0;
      case '<': return actual != null && compareValues(actual, target) < 0;
      case '<=': return actual != null && compareValues(actual, target) <= 0;
      default: throw new Error('Unsupported query operator: ' + filter.op);
    }
  }
  function sortRows(rows, orderings) {
    if (!orderings.length) return rows.sort((a, b) => a.id.localeCompare(b.id));
    return rows.sort((a, b) => {
      for (const item of orderings) {
        const av = item.field === '__name__' || item.field === '__document_id__' ? a.id : getField(a.data(), item.field);
        const bv = item.field === '__name__' || item.field === '__document_id__' ? b.id : getField(b.data(), item.field);
        const result = compareValues(av, bv);
        if (result) return item.direction === 'desc' ? -result : result;
      }
      return 0;
    });
  }
  function makeQueryGuard(query, docs) {
    return {
      collection_path: query.path,
      filters: query.filters.map(f => ({ field: f.field, op: f.op, value: serialize(f.value) })),
      docs: docs.map(doc => ({ path: doc.ref.path, version: doc._version || 0 }))
    };
  }

  class VastrRamTimestamp {
    constructor(seconds, nanoseconds) {
      this.seconds = Math.trunc(Number(seconds) || 0);
      this.nanoseconds = Math.max(0, Math.min(999999999, Math.trunc(Number(nanoseconds) || 0)));
    }
    toDate() { return new Date(this.toMillis()); }
    toMillis() { return this.seconds * 1000 + this.nanoseconds / 1e6; }
    isEqual(other) { return !!other && this.seconds === Number(other.seconds) && this.nanoseconds === Number(other.nanoseconds || 0); }
    toJSON() { return { seconds: this.seconds, nanoseconds: this.nanoseconds }; }
    static fromDate(date) { return VastrRamTimestamp.fromMillis(date.getTime()); }
    static fromMillis(ms) { const n = Number(ms); const seconds = Math.floor(n / 1000); return new VastrRamTimestamp(seconds, Math.floor((n - seconds * 1000) * 1e6)); }
    static now() { return VastrRamTimestamp.fromMillis(Date.now()); }
  }
  // Match the special-value markers implemented by the already-installed Phase 1 SQL.
  const FieldValue = Object.freeze({
    serverTimestamp: () => ({ __vastrramSupabaseType: 'serverTimestamp' }),
    delete: () => ({ __vastrramSupabaseType: 'delete' })
  });
  const FieldPath = Object.freeze({ documentId: () => '__document_id__' });

  class DocumentSnapshot {
    constructor(ref, row) {
      this.ref = ref;
      this.id = ref.id;
      this.exists = !!row;
      this._row = row || null;
      this._version = row ? Number(row.version || 0) : 0;
    }
    data() { return this._row ? decode(this._row.data || {}) : undefined; }
    get(field) { return getField(this.data(), field); }
  }
  class QuerySnapshot {
    constructor(docs) { this.docs = docs; this.size = docs.length; this.empty = docs.length === 0; }
    forEach(callback) { this.docs.forEach(callback); }
  }

  function isPublicDocumentPath(path) {
    const p = String(path || '');
    return /^publicPaymentStatus\/[^/]+$/.test(p)
      || /^publicCustomerAccounts\/[^/]+$/.test(p)
      || /^publicCustomerAccounts\/[^/]+\/invoices\/[^/]+$/.test(p);
  }
  function isPublicInvoiceCollection(path) {
    return /^publicCustomerAccounts\/[^/]+\/invoices$/.test(String(path || ''));
  }

  function isConfiguredAdminSession() {
    const uid = auth.currentUser?.uid;
    const expected = String(config.adminUserId || '').trim();
    return !!uid && !!expected && uid === expected;
  }

  class DocumentReference {
    constructor(path) {
      this.path = String(path || '').replace(/^\/+|\/+$/g, '');
      const parts = this.path.split('/');
      if (!this.path || parts.length % 2 !== 0) throw new Error('Invalid document path: ' + path);
      this.id = parts[parts.length - 1];
      this.parentPath = parts.slice(0, -1).join('/');
    }
    collection(name) { return new CollectionReference(this.path + '/' + String(name)); }
    async get() {
      const c = requireClient();
      if (!isConfiguredAdminSession()) {
        if (!isPublicDocumentPath(this.path)) throw new Error('Sign in is required to open this VastrRam record.');
        const { data, error } = await c.rpc('vastrram_public_read_document', { p_path: this.path });
        if (error) throw makeError(error);
        // Phase 1 returns the JSONB document body itself, not a table row wrapper.
        return new DocumentSnapshot(this, data && typeof data === 'object' ? { path: this.path, data, version: 0 } : null);
      }
      const { data, error } = await c.from('vastrram_documents').select('path,collection_path,doc_id,data,version,updated_at').eq('path', this.path).maybeSingle();
      if (error) throw makeError(error);
      return new DocumentSnapshot(this, data);
    }
    async create(data) { await commit([{ type: 'create', path: this.path, data: serialize(data) }]); }
    async set(data, options) { await commit([{ type: 'set', path: this.path, data: serialize(data), merge: !!options?.merge }]); }
    async update(data) { await commit([{ type: 'update', path: this.path, data: serialize(data), merge: true }]); }
    async delete() { await commit([{ type: 'delete', path: this.path }]); }
    isEqual(other) { return !!other && this.path === other.path; }
  }

  // All Firestore-compatible collection listeners observe the same physical
  // PostgreSQL table. Share one Supabase Realtime channel and fan table events
  // out to the matching collection paths instead of opening one channel per
  // collection listener. This reduces channel joins and prevents one collection
  // (for example advanceBalances) from failing independently under join limits.
  const activeSnapshotListeners = new Set();
  let sharedRealtimeChannel = null;
  let sharedRealtimeClient = null;

  function ensureSharedRealtimeChannel() {
    const c = requireClient();
    if (sharedRealtimeChannel && sharedRealtimeClient === c) return;
    if (sharedRealtimeChannel && sharedRealtimeClient) {
      try { sharedRealtimeClient.removeChannel(sharedRealtimeChannel); } catch (_) { /* best effort */ }
    }
    const channel = c.channel('vastrram-documents-live-v1');
    let hasEverSubscribed = false;
    sharedRealtimeChannel = channel;
    sharedRealtimeClient = c;
    channel
      .on('postgres_changes', { event: '*', schema: 'public', table: 'vastrram_documents' }, payload => {
        const changedRow = payload?.new?.collection_path ? payload.new : payload?.old;
        const changedPath = changedRow?.collection_path;
        if (!changedPath) return;
        // A single financial operation may update several rows. Coalesce the
        // resulting Realtime events so the same collection is fetched once.
        for (const listener of [...activeSnapshotListeners]) {
          if (listener.active && listener.path === changedPath) listener.scheduleRefresh();
        }
      })
      .subscribe(state => {
        if (sharedRealtimeChannel !== channel) return;
        if (state === 'SUBSCRIBED') {
          // Every listener performs its own initial read. After the first join,
          // refresh on subsequent reconnects to cover changes during downtime.
          if (hasEverSubscribed) {
            for (const listener of [...activeSnapshotListeners]) if (listener.active) listener.scheduleRefresh();
          }
          hasEverSubscribed = true;
          return;
        }
        if (['CHANNEL_ERROR', 'TIMED_OUT', 'CLOSED'].includes(state)) {
          const error = new Error('Supabase Realtime subscription failed (' + state + ') for vastrram_documents. Confirm the table is in the supabase_realtime publication and REPLICA IDENTITY is FULL.');
          for (const listener of [...activeSnapshotListeners]) {
            if (listener.active && typeof listener.error === 'function') listener.error(error);
          }
        }
      });
  }

  function releaseSharedRealtimeChannelIfIdle() {
    if (activeSnapshotListeners.size || !sharedRealtimeChannel) return;
    const channel = sharedRealtimeChannel;
    const c = sharedRealtimeClient;
    sharedRealtimeChannel = null;
    sharedRealtimeClient = null;
    if (c) { try { void c.removeChannel(channel); } catch (_) { /* best effort */ } }
  }

  // Keep server-side filtering deliberately conservative. These are stable,
  // top-level string identifiers/status fields used by the CRM. JSONB containment
  // is exact and can use the existing jsonb_path_ops GIN index. Every result is
  // still re-checked by the compatibility matcher before it reaches the app.
  const SERVER_JSON_EQUALITY_FIELDS = new Set([
    'customerId', 'orderId', 'paymentId', 'advanceEntryId', 'transactionId',
    'originalAllocationId', 'allocationId', 'status', 'paymentStatus',
    'orderStatus', 'deliveryStatus', 'type', 'recordType'
  ]);
  function applyServerSafeFilters(query, filters) {
    let pushed = 0;
    for (const filter of filters) {
      if (filter.field === '__document_id__' && filter.op === '==' && typeof filter.value === 'string') {
        query = query.eq('doc_id', filter.value);
        pushed += 1;
      } else if (filter.op === '==' && SERVER_JSON_EQUALITY_FIELDS.has(filter.field)
        && typeof filter.value === 'string') {
        query = query.contains('data', { [filter.field]: filter.value });
        pushed += 1;
      }
    }
    return { query, pushed };
  }

  class Query {
    constructor(path, filters = [], orderings = [], max = null, cursor = null) {
      this.path = String(path || '').replace(/^\/+|\/+$/g, '');
      const parts = this.path.split('/');
      if (!this.path || parts.length % 2 !== 1) throw new Error('Invalid collection path: ' + path);
      this.filters = filters;
      this.orderings = orderings;
      this.max = max;
      this.cursor = cursor;
    }
    where(field, op, value) {
      const allowed = ['==', '!=', 'in', '>', '>=', '<', '<='];
      if (!allowed.includes(op)) throw new Error('Unsupported query operator: ' + op);
      const key = field === '__document_id__' ? '__document_id__' : String(field);
      return new Query(this.path, [...this.filters, { field: key, op, value }], this.orderings, this.max, this.cursor);
    }
    orderBy(field, direction = 'asc') {
      return new Query(this.path, this.filters, [...this.orderings, { field: field === '__document_id__' ? '__document_id__' : String(field), direction: direction === 'desc' ? 'desc' : 'asc' }], this.max, this.cursor);
    }
    limit(value) { return new Query(this.path, this.filters, this.orderings, Math.max(0, Math.min(10000, Number(value) || 0)), this.cursor); }
    startAfter(...values) { return new Query(this.path, this.filters, this.orderings, this.max, { values }); }
    async get(options) {
      const c = requireClient();
      if (options?.source === 'cache') {
        const cached = readCache(this.path);
        if (!cached) throw new Error('No local Supabase cache exists for this collection. Reconnect and refresh.');
        return this._buildSnapshot(cached);
      }
      const rows = [];
      if (!isConfiguredAdminSession()) {
        if (!isPublicInvoiceCollection(this.path)) throw new Error('Sign in is required to open this VastrRam collection.');
        const match = this.path.match(/^publicCustomerAccounts\/([^/]+)\/invoices$/);
        if (!match) throw new Error('Public access is limited to one customer invoice collection.');
        const { data, error } = await c.rpc('vastrram_public_list_invoices', { p_token: match[1] });
        if (error) throw makeError(error);
        // Phase 1 returns [{id, data}]. Rebuild the Firestore-compatible paths locally.
        rows.push(...(Array.isArray(data) ? data : []).map(row => ({
          path: this.path + '/' + String(row.id || ''),
          collection_path: this.path,
          doc_id: String(row.id || ''),
          data: row.data || {},
          version: 0
        })).filter(row => row.doc_id));
      } else {
        // Push safe equality filters into Postgres before rows cross the network.
        // The old adapter downloaded every document in a collection and filtered
        // them in the browser, even for customer/payment-specific queries.
        const baseQuery = c.from('vastrram_documents')
          .select('path,collection_path,doc_id,data,version,updated_at')
          .eq('collection_path', this.path);
        const optimized = applyServerSafeFilters(baseQuery, this.filters);
        const canLimitOnServer = optimized.pushed === this.filters.length
          && this.orderings.length === 0 && !this.cursor && this.max !== null;
        const query = optimized.query.order('path', { ascending: true });
        if (canLimitOnServer) {
          const { data, error } = await query.limit(this.max);
          if (error) throw makeError(error);
          rows.push(...(data || []).map(row => ({ ...row, data: row.data || {} })));
        } else {
          // Explicit paging prevents silent truncation above PostgREST's 1,000-row cap.
          for (let offset = 0; ; offset += 1000) {
            const { data, error } = await query.range(offset, offset + 999);
            if (error) throw makeError(error);
            const page = data || [];
            rows.push(...page.map(row => ({ ...row, data: row.data || {} })));
            if (page.length < 1000) break;
          }
        }
      }
      // Only persist complete collection snapshots used by cache-first startup.
      // Never replace a full cached collection with a filtered/limited subset.
      if (!this.filters.length && this.max === null && !this.cursor
        && (this.path === 'customers' || this.path === 'orders')) writeCache(this.path, rows);
      return this._buildSnapshot(rows);
    }
    _buildSnapshot(rows) {
      let docs = (rows || []).map(row => new DocumentSnapshot(new DocumentReference(row.path), row));
      docs = docs.filter(doc => this.filters.every(filter => matchesFilter(doc, filter)));
      docs = sortRows(docs, this.orderings);
      if (this.cursor) {
        const cursorValues = this.cursor.values || [];
        if (cursorValues.length === 1 && cursorValues[0] instanceof DocumentSnapshot) {
          const cursorDoc = cursorValues[0];
          const idx = docs.findIndex(d => d.id === cursorDoc.id);
          if (idx >= 0) docs = docs.slice(idx + 1);
        } else if (cursorValues.length === 1 && typeof cursorValues[0] === 'string' && (!this.orderings.length || this.orderings[0].field === '__document_id__')) {
          docs = docs.filter(d => d.id > cursorValues[0]);
        } else {
          docs = docs.filter(doc => {
            for (let i = 0; i < Math.min(cursorValues.length, this.orderings.length); i++) {
              const ordering = this.orderings[i];
              const value = ordering.field === '__document_id__' ? doc.id : getField(doc.data(), ordering.field);
              const cmp = compareValues(value, cursorValues[i]);
              if (cmp !== 0) return ordering.direction === 'desc' ? cmp < 0 : cmp > 0;
            }
            return false;
          });
        }
      }
      if (this.max !== null) docs = docs.slice(0, this.max);
      return new QuerySnapshot(docs);
    }
    onSnapshot(next, error) {
      let active = true;
      const listener = {
        path: this.path,
        active: true,
        error,
        refreshTimer: null,
        refresh: () => this.get()
          .then(snapshot => { if (active) next(snapshot); })
          .catch(err => { if (active && typeof error === 'function') error(err); }),
        scheduleRefresh: () => {
          if (listener.refreshTimer) clearTimeout(listener.refreshTimer);
          listener.refreshTimer = setTimeout(() => {
            listener.refreshTimer = null;
            if (active) void listener.refresh();
          }, 75);
        }
      };
      activeSnapshotListeners.add(listener);
      try {
        ensureSharedRealtimeChannel();
      } catch (err) {
        if (typeof error === 'function') error(err);
      }
      // Initial read is always performed from PostgREST; Realtime only signals
      // when the collection should be read again.
      void listener.refresh();
      return () => {
        if (!active) return;
        active = false;
        listener.active = false;
        if (listener.refreshTimer) clearTimeout(listener.refreshTimer);
        listener.refreshTimer = null;
        activeSnapshotListeners.delete(listener);
        releaseSharedRealtimeChannelIfIdle();
      };
    }
  }
  class CollectionReference extends Query {
    doc(id) {
      const key = id == null ? randomId() : String(id);
      if (!key || key.includes('/')) throw new Error('Invalid document ID.');
      return new DocumentReference(this.path + '/' + key);
    }
    async add(data) { const ref = this.doc(); await ref.set(data); return ref; }
  }
  function randomId() {
    if (global.crypto?.randomUUID) return global.crypto.randomUUID().replace(/-/g, '').slice(0, 20);
    const bytes = new Uint8Array(16); global.crypto?.getRandomValues?.(bytes);
    return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('').slice(0, 20) || (Date.now().toString(36) + Math.random().toString(36).slice(2, 10));
  }
  const CACHE_PREFIX = 'vastrram-supabase-cache-v344:';
  // v343 cached query subsets under a collection-only key. Remove that obsolete
  // local snapshot namespace so a previously filtered subset cannot be shown as
  // a complete customer/order cache after this optimized release.
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i);
      if (key && key.startsWith('vastrram-supabase-cache:')) localStorage.removeItem(key);
    }
  } catch (_) { /* local cache cleanup is best effort */ }
  function cacheKey(path) { return CACHE_PREFIX + (auth.currentUser?.uid || 'public') + ':' + path; }
  const memoryCache = new Map();
  function writeCache(path, rows) {
    memoryCache.set(cacheKey(path), rows);
    try { localStorage.setItem(cacheKey(path), JSON.stringify(rows)); } catch (_) { /* cache is best effort */ }
  }
  function readCache(path) {
    const key = cacheKey(path);
    if (memoryCache.has(key)) return memoryCache.get(key);
    try { const raw = localStorage.getItem(key); if (raw) { const rows = JSON.parse(raw); memoryCache.set(key, rows); return rows; } } catch (_) { /* ignore an invalid or full cache */ }
    return null;
  }
  async function commit(ops, readVersions = [], queryGuards = []) {
    const c = requireClient();
    const { data, error } = await c.rpc('vastrram_commit_documents', {
      p_ops: ops,
      p_read_versions: readVersions,
      p_query_guards: queryGuards
    });
    if (error) throw makeError(error);
    return data;
  }
  class WriteBatch {
    constructor() { this.ops = []; this.done = false; }
    _add(type, ref, data, options) {
      if (this.done) throw new Error('This batch has already been committed.');
      this.ops.push({ type, path: ref.path, ...(data === undefined ? {} : { data: serialize(data) }), ...(type === 'set' ? { merge: !!options?.merge } : {}) });
      if (this.ops.length > 500) throw new Error('A Supabase write batch cannot exceed 500 operations.');
      return this;
    }
    set(ref, data, options) { return this._add('set', ref, data, options); }
    update(ref, data) { return this._add('update', ref, data); }
    delete(ref) { return this._add('delete', ref); }
    async commit() { this.done = true; return commit(this.ops); }
  }
  class Transaction {
    constructor() { this.readVersions = new Map(); this.queryGuards = []; this.ops = []; this.wrote = false; }
    async get(target) {
      if (this.wrote) throw new Error('VastrRam transactions must complete all reads before writes.');
      if (target instanceof DocumentReference) {
        const snap = await target.get();
        this.readVersions.set(target.path, snap._version);
        return snap;
      }
      if (target instanceof Query) {
        const snap = await target.get();
        this.queryGuards.push(makeQueryGuard(target, snap.docs));
        return snap;
      }
      throw new Error('Transaction.get expects a document or query reference.');
    }
    set(ref, data, options) { this.wrote = true; this.ops.push({ type: 'set', path: ref.path, data: serialize(data), merge: !!options?.merge }); return this; }
    update(ref, data) { this.wrote = true; this.ops.push({ type: 'update', path: ref.path, data: serialize(data), merge: true }); return this; }
    delete(ref) { this.wrote = true; this.ops.push({ type: 'delete', path: ref.path }); return this; }
    async commit() {
      const reads = [...this.readVersions].map(([path, version]) => ({ path, version }));
      return commit(this.ops, reads, this.queryGuards);
    }
  }
  const db = {
    collection: name => new CollectionReference(String(name)),
    doc: path => new DocumentReference(path),
    batch: () => new WriteBatch(),
    runTransaction: async callback => { const tx = new Transaction(); const result = await callback(tx); await tx.commit(); return result; },
    enablePersistence: async () => true
  };

  const authListeners = new Set();
  const auth = {
    currentUser: null,
    async signInWithEmailAndPassword(email, password) {
      const c = requireClient();
      const { data, error } = await c.auth.signInWithPassword({ email, password });
      if (error) {
        const mapped = makeError(error);
        const message = String(error.message || '').toLowerCase();
        mapped.code = message.includes('invalid login credentials') ? 'auth/invalid-credential' : message.includes('email not confirmed') ? 'auth/email-not-confirmed' : 'auth/network-request-failed';
        throw mapped;
      }
      return { user: mapUser(data.user) };
    },
    async signOut() {
      const c = requireClient();
      const { error } = await c.auth.signOut();
      if (error) throw makeError(error);
      memoryCache.clear();
      try {
        for (let i = localStorage.length - 1; i >= 0; i--) {
          const key = localStorage.key(i);
          if (key && key.startsWith('vastrram-supabase-cache:')) localStorage.removeItem(key);
        }
      } catch (_) { /* cache cleanup is best effort */ }
    },
    onAuthStateChanged(callback) {
      const c = requireClient();
      const handler = (event, session) => {
        auth.currentUser = session?.user ? mapUser(session.user) : null;
        if (!['INITIAL_SESSION', 'SIGNED_IN', 'SIGNED_OUT', 'USER_UPDATED', 'PASSWORD_RECOVERY'].includes(event)) return;
        const mappedUser = auth.currentUser;
        // Supabase recommends keeping network work out of its auth callback lock.
        // Schedule the legacy app observer after the SDK event callback returns.
        Promise.resolve().then(() => authListeners.forEach(fn => {
          try { fn(mappedUser); } catch (err) { console.error('VastrRam auth callback failed:', err); }
        }));
      };
      authListeners.add(callback);
      const { data } = c.auth.onAuthStateChange(handler);
      return () => { authListeners.delete(callback); data?.subscription?.unsubscribe(); };
    }
  };
  function mapUser(user) {
    if (!user) return null;
    return {
      ...user,
      uid: user.id,
      getIdToken: async () => {
        const c = requireClient();
        const { data, error } = await c.auth.getSession();
        if (error) throw makeError(error);
        if (!data.session?.access_token) throw new Error('Your Supabase session expired. Sign in again.');
        return data.session.access_token;
      }
    };
  }

  global.VASTRRAM_SUPABASE = client;
  global.VASTRRAM_SUPABASE_READY = !!client;
  global.VASTRRAM_NOTIFICATION_ADMIN_UID = String(config.adminUserId || '').trim();
  global.auth = auth;
  global.db = db;
  global.firebase = { firestore: { FieldValue, Timestamp: VastrRamTimestamp, FieldPath } };
  if (!client) console.error('VastrRam: Supabase is not configured. Update assets/vastrram-supabase-config.js before deployment.');
})(window);
