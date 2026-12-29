import type { Query } from "./+types/order-details";

export const payload = ({ z }: Query.PayloadArgs) => z.object({ orderId: z.string() });

export const repository = ({ table, orderId }: Query.RepositoryArgs) => table.findOne({ orderId });

export const handler = ({ repositoryData }: Query.HandlerArgs) => repositoryData;
