import type { CredentialProfile, CredentialRecord } from '../contracts.js';

/*
 * The credential store's record types, and the five methods the admin interface calls. This module
 * imports no SQLite driver: the controller's type check reads it (through `admin.ts`), and the
 * controller has no SQLite packages. The SQLite store (`store.ts`) implements these types and
 * re-exports them. Types only: nothing here is emitted at run time.
 */

/** A stored credential: the record the router reads, plus its key id. */
export interface StoredCredential extends CredentialRecord {
  readonly keyId: string;
  /** When the credential moved from active to disabled; null while active, and for rows disabled before the column existed. */
  readonly disabledAt: string | null;
}

export interface NewCredential {
  readonly keyId: string;
  readonly folder: string;
  readonly bucket: string;
  readonly createdAt: string;
  /** Which listener the credential is for; absent stores `media`. */
  readonly profile?: CredentialProfile;
  /** The tenant's upload ceiling in MiB; absent stores NULL, which the upload path refuses. The caller validates it; mint requires it. */
  readonly uploadCeilingMib?: number;
}

export type InsertResult =
  | { readonly ok: true; readonly credential: StoredCredential }
  /** The key id was minted before, in any state. It is never issued again. */
  | { readonly ok: false; readonly reason: 'key-id-taken' }
  /** The folder already has an active credential; disable it first. */
  | { readonly ok: false; readonly reason: 'folder-has-active-credential' };

export type DisableResult = 'disabled' | 'not-active' | 'unknown';

/** The store methods `admin.ts` calls. `SqliteCredentialStore` satisfies this; the admin code is given nothing more. */
export interface AdminCredentialStore {
  readonly insert: (credential: NewCredential) => InsertResult;
  readonly disable: (keyId: string, disabledAt: string) => DisableResult;
  readonly get: (keyId: string) => StoredCredential | undefined;
  readonly disableFolder: (folder: string, disabledAt: string) => number;
  readonly listByFolder: (folder: string) => StoredCredential[];
}
