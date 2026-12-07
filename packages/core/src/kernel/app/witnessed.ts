import type { Adapter } from "../../adapter/adapter.ts";
import type { Registry } from "../../modules/registry.ts";
import type { BoundaApp, BoundaClient } from "../app.ts";
import type { AppWitness } from "../witness.ts";

const watchedClient = <R extends Registry>(
  client: BoundaClient<R>,
  witness: AppWitness,
): BoundaClient<R> => ({
  ...client,
  as: (actor) => {
    const next = watchedClient(client.as(actor), witness);
    witness.watch(next);
    return next;
  },
});

export interface WatchedAppFunction {
  <R extends Registry>(
    app: BoundaApp<R>,
    witness: AppWitness,
    adapters: readonly Adapter[],
  ): BoundaApp<R>;
}

// The app, its clients, and every adapter it opened stand for the witness while it runs.
export const watchedApp: WatchedAppFunction = <R extends Registry>(
  app: BoundaApp<R>,
  witness: AppWitness,
  adapters: readonly Adapter[],
): BoundaApp<R> => {
  const watched: BoundaApp<R> = {
    ...app,
    as: watchedClient(app, witness).as,
    stop: () => {
      witness.onStopped();
      return app.stop();
    },
  };
  witness.onApp(watched, adapters);
  return watched;
};
