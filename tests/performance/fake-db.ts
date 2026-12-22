// 성과 테스트용 메모리 DB — Prisma client 중 성과 코드가 쓰는 만큼만 흉내 낸다.
// where: 같음·null, { not, in, notIn, gt, gte, lt, lte, equals }, OR/AND/NOT, 복합 유니크 키(employeeId_year_quarter 등),
// 관계 필터는 행에 그 객체가 있을 때만(없으면 맞지 않음).
// select: 칸 고르기 + employee.department 관계. orderBy: 칸 기준 asc/desc. $transaction(fn) 은 같은 DB 로 fn 실행,
// $queryRaw(행 잠금)는 할 일이 없다. 테스트마다 reset() 으로 비운다.

type Row = Record<string, unknown>;
type Where = Record<string, unknown>;

const MODELS = [
  "employee",
  "department",
  "perfSheet",
  "perfCycle",
  "perfFeedback",
  "perfSheetLog",
  "perfSupervisor",
  "perfFile",
  "policySetting",
  "holiday",
  "notification",
] as const;
type Model = (typeof MODELS)[number];

/** 자동 id 를 붙이지 않는 표 (기본 키가 id 가 아님) */
const NO_ID = new Set<Model>(["perfSupervisor", "policySetting", "holiday"]);

const plain = (v: unknown) => (v instanceof Date ? v.getTime() : v);
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof Date);

const OPS = new Set(["equals", "not", "in", "notIn", "gt", "gte", "lt", "lte", "has"]);

function matchValue(cur: unknown, want: unknown): boolean {
  // 관계 필터 (예: position: { code: "CEO" }) — 테스트 DB 에는 관계 행이 없으므로 행에 그 객체가 있을 때만 비교
  if (isObj(want) && !Object.keys(want).some((k) => OPS.has(k))) {
    return isObj(cur) ? matches(cur, want) : false;
  }
  if (isObj(want)) {
    return Object.entries(want).every(([op, v]) => {
      const c = plain(cur);
      const x = plain(v);
      switch (op) {
        case "equals":
          return c === x;
        case "not":
          return isObj(v) ? !matchValue(cur, v) : c !== x && !(c == null && x == null);
        case "in":
          return (v as unknown[]).map(plain).includes(c);
        case "notIn":
          return !(v as unknown[]).map(plain).includes(c);
        case "gt":
          return c != null && (c as number) > (x as number);
        case "gte":
          return c != null && (c as number) >= (x as number);
        case "lt":
          return c != null && (c as number) < (x as number);
        case "lte":
          return c != null && (c as number) <= (x as number);
        case "has":
          return Array.isArray(cur) && cur.includes(v);
        default:
          throw new Error(`fake-db: 모르는 조건 ${op}`);
      }
    });
  }
  const c = plain(cur);
  const x = plain(want);
  return c === x || (c == null && x == null);
}

export function matches(row: Row, where: Where | undefined): boolean {
  if (!where) return true;
  return Object.entries(where).every(([k, want]) => {
    if (want === undefined) return true;
    if (k === "OR") return (want as Where[]).some((w) => matches(row, w));
    if (k === "AND") return (Array.isArray(want) ? want : [want]).every((w) => matches(row, w as Where));
    if (k === "NOT") return !(Array.isArray(want) ? want : [want]).some((w) => matches(row, w as Where));
    // 복합 유니크 키 — { employeeId_year_quarter: { employeeId, year, quarter } }
    if (k.includes("_") && isObj(want)) return matches(row, want);
    return matchValue(row[k], want);
  });
}

