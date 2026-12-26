# Event store prototype

A throwaway prototype that informs the design of a separate agent-log parser project. It is not a library and is never published.

It keeps three layers in one local SQLite file (Node's built-in `node:sqlite`):

| Table           | Holds                                                                   | Lifetime                       |
| --------------- | ----------------------------------------------------------------------- | ------------------------------ |
| `facts`         | Parsed agent events, append-only, keyed by their stable id              | Durable                        |
| `content`       | Conversation content, keyed by fact id (the parsers here never fill it) | May age out (`pruneContent`)   |
| `derived_lines` | Effective accounting lines                                              | Rebuilt from `facts` on demand |

Facts are replayed in event-time order, then by id, never in arrival order. Ingesting the same files again inserts nothing. Rebuilding the derived lines gives the same result before and after content is pruned. See `test/store.test.ts`.
