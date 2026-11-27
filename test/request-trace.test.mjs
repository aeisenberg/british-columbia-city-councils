import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { traceResource } from '../scripts/request-trace.mjs';

test('PDF trace logs navigation and fetch responses without query secrets', () => {
  const context = new EventEmitter();
  const records = [];
  const target = 'https://council.vancouver.ca/documents/agenda.pdf?token=secret';
  const stop = traceResource(context, target, record => records.push(record));
  const navigation = {
    url: () => target,
    redirectedFrom: () => null,
    isNavigationRequest: () => true,
    resourceType: () => 'document',
    method: () => 'GET',
  };
  const redirect = {
    url: () => 'https://council.vancouver.ca/documents/final.pdf?token=secret',
    redirectedFrom: () => navigation,
    isNavigationRequest: () => true,
    resourceType: () => 'document',
    method: () => 'GET',
  };
  const fetch = {
    url: () => target,
    redirectedFrom: () => null,
    isNavigationRequest: () => false,
    resourceType: () => 'fetch',
    method: () => 'GET',
  };
  const emitResponse = (request, status, cfRay) => context.emit('response', {
    request: () => request,
    status: () => status,
    headers: () => ({ 'cf-ray': cfRay }),
  });

  context.emit('request', navigation);
  emitResponse(navigation, 302, 'ray-redirect');
  context.emit('request', redirect);
  emitResponse(redirect, 403, 'ray-blocked');
  context.emit('request', fetch);
  emitResponse(fetch, 200, 'ray-fetch');
  stop();

  assert.deepEqual(records, [
    {
      type: 'navigation',
      method: 'GET',
      url: 'https://council.vancouver.ca/documents/agenda.pdf',
      redirectChain: ['https://council.vancouver.ca/documents/agenda.pdf'],
      status: 302,
      cfRay: 'ray-redirect',
    },
    {
      type: 'navigation',
      method: 'GET',
      url: 'https://council.vancouver.ca/documents/final.pdf',
      redirectChain: [
        'https://council.vancouver.ca/documents/agenda.pdf',
        'https://council.vancouver.ca/documents/final.pdf',
      ],
      status: 403,
      cfRay: 'ray-blocked',
    },
    {
      type: 'fetch',
      method: 'GET',
      url: 'https://council.vancouver.ca/documents/agenda.pdf',
      redirectChain: ['https://council.vancouver.ca/documents/agenda.pdf'],
      status: 200,
      cfRay: 'ray-fetch',
    },
  ]);
  assert.doesNotMatch(JSON.stringify(records), /secret/);
});
