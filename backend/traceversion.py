"""The trace format's version, in one place.

The parser, the share endpoint and both footers read this, so a format bump cannot leave one of them behind.
TRACE_FORMAT.md documents the same string; the recorded .trace.json files carry it in `schema_version`.
"""

TRACE_SCHEMA = "codeviz.trace/1.0"
TRACE_VERSION = TRACE_SCHEMA.split("/", 1)[1]     # "1.0", the part the footer prints
