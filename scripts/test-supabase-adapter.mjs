#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { getFirestoreCompat } from '../netlify/functions/_shared/supabase-firestore-compat.mjs';
import assert from 'node:assert/strict';

const source = await readFile(new URL('../assets/vastrram-supabase-compat.v3.js', import.meta.url), 'utf8');
const calls = [];
const listeners = [];
const cache = new Map();
// Representative rows for payment-history queries. These mimic the imported JSONB documents.
const queryRows = [
  { path: 'paymentAllocations/PAY-TEST-400__O-SVMNZN', collection_path: 'paymentAllocations', doc_id: 'PAY-TEST-400__O-SVMNZN', data: { paymentId: 'PAY-TEST-400', customerId: 'C-V7DVYM', orderId: 'O-SVMNZN', amount: 400, allocationType: 'PAYMENT' }, version: 1 },
  { path: 'paymentAllocations/PAY-OTHER-300__O-OTHER', collection_path: 'paymentAllocations', doc_id: 'PAY-OTHER-300__O-OTHER', data: { paymentId: 'PAY-OTHER-300', customerId: 'C-OTHER', orderId: 'O-OTHER', amount: 300, allocationType: 'PAYMENT' }, version: 1 },
  { path: 'payments/PAY-TEST-400', collection_path: 'payments', doc_id: 'PAY-TEST-400', data: { paymentId: 'PAY-TEST-400', customerId: 'C-V7DVYM', orderId: 'O-SVMNZN', amount: 400, paymentMode: 'UPI' }, version: 1 },
  { path: 'payments/PAY-TEST-900', collection_path: 'payments', doc_id: 'PAY-TEST-900', data: { paymentId: 'PAY-TEST-900', customerId: 'C-V7DVYM', orderId: 'O-OTHER', amount: 900, paymentMode: 'Cash' }, version: 1 },
  { path: 'payments/PAY-OTHER-300', collection_path: 'payments', doc_id: 'PAY-OTHER-300', data: { paymentId: 'PAY-OTHER-300', customerId: 'C-OTHER', orderId: 'O-OTHER', amount: 300, paymentMode: 'UPI' }, version: 1 }
];
const localStorage = {
  get length() { return cache.size; },
  key(index) { return [...cache.keys()][index] ?? null; },
  getItem(key) { return cache.has(key) ? cache.get(key) : null; },
  setItem(key, value) { cache.set(key, String(value)); },
  removeItem(key) { cache.delete(key); }
};
let authHandler = null;
let currentUser = null;

function makeBuilder(table) {
  const state = { table, clauses: [], range: [0, 999], single: false };
  const builder = {
    select(value) { state.select = value; return builder; },
    eq(field, value) { state.clauses.push([field, value]); return builder; },
    order(field, options) { state.order = [field, options]; return builder; },
    range(from, to) {
      state.range = [from, to];
      calls.push(['range', table, from, to]);
      let rows = queryRows.filter(row => state.clauses.every(([field, value]) => row[field] === value));
      if (state.order) {
        const [field, options] = state.order;
        rows = [...rows].sort((a, b) => String(a[field] ?? '').localeCompare(String(b[field] ?? '')) * (options?.ascending === false ? -1 : 1));
      }
      return Promise.resolve({ data: rows.slice(from, to + 1), error: null });
    },
    maybeSingle() { state.single = true; return Promise.resolve({ data: { path: 'customers/C-000001', collection_path: 'customers', doc_id: 'C-000001', data: { name: 'Test Customer', createdAt: { __vastrramBackupType: 'timestamp', seconds: 1700000000, nanoseconds: 0 } }, version: 3 }, error: null }); }
  };
  return builder;
}
const client = {
  auth: {
    async signInWithPassword({ email }) {
      currentUser = { id: '00000000-0000-4000-8000-000000000001', email };
      authHandler?.('SIGNED_IN', { user: currentUser, access_token: 'access-token' });
      return { data: { user: currentUser }, error: null };
    },
    async signOut() { currentUser = null; authHandler?.('SIGNED_OUT', null); return { error: null }; },
    onAuthStateChange(callback) { authHandler = callback; callback('INITIAL_SESSION', null); return { data: { subscription: { unsubscribe() {} } } }; },
    async getSession() { return { data: { session: { access_token: 'access-token' } }, error: null }; }
  },
  from(table) { calls.push(['from', table]); return makeBuilder(table); },
  async rpc(name, args) {
    calls.push(['rpc', name, args]);
    if (name === 'vastrram_public_read_document') {
      return { data: { customerId: 'C-000001', name: 'Token Customer' }, error: null };
    }
    if (name === 'vastrram_public_list_invoices') {
      return { data: [{ id: 'O-000001', data: { amount: 100 } }], error: null };
    }
    return { data: { ok: true, changed: args.p_ops?.length || 0 }, error: null };
  },
  channel(name) {
    return {
      on(event, filter, callback) { listeners.push({ name, event, filter, callback }); return this; },
      subscribe(callback) { callback?.('SUBSCRIBED'); return this; }
    };
  },
  removeChannel() { return Promise.resolve('ok'); }
};
const windowObject = {
  VASTRRAM_SUPABASE_CONFIG: {
    url: 'https://test-project.supabase.co',
    publishableKey: 'sb_publishable_test_key_for_adapter_smoke_test_123',
    adminUserId: '00000000-0000-4000-8000-000000000001'
  },
  supabase: { createClient() { return client; } },
  crypto: {
    randomUUID: () => '00000000-0000-4000-8000-000000000001',
    getRandomValues: bytes => bytes.fill(7)
  }
};
const sandbox = { window: windowObject, localStorage, console, Promise, Map, Set, Date, Math, JSON, Error, URL, Uint8Array, Number, String, Object, Array, RegExp };
vm.runInNewContext(source, sandbox, { filename: 'vastrram-supabase-compat.v3.js' });

