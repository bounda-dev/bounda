import { withBounda } from "@bounda-dev/nextjs";

export default withBounda({ distDir: process.env.DIST_DIR ?? ".next" });
