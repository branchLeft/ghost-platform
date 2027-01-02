import type { AcceptableDocument } from '../generated/index.js';
import type { Handlers } from '../generated/server.js';
import { authorizeOwner, authorizeTenant, type Credentials, type Refusal } from './auth.js';
import { isGateNotConfigured, type DocumentsGate } from './documentsGate.js';
import { NO_DEMO_ID, type ProvisioningStore } from './store.js';

/**
 * The contract's operations over the in-memory store. The generated server
 * has already checked the request against the spec by the time a method here
 * runs, and checks the success response against it on the way out; the
 * `Handlers` type makes the compiler check every status and error body.
 */

function refused(why: Refusal): { status: 401 | 403; body: { code: Refusal } } {
  return { status: why === 'unauthenticated' ? 401 : 403, body: { code: why } };
}

/**
 * What a signed approval reads for a tenant, each undefined when the database does not hold it.
 * Read only while the approval is signed; each rejects when it cannot be read.
 *  - `siteNameOf`: the site name the tenant signed up under (the register's `tenant_name`).
 *  - `demoIdOf`: the demo's own id as the demo host's slot record holds it.
 */
export interface ApprovalSources {
  readonly siteNameOf: (tenantId: string) => Promise<string | undefined>;
  readonly demoIdOf: (tenantId: string) => Promise<string | undefined>;
}

export function createHandlers(
  store: ProvisioningStore,
  credentials: Credentials,
  documents: DocumentsGate,
  sources?: ApprovalSources
): Handlers {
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

    getOpenPromotionRequest(request, context) {
      const { tenant } = request.path;
      const why = authorizeTenant(credentials, context.rawRequest, tenant);
      if (why !== undefined) return Promise.resolve(refused(why));
      const open = store.openRequestOf(tenant);
      return Promise.resolve(
        open === undefined
          ? { status: 404, body: { code: 'request-not-found' } }
          : { status: 200, body: open }
      );
    },

    createPromotionRequest(request, context) {
      const { tenant } = request.path;
      const why = authorizeTenant(credentials, context.rawRequest, tenant);
      if (why !== undefined) return Promise.resolve(refused(why));
      const outcome = store.createRequest(tenant, request.body.tier, request.body.consent);
      switch (outcome.kind) {
        case 'recorded':
          return Promise.resolve({ status: 201, body: outcome.request });
        case 'no-demo':
          return Promise.resolve({ status: 404, body: { code: 'demo-not-found' } });
        case 'not-promotable':
          return Promise.resolve({ status: 409, body: { code: 'demo-not-promotable' } });
        case 'other-request-open':
          return Promise.resolve({ status: 409, body: { code: 'request-already-open' } });
        case 'consent-limit':
          return Promise.resolve({ status: 409, body: { code: 'consent-limit' } });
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

    async approvePromotionRequest(request, context) {
      const why = authorizeOwner(credentials, context.rawRequest);
      if (why !== undefined) return refused(why);
      // The owner's approval starts the promotion. Its first check, before the
      // store records or changes anything, is that the tenant has accepted the
      // current documents; a read that fails rejects here and records nothing.
      const waiting = store.getRequest(request.path.id);
      if (
        waiting?.tier === 'essentials' &&
        (waiting.state === 'pending' || waiting.state === 'failed')
      ) {
        let pending: readonly AcceptableDocument[];
        try {
          pending = await documents.pending(waiting.tenant_id);
        } catch (error) {
          // A deployment with no gate configured refuses by name; any other
          // failure to read rejects, and the generated server answers 500.
          if (isGateNotConfigured(error)) {
            return { status: 409, body: { code: 'documents-gate-not-configured' } };
          }
          throw error;
        }
        if (pending.length > 0) {
          return {
            status: 409,
            body: { code: 'documents-not-accepted', pending_documents: [...pending] },
          };
        }
      }
      // Signing on, the tenant's site name and the demo's own id are read here, in the same place,
      // and signed by the store. A value that is missing or unreadable refuses the approval by name.
      let slug: string | undefined;
      let demoId: string | undefined;
      if (sources !== undefined && waiting !== undefined && waiting.demo_id !== NO_DEMO_ID) {
        try {
          slug = await sources.siteNameOf(waiting.tenant_id);
        } catch {
          return { status: 409, body: { code: 'slug-unavailable' } };
        }
        try {
          demoId = await sources.demoIdOf(waiting.tenant_id);
        } catch {
          return { status: 409, body: { code: 'demo-id-unavailable' } };
        }
      }
      const outcome = store.approve(request.path.id, request.body?.signup_address, slug, demoId);
      switch (outcome.kind) {
        case 'approved':
          return { status: 200, body: outcome.request };
        case 'no-request':
          return { status: 404, body: { code: 'request-not-found' } };
        case 'not-approvable':
          return { status: 409, body: { code: 'not-approvable' } };
        case 'consent-missing':
          // Nothing is recorded: the request has no consent to act on, so it stays pending.
          return { status: 409, body: { code: 'consent-missing' } };
        case 'signup-address-required':
          // A problem body, the contract's 400 shape. Names the reason, never an address.
          return { status: 400, body: { status: 400, title: 'signup-address-required' } };
        case 'slug-unavailable':
          return { status: 409, body: { code: 'slug-unavailable' } };
        case 'demo-id-unavailable':
          return { status: 409, body: { code: 'demo-id-unavailable' } };
        case 'signing-failed':
          // Fails closed like an unreadable gate: nothing is recorded, and the generated server answers 500.
          throw new Error('approval signing failed');
      }
    },
  };
}

/** The mock's name for the same handlers. */
export { createHandlers as createMockHandlers };