assert.equal(windowObject.VASTRRAM_SUPABASE_READY, true, 'adapter initializes with a valid public project config');
const auth = windowObject.auth;
const db = windowObject.db;
auth.onAuthStateChanged(() => {});

// Anonymous customer account and invoice access must use the path-scoped RPCs.
const account = await db.collection('publicCustomerAccounts').doc('private-token').get();
assert.equal(account.exists, true);
assert.equal(calls.at(-1)[1], 'vastrram_public_read_document');
assert.equal(account.data().customerId, 'C-000001', 'public document RPC body is wrapped as a document snapshot');
const invoiceRows = await db.collection('publicCustomerAccounts').doc('private-token').collection('invoices').get();
assert.equal(invoiceRows.size, 1);
assert.equal(calls.at(-1)[1], 'vastrram_public_list_invoices');
assert.equal(calls.at(-1)[2].p_token, 'private-token', 'invoice RPC receives only the account token');
assert.equal(invoiceRows.docs[0].ref.path, 'publicCustomerAccounts/private-token/invoices/O-000001', 'invoice document paths are rebuilt from the token-scoped response');
await assert.rejects(() => db.collection('customers').doc('C-000001').get(), /Sign in is required/);

// Supabase Auth maps the current user to the legacy UID shape used by VastrRam.
await auth.signInWithEmailAndPassword('admin@example.invalid', 'not-a-real-password');
assert.equal(auth.currentUser.uid, '00000000-0000-4000-8000-000000000001');
assert.equal(await auth.currentUser.getIdToken(), 'access-token');

// Regression coverage for the filtered reads used by all payment-history views.
// The order history reads allocations/payments by orderId; the customer popup reads
// receipts/allocations by customerId; sorting must use the decoded document data.
const orderAllocations = await db.collection('paymentAllocations').where('orderId', '==', 'O-SVMNZN').get();
assert.equal(orderAllocations.size, 1, 'order history must find the matching payment allocation');
assert.equal(orderAllocations.docs[0].data().amount, 400);
const orderPayments = await db.collection('payments').where('orderId', '==', 'O-SVMNZN').get();
assert.equal(orderPayments.size, 1, 'order history must find the receipt linked to the order');
assert.equal(orderPayments.docs[0].id, 'PAY-TEST-400');
const customerPayments = await db.collection('payments').where('customerId', '==', 'C-V7DVYM').get();
assert.equal(customerPayments.size, 2, 'customer history must find all receipts for the customer and exclude other customers');
const orderedCustomerPayments = await db.collection('payments').where('customerId', '==', 'C-V7DVYM').orderBy('amount', 'desc').get();
assert.equal(orderedCustomerPayments.docs[0].id, 'PAY-TEST-900', 'orderBy must sort by document field data, not the data() method');
const customerAllocations = await db.collection('paymentAllocations').where('customerId', '==', 'C-V7DVYM').get();
assert.equal(customerAllocations.size, 1, 'customer history must find the customer-linked allocation');
const paymentAllocations = await db.collection('paymentAllocations').where('paymentId', '==', 'PAY-TEST-400').get();
assert.equal(paymentAllocations.size, 1, 'payment detail history must find allocations by paymentId');

