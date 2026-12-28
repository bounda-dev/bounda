import type { Query } from "./+types/check-order-recipients";

export const repository = async ({ table }: Query.RepositoryArgs) => ({
  rows: await table.count(),
  delivered: await table.count({ status: "delivered" }),
  sample: await table.findMany({ orderBy: { field: "orderId", direction: "asc" }, limit: 20 }),
});

export const handler = ({ repositoryData: { sample, ...counts } }: Query.HandlerArgs) => ({
  ...counts,
  readable: sample.every(({ shipTo }) => shipTo !== null),
});
