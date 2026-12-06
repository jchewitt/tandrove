import assert from 'node:assert/strict';
import { canonicalInput, snapshotInput } from '@tandrove/core';
import { pathPrefix } from '../../../packages/core/dist/acquisition-coverage.js';
import { reconcileAcquisition } from '../../../packages/core/dist/acquisition-reconciliation.js';
import {
  billingInvoices,
  billingScope,
} from '../src/data/tandrove-definitions.js';

// Count candidate visits for the uncontended initial read. The production decoder
// and reconciler determine batch order. This diagnostic collects no timings.
async function countVisits(rows) {
  const invoices = Array.from({ length: rows }, (_, i) => ({
    __typename: 'Invoice',
    tenantId: 'A',
    id: `INV-${i + 1}`,
    accountId: `A-ledger-${i + 1}-v1`,
    amountCents: 12000 + (i + 1) * 500,
    status: i % 2 === 0 ? 'OPEN' : 'PAID',
    user: {
      __typename: 'User',
      tenantId: 'A',
      id: `USER-${i + 1}`,
      name: `Ada ${i + 1}`,
    },
  }));
  const bound = billingInvoices.bind(
    { billing: { tenantId: 'A' } },
    billingScope,
  );
  const source = bound.asSource(async () => ({
    data: { billing: { __typename: 'Billing', tenantId: 'A', invoices } },
  }));
  const acquired = await source.read(bound.selection, {
    signal: { subscribe: () => () => {} },
  });
  const { changes, incomplete } = reconcileAcquisition({
    acquired: snapshotInput(acquired),
    known: undefined,
    requested: bound.selection,
    fetched: bound.selection,
    collection: true,
    replaceMembership: true,
    pendingInvalidations: [],
  });
  assert.equal(incomplete, undefined);

  // Precomputing keys preserves equality and search order. Count the membership
  // entry as a visit only for the full-batch search, where it is actually examined.
  const keys = new Map();
  const byRecord = new Map();
  for (const change of changes) {
    if (!('path' in change)) continue;
    const key = canonicalInput(change.record);
    keys.set(change, key);
    if (!byRecord.has(key)) byRecord.set(key, []);
    byRecord.get(key).push(change);
  }
  const objects = changes.filter((change) => change.kind === 'object');
  assert.equal(objects.length, rows);
  const visits = (indexed) => {
    let count = 0;
    for (const object of objects) {
      const key = keys.get(object);
      const candidates = indexed ? byRecord.get(key) : changes;
      const found = candidates.some((child) => {
        count++;
        return (
          keys.get(child) === key &&
          child.path.length > object.path.length &&
          pathPrefix(object.path, child.path)
        );
      });
      assert.ok(found);
    }
    return count;
  };
  return {
    rows,
    changes: changes.length,
    objectMarkers: objects.length,
    fullBatchVisits: visits(false),
    perRecordVisits: visits(true),
  };
}

for (const rows of [100, 1000]) console.log(await countVisits(rows));
