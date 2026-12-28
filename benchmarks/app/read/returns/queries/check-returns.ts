import type { Query } from "./+types/check-returns";

export const repository = async ({ table }: Query.RepositoryArgs) => ({
  rows: await table.count(),
});

export const handler = ({ repositoryData }: Query.HandlerArgs) => repositoryData;
