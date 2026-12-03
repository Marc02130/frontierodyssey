// Messages between the test runner and one loaded function instance.
// A "provider call" is an outbound Hugging Face inference request, not the
// model-mapping lookup the inference client performs first.

export type FilterOp = "eq" | "neq" | "gt" | "gte" | "lt" | "lte" | "in";

export type Filter = {
  op: FilterOp;
  col: string;
  val: unknown;
};

export type QueryOp = {
  kind: "query";
  action: "select" | "insert";
  table: string;
  filters: Filter[];
  limit: number | null;
  orderBy: { col: string; ascending: boolean } | null;
  payload: unknown;
  single: boolean;
  returning: boolean;
  countExact: boolean;
  head: boolean;
};

export type ClaimsOp = {
  kind: "getClaims";
  token: string;
};

export type DbOp = QueryOp | ClaimsOp;

export type DbResult = {
  data: unknown;
  error: { message: string } | null;
  count: number | null;
};

export type ProviderCall = {
  url: string;
  serverKey: boolean;
  fixedPrompt: boolean;
};

export type InvokeResult = {
  requestId: string;
  status: number;
  body: string;
  calls: ProviderCall[];
};
