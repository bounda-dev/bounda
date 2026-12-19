import type { Query } from "./+types/list-orders";

export const repository = ({ table }: Query.RepositoryArgs) =>
  table.findMany({ orderBy: { field: "orderId", direction: "asc" } });

export const handler = ({ repositoryData }: Query.HandlerArgs) => repositoryData;
