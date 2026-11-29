declare module "e2b" {
  export class CommandExitError extends Error {
    exitCode: number;
    stdout: string;
    stderr: string;
  }

  export class SandboxNotFoundError extends Error {}
  export class TimeoutError extends Error {}
  /** The sandbox could not be reached and its state is unknown, e.g. the
   * connection to it was lost mid-stream while it was still running. */
  export class SandboxUnreachableError extends TimeoutError {}

  export interface SandboxRunResult {
    exitCode: number;
    stdout: string;
    stderr: string;
  }

  export interface SandboxBackgroundHandle {
    pid: number;
    stdout: string;
    stderr: string;
    wait(): Promise<SandboxRunResult>;
  }

  export interface SandboxApiOpts {
    apiKey?: string;
    requestTimeoutMs?: number;
  }

  export interface SandboxInfo {
    sandboxId: string;
    state: "running" | "paused";
  }

  export class Sandbox {
    sandboxId: string;
    sandboxDomain?: string;
    /** `true` when it killed the sandbox, `false` when E2B has no such sandbox for this key
     * (also the answer for a sandbox of another account). */
    static kill(sandboxId: string, opts?: SandboxApiOpts): Promise<boolean>;
    /** Throws SandboxNotFoundError when E2B has no such sandbox. */
    static getInfo(sandboxId: string, opts?: SandboxApiOpts): Promise<SandboxInfo>;
    /** `true` when it paused the sandbox, `false` on any 409 Conflict (already paused, or a
     * conflict that left it running). Throws SandboxNotFoundError when E2B has no such sandbox. */
    static pause(sandboxId: string, opts?: SandboxApiOpts & { mode?: "full" | "filesystem" }): Promise<boolean>;
    static create(
      templateOrOptions?: string | Record<string, unknown>,
      maybeOptions?: Record<string, unknown>,
    ): Promise<Sandbox>;
    static connect(
      sandboxId: string,
      options?: Record<string, unknown>,
    ): Promise<Sandbox>;
    setTimeout(timeoutMs: number): Promise<void>;
    kill(): Promise<void>;
    pause(): Promise<void>;
    files: {
      write(path: string, data: string | ArrayBuffer): Promise<unknown>;
      remove(path: string): Promise<void>;
    };
    commands: {
      run(
        command: string,
        options?: {
          background?: boolean;
          stdin?: boolean;
          cwd?: string;
          envs?: Record<string, string>;
          timeoutMs?: number;
        },
      ): Promise<SandboxRunResult | SandboxBackgroundHandle>;
      sendStdin(pid: number, input: string): Promise<void>;
      closeStdin(pid: number): Promise<void>;
    };
  }
}
