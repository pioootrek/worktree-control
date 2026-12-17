import Database from "better-sqlite3";
import { randomBytes } from "node:crypto";

/** Test construction of old/corrupt/offline SQLite files, outside an application
 * owner. Covered rows still change their checkpoint (the historical triggers
 * through their own random epochs, the step-54 and step-55 triggers through a
 * new random epoch per row); these stand-ins cannot publish or confirm a witness and own
 * no transaction. Production always uses the real owned observer. */
export function unmanagedFixtureDatabase(filename:string|Buffer=":memory:",options?:Database.Options):Database.Database {
  const database=new Database(filename,options);
  database.function("worktree_security_pending",()=>0);
  database.function("worktree_security_epoch",(_observed:unknown)=>randomBytes(32).toString("hex"));
  return database;
}

/** Test data manipulation on a live store uses its actual guarded sole handle.
 * This borrowed view owns no connection: the fixture closes its owning store. */
export function ownedFixtureDatabase(store:unknown):Database.Database {
  const core=(store as {database:Database.Database}).database;
  return Object.assign(Object.create(core),{close(){return this;}}) as Database.Database;
}
