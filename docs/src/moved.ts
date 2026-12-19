import moved from "./moved.json";

export interface MovedFunction {
  (path: string): Readonly<Record<string, string>> | undefined;
}

// Where the sections that left a page went, by the anchor they had there: links to them live outside
// the docs, in posts, issues and the READMEs of projects already created.
export const movedFrom: MovedFunction = (path) =>
  (moved as Readonly<Record<string, Readonly<Record<string, string>>>>)[path];
