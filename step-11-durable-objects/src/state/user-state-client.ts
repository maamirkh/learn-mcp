// The only way Stockroom code reaches a UserState object: the signed-in
// person's own, in the company they are signed in to.
import { type TenantRef, tenantObjectName } from "../tenant";
import type { UserStateClient } from "./draft";
import type { UserState } from "./user-state";

/**
 * The object's name, org:<orgId>:user:<userId>, is built from the verified
 * tenant context and nothing else. Whoever picks the name picks whose draft
 * and rate limit they get: a name from tool input would let a caller (or text
 * that talked the model into it) open another person's object. The company is
 * part of the name because one person can belong to several companies, and a
 * draft must never follow them from one to another.
 */
export function userStateFor(env: Pick<Env, "USER_STATE">, tenant: TenantRef): UserStateClient {
  // The config names this Worker by string, which leaves the binding untyped.
  const objects = env.USER_STATE as DurableObjectNamespace<UserState>;
  return objects.get(objects.idFromName(tenantObjectName(tenant)));
}
