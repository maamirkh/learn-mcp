// The real UserState class on in-memory storage, for the Node tests, which
// have no Workers runtime. A test file that imports this must also replace the
// runtime's module, as test/node/submit-draft.test.ts does with
// vi.mock("cloudflare:workers", ...).
//
// One object per name, as in production, so the real name helper
// (userStateFor) decides who shares what. Storage, alarms and concurrency as
// Cloudflare runs them are tested in test/user-state.test.ts.
import { UserState } from "../../../src/state/user-state";

export function fakeUserStateEnv() {
  const objects = new Map<string, UserState>();
  const make = () => {
    const data = new Map<string, unknown>();
    const storage = {
      kv: {
        get: (k: string) => structuredClone(data.get(k)),
        put: (k: string, v: unknown) => void data.set(k, structuredClone(v)),
        delete: (k: string) => data.delete(k),
      },
      setAlarm: async () => {},
      deleteAll: async () => data.clear(),
    };
    return new UserState({ storage } as unknown as DurableObjectState, {} as Env);
  };
  const USER_STATE = {
    idFromName: (name: string) => name,
    get: (name: string) => {
      if (!objects.has(name)) objects.set(name, make());
      return objects.get(name)!;
    },
  };
  return { env: { USER_STATE } as unknown as Pick<Env, "USER_STATE">, objects };
}
