// What Vercel calls when something is due, as vercel.json says: a scheduled command, a deadline or a
// retry. Anywhere else it answers 404, and the server runs what is due by itself.
export { POST } from "@bounda-dev/nextjs/vercel";
