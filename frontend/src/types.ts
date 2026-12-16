import type { TRACE_SCHEMA } from './version';
export type Value =
  | { kind: 'scalar'; type: string; value: string | number | boolean | null; truncated?: boolean }
  | { kind: 'ref'; id: string; cell?: number }   // cell: points at that item of the array `id` (C++ int* p = &a[3])
  | { kind: 'opaque'; type: string }
  | { kind: 'truncated'; type: string };
export interface HeapNode {
  type: string; items?: Value[]; entries?: [Value, Value][];
  fields?: Record<string, Value>; length?: number; truncated?: boolean; opaque?: boolean; orphan?: boolean;
  // M5, C++ only. Optional extras: readers that do not know them ignore them.
  storage?: 'stack' | 'heap' | 'global' | 'unknown'; address?: string; freed?: boolean; element_type?: string;
}
// M5: findings from the compiler, the scanner, the memory checker and the run itself.
export interface Diagnostic {
  source: string; severity: 'error' | 'warning' | 'info'; kind: string; message: string; line?: number; column?: number;
  freed_line?: number; allocated_line?: number;
}
export interface Frame { depth: number; function: string; line: number; locals: Record<string, Value> }
// One element a line touched: which captured object, which cell or key, and whether it was read or written.
// `exact: false` means the tracer only knows the line, not the element (a guess, drawn dashed); Python never sends it.
export type AccessMode = 'read' | 'write' | 'readwrite';
export interface AccessMark { id: string; mode: AccessMode; line: number; cell?: number; key?: string | number | boolean | null; field?: string; exact?: boolean }
export interface TraceEvent {
  step: number; event: 'call' | 'line' | 'return' | 'exception'; line: number;
  frames: Frame[]; heap: Record<string, HeapNode>; stdout: string; stderr: string;
  truncated: string[]; return_value?: Value; exception_type?: string;
  accesses?: AccessMark[];   // optional: recordings made before access marking have no such field
  unreached_heap?: { count: number; bytes: number };
}
export type RunStatus = 'ok' | 'error' | 'timeout' | 'trace_limit' | 'output_limit' | 'unsupported' | 'worker_error';
export type LimitKind = 'events' | 'objects' | 'stack_depth' | 'output_chars' | 'wall_time' | 'step_time' | 'cpu_time' | 'memory' | 'recording_size';
export interface Trace {
  limit_hit?: { kind: LimitKind; limit?: number };   // which limit ended the run, when one did
  schema_version: typeof TRACE_SCHEMA; source: string;
  runtime: { implementation: string; version: string };
  limits: { wall_seconds: number; events: number; output_chars: number };
  events: TraceEvent[]; status: RunStatus; complete: boolean;
  stdout?: string; stderr?: string; error?: { type: string; line?: number; column?: number; message?: string };
  resource_limits_applied?: boolean;
  diagnostics?: Diagnostic[]; exit_code?: number; compile_ms?: number; trace_ms?: number;
  start_line?: number;   // recorded only from the first time this line was about to run (the steps before it ran unrecorded)
}
