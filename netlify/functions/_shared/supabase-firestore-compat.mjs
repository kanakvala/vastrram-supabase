/* Supabase-backed Firestore compatibility layer for existing VastrRam Netlify functions. */
function normalizeError(error) {
  const result = new Error(error?.message || error?.details || String(error || 'Supabase request failed.'));
  result.code = error?.code === '42501' ? 'permission-denied' : error?.code === '23505' ? 'already-exists' : (error?.code || error?.status || 'SUPABASE_ERROR');
  result.status = error?.status;
  result.details = error?.details;
  return result;
}
function serialize(value) {
  if (value instanceof Timestamp) return { seconds: value.seconds, nanoseconds: value.nanoseconds };
  if (value instanceof Date) return { seconds: Math.floor(value.getTime() / 1000), nanoseconds: (value.getTime() % 1000) * 1e6 };
  if (Array.isArray(value)) return value.map(serialize);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, serialize(item)]));
  return value;
}
function decode(value) {
  if (Array.isArray(value)) return value.map(decode);
  if (!value || typeof value !== 'object') return value;
  const keys = Object.keys(value);
  if (value.__vastrramBackupType === 'timestamp'
    && Number.isFinite(Number(value.seconds))
    && Number.isFinite(Number(value.nanoseconds || 0))) {
    return new Timestamp(Number(value.seconds), Number(value.nanoseconds || 0));
  }
  if (Number.isFinite(Number(value.seconds)) && Number.isFinite(Number(value.nanoseconds || 0)) && keys.every(k => ['seconds', 'nanoseconds'].includes(k))) {
    return new Timestamp(Number(value.seconds), Number(value.nanoseconds || 0));
  }
  return Object.fromEntries(keys.map(key => [key, decode(value[key])]));
}
function millis(value) {
  if (value == null) return null;
  if (value instanceof Date) return value.getTime();
  if (typeof value.toMillis === 'function') return value.toMillis();
  if (typeof value.toDate === 'function') return value.toDate().getTime();
  if (typeof value === 'object' && Number.isFinite(Number(value.seconds))) return Number(value.seconds) * 1000 + Number(value.nanoseconds || 0) / 1e6;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}
function cmp(a, b) {
  const am = millis(a), bm = millis(b);
  if (am !== null && bm !== null) return am - bm;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (a == null || b == null) return a == null ? (b == null ? 0 : -1) : 1;
  return String(a).localeCompare(String(b));
}
function field(data, name) {
  return String(name).split('.').reduce((v, k) => v == null ? undefined : v[k], data);
}
function matches(doc, item) {
  const actual = item.field === '__document_id__' ? doc.id : field(doc.data, item.field);
  switch (item.op) {
    case '==': return cmp(actual, item.value) === 0;
    case '!=': return cmp(actual, item.value) !== 0;
    case 'in': return Array.isArray(item.value) && item.value.some(v => cmp(actual, v) === 0);
    case '>': return actual != null && cmp(actual, item.value) > 0;
    case '>=': return actual != null && cmp(actual, item.value) >= 0;
    case '<': return actual != null && cmp(actual, item.value) < 0;
    case '<=': return actual != null && cmp(actual, item.value) <= 0;
    default: throw new Error(`Unsupported query operator: ${item.op}`);
  }
}
function sorted(docs, orderings) {
  return docs.sort((a, b) => {
    for (const item of orderings) {
      const av = item.field === '__document_id__' ? a.id : field(a.data, item.field);
      const bv = item.field === '__document_id__' ? b.id : field(b.data, item.field);
      const result = cmp(av, bv);
      if (result) return item.direction === 'desc' ? -result : result;
    }
    return a.id.localeCompare(b.id);
  });
}

export class Timestamp {
  constructor(seconds, nanoseconds = 0) { this.seconds = Math.trunc(Number(seconds) || 0); this.nanoseconds = Math.max(0, Math.min(999999999, Math.trunc(Number(nanoseconds) || 0))); }
  toDate() { return new Date(this.toMillis()); }
  toMillis() { return this.seconds * 1000 + this.nanoseconds / 1e6; }
  toJSON() { return { seconds: this.seconds, nanoseconds: this.nanoseconds }; }
  static fromDate(date) { return Timestamp.fromMillis(date.getTime()); }
  static fromMillis(ms) { const n = Number(ms), seconds = Math.floor(n / 1000); return new Timestamp(seconds, Math.floor((n - seconds * 1000) * 1e6)); }
  static now() { return Timestamp.fromMillis(Date.now()); }
}
// Match the special-value markers implemented by the already-installed Phase 1 SQL.
export const FieldValue = Object.freeze({
  serverTimestamp: () => ({ __vastrramSupabaseType: 'serverTimestamp' }),
  delete: () => ({ __vastrramSupabaseType: 'delete' })
});
export const FieldPath = Object.freeze({ documentId: () => '__document_id__' });

