// The numbers the footer shows, each read from the place that already owns it.
// The app version is package.json's, so a release bumps it once and the footer follows.
// The trace version is the schema this build accepts, so the footer cannot advertise a format the parser would reject.
import pkg from '../package.json';

export const APP_VERSION = pkg.version;                       // "1.2.0"
export const APP_VERSION_SHORT = APP_VERSION.split('.').slice(0, 2).join('.');   // "1.2"
export const TRACE_SCHEMA = 'codeviz.trace/1.0';
export const TRACE_VERSION = TRACE_SCHEMA.slice(TRACE_SCHEMA.indexOf('/') + 1);  // "1.0"
