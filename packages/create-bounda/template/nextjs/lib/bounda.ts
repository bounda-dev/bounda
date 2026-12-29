import { createBounda } from "@bounda-dev/nextjs/server";

// Once people sign in, say who makes each request, and every event it writes records them:
// createBounda({ actor: async () => (await auth())?.user?.id })
export const bounda = createBounda();