// Existing Firestore-compatible reads, create-only writes, batches and transactions route to Supabase.
const customer = await db.collection('customers').doc('C-000001').get();
assert.equal(customer.data().name, 'Test Customer');
assert.equal(customer.data().createdAt.toMillis(), 1700000000000, 'Phase 1 timestamp marker decodes to the Firestore-compatible Timestamp type');
await db.collection('customers').doc('C-000002').create({ name: 'New Customer' });
await db.collection('customers').doc('C-000001').update({ city: 'Rajkot' });
const batch = db.batch();
batch.set(db.collection('settings').doc('dashboard'), { deliveryWindowDays: 7 }, { merge: true });
await batch.commit();
await db.runTransaction(async tx => {
  const snap = await tx.get(db.collection('customers').doc('C-000001'));
  assert.equal(snap.exists, true);
  tx.update(db.collection('customers').doc('C-000001'), { name: 'Updated Customer' });
});
const browserCommit = calls.find(call => call[0] === 'rpc' && call[1] === 'vastrram_commit_documents');
assert.ok(browserCommit, 'browser commits use the Phase 1-compatible RPC name');
assert.ok(Array.isArray(browserCommit[2].p_ops), 'browser commit uses p_ops');
assert.ok(Array.isArray(browserCommit[2].p_read_versions), 'browser commit sends read-version guards');
assert.ok(Array.isArray(browserCommit[2].p_query_guards), 'browser commit sends query guards');
assert.equal(windowObject.firebase.firestore.FieldValue.serverTimestamp().__vastrramSupabaseType, 'serverTimestamp', 'server timestamp marker matches the Phase 1 SQL helper');
assert.equal(windowObject.firebase.firestore.FieldValue.delete().__vastrramSupabaseType, 'delete', 'delete marker matches the Phase 1 SQL helper');

let receivedSnapshot = false;
const unsubscribe = db.collection('orders').onSnapshot(snapshot => { receivedSnapshot = snapshot.empty; });
assert.equal(typeof unsubscribe, 'function');
assert.equal(listeners.length, 1);
assert.equal(Object.hasOwn(listeners[0].filter, 'filter'), false, 'Realtime subscription must not use a server-side collection_path filter, so deletes are not missed');
await new Promise(resolve => setTimeout(resolve, 0));
const beforeOtherCollectionEvent = calls.filter(call => call[0] === 'range').length;
listeners[0].callback({ new: { collection_path: 'customers' }, old: null });
await new Promise(resolve => setTimeout(resolve, 0));
assert.equal(calls.filter(call => call[0] === 'range').length, beforeOtherCollectionEvent, 'unrelated Realtime changes must not refresh this collection');
listeners[0].callback({ eventType: 'DELETE', new: {}, old: { collection_path: 'orders' } });
await new Promise(resolve => setTimeout(resolve, 0));
assert.equal(calls.filter(call => call[0] === 'range').length, beforeOtherCollectionEvent + 1, 'DELETE events must refresh the affected collection');
unsubscribe();

// Sign-out removes the adapter's local customer/order cache for this profile.
await auth.signOut();
assert.equal(auth.currentUser, null);
assert.equal([...cache.keys()].some(key => key.startsWith('vastrram-supabase-cache:')), false);

// The Netlify Telegram engine uses transaction.create() for idempotent queue rows.
const serverCalls = [];
const serverDb = getFirestoreCompat({
  async rpc(name, args) { serverCalls.push({ name, args }); return { data: { ok: true }, error: null }; },
  from() { throw new Error('This test does not need a server-side document read.'); }
});
await serverDb.runTransaction(async tx => {
  tx.create(serverDb.collection('settings/notifications/queue').doc('queue-entry'), { section: 'delivery' });
});
assert.equal(serverCalls.at(-1).name, 'vastrram_commit_documents');
assert.equal(serverCalls.at(-1).args.p_ops[0].type, 'create');
assert.ok(Array.isArray(serverCalls.at(-1).args.p_read_versions));
assert.ok(Array.isArray(serverCalls.at(-1).args.p_query_guards));
assert.deepEqual((await import('../netlify/functions/_shared/supabase-firestore-compat.mjs')).FieldValue.serverTimestamp(), { __vastrramSupabaseType: 'serverTimestamp' }, 'Netlify server timestamp marker matches Phase 1 SQL');

console.log('VastrRam Supabase adapter smoke test passed.');
console.log('- Anonymous customer links use path-limited RPCs.');
console.log('- Admin sign-in/session token mapping works.');
console.log('- Payment-history equality filters and field ordering return the expected documents.');
console.log('- Document, batch, transaction, Realtime and server transaction.create() interfaces initialize.')
console.log('- Sign-out removes adapter cache keys.');
