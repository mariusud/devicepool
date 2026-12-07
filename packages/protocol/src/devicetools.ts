import type { Point } from './index.ts';

export type Orientation = 'portrait' | 'landscapeLeft' | 'landscapeRight' | 'portraitUpsideDown';

export const ORIENTATIONS = ['portrait', 'landscapeLeft', 'landscapeRight', 'portraitUpsideDown'] as const;

export type DeviceToolOp =
  | { op: 'appLog'; bundleId?: string; since?: number; limit?: number }
  | { op: 'jsEvaluate'; expression: string; bundleId?: string }
  | { op: 'jsConsole'; bundleId?: string; since?: number; limit?: number }
  | { op: 'network'; bundleId?: string; since?: number; limit?: number }
  | { op: 'orientation'; orientation: Orientation }
  | { op: 'gesture'; gesture: 'pinch' | 'rotate'; center: Point; scale?: number; degrees?: number; durationMs?: number }
  | WorkspaceOp;

/** Ops only a workspace device (a simulator in a VM with the app's repo, a debug build and Metro) answers. */
export type WorkspaceOp =
  | ({ op: 'checkout' } & CheckoutTarget)
  | { op: 'exec'; command: string; timeoutS?: number };

export type CheckoutTarget = { pr: number; ref?: undefined } | { ref: string; pr?: undefined };

export type CheckoutResult = { ref: string; sha: string; rebuilt: boolean; ms: number };

export type ExecResult = { exitCode: number; output: string };

export const EXEC_DEFAULT_S = 300;
export const EXEC_MAX_S = 1800;
export const EXEC_OUTPUT_BYTES = 64 * 1024;
export const CHECKOUT_TIMEOUT_MS = 20 * 60_000;

export function isWorkspaceName(v: unknown): v is string {
  return typeof v === 'string' && /^[A-Za-z0-9][\w.-]{0,39}$/.test(v);
}

/** A branch, tag, sha or full ref git can fetch. Never starts with "-", so git cannot read it as an option. */
export function isGitRef(v: unknown): v is string {
  return typeof v === 'string' && /^[\w][\w./-]{0,199}$/.test(v) && !v.includes('..') && !v.endsWith('/') && !v.endsWith('.lock');
}

export type Page<T> = { items: (T & { seq: number })[]; next: number; dropped: boolean };

export type LogLine = { time: number; level: string; message: string; tag?: string };

export type AppLogPage = Page<LogLine> & { bundleId: string; running: boolean };

export type ConsoleMessage = { time: number; level: string; text: string };

export type NetworkEntry = {
  id: string;
  method: string;
  url: string;
  startedAt: number;
  status?: number;
  mimeType?: string;
  durationMs?: number;
  bytes?: number;
  error?: string;
};

export type NetworkPage = Page<NetworkEntry> & { source: 'cdp' | 'xhr-patch' };

export type EvaluateResult = { value?: unknown; description?: string; type: string; exception?: string };
