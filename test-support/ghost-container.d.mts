// Types for ghost-container.mjs as the TypeScript image tests use it.
export interface ContainerReply {
  readonly status: number;
  readonly text: string;
  readonly headers: Record<string, string | string[] | undefined>;
}

export class GhostContainer {
  readonly name: string;
  readonly port: number;
  constructor(name: string, port: number);
  waitForHome(): Promise<{ ok: boolean; detail: string }>;
  logs(): string;
  static start(extraEnv?: Record<string, string>): Promise<GhostContainer>;
  request(
    method: string,
    path: string,
    body?: unknown,
    headers?: Record<string, string>
  ): Promise<ContainerReply>;
  remove(): void;
}
