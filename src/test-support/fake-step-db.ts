import { getTableName } from "drizzle-orm";

export interface FakeOp {
  table: string;
  values: any;
}

/** Recording fake db for step / status-history tests (predicates are not evaluated). */
export function makeFakeDb(opts: { selectRows?: Record<string, any[]> } = {}) {
  const state = {
    inserts: [] as FakeOp[],
    updates: [] as FakeOp[],
    failInsertFor: new Set<string>(),
    failUpdateFor: new Set<string>(),
    selectRows: opts.selectRows ?? ({} as Record<string, any[]>),
  };
  const db = {
    insert: (table: any) => ({
      values: (values: any) => {
        const name = getTableName(table);
        if (state.failInsertFor.has(name)) return Promise.reject(new Error("insert failed sk-ant-secret1234567890"));
        state.inserts.push({ table: name, values });
        return Promise.resolve();
      },
    }),
    update: (table: any) => ({
      set: (values: any) => ({
        where: () => {
          const name = getTableName(table);
          if (state.failUpdateFor.has(name)) return Promise.reject(new Error("update failed"));
          state.updates.push({ table: name, values });
          return Promise.resolve();
        },
      }),
    }),
    select: () => ({
      from: (table: any) => ({
        where: () => Promise.resolve(state.selectRows[getTableName(table)] ?? []),
      }),
    }),
  };
  return { db, state };
}
