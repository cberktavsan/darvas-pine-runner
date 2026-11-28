// SPDX-License-Identifier: AGPL-3.0-only
// The small part of the Deno runtime the server runner uses.
declare namespace Deno {
  const stdin: { read(buffer: Uint8Array): Promise<number | null> };
  const stdout: { write(data: Uint8Array): Promise<number> };
  const env: { get(name: string): string | undefined };
  const args: string[];
  function execPath(): string;
  function exit(code: number): never;
  function addSignalListener(signal: "SIGINT" | "SIGTERM", handler: () => void): void;
  function serve(
    options: { hostname: string; port: number; onListen?: () => void },
    handler: (request: Request) => Response | Promise<Response>,
  ): unknown;

  interface ChildProcess {
    stdin: WritableStream<Uint8Array>;
    stdout: ReadableStream<Uint8Array>;
    status: Promise<{ code: number }>;
    /** Throws once the process has exited. */
    kill(signal: "SIGKILL"): void;
  }
  class Command {
    constructor(
      command: string,
      options: {
        args: string[];
        clearEnv: boolean;
        stdin: "piped";
        stdout: "piped";
        stderr: "null";
      },
    );
    spawn(): ChildProcess;
  }
}
