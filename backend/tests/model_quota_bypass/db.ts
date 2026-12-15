// Shared database for every function instance in one test.
//
// Concurrent queries are the check-then-use case. Reads that are already in
// flight are answered from the snapshot taken before any write in that same
// round, which is what a second instance observes when it reads before the
// first instance's write commits. Writes in that round then commit in arrival
// order. A fix that reads the cap, then calls the provider, then writes, still
// lets both callers pass. A fix that commits the usage row before it reads the
// cap sees the other caller's row.

import type { DbOp, DbResult, Filter, QueryOp } from "./protocol.ts";

type Row = Record<string, unknown>;

type Queued = {
  requestId: string;
  op: QueryOp;
  resolve: (result: DbResult) => void;
};

function compare(left: unknown, right: unknown): number {
  if (typeof left === "number" && typeof right === "number") return left - right;
  return String(left).localeCompare(String(right));
}

function matches(row: Row, filters: Filter[]): boolean {
  for (const filter of filters) {
    const value = row[filter.col];
    if (filter.op === "eq" && value !== filter.val) return false;
    if (filter.op === "neq" && value === filter.val) return false;
    if (filter.op === "in" && !Array.isArray(filter.val)) return false;
    if (filter.op === "in" && !(filter.val as unknown[]).includes(value)) return false;
    if (filter.op === "gt" && !(compare(value, filter.val) > 0)) return false;
    if (filter.op === "gte" && !(compare(value, filter.val) >= 0)) return false;
    if (filter.op === "lt" && !(compare(value, filter.val) < 0)) return false;
    if (filter.op === "lte" && !(compare(value, filter.val) <= 0)) return false;
  }
  return true;
}

export class SharedDb {
  private readonly tables = new Map<string, Row[]>();
  private readonly sessions = new Map<string, Record<string, unknown>>();
  private readonly raceIds = new Set<string>();
  private readonly queue: Queued[] = [];
  private genericId = 1;
  private messageId = 1;

  session(token: string, claims: Record<string, unknown>): void {
    this.sessions.set(token, claims);
  }

  armRace(requestIds: string[]): void {
    this.raceIds.clear();
    for (const id of requestIds) this.raceIds.add(id);
  }

  noteFinished(requestId: string): void {
    this.raceIds.delete(requestId);
    this.flush();
  }

  dispatch(requestId: string, op: DbOp): Promise<DbResult> {
    if (op.kind === "getClaims" || this.raceIds.size === 0) {
      return Promise.resolve(this.apply(op));
    }
    return new Promise((resolve) => {
      this.queue.push({ requestId, op, resolve });
      this.flush();
    });
  }

  private flush(): void {
    if (this.queue.length === 0) return;
    const waiting = new Set(this.queue.map((item) => item.requestId));
    for (const id of this.raceIds) {
      if (!waiting.has(id)) return;
    }
    const batch = this.queue.splice(0);
    const reads = batch.filter((item) => item.op.action === "select");
    const writes = batch.filter((item) => item.op.action !== "select");
    const readResults = reads.map((item) => ({ item, result: this.apply(item.op) }));
    const writeResults = writes.map((item) => ({ item, result: this.apply(item.op) }));
    for (const done of [...readResults, ...writeResults]) done.item.resolve(done.result);
  }

  private table(name: string): Row[] {
    let rows = this.tables.get(name);
    if (!rows) {
      rows = [];
      this.tables.set(name, rows);
    }
    return rows;
  }

  private apply(op: DbOp): DbResult {
    if (op.kind === "getClaims") {
      const claims = this.sessions.get(op.token);
      if (!claims) return { data: null, error: { message: "invalid jwt" }, count: null };
      return { data: { claims }, error: null, count: null };
    }
    if (op.action === "insert") return this.insert(op);
    return this.select(op);
  }

  private insert(op: QueryOp): DbResult {
    const incoming = Array.isArray(op.payload) ? op.payload : [op.payload];
    const stored = incoming.map((row) => this.materialize(op.table, row as Row));
    this.table(op.table).push(...stored);
    if (!op.returning && !op.single) return { data: null, error: null, count: stored.length };
    const data = op.single ? stored[0] ?? null : stored.map((row) => ({ ...row }));
    if (op.single && !data) return { data: null, error: { message: "insert returned no row" }, count: 0 };
    return { data, error: null, count: stored.length };
  }

  private select(op: QueryOp): DbResult {
    let rows = this.table(op.table).filter((row) => matches(row, op.filters)).map((row) => ({ ...row }));
    if (op.orderBy) {
      const { col, ascending } = op.orderBy;
      rows.sort((left, right) => {
        const order = compare(left[col], right[col]);
        return ascending ? order : -order;
      });
    }
    const count = rows.length;
    if (op.limit != null) rows = rows.slice(0, op.limit);
    if (op.head) return { data: null, error: null, count };
    if (op.single) {
      if (!rows[0]) return { data: null, error: { message: "No rows" }, count: 0 };
      return { data: rows[0], error: null, count: 1 };
    }
    return { data: rows, error: null, count: op.countExact ? count : rows.length };
  }

  private materialize(table: string, row: Row): Row {
    const out: Row = { ...row };
    const now = new Date().toISOString();
    if (out.created_at == null) out.created_at = now;
    if (table === "conversations") {
      if (out.conversation_id == null) out.conversation_id = crypto.randomUUID();
      if (out.conversation_start_date == null) out.conversation_start_date = now;
    }
    if (table === "messages") {
      if (out.message_id == null) out.message_id = this.messageId++;
      if (out.message_date == null) out.message_date = now;
    }
    if (out.id == null && out.message_id == null && out.conversation_id == null) {
      out.id = this.genericId++;
    }
    return out;
  }
}
