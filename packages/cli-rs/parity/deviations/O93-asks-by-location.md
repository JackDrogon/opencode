# O93: what waits for an answer is read by location

**TypeScript.** The client reads no permission or form list for a session view. Each event stream starts with what the
server's loaded instances hold pending, sent as `permission.asked` and `form.created` right after `server.connected`
(`packages/server/src/pending-interactions.ts`); on `server.connected` the store drops the requests and forms it held and
then keeps what the stream sends (`packages/client/src/solid/data.ts`). After `server.connected` it reads the info of
running sessions it lacks, but not of their ancestors. A session's root resolves through loaded parents to the first
parent that is not loaded, so a request joins its real root's family unless a session strictly between the asking one and
the root is missing. An asking session whose info is not loaded resolves to its own ID; sessions are grouped when their
resolved root IDs match.

**Rust.** The server holds permission requests and forms in memory by location, so the store reads
`GET /api/permission/request` and `GET /api/form` once per location of the family and keeps the answers by location
(`store/src/asks.rs`). Events keep them current. The reads run again after a reconnect, and once after the first
connection, for what was asked between a read and the first event stream.

- A request whose session or an ancestor is not loaded reads that session's info, one ancestor at a time, until it joins
  its family.
- On a reconnect Rust keeps what it holds until its location reads answer; TS drops it at `server.connected` and shows
  what the stream sends after it.
- Rust reads the info of a known child that the list of children lacks. TS reads no per-child list, so none tells it of a
  child deleted while the connection was down.

**Reason.** The number of requests follows the locations, not the subagents, and no waiting request is missed.
Property test: `store/tests/all/asks.rs`.
