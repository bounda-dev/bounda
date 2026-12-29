export { default } from "../../orders/[orderId]/page";

// Not at the build, which knows no path of it: at the first visit, for good.
export const dynamic = "force-static";
