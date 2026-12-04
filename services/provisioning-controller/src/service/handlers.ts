import type { Handlers } from '../generated/server.js';
import { authorizeOwner, authorizeTenant, type Credentials, type Refusal } from './auth.js';
import type { ProvisioningStore } from './store.js';

/**
 * The contract's operations over the in-memory store. The generated server
 * has already checked the request against the spec by the time a method here
 * runs, and checks the success response against it on the way out; the
 * `Handlers` type makes the compiler check every status and error body.
 */

function refused(why: Refusal): { status: 401 | 403; body: { code: Refusal } } {
  return { status: why === 'unauthenticated' ? 401 : 403, body: { code: why } };
}

export function createHandlers(store: ProvisioningStore, credentials: Credentials): Handlers {
  return {
    getDemo(request, context) {
      const { tenant } = request.path;
      const why = authorizeTenant(credentials, context.rawRequest, tenant);
      if (why !== undefined) return Promise.resolve(refused(why));
      const demo = store.getDemo(tenant);
      return Promise.resolve(
        demo === undefined
          ? { status: 404, body: { code: 'demo-not-found' } }
          : { status: 200, body: demo }
      );
    },

    createPromotionRequest(request, context) {
      const { tenant } = request.path;
      const why = authorizeTenant(credentials, context.rawRequest, tenant);
      if (why !== undefined) return Promise.resolve(refused(why));
      const outcome = store.createRequest(tenant, request.body.tier);
      switch (outcome.kind) {
        case 'recorded':
          return Promise.resolve({ status: 201, body: outcome.request });
        case 'no-demo':
          return Promise.resolve({ status: 404, body: { code: 'demo-not-found' } });
        case 'not-promotable':
          return Promise.resolve({ status: 409, body: { code: 'demo-not-promotable' } });
        case 'other-request-open':
          return Promise.resolve({ status: 409, body: { code: 'request-already-open' } });
      }
    },

    createTicket(request, context) {
      const { tenant } = request.path;
      const why = authorizeTenant(credentials, context.rawRequest, tenant);
      if (why !== undefined) return Promise.resolve(refused(why));
      const { kind, contact, message } = request.body;
      const outcome = store.createTicket(tenant, kind, { contact, message });
      return Promise.resolve(
        outcome.kind === 'recorded'
          ? { status: 201, body: outcome.ticket }
          : { status: 409, body: { code: 'ticket-limit' } }
      );
    },

    listTickets(request, context) {
      const why = authorizeOwner(credentials, context.rawRequest);
      if (why !== undefined) return Promise.resolve(refused(why));
      return Promise.resolve({
        status: 200,
        body: { items: store.listTickets(request.query?.state, request.query?.kind) },
      });
    },

    moveTicket(request, context) {
      const why = authorizeOwner(credentials, context.rawRequest);
      if (why !== undefined) return Promise.resolve(refused(why));
      const outcome = store.moveTicket(request.path.id, request.body.state);
      switch (outcome.kind) {
        case 'moved':
          return Promise.resolve({ status: 200, body: outcome.ticket });
        case 'no-ticket':
          return Promise.resolve({ status: 404, body: { code: 'ticket-not-found' } });
        case 'illegal':
          return Promise.resolve({ status: 409, body: { code: 'illegal-transition' } });
      }
    },

    getTenant(request, context) {
      const { tenant } = request.path;
      const why = authorizeTenant(credentials, context.rawRequest, tenant);
      if (why !== undefined) return Promise.resolve(refused(why));
      const found = store.getTenant(tenant);
      return Promise.resolve(
        found === undefined
          ? { status: 404, body: { code: 'tenant-not-found' } }
          : { status: 200, body: found }
      );
    },

    listPromotionRequests(request, context) {
      const why = authorizeOwner(credentials, context.rawRequest);
      if (why !== undefined) return Promise.resolve(refused(why));
      return Promise.resolve({
        status: 200,
        body: { items: store.listRequests(request.query?.state) },
      });
    },

    listDepartures(_request, context) {
      const why = authorizeOwner(credentials, context.rawRequest);
      if (why !== undefined) return Promise.resolve(refused(why));
      return Promise.resolve({ status: 200, body: { items: store.listDepartures() } });
    },

    approveDeparture(request, context) {
      const why = authorizeOwner(credentials, context.rawRequest);
      if (why !== undefined) return Promise.resolve(refused(why));
      const outcome = store.approveDeparture(request.path.tenant);
      return Promise.resolve(
        outcome.kind === 'approved'
          ? { status: 200, body: outcome.departure }
          : { status: 404, body: { code: 'tenant-not-found' } }
      );
    },

    approvePromotionRequest(request, context) {
      const why = authorizeOwner(credentials, context.rawRequest);
      if (why !== undefined) return Promise.resolve(refused(why));
      const outcome = store.approve(request.path.id, request.body?.signup_address);
      switch (outcome.kind) {
        case 'approved':
          return Promise.resolve({ status: 200, body: outcome.request });
        case 'no-request':
          return Promise.resolve({ status: 404, body: { code: 'request-not-found' } });
        case 'not-approvable':
          return Promise.resolve({ status: 409, body: { code: 'not-approvable' } });
        case 'signup-address-required':
          // A problem body, the contract's 400 shape. Names the reason, never an address.
          return Promise.resolve({
            status: 400,
            body: { status: 400, title: 'signup-address-required' },
          });
      }
    },
  };
}

/** The mock's name for the same handlers. */
export { createHandlers as createMockHandlers };