class DocSnapshot {
  constructor(ref, row) { this.ref = ref; this.id = ref.id; this.exists = !!row; this.row = row || null; this._version = Number(row?.version || 0); }
  data() { return this.row ? decode(this.row.data || {}) : undefined; }
  get(name) { return field(this.data(), name); }
}
class QuerySnapshot {
  constructor(docs) { this.docs = docs; this.size = docs.length; this.empty = docs.length === 0; }
  forEach(callback) { this.docs.forEach(callback); }
}
class DocRef {
  constructor(db, path) {
    this.db = db; this.path = String(path).replace(/^\/+|\/+$/g, '');
    const parts = this.path.split('/'); if (!this.path || parts.length % 2 !== 0) throw new Error(`Invalid document path: ${path}`);
    this.id = parts.at(-1);
  }
  collection(name) { return new CollectionRef(this.db, `${this.path}/${name}`); }
  async get() {
    const { data, error } = await this.db.client.from('vastrram_documents').select('path,collection_path,doc_id,data,version,updated_at').eq('path', this.path).maybeSingle();
    if (error) throw normalizeError(error);
    return new DocSnapshot(this, data);
  }
  async set(data, options) { await commit(this.db.client, [{ type: 'set', path: this.path, data: serialize(data), merge: !!options?.merge }]); }
  async update(data) { await commit(this.db.client, [{ type: 'update', path: this.path, data: serialize(data), merge: true }]); }
  async delete() { await commit(this.db.client, [{ type: 'delete', path: this.path }]); }
}
// Conservative server-side equality pushdown for the stable top-level fields
// used by VastrRam. The existing JSONB GIN index supports these containment reads.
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

