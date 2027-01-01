// Types for ghost-admin.mjs as the TypeScript image tests use it.
export interface AdminReply {
  readonly status: number;
  readonly text: string;
  readonly body: unknown;
  readonly headers: Record<string, string | string[] | undefined>;
}

export class GhostAdmin {
  constructor(container: unknown);
  setupOwner(owner: {
    email: string;
    password: string;
    name?: string;
    siteTitle?: string;
  }): Promise<void>;
  call(
    method: string,
    path: string,
    body?: unknown,
    headers?: Record<string, string>
  ): Promise<AdminReply>;
  json(path: string): Promise<unknown>;
  signIn(owner: { email: string; password: string }): Promise<void>;
  createPost(post: Record<string, unknown>): Promise<void>;
  createMember(member: Record<string, unknown>): Promise<void>;
  setSettings(entries: Record<string, unknown>): Promise<void>;
  createTag(tag: { name: string; slug: string }): Promise<void>;
}
