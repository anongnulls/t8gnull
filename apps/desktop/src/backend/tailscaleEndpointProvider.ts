import * as Effect from "effect/Effect";

/** t8gnull zero-egress stub: Tailscale endpoint discovery is disabled. */
export const resolveTailscaleAdvertisedEndpoints = Effect.fn("resolveTailscaleAdvertisedEndpoints")(
  function* (_input?: unknown) {
    return [] as ReadonlyArray<never>;
  },
);
