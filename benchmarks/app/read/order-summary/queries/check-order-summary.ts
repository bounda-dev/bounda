import type { Query } from "./+types/check-order-summary";

export const repository = async ({ table }: Query.RepositoryArgs) => ({
  rows: await table.count(),
  delivered: await table.count({ status: "delivered" }),
});

export const handler = ({ repositoryData }: Query.HandlerArgs) => repositoryData;
