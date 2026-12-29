import { createBounda } from "@bounda-dev/nextjs/server";
import { cookies } from "next/headers";

export const bounda = createBounda({ actor: async () => (await cookies()).get("user")?.value });