export function createFakeDb() {
  const tables = Object.fromEntries(MODELS.map((m) => [m, [] as Row[]])) as Record<Model, Row[]>;
  const seq = Object.fromEntries(MODELS.map((m) => [m, 0])) as Record<Model, number>;

  const project = (model: Model, row: Row, select?: Record<string, unknown>): Row => {
    if (!select) return { ...row };
    const out: Row = {};
    for (const [k, v] of Object.entries(select)) {
      if (!v) continue;
      if (model === "employee" && k === "department") {
        const d = tables.department.find((x) => x.id === row.departmentId);
        out[k] = d ? project("department", d, isObj(v) ? (v.select as Record<string, unknown>) : undefined) : null;
      } else {
        out[k] = row[k];
      }
    }
    return out;
  };

  const sort = (rows: Row[], orderBy: unknown): Row[] => {
    const specs = (Array.isArray(orderBy) ? orderBy : orderBy ? [orderBy] : []).flatMap((o) =>
      Object.entries(o as Record<string, unknown>).filter(([, d]) => d === "asc" || d === "desc")
    ) as [string, "asc" | "desc"][];
    if (specs.length === 0) return rows;
    return [...rows].sort((a, b) => {
      for (const [k, dir] of specs) {
        const x = plain(a[k]) as number | string;
        const y = plain(b[k]) as number | string;
        if (x === y) continue;
        if (x == null) return dir === "asc" ? -1 : 1;
        if (y == null) return dir === "asc" ? 1 : -1;
        return (x < y ? -1 : 1) * (dir === "asc" ? 1 : -1);
      }
      return 0;
    });
  };

  const withDefaults = (model: Model, data: Row): Row => {
    const now = new Date();
    const row: Row = { ...data };
    if (!NO_ID.has(model) && row.id == null) row.id = ++seq[model];
    if (!NO_ID.has(model) && typeof row.id === "number") seq[model] = Math.max(seq[model], row.id);
    if (!("createdAt" in row)) row.createdAt = now;
    if (!("updatedAt" in row)) row.updatedAt = now;
    if (model === "perfFeedback") {
      row.sentAt ??= null;
      row.editedAt ??= null;
      row.content ??= {};
    }
    if (model === "perfSheetLog") {
      row.note ??= null;
      row.snapshot ??= null;
    }
    if (model === "perfCycle") {
      for (const f of ["draftEnd", "draftRemindedAt", "feedbackRemindedAt", "finalRemindedAt", "createdById"]) row[f] ??= null;
      row.targetEmployeeIds ??= [];
    }
    if (model === "perfSheet") {
      for (const f of [
        "content",
        "draftContent",
        "draftSubmittedAt",
        "draftUpdatedAt",
        "submittedContent",
        "submittedAt",
        "revisionReason",
        "revisionRequestedAt",
        "revisionRequestedById",
        "profileSnapshot",
        "reviewContent",
        "reviewUpdatedAt",
        "reviewUpdatedById",
        "reviewFinalizedAt",
        "reviewFinalizedById",
      ]) {
        row[f] ??= null;
      }
      row.status ??= "draft";
      row.formVersion ??= "v1";
    }
    return row;
  };

  const delegate = (model: Model) => {
    const rows = () => tables[model];
    const one = (where: Where) => rows().find((r) => matches(r, where)) ?? null;
    return {
      findUnique: async ({ where, select }: { where: Where; select?: Record<string, unknown> }) => {
        const r = one(where);
        return r ? project(model, r, select) : null;
      },
      findFirst: async ({ where, select, orderBy }: { where?: Where; select?: Record<string, unknown>; orderBy?: unknown } = {}) => {
        const r = sort(rows().filter((x) => matches(x, where)), orderBy)[0];
        return r ? project(model, r, select) : null;
      },
      findMany: async ({ where, select, orderBy }: { where?: Where; select?: Record<string, unknown>; orderBy?: unknown } = {}) =>
        sort(rows().filter((x) => matches(x, where)), orderBy).map((r) => project(model, r, select)),
      count: async ({ where }: { where?: Where } = {}) => rows().filter((x) => matches(x, where)).length,
      create: async ({ data, select }: { data: Row; select?: Record<string, unknown> }) => {
        const r = withDefaults(model, data);
        rows().push(r);
        return project(model, r, select);
      },
      createMany: async ({ data }: { data: Row[]; skipDuplicates?: boolean }) => {
        for (const d of data) rows().push(withDefaults(model, d));
        return { count: data.length };
      },
      update: async ({ where, data, select }: { where: Where; data: Row; select?: Record<string, unknown> }) => {
        const r = one(where);
        if (!r) throw new Error(`fake-db: ${model} update 대상 없음`);
        Object.assign(r, data);
        return project(model, r, select);
      },
      updateMany: async ({ where, data }: { where?: Where; data: Row }) => {
        const list = rows().filter((x) => matches(x, where));
        for (const r of list) Object.assign(r, data);
        return { count: list.length };
      },
      upsert: async ({ where, create, update }: { where: Where; create: Row; update: Row }) => {
        const r = one(where);
        if (r) return Object.assign(r, update);
        const n = withDefaults(model, create);
        rows().push(n);
        return n;
      },
      delete: async ({ where }: { where: Where }) => {
        const r = one(where);
        if (!r) throw new Error(`fake-db: ${model} delete 대상 없음`);
        tables[model] = rows().filter((x) => x !== r);
        return r;
      },
      deleteMany: async ({ where }: { where?: Where } = {}) => {
        const before = rows().length;
        tables[model] = rows().filter((x) => !matches(x, where));
        return { count: before - tables[model].length };
      },
    };
  };

  const client: Record<string, unknown> = Object.fromEntries(MODELS.map((m) => [m, delegate(m)]));
  client.$queryRaw = async () => [];
  client.$transaction = async (arg: unknown) =>
    typeof arg === "function" ? (arg as (c: unknown) => Promise<unknown>)(client) : Promise.all(arg as Promise<unknown>[]);

  return {
    client,
    tables,
    reset() {
      for (const m of MODELS) {
        tables[m] = [];
        seq[m] = 0;
      }
    },
    insert(model: Model, data: Row) {
      const r = withDefaults(model, data);
      tables[model].push(r);
      return r;
    },
  };
}
