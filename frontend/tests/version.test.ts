// The footer's numbers are read from one place each, and this pins that wiring: the app version is package.json's,
// and the trace version is the schema the parser accepts, so the footer cannot advertise a format this build rejects.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { APP_VERSION, APP_VERSION_SHORT, TRACE_SCHEMA, TRACE_VERSION } from '../src/version';
import { parseTrace } from '../src/parseTrace';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };

describe('the versions the footer shows', () => {
  it('takes the app version from package.json', () => {
    expect(APP_VERSION).toBe(pkg.version);
    expect(APP_VERSION_SHORT).toBe(pkg.version.split('.').slice(0, 2).join('.'));
  });

  it('takes the trace version from the schema the parser accepts', () => {
    expect(TRACE_SCHEMA).toBe('codeviz.trace/1.0');
    expect(TRACE_VERSION).toBe('1.0');
    const minimal = JSON.stringify({
      schema_version: TRACE_SCHEMA, source: 'x = 1\n', runtime: { implementation: 'cpython', version: '3.12' },
      limits: { wall_seconds: 5, events: 100, output_chars: 1000 }, events: [], status: 'ok', complete: true,
    });
    expect(parseTrace(minimal).schema_version).toBe(TRACE_SCHEMA);
    expect(() => parseTrace(minimal.replace(TRACE_SCHEMA, 'codeviz.trace/2.0'))).toThrow(/schema_version/);
  });
});
