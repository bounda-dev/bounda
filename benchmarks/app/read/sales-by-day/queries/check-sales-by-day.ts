import type { Query } from "./+types/check-sales-by-day";

export const repository = ({ table }: Query.RepositoryArgs) => table.findMany();

export const handler = ({ repositoryData }: Query.HandlerArgs) => ({
  orders: repositoryData.reduce((sum, { orders }) => sum + orders, 0),
  sold: repositoryData.reduce((sum, { sold }) => sum + sold, 0),
});
