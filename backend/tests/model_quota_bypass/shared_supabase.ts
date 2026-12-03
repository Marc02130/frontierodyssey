// Stand-in for @supabase/supabase-js@2.49.4 createClient. The real handler
// builds one client with the service-role key and calls auth.getClaims plus
// PostgREST queries. Each query is sent to the parent test process, which owns
// the only database the instances share. Nothing is stored in this worker.

import type { DbOp, DbResult, Filter } from "./protocol.ts";

type Pending = {
  resolve: (result: DbResult) => void;
  reject: (error: Error) => void;
};

const pending = new Map<number, Pending>();
let nextOp = 1;
let requestId = "none";

export function setActiveRequest(id: string): void {
  requestId = id;
}

export function receiveDbResult(opId: number, result: DbResult): void {
  const waiter = pending.get(opId);
  if (!waiter) throw new Error(`no waiter for db op ${opId}`);
  pending.delete(opId);
  waiter.resolve(result);
}

function send(op: DbOp): Promise<DbResult> {
  const opId = nextOp++;
  const result = new Promise<DbResult>((resolve, reject) => {
    pending.set(opId, { resolve, reject });
  });
  globalThis.postMessage({ type: "db", opId, requestId, op });
  return result;
}

class Query implements PromiseLike<DbResult> {
  private action: "select" | "insert" = "select";
  private filters: Filter[] = [];
  private limitN: number | null = null;
  private orderBy: { col: string; ascending: boolean } | null = null;
  private payload: unknown = null;
  private singleRow = false;
  private returning = false;
  private countExact = false;
  private head = false;
  private ran = false;

  constructor(private readonly table: string) {}

  select(_columns?: string, options?: { count?: string; head?: boolean }): this {
    if (this.action === "insert") this.returning = true;
    else this.action = "select";
    this.countExact = options?.count === "exact";
    this.head = options?.head === true;
    return this;
  }

  insert(payload: unknown): this {
    this.action = "insert";
    this.payload = payload;
    return this;
  }

  upsert(payload: unknown): this {
    return this.insert(payload);
  }

  eq(col: string, val: unknown): this {
    this.filters.push({ op: "eq", col, val });
    return this;
  }

  neq(col: string, val: unknown): this {
    this.filters.push({ op: "neq", col, val });
    return this;
  }

  gt(col: string, val: unknown): this {
    this.filters.push({ op: "gt", col, val });
    return this;
  }

  gte(col: string, val: unknown): this {
    this.filters.push({ op: "gte", col, val });
    return this;
  }

  lt(col: string, val: unknown): this {
    this.filters.push({ op: "lt", col, val });
    return this;
  }

  lte(col: string, val: unknown): this {
    this.filters.push({ op: "lte", col, val });
    return this;
  }

  in(col: string, val: unknown[]): this {
    this.filters.push({ op: "in", col, val });
    return this;
  }

  order(col: string, options?: { ascending?: boolean }): this {
    this.orderBy = { col, ascending: options?.ascending !== false };
    return this;
  }

  limit(n: number): this {
    this.limitN = n;
    return this;
  }

  single(): this {
    this.singleRow = true;
    return this;
  }

  maybeSingle(): this {
    return this.single();
  }

  then<TResult1 = DbResult, TResult2 = never>(
    onfulfilled?: ((value: DbResult) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return this.execute().then(onfulfilled, onrejected);
  }

  private execute(): Promise<DbResult> {
    if (this.ran) return Promise.reject(new Error("query builder was awaited twice"));
    this.ran = true;
    return send({
      kind: "query",
      action: this.action,
      table: this.table,
      filters: this.filters,
      limit: this.limitN,
      orderBy: this.orderBy,
      payload: this.payload,
      single: this.singleRow,
      returning: this.returning,
      countExact: this.countExact,
      head: this.head,
    });
  }
}

export function createClient(_url?: string, _key?: string): {
  auth: { getClaims: (jwt: string) => Promise<DbResult> };
  from: (table: string) => Query;
} {
  return {
    auth: {
      getClaims(jwt: string): Promise<DbResult> {
        return send({ kind: "getClaims", token: jwt });
      },
    },
    from(table: string): Query {
      return new Query(table);
    },
  };
}