class QueryRef {
  constructor(db, path, filters = [], orderings = [], max = null, cursor = null) {
    this.db = db; this.path = String(path).replace(/^\/+|\/+$/g, '');
    if (!this.path || this.path.split('/').length % 2 !== 1) throw new Error(`Invalid collection path: ${path}`);
    this.filters = filters; this.orderings = orderings; this.max = max; this.cursor = cursor;
  }
  where(name, op, value) { return new QueryRef(this.db, this.path, [...this.filters, { field: name === '__document_id__' ? name : String(name), op, value: serialize(value) }], this.orderings, this.max, this.cursor); }
  orderBy(name, direction = 'asc') { return new QueryRef(this.db, this.path, this.filters, [...this.orderings, { field: name === '__document_id__' ? name : String(name), direction: direction === 'desc' ? 'desc' : 'asc' }], this.max, this.cursor); }
  limit(value) { return new QueryRef(this.db, this.path, this.filters, this.orderings, Math.max(0, Number(value) || 0), this.cursor); }
  startAfter(...values) { return new QueryRef(this.db, this.path, this.filters, this.orderings, this.max, { values }); }
  async get() {
    const rows = [];
    const baseQuery = this.db.client.from('vastrram_documents')
      .select('path,collection_path,doc_id,data,version,updated_at')
      .eq('collection_path', this.path);
    const optimized = applyServerSafeFilters(baseQuery, this.filters);
    const canLimitOnServer = optimized.pushed === this.filters.length
      && this.orderings.length === 0 && !this.cursor && this.max !== null;
    const query = optimized.query.order('path', { ascending: true });
    if (canLimitOnServer) {
      const { data, error } = await query.limit(this.max);
      if (error) throw normalizeError(error);
      rows.push(...(data || []));
    } else {
      // PostgREST defaults to 1,000 rows. Keep explicit paging, but page only
      // the matching server-side subset instead of the entire collection.
      for (let offset = 0; ; offset += 1000) {
        const { data, error } = await query.range(offset, offset + 999);
        if (error) throw normalizeError(error);
        const page = data || [];
        rows.push(...page);
        if (page.length < 1000) break;
      }
    }
    let docs = rows.map(row => new DocSnapshot(new DocRef(this.db, row.path), row));
    docs = docs.filter(doc => this.filters.every(item => matches({ id: doc.id, data: doc.data() }, item)));
    docs = sorted(docs, this.orderings);
    if (this.cursor?.values?.length) {
      const values = this.cursor.values;
      if (values.length === 1 && typeof values[0] === 'string' && (!this.orderings.length || this.orderings[0].field === '__document_id__')) docs = docs.filter(doc => doc.id > values[0]);
      else docs = docs.filter(doc => {
        for (let i = 0; i < Math.min(values.length, this.orderings.length); i++) {
          const o = this.orderings[i], v = o.field === '__document_id__' ? doc.id : field(doc.data(), o.field), c = cmp(v, values[i]);
          if (c) return o.direction === 'desc' ? c < 0 : c > 0;
        }
        return false;
      });
    }
    if (this.max !== null) docs = docs.slice(0, this.max);
    return new QuerySnapshot(docs);
  }
}
class CollectionRef extends QueryRef {
  doc(id) { return new DocRef(this.db, `${this.path}/${id == null ? cryptoRandomId() : String(id)}`); }
  async add(data) { const ref = this.doc(); await ref.set(data); return ref; }
}
function cryptoRandomId() { return globalThis.crypto?.randomUUID?.().replace(/-/g, '').slice(0, 20) || `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`; }
async function commit(client, ops, readVersions = [], queryGuards = []) {
  const { data, error } = await client.rpc('vastrram_commit_documents', { p_ops: ops, p_read_versions: readVersions, p_query_guards: queryGuards });
  if (error) throw normalizeError(error);
  return data;
}
class Batch {
  constructor(db) { this.db = db; this.ops = []; this.done = false; }
  _add(type, ref, data, options) {
    if (this.done) throw new Error('This batch has already been committed.');
    this.ops.push({ type, path: ref.path, ...(data === undefined ? {} : { data: serialize(data) }), ...(type === 'set' ? { merge: !!options?.merge } : {}) });
    if (this.ops.length > 500) throw new Error('A Supabase write batch cannot exceed 500 operations.');
    return this;
  }
  set(ref, data, options) { return this._add('set', ref, data, options); }
  update(ref, data) { return this._add('update', ref, data); }
  delete(ref) { return this._add('delete', ref); }
  async commit() { this.done = true; return commit(this.db.client, this.ops); }
}
class Transaction {
  constructor(db) { this.db = db; this.reads = new Map(); this.guards = []; this.ops = []; this.wrote = false; }
  async get(target) {
    if (this.wrote) throw new Error('VastrRam transactions must complete all reads before writes.');
    if (target instanceof DocRef) {
      const snap = await target.get(); this.reads.set(target.path, snap._version); return snap;
    }
    if (target instanceof QueryRef) {
      const snap = await target.get();
      this.guards.push({ collection_path: target.path, filters: target.filters.map(f => ({ field: f.field, op: f.op, value: serialize(f.value) })), docs: snap.docs.map(d => ({ path: d.ref.path, version: d._version })) });
      return snap;
    }
    throw new Error('Transaction.get expects a document or query reference.');
  }
  create(ref, data) { this.wrote = true; this.ops.push({ type: 'create', path: ref.path, data: serialize(data) }); return this; }
  set(ref, data, options) { this.wrote = true; this.ops.push({ type: 'set', path: ref.path, data: serialize(data), merge: !!options?.merge }); return this; }
  update(ref, data) { this.wrote = true; this.ops.push({ type: 'update', path: ref.path, data: serialize(data), merge: true }); return this; }
  delete(ref) { this.wrote = true; this.ops.push({ type: 'delete', path: ref.path }); return this; }
  async commit() { return commit(this.db.client, this.ops, [...this.reads].map(([path, version]) => ({ path, version })), this.guards); }
}

export function getFirestoreCompat(client) {
  const db = {
    client,
    collection: name => new CollectionRef(db, String(name)),
    doc: path => new DocRef(db, path),
    batch: () => new Batch(db),
    runTransaction: async callback => { const tx = new Transaction(db); const result = await callback(tx); await tx.commit(); return result; }
  };
  return db;
}
export function getFieldValue() { return FieldValue; }
